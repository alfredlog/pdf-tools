/* GiroCode (EPC-QR-Code) für Überweisungen – komplett im Browser.
 *
 * Aufbau:
 *  payload()   baut den Inhalt nach EPC-Standard (European Payments Council, Version 002):
 *              BCD / 002 / 1 (UTF-8) / SCT / BIC / Name / IBAN / EUR-Betrag / Zweck / Referenz / Text
 *  render()    zeichnet den QR-Code (Bibliothek qrcode-generator, Fehlerkorrektur M) als SVG-Vorschau
 *  Download    als PNG (hohe Auflösung) oder SVG
 *  Auf PDF     setzt den Code mit pdf-lib auf eine Seite einer vorhandenen Rechnung (Position wählbar),
 *              Vorschau der Seite mit pdf.js – nichts wird hochgeladen.
 */
(() => {
  "use strict";
  const root = document.querySelector("[data-girocode]");
  if (!root || !window.qrcode) return;
  const tr = (text, vars) => {
    const d = window.PL_T || {};
    const out = d[text] != null ? d[text] : text;
    return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : out;
  };
  const $ = (s) => root.querySelector(s);
  const STORE = "pl_girocode";

  // ------------------------------------------------------------------ Prüfungen
  const cleanIban = (s) => String(s || "").replace(/\s+/g, "").toUpperCase();
  function ibanOk(iban) {
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
    const re = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => c.charCodeAt(0) - 55);
    let rest = 0;
    for (const ch of re) rest = (rest * 10 + Number(ch)) % 97; // Modulo 97 Ziffer für Ziffer (Zahl zu groß für Number)
    return rest === 1;
  }
  const amountOf = (s) => {
    const t = String(s || "").trim().replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
  };

  // ------------------------------------------------------------------ Inhalt nach EPC069-12
  function read() {
    const v = (k) => ($(`[data-f="${k}"]`).value || "").trim();
    return { name: v("name"), iban: cleanIban(v("iban")), bic: v("bic").replace(/\s+/g, "").toUpperCase(), amount: amountOf(v("amount")), text: v("text") };
  }
  function check(d) {
    const errs = [];
    if (!d.name) errs.push(["name", tr("Bitte den Namen des Empfängers eintragen.")]);
    if (d.name.length > 70) errs.push(["name", tr("Der Name darf höchstens 70 Zeichen lang sein.")]);
    if (!ibanOk(d.iban)) errs.push(["iban", tr("Die IBAN ist nicht gültig – bitte prüfen.")]);
    if (d.bic && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(d.bic)) errs.push(["bic", tr("Die BIC hat 8 oder 11 Zeichen.")]);
    if (d.amount !== null && (Number.isNaN(d.amount) || d.amount < 0.01 || d.amount > 999999999.99)) errs.push(["amount", tr("Bitte einen Betrag zwischen 0,01 und 999.999.999,99 € eintragen – oder das Feld leer lassen.")]);
    if (d.text.length > 140) errs.push(["text", tr("Der Verwendungszweck darf höchstens 140 Zeichen lang sein.")]);
    return errs;
  }
  const payload = (d) => ["BCD", "002", "1", "SCT", d.bic, d.name, d.iban, d.amount ? "EUR" + d.amount.toFixed(2) : "", "", "", d.text, ""].join("\n").replace(/\n+$/, "");

  function makeQr(text) {
    qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];
    const qr = qrcode(0, "M"); // Version automatisch, Fehlerkorrektur M (vom Standard verlangt)
    qr.addData(text, "Byte");
    qr.make();
    return qr;
  }
  function svgOf(qr, px = 6) {
    const n = qr.getModuleCount(), q = 4, size = (n + q * 2) * px;
    let path = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${(c + q) * px} ${(r + q) * px}h${px}v${px}h-${px}z`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  }
  function pngOf(qr, px = 12) {
    const n = qr.getModuleCount(), q = 4, size = (n + q * 2) * px;
    const cv = document.createElement("canvas");
    cv.width = cv.height = size;
    const g = cv.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, size, size);
    g.fillStyle = "#000";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + q) * px, (r + q) * px, px, px);
    return cv;
  }

  // ------------------------------------------------------------------ Vorschau
  let current = null;
  function render() {
    const d = read();
    root.querySelectorAll("[data-err]").forEach((e) => (e.textContent = ""));
    root.querySelectorAll("[data-f]").forEach((e) => e.removeAttribute("aria-invalid"));
    const errs = check(d).filter(([k]) => $(`[data-f="${k}"]`).value.trim() || k === "amount");
    errs.forEach(([k, msg]) => {
      $(`[data-err="${k}"]`).textContent = msg;
      $(`[data-f="${k}"]`).setAttribute("aria-invalid", "true");
    });
    const ready = !check(d).length;
    $("[data-preview]").innerHTML = ready ? svgOf((current = makeQr(payload(d)))) : `<p class="gc-empty">${tr("Name und IBAN eintragen – der Code erscheint hier.")}</p>`;
    if (!ready) current = null;
    $("[data-summary]").textContent = ready
      ? [d.name, d.iban.replace(/(.{4})/g, "$1 ").trim(), d.amount ? d.amount.toLocaleString(document.documentElement.lang || "de", { style: "currency", currency: "EUR" }) : tr("Betrag frei wählbar"), d.text].filter(Boolean).join(" · ")
      : "";
    root.querySelectorAll("[data-needs-code]").forEach((b) => (b.disabled = !ready));
    try {
      localStorage.setItem(STORE, JSON.stringify({ name: d.name, iban: $('[data-f="iban"]').value, bic: d.bic }));
    } catch {
      /* egal */
    }
    if (pdfBytes) drawPage();
  }
  root.querySelectorAll("[data-f]").forEach((el) => el.addEventListener("input", render));
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || "null");
    if (s) ["name", "iban", "bic"].forEach((k) => s[k] && ($(`[data-f="${k}"]`).value = s[k]));
  } catch {
    /* egal */
  }

  const save = (blob, name) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  $("[data-png]").addEventListener("click", () => current && pngOf(current).toBlob((b) => save(b, "GiroCode.png")));
  $("[data-svg]").addEventListener("click", () => current && save(new Blob([svgOf(current, 10)], { type: "image/svg+xml" }), "GiroCode.svg"));

  // ------------------------------------------------------------------ Auf eine Rechnung (PDF) setzen
  let pdfBytes = null, pdfName = "", pdfDoc = null;
  const pos = () => $("[data-pos]").value;
  const sizeMm = () => Number($("[data-size]").value) || 30;
  const pageNo = () => ($("[data-page]").value === "first" ? 1 : pdfDoc ? pdfDoc.numPages : 1);

  // Position in PDF-Punkten (Ursprung unten links); 1 mm = 72/25.4 pt, Rand 12 mm
  function place(w, h) {
    const s = (sizeMm() * 72) / 25.4, m = (12 * 72) / 25.4, cap = 11;
    const x = pos().endsWith("left") ? m : w - m - s;
    const y = pos().startsWith("top") ? h - m - s - cap : m + cap;
    return { x, y, s, cap };
  }

  async function drawPage() {
    if (!pdfDoc || !window.pdfjsLib) return;
    const page = await pdfDoc.getPage(pageNo());
    const vp = page.getViewport({ scale: 1 });
    const box = $("[data-pdfview]");
    const scale = Math.min(1.6, (box.clientWidth || 400) / vp.width);
    const v = page.getViewport({ scale });
    const cv = $("[data-pdfcanvas]");
    cv.width = v.width;
    cv.height = v.height;
    await page.render({ canvasContext: cv.getContext("2d"), viewport: v }).promise;
    if (!current) return;
    const p = place(vp.width, vp.height);
    const g = cv.getContext("2d");
    g.drawImage(pngOf(current, 4), p.x * scale, (vp.height - p.y - p.s) * scale, p.s * scale, p.s * scale);
    if ($("[data-caption]").checked) {
      g.fillStyle = "#000";
      g.font = `${8 * scale}px sans-serif`;
      g.textAlign = "center";
      g.fillText("Zahlen mit Code", (p.x + p.s / 2) * scale, (vp.height - p.y + p.cap - 2) * scale);
    }
  }

  $("[data-pdffile]").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    pdfBytes = new Uint8Array(await f.arrayBuffer());
    pdfName = f.name.replace(/\.pdf$/i, "");
    try {
      pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.js";
      pdfDoc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
    } catch {
      pdfBytes = null;
      $("[data-pdfstatus]").textContent = tr("Diese PDF konnte nicht geöffnet werden.");
      return;
    }
    $("[data-pdfstatus]").textContent = f.name;
    $("[data-pdfwork]").hidden = false;
    drawPage();
  });
  ["[data-pos]", "[data-size]", "[data-page]", "[data-caption]"].forEach((s) => $(s).addEventListener("change", drawPage));

  $("[data-pdfsave]").addEventListener("click", async () => {
    if (!pdfBytes || !current || !window.PDFLib) return;
    const doc = await PDFLib.PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const page = doc.getPage(pageNo() - 1);
    const { width, height } = page.getSize();
    const png = await doc.embedPng(await new Promise((ok) => pngOf(current, 8).toBlob((b) => b.arrayBuffer().then(ok))));
    const p = place(width, height);
    page.drawImage(png, { x: p.x, y: p.y, width: p.s, height: p.s });
    if ($("[data-caption]").checked) {
      const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
      const t = "Zahlen mit Code";
      page.drawText(t, { x: p.x + p.s / 2 - font.widthOfTextAtSize(t, 8) / 2, y: p.y - p.cap + 2, size: 8, font });
    }
    save(new Blob([await doc.save()], { type: "application/pdf" }), `${pdfName}_GiroCode.pdf`);
  });

  render();
})();
