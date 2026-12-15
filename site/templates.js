const config = require("./config");
const { tools, categories } = require("./tools");

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// ---------------------------------------------------------------------------
// Sprachen: Deutsch unter /, Englisch unter /en/, Französisch unter /fr/
// Texte der Oberfläche: T("deutscher Text") → Übersetzung aus site/i18n/<sprache>.js (Schlüssel = deutscher Text)
// ---------------------------------------------------------------------------
const I18N = { en: require("./i18n/en"), fr: require("./i18n/fr") };
const LANGS = ["de", "en", "fr"];
const LANG_NAMES = { de: "Deutsch", en: "English", fr: "Français" };
const LOCALES = { de: "de_DE", en: "en_US", fr: "fr_FR" };
// Werkzeuge mit eigener, großer Oberfläche werden in einer späteren Phase übersetzt; bis dahin verlinken /en/ und /fr/ auf die deutsche Seite
const NOT_YET = new Set([]);
let LANG = "de";
const MISSING = new Set();
function T(text, vars) {
  let out = text;
  if (LANG !== "de") {
    const d = I18N[LANG].ui;
    if (d[text] != null) out = d[text];
    else MISSING.add(text);
  }
  return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : out;
}
const BASE_TOOLS = new Map(tools.map((t) => [t.slug, structuredClone(t)]));
const RAW_LANDINGS = require("./landings").landings;
// Artikel: [[Überschrift, Absatz, …], …] → [{ h, p: [...] }]
/** Vergleichstabelle in einem Ratgeber-Abschnitt: { head: [...], rows: [[...], ...] } */
const articleTable = (tb) =>
  `<div class="cmp-wrap"><table class="cmp"><thead><tr>${tb.head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${tb.rows
    .map((r) => `<tr>${r.map((c, i) => (i ? `<td>${esc(c)}</td>` : `<th scope="row">${esc(c)}</th>`)).join("")}</tr>`)
    .join("")}</tbody></table></div>\n  `;
const toArticle = (a) => (a || []).map((x) => (Array.isArray(x) ? { h: x[0], p: x.slice(1) } : x));
function availableIn(slug, lang) {
  if (lang === "de" || slug === "" || slug === "404" || slug === "bewerbung") return true;
  const land = RAW_LANDINGS.find((l) => l.slug === slug);
  if (land) return !!(I18N[lang].landings || {})[slug] && availableIn(land.base, lang);
  const b = BASE_TOOLS.get(slug);
  return !!(b && I18N[lang].tools[slug] && !NOT_YET.has(b.ui.mode));
}
const url = (slug, lang = LANG) => {
  if (lang !== "de" && !availableIn(slug, lang)) lang = "de"; // noch nicht übersetzt → deutsche Seite
  const pre = lang === "de" ? "" : "/" + lang;
  return slug === "" ? pre + "/" : `${pre}/${slug}.html`;
};
const absUrl = (slug, lang = LANG) => config.domain + url(slug, lang);
const bySlug = Object.fromEntries(tools.map((t) => [t.slug, t]));

// Ratgeber-Seiten (site/landings.js): gleiche Oberfläche wie das Basis-Werkzeug, eigene Texte für Google
function buildLanding(l) {
  const base = bySlug[l.base];
  if (!base) throw new Error(`Ratgeber ${l.slug}: Werkzeug ${l.base} fehlt`);
  const ui = { ...base.ui };
  if (base.ui.options && l.defaults) {
    // vorausgewählte Option nach vorne, damit sie beim Laden aktiv ist
    ui.options = base.ui.options.map((o) => {
      const want = l.defaults[o.name];
      if (!want || !o.choices) return o;
      return { ...o, choices: [...o.choices.filter((c) => c.value === want), ...o.choices.filter((c) => c.value !== want)] };
    });
  }
  return { ...base, ...l, ui, short: l.guide, isNew: false, landingOf: base.slug, promo: base.promo };
}
// Ratgeber in der aktuellen Sprache: deutsches Original + Übersetzung (gleiche Objekte, damit bySlug stimmt)
function localLanding(raw) {
  const tr = LANG === "de" ? null : (I18N[LANG].landings || {})[raw.slug];
  if (!tr) return raw;
  return { ...raw, ...tr, article: toArticle(tr.article) };
}
const landingPages = RAW_LANDINGS.map((l) => buildLanding(l));
for (const l of landingPages) bySlug[l.slug] = l;
function refreshLandings() {
  RAW_LANDINGS.forEach((raw, i) => {
    const fresh = buildLanding(localLanding(raw));
    for (const k of Object.keys(landingPages[i])) delete landingPages[i][k];
    Object.assign(landingPages[i], fresh);
  });
}
const catById = Object.fromEntries(categories.map((c) => [c.id, c]));

/** „A“, „B“ und „C“ – die Namen aller Pro-Werkzeuge (für Texte) */
function proNames() {
  const q = { de: ["„", "“"], en: ["“", "”"], fr: ["« ", " »"] }[LANG];
  const names = tools.filter((t) => t.pro).map((t) => `${q[0]}${t.name}${q[1]}`);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} ${T("und")} ${names[names.length - 1]}` : names[0] || "";
}

// Sprache und Fassung (mit/ohne Bezahlung) einstellen – scripts/build.js ruft das vor jedem Durchlauf auf.
// Die Werkzeug-Objekte werden dabei aus dem deutschen Original neu befüllt (gleiche Objekte, damit bySlug stimmt).
let FREE = false;
const BASE_CATS = categories.map((c) => ({ ...c }));
function applyTranslation(t, tr) {
  for (const k of ["name", "short", "title", "description", "h1", "lead"]) if (tr[k]) t[k] = tr[k];
  if (tr.action) t.ui.action = tr.action;
  if (tr.dropHint) t.ui.dropHint = tr.dropHint;
  if (tr.inputLabel) t.ui.input = { ...t.ui.input, label: tr.inputLabel };
  for (const o of t.ui.options || []) {
    const to = (tr.options || {})[o.name];
    if (!to) continue;
    for (const k of ["label", "placeholder", "hint", "unit"]) if (to[k] != null) o[k] = to[k];
    for (const c of o.choices || []) {
      const tc = (to.choices || {})[c.value];
      if (Array.isArray(tc)) [c.label, c.hint] = tc;
      else if (tc) c.label = tc;
    }
  }
  for (const b of t.ui.toolbar || []) if (tr.toolbar && tr.toolbar[b.action]) b.label = tr.toolbar[b.action];
  if (tr.steps) t.steps = tr.steps;
  if (tr.faq) t.faq = tr.faq;
  t.article = toArticle(tr.article || (I18N[LANG].articles || {})[t.slug]);
  if (t.promo && tr.promo) t.promo = { ...t.promo, ...tr.promo };
  t.free = tr.free || (t.free ? {} : undefined);
}
function prepare({ lang = "de", free = false } = {}) {
  LANG = lang;
  FREE = free;
  for (const t of tools) {
    const b = structuredClone(BASE_TOOLS.get(t.slug));
    if (lang !== "de" && I18N[lang].tools[t.slug]) applyTranslation(b, I18N[lang].tools[t.slug]);
    for (const k of Object.keys(t)) delete t[k];
    Object.assign(t, b);
  }
  categories.forEach((c, i) => {
    Object.assign(c, BASE_CATS[i], lang === "de" ? {} : I18N[lang].cats[c.id] || {});
  });
  if (free)
  for (const t of tools) {
    if (!t.pro && !t.free) continue;
    t.pro = false;
    const f = t.free || {};
    if (f.short) t.short = f.short;
    if (f.description) t.description = f.description;
    t.steps = t.steps.map((st, i) => (f.steps && f.steps[i]) || st);
    t.faq = t.faq.map((q, i) => (f.faq && f.faq[i]) || q);
  }
  refreshLandings();
}
function setFreeMode() {
  prepare({ lang: LANG, free: true });
}
// In dieser Sprache vorhandene Werkzeuge (für Startseite, Menü, Footer)
const shown = () => tools.filter((t) => LANG === "de" || availableIn(t.slug, LANG));

// Werkzeuge, die nur in Deutschland Sinn ergeben (deutsches Arbeitszeugnis, deutsche Musterbriefe, GiroCode,
// E-Rechnung nach deutschem Recht). Auf den englischen und französischen Seiten stehen sie NICHT im Menü, im
// Fußbereich und zwischen den allgemeinen Werkzeugen – sonst steht auf jeder Seite „German …“ und Google hält
// die ganze Website für ein Angebot nur für Deutschland. Sie bleiben erreichbar: eigene Gruppe am Ende der
// Startseite („Für das Leben in Deutschland“).
const DE_ONLY = new Set(["arbeitszeugnis-entschluesseln", "musterbrief", "girocode-erstellen", "e-rechnung-erstellen", "xrechnung-anzeigen", "e-rechnung-pruefen"]);
const general = () => shown().filter((t) => LANG === "de" || !DE_ONLY.has(t.slug));

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------
const GLYPHS = {
  form: '<rect x="4" y="5" width="16" height="4" rx="1"/><rect x="4" y="11" width="4" height="4" rx="1"/><path d="m5 13 1 1 1.5-2M10 13h10M4 18.5h16"/>',
  letter: '<rect x="4" y="6" width="16" height="12" rx="1.5"/><path d="m4.5 7 7.5 6 7.5-6"/>',
  target: '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1" fill="#fff"/>',
  cv: '<circle cx="9" cy="8.5" r="2.5"/><path d="M5 14.5c.6-1.8 2.1-2.8 4-2.8s3.4 1 4 2.8M15 7h4M15 10.5h4M5 18h14"/>',
  ocr: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M8 9h8M8 12h8M8 15h5"/>',
  redact: '<path d="M5 6h9M5 18h11"/><rect x="5" y="9.5" width="14" height="5" rx="1" fill="#fff"/>',
  archive: '<rect x="4" y="5" width="16" height="4" rx="1"/><path d="M5.5 9v9.5A1.5 1.5 0 0 0 7 20h10a1.5 1.5 0 0 0 1.5-1.5V9M10 13h4"/>',
  phone: '<rect x="7" y="3.5" width="10" height="17" rx="2"/><circle cx="12" cy="10.5" r="2.5"/><path d="M11 17.5h2"/>',
  einvoiceNew: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4M9 12h7M9 16h4M16.5 14.5v4M14.5 16.5h4"/>',
  letter: '<path d="M4 6h16v12H4z"/><path d="m4.5 7 7.5 6 7.5-6M7 15.5h4"/>',
  einvoiceView: '<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.5"/>',
  einvoiceCheck: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  merge: '<path d="M7 5v4a3 3 0 0 0 3 3h4a3 3 0 0 1 3 3v4M17 5v4a3 3 0 0 1-3 3"/><path d="m14 16 3 3 3-3"/>',
  flow: '<rect x="3" y="4" width="6" height="5" rx="1"/><rect x="15" y="4" width="6" height="5" rx="1"/><rect x="9" y="15" width="6" height="5" rx="1"/><path d="M9 6.5h6M18 9v3H12v3"/>',
  split: '<path d="M12 5v6m0 0-5 5v3m5-8 5 5v3"/><path d="m4 16 3 3 3-3M14 16l3 3 3-3"/>',
  remove: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/><path d="M10.5 11v5M13.5 11v5"/>',
  extract: '<rect x="4" y="4" width="10" height="13" rx="1.5"/><path d="M12 13h8m0 0-3-3m3 3-3 3"/>',
  organize: '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>',
  rotate: '<path d="M19 12a7 7 0 1 1-2.05-4.95"/><path d="M19 4v4h-4"/>',
  compress: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  mergecompress: '<path d="M7 4v3a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3V4"/><path d="M8 20v-4h8v4M12 10v6"/>',
  word: '<path d="m5 6 2.5 12L12 9l4.5 9L19 6"/>',
  powerpoint: '<path d="M8 19V5h5a4 4 0 0 1 0 8H8"/>',
  excel: '<path d="m6 5 12 14M18 5 6 19"/>',
  image: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><circle cx="9" cy="10" r="1.6"/><path d="m5 18 5-5 3 3 2-2 4 4"/>',
  numbers: '<path d="M9 4 7 20M17 4l-2 16M4.5 9h15M4 15h15"/>',
  watermark: '<path d="M12 3.5s6 6.6 6 10.5a6 6 0 0 1-12 0c0-3.9 6-10.5 6-10.5Z"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="1.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><path d="M12 14.5v2"/>',
  edit: '<path d="M14.5 5.5l4 4L9 19H5v-4Z"/><path d="m12.5 7.5 4 4"/>',
  create: '<path d="M12 6v12M6 12h12"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="9.5" rx="1.5"/><path d="M8 10.5V8a4 4 0 0 1 7.7-1.5"/><path d="M12 14.5v2"/>',
  sign: '<path d="M4 16c2-5 4-8 5.5-8S9 16 11 16s2.5-4 4-4 1 4 3 4"/><path d="M4 20h16"/>',
  mappe: '<rect x="4" y="8" width="16" height="11" rx="1.5"/><path d="M9 8V6a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 6v2M4 13h16"/>',
  table: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><path d="M4 10h16M4 14.5h16M10 5v14"/>',
  slides: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M12 16v3M9 19h6M8 9h5M8 12h8"/>',
  summary: '<path d="M5 7h9M5 11h14M5 15h10M5 19h6"/><path d="m18 3 .9 2.1L21 6l-2.1.9L18 9l-.9-2.1L15 6l2.1-.9Z"/>',
  translate: '<path d="M4 6h8M8 4v2c0 4-2 7-4.5 8.5M6 10c1 2 3 3.5 5 4"/><path d="m13 20 4-9 4 9M14.5 17h5"/>',
  qr: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2"/>',
  scan: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M4 12h16"/>',
  zeugnis: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 11h7M9 14h5"/><circle cx="16" cy="17.5" r="2.5"/><path d="m18 19.5 2 2"/>',
};

/** Datei-Symbol mit umgeknickter Ecke – die Farbe kommt aus der Kategorie */
function toolIcon(tool, size = 44) {
  const c = catById[tool.cat].color;
  return `<svg class="ficon ficon--${c}" width="${size}" height="${Math.round(size * 1.18)}" viewBox="0 0 44 52" aria-hidden="true" focusable="false">
<path class="ficon__sheet" d="M4 3h26l11 11v34a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/>
<path class="ficon__fold" d="M30 3v10a1 1 0 0 0 1 1h10Z"/>
<g transform="translate(10 17) scale(1)" class="ficon__glyph">${GLYPHS[tool.glyph] || ""}</g>
</svg>`;
}

const ICON = {
  upload: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg>',
  shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6Z"/><path d="m9 12 2 2 4-4"/></svg>',
  device: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>',
  logo: `<svg class="brand__mark" viewBox="0 0 32 36" aria-hidden="true"><path d="M3 2h17l9 9v22a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" fill="currentColor"/><path d="M20 2v8a1 1 0 0 0 1 1h8Z" fill="#fff" opacity=".45"/><path d="M9 25V14h4.5a3.5 3.5 0 0 1 0 7H9" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

// ---------------------------------------------------------------------------
// Kopf, Kopfzeile, Fußzeile
// ---------------------------------------------------------------------------
function trackingScripts(ads = true) {
  if (!config.analyticsId && !config.adsenseClient) return "";
  // Consent Mode v2: Alles ist verboten, bis der Besucher im Cookie-Banner (Google CMP) zustimmt
  let s = `
  <script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}
  gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied',wait_for_update:500});
  gtag('set','ads_data_redaction',true);gtag('set','url_passthrough',true);
  try{var c=JSON.parse(localStorage.getItem('pl_consent')||'null');if(c&&c.v==='granted'&&Date.now()-c.t<31536000000)gtag('consent','update',{analytics_storage:'granted'});}catch(e){}</script>`;
  if (config.analyticsId) {
    s += `
  <script async src="https://www.googletagmanager.com/gtag/js?id=${config.analyticsId}"></script>
  <script>gtag('js',new Date());gtag('config','${config.analyticsId}');</script>`;
  }
  if (config.adsenseClient) {
    s += `
  <meta name="google-adsense-account" content="${config.adsenseClient}">`;
    // Werbung nur auf Inhaltsseiten und nicht für Nutzer mit Pro, Tagespass oder Testphase
    // (der Server setzt dafür das Cookie pl_noads=1, siehe server/auth.js)
    if (ads) {
      s += FREE
        ? `
  <script async crossorigin="anonymous" src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${config.adsenseClient}"></script>`
        : `
  <script>if(!/(?:^|;\\s*)pl_noads=1/.test(document.cookie)){var a=document.createElement("script");a.async=true;a.crossOrigin="anonymous";a.src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${config.adsenseClient}";document.head.appendChild(a);}</script>`;
    }
  }
  return s;
}

function head({ title, description, slug, jsonLd = [], noindex = false, extraHead = "", ads = true }) {
  const canonical = absUrl(slug);
  const alternates = noindex
    ? ""
    : LANGS.filter((l) => availableIn(slug, l))
        .map((l) => `<link rel="alternate" hreflang="${l}" href="${absUrl(slug, l)}">`)
        .concat(`<link rel="alternate" hreflang="x-default" href="${absUrl(slug, "de")}">`)
        .join("\n  ");
  return `<!doctype html>
<html lang="${LANG}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  ${noindex ? '<meta name="robots" content="noindex, follow">' : `<link rel="canonical" href="${canonical}">`}
  ${alternates}
  <meta name="theme-color" content="#1e2f6b">
  <script>try{var t=localStorage.getItem("pl_theme");if(t)document.documentElement.dataset.theme=t}catch(e){}</script>
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${config.name}">
  <meta property="og:locale" content="${LOCALES[LANG]}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:image" content="${config.domain}/og-image.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="manifest" href="/manifest.json">
  <link rel="preload" href="/fonts/bricolage-grotesque-latin-700-normal.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/fonts/source-sans-3-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/assets/style.css?v=${BUILD_ID}">
${jsonLd.map((j) => `  <script type="application/ld+json">${JSON.stringify(j)}</script>`).join("\n")}${trackingScripts(ads)}${extraHead}
</head>`;
}

function megaMenu() {
  return categories
    .filter((c) => general().some((t) => t.cat === c.id))
    .map(
      (c) => `<div class="mega__col">
          <p class="mega__cat mega__cat--${c.color}">${c.hub ? `<a href="${url(c.hub)}">${esc(c.name)}</a>` : esc(c.name)}</p>
          <ul>${general()
            .filter((t) => t.cat === c.id)
            .map((t) => `<li><a href="${url(t.slug)}">${esc(t.name)}</a></li>`)
            .join("")}</ul>
        </div>`
    )
    .join("\n        ");
}

function langSwitch(slug) {
  const items = LANGS.map((l) => {
    const ok = availableIn(slug, l);
    const href = ok ? url(slug, l) : url("", l);
    return `<li><a href="${href}" hreflang="${l}" lang="${l}"${l === LANG ? ' aria-current="true"' : ""} data-lang-link="${l}">${LANG_NAMES[l]}</a></li>`;
  }).join("");
  return `<div class="hdr-tools"><button type="button" class="themesw" data-install-open aria-label="${T("App installieren")}" title="${T("App installieren")}">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M12 7v7m0 0-3-3m3 3 3-3M10 18h4"/></svg>
    </button><button type="button" class="themesw" data-theme-toggle aria-label="${T("Dunkles Design ein/aus")}" title="${T("Dunkles Design ein/aus")}">
      <svg class="themesw__moon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/></svg>
      <svg class="themesw__sun" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
    </button>
    <div class="langsw">
      <button type="button" class="langsw__btn" aria-expanded="false" aria-label="${T("Sprache wählen")}">${LANG.toUpperCase()} ${ICON.chevron}</button>
      <ul class="langsw__menu" hidden>${items}</ul>
    </div></div>`;
}

function header(activeSlug, slug = activeSlug || "") {
  const quick = ["merge", "compress", "pdf-to-docx", "docx-to-pdf"];
  return `<a class="skip" href="#inhalt">${T("Zum Inhalt springen")}</a>
<header class="site-header">
  <div class="wrap site-header__bar">
    <a href="${url("")}" class="brand" aria-label="${config.name} – ${T("Startseite")}">${ICON.logo}<span>PDF Libre</span></a>
    <nav class="nav" aria-label="${T("Hauptnavigation")}">
      <button class="nav__all" type="button" aria-expanded="false" aria-controls="mega">${T("Alle Werkzeuge")} ${ICON.chevron}</button>
      ${quick
        .map((s) => `<a href="${url(s)}"${s === activeSlug ? ' aria-current="page"' : ""}>${esc(bySlug[s].name)}</a>`)
        .join("\n      ")}
    </nav>
    ${FREE ? "" : `<a href="/preise.html" class="nav__pricing">${T("Preise")}</a>
    <a href="/anmelden.html" class="nav__account" data-account>${T("Anmelden")}</a>`}
    ${langSwitch(slug)}
    <button class="nav__burger" type="button" aria-expanded="false" aria-controls="mega" aria-label="${T("Menü öffnen")}">${ICON.menu}</button>
  </div>
  <div class="mega" id="mega" hidden>
    <div class="wrap mega__grid">
        ${megaMenu()}
    </div>
  </div>
</header>`;
}

