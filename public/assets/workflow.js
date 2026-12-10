/* PDF Libre – PDF automatisieren (Abläufe)
 *
 * Ein Ablauf ist eine Liste von Schritten, die nacheinander auf dieselbe Datei angewendet werden.
 * Jeder Schritt nutzt eine vorhandene Schnittstelle (/api/merge, /api/compress, /api/ocr …) oder läuft im
 * Browser (Seitenzahlen, Wasserzeichen mit pdf-lib). Das Ergebnis eines Schritts ist die Eingabe des nächsten –
 * die Person lädt nur einmal hoch und nur das Endergebnis herunter.
 *
 * Schritt-Schreibweise: "merge", "compress", "maxsize:5" (MB), "ocr", "pagenumbers", "watermark", "pdfa",
 * "protect", "word" (Word ist immer der letzte Schritt, danach ist es keine PDF mehr).
 * Eigene Abläufe: localStorage (nur dieser Browser).
 */
(() => {
  "use strict";
  const root = document.querySelector("[data-workflow]");
  if (!root) return;
  const tr = (text, vars) => {
    const d = window.PL_T || {};
    const out = d[text] != null ? d[text] : text;
    return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : out;
  };
  const $ = (s) => root.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1).replace(".", ",")} MB`);

  const LABEL = {
    merge: () => tr("Zusammenfügen"),
    compress: () => tr("Komprimieren"),
    maxsize: (mb) => tr("Auf höchstens {mb} MB bringen", { mb }),
    ocr: () => tr("Text erkennen (OCR)"),
    pagenumbers: () => tr("Seitenzahlen einfügen"),
    watermark: () => tr("Wasserzeichen „{t}“", { t: tr("ENTWURF") }),
    pdfa: () => tr("PDF/A (Archiv)"),
    protect: () => tr("Mit Passwort schützen"),
    word: () => tr("In Word umwandeln"),
  };
  const label = (step) => {
    const [k, arg] = step.split(":");
    return LABEL[k] ? LABEL[k](arg) : k;
  };

  const state = { steps: [], files: [], url: null, running: false };
  const STORE = "pl-workflows";

  // ------------------------------------------------------------- Schritte bearbeiten
  function normalize(steps) {
    // Word nur als letzter Schritt; Zusammenfügen nur als erster
    const w = steps.filter((s) => s === "word");
    const m = steps.filter((s) => s === "merge");
    const rest = steps.filter((s) => s !== "word" && s !== "merge");
    return [...(m.length ? ["merge"] : []), ...rest, ...(w.length ? ["word"] : [])];
  }

  function render() {
    state.steps = normalize(state.steps);
    const ol = $("[data-steplist]");
    ol.innerHTML = state.steps.length
      ? state.steps
          .map((s, i) => {
            const [k, arg] = s.split(":");
            const size =
              k === "maxsize"
                ? ` <select data-size="${i}" aria-label="${esc(tr("Zielgröße"))}">${[1, 2, 3, 5, 10, 20]
                    .map((mb) => `<option value="${mb}"${String(mb) === arg ? " selected" : ""}>${mb} MB</option>`)
                    .join("")}</select>`
                : "";
            return `<li class="wf-step"><span class="wf-step__n">${i + 1}</span><span class="wf-step__t">${esc(k === "maxsize" ? tr("Auf höchstens") : label(s))}${size}</span>
              <span class="wf-step__a">
                <button type="button" class="btn btn--ghost btn--sm" data-up="${i}" aria-label="${esc(tr("Nach oben"))}" ${i === 0 ? "disabled" : ""}>↑</button>
                <button type="button" class="btn btn--ghost btn--sm" data-down="${i}" aria-label="${esc(tr("Nach unten"))}" ${i === state.steps.length - 1 ? "disabled" : ""}>↓</button>
                <button type="button" class="btn btn--ghost btn--sm" data-del="${i}" aria-label="${esc(tr("Entfernen"))}">✕</button>
              </span></li>`;
          })
          .join("")
      : `<li class="wf-step wf-step--empty">${esc(tr("Noch keine Schritte – wähle oben einen Ablauf oder füge Schritte hinzu."))}</li>`;
    $("[data-pw]").hidden = !state.steps.includes("protect");
    updateRun();
  }

  function updateRun() {
    $("[data-run]").disabled = state.running || !state.files.length || !state.steps.length;
  }

  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.preset) {
      state.steps = b.dataset.steps.split(",");
      root.querySelectorAll(".wf-preset").forEach((x) => x.classList.toggle("is-active", x === b));
      render();
    } else if (b.dataset.up) {
      const i = +b.dataset.up;
      [state.steps[i - 1], state.steps[i]] = [state.steps[i], state.steps[i - 1]];
      render();
    } else if (b.dataset.down) {
      const i = +b.dataset.down;
      [state.steps[i + 1], state.steps[i]] = [state.steps[i], state.steps[i + 1]];
      render();
    } else if (b.dataset.del) {
      state.steps.splice(+b.dataset.del, 1);
      render();
    } else if (b.hasAttribute("data-save")) {
      saveWorkflow();
    } else if (b.dataset.load) {
      const wf = loadSaved()[+b.dataset.load];
      if (wf) {
        state.steps = wf.steps.slice();
        render();
      }
    } else if (b.dataset.forget) {
      const all = loadSaved();
      all.splice(+b.dataset.forget, 1);
      storeSaved(all);
      renderSaved();
    } else if (b.dataset.rm) {
      state.files.splice(+b.dataset.rm, 1);
      renderFiles();
    } else if (b.hasAttribute("data-run")) {
      run();
    }
  });
  root.addEventListener("change", (e) => {
    if (e.target.matches("[data-add]")) {
      if (e.target.value) state.steps.push(e.target.value);
      e.target.value = "";
      render();
    } else if (e.target.dataset.size) {
      state.steps[+e.target.dataset.size] = `maxsize:${e.target.value}`;
    } else if (e.target.matches("[data-input]")) {
      addFiles(Array.from(e.target.files));
      e.target.value = "";
    }
  });

  // ------------------------------------------------------------- gespeicherte Abläufe (nur im Browser)
  function loadSaved() {
    try {
      return JSON.parse(localStorage.getItem(STORE) || "[]");
    } catch {
      return [];
    }
  }
  function storeSaved(all) {
    try {
      localStorage.setItem(STORE, JSON.stringify(all.slice(0, 20)));
    } catch {
      /* privater Modus: dann eben nicht */
    }
  }
  function saveWorkflow() {
    if (!state.steps.length) return;
    const name = (prompt(tr("Name für diesen Ablauf:"), tr("Mein Ablauf")) || "").trim().slice(0, 40);
    if (!name) return;
    const all = loadSaved().filter((w) => w.name !== name);
    all.unshift({ name, steps: state.steps.slice() });
    storeSaved(all);
    renderSaved();
  }
  function renderSaved() {
    const all = loadSaved();
    $("[data-saved]").hidden = !all.length;
    $("[data-saved-list]").innerHTML = all
      .map(
        (w, i) =>
          `<span class="wf-saved__item"><button type="button" class="btn btn--ghost btn--sm" data-load="${i}" title="${esc(w.steps.map(label).join(" → "))}">${esc(w.name)}</button><button type="button" class="btn btn--link btn--sm" data-forget="${i}" aria-label="${esc(tr("Löschen"))}">✕</button></span>`
      )
      .join("");
  }

  // ------------------------------------------------------------- Dateien
  function addFiles(list) {
    const pdfs = list.filter((f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf");
    state.files.push(...pdfs);
    if (pdfs.length < list.length) showError(tr("Nur PDF-Dateien werden hier verarbeitet."));
    else showError("");
    renderFiles();
  }
  function renderFiles() {
    $("[data-files]").innerHTML = state.files
      .map((f, i) => `<li><span>${esc(f.name)}</span><span class="wf-files__s">${fmt(f.size)}</span><button type="button" class="btn btn--link btn--sm" data-rm="${i}" aria-label="${esc(tr("Entfernen"))}">✕</button></li>`)
      .join("");
    updateRun();
  }
  const drop = $("[data-drop]");
  ["dragover", "dragenter"].forEach((ev) =>
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add("is-over");
    })
  );
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove("is-over")));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    addFiles(Array.from(e.dataTransfer.files));
  });

  function showError(msg) {
    const el = $("[data-error]");
    el.textContent = msg;
    el.hidden = !msg;
  }

  // ------------------------------------------------------------- Ausführen
  async function post(endpoint, files, fields = {}) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    for (const f of files) fd.append("file", f, f.name);
    const res = await fetch(endpoint, { method: "POST", body: fd });
    if (!res.ok) {
      let msg = tr("Bei der Verarbeitung ist ein Fehler aufgetreten. Bitte versuche es erneut.");
      try {
        msg = (await res.json()).error || msg;
      } catch {
        /* keine JSON-Antwort */
      }
      throw new Error(msg);
    }
    return res.blob();
  }

  const base = (name) => name.replace(/\.[^.]+$/, "");

  async function stepRun(step, file, all) {
    const [k, arg] = step.split(":");
    const asPdf = (blob, suffix) => new File([blob], `${base(file.name)}${suffix}.pdf`, { type: "application/pdf" });
    switch (k) {
      case "merge":
        if (all.length < 2) return { file, note: tr("nur eine Datei – übersprungen") };
        return { file: asPdf(await post("/api/merge", all), "") };
      case "compress": {
        const out = asPdf(await post("/api/compress", [file], { level: "recommended" }), "");
        return { file: out.size < file.size ? out : file };
      }
      case "maxsize": {
        const limit = (+arg || 5) * 1024 * 1024;
        if (file.size <= limit) return { file, note: tr("schon klein genug") };
        let out = asPdf(await post("/api/compress", [file], { level: "recommended" }), "");
        if (out.size > limit) out = asPdf(await post("/api/compress", [file], { level: "strong" }), "");
        if (out.size >= file.size) out = file;
        return { file: out, note: out.size > limit ? tr("kleiner geht es nicht ohne sichtbaren Qualitätsverlust") : "" };
      }
      case "ocr":
        return { file: asPdf(await post("/api/ocr", [file], { lang: "mix" }), "") };
      case "pdfa":
        return { file: asPdf(await post("/api/pdfa", [file], { level: "2" }), "") };
      case "protect": {
        const pw = $("[data-password]").value;
        if (pw.length < 4) throw new Error(tr("Bitte gib ein Passwort mit mindestens 4 Zeichen ein."));
        return { file: asPdf(await post("/api/protect", [file], { password: pw }), "") };
      }
      case "word": {
        const blob = await post("/api/pdf-to-word", [file], { mode: "flow", ocr: "mix" });
        return { file: new File([blob], `${base(file.name)}.docx`, { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }) };
      }
      case "pagenumbers":
        return { file: asPdf(await pageNumbers(file), "") };
      case "watermark":
        return { file: asPdf(await watermark(file, tr("ENTWURF")), "") };
      default:
        return { file };
    }
  }

  // Im Browser (pdf-lib): Seitenzahlen „1 / 12“ unten mittig
  async function pageNumbers(file) {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
    const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pages = doc.getPages();
    pages.forEach((p, i) => {
      const { width } = p.getSize();
      const t = `${i + 1} / ${pages.length}`;
      const size = 9;
      p.drawText(t, { x: width / 2 - font.widthOfTextAtSize(t, size) / 2, y: 18, size, font, color: rgb(0.35, 0.35, 0.35) });
    });
    return new Blob([await doc.save()], { type: "application/pdf" });
  }

  // Im Browser (pdf-lib): schräges, halbtransparentes Wasserzeichen
  async function watermark(file, text) {
    const { PDFDocument, StandardFonts, rgb, degrees } = window.PDFLib;
    const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    for (const p of doc.getPages()) {
      const { width, height } = p.getSize();
      const size = Math.min(width, height) / 7;
      const w = font.widthOfTextAtSize(text, size);
      const a = Math.atan2(height, width);
      p.drawText(text, {
        x: width / 2 - (w / 2) * Math.cos(a) + (size / 3) * Math.sin(a),
        y: height / 2 - (w / 2) * Math.sin(a) - (size / 3) * Math.cos(a),
        size,
        font,
        color: rgb(0.75, 0.1, 0.1),
        opacity: 0.18,
        rotate: degrees((a * 180) / Math.PI),
      });
    }
    return new Blob([await doc.save()], { type: "application/pdf" });
  }

  async function run() {
    if (state.running) return;
    showError("");
    state.running = true;
    updateRun();
    $("[data-done]").hidden = true;
    const log = $("[data-log]");
    log.hidden = false;
    log.innerHTML = state.steps.map((s, i) => `<li data-li="${i}"><span class="wf-log__s">○</span> ${esc(label(s))}<span class="wf-log__n"></span></li>`).join("");
    const mark = (i, sym, note, cls) => {
      const li = log.querySelector(`[data-li="${i}"]`);
      li.className = cls || "";
      li.querySelector(".wf-log__s").textContent = sym;
      li.querySelector(".wf-log__n").textContent = note ? ` – ${note}` : "";
    };
    let file = state.files[0];
    const start = state.files.reduce((s, f) => s + f.size, 0);
    try {
      for (let i = 0; i < state.steps.length; i++) {
        mark(i, "…", tr("läuft"), "is-run");
        const r = await stepRun(state.steps[i], file, state.files);
        file = r.file;
        mark(i, "✓", [r.note, fmt(file.size)].filter(Boolean).join(" · "), "is-ok");
      }
      if (state.url) URL.revokeObjectURL(state.url);
      state.url = URL.createObjectURL(file);
      const a = $("[data-download]");
      a.href = state.url;
      a.download = file.name;
      a.textContent = tr("Herunterladen ({s})", { s: fmt(file.size) }) + (file.size < start && file.name.endsWith(".pdf") ? ` · ${tr("vorher {s}", { s: fmt(start) })}` : "");
      $("[data-done]").hidden = false;
      a.focus();
    } catch (e) {
      const cur = log.querySelector(".is-run");
      if (cur) {
        cur.className = "is-err";
        cur.querySelector(".wf-log__s").textContent = "✕";
        cur.querySelector(".wf-log__n").textContent = "";
      }
      showError(e.message || String(e));
    } finally {
      state.running = false;
      updateRun();
    }
  }

  // Start: Ablauf aus der Adresse (?ablauf=email) oder „Fertig für E-Mail“
  const want = new URLSearchParams(location.search).get("ablauf");
  const first = (want && root.querySelector(`[data-preset="${CSS.escape(want)}"]`)) || root.querySelector("[data-preset]");
  if (first) first.click();
  else render();
  renderSaved();
})();
