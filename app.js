/**
 * PDF Libre – Server
 *
 * Statische Seiten liegen in /public (erzeugt mit `npm run build`).
 * Tools, die im Browser laufen (Teilen, Drehen, Wasserzeichen …), brauchen den Server nicht.
 * Dieser Server übernimmt nur die Tools, für die externe Programme nötig sind:
 *   Ghostscript  → komprimieren, zusammenfügen, schützen, entsperren
 *   LibreOffice  → Word / PowerPoint / Excel → PDF
 *   Python + pdf2docx → PDF → Word
 *   Python + PyMuPDF  → PDF-Editor (kostenlos oder Pro – siehe PAYMENTS_ENABLED)
 */
require("dotenv").config({ quiet: true });
const express = require("express");
const multer = require("multer");
const compression = require("compression");
const { rateLimit } = require("express-rate-limit");
const i18n = require("./server/i18n"); // Fehlermeldungen und Dateinamen für /en/ und /fr/
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const db = require("./server/db");
const auth = require("./server/auth");
const billing = require("./server/billing");
const payments = require("./server/payments");
const editorRouter = require("./server/editor");
const aiRouter = require("./server/ai");
const agentApi = require("./server/agent-api");

// ---------------------------------------------------------------------------
// Konfiguration (über Umgebungsvariablen anpassbar)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
// Größenlimits – großzügig und unsichtbar. Später pro Tarif anpassbar.
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB) || 500; // pro Datei (wird auf der Website nicht angezeigt)
const MAX_TOTAL_MB = Number(process.env.MAX_TOTAL_MB) || 1024; // Summe aller Dateien eines Auftrags
// Pro-Editor und Agent-API halten Dateien im Arbeitsspeicher – dort bleibt immer eine Grenze.
const MEM_FILE_MB = Math.min(MAX_FILE_MB, 200);
// Warteschlange – greift nur, wenn der Server wirklich viel zu tun hat (siehe run()).
const SMALL_MB = Number(process.env.SMALL_MB) || 20; // bis zu dieser Größe gilt ein Auftrag als "klein"
const MAX_SMALL = Number(process.env.MAX_SMALL) || 6; // so viele kleine Aufträge laufen gleichzeitig
const BIG_BUDGET_MB = Number(process.env.BIG_BUDGET_MB) || 400; // Summe der großen Dateien, die gleichzeitig verarbeitet werden
const MIN_FREE_MB = Number(process.env.MIN_FREE_MB) || 700; // freier Arbeitsspeicher, den ein großer Auftrag zum Start braucht
const LOW_RAM_MB = Number(process.env.LOW_RAM_MB) || 300; // darunter warten auch kleine Aufträge kurz
// Optionale Notbremse (Standard: aus). Ohne diese Werte wartet jeder Auftrag einfach, bis er dran ist –
// die Nutzer sehen nur eine etwas längere Ladeanzeige, nie eine Meldung "Server ausgelastet".
const MAX_QUEUE = Number(process.env.MAX_QUEUE) || Infinity;
const QUEUE_WAIT_MS = Number(process.env.QUEUE_WAIT_MS) || 0;
const MAX_FILES = Number(process.env.MAX_FILES) || 20;
const TMP_ROOT = path.join(os.tmpdir(), "pdf-libre");
const JOB_TIMEOUT_MS = 3 * 60 * 1000;

function findBinary(envName, candidates) {
  if (process.env[envName]) return process.env[envName];
  const isPlainName = (c) => !c.includes("/") && !c.includes("\\");
  for (const c of candidates) {
    if (!isPlainName(c) && fs.existsSync(c)) return c;
  }
  // Fallback: Programmname ohne Pfad, wird im PATH gesucht
  return candidates.find(isPlainName);
}

const GS = findBinary("GS_PATH", [
  process.platform === "win32" ? "gswin64c" : "gs",
  "/opt/homebrew/bin/gs",
  "/usr/local/bin/gs",
]);
const SOFFICE = findBinary("SOFFICE_PATH", [
  "/Applications/LibreOffice.app/Contents/MacOS/soffice",
  "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "soffice",
]);
const PYTHON = process.env.PYTHON_PATH || (process.platform === "win32" ? "python" : "python3");

// ---------------------------------------------------------------------------
// Hilfsfunktionen
// ---------------------------------------------------------------------------
class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Intelligente Warteschlange
 * --------------------------
 * Jeder Programmaufruf bekommt ein "Gewicht" = Größe seiner Eingabedateien in MB.
 *  - Kleine Aufträge (< SMALL_MB) starten sofort, bis zu MAX_SMALL gleichzeitig.
 *    Nur wenn der Arbeitsspeicher fast voll ist (< LOW_RAM_MB frei), warten sie kurz.
 *  - Große Aufträge starten, solange die Summe der gerade verarbeiteten großen Dateien
 *    unter BIG_BUDGET_MB bleibt UND genug Arbeitsspeicher frei ist (MIN_FREE_MB).
 *    Ein großer Auftrag darf immer starten, wenn gerade kein anderer großer läuft.
 *  - Kleine Aufträge dürfen an wartenden großen vorbei – sie sind in Sekunden fertig.
 * Bei normalem Betrieb merkt also niemand etwas; gewartet wird nur bei echter Last.
 */
const state = { small: 0, big: 0, bigMb: 0 };
const waiting = [];

/** Wirklich verfügbarer Arbeitsspeicher in MB (Linux: MemAvailable, sonst os.freemem). */
function availableMb() {
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    if (m) return Number(m[1]) / 1024;
  } catch {}
  return os.freemem() / 1024 / 1024;
}

/** Gewicht eines Aufrufs: Summe der vorhandenen Eingabedateien aus dem Arbeitsordner. */
function jobWeightMb(args) {
  let bytes = 0;
  for (const a of args) {
    if (typeof a !== "string" || !a.startsWith(TMP_ROOT)) continue;
    try {
      const st = fs.statSync(a);
      if (st.isFile()) bytes += st.size;
    } catch {}
  }
  return bytes / 1024 / 1024;
}

function canStart(mb) {
  const free = availableMb();
  if (mb < SMALL_MB) return state.small < MAX_SMALL && (free > LOW_RAM_MB || state.small + state.big === 0);
  if (state.big === 0) return true; // ein großer Auftrag läuft immer
  return state.bigMb + mb <= BIG_BUDGET_MB && free > MIN_FREE_MB;
}

function take(mb) {
  if (mb < SMALL_MB) state.small++;
  else { state.big++; state.bigMb += mb; }
}

function pump() {
  // In Reihenfolge prüfen, aber jeden starten, der gerade passt (kleine überholen große).
  for (let i = 0; i < waiting.length; ) {
    const e = waiting[i];
    if (canStart(e.mb)) {
      waiting.splice(i, 1);
      clearTimeout(e.timer);
      take(e.mb);
      e.resolve();
    } else i++;
  }
}
// Falls nur der Arbeitsspeicher knapp war: regelmäßig nachsehen, ob wieder Platz ist.
setInterval(() => waiting.length && pump(), 2000).unref();