function footer() {
  return `<footer class="site-footer">
  <div class="wrap">
    <div class="site-footer__grid">
      <div class="site-footer__about">
        <a href="${url("")}" class="brand brand--footer">${ICON.logo}<span>PDF Libre</span></a>
        <p>${T("{n} kostenlose PDF-Werkzeuge ohne Anmeldung", { n: tools.filter((t) => !t.pro).length })}${FREE ? "" : T(", dazu PDF Libre Pro mit PDF-Editor und KI-Werkzeugen")}. ${T("Hochgeladene Dateien werden nach der Verarbeitung gelöscht.")}</p>
      </div>
      ${categories
        .filter((c) => general().some((t) => t.cat === c.id))
        .map(
          (c) => `<div>
        <p class="site-footer__head">${esc(c.name)}</p>
        <ul>${general()
          .filter((t) => t.cat === c.id)
          .map((t) => `<li><a href="${url(t.slug)}">${esc(t.name)}</a></li>`)
          .join("")}</ul>
      </div>`
        )
        .join("\n      ")}
    </div>
    <div class="site-footer__legal">
      <p>© <span data-year>2026</span> ${config.name} · ${T("Entwickelt von")} <a href="https://alfredlog.github.io" rel="author">Alfred Mushagalusa Munganga</a> · <a href="https://github.com/alfredlog" rel="me">GitHub</a></p>
      <p>${FREE ? "" : `<a href="/preise.html">${T("Preise")}</a>`}<a href="/ueber-uns.html">${T("Über uns")}</a><a href="/ueber-uns.html#kontakt">${T("Kontakt")}</a><a href="/impressum.html">${T("Impressum")}</a><a href="/Datenschutz.html">${T("Datenschutz")}</a>${FREE ? "" : `<a href="/agb.html">${T("AGB")}</a>`}<a href="#" data-consent-settings>${T("Datenschutzeinstellungen")}</a></p>
    </div>
  </div>
</footer>`;
}

// Eigener Einwilligungs-Banner nur für Google Analytics. Erscheint nur, wenn der Google-Banner
// (AdSense „Datenschutz & Mitteilungen“) nicht geladen ist. Werbung bleibt ohne Google-Banner gesperrt.
function consentBanner() {
  if (!config.analyticsId) return "";
  return `<div class="ckb" data-own-consent role="dialog" aria-live="polite" aria-labelledby="ckb-title" hidden>
  <div class="ckb__text">
    <p id="ckb-title" class="ckb__title">${T("Darf PDF Libre die Nutzung statistisch auswerten?")}</p>
    <p>${T("Mit Google Analytics sehen wir, welche Werkzeuge genutzt werden, und können die Seite verbessern. Deine Dateien werden dabei nie übertragen. Du kannst deine Wahl jederzeit unter „Datenschutzeinstellungen“ ändern.")} <a href="/Datenschutz.html#einwilligung">${T("Mehr erfahren")}</a></p>
  </div>
  <div class="ckb__btns">
    <button type="button" class="btn btn--ghost" data-consent="denied">${T("Ablehnen")}</button>
    <button type="button" class="btn btn--ghost" data-consent="granted">${T("Akzeptieren")}</button>
  </div>
</div>`;
}

// „App installieren“: Anleitung je Gerät (wenn der Browser die Installation nicht selbst anbietet)
function installDialog() {
  const step = (id, title, text) => `<li data-platform="${id}"><b>${T(title)}</b><span>${T(text)}</span></li>`;
  return `<dialog class="install-dlg" data-install-dlg aria-labelledby="install-title">
  <form method="dialog">
    <h2 id="install-title">${T("PDF Libre als App installieren")}</h2>
    <p>${T("Dann öffnest du PDF Libre wie eine App vom Startbildschirm – und kannst auf dem Handy Dateien direkt über „Teilen“ an PDF Libre schicken.")}</p>
    <ol class="install-dlg__list">
      ${step("android", "Android (Chrome)", "Menü ⋮ oben rechts → „App installieren“ oder „Zum Startbildschirm hinzufügen“.")}
      ${step("ios", "iPhone und iPad (Safari)", "Teilen-Symbol (Quadrat mit Pfeil) → „Zum Home-Bildschirm“.")}
      ${step("desktop", "Computer (Chrome oder Edge)", "In der Adressleiste auf das Symbol „Installieren“ (Bildschirm mit Pfeil) klicken – oder Menü ⋮ → „Streamen, speichern und teilen“ → „Seite als App installieren“.")}
      ${step("firefox", "Firefox", "Firefox kann Web-Apps auf dem Computer nicht installieren. Nutze dafür Chrome oder Edge – auf Android geht es auch mit Firefox über das Menü.")}
    </ol>
    <button class="btn btn--primary" value="ok">${T("Verstanden")}</button>
  </form>
</dialog>`;
}

