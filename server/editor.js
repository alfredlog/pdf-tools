/**
 * PDF-Editor (Pro): Export der im Browser erstellten Änderungen.
 * Die eigentliche Arbeit macht pdf_edit.py (PyMuPDF): Inhalte echt entfernen, neue Elemente zeichnen.
 */
const express = require("express");
const multer = require("multer");
const path = require("path");
const fsp = require("fs/promises");
const crypto = require("crypto");
const { requireAccess, requireDb, ApiError } = require("./auth");
const payments = require("./payments");
const { execFile } = require("child_process");
const { rateLimit } = require("express-rate-limit");
const ai = require("./ai");

// Prompt für die eine KI-Anfrage je gescannter Seite: unsichere Wörter gegenlesen + Schriften erkennen
const SCAN_EDIT_PROMPT = `Du hilfst einem PDF-Editor, Text auf einer gescannten Seite zu ändern. Du bekommst das Seitenbild, Beispielzeilen je Schrift-Gruppe (in voller Auflösung) und eine Liste von Zeilen, bei denen die Texterkennung unsicher war.
Aufgabe 1 – "fix": Korrigiere NUR Erkennungsfehler in den unsicheren Zeilen (z. B. „Kundigung“ → „Kündigung“, „0rt“ → „Ort“, falsche Sonderzeichen), genau so, wie es auf dem Bild steht. Nichts umformulieren, nichts ergänzen, Ziffern nie ändern. Gib nur Zeilen zurück, die du wirklich änderst.
Aufgabe 2 – "fonts": Erkenne für jede Gruppe die Schriftart der Beispielzeile. Wähle 3 Kandidaten, ähnlichste zuerst, NUR aus der Liste der verfügbaren Schriften (oder Arial, Times New Roman, Calibri, Cambria, Courier New – diese haben Ersatzschriften).
Antworte nur mit JSON: {"fix":{"l3":"…"},"fonts":{"g0":["…","…","…"]}}`;

// Installierte Schriftfamilien (einmal gelesen) – ohne Symbol-, Emoji-, Mathe- und asiatische Schriften
let fontFamilies = null;
function installedFamilies() {
  if (fontFamilies) return Promise.resolve(fontFamilies);
  return new Promise((resolve) =>
    execFile("fc-list", [":", "family"], { timeout: 5000 }, (err, out) => {
      const names = new Set();
      for (const line of String(out || "").split("\n")) {
        const n = line.split(",")[0].trim();
        if (n && !/emoji|symbol|math|cjk|gothic|mincho|ipa|wingding|dingbat|opensymbol|ex$/i.test(n)) names.add(n);
      }
      fontFamilies = [...names].sort().slice(0, 300);
      resolve(fontFamilies);
    })
  );
}

