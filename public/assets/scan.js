/* Dokument scannen: Foto(s) vom Handy → Blatt erkennen → gerade ziehen → aufhellen → PDF. Alles im Browser.
 *
 * Aufbau:
 *  load()      Bild einlesen (max. 2400 px Kantenlänge), EXIF-Drehung macht der Browser
 *  detect()    Blatt finden: Bild verkleinern, Graustufen, Otsu-Schwelle (Papier ist heller als der Untergrund),
 *              größte helle Fläche suchen, ihre vier Extrempunkte = Ecken. Klappt das nicht: ganzes Bild.
 *  Editor      vier Ecken zum Ziehen (Pointer Events, auch Touch), Filter, Drehen
 *  warp()      Perspektive entzerren: Homographie (8 Unbekannte, Gauß-Elimination) und für jedes Zielpixel
 *              die Stelle im Foto bilinear abtasten
 *  enhance()   „Scan-Look“: Hintergrund mit grober Unschärfe schätzen und jedes Pixel dadurch teilen →
 *              Papier wird weiß, Schatten verschwinden, Schrift bleibt dunkel
 *  build()     alle Seiten als JPEG mit pdf-lib in eine PDF
 */
(() => {
  "use strict";
  const root = document.querySelector("[data-scan]");
  if (!root || !window.PDFLib) return;
  const tr = (text, vars) => {
    const d = window.PL_T || {};
    const out = d[text] != null ? d[text] : text;
    return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : out;
  };
  const $ = (s) => root.querySelector(s);
  const pages = []; // { canvas }
  let cur = null; // { img: canvas, quad: [[x,y]×4], rot }

  const show = (name) => root.querySelectorAll("[data-stage]").forEach((s) => (s.hidden = s.dataset.stage !== name));

  // ------------------------------------------------------------------ Bild laden
  async function load(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((ok, bad) => {
        const i = new Image();
        i.onload = () => ok(i);
        i.onerror = bad;
        i.src = url;
      });
      const k = Math.min(1, 2400 / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement("canvas");
      cv.width = Math.round(img.naturalWidth * k);
      cv.height = Math.round(img.naturalHeight * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      return cv;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ------------------------------------------------------------------ Blatt erkennen
  function detect(cv) {
    const W = 320, k = W / Math.max(cv.width, cv.height);
    const w = Math.max(8, Math.round(cv.width * k)), h = Math.max(8, Math.round(cv.height * k));
    const s = document.createElement("canvas");
    s.width = w;
    s.height = h;
    s.getContext("2d").drawImage(cv, 0, 0, w, h);
    const px = s.getContext("2d").getImageData(0, 0, w, h).data;
    const g = new Uint8Array(w * h);
    const hist = new Array(256).fill(0);
    for (let i = 0; i < w * h; i++) {
      g[i] = (px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114) | 0;
      hist[g[i]]++;
    }
    // Otsu: Schwelle, die Hell und Dunkel am besten trennt
    let sum = 0, sumB = 0, wB = 0, best = 0, thr = 128;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = w * h - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) ** 2;
      if (v > best) (best = v), (thr = t);
    }
    // größte zusammenhängende helle Fläche
    const seen = new Uint8Array(w * h);
    let bestArea = 0, bestPts = null;
    const stack = [];
    for (let i = 0; i < w * h; i++) {
      if (seen[i] || g[i] <= thr) continue;
      const pts = [];
      stack.push(i);
      seen[i] = 1;
      while (stack.length) {
        const p = stack.pop();
        pts.push(p);
        const x = p % w, y = (p / w) | 0;
        for (const q of [x > 0 && p - 1, x < w - 1 && p + 1, y > 0 && p - w, y < h - 1 && p + w]) {
          if (q !== false && !seen[q] && g[q] > thr) (seen[q] = 1), stack.push(q);
        }
      }
      if (pts.length > bestArea) (bestArea = pts.length), (bestPts = pts);
    }
    const full = () => {
      const m = 0.03;
      return [[cv.width * m, cv.height * m], [cv.width * (1 - m), cv.height * m], [cv.width * (1 - m), cv.height * (1 - m)], [cv.width * m, cv.height * (1 - m)]];
    };
    // Blatt muss einen sinnvollen Teil des Bildes ausmachen – sonst ganzes Bild
    if (!bestPts || bestArea < w * h * 0.15 || bestArea > w * h * 0.97) return full();
    let tl, tr_, br, bl, a = Infinity, b = -Infinity, c = -Infinity, d = Infinity;
    for (const p of bestPts) {
      const x = p % w, y = (p / w) | 0;
      if (x + y < a) (a = x + y), (tl = [x, y]);
      if (x + y > b) (b = x + y), (br = [x, y]);
      if (x - y > c) (c = x - y), (tr_ = [x, y]);
      if (x - y < d) (d = x - y), (bl = [x, y]);
    }
    return [tl, tr_, br, bl].map(([x, y]) => [(x + 0.5) / k, (y + 0.5) / k]);
  }

  // ------------------------------------------------------------------ Perspektive entzerren
  function solve(A, b) {
    const n = b.length;
    for (let i = 0; i < n; i++) {
      let m = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
      [A[i], A[m]] = [A[m], A[i]];
      [b[i], b[m]] = [b[m], b[i]];
      for (let r = i + 1; r < n; r++) {
        const f = A[r][i] / A[i][i];
        for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
        b[r] -= f * b[i];
      }
    }
    const x = new Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let s = b[i];
      for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
      x[i] = s / A[i][i];
    }
    return x;
  }
  /** Homographie von Zielrechteck (u,v) auf Foto-Viereck (x,y) */
  function homography(dst, src) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [u, v] = dst[i], [x, y] = src[i];
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
      b.push(y);
    }
    return solve(A, b);
  }
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  function warp(cv, quad) {
    const [tl, tr_, br, bl] = quad;
    let W = Math.max(dist(tl, tr_), dist(bl, br)), H = Math.max(dist(tl, bl), dist(tr_, br));
    const k = Math.min(1, 2000 / Math.max(W, H));
    W = Math.round(W * k);
    H = Math.round(H * k);
    const hm = homography([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], quad);
    const sw = cv.width, sh = cv.height;
    const sp = cv.getContext("2d").getImageData(0, 0, sw, sh).data;
    const out = document.createElement("canvas");
    out.width = W;
    out.height = H;
    const og = out.getContext("2d");
    const od = og.createImageData(W, H);
    const o = od.data;
    for (let v = 0; v < H; v++) {
      for (let u = 0; u < W; u++) {
        const z = hm[6] * u + hm[7] * v + 1;
        const x = (hm[0] * u + hm[1] * v + hm[2]) / z, y = (hm[3] * u + hm[4] * v + hm[5]) / z;
        const x0 = Math.max(0, Math.min(sw - 2, x | 0)), y0 = Math.max(0, Math.min(sh - 2, y | 0));
        const fx = Math.min(1, Math.max(0, x - x0)), fy = Math.min(1, Math.max(0, y - y0));
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        const t = (v * W + u) * 4;
        for (let c = 0; c < 3; c++) {
          o[t + c] = (sp[i00 + c] * (1 - fx) + sp[i10 + c] * fx) * (1 - fy) + (sp[i01 + c] * (1 - fx) + sp[i11 + c] * fx) * fy;
        }
        o[t + 3] = 255;
      }
    }
    og.putImageData(od, 0, 0);
    return out;
  }

  // ------------------------------------------------------------------ Filter
  function enhance(cv, mode) {
    if (mode === "original") return cv;
    const W = cv.width, H = cv.height;
    const g = cv.getContext("2d");
    const img = g.getImageData(0, 0, W, H);
    const d = img.data;
    // Hintergrund (Papierhelligkeit) grob schätzen: stark verkleinern = weichzeichnen, wieder vergrößern
    const bw = Math.max(4, Math.round(W / 24)), bh = Math.max(4, Math.round(H / 24));
    const small = document.createElement("canvas");
    small.width = bw;
    small.height = bh;
    const sg = small.getContext("2d");
    sg.drawImage(cv, 0, 0, bw, bh);
    const big = document.createElement("canvas");
    big.width = W;
    big.height = H;
    const bg = big.getContext("2d");
    bg.imageSmoothingQuality = "high";
    bg.drawImage(small, 0, 0, W, H);
    const b = bg.getImageData(0, 0, W, H).data;
    for (let i = 0; i < d.length; i += 4) {
      if (mode === "gray" || mode === "bw") {
        const l = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        const lb = Math.max(40, b[i] * 0.299 + b[i + 1] * 0.587 + b[i + 2] * 0.114);
        let v = Math.min(255, (l / lb) * 255 * 1.08);
        if (mode === "bw") v = v > 170 ? 255 : v < 110 ? 0 : (v - 110) * 4.25; // weiche Schwelle – keine ausgefransten Buchstaben
        d[i] = d[i + 1] = d[i + 2] = v;
      } else {
        for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, (d[i + c] / Math.max(40, b[i + c])) * 255 * 1.06);
      }
    }
    const out = document.createElement("canvas");
    out.width = W;
    out.height = H;
    out.getContext("2d").putImageData(img, 0, 0);
    return out;
  }
  function rotate90(cv) {
    const out = document.createElement("canvas");
    out.width = cv.height;
    out.height = cv.width;
    const g = out.getContext("2d");
    g.translate(out.width, 0);
    g.rotate(Math.PI / 2);
    g.drawImage(cv, 0, 0);
    return out;
  }

  // ------------------------------------------------------------------ Editor mit ziehbaren Ecken
  const stage = $("[data-editor]");
  const canvas = $("[data-photo]");
  const svg = $("[data-corners]");
  let queue = [];

  function drawEditor() {
    const box = stage.clientWidth || 600;
    const k = Math.min(1, box / cur.img.width, (window.innerHeight * 0.62) / cur.img.height);
    canvas.width = Math.round(cur.img.width * k);
    canvas.height = Math.round(cur.img.height * k);
    canvas.getContext("2d").drawImage(cur.img, 0, 0, canvas.width, canvas.height);
    cur.k = k;
    svg.setAttribute("viewBox", `0 0 ${canvas.width} ${canvas.height}`);
    svg.style.width = canvas.width + "px";
    svg.style.height = canvas.height + "px";
    const pts = cur.quad.map(([x, y]) => [x * k, y * k]);
    svg.innerHTML =
      `<polygon points="${pts.map((p) => p.join(",")).join(" ")}" class="sc-quad"/>` +
      pts.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="14" class="sc-handle" data-i="${i}" tabindex="0" role="slider" aria-label="${tr("Ecke {n} verschieben", { n: i + 1 })}"/>`).join("");
  }
  let drag = -1;
  svg.addEventListener("pointerdown", (e) => {
    const i = e.target.dataset && e.target.dataset.i;
    if (i == null) return;
    drag = Number(i);
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", (e) => {
    if (drag < 0) return;
    const r = svg.getBoundingClientRect();
    const x = Math.max(0, Math.min(canvas.width, e.clientX - r.left)) / cur.k;
    const y = Math.max(0, Math.min(canvas.height, e.clientY - r.top)) / cur.k;
    cur.quad[drag] = [x, y];
    drawEditor();
  });
  svg.addEventListener("pointerup", () => (drag = -1));
  svg.addEventListener("keydown", (e) => {
    const i = e.target.dataset && e.target.dataset.i;
    const mv = { ArrowLeft: [-4, 0], ArrowRight: [4, 0], ArrowUp: [0, -4], ArrowDown: [0, 4] }[e.key];
    if (i == null || !mv) return;
    e.preventDefault();
    const q = cur.quad[Number(i)];
    cur.quad[Number(i)] = [q[0] + mv[0] / cur.k, q[1] + mv[1] / cur.k];
    drawEditor();
    svg.querySelector(`[data-i="${i}"]`).focus();
  });
  window.addEventListener("resize", () => cur && !stage.closest("[hidden]") && drawEditor());

  async function next() {
    const f = queue.shift();
    if (!f) return renderPages();
    show("busy");
    try {
      const img = await load(f);
      cur = { img, quad: detect(img) };
      show("edit");
      $("[data-editcount]").textContent = queue.length ? tr("Noch {n} weitere Fotos", { n: queue.length }) : "";
      drawEditor();
    } catch {
      $("[data-error]").textContent = tr("Dieses Bild konnte nicht geöffnet werden.");
      next();
    }
  }
  function addFiles(files) {
    queue = queue.concat([...files].filter((f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic)$/i.test(f.name)));
    if (queue.length) next();
  }
  root.querySelectorAll("[data-files]").forEach((inp) =>
    inp.addEventListener("change", () => {
      addFiles(inp.files);
      inp.value = "";
    })
  );
  $("[data-full]").addEventListener("click", () => {
    const m = 0;
    cur.quad = [[m, m], [cur.img.width, m], [cur.img.width, cur.img.height], [m, cur.img.height]];
    drawEditor();
  });
  $("[data-redetect]").addEventListener("click", () => {
    cur.quad = detect(cur.img);
    drawEditor();
  });
  $("[data-accept]").addEventListener("click", () => {
    show("busy");
    setTimeout(() => {
      const flat = warp(cur.img, cur.quad);
      pages.push({ raw: flat, rot: 0 });
      cur = null;
      next();
    }, 30);
  });
  $("[data-skip]").addEventListener("click", () => {
    cur = null;
    next();
  });

  // ------------------------------------------------------------------ Seitenliste
  const filterMode = () => $("[data-filter]").value;
  function finalCanvas(p) {
    let c = enhance(p.raw, filterMode());
    for (let i = 0; i < p.rot; i++) c = rotate90(c);
    return c;
  }
  function renderPages() {
    show(pages.length ? "pages" : "pick");
    const list = $("[data-pagelist]");
    list.innerHTML = "";
    pages.forEach((p, i) => {
      const li = document.createElement("li");
      li.className = "sc-page";
      const thumb = finalCanvas(p);
      const t = document.createElement("canvas");
      const k = 150 / Math.max(thumb.width, thumb.height);
      t.width = Math.round(thumb.width * k);
      t.height = Math.round(thumb.height * k);
      t.getContext("2d").drawImage(thumb, 0, 0, t.width, t.height);
      li.append(t);
      const bar = document.createElement("div");
      bar.className = "sc-page__bar";
      bar.innerHTML = `<span>${tr("Seite {n}", { n: i + 1 })}</span>
        <button type="button" class="btn btn--ghost btn--sm" data-act="rot" aria-label="${tr("Drehen")}">↻</button>
        <button type="button" class="btn btn--ghost btn--sm" data-act="up" aria-label="${tr("Nach vorne")}" ${i ? "" : "disabled"}>↑</button>
        <button type="button" class="btn btn--ghost btn--sm" data-act="del" aria-label="${tr("Entfernen")}">✕</button>`;
      bar.addEventListener("click", (e) => {
        const a = e.target.closest("[data-act]");
        if (!a) return;
        if (a.dataset.act === "rot") p.rot = (p.rot + 1) % 4;
        if (a.dataset.act === "del") pages.splice(i, 1);
        if (a.dataset.act === "up") [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]];
        renderPages();
      });
      li.append(bar);
      list.append(li);
    });
    $("[data-pagecount]").textContent = tr("{n} Seite(n)", { n: pages.length });
  }
  $("[data-filter]").addEventListener("change", renderPages);

  $("[data-build]").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const doc = await PDFLib.PDFDocument.create();
      const a4 = $("[data-format]").value === "a4";
      for (const p of pages) {
        const c = finalCanvas(p);
        const q = filterMode() === "bw" ? 0.8 : 0.85;
        const jpg = await doc.embedJpg(await new Promise((ok) => c.toBlob((b) => b.arrayBuffer().then(ok), "image/jpeg", q)));
        // A4 (595 × 842 pt) oder Seitengröße passend zum Foto (bei 150 dpi)
        let w = a4 ? 595.28 : (c.width / 150) * 72, h = a4 ? 841.89 : (c.height / 150) * 72;
        if (a4 && c.width > c.height) [w, h] = [h, w];
        const page = doc.addPage([w, h]);
        const k = Math.min(w / c.width, h / c.height);
        page.drawImage(jpg, { x: (w - c.width * k) / 2, y: (h - c.height * k) / 2, width: c.width * k, height: c.height * k });
      }
      const blob = new Blob([await doc.save()], { type: "application/pdf" });
      // sichtbarer Download-Link: so können „Weiter mit …“-Links die PDF an das nächste Werkzeug übergeben
      const a = $("[data-dl]");
      if (a.href.startsWith("blob:")) URL.revokeObjectURL(a.href);
      a.href = URL.createObjectURL(blob);
      const d = new Date();
      a.download = `Scan_${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.pdf`;
      $("[data-finished]").hidden = false;
      a.click();
      $("[data-done]").textContent = tr("Fertig: {n} Seite(n), {s}", { n: pages.length, s: (blob.size / 1024 / 1024).toFixed(1).replace(".", ",") + " MB" });
    } finally {
      btn.disabled = false;
    }
  });
  $("[data-more]").addEventListener("click", () => show("pick"));
})();