function page({ title, description, slug, body, jsonLd, activeSlug, noindex, scripts = "", ads = true }) {
  return `${head({ title, description, slug, jsonLd, noindex, ads })}
<body>
${header(activeSlug, slug)}
<main id="inhalt">
${body}
</main>
${footer()}
${installDialog()}
${consentBanner()}
${LANG === "de" ? "" : `<script>window.PL_LANG=${JSON.stringify(LANG)};window.PL_T=${JSON.stringify(I18N[LANG].js || {}).replace(/</g, "\\u003c")};</script>\n`}<script src="/assets/site.js?v=${BUILD_ID}" defer></script>${scripts}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Startseite
// ---------------------------------------------------------------------------
// Suchbegriffe pro Werkzeug (Synonyme, auch EN/FR), damit die Suche „Was möchtest du tun?“ auch Alltagswörter versteht
const KEYWORDS = {
  merge: "zusammenfügen verbinden kombinieren mehrere eine datei merge combine join fusionner assembler",
  "pdf-automatisieren": "automatisieren ablauf workflow mehrere schritte stapel automation automate batch automatiser enchaîner",
  split: "teilen trennen aufteilen split separate diviser séparer",
  compress: "verkleinern kleiner komprimieren mb email zu groß shrink reduce size compress réduire compresser alléger",
  organize: "sortieren reihenfolge seiten verschieben reorder pages organiser",
  rotate: "drehen quer hochkant rotate tourner pivoter",
  "remove-pages": "seiten löschen entfernen delete pages supprimer pages",
  "extract-pages": "seiten herausnehmen extrahieren extract pages extraire",
  edit: "bearbeiten text ändern editor schreiben edit modify modifier éditer",
  sign: "unterschreiben unterschrift signatur sign signature signer",
  "pdf-formular-ausfuellen": "formular ausfüllen antrag behörde fill form remplir formulaire cerfa",
  ocr: "texterkennung scan durchsuchbar ocr searchable reconnaissance texte",
  "pdf-to-docx": "word docx umwandeln bearbeiten convert word convertir word",
  "docx-to-pdf": "word in pdf docx convert word to pdf convertir word en pdf",
  "jpg-to-pdf": "bild foto jpg png in pdf image photo to pdf image en pdf",
  "heic-to-pdf": "iphone foto heic",
  "excel-to-pdf": "excel tabelle xlsx",
  "ppt-to-pdf": "powerpoint präsentation pptx",
  "pdf-to-jpg": "bild jpg png exportieren image picture",
  protect: "passwort schützen verschlüsseln password protect mot de passe protéger",
  unlock: "passwort entfernen entsperren unlock remove password déverrouiller",
  redact: "schwärzen anonymisieren redact blackout caviarder",
  summarize: "zusammenfassen ki verstehen erklären brief amt summary summarize ai résumer",
  translate: "übersetzen sprache translate traduire",
  "e-rechnung-erstellen": "rechnung schreiben e-rechnung zugferd xrechnung invoice create facture électronique factur-x",
  "xrechnung-anzeigen": "e-rechnung öffnen lesen xml anzeigen factur-x peppol ubl open read invoice ouvrir lire facture",
  "girocode-erstellen": "girocode qr code überweisung epc sepa iban rechnung bezahlen payment qr virement facture",
  "dokument-scannen": "scannen scanner handy foto kamera dokument scan phone camera numériser scanner photo",
  "arbeitszeugnis-entschluesseln": "arbeitszeugnis zeugnis zeugnissprache note geheimcode work reference certificat de travail",
  "e-rechnung-pruefen": "e-rechnung prüfen validieren check validate vérifier",
  musterbrief: "brief kündigung kündigen widerspruch mahnung widerruf vertrag letter cancel résilier lettre",
  "lebenslauf-erstellen": "lebenslauf cv bewerbung resume curriculum",
  "anschreiben-erstellen": "anschreiben bewerbung cover letter lettre de motivation",
  bewerbungsmappe: "bewerbung mappe zeugnisse application",
  watermark: "wasserzeichen stempel watermark filigrane",
  "page-numbers": "seitenzahlen nummerieren page numbers numéros",
  create: "neue pdf erstellen create new",
  pdfa: "archiv pdf/a langzeit archive",
};
// Läuft das Werkzeug komplett im Browser? (für das Abzeichen „Im Browser“)
const isLocal = (t) => ["client", "form", "letter", "girocode", "scan"].includes(t.ui.mode);
const isAi = (t) => t.cat === "ai" || ["lebenslauf-anpassen", "anschreiben-erstellen", "arbeitszeugnis-entschluesseln"].includes(t.slug);

function toolCard(t) {
  const kw = [t.name, t.short, KEYWORDS[t.landingOf || t.slug] || ""].join(" ");
  const badges = [isLocal(t) && `<span class="tbadge tbadge--local" title="${T("Die Datei wird nicht hochgeladen")}">${T("Im Browser")}</span>`, isAi(t) && `<span class="tbadge tbadge--ai">${T("KI")}</span>`].filter(Boolean).join("");
  return `<li class="tcard" data-cat="${t.cat}" data-slug="${t.slug}" data-kw="${esc(kw)}">
        <a href="${url(t.slug)}">
          ${toolIcon(t)}
          <span class="tcard__name">${esc(t.name)}${t.pro ? ' <span class="pro-badge">Pro</span>' : t.isNew ? ` <span class="new-badge">${T("Neu")}</span>` : ""}</span>
          <span class="tcard__text">${esc(t.short)}</span>
          ${badges ? `<span class="tcard__badges">${badges}</span>` : ""}
        </a>
      </li>`;
}

function homePage() {
  const list = general();
  const deOnly = LANG === "de" ? [] : shown().filter((t) => DE_ONLY.has(t.slug));
  const faq = [
    FREE
      ? [T("Ist PDF Libre kostenlos?"), T("Ja. Alle {n} Werkzeuge – auch der PDF-Editor und die KI-Werkzeuge – sind kostenlos und ohne Anmeldung nutzbar. In deine Dateien wird nie Werbung oder ein Wasserzeichen eingefügt.", { n: tools.length })]
      : [
          T("Ist PDF Libre kostenlos?"),
          T("Fast alles: {n} Werkzeuge wie Zusammenfügen, Komprimieren, Unterschreiben und Umwandeln sind kostenlos und ohne Anmeldung nutzbar. Nur {pro} gehören zu PDF Libre Pro: {trial} Tage kostenlos testen, danach {price} im Monat oder {day} für einen Tagespass. In deine Dateien wird nie Werbung oder ein Wasserzeichen eingefügt.", { n: tools.filter((t) => !t.pro).length, pro: proNames(), trial: config.pricing.trialDays, price: config.pricing.pro, day: config.pricing.daypass }),
        ],
    [T("Was passiert mit meinen Dateien?"), T("Werkzeuge mit dem Hinweis „Im Browser“ verarbeiten deine Datei direkt auf deinem Gerät, sie wird gar nicht hochgeladen. Bei allen anderen Werkzeugen wird die Datei verschlüsselt übertragen und direkt nach der Verarbeitung automatisch gelöscht.")],
    [T("Brauche ich ein Programm oder eine App?"), T("Nein. PDF Libre läuft in jedem aktuellen Browser – auf Windows, Mac, Linux, Android und iPhone.")],
    [T("Wie groß dürfen meine Dateien sein?"), T("Bis zu 500 MB pro Datei und bis zu 1 GB pro Upload – deutlich mehr als bei den meisten kostenlosen PDF-Diensten, und ohne Tageslimit. Werkzeuge, die im Browser laufen, sind nur durch den Arbeitsspeicher deines Geräts begrenzt.")],
  ];
  const jsonLd = [
    { "@context": "https://schema.org", "@type": "WebSite", name: config.name, url: absUrl(""), inLanguage: { de: "de-DE", en: "en", fr: "fr" }[LANG] },
    { "@context": "https://schema.org", "@type": "Organization", name: config.name, url: config.domain + "/", logo: config.domain + "/apple-touch-icon.png" },
    faqLd(faq),
  ];

  const body = `<section class="home-hero">
  <div class="wrap">
    <h1>${T("Jedes PDF-Werkzeug, das du im Alltag brauchst.")}</h1>
    <p class="home-hero__lead">${T("Zusammenfügen, verkleinern, umwandeln, unterschreiben und schützen – kostenlos, ohne Anmeldung und ohne Wasserzeichen.")} ${FREE ? T('Text in PDFs ändern kannst du mit dem <a href="{href}">PDF-Editor</a> – ebenfalls kostenlos.', { href: url("edit") }) : T('Text in PDFs ändern kannst du mit <a href="/preise.html">PDF Libre Pro</a>.')}</p>
    <div class="smart" data-smart>
      <label class="smart__search"><span class="visually-hidden">${T("Werkzeug suchen")}</span>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        <input type="search" data-search placeholder="${esc(T("Was möchtest du tun? z. B. „PDF verkleinern“, „Vertrag kündigen“"))}" autocomplete="off"></label>
      <label class="smart__drop" data-smart-drop>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg><span>${T("<strong>Oder Datei hier ablegen</strong> – wir zeigen dir, was du damit machen kannst")}</span>
        <input type="file" class="visually-hidden" data-smart-file>
      </label>
      <div class="smart__result" data-smart-result hidden aria-live="polite"></div>
    </div>
    <ul class="facts">
      <li>${ICON.device}<span>${T("<strong>{n} Werkzeuge</strong> laufen komplett in deinem Browser", { n: list.filter(isLocal).length })}</span></li>
      <li>${ICON.shield}<span>${T("<strong>Automatisch gelöscht</strong> nach der Verarbeitung")}</span></li>
    </ul>
  </div>
</section>

<section class="wrap recent" data-recent hidden aria-labelledby="zuletzt">
  <h2 id="zuletzt" class="recent__title">${T("Zuletzt benutzt")}</h2>
  <ul class="tgrid" data-recent-list></ul>
</section>
<script>window.PL_TOOLS=${JSON.stringify([...list, ...landingPages.filter((l) => availableIn(l.slug, LANG))].map((t) => ({ s: t.slug, n: t.name, u: url(t.slug) }))).replace(/</g, "\\u003c")};</script>

<section class="wrap tools-index" aria-labelledby="alle-werkzeuge">
  <h2 id="alle-werkzeuge" class="visually-hidden">${T("Alle Werkzeuge")}</h2>
  <p class="search-empty" data-search-empty hidden>${T("Kein passendes Werkzeug gefunden. Versuche ein anderes Wort oder schreib uns, was dir fehlt:")} <a href="/ueber-uns.html#kontakt">${T("Kontakt")}</a></p>
  <div class="filters" role="toolbar" aria-label="${T("Werkzeuge filtern")}">
    <button type="button" class="chip" aria-pressed="true" data-filter="all">${T("Alle")}</button>
    ${categories.filter((c) => list.some((t) => t.cat === c.id)).map((c) => `<button type="button" class="chip chip--${c.color}" aria-pressed="false" data-filter="${c.id}">${esc(c.short || c.name)}</button>`).join("\n    ")}
  </div>
  ${categories
    .filter((c) => list.some((t) => t.cat === c.id))
    .map(
      (c) => `<div class="tgroup" data-group="${c.id}">
    <h3 class="tgroup__title tgroup__title--${c.color}">${esc(c.name)}</h3>
    <ul class="tgrid">
      ${list.filter((t) => t.cat === c.id).map(toolCard).join("\n      ")}
    </ul>${c.hub ? `\n    <p class="tgroup__more"><a href="${url(c.hub)}">${T("Alles rund um Bewerbung und Lebenslauf: Ratgeber, Vorlagen und Tipps →")}</a></p>` : ""}
  </div>`
    )
    .join("\n  ")}${
    deOnly.length
      ? `\n  <div class="tgroup" data-group="de-only">
    <h3 class="tgroup__title">${T("Für das Leben in Deutschland")}</h3>
    <ul class="tgrid">
      ${deOnly.map(toolCard).join("\n      ")}
    </ul>
  </div>`
      : ""
  }
</section>

${FREE ? `<section class="wrap pro-band" aria-labelledby="pro-title">
  <div class="pro-band__text">
    <p class="pro-band__tag">${T("PDF-Editor")}</p>
    <h2 id="pro-title">${T("Text in PDFs ändern, Inhalte endgültig löschen, eigene PDFs gestalten.")}</h2>
    <p>${T("Mit dem PDF-Editor änderst du vorhandenen Text, fügst Bilder, Formen und deine Unterschrift ein oder gestaltest eine neue PDF. Kostenlos und ohne Konto.")}</p>
  </div>
  <div class="pro-band__actions">
    <a class="btn btn--primary btn--lg" href="${url("edit")}">${T("PDF bearbeiten")}</a>
    <a class="btn btn--link" href="${url("create")}">${T("PDF erstellen")}</a>
  </div>
</section>` : `<section class="wrap pro-band" aria-labelledby="pro-title">
  <div class="pro-band__text">
    <p class="pro-band__tag">PDF Libre Pro</p>
    <h2 id="pro-title">${T("Text in PDFs ändern, Inhalte endgültig löschen, eigene PDFs gestalten.")}</h2>
    <p>${T("PDF-Editor, PDF zusammenfassen und PDF übersetzen gehören zu Pro: {trial} Tage kostenlos testen, ohne Zahlungsdaten. Danach {price} im Monat (monatlich kündbar) oder {day} für einen Tagespass. Alle anderen Werkzeuge bleiben kostenlos.", { trial: config.pricing.trialDays, price: config.pricing.pro, day: config.pricing.daypass })}</p>
  </div>
  <div class="pro-band__actions">
    <a class="btn btn--primary btn--lg" href="${url("edit")}">${T("PDF-Editor ausprobieren")}</a>
    <a class="btn btn--link" href="/preise.html">${T("Preise ansehen")}</a>
  </div>
</section>`}

<section class="wrap why">
  <h2>${T("Warum PDF Libre?")}</h2>
  <div class="why__grid">
    <div>
      <h3>${T("Deine Dateien bleiben deine")}</h3>
      <p>${T("Teilen, drehen, sortieren, Wasserzeichen, Bilder in PDF und mehr passieren direkt in deinem Browser. Für die übrigen Werkzeuge wird die Datei verschlüsselt übertragen und sofort nach dem Download gelöscht.")}</p>
    </div>
    <div>
      <h3>${T("Ohne Konto, ohne Limits pro Tag")}</h3>
      <p>${T("Für die kostenlosen Werkzeuge brauchst du weder Konto noch E-Mail-Adresse, und es gibt keine Tageskontingente. Seite öffnen, Datei auswählen, fertig.")}${FREE ? "" : " " + T("Ein Konto brauchst du nur für Pro.")}</p>
    </div>
    <div>
      <h3>${T("Saubere Ergebnisse")}</h3>
      <p>${T("Keine Wasserzeichen, keine Werbung in deinen Dokumenten. Texte bleiben durchsuchbar, Seiten behalten ihr Format.")}</p>
    </div>
  </div>
</section>

<section class="wrap faq" aria-labelledby="faq-title">
  <h2 id="faq-title">${T("Häufige Fragen")}</h2>
  ${faqHtml(faq)}
</section>`;

  return page({
    title: T("PDF Libre – Kostenlose PDF-Tools online | Ohne Anmeldung"),
    description: T("Kostenlose PDF-Werkzeuge: PDF zusammenfügen, komprimieren, teilen, in Word umwandeln, drehen, schützen und mehr – ohne Anmeldung.") + " " + (FREE ? T("Dazu ein kostenloser PDF-Editor.") : T("Dazu PDF-Editor mit Pro.")),
    slug: "",
    body,
    jsonLd,
  });
}

// ---------------------------------------------------------------------------
// Werkzeug-Seiten
// ---------------------------------------------------------------------------
function faqHtml(faq) {
  return faq
    .map(
      ([q, a]) => `<details>
    <summary>${esc(q)}</summary>
    <p>${esc(a)}</p>
  </details>`
    )
    .join("\n  ");
}

function faqLd(faq) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faq.map(([q, a]) => ({
      "@type": "Question",
      name: q,
      acceptedAnswer: { "@type": "Answer", text: a },
    })),
  };
}

function optionHtml(o) {
  const id = `opt-${o.name}`;
  const showIf = o.showIf ? ` data-show-if="${esc(o.showIf)}"` : "";
  const noSend = o.noSend ? " data-no-send" : "";
  const hint = o.hint ? `<small class="field__hint">${esc(o.hint)}</small>` : "";
  switch (o.type) {
    case "radio":
      return `<fieldset class="field field--choices"${showIf}>
          <legend>${esc(o.label)}</legend>
          ${o.choices
            .map(
              (c, i) => `<label class="choice">
            <input type="radio" name="${o.name}" value="${esc(c.value)}"${i === 0 ? " checked" : ""}>
            <span class="choice__body"><span class="choice__label">${esc(c.label)}</span>${c.hint ? `<span class="choice__hint">${esc(c.hint)}</span>` : ""}</span>
          </label>`
            )
            .join("\n          ")}
        </fieldset>`;
    case "select":
      return `<div class="field"${showIf}>
          <label for="${id}">${esc(o.label)}</label>
          <select id="${id}" name="${o.name}">
            ${o.choices.map((c) => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join("")}
          </select>${hint}
        </div>`;
    case "range":
      return `<div class="field"${showIf}>
          <label for="${id}">${esc(o.label)} <output for="${id}" data-unit="${esc(o.unit || "")}">${o.value}${esc(o.unit || "")}</output></label>
          <input type="range" id="${id}" name="${o.name}" min="${o.min}" max="${o.max}" value="${o.value}">
        </div>`;
    default: {
      const attrs = [
        `type="${o.type}"`,
        `id="${id}"`,
        `name="${o.name}"`,
        o.value !== undefined ? `value="${esc(o.value)}"` : "",
        o.placeholder ? `placeholder="${esc(o.placeholder)}"` : "",
        o.min !== undefined ? `min="${o.min}"` : "",
        o.maxlength ? `maxlength="${o.maxlength}"` : "",
        o.required ? "required" : "",
        o.autocomplete ? `autocomplete="${o.autocomplete}"` : "",
        o.type === "number" ? 'inputmode="numeric"' : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `<div class="field"${showIf}${noSend}>
          <label for="${id}">${esc(o.label)}</label>
          <input ${attrs}>${hint}
        </div>`;
    }
  }
}

// Werkzeuge, an die ein Ergebnis direkt weitergereicht werden kann (alle laufen über tool.js)
const NEXT_TOOLS = ["compress", "ocr", "page-numbers", "protect", "pdf-to-docx", "split", "pdfa", "pdf-automatisieren"];

function workspace(t) {
  if (t.ui.mode === "editor") return editorWorkspace(t);
  if (t.ui.mode === "slides") return slidesWorkspace(t);
  if (t.ui.mode === "workflow") return workflowWorkspace(t);
  if (t.ui.mode === "cv") return cvWorkspace(t);
  if (t.ui.mode === "form") return formWorkspace(t);
  if (t.ui.mode === "invoice") return invoiceWorkspace(t);
  if (t.ui.mode === "letter") return letterWorkspace(t);
  if (t.ui.mode === "einvoice") return einvoiceWorkspace(t);
  if (t.ui.mode === "girocode") return girocodeWorkspace(t);
  if (t.ui.mode === "scan") return scanWorkspace(t);
  if (t.ui.mode === "zeugnis") return zeugnisWorkspace(t);
  const ui = t.ui;
  const c = catById[t.cat].color;
  const data = {
    tool: t.slug,
    mode: ui.mode,
    endpoint: ui.endpoint,
    accept: ui.input.accept,
    kind: ui.input.label,
    multiple: ui.multiple ? "true" : undefined,
    min: ui.min,
    sortable: ui.sortable ? "true" : undefined,
    preview: ui.preview,
    select: ui.select,
    savings: ui.showSavings ? "true" : undefined,
    pro: t.pro ? "true" : undefined,
    live: ui.endpoint === "/api/ai/translate" ? "true" : undefined, // Fortschritt beim Server erfragen
    // Ziele für „Als Nächstes“-Vorschläge nach dem Ergebnis (tool.js → suggestNext): Name + Adresse je Sprache
    next: JSON.stringify(
      Object.fromEntries(
        NEXT_TOOLS.filter((s) => bySlug[s] && s !== t.slug && (LANG === "de" || availableIn(s, LANG))).map((s) => [s, { name: bySlug[s].name, url: url(s) }])
      )
    ),
  };
  const dataAttrs = Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `data-${k}="${esc(v)}"`)
    .join(" ");

  const P = config.pricing;
  const privacy = t.pro
    ? `${ICON.shield}<span>${T("<strong>Pro-Werkzeug:</strong> Mit Konto {trial} Tage gratis, danach {price}/Monat oder {day} Tagespass.", { trial: P.trialDays, price: P.pro, day: P.daypass })} <a href="/preise.html">${T("Preise")}</a> · <a href="/anmelden.html?next=/${t.slug}.html">${T("Anmelden")}</a></span>`
    : ui.mode === "client"
      ? `${ICON.device}<span>${T("<strong>Im Browser:</strong> Deine Datei wird nicht hochgeladen.")}</span>`
      : `${ICON.shield}<span>${T("<strong>Sicher:</strong> Verschlüsselte Übertragung, automatische Löschung nach der Verarbeitung.")}</span>`;

  const toolbar = ui.toolbar
    ? `<div class="pages-toolbar">${ui.toolbar.map((b) => `<button type="button" class="btn btn--ghost btn--sm" data-action="${b.action}">${esc(b.label)}</button>`).join("")}</div>`
    : "";

  const selectHelp = {
    remove: T("Klicke auf die Seiten, die entfernt werden sollen."),
    keep: T("Klicke auf die Seiten, die du behalten möchtest."),
    organize: T("Ziehe Seiten an eine neue Position. Mit den Symbolen drehst oder löschst du eine Seite."),
    rotate: T("Klicke auf eine Seite, um sie um 90° zu drehen."),
  }[ui.select];

  return `<section class="tool tool--${c}" ${dataAttrs} aria-label="${esc(t.name)}">
    <form class="tool__form" novalidate>
      <div class="stage stage--pick">
        <div class="drop" data-drop>
          ${toolIcon(t, 56)}
          <label class="btn btn--primary btn--lg drop__btn">
            ${ICON.upload}<span>${ui.multiple ? T("Dateien auswählen") : T("Datei auswählen")}</span>
            <input type="file" class="visually-hidden" accept="${esc(ui.input.accept)}"${ui.multiple ? " multiple" : ""}>
          </label>
          <p class="drop__or">${ui.multiple ? T("oder Dateien hierher ziehen") : T("oder Datei hierher ziehen")}</p>
          <p class="drop__hint">${esc(ui.dropHint || (ui.mode === "client" ? T("PDF-Datei") : T("PDF-Datei, bis zu 500 MB")))}</p>
        </div>
        <p class="privacy">${privacy}</p>
      </div>

      <div class="stage stage--work" hidden>
        <div class="work">
          <div class="work__main">
            ${ui.preview === "pages" ? `${selectHelp ? `<p class="work__help">${selectHelp}</p>` : ""}${toolbar}<div class="pages" data-pages aria-live="polite"></div>` : `<ul class="files" data-files></ul>`}
            ${ui.multiple ? `<label class="btn btn--ghost btn--sm add-more">${T("+ Weitere hinzufügen")}<input type="file" class="visually-hidden" accept="${esc(ui.input.accept)}" multiple></label>` : ""}
          </div>
          <aside class="work__side">
            <p class="work__summary" data-summary></p>
            ${(ui.options || []).map(optionHtml).join("\n        ")}
            <p class="form-error" data-error role="alert" hidden></p>
            <button type="submit" class="btn btn--primary btn--lg btn--block">${esc(ui.action)}</button>
            <button type="button" class="btn btn--link" data-action="reset">${T("Andere Datei wählen")}</button>
          </aside>
        </div>
      </div>

      <div class="stage stage--busy" hidden aria-live="polite">
        <div class="busy">
          <div class="busy__bar"><span data-progress></span></div>
          <p data-busy-text>${T("Wird verarbeitet …")}</p>
        </div>
      </div>

      <div class="stage stage--done" hidden>
        <div class="done">
          <h2 class="done__title" tabindex="-1">${T("Fertig!")}</h2>
          <p class="done__info" data-done-info></p>
          <div class="done__preview" data-done-preview hidden></div>
          <a class="btn btn--primary btn--lg" data-download href="#">${T("Herunterladen")}</a>
          <button type="button" class="btn btn--link" data-action="reset">${T("Noch eine Datei bearbeiten")}</button>
          <div class="next-suggest" data-next-suggest hidden aria-live="polite"></div>
          <div class="done__next">
            <p>${T("Weiter mit:")}</p>
            <ul>${t.related
              .filter((s) => LANG === "de" || availableIn(s, LANG))
              .slice(0, 4)
              .map((s) => `<li><a href="${url(s)}">${esc(bySlug[s].name)}</a></li>`)
              .join("")}</ul>
          </div>
        </div>
      </div>
    </form>
  </section>`;
}

// Lebenslauf erstellen: Schritte (Inhalte → Design → Optimieren → Herunterladen), Vorschau rechts (Logik: public/assets/cv.js)
function cvWorkspace(t) {
  const c = catById[t.cat].color;
  const pro = FREE ? "" : ' <span class="pro-badge">Pro</span>';
  const tpls = [
    ["modern", T("Modern"), T("Klar, mit Akzentfarbe – IT, Marketing, Start-ups")],
    ["klassisch", T("Klassisch"), T("Serifenschrift – Banken, Verwaltung, Industrie")],
    ["akademisch", T("Akademisch"), T("LaTeX-Stil – Uni, Forschung, Technik")],
    ["kompakt", T("Kompakt"), T("Viel Inhalt auf einer Seite")],
  ];
  const swatches = ["#1f4fa3", "#0f766e", "#7c3aed", "#b45309", "#be123c", "#334155"];
  const ai = [
    ["proofread", T("Rechtschreibung prüfen"), T("Findet Tipp-, Rechtschreib- und Grammatikfehler."), ""],
    ["improve", T("Formulierungen verbessern"), T("Klarere Stichpunkte mit starken Verben – ohne Erfundenes."), pro],
    ["open-match", T("An Stellenanzeige anpassen"), T("Trefferquote, fehlende Keywords und passende Formulierungen."), pro],
    ["open-letter", T("Anschreiben erstellen"), T("Im gleichen Design – selbst schreiben oder KI-Entwurf."), ""],
    ["translate", T("Übersetzen"), T("Den ganzen Lebenslauf ins Englische, Französische oder Deutsche."), pro],
  ];
  const file = `type="file" accept=".json,application/json,.pdf,application/pdf,.doc,.docx,.odt,.rtf" class="visually-hidden" data-import`;
  return `<section class="tool tool--${c} cv" data-cv data-default-template="${esc((t.defaults && t.defaults.template) || "modern")}" data-start="${esc(t.ui.start || "")}" data-default-lang="${esc((t.defaults && t.defaults.lang) || LANG)}" aria-label="${esc(t.name)}">
    <div class="cv-welcome" data-welcome hidden>
      <h2 data-welcome-title>${T("Wie möchtest du starten?")}</h2>
      <div class="cv-welcome__cards">
        <button type="button" class="cv-wcard cv-wcard--main" data-use-saved hidden><span class="cv-wcard__icon" aria-hidden="true">↺</span><b>${T("Gespeicherten Lebenslauf verwenden")}</b><span data-saved-info></span></button>
        <label class="cv-wcard cv-wcard--main" data-import-card><span class="cv-wcard__icon" aria-hidden="true">⬆</span><b>${T("Alten Lebenslauf importieren")}</b><span>${T("PDF oder Word hochladen – die KI überträgt alles ins Formular.")}</span><input ${file}></label>
        <button type="button" class="cv-wcard" data-sample><span class="cv-wcard__icon" aria-hidden="true">✎</span><b>${T("Mit Beispiel starten")}</b><span>${T("Ein fertiges Muster laden und mit deinen Angaben überschreiben.")}</span></button>
        <button type="button" class="cv-wcard" data-empty><span class="cv-wcard__icon" aria-hidden="true">＋</span><b>${T("Leer beginnen")}</b><span>${T("Schritt für Schritt selbst ausfüllen.")}</span></button>
      </div>
      <p class="cv-welcome__hint">${T("Kostenlos, ohne Anmeldung. Dein Entwurf bleibt in deinem Browser.")}</p>
    </div>

    <div class="cv-app" data-app>
      <nav class="cv-steps" aria-label="${T("Schritte")}">
        <button type="button" data-step="content" class="is-on"><span>1</span>${T("Inhalte")}</button>
        <button type="button" data-step="design"><span>2</span>${T("Design")}</button>
        <button type="button" data-step="optimize"><span>3</span>${T("Prüfen &amp; KI")} <em class="cv-steps__badge" data-ats-badge></em></button>
        <button type="button" data-step="download"><span>4</span>${T("Herunterladen")}</button>
      </nav>
      <p class="cv-notice" data-notice hidden></p>
      <div class="cv-work">
        <div class="cv-main">
          <div class="cv-pane" data-pane="content">
            <div class="cv-toolbar">
              <label class="btn btn--ghost btn--sm">${T("Lebenslauf importieren")}<input ${file}></label>
              <details class="cv-menu cv-menu--tool"><summary class="cv-menu__btn" aria-label="${T("Weitere Aktionen")}" title="${T("Weitere Aktionen")}">⋯</summary>
                <div class="cv-menu__list" role="menu">
                  <button type="button" role="menuitem" data-sample>${T("Beispiel laden")}</button>
                  <button type="button" role="menuitem" class="is-danger" data-new>${T("Neu beginnen")}</button>
                </div>
              </details>
            </div>
            <div class="cv-jump" data-jump></div>
            <div class="cv-form" data-form></div>
            <div class="cv-next"><button type="button" class="btn btn--primary" data-goto="design">${T("Weiter: Design wählen →")}</button></div>
          </div>

          <div class="cv-pane" data-pane="design" hidden>
            <h3 class="cv-pane__title">${T("Vorlage")}</h3>
            <div class="cv-tplgrid" role="group" aria-label="${T("Vorlage")}">
              ${tpls.map(([id, n, d]) => `<button type="button" class="cv-tplcard" data-tpl="${id}"><span class="cv-tplcard__img" data-thumb="${id}"></span><b>${n}</b><small>${d}</small></button>`).join("")}
            </div>
            <div class="cv-design">
              <div><h3 class="cv-pane__title">${T("Farbe")}</h3>
                <div class="cv-swatches">${swatches.map((x) => `<button type="button" class="cv-swatch" data-swatch="${x}" style="background:${x}" aria-label="${T("Farbe {x}", { x })}"></button>`).join("")}<label class="cv-swatch cv-swatch--custom" title="${T("Eigene Farbe")}"><input type="color" data-accent value="#1f4fa3" aria-label="${T("Eigene Farbe")}"></label></div>
              </div>
              <div><h3 class="cv-pane__title">${T("Sprache der Überschriften")}</h3>
                <select data-lang class="cv-select"><option value="de">${T("Deutsch (Berufserfahrung, Ausbildung …)")}</option><option value="en">${T("Englisch (Experience, Education …)")}</option><option value="fr">${T("Französisch (Expérience professionnelle, Formation …)")}</option></select>
              </div>
            </div>
            <div class="cv-next"><button type="button" class="btn btn--ghost" data-goto="content">${T("← Inhalte")}</button><button type="button" class="btn btn--primary" data-goto="optimize">${T("Weiter: Prüfen &amp; KI →")}</button></div>
          </div>

          <div class="cv-pane" data-pane="optimize" hidden>
            <div class="cv-ats">
              <p><strong>${T("ATS-Check")}</strong> <span data-ats-score></span></p>
              <p class="cv-ats__hint" data-ats-hint></p>
              <ul data-ats></ul>
            </div>
            <h3 class="cv-pane__title">${T("KI-Assistent")}</h3>
            <div class="cv-aigrid">
              ${ai.map(([k, n, d, b]) => `<button type="button" class="cv-aicard" data-${k}><b>${n}${b}</b><span>${d}</span></button>`).join("")}
            </div>
            <p class="cv-ai__hint">${T("Die KI formuliert nur um, was in deinem Lebenslauf steht – sie erfindet keine Erfahrungen. Du bestätigst jede Änderung.")}</p>
            <div class="cv-next"><button type="button" class="btn btn--ghost" data-goto="design">${T("← Design")}</button><button type="button" class="btn btn--primary" data-goto="download">${T("Weiter: Herunterladen →")}</button></div>
          </div>

          <div class="cv-pane" data-pane="download" hidden>
            <div class="cv-dlgrid">
              <button type="button" class="cv-dlcard cv-dlcard--main" data-download><b>${T("Lebenslauf als PDF")}</b><span>${T("ATS-freundlich, ohne versteckte Daten.")}</span></button>
              <button type="button" class="cv-dlcard" data-open-letter><b>${T("Anschreiben erstellen")}</b><span>${T("Im selben Design, als eigene PDF.")}</span></button>
              <button type="button" class="cv-dlcard" data-save-draft><b>${T("Entwurf speichern")}</b><span>${T("Kleine Datei zum späteren Weiterbearbeiten – nicht mitschicken.")}</span></button>
              <a class="cv-dlcard" href="${url("bewerbungsmappe")}"><b>${T("Bewerbungsmappe erstellen")}</b><span>${T("Lebenslauf, Anschreiben und Zeugnisse zu einer PDF.")}</span></a>
            </div>
            <p class="cv-ai__hint">${T("Tipp: Benenne die Datei mit deinem Namen, z. B. „Lebenslauf_Max_Mustermann.pdf“ – das passiert automatisch.")}</p>
            <div class="cv-next"><button type="button" class="btn btn--ghost" data-goto="optimize">${T("← Prüfen &amp; KI")}</button></div>
          </div>
        </div>

        <aside class="cv-side">
          <div class="cv-preview" data-preview aria-live="polite"><p class="cv-preview__empty">${T("Vorschau wird geladen …")}</p></div>
          <p class="cv-info" data-info></p>
          <p class="form-error" data-error role="alert" hidden></p>
          <button type="button" class="btn btn--primary btn--lg btn--block" data-download>${T("PDF herunterladen")}</button>
          <p class="privacy">${ICON.shield}<span>${T("Deine Angaben werden nur zum Erstellen der PDF übertragen und nicht gespeichert.")}</span></p>
        </aside>
      </div>
      <div class="cv-mobilebar">
        <button type="button" class="btn btn--ghost" data-toggle-preview>${T("Vorschau")}</button>
        <button type="button" class="btn btn--primary" data-download>${T("PDF herunterladen")}</button>
      </div>
    </div>
    <dialog class="cv-dialog" data-trdlg>
      <form method="dialog">
        <h3>${T("Lebenslauf übersetzen")}</h3>
        <p class="cv-dialog__hint">${T("Die KI übersetzt alle Texte, Überschriften, Positionen und Abschlüsse. Namen, Firmen, Orte und Technologien bleiben unverändert. Tipp: Speichere vorher mit „Entwurf speichern“ die aktuelle Fassung.")}</p>
        <div class="cv-trlangs">
          <button value="de" class="cv-aicard" data-tr="de"><b>${T("Deutsch")}</b><span>${T("Lebenslauf")}</span></button>
          <button value="en" class="cv-aicard" data-tr="en"><b>${T("Englisch")}</b><span>${T("CV / Résumé")}</span></button>
          <button value="fr" class="cv-aicard" data-tr="fr"><b>${T("Französisch")}</b><span>${T("CV en français")}</span></button>
        </div>
        <div class="cv-dialog__actions"><button value="cancel" class="btn btn--ghost">${T("Abbrechen")}</button></div>
      </form>
    </dialog>
    <dialog class="cv-dialog" data-review>
      <form method="dialog">
        <h3 data-review-title>${T("Vorschläge")}</h3>
        <p class="cv-dialog__hint">${T("Rot = vorher, grün = korrigiert. Wähle aus, was übernommen werden soll.")}</p>
        <div data-changes></div>
        <div class="cv-dialog__actions">
          <button value="cancel" class="btn btn--ghost">${T("Abbrechen")}</button>
          <button value="ok" class="btn btn--primary" data-apply>${T("Ausgewählte übernehmen")}</button>
        </div>
      </form>
    </dialog>
    <dialog class="cv-dialog cv-dialog--wide" data-match>
      <form method="dialog">
        <h3>${T("An Stellenanzeige anpassen")}</h3>
        <p class="cv-dialog__hint">${T("Füge den Text der Stellenanzeige ein oder lade sie als Datei hoch. Die KI prüft, welche Anforderungen dein Lebenslauf schon abdeckt, und schlägt passende Formulierungen vor.")}</p>
        <textarea class="cv-ad" data-ad rows="8" placeholder="${T("Stellenanzeige hier einfügen (Aufgaben und Anforderungen) …")}"></textarea>
        <div class="cv-adrow"><label class="btn btn--ghost btn--sm cv-adfile">${T("Anzeige als Datei laden (PDF, Word, Foto)")}<input type="file" accept=".pdf,.doc,.docx,.odt,.rtf,.txt,.jpg,.jpeg,.png" class="visually-hidden" data-ad-file="[data-ad]"></label><span class="cv-dialog__status" data-ad-file-status="[data-ad]"></span></div>
        <div class="cv-dialog__actions cv-dialog__actions--start"><button type="button" class="btn btn--primary" data-run-match>${T("Analysieren")}</button><span class="cv-dialog__status" data-match-status></span></div>
        <div data-match-result hidden>
          <div class="cv-score"><div class="cv-score__bar"><span data-score-bar></span></div><b data-score></b></div>
          <p class="cv-dialog__hint" data-role></p>
          <h4>${T("Anforderungen der Stelle")}</h4>
          <ul class="cv-kws" data-kws></ul>
          <p class="cv-dialog__hint cv-kws__legend">${T("✓ = steht schon in deinem Lebenslauf. + = fehlt noch – nur hinzufügen, wenn du es wirklich kannst.")}</p>
          <ul class="cv-tips" data-tips></ul>
          <div class="cv-qs" data-questions hidden>
            <h4>${T("Ein paar Fragen, um deinen Lebenslauf zu ergänzen")}</h4>
            <p class="cv-dialog__hint">${T("Die Stelle verlangt Dinge, die noch nicht in deinem Lebenslauf stehen. Beantworte nur, was auf dich zutrifft – alles ist freiwillig. Nur deine Antworten werden verwendet.")}</p>
            <div data-qlist></div>
            <button type="button" class="btn btn--primary" data-rerun>${T("Vorschläge mit meinen Antworten aktualisieren")}</button>
            <span class="cv-dialog__hint" data-rerun-status></span>
          </div>
          <h4 data-changes-title>${T("Vorgeschlagene Änderungen")}</h4>
          <p class="cv-dialog__hint" data-changes-hint>${T("Grün = neu, rot durchgestrichen = fällt weg. Die KI nutzt nur, was schon in deinem Lebenslauf steht. Nimm das Häkchen weg, wenn etwas nicht stimmt.")}</p>
          <div data-match-changes></div>
        </div>
        <div class="cv-dialog__actions">
          <button value="cancel" class="btn btn--ghost">${T("Schließen")}</button>
          <button value="ok" class="btn btn--primary" data-apply-match hidden>${T("Ausgewählte übernehmen")}</button>
        </div>
      </form>
    </dialog>
    <dialog class="cv-dialog cv-dialog--wide" data-letter>
      <form method="dialog">
        <h3>${T("Anschreiben")}</h3>
        <p class="cv-dialog__hint">${T("Im selben Design wie dein Lebenslauf. Schreib selbst oder lass die KI einen Entwurf aus Lebenslauf und Stellenanzeige erstellen{pro} – danach kannst du alles ändern.", { pro: FREE ? "" : " (Pro)" })}</p>
        <div class="cv-letter">
          <div class="cv-letter__form">
            <div class="cv-letter__base">
              <p class="cv-letter__basetitle">${T("Grundlage für den KI-Entwurf")}</p>
              <p class="cv-letter__cv" data-letter-cv></p>
              <label class="btn btn--ghost btn--sm" data-letter-import>${T("Lebenslauf importieren (PDF/Word)")}<input type="file" accept=".json,application/json,.pdf,application/pdf,.doc,.docx,.odt,.rtf" class="visually-hidden" data-import></label>
              <div class="cv-field"><label for="cl-ad">${T("Stellenanzeige (Text einfügen oder Datei laden)")}</label><textarea id="cl-ad" rows="5" data-letter-ad placeholder="${T("Aufgaben und Anforderungen aus der Stellenanzeige …")}"></textarea><div class="cv-adrow"><label class="btn btn--ghost btn--sm cv-adfile">${T("Anzeige als Datei laden (PDF, Word, Foto)")}<input type="file" accept=".pdf,.doc,.docx,.odt,.rtf,.txt,.jpg,.jpeg,.png" class="visually-hidden" data-ad-file="[data-letter-ad]"></label><span class="cv-dialog__status" data-ad-file-status="[data-letter-ad]"></span></div></div>
            </div>
            <div class="cv-field"><label for="cl-rec">${T("Empfänger (Firma, Ansprechpartner, Adresse)")}</label><textarea id="cl-rec" rows="4" data-l="recipient" placeholder="${T("Muster GmbH&#10;Frau Julia Schmidt&#10;Hauptstraße 1&#10;60311 Frankfurt am Main")}"></textarea></div>
            <div class="cv-field"><label for="cl-notes">${T("Notizen für die KI (optional)")}</label><textarea id="cl-notes" rows="2" data-l="notes" placeholder="${T("z. B. Warum diese Firma? Ab wann verfügbar? Wie viele Stunden?")}"></textarea></div>
            <button type="button" class="btn btn--ghost btn--block" data-run-letter>${T("Entwurf mit KI schreiben")}${FREE ? "" : ' <span class="pro-badge">Pro</span>'}</button>
            <p class="cv-dialog__status" data-letter-status></p>
            <div class="cv-field"><label for="cl-date">${T("Ort, Datum")}</label><input id="cl-date" data-l="date"></div>
            <div class="cv-field"><label for="cl-sub">${T("Betreff")}</label><input id="cl-sub" data-l="subject" placeholder="${T("Bewerbung als …")}"></div>
            <div class="cv-field"><label for="cl-sal">${T("Anrede")}</label><input id="cl-sal" data-l="salutation" placeholder="${T("Sehr geehrte Damen und Herren,")}"></div>
            <div class="cv-field"><label for="cl-body">${T("Text (Absätze mit Leerzeile trennen)")}</label><textarea id="cl-body" rows="12" data-l="body"></textarea></div>
            <div class="cv-field"><label for="cl-close">${T("Grußformel")}</label><input id="cl-close" data-l="closing" placeholder="${T("Mit freundlichen Grüßen")}"></div>
          </div>
          <div class="cv-letter__preview" data-letter-preview></div>
        </div>
        <p class="form-error" data-letter-error role="alert" hidden></p>
        <div class="cv-dialog__actions">
          <button value="cancel" class="btn btn--ghost">${T("Schließen")}</button>
          <button type="button" class="btn btn--primary" data-letter-pdf>${T("Anschreiben als PDF")}</button>
        </div>
      </form>
    </dialog>
  </section>`;
}

// PDF-Formular ausfüllen: Seiten als Bild, darüber echte Eingabefelder an der Stelle der PDF-Felder
// (Logik: public/assets/form.js – alles läuft im Browser, die PDF wird nicht hochgeladen)
function formWorkspace(t) {
  const c = catById[t.cat].color;
  return `<section class="tool tool--${c}" data-form aria-label="${esc(t.name)}">
    <div class="stage stage--pick">
      <div class="drop" data-drop>
        ${toolIcon(t, 56)}
        <label class="btn btn--primary btn--lg drop__btn">
          ${ICON.upload}<span>${T("Datei auswählen")}</span>
          <input type="file" class="visually-hidden" accept=".pdf,application/pdf">
        </label>
        <p class="drop__or">${T("oder Datei hierher ziehen")}</p>
        <p class="drop__hint">${T("PDF-Formular, bis zu 500 MB")}</p>
      </div>
      <p class="privacy">${ICON.shield}<span>${T("<strong>Im Browser:</strong> Deine Datei wird nicht hochgeladen.")}</span></p>
    </div>

    <div class="stage stage--busy" hidden aria-live="polite">
      <div class="busy"><div class="busy__bar"><span></span></div><p data-busy-text>${T("Formular wird geöffnet …")}</p></div>
    </div>

    <div class="stage stage--work" hidden>
      <div class="fm-bar">
        <p class="fm-bar__info" data-info></p>
        <label class="fm-check"><input type="checkbox" data-highlight checked> ${T("Felder hervorheben")}</label>
        <label class="fm-check"><input type="checkbox" data-flatten> ${T("Formular fixieren (danach nicht mehr änderbar)")}</label>
        <span class="fm-add">${T("Feld hinzufügen:")} <button type="button" class="btn btn--ghost btn--sm" data-add="text" aria-pressed="false">${T("+ Textfeld")}</button> <button type="button" class="btn btn--ghost btn--sm" data-add="check" aria-pressed="false">${T("+ Kästchen")}</button></span>
        <button type="button" class="btn btn--link" data-reset>${T("Alles leeren")}</button>
        <button type="button" class="btn btn--link" data-other>${T("Andere Datei wählen")}</button>
        <button type="button" class="btn btn--ghost" data-save-empty hidden>${T("Als leeres ausfüllbares PDF speichern")}</button>
        <button type="button" class="btn btn--primary" data-save>${ICON.download || ""}<span>${T("Ausgefüllte PDF herunterladen")}</span></button>
      </div>
      <div class="fm-empty" data-empty hidden>
        <h2>${T("Keine Felder gefunden")}</h2>
        <p class="fm-xfa" data-xfa hidden>${T("Dieses Formular ist ein „dynamisches“ XFA-Formular (z. B. viele CERFA- und Behördenformulare). Browser können es nicht anzeigen. Lade die statische Fassung bzw. Druckversion des Formulars herunter und öffne sie hier – dann werden die Felder automatisch erkannt.")}</p>
        <p data-empty-detect>${T("Diese PDF hat keine Formularfelder, und es wurden keine Linien oder Kästchen zum Ausfüllen erkannt. Klicke oben auf „+ Textfeld“ und dann auf die Stelle in der Seite, an die du schreiben möchtest.")}</p>
        <p>${T("Oder schreibe frei auf die Seite:")}</p>
        <p><a class="btn btn--primary" href="${url("edit")}">${T("Text einfügen mit „PDF bearbeiten“")}</a> <a class="btn btn--ghost" href="${url("sign")}">${T("Nur unterschreiben")}</a></p>
      </div>
      <p class="fm-note" data-note hidden></p>
      <div class="fm-pages" data-pages></div>
    </div>

    <div class="stage stage--done" hidden>
      <div class="done">
        <p class="done__title">${T("Fertig!")}</p>
        <p data-done-info></p>
        <p><a class="btn btn--primary btn--lg" data-download download>${T("Herunterladen")}</a></p>
        <p><button type="button" class="btn btn--link" data-back>${T("Zurück zum Formular")}</button></p>
        <p class="done__next">${T("Weiter mit:")} <a href="${url("sign")}">${esc(bySlug.sign ? bySlug.sign.name : "PDF unterschreiben")}</a> · <a href="${url("compress")}">${esc(bySlug.compress.name)}</a> · <a href="${url("merge")}">${esc(bySlug.merge.name)}</a></p>
      </div>
    </div>
  </section>`;
}

// E-Rechnung im Browser anzeigen (XRechnung, Peppol-UBL, ZUGFeRD/Factur-X) – Logik: public/assets/einvoice.js
function einvoiceWorkspace(t) {
  const c = catById[t.cat].color;
  return `<section class="tool tool--${c}" data-einvoice aria-label="${esc(t.name)}">
    <div class="stage stage--pick">
      <div class="drop" data-drop>
        ${toolIcon(t, 56)}
        <label class="btn btn--primary btn--lg drop__btn">${ICON.upload}<span>${T("Datei auswählen")}</span>
          <input type="file" class="visually-hidden" accept=".xml,.pdf,application/xml,text/xml,application/pdf"></label>
        <p class="drop__or">${T("oder Datei hierher ziehen")}</p>
        <p class="drop__hint">${T("XRechnung, Peppol-UBL (.xml), CII oder ZUGFeRD-/Factur-X-PDF, bis zu 15 MB")}</p>
      </div>
    </div>
    <div class="stage stage--busy" hidden aria-live="polite"><div class="busy"><div class="busy__bar"><span></span></div><p>${T("Rechnung wird gelesen und nachgerechnet …")}</p></div></div>
    <div class="stage stage--work" hidden>
      <div class="ev-bar">
        <p class="ev-status" data-status></p>
        <button type="button" class="btn btn--primary" data-print>${T("Als PDF speichern / drucken")}</button>
        ${LANG === "de" ? `<button type="button" class="btn btn--ghost" data-pdf>${T("Prüfbericht als PDF")}</button>` : ""}
        <button type="button" class="btn btn--link" data-other>${T("Andere Datei wählen")}</button>
      </div>
      <ul class="ev-findings" data-findings></ul>
      <article class="ev-doc" data-doc></article>
      <p class="ev-note">${T("Diese Ansicht ist eine lesbare Darstellung. Aufbewahren musst du die Original-Datei (XML bzw. PDF).")}</p>
    </div>
  </section>`;
}

// GiroCode / EPC-QR für Überweisungen – Logik: public/assets/girocode.js (alles im Browser)
function girocodeWorkspace(t) {
  const c = catById[t.cat].color;
  const f = (k, label, o = {}) =>
    `<label class="iv-f${o.wide ? " iv-f--wide" : ""}"><span>${T(label)}${o.opt ? ` <small>${T("(optional)")}</small>` : ""}</span><input data-f="${k}" ${o.attrs || ""}${o.ph ? ` placeholder="${esc(T(o.ph))}"` : ""}><small class="gc-err" data-err="${k}" aria-live="polite"></small></label>`;
  return `<section class="tool tool--${c}" data-girocode aria-label="${esc(t.name)}">
    <div class="gc">
      <div class="gc-form iv">
        <fieldset class="iv-box"><legend>${T("Überweisung")}</legend>
          <div class="iv-grid">
            ${f("name", "Empfänger (Name)", { wide: true, attrs: 'autocomplete="organization" maxlength="70"', ph: "z. B. Max Mustermann oder Firma GmbH" })}
            ${f("iban", "IBAN", { wide: true, attrs: 'autocomplete="off" spellcheck="false" inputmode="text"', ph: "DE00 0000 0000 0000 0000 00" })}
            ${f("bic", "BIC", { opt: true, attrs: 'autocomplete="off" spellcheck="false" maxlength="11"' })}
            ${f("amount", "Betrag in €", { opt: true, attrs: 'inputmode="decimal"', ph: "z. B. 49,90" })}
            ${f("text", "Verwendungszweck", { wide: true, opt: true, attrs: 'maxlength="140"', ph: "z. B. Rechnung 2026-001" })}
          </div>
        </fieldset>
        <p class="iv-hint">${T("Bekannte Angaben (Name, IBAN, BIC) merkt sich nur dein Browser für das nächste Mal.")}</p>
      </div>
      <div class="gc-out">
        <div class="gc-code" data-preview aria-live="polite"></div>
        <p class="gc-sum" data-summary></p>
        <div class="gc-btns">
          <button type="button" class="btn btn--primary" data-png data-needs-code disabled>${T("Als PNG herunterladen")}</button>
          <button type="button" class="btn btn--ghost" data-svg data-needs-code disabled>${T("Als SVG")}</button>
        </div>
      </div>
    </div>
    <div class="gc-pdf iv-box">
      <h2 class="gc-pdf__title">${T("GiroCode auf eine Rechnung setzen")}</h2>
      <p class="iv-hint">${T("Wähle deine Rechnung als PDF – der Code wird direkt auf die Seite gesetzt. Die Datei verlässt deinen Browser nicht.")}</p>
      <label class="btn btn--ghost">${ICON.upload}<span>${T("Rechnung (PDF) wählen")}</span><input type="file" class="visually-hidden" accept=".pdf,application/pdf" data-pdffile></label>
      <span class="gc-pdfname" data-pdfstatus></span>
      <div class="gc-pdfwork" data-pdfwork hidden>
        <div class="gc-opts">
          <label class="iv-f"><span>${T("Seite")}</span><select data-page><option value="last">${T("Letzte Seite")}</option><option value="first">${T("Erste Seite")}</option></select></label>
          <label class="iv-f"><span>${T("Position")}</span><select data-pos><option value="bottom-right">${T("Unten rechts")}</option><option value="bottom-left">${T("Unten links")}</option><option value="top-right">${T("Oben rechts")}</option><option value="top-left">${T("Oben links")}</option></select></label>
          <label class="iv-f"><span>${T("Größe")}</span><select data-size><option value="25">25 mm</option><option value="30" selected>30 mm</option><option value="40">40 mm</option></select></label>
          <label class="gc-check"><input type="checkbox" data-caption checked> ${T("„Zahlen mit Code“ darunter")}</label>
        </div>
        <div class="gc-pdfview" data-pdfview><canvas data-pdfcanvas></canvas></div>
        <button type="button" class="btn btn--primary" data-pdfsave data-needs-code disabled>${T("Rechnung mit GiroCode herunterladen")}</button>
      </div>
    </div>
  </section>`;
}

// Dokument scannen – Logik: public/assets/scan.js (alles im Browser)
function scanWorkspace(t) {
  const c = catById[t.cat].color;
  return `<section class="tool tool--${c}" data-scan aria-label="${esc(t.name)}">
    <div class="stage" data-stage="pick">
      <div class="drop">
        ${toolIcon(t, 56)}
        <label class="btn btn--primary btn--lg drop__btn">${ICON.upload}<span>${T("Foto aufnehmen")}</span>
          <input type="file" class="visually-hidden" accept="image/*" capture="environment" multiple data-files></label>
        <label class="btn btn--ghost">${T("Bilder auswählen")}<input type="file" class="visually-hidden" accept="image/*" multiple data-files></label>
        <p class="drop__hint">${T("Lege das Blatt auf einen dunklen Untergrund – dann findet das Werkzeug die Ecken automatisch.")}</p>
        <p class="sc-error" data-error aria-live="polite"></p>
      </div>
    </div>
    <div class="stage stage--busy" data-stage="busy" hidden aria-live="polite"><div class="busy"><div class="busy__bar"><span></span></div><p>${T("Bild wird bearbeitet …")}</p></div></div>
    <div class="stage" data-stage="edit" hidden>
      <p class="sc-help">${T("Ziehe die vier Ecken genau auf die Ecken des Blatts.")} <span data-editcount></span></p>
      <div class="sc-editor" data-editor><canvas data-photo></canvas><svg data-corners></svg></div>
      <div class="sc-btns">
        <button type="button" class="btn btn--primary" data-accept>${T("Übernehmen")}</button>
        <button type="button" class="btn btn--ghost" data-redetect>${T("Ecken neu suchen")}</button>
        <button type="button" class="btn btn--ghost" data-full>${T("Ganzes Bild")}</button>
        <button type="button" class="btn btn--link" data-skip>${T("Foto verwerfen")}</button>
      </div>
    </div>
    <div class="stage" data-stage="pages" hidden>
      <div class="sc-bar">
        <label class="iv-f"><span>${T("Darstellung")}</span><select data-filter>
          <option value="color">${T("Verbessert (Farbe)")}</option><option value="gray">${T("Graustufen")}</option><option value="bw">${T("Schwarz-Weiß (Text)")}</option><option value="original">${T("Original")}</option></select></label>
        <label class="iv-f"><span>${T("Seitengröße")}</span><select data-format><option value="a4">A4</option><option value="fit">${T("Wie das Foto")}</option></select></label>
        <span class="sc-count" data-pagecount></span>
      </div>
      <ol class="sc-pages" data-pagelist></ol>
      <div class="sc-btns">
        <button type="button" class="btn btn--primary btn--lg" data-build>${T("PDF erstellen")}</button>
        <button type="button" class="btn btn--ghost" data-more>${T("Weitere Seite hinzufügen")}</button>
      </div>
      <div class="done" data-finished hidden>
        <p data-done></p>
        <a class="btn btn--ghost" data-dl href="#" download>${T("Noch einmal herunterladen")}</a>
        <p class="done__next">${T("Weiter mit:")} <a href="${url("ocr")}">${esc(bySlug["ocr"].name)}</a> · <a href="${url("compress")}">${esc(bySlug["compress"].name)}</a> · <a href="${url("translate")}">${esc(bySlug["translate"].name)}</a></p>
      </div>
    </div>
  </section>`;
}

// Arbeitszeugnis entschlüsseln – Logik: public/assets/zeugnis.js, Auswertung: /api/ai/zeugnis
function zeugnisWorkspace(t) {
  const c = catById[t.cat].color;
  return `<section class="tool tool--${c}" data-zeugnis aria-label="${esc(t.name)}">
    <div class="stage" data-stage="pick">
      <div class="drop" data-drop>
        ${toolIcon(t, 56)}
        <label class="btn btn--primary btn--lg drop__btn">${ICON.upload}<span>${T("Zeugnis auswählen")}</span>
          <input type="file" class="visually-hidden" accept=".pdf,.doc,.docx,.odt,.rtf,.txt,.jpg,.jpeg,.png,application/pdf,image/*" data-file></label>
        <p class="drop__hint">${T("PDF, Word oder Foto – auch gescannt")}</p>
        <p class="zg-filename" data-filename></p>
      </div>
      <p class="zg-or">${T("oder Text einfügen")}</p>
      <textarea class="zg-text" rows="7" data-text placeholder="${esc(T("Text des Arbeitszeugnisses hier einfügen …"))}"></textarea>
      <p class="zg-error" data-error aria-live="polite"></p>
      <button type="button" class="btn btn--primary btn--lg" data-run>${T("Zeugnis entschlüsseln")}</button>
      <p class="iv-hint">${T("Das Zeugnis wird zur Auswertung an einen KI-Dienst übermittelt, nicht gespeichert und danach gelöscht.")}</p>
    </div>
    <div class="stage stage--busy" data-stage="busy" hidden aria-live="polite"><div class="busy"><div class="busy__bar"><span></span></div><p>${T("Zeugnis wird gelesen und entschlüsselt …")}</p></div></div>
    <div class="stage zg-result" data-stage="result" hidden>
      <div class="zg-head">
        <div class="zg-grade" data-grade></div>
        <div><p class="zg-kicker">${T("Geschätzte Gesamtnote")}</p><p class="zg-label" data-label></p></div>
      </div>
      <p class="zg-summary" data-summary></p>
      <div data-phrases></div>
      <div class="zg-box zg-box--warn" data-box><h3>${T("Was fehlt")}</h3><ul data-missing></ul></div>
      <div class="zg-box" data-box><h3>${T("Tipps")}</h3><ul data-tips></ul></div>
      <p class="iv-hint">${T("Die Auswertung ist eine Einschätzung der KI und keine Rechtsberatung. Bei Streit über ein Zeugnis hilft eine Fachanwältin oder ein Fachanwalt für Arbeitsrecht.")}</p>
      <div class="sc-btns">
        <button type="button" class="btn btn--primary" data-print>${T("Als PDF speichern / drucken")}</button>
        <button type="button" class="btn btn--ghost" data-again>${T("Anderes Zeugnis prüfen")}</button>
      </div>
    </div>
  </section>`;
}

// Musterbriefe (Logik und Brieftexte: public/assets/letter.js). data-default = Vorlage der Ratgeberseite
function letterWorkspace(t) {
  const c = catById[t.cat].color;
  const g = (k, label, o = {}) => `<label class="iv-f${o.wide ? " iv-f--wide" : ""}"><span>${T(label)}</span><input data-g="${k}" type="${o.type || "text"}"${o.ph ? ` placeholder="${esc(T(o.ph))}"` : ""}${o.ac ? ` autocomplete="${o.ac}"` : ""}${o.val ? ` value="${esc(o.val)}"` : ""}></label>`;
  return `<section class="tool tool--${c}" data-letter data-default="${esc((t.defaults && t.defaults.type) || "")}" data-prefill="${esc(JSON.stringify((t.defaults && t.defaults.prefill) || {}))}" aria-label="${esc(t.name)}">
    <div class="lt">
      <div class="lt-form iv">
        <fieldset class="iv-box">
          <legend>${T("Vorlage")}</legend>
          <select data-type class="lt-type" aria-label="${T("Vorlage")}"></select>
          <div class="iv-grid lt-own" data-own></div>
          <p class="lt-hint" data-hint></p>
        </fieldset>
        <fieldset class="iv-box">
          <legend>${T("Absender (du)")}</legend>
          <div class="iv-grid">
            ${g("s_name", "Vor- und Nachname", { wide: true, ac: "name" })}
            ${g("s_street", "Straße und Hausnummer", { wide: true, ac: "street-address" })}
            ${g("s_city", "PLZ und Ort", { wide: true, ph: "z. B. 64283 Darmstadt" })}
            ${g("s_contact", "E-Mail oder Telefon (optional)", { wide: true })}
          </div>
          <label class="iv-check"><input type="checkbox" data-remember checked> ${T("Meine Angaben in diesem Browser merken")}</label>
        </fieldset>
        <fieldset class="iv-box">
          <legend>${T("Empfänger")}</legend>
          <div class="iv-grid">
            ${g("r_name", "Firma / Behörde / Name", { wide: true })}
            ${g("r_extra", "Zusatz (optional)", { wide: true, ph: "z. B. Kundenservice oder z. Hd. Frau Müller" })}
            ${g("r_street", "Straße und Hausnummer oder Postfach", { wide: true })}
            ${g("r_city", "PLZ und Ort", { wide: true })}
          </div>
        </fieldset>
        <fieldset class="iv-box">
          <legend>${T("Brief")}</legend>
          <div class="iv-grid">
            ${g("place", "Ort", { ph: "z. B. Darmstadt" })}
            ${g("date", "Datum", { type: "date" })}
            ${g("salutation", "Anrede", { wide: true, val: "Sehr geehrte Damen und Herren," })}
          </div>
          <label class="iv-f iv-f--wide lt-text"><span>${T("Brieftext – du kannst ihn frei ändern")}</span><textarea data-text rows="10"></textarea></label>
          <button type="button" class="btn btn--link" data-restore hidden>${T("Vorlage wiederherstellen")}</button>
        </fieldset>
      </div>
      <div class="lt-side">
        <div class="lt-paper"><canvas data-preview aria-label="${T("Vorschau des Briefs")}"></canvas></div>
        <p class="lt-pages" data-pages></p>
        <button type="button" class="btn btn--primary btn--lg lt-dl" data-download>${ICON.download || ""}<span>${T("Brief als PDF herunterladen")}</span></button>
        <p class="privacy">${ICON.shield}<span>${T("<strong>Im Browser:</strong> Der Brief wird auf deinem Gerät erstellt, nichts wird hochgeladen.")}</span></p>
        ${LANG === "de" ? "" : `<p class="lt-note">${T("Der Brief selbst wird auf Deutsch erstellt – so, wie ihn deutsche Firmen und Behörden erwarten.")}</p>`}
        <p class="lt-note">${T("Keine Rechtsberatung: Die Vorlagen decken übliche Fälle ab. Prüfe Fristen und Besonderheiten deines Vertrags.")}</p>
      </div>
    </div>
  </section>`;
}

// E-Rechnung erstellen: Formular → ZUGFeRD-PDF oder XRechnung-XML (Logik: public/assets/invoice.js)
// data-k = Pfad im JSON für den E-Rechnung-Dienst (z. B. seller.name); data-x = nur für XRechnung Pflicht
function invoiceWorkspace(t) {
  const c = catById[t.cat].color;
  const f = (k, label, o = {}) => `<label class="iv-f${o.wide ? " iv-f--wide" : ""}${o.small ? " iv-f--s" : ""}"><span>${T(label)}${o.req ? ' <b class="iv-req" title="' + T("Pflichtangabe") + '">*</b>' : ""}${o.x ? ' <b class="iv-req iv-req--x" title="' + T("Pflicht bei XRechnung") + '">*</b>' : ""}</span><input data-k="${k}" type="${o.type || "text"}"${o.ph ? ` placeholder="${esc(T(o.ph))}"` : ""}${o.ac ? ` autocomplete="${o.ac}"` : ""}${o.im ? ` inputmode="${o.im}"` : ""}${o.val ? ` value="${o.val}"` : ""}></label>`;
  const party = (who) => `
        ${f(`${who}.name`, "Name / Firma", { req: true, wide: true, ac: who === "seller" ? "organization" : "off" })}
        ${f(`${who}.street`, "Straße und Hausnummer", { req: true, wide: true })}
        ${f(`${who}.postal_code`, "PLZ", { req: true, small: true, im: "numeric" })}
        ${f(`${who}.city`, "Ort", { req: true })}
        ${f(`${who}.country_code`, "Land (Code)", { small: true, val: "DE", ph: "DE" })}`;
  return `<section class="tool tool--${c}" data-invoice aria-label="${esc(t.name)}">
    <div class="iv-import" data-import>
      <div>
        <p class="iv-import__title">${T("Schon eine Rechnung als PDF oder Foto?")}</p>
        <p>${T("Lade sie hoch: Die Daten werden mit KI ausgelesen (auch bei Scans) und dir zur Bestätigung gezeigt. Erst danach wird die E-Rechnung erstellt.")}</p>
      </div>
      <label class="btn btn--ghost">${ICON.upload}<span>${T("Rechnung hochladen")}</span><input type="file" class="visually-hidden" accept=".pdf,.jpg,.jpeg,.png,.heic,application/pdf,image/*" data-import-file></label>
      <p class="iv-import__busy" data-import-busy hidden><span class="iv-spin"></span> ${T("Rechnung wird gelesen … das dauert bei Scans etwas länger.")}</p>
    </div>

    <div class="iv-confirm" data-confirm hidden>
      <h2>${T("Stimmen diese Angaben?")}</h2>
      <p>${T("Diese Daten wurden aus deiner Rechnung gelesen und kommen so in die E-Rechnung. Bitte prüfe sie – besonders die markierten Stellen.")}</p>
      <ul class="iv-warn" data-warnings></ul>
      <div class="iv-confirm__sheet" data-confirm-sheet></div>
      <div class="iv-actions">
        <button type="button" class="btn btn--ghost" data-edit>${T("Angaben korrigieren")}</button>
        <button type="button" class="btn btn--primary btn--lg" data-confirm-ok>${T("Alles korrekt – E-Rechnung erstellen")}</button>
      </div>
    </div>

    <form class="iv" novalidate>
      <div class="iv-layout"><div class="iv-main">
      <fieldset class="iv-box iv-format">
        <legend>${T("Format")}</legend>
        <label class="iv-opt"><input type="radio" name="iv-format" value="pdf" checked> <span><b>${T("ZUGFeRD-PDF")}</b> ${T("– für Firmen und Privatkunden: normale PDF mit eingebetteten Rechnungsdaten")}</span></label>
        <label class="iv-opt"><input type="radio" name="iv-format" value="xml"> <span><b>${T("XRechnung (XML)")}</b> ${T("– für Behörden und öffentliche Auftraggeber (Leitweg-ID)")}</span></label>
      </fieldset>

      <div class="iv-cols">
        <fieldset class="iv-box">
          <legend>${T("Rechnungssteller (du)")}</legend>
          <div class="iv-grid">${party("seller")}
            ${f("seller.vat_id", "USt-IdNr.", { ph: "DE123456789" })}
            ${f("seller.tax_number", "oder Steuernummer", { ph: "z. B. 007/123/45678" })}
            ${f("seller.contact_name", "Ansprechpartner", { x: true, ac: "name" })}
            ${f("seller.phone", "Telefon", { x: true, type: "tel", ac: "tel" })}
            ${f("seller.email", "E-Mail", { x: true, type: "email", ac: "email" })}
            ${f("iban", "IBAN", { x: true, wide: true, ph: "DE00 0000 0000 0000 0000 00" })}
            ${f("bic", "BIC (optional)", { small: true })}
          </div>
          <label class="iv-check"><input type="checkbox" data-k="small_business"> ${T("Kleinunternehmer nach § 19 UStG (keine Umsatzsteuer)")}</label>
          <label class="iv-check"><input type="checkbox" data-remember checked> ${T("Meine Angaben in diesem Browser merken")}</label>
        </fieldset>

        <fieldset class="iv-box">
          <legend>${T("Rechnungsempfänger")}</legend>
          <div class="iv-grid">${party("buyer")}
            ${f("buyer.email", "E-Mail", { x: true, type: "email" })}
            ${f("buyer_reference", "Leitweg-ID oder Bestellnummer", { wide: true, ph: "z. B. 991-12345-67" })}
          </div>
        </fieldset>
      </div>

      <fieldset class="iv-box">
        <legend>${T("Rechnung")}</legend>
        <div class="iv-grid iv-grid--4">
          ${f("number", "Rechnungsnummer", { req: true, ph: "z. B. 2026-001" })}
          ${f("issue_date", "Rechnungsdatum", { req: true, type: "date" })}
          ${f("delivery_date", "Leistungsdatum", { type: "date" })}
          ${f("due_days", "Zahlungsziel (Tage)", { type: "number", val: "14", small: true })}
        </div>
        <label class="iv-check"><input type="checkbox" data-credit> ${T("Gutschrift statt Rechnung")}</label>
      </fieldset>

      <fieldset class="iv-box">
        <legend>${T("Positionen")}</legend>
        <div class="iv-lines" data-lines>
          <div class="iv-line iv-line--head" aria-hidden="true"><span>${T("Bezeichnung")}</span><span>${T("Menge")}</span><span>${T("Einheit")}</span><span>${T("Einzelpreis netto (€)")}</span><span>${T("USt.")}</span><span>${T("Betrag netto")}</span><span></span></div>
        </div>
        <template data-line-tpl>
          <div class="iv-line">
            <input data-l="name" aria-label="${T("Bezeichnung")}" placeholder="${T("z. B. Webdesign Startseite")}">
            <input data-l="quantity" aria-label="${T("Menge")}" inputmode="decimal" value="1">
            <select data-l="unit_code" aria-label="${T("Einheit")}"><option value="C62">${T("Stück")}</option><option value="HUR">${T("Stunde")}</option><option value="DAY">${T("Tag")}</option><option value="MON">${T("Monat")}</option><option value="KGM">kg</option><option value="LS">${T("Pauschale")}</option></select>
            <input data-l="unit_price" aria-label="${T("Einzelpreis netto (€)")}" inputmode="decimal" placeholder="0,00">
            <select data-l="vat_rate" aria-label="${T("USt.")}"><option value="19">19 %</option><option value="7">7 %</option><option value="0">0 %</option></select>
            <output data-l-total>0,00</output>
            <button type="button" class="iv-del" data-del aria-label="${T("Position entfernen")}">×</button>
          </div>
        </template>
        <button type="button" class="btn btn--ghost btn--sm" data-add-line>${T("+ Position hinzufügen")}</button>
        <dl class="iv-sum" data-sum></dl>
        <label class="iv-f iv-f--wide"><span>${T("Bemerkung (optional)")}</span><textarea data-k="note" rows="2" placeholder="${T("z. B. Vielen Dank für Ihren Auftrag!")}"></textarea></label>
      </fieldset>
      </div>
      <aside class="iv-aside">
        <p class="iv-aside__title">${T("Vorschau")}</p>
        <div class="iv-sheet" data-sheet></div>
      </aside></div>

      <div class="iv-missing" data-missing hidden role="alert"></div>
      <div class="iv-actions">
        <button type="button" class="btn btn--link" data-example>${T("Mit Beispieldaten ausfüllen")}</button>
        <button type="submit" class="btn btn--primary btn--lg" data-submit>${T("E-Rechnung erstellen")}</button>
      </div>
      <p class="privacy">${ICON.shield}<span>${T("Deine Angaben werden nur zum Erstellen an unseren Server geschickt und nicht gespeichert. „Merken“ speichert sie nur in deinem Browser.")}</span></p>
    </form>

    <div class="stage stage--done" hidden>
      <div class="done">
        <p class="done__title">${T("Deine E-Rechnung ist fertig!")}</p>
        <p data-done-info></p>
        <div class="iv-pdf" data-pdf></div>
        <p><a class="btn btn--primary btn--lg" data-download download>${T("Herunterladen")}</a></p>
        <p><button type="button" class="btn btn--link" data-back>${T("Zurück zur Rechnung")}</button> · <button type="button" class="btn btn--link" data-next>${T("Nächste Rechnung")}</button></p>
        <p class="done__next">${T("Weiter mit:")} <a href="${url("e-rechnung-pruefen")}">${esc(bySlug["e-rechnung-pruefen"].name)}</a> · <a href="${url("xrechnung-anzeigen")}">${esc(bySlug["xrechnung-anzeigen"].name)}</a></p>
      </div>
    </div>
  </section>`;
}

// PDF → PowerPoint mit Design-Auswahl und Live-Vorschau (Logik: public/assets/slides.js)
// PDF automatisieren: mehrere Werkzeuge nacheinander auf dieselben Dateien (Logik: public/assets/workflow.js).
// Die Schritte laufen über dieselben Server-Schnittstellen wie die einzelnen Werkzeuge bzw. im Browser.
function workflowWorkspace(t) {
  const c = catById[t.cat].color;
  // [id, Name, Kurzbeschreibung, Schritte]
  const presets = [
    ["email", T("Fertig für E-Mail"), T("Zusammenfügen und auf höchstens 5 MB bringen"), "merge,maxsize:5"],
    ["portal", T("Upload-Portal (max. 2 MB)"), T("Zusammenfügen und so weit verkleinern, dass es unter 2 MB bleibt"), "merge,maxsize:2"],
    ["archive", T("Scans archivieren"), T("Zusammenfügen, Text erkennbar machen, als PDF/A speichern"), "merge,ocr,pdfa"],
    ["private", T("Vertraulich verschicken"), T("Zusammenfügen, verkleinern, mit Passwort schützen"), "merge,compress,protect"],
    ["draft", T("Entwurf kennzeichnen"), T("Zusammenfügen, Seitenzahlen, Wasserzeichen „ENTWURF“"), "merge,pagenumbers,watermark"],
    ["word", T("Scan in Word"), T("Zusammenfügen und als bearbeitbare Word-Datei ausgeben"), "merge,word"],
  ];
  return `<section class="tool tool--${c}" data-workflow aria-label="${esc(t.name)}">
    <div class="wf">
      <div class="wf__col">
        <h2 class="wf__h">${T("1. Ablauf wählen")}</h2>
        <div class="wf-presets" role="list">
          ${presets
            .map(
              ([id, name, desc, steps]) =>
                `<button type="button" class="wf-preset" role="listitem" data-preset="${id}" data-steps="${steps}"><strong>${name}</strong><span>${desc}</span></button>`
            )
            .join("")}
        </div>
        <div class="wf-saved" data-saved hidden><p class="wf__sub">${T("Deine gespeicherten Abläufe")}</p><div data-saved-list></div></div>
        <h2 class="wf__h">${T("2. Schritte anpassen")}</h2>
        <ol class="wf-steps" data-steplist></ol>
        <div class="wf-add">
          <select data-add aria-label="${T("Schritt hinzufügen")}">
            <option value="">${T("+ Schritt hinzufügen …")}</option>
            <option value="merge">${T("Zusammenfügen")}</option>
            <option value="compress">${T("Komprimieren")}</option>
            <option value="maxsize:5">${T("Auf Zielgröße bringen")}</option>
            <option value="ocr">${T("Text erkennen (OCR)")}</option>
            <option value="pagenumbers">${T("Seitenzahlen einfügen")}</option>
            <option value="watermark">${T("Wasserzeichen")}</option>
            <option value="pdfa">${T("PDF/A (Archiv)")}</option>
            <option value="protect">${T("Mit Passwort schützen")}</option>
            <option value="word">${T("In Word umwandeln")}</option>
          </select>
          <button type="button" class="btn btn--link" data-save>${T("Ablauf speichern")}</button>
        </div>
      </div>
      <div class="wf__col">
        <h2 class="wf__h">${T("3. Dateien wählen und starten")}</h2>
        <div class="drop" data-drop>
          ${toolIcon(t, 48)}
          <label class="btn btn--primary btn--lg drop__btn">
            ${ICON.upload}<span>${T("Dateien auswählen")}</span>
            <input type="file" class="visually-hidden" accept=".pdf,application/pdf" multiple data-input>
          </label>
          <p class="drop__or">${T("oder Dateien hierher ziehen")}</p>
          <p class="drop__hint">${T("Eine oder mehrere PDF-Dateien")}</p>
        </div>
        <ul class="wf-files" data-files></ul>
        <div class="wf-pw" data-pw hidden>
          <label for="wf-pw">${T("Passwort für die PDF")}</label>
          <input id="wf-pw" type="password" minlength="4" maxlength="64" autocomplete="new-password" data-password>
        </div>
        <button type="button" class="btn btn--primary btn--lg wf-run" data-run disabled>${T("Ablauf starten")}</button>
        <ol class="wf-log" data-log hidden></ol>
        <p class="form-error" data-error hidden></p>
        <div class="wf-done" data-done hidden>
          <a class="btn btn--primary btn--lg" data-download href="#">${T("Herunterladen")}</a>
        </div>
        <p class="privacy">${ICON.shield}<span>${T("<strong>Sicher:</strong> Verschlüsselte Übertragung, die Dateien werden spätestens nach 30 Minuten gelöscht.")}</span></p>
      </div>
    </div>
  </section>`;
}

function slidesWorkspace(t) {
  const c = catById[t.cat].color;
  const presets = [
    ["orig", T("Original"), "#ffffff", "#002776"],
    ["modern", T("Modern"), "#f8fafc", "#4f46e5"],
    ["dark", T("Dunkel"), "#0f172a", "#f59e0b"],
    ["soft", T("Sanft"), "#fdf6ec", "#b45309"],
  ];
  const fonts = ["Calibri", "Arial", "Helvetica", "Verdana", "Georgia", "Times New Roman"];
  return `<section class="tool tool--${c}" data-slides aria-label="${esc(t.name)}">
    <div class="stage stage--pick">
      <div class="drop" data-drop>
        ${toolIcon(t, 56)}
        <label class="btn btn--primary btn--lg drop__btn">
          ${ICON.upload}<span>${T("Datei auswählen")}</span>
          <input type="file" class="visually-hidden" accept=".pdf,application/pdf">
        </label>
        <p class="drop__or">${T("oder Datei hierher ziehen")}</p>
        <p class="drop__hint">${T("PDF-Datei, bis zu 500 MB und 80 Seiten")}</p>
      </div>
      <p class="privacy">${ICON.shield}<span>${T("<strong>Sicher:</strong> Verschlüsselte Übertragung, die Dateien werden spätestens nach 30 Minuten gelöscht.")}</span></p>
    </div>

    <div class="stage stage--busy" hidden aria-live="polite">
      <div class="busy">
        <div class="busy__bar"><span data-progress></span></div>
        <p data-busy-text>${T("Folien werden vorbereitet …")}</p>
      </div>
    </div>

    <div class="stage stage--work" hidden>
      <div class="work">
        <div class="work__main">
          <p class="work__help">${T("So sieht deine Präsentation aus. Texte bleiben in PowerPoint und Keynote bearbeitbar, Formeln und Bilder stehen an ihrem Platz.")}</p>
          <div class="sl-stage"><div class="sl-slide" data-slide></div></div>
          <div class="sl-nav">
            <button type="button" class="btn btn--ghost btn--sm" data-prev aria-label="${T("Vorherige Folie")}">‹</button>
            <span data-counter></span>
            <button type="button" class="btn btn--ghost btn--sm" data-next aria-label="${T("Nächste Folie")}">›</button>
            <span class="sl-nav__sel">
              <button type="button" class="btn btn--link" data-all>${T("Alle")}</button>
              <button type="button" class="btn btn--link" data-none>${T("Keine")}</button>
            </span>
          </div>
          <ol class="sl-thumbs" data-thumbs></ol>
        </div>
        <aside class="work__side">
          <p class="work__summary" data-summary></p>
          <fieldset class="sl-presets">
            <legend>${T("Design")}</legend>
            ${presets
              .map(
                ([id, label, bg, ac], i) =>
                  `<button type="button" class="sl-preset${i === 0 ? " is-on" : ""}" data-preset="${id}" aria-pressed="${i === 0}"><span class="sl-preset__sw" style="background:${bg}"><i style="background:${ac}"></i></span>${label}</button>`
              )
              .join("")}
          </fieldset>
          <div class="sl-row">
            <div class="field"><label for="sl-bg">${T("Hintergrund")}</label><input type="color" id="sl-bg" data-opt="bg" value="#ffffff"></div>
            <div class="field"><label for="sl-accent">${T("Akzentfarbe")}</label><input type="color" id="sl-accent" data-opt="accent" value="#002776"></div>
          </div>
          <div class="field">
            <label for="sl-font">${T("Schrift")}</label>
            <select id="sl-font" data-opt="font">
              <option value="orig">${T("Wie im Original")}</option>
              ${fonts.map((f) => `<option>${f}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="sl-format">${T("Folienformat")}</label>
            <select id="sl-format" data-opt="format">
              <option value="orig">${T("Wie die PDF")}</option>
              <option value="4:3">4:3</option>
              <option value="16:9">${T("16:9 (Breitbild)")}</option>
            </select>
          </div>
          <label class="check"><input type="checkbox" data-opt="hideRepeat"> ${T("Kopf- und Fußzeile entfernen")}</label>
          <p class="form-error" data-error role="alert" hidden></p>
          <button type="button" class="btn btn--primary btn--lg btn--block" data-build>${T("PowerPoint herunterladen")}</button>
          <button type="button" class="btn btn--link" data-reset>${T("Andere Datei wählen")}</button>
        </aside>
      </div>
    </div>
  </section>`;
}

// Hinweis auf ein Partnerprodukt unter dem Werkzeug (z. B. E-Rechnung Agent bei den E-Rechnung-Werkzeugen)
function promoBox(p) {
  return `<aside class="wrap promo" aria-label="${esc(p.title)}">
  <div class="promo__box">
    <div><strong>${esc(p.title)}</strong><p>${esc(p.text)}</p></div>
    <a class="promo__btn" href="${esc(p.url)}" rel="noopener">${esc(p.button)}</a>
  </div>
</aside>`;
}

// Übersichtsseite „Bewerbung & Lebenslauf“: alle Werkzeuge und Ratgeber an einem Ort (stärkt die Seiten gegenseitig)
function bewerbungHub() {
  const own = tools.filter((t) => t.cat === "bewerbung");
  const more = ["merge", "compress", "jpg-to-pdf", "heic-to-pdf", "docx-to-pdf", "ocr"].map((s) => bySlug[s]).filter((t) => t && availableIn(t.slug, LANG));
  const guides = (re) => landingPages.filter((g) => re.test(g.slug) && availableIn(g.slug, LANG));
  const guideList = (list) => `<ul class="hub-guides">${list.map((g) => `<li><a href="${url(g.slug)}"><b>${esc(g.guide)}</b><span>${esc(g.description)}</span></a></li>`).join("")}</ul>`;
  const faq = [
    [T("Was gehört in eine vollständige Bewerbung?"), T("Anschreiben, Lebenslauf und die passenden Nachweise: Arbeitszeugnisse, Abschlusszeugnisse, Zertifikate. Ein Deckblatt ist optional. Online wird alles meist als eine einzige PDF verschickt.")],
    [T("Ist ein Lebenslauf mit PDF Libre ATS-freundlich?"), T("Ja. Die Vorlagen sind einspaltig, enthalten echten Text mit eingebetteten Schriften und übliche Überschriften, sodass Bewerbermanagementsysteme alle Angaben richtig lesen.")],
    [T("Was kostet das?"), FREE ? T("Alle Werkzeuge für die Bewerbung sind kostenlos und ohne Anmeldung nutzbar.") : T("Lebenslauf, Anschreiben, Bewerbungsmappe und alle PDF-Werkzeuge sind kostenlos. Nur einige KI-Funktionen (Formulierungen verbessern, Abgleich mit der Stellenanzeige, KI-Anschreiben, Übersetzung) gehören zu PDF Libre Pro.")],
    [T("Werden meine Bewerbungsunterlagen gespeichert?"), T("Nein. Dateien und Angaben werden nur verarbeitet und direkt danach gelöscht. Dein Lebenslauf-Entwurf bleibt nur in deinem Browser.")],
  ];
  const jsonLd = [
    { "@context": "https://schema.org", "@type": "CollectionPage", name: catById.bewerbung.name + " – " + config.name, url: absUrl("bewerbung"), inLanguage: LOCALES[LANG].replace("_", "-") },
    { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: config.name, item: absUrl("") }, { "@type": "ListItem", position: 2, name: catById.bewerbung.name, item: absUrl("bewerbung") }] },
    faqLd(faq),
  ];
  const body = `<div class="tool-head wrap">
  <nav class="crumbs" aria-label="${T("Brotkrümelnavigation")}"><a href="${url("")}">${T("Startseite")}</a><span aria-hidden="true">/</span><span>${esc(catById.bewerbung.name)}</span></nav>
  <h1>${T("Bewerbung &amp; Lebenslauf – alles an einem Ort")}</h1>
  <p class="tool-head__lead">${T("Lebenslauf erstellen, an die Stellenanzeige anpassen, Anschreiben schreiben und alles zu einer Bewerbungsmappe zusammenfügen – kostenlos, ohne Anmeldung und ATS-freundlich.")}</p>
</div>

<section class="wrap" aria-labelledby="hub-tools">
  <h2 id="hub-tools" class="visually-hidden">${T("Werkzeuge für die Bewerbung")}</h2>
  <ol class="hub-flow">
    ${own
      .slice()
      .sort((a, b) => ["lebenslauf-erstellen", "lebenslauf-anpassen", "anschreiben-erstellen", "bewerbungsmappe"].indexOf(a.slug) - ["lebenslauf-erstellen", "lebenslauf-anpassen", "anschreiben-erstellen", "bewerbungsmappe"].indexOf(b.slug))
      .map((t, i) => `<li><a href="${url(t.slug)}" class="hub-step"><span class="hub-step__n">${i + 1}</span>${toolIcon(t, 40)}<b>${esc(t.name)}</b><span>${esc(t.short)}</span></a></li>`)
      .join("\n    ")}
  </ol>
</section>

<section class="wrap article">
  <h2>${T("In vier Schritten zur fertigen Bewerbung")}</h2>
  <p>${T('Eine überzeugende Bewerbung besteht heute fast immer aus einer einzigen PDF-Datei: Anschreiben, Lebenslauf und Zeugnisse – sauber sortiert, gut lesbar und klein genug für jedes Bewerbungsportal. Mit PDF Libre erstellst du zuerst deinen <a href="{cv}">Lebenslauf</a> (oder importierst deinen alten), <a href="{fit}">passt ihn an die Stellenanzeige an</a>, schreibst das <a href="{letter}">Anschreiben</a> im gleichen Design und fügst zum Schluss alles mit der <a href="{mappe}">Bewerbungsmappe</a> zusammen – automatisch unter 5 MB.', { cv: url("lebenslauf-erstellen"), fit: url("lebenslauf-anpassen"), letter: url("anschreiben-erstellen"), mappe: url("bewerbungsmappe") })}</p>
  <p>${T("Egal ob Ausbildung, Praktikum, Werkstudentenjob, Minijob, duales Studium, Berufseinstieg oder Jobwechsel: Die Werkzeuge funktionieren am PC, am Mac und auf dem Handy und erzeugen Unterlagen, die sowohl Personaler als auch Bewerbermanagementsysteme (ATS) gut lesen können.")}</p>

  <h2>${T("Ratgeber: Lebenslauf")}</h2>
  ${guideList(guides(/^lebenslauf-(vorlage|ats|latex|werkstudent|pdf)$/))}

  <h2>${T("Ratgeber: Bewerbungsunterlagen")}</h2>
  ${guideList(guides(/^(bewerbung-|zeugnisse)/))}

  <h2>${T("Checkliste vor dem Absenden")}</h2>
  <ul>
    <li>${T("Lebenslauf auf die Stelle angepasst, wichtigste Erfahrung oben, Daten einheitlich (MM/JJJJ).")}</li>
    <li>${T("Anschreiben mit Namen des Ansprechpartners, richtiger Stelle und Referenznummer.")}</li>
    <li>${T("Alle Unterlagen in einer PDF, in der richtigen Reihenfolge, gut lesbar und unter der Größengrenze.")}</li>
    <li>${T("Sinnvoller Dateiname, z. B. „Bewerbung_Max_Mustermann.pdf“.")}</li>
    <li>${T("Rechtschreibung geprüft – am besten zusätzlich von einer zweiten Person.")}</li>
  </ul>
</section>

<section class="wrap faq" aria-labelledby="faq-title">
  <h2 id="faq-title">${T("Häufige Fragen")}</h2>
  ${faqHtml(faq)}
</section>

<section class="wrap related" aria-labelledby="related-title">
  <h2 id="related-title">${T("Weitere hilfreiche Werkzeuge")}</h2>
  <ul class="tgrid tgrid--compact">
      ${more.map(toolCard).join("\n      ")}
  </ul>
</section>`;
  return page({
    title: T("Bewerbung & Lebenslauf – kostenlos online erstellen | PDF Libre"),
    description: T("Alles für deine Bewerbung: Lebenslauf erstellen (ATS-freundlich), an die Stellenanzeige anpassen, Anschreiben schreiben und Bewerbungsmappe als PDF zusammenfügen. Kostenlos, ohne Anmeldung."),
    slug: "bewerbung",
    body,
    jsonLd,
  });
}

function toolPage(t) {
  const cat = catById[t.cat];
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: `${t.name} – ${config.name}`,
      url: absUrl(t.slug),
      description: t.description,
      applicationCategory: "UtilitiesApplication",
      operatingSystem: T("Alle (Webbrowser)"),
      inLanguage: { de: "de-DE", en: "en", fr: "fr" }[LANG],
      isAccessibleForFree: true,
      offers: t.pro
        ? [
            { "@type": "Offer", name: "Pro monatlich", price: priceNum(config.pricing.pro), priceCurrency: "EUR" },
            { "@type": "Offer", name: "Tagespass", price: priceNum(config.pricing.daypass), priceCurrency: "EUR" },
          ]
        : { "@type": "Offer", price: "0", priceCurrency: "EUR" },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: config.name, item: absUrl("") },
        ...(t.landingOf ? [{ "@type": "ListItem", position: 2, name: bySlug[t.landingOf].name, item: absUrl(t.landingOf) }] : []),
        { "@type": "ListItem", position: t.landingOf ? 3 : 2, name: t.name, item: absUrl(t.slug) },
      ],
    },
    faqLd(t.faq),
  ];

  const related = t.related.filter((s) => LANG === "de" || availableIn(s, LANG)).map((s) => bySlug[s]).filter(Boolean);
  // Ratgeber zum selben Werkzeug verlinken (auf der Werkzeugseite und auf den Ratgeberseiten untereinander)
  const home = t.landingOf || t.slug;
  const guides = landingPages.filter((g) => availableIn(g.slug, LANG) && (g.landingOf === home || g.related.includes(home)) && g.slug !== t.slug && !t.related.includes(g.slug));

  const body = `<div class="tool-head wrap">
  <nav class="crumbs" aria-label="${T("Brotkrümelnavigation")}"><a href="${url("")}">${T("Startseite")}</a><span aria-hidden="true">/</span>${
    t.landingOf ? `<a href="${url(t.landingOf)}">${esc(bySlug[t.landingOf].name)}</a><span aria-hidden="true">/</span><span>${esc(t.name)}</span>` : `<span>${esc(cat.name)}</span>`
  }</nav>
  <h1>${esc(t.h1)}</h1>
  <p class="tool-head__lead">${esc(t.lead)}</p>
</div>

<div class="wrap">
  ${workspace(t)}
</div>
${t.promo ? promoBox(t.promo) : ""}

<section class="wrap howto" aria-labelledby="so-gehts">
  <h2 id="so-gehts">${T("So geht's:")} ${esc(t.name)}</h2>
  <ol class="steps">
    ${t.steps.map(([h, p]) => `<li><h3>${esc(h)}</h3><p>${esc(p)}</p></li>`).join("\n    ")}
  </ol>
</section>

<section class="wrap article"${t.article.length ? "" : " hidden"}>
  ${t.article.map((a) => `<h2>${esc(a.h)}</h2>\n  ${a.table ? articleTable(a.table) : ""}${a.p.map((p) => `<p>${esc(p)}</p>`).join("\n  ")}${a.sample ? `<blockquote class="muster">${a.sample.split("\n\n").map((x) => `<p>${esc(x).replace(/\n/g, "<br>")}</p>`).join("")}</blockquote>` : ""}${a.links ? `<p class="dl-links">${a.links.map((l) => `<a class="btn btn--ghost" href="${esc(l.href)}"${l.download ? " download" : ""}>${esc(l.label)}</a>`).join(" ")}</p>` : ""}`).join("\n  ")}
</section>

<section class="wrap faq" aria-labelledby="faq-title">
  <h2 id="faq-title">${T("Häufige Fragen")}</h2>
  ${faqHtml(t.faq)}
</section>

${
  guides.length
    ? `<section class="wrap article guides" aria-labelledby="guides-title">
  <h2 id="guides-title">${T("Ratgeber")}</h2>
  <ul>
    ${guides.map((g) => `<li><a href="${url(g.slug)}">${esc(g.guide)}</a></li>`).join("\n    ")}
  </ul>