module.exports = function editorRouter({ run, jobDir, PYTHON, outName, MAX_FILE_MB }) {
  const r = express.Router();
  const sysFonts = new Map(); // id → Pfad einer Systemschrift (nur von fc-match gelieferte Dateien)
  const FONT_DIRS = ["/usr/share/fonts/", "/usr/local/share/fonts/", "/usr/share/texmf/fonts/", "/usr/share/texlive/"];

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, req.jobDir),
      filename: (req, file, cb) => {
        if (file.fieldname === "file") return cb(null, "source.pdf");
        const ext = file.mimetype === "image/png" ? ".png" : ".jpg";
        cb(null, `img-${crypto.randomUUID()}${ext}`);
      },
    }),
    limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 41, fieldSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (file.fieldname === "file" && path.extname(file.originalname).toLowerCase() === ".pdf") return cb(null, true);
      if (file.fieldname === "images" && ["image/png", "image/jpeg"].includes(file.mimetype)) return cb(null, true);
      cb(new ApiError("Ungültige Datei im Upload."));
    },
  }).fields([
    { name: "file", maxCount: 1 },
    { name: "images", maxCount: 40 },
  ]);

  // Mit Bezahlung: Konto + Zugang prüfen. Ohne: kostenlos für alle, auch ohne Datenbank.
  const access = payments.enabled ? [requireDb, requireAccess] : [];

  // Schriftdatei → Adresse für die Vorschau (nur Dateien, die fontconfig geliefert hat)
  function fontUrl(file) {
    if (!FONT_DIRS.some((d) => file.startsWith(d))) return null;
    const id = crypto.createHash("sha1").update(file).digest("hex").slice(0, 16);
    sysFonts.set(id, file);
    return `/api/pro/sysfont/${id}${path.extname(file).toLowerCase()}`;
  }

  r.post("/export", ...access, jobDir, (req, res, next) =>
    upload(req, res, async (err) => {
      try {
        if (err) {
          if (err.code === "LIMIT_FILE_SIZE") throw new ApiError(`Eine Datei ist größer als ${MAX_FILE_MB} MB.`, 413);
          throw err instanceof ApiError ? err : new ApiError("Upload fehlgeschlagen.");
        }
        let spec;
        try {
          spec = JSON.parse(req.body.spec || "");
        } catch {
          throw new ApiError("Die Bearbeitung konnte nicht gelesen werden.");
        }
        if (!Array.isArray(spec.pages) || !spec.pages.length) throw new ApiError("Das Dokument hat keine Seiten.");

        // Bild-Platzhalter ("images[3]") auf die gespeicherten Dateinamen abbilden
        const images = (req.files && req.files.images) || [];
        for (const page of spec.pages) {
          for (const item of page.items || []) {
            if (item.type === "image") {
              const f = images[Number(item.image)];
              item.file = f ? f.filename : "";
            }
          }
        }
        const specPath = path.join(req.jobDir, "spec.json");
        await fsp.writeFile(specPath, JSON.stringify(spec));

        const source = req.files && req.files.file && req.files.file[0];
        const out = path.join(req.jobDir, "out.pdf");
        try {
          await run(PYTHON, [path.join(__dirname, "..", "pdf_edit.py"), specPath, source ? source.path : "-", out, req.jobDir]);
        } catch (e) {
          if (/password/.test(e.stderr || "")) throw new ApiError("Diese PDF ist passwortgeschützt. Entsperre sie zuerst.");
          throw e;
        }
        const name = source ? outName(source.originalname, "_bearbeitet", ".pdf") : "Neues_Dokument.pdf";
        res.download(out, name);
      } catch (e) {
        next(e);
      }
    })
  );

  // ---------------------------------------------------------------------------
  // Schriften für die Editor-Vorschau: dieselben Schriften wie beim Export,
  // damit die Vorschau auf jedem Gerät gleich aussieht (unabhängig von installierten Schriften).
  // ---------------------------------------------------------------------------

  const uploadPdf = multer({
    storage: multer.diskStorage({ destination: (req, file, cb) => cb(null, req.jobDir), filename: (req, file, cb) => cb(null, "source.pdf") }),
    limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => (file.fieldname === "file" ? cb(null, true) : cb(new ApiError("Ungültige Datei im Upload."))),
  }).single("file");

  r.post("/fonts", jobDir, (req, res, next) =>
    uploadPdf(req, res, async (err) => {
      try {
        if (err) throw err instanceof ApiError ? err : new ApiError("Upload fehlgeschlagen.");
        if (!req.file) throw new ApiError("Keine PDF erhalten.");
        const out = path.join(req.jobDir, "fonts.json");
        await run(PYTHON, [path.join(__dirname, "..", "pdf_fonts.py"), req.file.path, out]);
        const data = JSON.parse(await fsp.readFile(out, "utf8"));
        for (const info of Object.values(data.fonts || {})) {
          for (const [variant, file] of Object.entries(info.fallback || {})) {
            if (!FONT_DIRS.some((d) => file.startsWith(d))) {
              delete info.fallback[variant];
              continue;
            }
            const id = crypto.createHash("sha1").update(file).digest("hex").slice(0, 16);
            sysFonts.set(id, file);
            info.fallback[variant] = `/api/pro/sysfont/${id}${path.extname(file).toLowerCase()}`;
          }
        }
        res.json(data);
      } catch (e) {
        next(e);
      }
    })
  );

  // ---------------------------------------------------------------------------
  // „Text ändern“ auf gescannten Seiten und Fotos: Der Browser schickt das Seitenbild,
  // ocr_scan.py erkennt Zeilen, Schrift-Gruppen und Farben; dazwischen eine KI-Anfrage je Seite
  // (unsichere Wörter gegenlesen, Schriften erkennen). Die KI schlägt nur vor – die Schrift wählt
  // am Ende ein Pixelvergleich im Python-Skript.
  // ---------------------------------------------------------------------------
  const ocrLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 40, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Zu viele Seiten in kurzer Zeit. Bitte warte ein paar Minuten." } });
  const uploadPage = multer({
    storage: multer.diskStorage({ destination: (req, file, cb) => cb(null, req.jobDir), filename: (req, file, cb) => cb(null, "page.jpg") }),
    limits: { fileSize: 15 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => (file.fieldname === "page" && file.mimetype === "image/jpeg" ? cb(null, true) : cb(new ApiError("Ungültige Datei im Upload."))),
  }).single("page");
  const LANGS = { de: "deu+eng", en: "eng+deu", fr: "fra+eng+deu" };

  r.post("/ocr-lines", ocrLimiter, jobDir, (req, res, next) =>
    uploadPage(req, res, async (err) => {
      try {
        if (err) throw err instanceof ApiError ? err : new ApiError("Upload fehlgeschlagen.");
        if (!req.file) throw new ApiError("Kein Seitenbild erhalten.");
        const w = Number(req.body.width), h = Number(req.body.height);
        if (!(w > 10 && w < 20000 && h > 10 && h < 20000)) throw new ApiError("Ungültige Seitengröße.");
        const lang = LANGS[req.body.lang] || LANGS.de;
        const script = path.join(__dirname, "..", "ocr_scan.py");
        const dir = req.jobDir;
        try {
          await run(PYTHON, [script, "prepare", req.file.path, String(w), String(h), lang, dir]);
        } catch (e) {
          if (/tesseract/i.test(e.stderr || "")) throw new ApiError("Die Texterkennung ist auf dem Server nicht verfügbar.", 503);
          throw e;
        }
        const prep = JSON.parse(await fsp.readFile(path.join(dir, "prep.json"), "utf8"));
        let hints = {};
        // EDIT_SCAN_AI=off schaltet die KI ab – dann nur Texterkennung + Pixelvergleich mit gängigen Schriften
        if (ai.enabled && process.env.EDIT_SCAN_AI !== "off" && prep.lines.length) {
          try {
            const sc = prep.aiScale;
            const unsure = prep.lines.filter((l) => l.conf < 80).slice(0, 40);
            const list = unsure.map((l) => `${l.id} [${l.box.map((v) => Math.round(v * sc)).join(",")}] ${l.text}`).join("\n");
            const img = async (f) => `data:image/jpeg;base64,${(await fsp.readFile(path.join(dir, f))).toString("base64")}`;
            const content = [
              { type: "text", text: `Verfügbare Schriften: ${(await installedFamilies()).join(", ")}\n\nUnsichere Zeilen (id [x0,y0,x1,y1 im Seitenbild] Text):\n${list || "(keine)"}` },
              { type: "image_url", image_url: { url: await img("ai_page.jpg"), detail: "high" } },
            ];
            for (const g of prep.groups) {
              content.push({ type: "text", text: `Beispielzeile Gruppe ${g.id}:` });
              content.push({ type: "image_url", image_url: { url: await img(`ai_${g.id}.jpg`), detail: "high" } });
            }
            hints = JSON.parse(await ai.chat([{ role: "system", content: SCAN_EDIT_PROMPT }, { role: "user", content }], { json: true, maxTokens: 2500 }));
          } catch (e) {
            console.error("KI bei der Scan-Erkennung:", e.message); // ohne KI weitermachen
            hints = {};
          }
        }
        await fsp.writeFile(path.join(dir, "ai.json"), JSON.stringify(hints || {}));
        await run(PYTHON, [script, "finish", dir, path.join(dir, "ai.json"), path.join(dir, "out.json")]);
        const out = JSON.parse(await fsp.readFile(path.join(dir, "out.json"), "utf8"));
        // Schriften wie bei /fonts beschreiben, damit der Editor sie für die Vorschau lädt
        const fonts = {};
        for (const [family, files] of Object.entries(out.fontFiles || {})) {
          const fallback = {};
          for (const [variant, file] of Object.entries(files)) {
            const url = fontUrl(file);
            if (url) fallback[variant] = url;
          }
          fonts[`scan:${family}`] = { family, generic: /mono|courier/i.test(family) ? "cour" : "helv", bold: false, italic: false, embedded: null, codepoints: [], fallback };
        }
        res.json({ angle: out.angle, lines: out.lines, fonts });
      } catch (e) {
        next(e);
      }
    })
  );

  r.get("/sysfont/:id", (req, res) => {
    const file = sysFonts.get(String(req.params.id).replace(/\.(ttf|otf)$/i, ""));
    if (!file) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=2592000, immutable");
    res.sendFile(file);
  });

  return r;
};