function acquireSlot(mb) {
  if (!waiting.length || mb < SMALL_MB) {
    if (canStart(mb)) {
      take(mb);
      return Promise.resolve();
    }
  }
  if (waiting.length >= MAX_QUEUE) {
    return Promise.reject(new UserError("Der Server ist gerade ausgelastet. Bitte versuche es in einer Minute erneut.", 503));
  }
  return new Promise((resolve, reject) => {
    const entry = { resolve, mb, timer: null };
    if (QUEUE_WAIT_MS) entry.timer = setTimeout(() => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
      reject(new UserError("Der Server ist gerade ausgelastet. Bitte versuche es in einer Minute erneut.", 503));
    }, QUEUE_WAIT_MS);
    waiting.push(entry);
  });
}

function releaseSlot(mb) {
  if (mb < SMALL_MB) state.small--;
  else { state.big--; state.bigMb -= mb; }
  pump();
}

/** Führt ein Programm OHNE Shell aus – Dateinamen können so nichts einschleusen. */
async function run(cmd, args, opts = {}) {
  const mb = jobWeightMb(args);
  await acquireSlot(mb);
  // Große Dateien brauchen länger: Grundzeit + 3 s pro MB, höchstens 45 Minuten.
  const sized = Math.round(Math.min(45 * 60 * 1000, JOB_TIMEOUT_MS + mb * 3000)); // ganze Millisekunden, sonst lehnt Node ab
  const timeout = Math.round(Math.max(opts.timeout || JOB_TIMEOUT_MS, sized));
  try {
    return await runNow(cmd, args, { ...opts, timeout });
  } finally {
    releaseSlot(mb);
  }
}

function runNow(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: JOB_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || "");
        return reject(err);
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Lesbarer Dateiname für den Download, z. B. "Rechnung_komprimiert.pdf" */
function outName(originalName, suffix, ext) {
  const base = path
    .parse(Buffer.from(originalName || "datei", "latin1").toString("utf8"))
    .name.replace(/[^\p{L}\p{N}._ -]+/gu, "_")
    .trim()
    .slice(0, 80) || "datei";
  return `${base}${suffix}${ext}`;
}

function formatError(err) {
  if (err && err.code === "ENOENT") {
    return new UserError("Dieses Werkzeug ist auf dem Server gerade nicht verfügbar.", 503);
  }
  if (err && err.killed) {
    return new UserError("Die Verarbeitung hat zu lange gedauert. Versuche es mit einer kleineren Datei.", 504);
  }
  return err;
}