</section>
`
    : ""
}<section class="wrap related" aria-labelledby="related-title">
  <h2 id="related-title">${T("Passende Werkzeuge")}</h2>
  <ul class="tgrid tgrid--compact">
      ${related.map(toolCard).join("\n      ")}
  </ul>
</section>`;

  if (t.ui.mode === "editor") {
    const scripts = ["/vendor/pdf.min.js", "/vendor/fabric.min.js", "/vendor/pdf-lib.min.js", `/assets/account.js?v=${BUILD_ID}`, `/assets/editor.js?v=${BUILD_ID}`]
      .filter(Boolean)
      .map((s) => `\n<script src="${s}" defer></script>`)
      .join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts, ads: false });
  }
  if (t.ui.mode === "cv") {
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts: `\n<script src="/assets/cv.js?v=${BUILD_ID}" defer></script>` });
  }
  if (t.ui.mode === "einvoice") {
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts: `\n<script src="/assets/einvoice.js?v=${BUILD_ID}" defer></script>` });
  }
  if (t.ui.mode === "girocode") {
    const scripts = ["/vendor/qrcode.js", "/vendor/pdf.min.js", "/vendor/pdf-lib.min.js", `/assets/girocode.js?v=${BUILD_ID}`].map((x) => `\n<script src="${x}" defer></script>`).join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
  }
  if (t.ui.mode === "scan") {
    const scripts = ["/vendor/pdf-lib.min.js", `/assets/scan.js?v=${BUILD_ID}`].map((x) => `\n<script src="${x}" defer></script>`).join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
  }
  if (t.ui.mode === "zeugnis") {
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts: `\n<script src="/assets/zeugnis.js?v=${BUILD_ID}" defer></script>` });
  }
  if (t.ui.mode === "letter") {
    const scripts = ["/vendor/pdf.min.js", "/vendor/pdf-lib.min.js", `/assets/letter.js?v=${BUILD_ID}`].map((x) => `\n<script src="${x}" defer></script>`).join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
  }
  if (t.ui.mode === "invoice") {
    const scripts = ["/vendor/pdf.min.js", `/assets/invoice.js?v=${BUILD_ID}`].map((x) => `\n<script src="${x}" defer></script>`).join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
  }
  if (t.ui.mode === "form") {
    const scripts = ["/vendor/pdf.min.js", "/vendor/pdf-lib.min.js", `/assets/form-detect.js?v=${BUILD_ID}`, `/assets/form.js?v=${BUILD_ID}`].map((s) => `\n<script src="${s}" defer></script>`).join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
  }
  if (t.ui.mode === "workflow") {
    const scripts = ["/vendor/pdf-lib.min.js", `/assets/workflow.js?v=${BUILD_ID}`].map((x) => `\n<script src="${x}" defer></script>`).join("");
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
  }
  if (t.ui.mode === "slides") {
    return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts: `\n<script src="/assets/slides.js?v=${BUILD_ID}" defer></script>` });
  }
  const needsPdfJs = t.ui.preview === "pages";
  const needsPdfLib = t.ui.mode === "client";
  const needsZip = ["split", "extract-pages", "pdf-to-jpg"].includes(t.slug);
  const needsSortable = t.ui.sortable || t.ui.select === "organize";
  const scripts = [
    needsPdfLib && "/vendor/pdf-lib.min.js",
    needsPdfJs && "/vendor/pdf.min.js",
    needsZip && "/vendor/jszip.min.js",
    needsSortable && "/vendor/Sortable.min.js",
    `/assets/tool.js?v=${BUILD_ID}`,
  ]
    .filter(Boolean)
    .map((s) => `\n<script src="${s}" defer></script>`)
    .join("");

  return page({ title: t.title, description: t.description, slug: t.slug, body, jsonLd, activeSlug: t.slug, scripts });
}

