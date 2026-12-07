/* Arbeitszeugnis entschlüsseln: Datei oder Text → /api/ai/zeugnis → Formulierungen mit Bedeutung und Note.
 * Die KI liefert Zitate; der Server behält nur Zitate, die wirklich im Zeugnis stehen.
 * Ergebnis: Gesamtnote, Zusammenfassung, Formulierungen nach Bereich (mit Ampelfarbe), fehlende Teile, Tipps.
 */
(() => {
  "use strict";
  const root = document.querySelector("[data-zeugnis]");
  if (!root) return;
  const tr = (text, vars) => {
    const d = window.PL_T || {};
    const out = d[text] != null ? d[text] : text;
    return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : out;
  };
  const $ = (s) => root.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const show = (name) => root.querySelectorAll("[data-stage]").forEach((s) => (s.hidden = s.dataset.stage !== name));
  let file = null;

  const fileInput = $("[data-file]");
  fileInput.addEventListener("change", () => {
    file = fileInput.files[0] || null;
    $("[data-filename]").textContent = file ? file.name : "";
    if (file) $("[data-text]").value = "";
  });
  const drop = $("[data-drop]");
  ["dragover", "dragenter"].forEach((t) => drop.addEventListener(t, (e) => (e.preventDefault(), drop.classList.add("is-over"))));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("is-over")));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) {
      file = f;
      $("[data-filename]").textContent = f.name;
    }
  });
  const tone = (g) => (g == null ? "" : g <= 2 ? "good" : g <= 3 ? "mid" : "bad");
  const fmt = (g) => (g == null ? "–" : g.toLocaleString(document.documentElement.lang || "de", { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
  const AREAS = ["Tätigkeit", "Leistung", "Verhalten", "Schluss", "Sonstiges"];
  const AREA_LABEL = { Tätigkeit: "Tätigkeit", Leistung: "Leistung", Verhalten: "Verhalten", Schluss: "Schlussformel", Sonstiges: "Sonstiges" };

  function result(d) {
    $("[data-grade]").textContent = fmt(d.overall);
    $("[data-grade]").className = `zg-grade zg-grade--${tone(d.overall)}`;
    $("[data-label]").textContent = d.label || "";
    $("[data-summary]").textContent = d.summary || "";
    const by = {};
    d.phrases.forEach((p) => (by[AREAS.includes(p.area) ? p.area : "Sonstiges"] ||= []).push(p));
    $("[data-phrases]").innerHTML =
      AREAS.filter((a) => by[a])
        .map(
          (a) => `<h3>${esc(tr(AREA_LABEL[a]))}</h3><ul class="zg-list">${by[a]
            .map(
              (p) => `<li class="zg-item zg-item--${tone(p.grade)}">
            <span class="zg-chip">${fmt(p.grade)}</span>
            <div><q>${esc(p.quote)}</q><p>${p.flag ? `<strong class="zg-flag">⚠ ${esc(tr("Achtung"))}:</strong> ` : ""}${esc(p.meaning)}</p></div></li>`
            )
            .join("")}</ul>`
        )
        .join("") || `<p>${esc(tr("Keine typischen Zeugnisformulierungen gefunden."))}</p>`;
    const list = (sel, items) => {
      $(sel).innerHTML = items.map((x) => `<li>${esc(x)}</li>`).join("");
      $(sel).closest("[data-box]").hidden = !items.length;
    };
    list("[data-missing]", d.missing);
    list("[data-tips]", d.tips);
    show("result");
    root.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  $("[data-run]").addEventListener("click", async () => {
    const text = $("[data-text]").value.trim();
    $("[data-error]").textContent = "";
    if (!file && text.length < 120) {
      $("[data-error]").textContent = tr("Bitte lade ein Arbeitszeugnis hoch oder füge seinen Text ein.");
      return;
    }
    const fd = new FormData();
    if (file) fd.append("file", file, file.name);
    else fd.append("text", text);
    show("busy");
    try {
      const res = await fetch("/api/ai/zeugnis", { method: "POST", body: fd, headers: { "X-PL-Lang": document.documentElement.lang || "de" } });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || tr("Die Auswertung ist fehlgeschlagen. Bitte versuche es noch einmal."));
      result(j);
    } catch (e) {
      show("pick");
      $("[data-error]").textContent = e.message;
    }
  });
  $("[data-again]").addEventListener("click", () => {
    file = null;
    $("[data-filename]").textContent = "";
    show("pick");
  });
  $("[data-print]").addEventListener("click", () => window.print());
})();