// Temporärer Ordner pro Anfrage – wird nach dem Download immer gelöscht
// Ordner laufender Anfragen – das Aufräumen unten lässt sie in Ruhe, auch wenn sie lange warten.
const activeDirs = new Set();
function jobDir(req, res, next) {
  const name = crypto.randomUUID();
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  req.jobDir = dir;
  activeDirs.add(name);
  // Bricht der Nutzer ab, wird der Ordner gelöscht: ein noch wartender Auftrag findet seine
  // Datei dann nicht mehr und endet sofort, statt einen Platz in der Schlange zu verschwenden.
  const cleanup = () => {
    activeDirs.delete(name);
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  res.on("finish", cleanup);
  res.on("close", cleanup);
  next();
}

const EXT = {
  pdf: [".pdf"],
  word: [".doc", ".docx", ".odt", ".rtf"],
  powerpoint: [".ppt", ".pptx", ".odp"],
  excel: [".xls", ".xlsx", ".ods", ".csv"],
  mappe: [".pdf", ".jpg", ".jpeg", ".png", ".doc", ".docx", ".odt", ".rtf"],
  einvoice: [".xml", ".pdf"],
  photos: [".heic", ".heif", ".jpg", ".jpeg", ".png", ".webp"],
  cvdoc: [".pdf", ".doc", ".docx", ".odt", ".rtf"],
  invoicedoc: [".pdf", ".jpg", ".jpeg", ".png", ".heic"],
  addoc: [".pdf", ".doc", ".docx", ".odt", ".rtf", ".txt", ".jpg", ".jpeg", ".png"],
};

function uploader(kind, { multiple = false } = {}) {
  const allowed = EXT[kind];
  const m = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, req.jobDir),
      filename: (req, file, cb) => cb(null, `in-${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
    }),
    limits: { fileSize: MAX_FILE_MB ? MAX_FILE_MB * 1024 * 1024 : Infinity, files: MAX_FILES },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!allowed.includes(ext)) {
        return cb(new UserError(`Dateityp ${ext || "unbekannt"} wird hier nicht unterstützt. Erlaubt: ${allowed.join(", ")}`));
      }
      cb(null, true);
    },
  });
  const handler = multiple ? m.array("file", MAX_FILES) : m.single("file");
  return (req, res, next) =>
    handler(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") return next(new UserError(`Die Datei ist größer als ${MAX_FILE_MB} MB.`, 413));
        if (err.code === "LIMIT_FILE_COUNT") return next(new UserError(`Maximal ${MAX_FILES} Dateien auf einmal.`, 413));
        return next(new UserError("Upload fehlgeschlagen."));
      }
      if (err) return next(err);
      const files = req.files || (req.file ? [req.file] : []);
      const total = files.reduce((n, f) => n + f.size, 0);
      if (MAX_TOTAL_MB && total > MAX_TOTAL_MB * 1024 * 1024) {
        for (const f of files) fs.unlink(f.path, () => {});
        return next(new UserError(`Alle Dateien zusammen dürfen höchstens ${MAX_TOTAL_MB} MB groß sein.`, 413));
      }
      next();
    });
}

function requireFiles(req) {
  const files = req.files || (req.file ? [req.file] : []);
  if (!files.length) throw new UserError("Bitte lade zuerst eine Datei hoch.");
  return files;
}

async function sendFile(res, filePath, downloadName, extraHeaders = {}) {
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, String(v));
  downloadName = i18n.fileName(res.req.lang || "de", downloadName);
  await new Promise((resolve, reject) =>
    res.download(filePath, downloadName, (err) => (err && !res.headersSent ? reject(err) : resolve()))
  );
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => next(formatError(e)));

// ---------------------------------------------------------------------------
// Ghostscript
// ---------------------------------------------------------------------------
const COMPRESSION_LEVELS = {
  low: "/printer", // wenig Kompression, sehr gute Qualität
  recommended: "/ebook", // guter Kompromiss
  strong: "/screen", // maximale Kompression
};

function gsCompress(input, output, level = "recommended") {
  const setting = COMPRESSION_LEVELS[level] || COMPRESSION_LEVELS.recommended;
  return run(GS, [
    "-sDEVICE=pdfwrite",
    "-dCompatibilityLevel=1.5",
    `-dPDFSETTINGS=${setting}`,
    "-dDetectDuplicateImages=true",
    "-dNOPAUSE",
    "-dQUIET",
    "-dBATCH",
    "-dSAFER",
    "-dAutoRotatePages=/None", // Seiten nie automatisch drehen
    `-sOutputFile=${output}`,
    input,
  ]);
}

function gsMerge(inputs, output) {
  return run(GS, [
    "-dBATCH",
    "-dNOPAUSE",
    "-dQUIET",
    "-dSAFER",
    "-dAutoRotatePages=/None", // Seiten nie automatisch drehen
    "-sDEVICE=pdfwrite",
    `-sOutputFile=${output}`,
    ...inputs,
  ]);
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.disable("x-powered-by");
// Hinter einem Reverse Proxy (Caddy, nginx) die echte Besucher-IP verwenden.
// Ohne TRUST_PROXY wird nur ein Proxy auf demselben Server (127.0.0.1) vertraut – das ist immer sicher.
app.set("trust proxy", process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) || 1 : "loopback");
app.use(compression());
app.use(i18n.middleware); // muss vor allen Routen stehen, damit jede Fehlermeldung übersetzt wird

// Stripe-Webhook braucht den unveränderten Rohtext – deshalb ganz vorne
app.post("/api/stripe/webhook", ...billing.webhook());
app.use("/api", auth.loadUser);

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// /index.html → / (eine URL pro Seite ist besser für Google)
app.get("/index.html", (req, res) => res.redirect(301, "/"));

// /compress.html/ → /compress.html (Google hat alte Links mit Schrägstrich am Ende gefunden)
app.use((req, res, next) => {
  if ((req.method === "GET" || req.method === "HEAD") && /\.html\/+$/.test(req.path)) {
    const q = req.originalUrl.indexOf("?");
    return res.redirect(301, req.path.replace(/\/+$/, "") + (q >= 0 ? req.originalUrl.slice(q) : ""));
  }
  next();
});

// Ohne Bezahlung: Preisseite gibt es nicht, und die kostenlose Fassung der Seiten
// (public/_free, erzeugt mit `npm run build`) hat Vorrang vor den Pro-Seiten.
const FREE_DIR = path.join(__dirname, "public", "_free");
app.use((req, res, next) => {
  if (/^\/_free(\/|$)/.test(req.path)) return res.status(404).sendFile(path.join(__dirname, "public", "404.html"));
  next();
});
if (!payments.enabled) {
  app.get(["/preise", "/preise.html"], (req, res) => res.redirect(302, "/"));
  if (!fs.existsSync(FREE_DIR)) console.warn("public/_free fehlt – bitte `npm run build` ausführen.");
  app.use(express.static(FREE_DIR, { extensions: ["html"], index: "index.html" }));
}

app.use(
  express.static(path.join(__dirname, "public"), {
    extensions: ["html"],
    setHeaders(res, filePath) {
      if (/\.(woff2|png|svg|ico)$/.test(filePath) || filePath.includes(`${path.sep}vendor${path.sep}`)) {
        res.setHeader("Cache-Control", "public, max-age=2592000"); // 30 Tage
      } else if (/\.(css|js)$/.test(filePath)) {
        res.setHeader("Cache-Control", "public, max-age=86400"); // 1 Tag
      }
    },
  })
);

const apiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: Number(process.env.RATE_LIMIT) || 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Zu viele Anfragen. Bitte warte ein paar Minuten." },
  // Schriftdateien für die Editor-Vorschau zählen nicht mit (werden vom Browser zwischengespeichert)
  skip: (req) =>
    (req.method === "GET" && (req.path.startsWith("/sysfont/") || req.originalUrl.startsWith("/api/slides/"))) ||
    req.originalUrl.startsWith("/api/cv/preview") || req.originalUrl.startsWith("/api/cv/letter"), // Live-Vorschau hat ein eigenes, großzügigeres Limit
});
const cvPreviewLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 400,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Zu viele Vorschau-Anfragen. Bitte warte kurz." },
});

const api = express.Router();
api.use(apiLimiter, jobDir);

// PDF komprimieren -----------------------------------------------------------
api.post(
  "/compress",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const out = path.join(req.jobDir, "out.pdf");
    await gsCompress(file.path, out, req.body.level);
    const before = file.size;
    let after = (await fsp.stat(out)).size;
    let result = out;
    // Wenn die Datei nicht kleiner wird, geben wir das Original zurück
    if (after >= before) {
      result = file.path;
      after = before;
    }
    await sendFile(res, result, outName(file.originalname, "_komprimiert", ".pdf"), {
      "X-Original-Size": before,
      "X-Result-Size": after,
    });
  })
);

// PDFs zusammenfügen ----------------------------------------------------------
api.post(
  "/merge",
  uploader("pdf", { multiple: true }),
  wrap(async (req, res) => {
    const files = requireFiles(req);
    if (files.length < 2) throw new UserError("Bitte wähle mindestens zwei PDF-Dateien aus.");
    const out = path.join(req.jobDir, "merged.pdf");
    await gsMerge(files.map((f) => f.path), out);
    await sendFile(res, out, outName(files[0].originalname, "_zusammengefuegt", ".pdf"));
  })
);

// Zusammenfügen + komprimieren ----------------------------------------------
api.post(
  "/merge-compress",
  uploader("pdf", { multiple: true }),
  wrap(async (req, res) => {
    const files = requireFiles(req);
    const merged = path.join(req.jobDir, "merged.pdf");
    const out = path.join(req.jobDir, "out.pdf");
    await gsMerge(files.map((f) => f.path), merged);
    await gsCompress(merged, out, req.body.level);
    const before = files.reduce((s, f) => s + f.size, 0);
    const after = (await fsp.stat(out)).size;
    await sendFile(res, out, outName(files[0].originalname, "_zusammengefuegt_komprimiert", ".pdf"), {
      "X-Original-Size": before,
      "X-Result-Size": after,
    });
  })
);

// PDF schützen ------------------------------------------------------------------
api.post(
  "/protect",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const password = String(req.body.password || "");
    if (password.length < 4) throw new UserError("Das Passwort muss mindestens 4 Zeichen lang sein.");
    if (password.length > 64) throw new UserError("Das Passwort darf höchstens 64 Zeichen lang sein.");
    const out = path.join(req.jobDir, "out.pdf");
    const ownerPassword = crypto.randomBytes(16).toString("hex");
    await run(GS, [
      "-sDEVICE=pdfwrite",
      "-dNOPAUSE",
      "-dQUIET",
      "-dBATCH",
      "-dSAFER",
    "-dAutoRotatePages=/None", // Seiten nie automatisch drehen
      "-dEncryptionR=3",
      "-dKeyLength=128",
      `-sOwnerPassword=${ownerPassword}`,
      `-sUserPassword=${password}`,
      `-sOutputFile=${out}`,
      file.path,
    ]);
    await sendFile(res, out, outName(file.originalname, "_geschuetzt", ".pdf"));
  })
);

// PDF entsperren --------------------------------------------------------------
api.post(
  "/unlock",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const password = String(req.body.password || "");
    const out = path.join(req.jobDir, "out.pdf");
    try {
      await run(GS, [
        "-sDEVICE=pdfwrite",
        "-dNOPAUSE",
        "-dQUIET",
        "-dBATCH",
        "-dSAFER",
    "-dAutoRotatePages=/None", // Seiten nie automatisch drehen
        `-sPDFPassword=${password}`,
        `-sOutputFile=${out}`,
        file.path,
      ]);
    } catch (e) {
      if (/password/i.test(e.stderr || "")) throw new UserError("Das Passwort ist falsch.");
      throw e;
    }
    await sendFile(res, out, outName(file.originalname, "_entsperrt", ".pdf"));
  })
);

// Office → PDF (LibreOffice) ------------------------------------------------------
function officeToPdf(kind) {
  return [
    uploader(kind),
    wrap(async (req, res) => {
      const [upload] = requireFiles(req);
      // Datei unter ihrem echten Namen ablegen: LibreOffice druckt den Dateinamen z. B. in Excel-Kopfzeilen
      const niceName = outName(upload.originalname, "", path.extname(upload.filename));
      const file = { ...upload, filename: niceName, path: path.join(req.jobDir, niceName) };
      await fsp.rename(upload.path, file.path);
      // Eigenes LibreOffice-Profil pro Auftrag: parallele Konvertierungen blockieren sich nicht
      const profile = "file://" + path.join(req.jobDir, "lo-profile").split(path.sep).join("/");
      await run(SOFFICE, [
        `-env:UserInstallation=${profile}`,
        "--headless",
        "--norestore",
        "--convert-to",
        "pdf",
        "--outdir",
        req.jobDir,
        file.path,
      ]);
      const out = path.join(req.jobDir, path.parse(file.filename).name + ".pdf");
      if (!fs.existsSync(out)) throw new UserError("Die Datei konnte nicht umgewandelt werden. Ist sie beschädigt?", 422);
      await sendFile(res, out, outName(file.originalname, "", ".pdf"));
    }),
  ];
}
api.post("/word-to-pdf", ...officeToPdf("word"));
api.post("/powerpoint-to-pdf", ...officeToPdf("powerpoint"));
api.post("/excel-to-pdf", ...officeToPdf("excel"));

/** Datei mit LibreOffice umwandeln (eigenes Profil pro Auftrag, damit Aufträge sich nicht blockieren) */
async function sofficeConvert(filePath, jobDirPath, format, infilter) {
  const profile = "file://" + path.join(jobDirPath, "lo-profile").split(path.sep).join("/");
  const outDir = path.join(jobDirPath, "lo-out");
  await fsp.mkdir(outDir, { recursive: true });
  await run(SOFFICE, [
    `-env:UserInstallation=${profile}`,
    "--headless",
    "--norestore",
    ...(infilter ? [`--infilter=${infilter}`] : []),
    "--convert-to",
    format,
    "--outdir",
    outDir,
    filePath,
  ]);
  const out = path.join(outDir, path.parse(filePath).name + "." + format.split(":")[0]);
  if (!fs.existsSync(out)) throw new UserError("Die Datei konnte nicht umgewandelt werden. Ist sie beschädigt?", 422);
  return out;
}

// PDF → Excel (Tabellen erkennen) ---------------------------------------------------
api.post(
  "/pdf-to-excel",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const out = path.join(req.jobDir, "out.xlsx");
    try {
      await run(PYTHON, [path.join(__dirname, "pdf_to_excel.py"), file.path, out]);
    } catch (e) {
      if (/password/.test(e.stderr || "")) throw new UserError("Diese PDF ist passwortgeschützt. Entsperre sie zuerst mit „PDF entsperren“.");
      throw e;
    }
    await sendFile(res, out, outName(file.originalname, "", ".xlsx"));
  })
);

// Lebenslauf erstellen (cv_pdf.py) ---------------------------------------------------
// Der Browser schickt die Formulardaten als JSON; der Server setzt daraus die PDF (gleiche Datei für Vorschau und Download).
const CV = path.join(__dirname, "cv_pdf.py");
const cvJson = express.json({ limit: "3mb" }); // inkl. optionalem Bewerbungsfoto

async function renderCv(req, preview) {
  const data = req.body && typeof req.body.data === "object" ? req.body.data : null;
  if (!data) throw new UserError("Keine Lebenslauf-Daten erhalten.");
  const input = path.join(req.jobDir, "cv.json");
  const out = path.join(req.jobDir, "lebenslauf.pdf");
  await fsp.writeFile(input, JSON.stringify(data));
  const { stdout } = await run(PYTHON, [CV, "render", input, out, ...(preview ? ["--preview"] : [])], { maxBuffer: 40 * 1024 * 1024 });
  return { out, stdout, data };
}

api.post(
  "/cv/preview",
  cvPreviewLimiter,
  cvJson,
  wrap(async (req, res) => {
    const { stdout, out } = await renderCv(req, true);
    const size = (await fsp.stat(out)).size;
    const line = stdout.trim().split("\n").pop(); // nur die letzte Zeile ist das Ergebnis
    res.json({ ...JSON.parse(line), size });
  })
);

api.post(
  "/cv/pdf",
  cvJson,
  wrap(async (req, res) => {
    const { out, data } = await renderCv(req, false);
    const name = String((data.person && data.person.name) || "").trim().replace(/\s+/g, "_");
    const ascii = name
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/Ä/g, "Ae").replace(/Ö/g, "Oe").replace(/Ü/g, "Ue").replace(/ß/g, "ss")
      .normalize("NFKD").replace(/[\u0300-\u036f]/g, ""); // Dateiname nur mit ASCII-Zeichen (sicher für alle Browser)
    const file = (ascii ? `Lebenslauf_${ascii}` : "Lebenslauf").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 80);
    await sendFile(res, out, `${file}.pdf`);
  })
);

// Anschreiben im Stil des Lebenslaufs (Text kommt aus dem Browser – selbst geschrieben oder von der KI vorgeschlagen)
api.post(
  "/cv/letter",
  cvPreviewLimiter,
  cvJson,
  wrap(async (req, res) => {
    const data = req.body && typeof req.body.data === "object" ? req.body.data : null;
    if (!data) throw new UserError("Keine Daten erhalten.");
    const input = path.join(req.jobDir, "letter.json");
    const out = path.join(req.jobDir, "anschreiben.pdf");
    await fsp.writeFile(input, JSON.stringify(data));
    const preview = req.body.preview === true;
    const { stdout } = await run(PYTHON, [CV, "letter", input, out, ...(preview ? ["--preview"] : [])], { maxBuffer: 20 * 1024 * 1024 });
    if (preview) return res.json(JSON.parse(stdout.trim().split("\n").pop()));
    await sendFile(res, out, "Anschreiben.pdf");
  })
);

// Mit PDF Libre erstellten Lebenslauf wieder öffnen (die Formulardaten stecken als Anhang in der PDF)
api.post(
  "/cv/import",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    try {
      const { stdout } = await run(PYTHON, [CV, "extract", file.path], { maxBuffer: 10 * 1024 * 1024 });
      res.json({ data: JSON.parse(stdout) });
    } catch (e) {
      if (/no-data/.test(e.stderr || ""))
        throw new UserError("Diese PDF wurde nicht mit dem Lebenslauf-Generator von PDF Libre erstellt. Bald kannst du auch andere Lebensläufe importieren.", 422);
      throw e;
    }
  })
);

// Weitere Werkzeuge (pdf_more.py): OCR, Schwärzen, Fotos/HEIC → PDF; PDF/A mit Ghostscript ----
const MORE = path.join(__dirname, "pdf_more.py");
const PW_ERR = "Diese PDF ist passwortgeschützt. Entsperre sie zuerst mit „PDF entsperren“.";

api.post(
  "/ocr",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const out = path.join(req.jobDir, "out.pdf");
    const langs = { deu: "deu+eng", eng: "eng", fra: "fra+eng", mix: "deu+eng+fra" };
    try {
      await run(PYTHON, [MORE, "ocr", file.path, out, langs[req.body.lang] || "deu+eng"]);
    } catch (e) {
      const err = e.stderr || "";
      if (/password/.test(err)) throw new UserError(PW_ERR);
      if (/already-text/.test(err)) throw new UserError("Diese PDF enthält bereits Text – sie ist schon durchsuchbar. Texterkennung ist nur für gescannte Seiten nötig.");
      if (/ocr-missing/.test(err)) throw new UserError("Die Texterkennung ist auf dem Server gerade nicht eingerichtet.", 503);
      throw e;
    }
    await sendFile(res, out, outName(file.originalname, "_durchsuchbar", ".pdf"));
  })
);

api.post(
  "/redact",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const terms = String(req.body.terms || "")
      .split(/[\n,;]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)
      .slice(0, 50);
    const presets = req.body.auto === "no" ? [] : ["email", "phone", "iban"];
    if (!terms.length && !presets.length) throw new UserError("Gib mindestens einen Begriff ein, der geschwärzt werden soll.");
    const optsFile = path.join(req.jobDir, "redact.json");
    await fsp.writeFile(optsFile, JSON.stringify({ terms, presets }));
    const out = path.join(req.jobDir, "out.pdf");
    try {
      await run(PYTHON, [MORE, "redact", file.path, out, optsFile]);
    } catch (e) {
      const err = e.stderr || "";
      if (/password/.test(err)) throw new UserError(PW_ERR);
      if (/nothing-found/.test(err)) throw new UserError("Nichts gefunden: Keiner der Begriffe kommt als Text in der PDF vor. Bei gescannten Dokumenten zuerst „PDF durchsuchbar machen“ (OCR) verwenden.");
      throw e;
    }
    await sendFile(res, out, outName(file.originalname, "_geschwaerzt", ".pdf"));
  })
);

api.post(
  "/photos-to-pdf",
  uploader("photos", { multiple: true }),
  wrap(async (req, res) => {
    const files = requireFiles(req);
    const out = path.join(req.jobDir, "out.pdf");
    try {
      await run(PYTHON, [MORE, "images", out, ...files.map((f) => f.path)]);
    } catch (e) {
      if (/missing-module/.test(e.stderr || "")) throw new UserError("HEIC-Fotos werden auf dem Server gerade nicht unterstützt.", 503);
      if (/cannot identify image|UnidentifiedImageError/.test(e.stderr || "")) throw new UserError("Eines der Bilder konnte nicht gelesen werden.");
      throw e;
    }
    await sendFile(res, out, outName(files[0].originalname, "", ".pdf"));
  })
);

// PDF/A für Behörden, Gerichte und Archivierung: Ghostscript mit sRGB-Farbprofil
let srgbIcc = null;
async function srgbProfile() {
  if (srgbIcc && fs.existsSync(srgbIcc)) return srgbIcc;
  const file = path.join(TMP_ROOT, "srgb.icc");
  if (!fs.existsSync(file)) {
    await fsp.mkdir(TMP_ROOT, { recursive: true });
    await run(PYTHON, ["-c", "import sys; from PIL import ImageCms; open(sys.argv[1],'wb').write(ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes())", file]);
  }
  return (srgbIcc = file);
}

api.post(
  "/pdfa",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const level = req.body.level === "1" ? "1" : req.body.level === "3" ? "3" : "2";
    const icc = await srgbProfile();
    const def = path.join(req.jobDir, "PDFA_def.ps");
    await fsp.writeFile(
      def,
      `%!
[/_objdef {icc_PDFA} /type /stream /OBJ pdfmark
[{icc_PDFA} <</N 3>> /PUT pdfmark
[{icc_PDFA} (${icc}) (r) file /PUT pdfmark
[/_objdef {OutputIntent_PDFA} /type /dict /OBJ pdfmark
[{OutputIntent_PDFA} << /Type /OutputIntent /S /GTS_PDFA1 /DestOutputProfile {icc_PDFA} /OutputConditionIdentifier (sRGB) /Info (sRGB IEC61966-2.1) >> /PUT pdfmark
[{Catalog} <</OutputIntents [ {OutputIntent_PDFA} ]>> /PUT pdfmark
`
    );
    const out = path.join(req.jobDir, "out.pdf");
    try {
      await run(GS, [
        `-dPDFA=${level}`,
        "-dBATCH",
        "-dNOPAUSE",
        "-dQUIET",
        "-dSAFER",
        `--permit-file-read=${icc}`,
        "-dNOOUTERSAVE",
        "-sColorConversionStrategy=RGB",
        "-sProcessColorModel=DeviceRGB",
        "-dPDFACompatibilityPolicy=1",
        "-dAutoRotatePages=/None",
        "-sDEVICE=pdfwrite",
        `-sOutputFile=${out}`,
        def,
        file.path,
      ]);
    } catch (e) {
      if (/password|Encrypt/i.test(e.stderr || "")) throw new UserError(PW_ERR);
      throw e;
    }
    await sendFile(res, out, outName(file.originalname, `_PDFA-${level}b`, ".pdf"));
  })
);

// PDF → PowerPoint (LibreOffice: Text bleibt bearbeitbar) ---------------------------
api.post(
  "/pdf-to-powerpoint",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const out = await sofficeConvert(file.path, req.jobDir, "pptx", "impress_pdf_import");
    // Weißer Hintergrund, sonst zeigt Keynote Folien aus LaTeX/Beamer-PDFs schwarz an
    await run(PYTHON, [path.join(__dirname, "pptx_white_bg.py"), out]);
    await sendFile(res, out, outName(file.originalname, "", ".pptx"));
  })
);

// PDF → Folien mit Design-Auswahl ----------------------------------------------------
// 1) /api/slides/analyze zerlegt die PDF (Bild ohne Text + Textfelder) und hebt das Ergebnis
//    bis zu 30 Minuten auf, damit die Vorschau im Browser live umgestellt werden kann.
// 2) /api/slides/:token/build erzeugt erst beim Herunterladen die PPTX mit den gewählten Optionen.
const SLIDES_TOKEN = /^[0-9a-f-]{36}$/;
const slidesDir = (token) => path.join(TMP_ROOT, "slides-" + token);

api.post(
  "/slides/analyze",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const token = crypto.randomUUID();
    const dir = slidesDir(token);
    await fsp.mkdir(dir, { recursive: true });
    try {
      await run(PYTHON, [path.join(__dirname, "pdf_slides.py"), "analyze", file.path, dir]);
    } catch (e) {
      await fsp.rm(dir, { recursive: true, force: true });
      if (/password/.test(e.stderr || "")) throw new UserError("Diese PDF ist passwortgeschützt. Entsperre sie zuerst mit „PDF entsperren“.");
      if (/missing-module:|ModuleNotFoundError/.test(e.stderr || "")) throw new UserError("PowerPoint-Umwandlung ist auf dem Server noch nicht eingerichtet (Python-Pakete fehlen).", 503);
      const many = /zu viele Seiten:(\d+)/.exec(e.stderr || "");
      if (many) throw new UserError(`Die PDF hat zu viele Seiten (höchstens ${many[1]}). Teile sie zuerst mit „PDF teilen“.`, 413);
      throw e;
    }
    const name = outName(file.originalname, "", ".pptx");
    await fsp.writeFile(path.join(dir, "meta.json"), JSON.stringify({ name }));
    const data = JSON.parse(await fsp.readFile(path.join(dir, "slides.json"), "utf8"));
    res.json({ token, name, ...data });
  })
);

api.post(
  "/slides/:token/build",
  express.json({ limit: "20kb" }),
  wrap(async (req, res) => {
    const { token } = req.params;
    const dir = slidesDir(token);
    if (!SLIDES_TOKEN.test(token) || !fs.existsSync(path.join(dir, "slides.json"))) {
      throw new UserError("Die Vorschau ist abgelaufen. Bitte lade die PDF noch einmal hoch.", 410);
    }
    const b = req.body || {};
    const hex = (v) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : null);
    const opts = {
      pages: Array.isArray(b.pages) ? b.pages.filter((n) => Number.isInteger(n) && n >= 0 && n < 1000).slice(0, 1000) : undefined,
      format: ["4:3", "16:9", "orig"].includes(b.format) ? b.format : "orig",
      bg: hex(b.bg) || "#ffffff",
      accent: hex(b.accent),
      font: typeof b.font === "string" && /^[\p{L}\p{N} -]{1,40}$/u.test(b.font) ? b.font : "orig",
      hideRepeat: b.hideRepeat === true,
    };
    const optsFile = path.join(req.jobDir, "options.json");
    const out = path.join(req.jobDir, "out.pptx");
    await fsp.writeFile(optsFile, JSON.stringify(opts));
    await fsp.utimes(dir, new Date(), new Date()).catch(() => {});
    try {
      await run(PYTHON, [path.join(__dirname, "pdf_slides.py"), "build", dir, optsFile, out]);
    } catch (e) {
      if (/missing-module:|ModuleNotFoundError/.test(e.stderr || "")) throw new UserError("PowerPoint-Umwandlung ist auf dem Server noch nicht eingerichtet (Python-Pakete fehlen).", 503);
      throw e;
    }
    const meta = JSON.parse(await fsp.readFile(path.join(dir, "meta.json"), "utf8"));
    await sendFile(res, out, meta.name);
  })
);

// Bewerbungsmappe: Dokumente, Bilder und Word-Dateien zu einer PDF ------------------
api.post(
  "/bewerbungsmappe",
  uploader("mappe", { multiple: true }),
  wrap(async (req, res) => {
    const files = requireFiles(req);
    const parts = [];
    let originalBytes = 0;
    for (const f of files) {
      const ext = path.extname(f.originalname).toLowerCase();
      const label = path.parse(Buffer.from(f.originalname, "latin1").toString("utf8")).name.replace(/[_-]+/g, " ").trim();
      originalBytes += f.size;
      if ([".jpg", ".jpeg", ".png"].includes(ext)) parts.push({ path: f.path, kind: "image", label });
      else if (ext === ".pdf") parts.push({ path: f.path, kind: "pdf", label });
      else parts.push({ path: await sofficeConvert(f.path, req.jobDir, "pdf"), kind: "pdf", label });
    }
    const b = req.body || {};
    const cover = b.cover === "yes" ? { name: b.name, position: b.position, company: b.company, email: b.email, phone: b.phone, address: b.address } : null;
    for (const [k, v] of Object.entries(cover || {})) cover[k] = String(v || "").slice(0, 120);
    const spec = path.join(req.jobDir, "mappe.json");
    const out = path.join(req.jobDir, "Bewerbung.pdf");
    await fsp.writeFile(spec, JSON.stringify({ files: parts, cover, pageNumbers: b.pageNumbers === "yes", maxMb: Number(b.maxMb) || 0, lang: req.lang }));
    try {
      await run(PYTHON, [path.join(__dirname, "bewerbungsmappe.py"), spec, out]);
    } catch (e) {
      if (/password/.test(e.stderr || "")) throw new UserError("Eine der PDFs ist passwortgeschützt. Entsperre sie zuerst mit „PDF entsperren“.");
      throw e;
    }
    const name = cover && cover.name ? `Bewerbung_${cover.name}` : "Bewerbung";
    await sendFile(res, out, outName(name, "", ".pdf"), { "X-Original-Size": originalBytes, "X-Result-Size": (await fsp.stat(out)).size });
  })
);

// PDF → Word (pdf_to_word.py: pdf2docx bzw. LibreOffice, gescannte Seiten vorher per OCR neu aufgebaut) ---
const PDF_TO_WORD = path.join(__dirname, "pdf_to_word.py");
const OCR_LANGS = { deu: "deu+eng", fra: "fra+eng", mix: "deu+eng+fra", eng: "eng" };
api.post(
  "/pdf-to-word",
  uploader("pdf"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    const out = path.join(req.jobDir, "out.docx");
    const mode = req.body.mode === "exact" ? "exact" : "flow";
    const ocr = req.body.ocr === "off" ? "off" : "auto";
    const lang = OCR_LANGS[req.body.ocr] || "deu+eng";
    // KI-Durchsicht der Scan-Erkennung (gpt-6-luna, ca. 0,2 ct pro Seite): nur für zahlende Nutzer und nur,
    // wenn WORD_SCAN_AI=on gesetzt ist – vorerst aus. Ohne sie: dieselbe Erkennung, nur ohne KI-Korrektur.
    const scanAi = process.env.WORD_SCAN_AI === "on" && aiRouter.enabled && ocr !== "off" && req.user && auth.accessOf(req.user).active;
    const extra = [];
    try {
      if (scanAi) {
        const wd = path.join(req.jobDir, "scan");
        await fsp.mkdir(wd, { recursive: true });
        await run(PYTHON, [PDF_TO_WORD, file.path, out, "--ocr", ocr, "--lang", lang, "--scan-only", wd], { timeout: 6 * 60 * 1000 });
        try {
          await aiRouter.reviewScanPages(wd, path.join(wd, "blocks.json"));
        } catch (e) {
          console.error("Word-Scan-Durchsicht übersprungen:", e.message);
        }
        extra.push("--workdir", wd);
      }
      // Texterkennung braucht ~3–4 s pro gescannter Seite → mehr Zeit als andere Werkzeuge
      await run(PYTHON, [PDF_TO_WORD, file.path, out, "--mode", mode, "--ocr", ocr, "--lang", lang, ...extra], { timeout: 6 * 60 * 1000 });
    } catch (e) {
      const err = e.stderr || "";
      if (/password/.test(err)) throw new UserError(PW_ERR);
      if (/too-many-scans/.test(err)) throw new UserError("Diese PDF hat zu viele gescannte Seiten für eine Umwandlung (höchstens 40). Teile sie zuerst mit „PDF teilen“.");
      if (/ocr-missing/.test(err)) throw new UserError("Die Texterkennung ist auf dem Server gerade nicht eingerichtet.", 503);
      throw e;
    }
    await sendFile(res, out, outName(file.originalname, "", ".docx"));
  })
);

// E-Rechnung anzeigen / prüfen ---------------------------------------------------
// Die Verarbeitung macht der separate E-Rechnung-Dienst (Python, gleicher Server).
// Er liefert eine lesbare PDF mit Prüfergebnis zurück.
const ERECHNUNG_API_URL = (process.env.ERECHNUNG_API_URL || "").replace(/\/$/, "");

api.post(
  "/e-rechnung",
  uploader("einvoice"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    if (!ERECHNUNG_API_URL) throw new UserError("Dieses Werkzeug ist gerade nicht verfügbar.", 503);

    const form = new FormData();
    form.append("file", new Blob([await fsp.readFile(file.path)]), file.originalname);
    let upstream;
    try {
      upstream = await fetch(`${ERECHNUNG_API_URL}/api/v1/render`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new UserError("Der Prüfdienst antwortet gerade nicht. Bitte versuche es gleich noch einmal.", 503);
    }
    if (!upstream.ok) {
      let msg = "Die Datei konnte nicht gelesen werden.";
      try {
        msg = (await upstream.json()).error || msg;
      } catch {
        /* keine JSON-Antwort */
      }
      throw new UserError(
        upstream.status === 422 ? `${msg} Erwartet wird eine XRechnung (XML) oder eine ZUGFeRD-PDF.` : msg,
        upstream.status === 422 ? 422 : 502
      );
    }
    for (const h of ["Content-Disposition", "X-Result-Info", "X-Check-Ok"]) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader("Content-Type", "application/pdf");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  })
);

// E-Rechnung als Daten (für die Anzeige im Browser, in DE/EN/FR) ------------------------
// Gleiche Prüfung wie /e-rechnung, aber als JSON: Rechnung, Prüfergebnisse (mit Code), KoSIT-Ergebnis.
api.post(
  "/e-rechnung-daten",
  uploader("einvoice"),
  wrap(async (req, res) => {
    const [file] = requireFiles(req);
    if (!ERECHNUNG_API_URL) throw new UserError("Dieses Werkzeug ist gerade nicht verfügbar.", 503);
    const form = new FormData();
    form.append("file", new Blob([await fsp.readFile(file.path)]), file.originalname);
    let upstream;
    try {
      upstream = await fetch(`${ERECHNUNG_API_URL}/api/v1/check`, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
    } catch {
      throw new UserError("Der Prüfdienst antwortet gerade nicht. Bitte versuche es gleich noch einmal.", 503);
    }
    let body = {};
    try { body = await upstream.json(); } catch { /* keine JSON-Antwort */ }
    if (!upstream.ok || body.error || !body.invoice) {
      throw new UserError("Die Datei konnte nicht gelesen werden. Erwartet wird eine E-Rechnung: XRechnung, Peppol-UBL (XML) oder eine ZUGFeRD-/Factur-X-PDF.", 422);
    }
    res.json({ format: body.format, invoice: body.invoice, findings: body.findings || [], kosit: body.kosit || null });
  })
);

// E-Rechnung erstellen --------------------------------------------------------------
// Formulardaten (JSON) → E-Rechnung-Dienst → ZUGFeRD-PDF (format=pdf) oder XRechnung-XML (format=xml).
// Der Dienst rechnet alle Summen selbst aus und prüft die Pflichtangaben (EN 16931 / XRechnung).
// Es wird nichts gespeichert: Die Daten gehen nur durch.
api.post(
  "/e-rechnung-erstellen",
  express.json({ limit: "200kb" }),
  wrap(async (req, res) => {
    if (!ERECHNUNG_API_URL) throw new UserError("Dieses Werkzeug ist gerade nicht verfügbar.", 503);
    const format = req.query.format === "xml" ? "xml" : "pdf";
    const draft = req.body && typeof req.body === "object" ? req.body : null;
    if (!draft || !Array.isArray(draft.lines) || draft.lines.length > 200) throw new UserError("Die Rechnungsdaten sind unvollständig.");
    let upstream;
    try {
      upstream = await fetch(`${ERECHNUNG_API_URL}/api/v1/generate?format=${format}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new UserError("Der E-Rechnung-Dienst antwortet gerade nicht. Bitte versuche es gleich noch einmal.", 503);
    }
    if (!upstream.ok) {
      let body = {};
      try { body = await upstream.json(); } catch { /* keine JSON-Antwort */ }
      // 422 mit Liste fehlender Angaben (deutsche Feldnamen) → an den Browser durchreichen
      if (upstream.status === 422 && Array.isArray(body.missing)) return res.status(422).json({ error: "Es fehlen noch Angaben.", missing: body.missing });
      if (upstream.status === 422) throw new UserError("Bitte prüfe deine Eingaben: Zahlen, Datum und mindestens eine Position mit Bezeichnung und Preis.", 422);
      throw new UserError("Die E-Rechnung konnte nicht erstellt werden. Bitte versuche es noch einmal.", 502);
    }
    const cd = upstream.headers.get("Content-Disposition");
    if (cd) res.setHeader("Content-Disposition", cd);
    res.setHeader("Content-Type", format === "xml" ? "application/xml" : "application/pdf");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  })
);

// „Teilen → PDF Libre“ ohne aktiven Service Worker (z. B. direkt nach der Installation): zur Startseite
app.post("/share-target", (req, res) => res.redirect(303, "/"));

// Health-Check: zeigt, welche Programme installiert sind --------------------------------
app.get("/api/health", async (req, res) => {
  const check = async (cmd, args) => {
    try {
      await run(cmd, args, { timeout: 20000 });
      return true;
    } catch {
      return false;
    }
  };
  const [ghostscript, libreoffice, pdf2docx] = await Promise.all([
    check(GS, ["--version"]),
    check(SOFFICE, ["--version"]),
    check(PYTHON, ["-c", "import pdf2docx, numpy"]),
  ]);
  const pymupdf = await check(PYTHON, ["-c", "import pymupdf"]);
  let erechnung = false;
  if (ERECHNUNG_API_URL) {
    try {
      erechnung = (await fetch(`${ERECHNUNG_API_URL}/health`, { signal: AbortSignal.timeout(5000) })).ok;
    } catch {
      erechnung = false;
    }
  }
  res.json({ ok: true, ghostscript, libreoffice, pdf2docx, pymupdf, ai: aiRouter.enabled, erechnung, database: db.enabled, stripe: billing.enabled, payments: payments.enabled });
});

app.use("/api/auth", auth.router());
app.use("/api/billing", billing.router());
app.use("/api/pro", apiLimiter, editorRouter({ run, jobDir, PYTHON, outName, MAX_FILE_MB: MEM_FILE_MB }));
// Fortschritt langer Aufträge (z. B. Übersetzen): Der Browser fragt alle paar Sekunden nach.
// Nur Zähler, keine Inhalte; Einträge verschwinden nach 15 Minuten.
const progress = new Map();
setInterval(() => {
  for (const [k, v] of progress) if (Date.now() - v.t > 15 * 60 * 1000) progress.delete(k);
}, 60 * 1000).unref();
app.get("/api/progress/:id", (req, res) => {
  res.set("Cache-Control", "no-store");
  const p = progress.get(req.params.id);
  res.json(p ? { phase: p.phase, done: p.done, total: p.total } : { phase: "unknown" });
});
app.use("/api/ai", aiRouter({ run, jobDir, PYTHON, outName, uploader, requireFiles, sendFile, sofficeConvert, progress }));

// Agenten-API (Bezahlung pro Aufruf in BSV, siehe server/agent-api.js) – nur wenn AGENT_API_ENABLED=true
if (agentApi.enabled) {
  try {
    app.use("/agent/v1", apiLimiter, agentApi.router({ gsCompress, gsMerge, jobDir, outName, MAX_FILE_MB: MEM_FILE_MB }));
  } catch (e) {
    console.error("Agenten-API nicht gestartet:", e.message);
  }
}
// Folienbilder für die Vorschau (ohne jobDir: der Ordner bleibt bis zum Aufräumen bestehen)
app.get("/api/slides/:token/:img", (req, res) => {
  const { token, img } = req.params;
  if (!SLIDES_TOKEN.test(token) || !/^((dark-)?page|thumb)-\d{3}\.png$/.test(img)) return res.status(404).end();
  const file = path.join(slidesDir(token), img);
  if (!fs.existsSync(file)) return res.status(404).end();
  fsp.utimes(slidesDir(token), new Date(), new Date()).catch(() => {});
  res.setHeader("Cache-Control", "private, max-age=1800");
  res.sendFile(file);
});
app.use("/api", api);

// Alte URLs der ersten Version weiter unterstützen
const legacy = {
  "/compress": "/api/compress",
  "/merge": "/api/merge",
  "/merge-compress": "/api/merge-compress",
  "/pdf-to-docx": "/api/pdf-to-word",
  "/docx-to-pdf": "/api/word-to-pdf",
};
for (const [from, to] of Object.entries(legacy)) {
  app.post(from, (req, res) => res.redirect(307, to));
}

// Fehlerbehandlung -----------------------------------------------------------
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(`[${new Date().toISOString()}] ${req.method} ${req.path}:`, err.stderr || err);
  if (res.headersSent) return;
  const known = err instanceof UserError || err instanceof auth.ApiError;
  const message = status >= 500 && !known ? "Bei der Verarbeitung ist ein Fehler aufgetreten. Bitte versuche es erneut." : err.message;
  if (req.path.startsWith("/api/")) return res.status(status).json({ error: message, code: err instanceof auth.ApiError ? err.code : undefined });
  res.status(status).send(message);
});

// 404
app.use((req, res) => {
  const free404 = path.join(FREE_DIR, "404.html");
  res.status(404).sendFile(!payments.enabled && fs.existsSync(free404) ? free404 : path.join(__dirname, "public", "404.html"));
});

// Liegengebliebene Dateien (z. B. nach Absturz) regelmäßig aufräumen
async function sweep() {
  try {
    const entries = await fsp.readdir(TMP_ROOT, { withFileTypes: true });
    const cutoff = Date.now() - 30 * 60 * 1000;
    await Promise.all(
      entries.map(async (e) => {
        if (activeDirs.has(e.name)) return;
        const p = path.join(TMP_ROOT, e.name);
        const st = await fsp.stat(p).catch(() => null);
        if (st && st.mtimeMs < cutoff) await fsp.rm(p, { recursive: true, force: true });
      })
    );
  } catch {
    /* Ordner existiert noch nicht */
  }
}
fs.mkdirSync(TMP_ROOT, { recursive: true });
setInterval(sweep, 10 * 60 * 1000).unref();
sweep();

db.init()
  .catch((e) => {
    console.error("Datenbank konnte nicht initialisiert werden:", e.message);
    process.exit(1);
  })
  .then(() => app.listen(PORT, () => {
  console.log(`PDF Libre läuft auf http://localhost:${PORT}`);
  console.log(`Prüfe die installierten Programme: http://localhost:${PORT}/api/health`);
  console.log(`Bezahlung: ${payments.enabled ? "an (PDF-Editor mit Pro)" : "aus – alle Werkzeuge kostenlos"}`);
  console.log(`Konten: ${db.enabled ? "an" : "aus (DATABASE_URL fehlt)"} · Stripe: ${billing.enabled ? "an" : "aus (STRIPE_* fehlt)"}`);
  if (agentApi.enabled) console.log(`Agenten-API: http://localhost:${PORT}/agent/v1 (Bezahlung in BSV)`);
}));