// ---------------------------------------------------------------------------
// PDF-Editor (Pro)
// ---------------------------------------------------------------------------
const priceNum = (label) => label.replace(/[^\d,]/g, "").replace(",", ".");

const ED_ICON = {
  select: '<path d="M6 4l12 7-5.5 1.5L10 18Z"/>',
  edittext: '<path d="M5 6h10M10 6v12"/><path d="m14 18 5-5 1.5 1.5-5 5H14Z"/>',
  text: '<path d="M5 6h14M12 6v13"/>',
  image: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><circle cx="9" cy="10" r="1.6"/><path d="m5 18 5-5 3 3 2-2 4 4"/>',
  rect: '<rect x="4.5" y="6" width="15" height="12" rx="1"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"/>',
  line: '<path d="M5 19 19 5"/>',
  draw: '<path d="M4 17c3-6 5-9 7-9s0 8 2 8 3-5 7-7"/>',
  highlight: '<path d="M4 20h16"/><path d="m7 15 8.5-8.5 3 3L10 18H7Z"/>',
  whiteout: '<rect x="4" y="6" width="16" height="12" rx="1" stroke-dasharray="3 2"/><path d="M8 12h8"/>',
  redact: '<rect x="4" y="6" width="16" height="12" rx="1"/><path d="m9 9 6 6M15 9l-6 6"/>',
  undo: '<path d="M9 7 4 12l5 5"/><path d="M4 12h10a6 6 0 0 1 0 12"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
  download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 17v1.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V17"/>',
  sign: '<path d="M4 16c2-5 4-8 5.5-8S9 16 11 16s2.5-4 4-4 1 4 3 4"/><path d="M4 20h16"/>',
};
const edIcon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ED_ICON[k]}</svg>`;

function edTool(key, label, extra = "") {
  return `<button type="button" class="ed-tool" data-ed-tool="${key}" aria-pressed="false" title="${esc(label)}"${extra}>${edIcon(key)}<span>${esc(label)}</span></button>`;
}

function editorWorkspace(t) {
  const blank = t.ui.start === "blank";
  const sign = Boolean(t.ui.sign);
  const P = config.pricing;
  const notice = sign
    ? `<p class="privacy">${ICON.device}<span>${T("<strong>Im Browser:</strong> Deine PDF wird nicht hochgeladen. Kostenlos und ohne Konto.")}</span></p>`
    : FREE
      ? `<p class="privacy">${ICON.device}<span>${T("<strong>Kostenlos:</strong> Bearbeiten und Herunterladen ohne Konto und ohne Wasserzeichen.")}</span></p>`
      : `<p class="privacy">${ICON.device}<span>${T("<strong>Pro-Werkzeug:</strong> Bearbeiten geht ohne Konto. Zum Herunterladen brauchst du ein Konto: {trial} Tage gratis, danach {price}/Monat oder {day} Tagespass. <a href=\"/preise.html\">Preise</a>", { trial: P.trialDays, price: P.pro, day: P.daypass })}</span></p>`;
  const toolButtons = sign
    ? `${edTool("select", T("Auswählen"))}
          ${edTool("sign", T("Unterschrift"))}
          ${edTool("text", T("Text / Datum"))}
          ${edTool("image", T("Bild"))}`
    : `${edTool("select", T("Auswählen"))}
          ${edTool("edittext", T("Text ändern"), " data-needs-source hidden")}
          ${edTool("text", T("Text"))}
          ${edTool("image", T("Bild"))}
          ${edTool("rect", T("Rechteck"))}
          ${edTool("ellipse", T("Kreis"))}
          ${edTool("line", T("Linie"))}
          ${edTool("draw", T("Zeichnen"))}
          ${edTool("highlight", T("Markieren"))}
          ${edTool("whiteout", T("Überdecken"))}
          ${edTool("redact", T("Entfernen"))}`;
  return `<section class="editor tool tool--edit" data-editor data-start="${t.ui.start}"${sign ? " data-sign" : ""} aria-label="${esc(t.name)}">
    <div class="stage stage--pick"${blank ? " hidden" : ""}>
      <div class="drop" data-drop>
        ${toolIcon(t, 56)}
        <label class="btn btn--primary btn--lg drop__btn">
          ${ICON.upload}<span>${T("PDF auswählen")}</span>
          <input type="file" class="visually-hidden" accept=".pdf,application/pdf,image/jpeg,image/png" data-ed-open>
        </label>
        <p class="drop__or">${T("oder PDF hierher ziehen")}</p>
        ${sign ? "" : `<p class="drop__hint">${T("Oder")} <button type="button" class="btn--inline" data-ed-blank>${T("mit einer leeren Seite beginnen")}</button></p>`}
      </div>
      ${notice}
    </div>

    <div class="stage stage--editor"${blank ? "" : " hidden"}>
      <div class="ed-bar" role="toolbar" aria-label="${esc(T("Werkzeuge"))}">
        <div class="ed-tools">
          ${toolButtons}
        </div>
        <div class="ed-actions">
          <button type="button" class="ed-tool ed-tool--icon" data-ed-undo title="${esc(T("Rückgängig (Strg+Z)"))}" disabled>${edIcon("undo")}<span class="visually-hidden">${T("Rückgängig")}</span></button>
          <button type="button" class="btn btn--primary" data-ed-download>${edIcon("download")}<span>${T("Herunterladen")}</span></button>
        </div>
      </div>

      <div class="ed-props" data-ed-props>
        <p class="ed-hint" data-ed-hint>${T("Wähle ein Werkzeug oder klicke ein Element an.")}</p>
        <div class="ed-group" data-group="text" hidden>
          <label>${T("Schrift")} <select data-prop="font">
            <option value="helv">Helvetica</option><option value="tiro">Times</option><option value="cour">Courier</option>
          </select></label>
          <label>${T("Größe")} <input type="number" data-prop="size" min="4" max="200" value="16"></label>
          <label class="ed-color">${T("Farbe")} <input type="color" data-prop="color" value="#16213d"></label>
          <button type="button" class="ed-toggle" data-prop="bold" aria-pressed="false" title="${esc(T("Fett"))}"><b>${T("F")}</b></button>
          <button type="button" class="ed-toggle" data-prop="italic" aria-pressed="false" title="${esc(T("Kursiv"))}"><i>${T("K")}</i></button>
        </div>
        <div class="ed-group" data-group="shape" hidden>
          <label class="ed-color">${T("Linie")} <input type="color" data-prop="stroke" value="#1e2f6b"></label>
          <label class="ed-color" data-fill-wrap>${T("Füllung")} <input type="color" data-prop="fill" value="#ffffff"></label>
          <label class="ed-check" data-fill-wrap><input type="checkbox" data-prop="nofill" checked> ${T("ohne Füllung")}</label>
          <label>${T("Stärke")} <input type="number" data-prop="strokeWidth" min="0" max="40" value="2"></label>
        </div>
        <div class="ed-group" data-group="opacity" hidden>
          <label>${T("Deckkraft")} <input type="range" data-prop="opacity" min="10" max="100" value="100"></label>
        </div>
        <button type="button" class="ed-tool ed-tool--icon ed-delete" data-ed-delete hidden title="${esc(T("Löschen (Entf)"))}">${edIcon("trash")}<span>${T("Löschen")}</span></button>
      </div>

      <div class="ed-canvas" data-ed-scroll>
        <div class="ed-pages" data-ed-pages></div>
        <div class="ed-add">
          <select data-ed-size aria-label="${esc(T("Seitenformat"))}">
            <option value="a4p">${T("A4 hoch")}</option><option value="a4l">${T("A4 quer")}</option>
            <option value="a5p">${T("A5 hoch")}</option><option value="letterp">${T("US Letter hoch")}</option>
          </select>
          <button type="button" class="btn btn--ghost btn--sm" data-ed-addpage>${T("+ Leere Seite hinzufügen")}</button>
        </div>
      </div>
      <input type="file" class="visually-hidden" accept="image/png,image/jpeg" data-ed-image>
    </div>

    <div class="stage stage--busy" hidden aria-live="polite">
      <div class="busy"><div class="busy__bar is-indeterminate"><span></span></div><p data-busy-text>${T("PDF wird erstellt …")}</p></div>
    </div>

    ${sign ? signatureDialog() : ""}
    <dialog class="modal" data-modal aria-labelledby="modal-title">
      <button type="button" class="modal__close" data-modal-close aria-label="${esc(T("Schließen"))}">${ICON.close}</button>
      <div data-modal-view="auth">
        <h2 id="modal-title">${T("Konto anlegen und herunterladen")}</h2>
        <p class="modal__lead">${T("{n} Tage kostenlos, ohne Zahlungsdaten. Deine Bearbeitung bleibt erhalten.", { n: P.trialDays })}</p>
        ${authForms("modal")}
      </div>
      <div data-modal-view="plans" hidden>
        <h2>${T("Deine Testphase ist abgelaufen")}</h2>
        <p class="modal__lead">${T("Wähle einen Tarif, um deine PDF herunterzuladen. Deine Bearbeitung bleibt erhalten.")}</p>
        ${planCards("modal")}
      </div>
    </dialog>
  </section>`;
}

function signatureDialog() {
  return `<dialog class="modal sig" data-sig aria-labelledby="sig-title">
      <button type="button" class="modal__close" data-sig-close aria-label="${esc(T("Schließen"))}">${ICON.close}</button>
      <h2 id="sig-title">${T("Unterschrift erstellen")}</h2>
      <div class="sig__tabs" role="tablist">
        <button type="button" role="tab" aria-selected="true" data-sig-tab="draw">${T("Zeichnen")}</button>
        <button type="button" role="tab" aria-selected="false" data-sig-tab="type">${T("Tippen")}</button>
        <button type="button" role="tab" aria-selected="false" data-sig-tab="upload">${T("Foto hochladen")}</button>
      </div>
      <div class="sig__panel" data-sig-panel="draw">
        <canvas class="sig__pad" data-sig-pad width="900" height="300" aria-label="${esc(T("Feld zum Unterschreiben"))}"></canvas>
        <div class="sig__row">
          <span class="sig__colors" role="radiogroup" aria-label="${esc(T("Farbe"))}">
            <button type="button" class="sig__color" data-sig-color="#111827" aria-pressed="true" aria-label="${esc(T("Schwarz"))}" style="--c:#111827"></button>
            <button type="button" class="sig__color" data-sig-color="#1d3fb8" aria-pressed="false" aria-label="${esc(T("Blau"))}" style="--c:#1d3fb8"></button>
          </span>
          <span class="sig__tools">
            <button type="button" class="btn btn--link" data-sig-clear>${T("Löschen")}</button>
            <button type="button" class="btn btn--ghost btn--sm sig__fullbtn" data-sig-full aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg><span data-sig-full-label>${T("Großes Feld")}</span></button>
          </span>
        </div>
        <p class="sig__turn" data-sig-turn hidden>${T("Tipp: Handy quer drehen – dann hast du noch mehr Platz.")}</p>
        <p class="sig__hint" data-sig-hint>${T("Mit der Maus: <b>einmal klicken</b>, dann einfach die Maus bewegen – erneut klicken, um den Stift abzusetzen. Gedrückt halten und ziehen geht auch, ebenso Finger und Stift.")}</p>
      </div>
      <div class="sig__panel" data-sig-panel="type" hidden>
        <input type="text" class="sig__name" data-sig-name maxlength="60" placeholder="${esc(T("Vor- und Nachname"))}" aria-label="${esc(T("Dein Name"))}" autocomplete="name">
        <div class="sig__fonts" role="radiogroup" aria-label="${esc(T("Schrift"))}" data-sig-fonts>
          ${[["Caveat", 700], ["Dancing Script", 600], ["Great Vibes", 400], ["Homemade Apple", 400]]
            .map(([f, w], i) => `<button type="button" class="sig__font" role="radio" aria-checked="${i === 0}" data-sig-font="${f}" data-sig-weight="${w}" style="font-family:'${f}';font-weight:${w}">${T("Unterschrift")}</button>`)
            .join("")}
        </div>
        <p class="sig__hint">${T("Name eintippen und eine Handschrift auswählen. Die Farbe stellst du unter „Zeichnen“ ein.")}</p>
      </div>
      <div class="sig__panel" data-sig-panel="upload" hidden>
        <label class="btn btn--ghost btn--block">${T("Foto der Unterschrift auswählen")}<input type="file" class="visually-hidden" accept="image/png,image/jpeg" data-sig-file></label>
        <p class="sig__hint">${T("Unterschrift auf weißem Papier fotografieren – der weiße Hintergrund wird automatisch entfernt.")}</p>
        <img class="sig__preview" data-sig-preview alt="${esc(T("Vorschau der Unterschrift"))}" hidden>
      </div>
      <label class="check"><input type="checkbox" data-sig-remember> <span>${T("Unterschrift auf diesem Gerät merken")}</span></label>
      <div class="sig__actions">
        <button type="button" class="btn btn--ghost" data-sig-saved hidden>${T("Gespeicherte Unterschrift verwenden")}</button>
        <button type="button" class="btn btn--primary" data-sig-insert>${T("Einfügen")}</button>
      </div>
    </dialog>`;
}

function authForms(prefix) {
  return `<div class="auth" data-auth>
          <div class="auth__tabs" role="tablist">
            <button type="button" role="tab" aria-selected="true" data-auth-tab="register">Registrieren</button>
            <button type="button" role="tab" aria-selected="false" data-auth-tab="login">Anmelden</button>
          </div>
          <form class="auth__form" data-auth-form="register" novalidate>
            <div class="field"><label for="${prefix}-reg-email">E-Mail</label><input id="${prefix}-reg-email" type="email" name="email" autocomplete="email" required></div>
            <div class="field"><label for="${prefix}-reg-pw">Passwort</label><input id="${prefix}-reg-pw" type="password" name="password" autocomplete="new-password" minlength="8" required><small class="field__hint">Mindestens 8 Zeichen</small></div>
            <label class="check"><input type="checkbox" name="acceptTerms" required> <span>Ich akzeptiere die <a href="/agb.html" target="_blank">AGB</a> und habe die <a href="/Datenschutz.html" target="_blank">Datenschutzerklärung</a> gelesen.</span></label>
            <p class="form-error" data-auth-error role="alert" hidden></p>
            <button type="submit" class="btn btn--primary btn--block">Kostenlos registrieren</button>
          </form>
          <form class="auth__form" data-auth-form="login" hidden novalidate>
            <div class="field"><label for="${prefix}-login-email">E-Mail</label><input id="${prefix}-login-email" type="email" name="email" autocomplete="email" required></div>
            <div class="field"><label for="${prefix}-login-pw">Passwort</label><input id="${prefix}-login-pw" type="password" name="password" autocomplete="current-password" required></div>
            <p class="form-error" data-auth-error role="alert" hidden></p>
            <button type="submit" class="btn btn--primary btn--block">Anmelden</button>
            <a class="auth__forgot" href="/passwort-vergessen.html">Passwort vergessen?</a>
          </form>
        </div>`;
}

function planCards(prefix) {
  const P = config.pricing;
  return `<div class="plans" data-plans>
          <div class="plan plan--main">
            <h3>Pro</h3>
            <p class="plan__price"><strong>${P.pro}</strong> / Monat</p>
            <ul><li>PDF-Editor und KI-Werkzeuge ohne Limit</li><li>Monatlich kündbar</li></ul>
            <button type="button" class="btn btn--primary btn--block" data-checkout="pro">Pro wählen</button>
          </div>
          <div class="plan">
            <h3>Tagespass</h3>
            <p class="plan__price"><strong>${P.daypass}</strong> einmalig</p>
            <ul><li>${P.daypassHours} Stunden voller Zugang</li><li>Kein Abo, keine Kündigung nötig</li></ul>
            <button type="button" class="btn btn--ghost btn--block" data-checkout="daypass">Tagespass kaufen</button>
          </div>
          <label class="check plans__waiver"><input type="checkbox" data-waiver> <span>Ich möchte, dass der Zugang sofort freigeschaltet wird, und weiß, dass mein Widerrufsrecht damit erlischt (<a href="/agb.html#widerruf" target="_blank">Details</a>).</span></label>
          <p class="form-error" data-plans-error role="alert" hidden></p>
          <p class="plans__note">Sichere Zahlung über Stripe: Karte, PayPal, SEPA, Apple Pay und Google Pay – je nach Stripe-Einstellung.</p>
        </div>`;
}

function accountScripts() {
  return `\n<script src="/assets/account.js?v=${BUILD_ID}" defer></script>`;
}

function pricingPage() {
  const P = config.pricing;
  const faq = [
    ["Muss ich für die Testphase Zahlungsdaten angeben?", `Nein. Du registrierst dich nur mit E-Mail und Passwort und kannst ${P.trialDays} Tage lang alle Pro-Funktionen nutzen. Danach entscheidest du, ob du weitermachen willst.`],
    ["Wie kündige ich Pro?", "Jederzeit in deinem Konto über „Abo verwalten oder kündigen“. Du behältst den Zugang bis zum Ende des bezahlten Monats."],
    ["Was ist der Unterschied zum Tagespass?", `Der Tagespass kostet einmalig ${P.daypass} und gibt dir ${P.daypassHours} Stunden vollen Zugang – ideal, wenn du nur ein Dokument bearbeiten musst. Er verlängert sich nicht.`],
    ["Bleiben die anderen Werkzeuge kostenlos?", "Ja. Zusammenfügen, Komprimieren, Unterschreiben, Umwandeln und alle anderen Werkzeuge bleiben kostenlos und ohne Konto nutzbar."],
    ["Was ist in Pro enthalten?", `${proNames()}. Alles ohne Wasserzeichen und ohne Tageslimit.`],
  ];
  return page({
    title: "Preise – PDF Libre Pro | PDF-Editor & KI-Werkzeuge",
    description: `PDF Libre Pro: PDF bearbeiten, erstellen, mit KI zusammenfassen und übersetzen. ${P.trialDays} Tage kostenlos testen, danach ${P.pro} im Monat oder Tagespass für ${P.daypass}. Alle anderen Werkzeuge bleiben gratis.`,
    slug: "preise",
    ads: false,
    jsonLd: [faqLd(faq)],
    body: `<div class="tool-head wrap">
  <h1>Einfache Preise</h1>
  <p class="tool-head__lead">Fast alle Werkzeuge sind kostenlos. Nur der PDF-Editor und die KI-Werkzeuge gehören zu Pro – und die testest du ${P.trialDays} Tage gratis.</p>
</div>
<section class="wrap pricing">
  <div class="plans plans--page">
    <div class="plan">
      <h2>Kostenlos</h2>
      <p class="plan__price"><strong>0 €</strong></p>
      <ul><li>Alle ${tools.filter((x) => !x.pro).length} Werkzeuge</li><li>Ohne Konto</li><li>Keine Wasserzeichen</li></ul>
      <a class="btn btn--ghost btn--block" href="/">Zu den Werkzeugen</a>
    </div>
    <div class="plan plan--main">
      <h2>Pro</h2>
      <p class="plan__price"><strong>${P.pro}</strong> / Monat</p>
      <ul><li>PDF bearbeiten: Text ändern, einfügen, entfernen</li><li>PDF erstellen</li><li>PDF mit KI zusammenfassen</li><li>PDF mit KI übersetzen</li><li>${P.trialDays} Tage kostenlos testen</li><li>Monatlich kündbar</li></ul>
      <a class="btn btn--primary btn--block" href="/anmelden.html?next=/edit.html">${P.trialDays} Tage gratis testen</a>
    </div>
    <div class="plan">
      <h2>Tagespass</h2>
      <p class="plan__price"><strong>${P.daypass}</strong> einmalig</p>
      <ul><li>Alle Pro-Funktionen</li><li>${P.daypassHours} Stunden gültig</li><li>Kein Abo</li></ul>
      <a class="btn btn--ghost btn--block" href="/konto.html">Tagespass kaufen</a>
    </div>
  </div>
  <p class="pricing__note">Alle Preise inkl. gesetzlicher Umsatzsteuer, sofern anfallend.</p>
</section>
<section class="wrap faq" aria-labelledby="faq-title">
  <h2 id="faq-title">Häufige Fragen</h2>
  ${faqHtml(faq)}
</section>`,
  });
}

function loginPage() {
  return page({
    title: "Anmelden | PDF Libre",
    description: "Bei PDF Libre anmelden oder kostenlos registrieren.",
    slug: "anmelden",
    ads: false,
    noindex: true,
    scripts: accountScripts(),
    body: `<section class="wrap narrow" data-page="login">
  <h1>Anmelden</h1>
  <p class="tool-head__lead">Neu hier? Registriere dich und teste Pro ${config.pricing.trialDays} Tage kostenlos.</p>
  ${authForms("page")}
</section>`,
  });
}

function accountPage() {
  return page({
    title: "Mein Konto | PDF Libre",
    description: "Dein PDF Libre Konto.",
    slug: "konto",
    ads: false,
    noindex: true,
    scripts: accountScripts(),
    body: `<section class="wrap narrow" data-page="account">
  <h1>Mein Konto</h1>
  <div class="account" data-account-view hidden>
    <div class="account__card">
      <p class="account__email" data-acc-email></p>
      <p class="account__status" data-acc-status></p>
      <div class="account__actions">
        <a class="btn btn--primary" href="/edit.html">PDF bearbeiten</a>
        <button type="button" class="btn btn--ghost" data-portal hidden>Abo verwalten oder kündigen</button>
        <button type="button" class="btn btn--link" data-logout>Abmelden</button>
      </div>
    </div>
    <div data-acc-plans hidden>
      <h2>Tarif wählen</h2>
      ${planCards("account")}
    </div>
  </div>
  <p data-acc-loading>Wird geladen …</p>
</section>`,
  });
}

function forgotPage() {
  return page({
    title: "Passwort vergessen | PDF Libre",
    description: "Passwort für dein PDF Libre Konto zurücksetzen.",
    slug: "passwort-vergessen",
    ads: false,
    noindex: true,
    scripts: accountScripts(),
    body: `<section class="wrap narrow" data-page="forgot">
  <h1>Passwort zurücksetzen</h1>
  <form class="auth__form" data-forgot novalidate>
    <p class="tool-head__lead">Gib deine E-Mail-Adresse ein. Wir schicken dir einen Link, mit dem du ein neues Passwort festlegst.</p>
    <div class="field"><label for="fg-email">E-Mail</label><input id="fg-email" type="email" name="email" autocomplete="email" required></div>
    <p class="form-error" data-auth-error role="alert" hidden></p>
    <button type="submit" class="btn btn--primary btn--block">Link senden</button>
  </form>
  <form class="auth__form" data-reset hidden novalidate>
    <div class="field"><label for="rs-pw">Neues Passwort</label><input id="rs-pw" type="password" name="password" autocomplete="new-password" minlength="8" required><small class="field__hint">Mindestens 8 Zeichen</small></div>
    <p class="form-error" data-auth-error role="alert" hidden></p>
    <button type="submit" class="btn btn--primary btn--block">Passwort speichern</button>
  </form>
  <p class="notice" data-done hidden></p>
</section>`,
  });
}

function agbPage() {
  const P = config.pricing;
  return legalPage({
    slug: "agb",
    title: "AGB & Widerrufsbelehrung | PDF Libre",
    h1: "Allgemeine Geschäftsbedingungen",
    description: "AGB und Widerrufsbelehrung für PDF Libre Pro.",
    html: `<p class="notice">Stand: ${new Date().toLocaleDateString("de-DE", { month: "long", year: "numeric" })}</p>
  <h2>§ 1 Geltungsbereich</h2>
  <p>Diese AGB gelten für die Nutzung der kostenpflichtigen Funktionen („Pro“) von PDF Libre (${config.domain}), angeboten von ${esc(config.owner)}, ${config.address.map(esc).join(", ")} („Anbieter“). Die kostenlosen Werkzeuge können ohne Konto genutzt werden.</p>
  <h2>§ 2 Konto und Testphase</h2>
  <p>Für Pro ist ein Konto erforderlich. Nach der Registrierung kannst du Pro ${P.trialDays} Tage kostenlos nutzen. Die Testphase endet automatisch und geht nicht in ein kostenpflichtiges Abo über.</p>
  <h2>§ 3 Leistungen und Preise</h2>
  <p>Pro kostet ${P.pro} pro Monat, der Tagespass ${P.daypass} einmalig für ${P.daypassHours} Stunden Zugang. Die Zahlung erfolgt im Voraus über den Zahlungsdienstleister Stripe.</p>
  <h2>§ 4 Laufzeit und Kündigung</h2>
  <p>Das Pro-Abo verlängert sich monatlich und kann jederzeit zum Ende des laufenden Monats gekündigt werden – im Konto über „Abo verwalten oder kündigen“. Der Tagespass endet automatisch.</p>
  <h2>§ 5 Verfügbarkeit und Haftung</h2>
  <p>Der Anbieter bemüht sich um eine hohe Verfügbarkeit, schuldet aber keine ununterbrochene Erreichbarkeit. Bitte bewahre deine Originaldateien auf. Der Anbieter haftet unbeschränkt bei Vorsatz und grober Fahrlässigkeit sowie bei Verletzung von Leben, Körper und Gesundheit; im Übrigen nur bei Verletzung wesentlicher Vertragspflichten und begrenzt auf den vorhersehbaren, vertragstypischen Schaden.</p>
  <h2>§ 6 Pflichten der Nutzer</h2>
  <p>Du darfst nur Dateien verarbeiten, zu deren Nutzung du berechtigt bist, und PDF Libre nicht für rechtswidrige Zwecke verwenden.</p>
  <h2 id="widerruf">Widerrufsbelehrung</h2>
  <p><strong>Widerrufsrecht:</strong> Du hast das Recht, binnen vierzehn Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen. Die Widerrufsfrist beträgt vierzehn Tage ab dem Tag des Vertragsschlusses. Um dein Widerrufsrecht auszuüben, musst du uns (${esc(config.owner)}, ${config.address.map(esc).join(", ")}, E-Mail: ${config.email}) mittels einer eindeutigen Erklärung (z. B. E-Mail) über deinen Entschluss informieren.</p>
  <p><strong>Folgen des Widerrufs:</strong> Wenn du diesen Vertrag widerrufst, erstatten wir dir alle Zahlungen unverzüglich und spätestens binnen vierzehn Tagen über dasselbe Zahlungsmittel. Hast du verlangt, dass die Leistung während der Widerrufsfrist beginnt, zahlst du einen angemessenen Betrag für die bis zum Widerruf erbrachten Leistungen.</p>
  <p><strong>Vorzeitiges Erlöschen:</strong> Das Widerrufsrecht erlischt, wenn wir mit der Ausführung des Vertrags begonnen haben, nachdem du ausdrücklich zugestimmt hast, dass wir vor Ablauf der Widerrufsfrist beginnen, und du deine Kenntnis davon bestätigt hast, dass du dadurch dein Widerrufsrecht verlierst.</p>
  <h2>Streitbeilegung</h2>
  <p>Wir sind nicht verpflichtet und nicht bereit, an Streitbeilegungsverfahren vor einer Verbraucherschlichtungsstelle teilzunehmen.</p>`,
  });
}

// ---------------------------------------------------------------------------
// Rechtliches & 404
// ---------------------------------------------------------------------------
function legalPage({ slug, title, h1, html, description }) {
  return page({
    title,
    description,
    slug,
    body: `<article class="wrap legal">
  <h1>${h1}</h1>
  ${html}
</article>`,
  });
}

function impressum() {
  return legalPage({
    slug: "impressum",
    title: "Impressum | PDF Libre",
    h1: "Impressum",
    description: "Impressum von PDF Libre – Angaben gemäß § 5 DDG.",
    html: `<h2>Angaben gemäß § 5 DDG</h2>
  <p>${esc(config.owner)}<br>${config.address.map(esc).join("<br>")}</p>
  <h2>Kontakt</h2>
  <p>E-Mail: <a href="mailto:${config.email}">${config.email}</a></p>
  <h2>Verantwortlich für den Inhalt</h2>
  <p>${esc(config.owner)}, Anschrift wie oben.</p>
  <h2>Haftung für Links</h2>
  <p>Diese Website enthält Links zu externen Websites Dritter, auf deren Inhalte ich keinen Einfluss habe. Für die Inhalte der verlinkten Seiten ist stets der jeweilige Anbieter verantwortlich.</p>`,
  });
}

// Über PDF Libre: wer steckt dahinter, wie werden Dateien verarbeitet, wie finanziert sich die Seite.
// Wichtig für Vertrauen (Nutzer, Google „E-E-A-T“) und für die AdSense-Prüfung.
function ueberUns() {
  const n = tools.length;
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "AboutPage",
    name: "Über PDF Libre",
    url: absUrl("ueber-uns"),
    mainEntity: {
      "@type": "Organization",
      name: "PDF Libre",
      url: config.domain,
      email: config.email,
      founder: { "@type": "Person", name: config.owner, url: "https://alfredlog.github.io/", sameAs: ["https://github.com/alfredlog"] },
    },
  };
  return page({
    title: "Über PDF Libre – wer hinter den kostenlosen PDF-Werkzeugen steckt",
    description: `PDF Libre bietet ${n} kostenlose PDF-Werkzeuge aus Darmstadt – ohne Anmeldung, mit Fokus auf Datenschutz. Wer die Seite betreibt, wie Dateien verarbeitet werden und wie du uns erreichst.`,
    slug: "ueber-uns",
    jsonLd: [jsonLd],
    body: `<article class="wrap legal">
  <h1>Über PDF Libre</h1>
  <p>PDF Libre ist eine Sammlung von ${n} kostenlosen Online-Werkzeugen für PDF-Dateien: zusammenfügen, komprimieren, umwandeln, ausfüllen, unterschreiben, Lebenslauf und Bewerbungsmappe erstellen und vieles mehr. Alles funktioniert direkt im Browser – ohne Anmeldung, ohne Wasserzeichen und ohne Software-Installation.</p>

  <h2>Wer steckt dahinter?</h2>
  <p>PDF Libre wird von <a href="https://alfredlog.github.io/">${esc(config.owner)}</a> entwickelt und betrieben, einem Informatikstudenten an der TU Darmstadt. Die Idee entstand aus eigener Erfahrung: Für Bewerbungen, Behördenformulare und Uni-Unterlagen musste ich ständig PDFs zusammenfügen, verkleinern oder ausfüllen – und die bekannten Seiten verlangten dafür ein Konto, zeigten Wasserzeichen oder begrenzten die Nutzung auf wenige Dateien pro Tag.</p>
  <p>Deshalb habe ich ein Werkzeug gebaut, das ich selbst gerne benutzen würde: schnell, verständlich, auf Deutsch (und auf Englisch und Französisch) und mit Respekt vor deinen Daten.</p>

  <h2>Was passiert mit deinen Dateien?</h2>
  <ul>
    <li><strong>Viele Werkzeuge laufen komplett in deinem Browser</strong> – zum Beispiel PDF-Formular ausfüllen, Seiten entfernen, PDF in JPG oder Lebenslauf erstellen. Die Datei verlässt dein Gerät dann gar nicht.</li>
    <li><strong>Werkzeuge, die einen Server brauchen</strong> (z. B. Komprimieren, PDF in Word, Texterkennung), übertragen die Datei verschlüsselt an unseren Server. Dort wird sie verarbeitet und direkt nach dem Download automatisch gelöscht, spätestens nach 30 Minuten.</li>
    <li>Nur bei den KI-Funktionen (z. B. PDF zusammenfassen oder übersetzen) wird der Text an einen KI-Dienst übermittelt, der ihn nicht zum Training verwendet. Alle anderen Werkzeuge funktionieren ohne KI.</li>
    <li>Für die kostenlosen Werkzeuge brauchst du kein Konto, und wir sehen uns deine Dokumente nicht an.</li>
  </ul>
  <p>Alle Details stehen in der <a href="/Datenschutz.html">Datenschutzerklärung</a>.</p>

  <h2>Wie finanziert sich PDF Libre?</h2>
  <p>Server, Domain und Entwicklung kosten Geld. Damit die Werkzeuge kostenlos bleiben, kann auf der Seite Werbung angezeigt werden – aber nur, wenn du im Cookie-Banner zustimmst. Werbung wird nie in die Werkzeuge selbst eingebaut und hat keinen Zugriff auf deine Dateien.</p>

  <h2>Wie geht es weiter?</h2>
  <p>PDF Libre wird laufend erweitert. Neue Werkzeuge entstehen meist aus Vorschlägen von Nutzerinnen und Nutzern: Was fehlt dir? Welches PDF-Problem kostet dich regelmäßig Zeit? Schreib mir – jede Nachricht wird gelesen.</p>

  <h2 id="kontakt">Kontakt</h2>
  <p>E-Mail: <a href="mailto:${config.email}">${config.email}</a><br>Anschrift und Angaben zum Anbieter: <a href="/impressum.html">Impressum</a></p>
  <p>Fehler gefunden oder eine Idee für ein neues Werkzeug? Am schnellsten geht es per E-Mail – mit einer kurzen Beschreibung und, wenn möglich, einem Beispiel (bitte keine vertraulichen Dokumente).</p>
</article>`,
  });
}

function datenschutz() {
  const ga = config.analyticsId
    ? `<h2 id="einwilligung">Einwilligung (Cookie-Banner)</h2>
  <p>Google Analytics und Google AdSense werden erst aktiv, wenn du im Cookie-Banner zustimmst. Ohne Zustimmung setzen sie keine Cookies. Deine Auswahl kannst du jederzeit über „Datenschutzeinstellungen“ unten auf jeder Seite ändern. Rechtsgrundlage ist deine Einwilligung (Art. 6 Abs. 1 lit. a DSGVO, § 25 Abs. 1 TDDDG).</p>
  <p>Für Werbung nutzen wir den Cookie-Banner von Google (zertifizierte Einwilligungsplattform). Wird dieser nicht angezeigt, erscheint unser eigener, schlichter Banner, der nur nach deiner Zustimmung zu Google Analytics fragt; Werbung bleibt dann vollständig deaktiviert. Deine Wahl in unserem Banner wird ausschließlich in deinem Browser gespeichert (localStorage, Eintrag „pl_consent“) und nach zwölf Monaten erneut abgefragt. Lehnst du ab oder widerrufst du, werden vorhandene Analytics-Cookies gelöscht.</p>
  <p>Bereits gespeicherte Cookies kannst du jederzeit in den Einstellungen deines Browsers löschen.</p>
  <h2>Google Analytics</h2>
  <p>Diese Website nutzt Google Analytics 4 der Google Ireland Limited, Gordon House, Barrow Street, Dublin 4, Irland, um die Nutzung der Website statistisch auszuwerten. Dabei werden Cookies gesetzt und Nutzungsdaten (z. B. aufgerufene Seiten, ungefährer Standort, Gerätetyp) an Google übermittelt. IP-Adressen werden gekürzt. Weitere Informationen: <a href="https://policies.google.com/privacy" rel="noopener">Datenschutzerklärung von Google</a>.</p>`
    : "";
  const ads = config.adsenseClient
    ? `<h2>Google AdSense</h2>
  <p>Zur Finanzierung des kostenlosen Angebots wird Werbung über Google AdSense (Google Ireland Limited) angezeigt. Google kann dabei Cookies und ähnliche Technologien einsetzen, um Anzeigen auszuliefern und deren Wirksamkeit zu messen. Weitere Informationen und Widerspruchsmöglichkeiten: <a href="https://adssettings.google.com" rel="noopener">Google Anzeigeneinstellungen</a>.</p>`
    : "";
  return legalPage({
    slug: "Datenschutz",
    title: "Datenschutzerklärung | PDF Libre",
    h1: "Datenschutzerklärung",
    description: "Datenschutzerklärung von PDF Libre: Wie deine Dateien und Daten verarbeitet werden.",
    html: `<h2>Verantwortlicher</h2>
  <p>${esc(config.owner)}, ${config.address.map(esc).join(", ")}<br>E-Mail: <a href="mailto:${config.email}">${config.email}</a></p>

  <h2>Verarbeitung deiner Dateien</h2>
  <h3>Werkzeuge, die im Browser laufen</h3>
  <p>Bei den Werkzeugen, die mit „Im Browser“ gekennzeichnet sind (z. B. PDF teilen, Seiten entfernen, PDF drehen, Bilder in PDF, PDF in JPG, Seitenzahlen, Wasserzeichen), wird deine Datei ausschließlich auf deinem Gerät verarbeitet. Sie wird nicht an unseren Server übertragen.</p>
  <h3>Werkzeuge, die auf dem Server laufen</h3>
  <p>Bei allen anderen Werkzeugen wird deine Datei über eine verschlüsselte Verbindung (HTTPS) an unseren Server übertragen, dort verarbeitet und unmittelbar nach dem Download automatisch gelöscht. Nicht abgeschlossene Aufträge werden spätestens nach 30 Minuten gelöscht. Wir sehen uns deine Dateien nicht an, werten sie nicht aus und geben sie nicht weiter. Passwörter, die du bei „PDF schützen“ oder „PDF entsperren“ eingibst, werden nur für diesen Vorgang verwendet und nicht gespeichert.</p>
  <p>Rechtsgrundlage ist Art. 6 Abs. 1 lit. b DSGVO (Bereitstellung des von dir angefragten Dienstes).</p>
  <h3>Lebenslauf erstellen</h3>
  <p>Beim Lebenslauf-Generator werden deine Eingaben zum Erstellen der Vorschau und der PDF an unseren Server übertragen und direkt danach gelöscht. Dein Entwurf wird zusätzlich nur lokal in deinem Browser (localStorage) gespeichert; du kannst ihn jederzeit mit „Neu beginnen“ löschen. Die heruntergeladene PDF enthält nur den sichtbaren Lebenslauf.</p>
  <h3>KI-Funktionen</h3>
  <p>Bei den KI-Funktionen (PDF zusammenfassen, PDF übersetzen, Lebenslauf importieren, Rechtschreibprüfung, Rechnung für die E-Rechnung importieren) wird der Text deines Dokuments bzw. deiner Eingaben an einen KI-Dienst übermittelt, der ihn in unserem Auftrag verarbeitet (Auftragsverarbeitung nach Art. 28 DSGVO): ${esc(config.aiProvider || "")}. Der Anbieter verwendet die Daten nach seinen Bedingungen für API-Kunden nicht zum Training seiner Modelle. Eine Übermittlung in Drittländer (z. B. USA) kann nicht ausgeschlossen werden; sie erfolgt auf Grundlage von EU-Standardvertragsklauseln bzw. des EU-US Data Privacy Framework. Wir speichern weder den Text noch das Ergebnis. Nutze die KI-Funktionen nicht, wenn du das nicht möchtest – alle anderen Werkzeuge funktionieren ohne KI.</p>

  <h2>Server-Logdateien</h2>
  <p>Beim Aufruf der Website werden technisch notwendige Daten wie IP-Adresse, Datum und Uhrzeit, aufgerufene Seite und Browsertyp verarbeitet, um die Website auszuliefern und vor Missbrauch zu schützen (Art. 6 Abs. 1 lit. f DSGVO).</p>

  <h2>Kundenkonto (Pro)</h2>
  <p>Wenn du ein Konto anlegst, speichern wir deine E-Mail-Adresse, ein verschlüsseltes (gehashtes) Passwort, den Zeitpunkt der Registrierung und deinen Tarifstatus. Für die Anmeldung wird ein technisch notwendiges Cookie gesetzt. Rechtsgrundlage ist Art. 6 Abs. 1 lit. b DSGVO. Du kannst die Löschung deines Kontos jederzeit per E-Mail verlangen.</p>
  <p>Beim PDF-Editor wird deine Datei erst beim Herunterladen verschlüsselt an den Server übertragen, dort verarbeitet und sofort danach gelöscht.</p>

  <h2>Zahlungsabwicklung über Stripe</h2>
  <p>Zahlungen wickeln wir über Stripe Payments Europe, Ltd., 1 Grand Canal Street Lower, Dublin, Irland, ab. Zahlungsdaten gibst du direkt bei Stripe ein; wir erhalten sie nicht. Wir speichern nur eine Kunden- und Abo-Kennung von Stripe. Rechtsgrundlage ist Art. 6 Abs. 1 lit. b DSGVO. Weitere Informationen: <a href="https://stripe.com/de/privacy" rel="noopener">Datenschutzerklärung von Stripe</a>.</p>

  <h2>Schriftarten</h2>
  <p>Alle Schriftarten werden von unserem eigenen Server geladen. Es findet keine Verbindung zu Google Fonts oder anderen Schriftanbietern statt.</p>
  ${ga}
  ${ads}

  <h2>Deine Rechte</h2>
  <p>Du hast das Recht auf Auskunft, Berichtigung, Löschung, Einschränkung der Verarbeitung, Datenübertragbarkeit und Widerspruch sowie das Recht, dich bei einer Datenschutz-Aufsichtsbehörde zu beschweren, z. B. beim Hessischen Beauftragten für Datenschutz und Informationsfreiheit.</p>`,
  });
}

function notFound() {
  return page({
    title: T("Seite nicht gefunden | PDF Libre"),
    description: T("Diese Seite gibt es nicht."),
    slug: "404",
    ads: false,
    noindex: true,
    body: `<section class="wrap notfound">
  <h1>${T("Diese Seite gibt es nicht.")}</h1>
  <p>${T("Vielleicht findest du hier, was du gesucht hast:")}</p>
  <ul class="tgrid tgrid--compact">
      ${["merge", "compress", "pdf-to-docx", "docx-to-pdf"].map((s) => toolCard(bySlug[s])).join("\n      ")}
  </ul>
</section>`,
  });
}

let BUILD_ID = Date.now().toString(36);
function setBuildId(id) {
  BUILD_ID = id;
}

module.exports = { setFreeMode, homePage, toolPage, impressum, ueberUns, datenschutz, notFound, pricingPage, loginPage, accountPage, forgotPage, agbPage, setBuildId, tools, landingPages, bewerbungHub, url, absUrl, prepare, LANGS, availableIn, MISSING };
