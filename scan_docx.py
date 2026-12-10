"""Gescannte Seiten → Word-Dokument, direkt aufgebaut (python-docx) aus der Scan-Erkennung von pdf_ai.

Warum nicht „Seite neu setzen und dann mit pdf2docx umwandeln“? Ein Umweg über eine PDF verliert genau das, was
die Erkennung schon weiß: welche Linien eine Tabelle bilden, welche Zahl in welche Zelle gehört, was Logo oder
Stempel ist. Hier wird das Word-Dokument direkt aus diesen Daten gebaut:

  - Tabellen: aus den erkannten (geraden) Linien → echte Word-Tabelle; Zellen, über die keine Spaltenlinie läuft,
    werden verbunden („Premier semestre“ über die ganze Breite, „Points obtenus“ über zwei Spalten);
    Text und Zahlen landen in der Zelle, in deren Mitte sie stehen.
  - Text außerhalb von Tabellen: echte Absätze (Ausrichtung, Einzug, Größe, fett) in Lesereihenfolge.
  - Was nebeneinander steht (Logo neben Briefkopf, „Nom …“ links und „Année …“ rechts, zwei Unterschriften):
    eine unsichtbare Tabelle mit einer Spalte je Block – so bleibt es in Word nebeneinander und editierbar.
  - Logo, Stempel, Unterschrift: als Bild in der passenden Größe.
"""
import io
import json
import os

import pymupdf
from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

ALIGN = {"left": WD_ALIGN_PARAGRAPH.LEFT, "center": WD_ALIGN_PARAGRAPH.CENTER, "right": WD_ALIGN_PARAGRAPH.RIGHT}


def _box(b):
    return list(b.get("ebox") or b["bbox"])


def _merge_pos(vals, tol):
    out = []
    for v in sorted(vals):
        if out and v - out[-1][-1] <= tol:
            out[-1].append(v)
        else:
            out.append([v])
    return [sum(g) / len(g) for g in out]


def _no_borders(table):
    tbl = table._tbl
    pr = tbl.tblPr
    b = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        e = OxmlElement(f"w:{side}")
        e.set(qn("w:val"), "nil")
        b.append(e)
    pr.append(b)


def _borders(table, sz=6):
    tbl = table._tbl
    pr = tbl.tblPr
    b = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        e = OxmlElement(f"w:{side}")
        e.set(qn("w:val"), "single")
        e.set(qn("w:sz"), str(sz))
        e.set(qn("w:color"), "000000")
        b.append(e)
    pr.append(b)


def _fixed_widths(table, widths_pt):
    table.autofit = False
    tbl = table._tbl
    lay = OxmlElement("w:tblLayout")
    lay.set(qn("w:type"), "fixed")
    tbl.tblPr.append(lay)
    grid = tbl.tblGrid
    for gc, w in zip(grid.findall(qn("w:gridCol")), widths_pt):
        gc.set(qn("w:w"), str(int(w * 20)))
    for row in table.rows:
        for cell, w in zip(row.cells, widths_pt):
            cell.width = Pt(w)


def _cell_margins(table, pt):
    tbl = table._tbl
    m = OxmlElement("w:tblCellMar")
    for side in ("left", "right"):
        e = OxmlElement(f"w:{side}")
        e.set(qn("w:w"), str(int(pt * 20)))
        e.set(qn("w:type"), "dxa")
        m.append(e)
    tbl.tblPr.append(m)


def _row_height(row, pt):
    trPr = row._tr.get_or_add_trPr()
    h = OxmlElement("w:trHeight")
    h.set(qn("w:val"), str(int(pt * 20)))
    h.set(qn("w:hRule"), "atLeast")
    trPr.append(h)


class _Page:
    def __init__(self, info, blocks, rect, base_dir, scale):
        import pdf_ai

        self.s = scale
        self.rect = rect
        self.serif = bool(info.get("serif"))
        self.gfx_path = os.path.join(base_dir, info["gfx"])
        hl, vl = pdf_ai._straight_lines(info)
        self.hl, self.vl = hl, vl
        self.items = []  # {kind: text|img|table, box, ...}
        for b in blocks:
            t = (b.get("text") or "").strip()
            if not t:
                continue
            self.items.append({"kind": "text", "box": _box(b), "text": t, "size": b.get("size", 10), "bold": bool(b.get("bold")),
                               "align": b.get("align") or "left", "single": b.get("single", True), "role": b.get("role") or "text",
                               "graphic": bool(b.get("graphic"))})
        for st in info.get("statics", []):
            t = (st.get("text") or "").strip()
            if t:
                self.items.append({"kind": "text", "box": list(st["bbox"]), "text": t, "size": st.get("size", 10), "bold": bool(st.get("bold")),
                                   "align": "center", "single": True, "role": "table", "static": True})
        # sich überlappende Grafiken (Stempel über der Unterschrift) zu EINEM Bild vereinen – in Word kann
        # nichts übereinander liegen; einzeln würden sie untereinander gestapelt und die Seite liefe über
        gs = [list(g) for g in info.get("graphics", [])]
        merged = True
        while merged:
            merged = False
            for i in range(len(gs)):
                for j in range(i + 1, len(gs)):
                    a_, b_ = gs[i], gs[j]
                    if a_[0] < b_[2] and b_[0] < a_[2] and a_[1] < b_[3] and b_[1] < a_[3]:
                        gs[i] = [min(a_[0], b_[0]), min(a_[1], b_[1]), max(a_[2], b_[2]), max(a_[3], b_[3])]
                        gs.pop(j)
                        merged = True
                        break
                if merged:
                    break
        for g in gs:
            self.items.append({"kind": "img", "box": g})
        self._dedupe()

    def _dedupe(self):
        """Ohne KI-Durchsicht liest die Erkennung manches doppelt (eine Zeile im Stempel noch einmal als Bruchstück)
        oder Ziffern in Stempel/Unterschrift. Weg damit: Bruchstücke, die in einer überlappenden Zeile schon
        enthalten sind, und einzelne Zahlen mitten in einem Bild."""
        import re as _re

        norm = lambda t: _re.sub(r"[^0-9a-zà-ÿ]", "", t.lower())
        imgs = [it["box"] for it in self.items if it["kind"] == "img"]
        texts = [it for it in self.items if it["kind"] == "text"]
        drop = set()
        for it in texts:
            bx = it["box"]
            cx, cy = (bx[0] + bx[2]) / 2, (bx[1] + bx[3]) / 2
            in_img = any(g[0] < cx < g[2] and g[1] < cy < g[3] for g in imgs)
            if (it.get("static") or it.get("graphic")) and in_img:
                # Zahl im Stempel, oder Text, dessen Pixel im Bild geblieben sind (Unterschriftszeile im Stempel):
                # getippt käme er doppelt
                drop.add(id(it))
                continue
            n = norm(it["text"])
            if len(n) < 4:
                continue
            for o in texts:
                if o is it or id(o) in drop:
                    continue
                ob = o["box"]
                near = ob[1] - 3 * it["size"] < cy < ob[3] + 3 * it["size"]
                toks = [t for t in _re.split(r"[^0-9a-zà-ÿ]+", it["text"].lower()) if len(t) >= 2]
                otoks = [t for t in _re.split(r"[^0-9a-zà-ÿ]+", o["text"].lower()) if t]
                covered = toks and all(any(ot.startswith(t) for ot in otoks) for t in toks)
                if near and len(norm(o["text"])) > len(n) and (n in norm(o["text"]) or covered):
                    drop.add(id(it))
                    break
        self.items = [it for it in self.items if id(it) not in drop]

    # ---------------------------------------------------------------- Tabellen aus den Linien
    def tables(self):
        hl = [l for l in self.hl if l[2] - l[0] > 20]
        vl = [l for l in self.vl if l[3] - l[1] > 8]
        if len(hl) < 2 or len(vl) < 1:
            return []
        # Tabellenrahmen: zusammenhängende Gruppe waagerechter Linien, die senkrechte Linien kreuzen
        hl.sort(key=lambda l: l[1])
        groups = []
        for l in hl:
            if groups and l[1] - groups[-1][-1][1] < 80 and min(l[2], groups[-1][-1][2]) - max(l[0], groups[-1][-1][0]) > 0:
                groups[-1].append(l)
            else:
                groups.append([l])
        out = []
        for g in groups:
            if len(g) < 2:
                continue
            y0, y1 = g[0][1], g[-1][1]
            x0, x1 = min(l[0] for l in g), max(l[2] for l in g)
            vs = [v for v in vl if x0 - 6 <= v[0] <= x1 + 6 and v[3] > y0 + 2 and v[1] < y1 - 2]
            if not vs:
                continue
            xs = _merge_pos([x0, x1] + [v[0] for v in vs], 6)
            ys = _merge_pos([l[1] for l in g], 3)
            if len(xs) < 2 or len(ys) < 2:
                continue
            xs[0], xs[-1] = x0, x1
            # nur ein Gitter, das die Textzeilen auch wirklich trennt: Bei blassem Druck werden oft nur einzelne
            # Linienstücke erkannt – daraus gebaut, stünden mehrere Fächer in einer Zelle. Dann lieber ohne
            # Rahmen (unsichtbare Tabelle aus den Spalten, siehe build)
            rows_txt = _merge_pos([(it["box"][1] + it["box"][3]) / 2 for it in self.items
                                   if it["kind"] == "text" and y0 < (it["box"][1] + it["box"][3]) / 2 < y1
                                   and x0 - 4 < (it["box"][0] + it["box"][2]) / 2 < x1 + 4], 4)
            if len(rows_txt) > 1.6 * (len(ys) - 1) + 1:
                continue
            out.append({"x": xs, "y": ys, "v": vs, "h": g, "box": [x0, y0, x1, y1]})
        return out

    def has_v(self, tb, x, ya, yb):
        """Läuft an x zwischen den Zeilen ya..yb eine Spaltenlinie? (sonst: Zellen verbinden)"""
        if abs(x - tb["x"][0]) < 3 or abs(x - tb["x"][-1]) < 3:
            return True
        mid = (ya + yb) / 2
        return any(abs(v[0] - x) < 6 and v[1] - 3 <= mid <= v[3] + 3 for v in tb["v"])

    def has_h(self, tb, y, xa, xb):
        mid = (xa + xb) / 2
        return any(abs(l[1] - y) < 4 and l[0] - 4 <= mid <= l[2] + 4 for l in tb["h"])


def _style_run(run, size, bold, serif, color=(0x1a, 0x1a, 0x1a)):
    run.font.size = Pt(max(5.0, round(size * 2) / 2))
    run.font.bold = bold
    name = "Times New Roman" if serif else "Arial"
    run.font.name = name
    rpr = run._element.get_or_add_rPr()
    fonts = rpr.find(qn("w:rFonts"))
    if fonts is None:
        fonts = OxmlElement("w:rFonts")
        rpr.append(fonts)
    for k in ("w:ascii", "w:hAnsi", "w:cs", "w:eastAsia"):
        fonts.set(qn(k), name)
    run.font.color.rgb = RGBColor(*color)


def _para_fmt(p, before=0, after=0, align="left", indent=0):
    pf = p.paragraph_format
    pf.space_before = Pt(max(0, before))
    pf.space_after = Pt(max(0, after))
    pf.line_spacing = 1.0
    p.alignment = ALIGN.get(align, WD_ALIGN_PARAGRAPH.LEFT)
    if indent > 0.5:
        pf.left_indent = Pt(indent)


def _add_text(container, it, pg, before=0, align=None, indent=0, first=False):
    p = container.paragraphs[0] if first and container.paragraphs and not container.paragraphs[0].text and not container.paragraphs[0].runs else container.add_paragraph()
    _para_fmt(p, before, 0, align or it["align"], indent)
    r = p.add_run(it["text"])
    _style_run(r, it["size"] * pg.s, it["bold"], pg.serif)
    return p


def _add_img(container, it, pg, gim, before=0, align="center", first=False):
    from PIL import Image

    x0, y0, x1, y1 = it["box"]
    kx, ky = gim.width / pg.rect.width, gim.height / pg.rect.height
    crop = gim.crop((int(x0 * kx), int(y0 * ky), int(x1 * kx), int(y1 * ky)))
    a = crop.convert("L")
    if sum(1 for v in a.getdata() if v < 200) < a.width * a.height * 0.003:
        return None
    buf = io.BytesIO()
    crop.save(buf, format="PNG")
    buf.seek(0)
    p = container.paragraphs[0] if first and container.paragraphs and not container.paragraphs[0].text and not container.paragraphs[0].runs else container.add_paragraph()
    _para_fmt(p, before, 0, align)
    p.add_run().add_picture(buf, width=Pt((x1 - x0) * pg.s))
    return p


def _inside(box, rect, tol=2):
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    return rect[0] - tol <= cx <= rect[2] + tol and rect[1] - tol <= cy <= rect[3] + tol


def _build_table(doc, tb, items, pg, before):
    xs, ys = tb["x"], tb["y"]
    nr, nc = len(ys) - 1, len(xs) - 1
    table = doc.add_table(rows=nr, cols=nc)
    _borders(table)
    _cell_margins(table, 3)
    table.alignment = WD_TABLE_ALIGNMENT.LEFT
    widths = [(xs[j + 1] - xs[j]) * pg.s for j in range(nc)]
    _fixed_widths(table, widths)
    # Inhalt je Zelle (nach Mitte des Textes)
    content = {}
    for it in items:
        bx = it["box"]
        cx, cy = (bx[0] + bx[2]) / 2, (bx[1] + bx[3]) / 2
        i = next((k for k in range(nr) if ys[k] - 1 <= cy <= ys[k + 1] + 1), None)
        j = next((k for k in range(nc) if xs[k] - 1 <= cx <= xs[k + 1] + 1), None)
        if i is None or j is None:
            continue
        content.setdefault((i, j), []).append(it)
    # eine Schriftgröße für die ganze Tabelle: höchstens so groß, dass eine Textzeile in die typische Zeilenhöhe
    # passt (sonst wird jede Zeile höher als im Original und die Seite läuft über)
    heights = sorted(ys[i + 1] - ys[i] for i in range(nr))
    sizes = sorted(it["size"] for it in items) or [10]
    tab_size = min(sizes[len(sizes) // 2], heights[len(heights) // 2] / 1.3)
    # verbundene Zellen: keine Spaltenlinie zwischen zwei Nachbarzellen dieser Zeile
    spans = {}
    for i in range(nr):
        j = 0
        while j < nc:
            k = j
            while k + 1 < nc and not pg.has_v(tb, xs[k + 1], ys[i], ys[i + 1]):
                k += 1
            spans[(i, j)] = k
            j = k + 1
    for i in range(nr):
        _row_height(table.rows[i], (ys[i + 1] - ys[i]) * pg.s * 0.9)
    for (i, j), k in sorted(spans.items()):
        cell = table.cell(i, j)
        if k > j:
            cell = cell.merge(table.cell(i, k))
        its = []
        for jj in range(j, k + 1):
            its += content.get((i, jj), [])
        its.sort(key=lambda it: (round((it["box"][1] + it["box"][3]) / 2 / 6), it["box"][0]))
        cw = xs[k + 1] - xs[j]
        first = True
        # Stücke derselben Zeile in einer Zelle zusammenführen
        lines = []
        for it in its:
            cy = (it["box"][1] + it["box"][3]) / 2
            if lines and abs(cy - lines[-1]["cy"]) < it["size"] * 0.5:
                lines[-1]["items"].append(it)
            else:
                lines.append({"cy": cy, "items": [it]})
        for ln in lines:
            parts = sorted(ln["items"], key=lambda it: it["box"][0])
            x0 = parts[0]["box"][0]
            x1 = max(p["box"][2] for p in parts)
            ccx = (xs[j] + xs[k + 1]) / 2
            if all(p.get("static") for p in parts) or (abs((x0 + x1) / 2 - ccx) < cw * 0.12 and (x0 - xs[j]) > cw * 0.08):
                al = "center"
            elif (xs[k + 1] - x1) < cw * 0.1 and (x0 - xs[j]) > cw * 0.3:
                al = "right"
            else:
                al = "left"
            it = dict(parts[0], text=" ".join(p["text"] for p in parts), bold=any(p["bold"] for p in parts))
            # Schrift nicht größer, als die Zeilenhöhe der Tabelle erlaubt – sonst wird jede Zeile höher als im
            # Original und die Seite läuft über
            it["size"] = min(it["size"], tab_size)
            _add_text(cell, it, pg, 0, al, 0, first=first)
            first = False
        for p in cell.paragraphs:
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.space_before = Pt(0)
        cell.vertical_alignment = 1  # Mitte
    return table


def build(pdf_path, blocks_path, out_path, base_dir=None):
    """pdf_path: die gescannten Seiten (wie bei scanblocks); blocks/scanpages aus derselben Erkennung."""
    from PIL import Image

    base_dir = base_dir or os.path.dirname(os.path.abspath(blocks_path))
    with open(blocks_path, encoding="utf-8") as fh:
        blocks = json.load(fh)["blocks"]
    with open(os.path.join(base_dir, "scanpages.json"), encoding="utf-8") as fh:
        scanpages = json.load(fh)
    src = pymupdf.open(pdf_path)
    doc = Document()
    first_section = True
    for key in sorted(scanpages, key=int):
        pno = int(key)
        info = scanpages[key]
        rect = src[pno].rect
        scale = 595.3 / rect.width if rect.width > 700 else 1.0  # sehr große Scan-Seiten auf A4-Breite bringen
        pg = _Page(info, [b for b in blocks if b.get("page") == pno and b.get("scanned")], rect, base_dir, scale)
        gim = Image.open(pg.gfx_path).convert("RGB")
        # Seitenränder aus dem Inhalt
        boxes = [it["box"] for it in pg.items] + [[l[0], l[1], l[2], l[3]] for l in pg.hl]
        if not boxes:
            continue
        mx0 = max(18.0, min(b[0] for b in boxes) - 4)
        mx1 = max(18.0, rect.width - max(b[2] for b in boxes) - 4)
        my0 = max(18.0, min(b[1] for b in boxes) - 4)
        sec = doc.sections[0] if first_section else doc.add_section()
        first_section = False
        sec.page_width, sec.page_height = Pt(rect.width * scale), Pt(rect.height * scale)
        sec.left_margin, sec.right_margin = Pt(mx0 * scale), Pt(mx1 * scale)
        sec.top_margin, sec.bottom_margin = Pt(min(my0, 72) * scale), Pt(18)
        content_w = rect.width - mx0 - mx1

        tables = pg.tables()
        # Elemente in Tabellen herausnehmen
        free = []
        tab_items = {id(tb): [] for tb in tables}
        for it in pg.items:
            tb = next((t for t in tables if it["kind"] == "text" and _inside(it["box"], t["box"])), None)
            if tb is not None:
                tab_items[id(tb)].append(it)
            else:
                free.append(it)
        # Fußzeile der Vorlage (Adresse, Erlass-Nummern ganz unten): in die Word-Fußzeile – dort gehört sie hin,
        # und sie schiebt den Inhalt nicht auf eine zweite Seite
        foot = [it for it in free if it["kind"] == "text" and it["box"][1] > rect.height * 0.86]
        if foot and all(it["box"][1] > max((u["box"][3] for u in free if u not in foot and u["kind"] == "text"), default=0) - 2 for it in foot):
            free = [it for it in free if it not in foot]
            sec.footer.is_linked_to_previous = False
            sec.footer_distance = Pt(10)
            _emit_column(sec.footer, foot, pg, gim, 0, mx0, mx0 + content_w, first=True)
        # Lesereihenfolge: Bänder (sich vertikal überlappende Elemente), Tabellen als eigene Bänder
        units = [{"kind": "table", "box": t["box"], "tb": t} for t in tables] + free
        units.sort(key=lambda u: u["box"][1])
        bands = []
        for u in units:
            if u["kind"] != "table" and bands and bands[-1]["kind"] == "band" and u["box"][1] < bands[-1]["y1"] - 2:
                bands[-1]["items"].append(u)
                bands[-1]["y1"] = max(bands[-1]["y1"], u["box"][3])
            elif u["kind"] == "table":
                bands.append({"kind": "table", "tb": u["tb"], "y0": u["box"][1], "y1": u["box"][3]})
            else:
                bands.append({"kind": "band", "items": [u], "y0": u["box"][1], "y1": u["box"][3]})
        prev_y1 = my0
        last_bl = None
        for bd in bands:
            before = max(0.0, (bd["y0"] - prev_y1)) * scale * 0.65  # Word-Zeilen sind etwas höher als die Schrift (1,15 × Größe) → Abstände knapper
            prev_y1 = max(prev_y1, bd["y1"])
            if bd["kind"] == "table":
                last_bl = None
                if before > 1:
                    sp = doc.add_paragraph()
                    _para_fmt(sp, 0, 0)
                    sp.paragraph_format.line_spacing = Pt(max(1, min(before, 40)))
                _build_table(doc, bd["tb"], tab_items[id(bd["tb"])], pg, 0)
                continue
            # Spalten im Band: Elemente, die sich waagerecht überlappen, gehören zusammen
            cols = []
            for it in sorted(bd["items"], key=lambda u: u["box"][0]):
                # nur bei deutlicher Überlappung in dieselbe Spalte (eine breite, zentrierte Kopfzeile ragt oft ein
                # Stück neben das Logo – sie gehört trotzdem in die Spalte daneben)
                ov = cols[-1]["x1"] - it["box"][0] if cols else -1
                narrow = min(it["box"][2] - it["box"][0], cols[-1]["x1"] - cols[-1]["x0"]) if cols else 1
                if cols and ov > max(4, narrow * 0.25):
                    cols[-1]["items"].append(it)
                    cols[-1]["x1"] = max(cols[-1]["x1"], it["box"][2])
                else:
                    cols.append({"items": [it], "x0": it["box"][0], "x1": it["box"][2]})
            if len(cols) == 1:
                last_bl = None
                _emit_column(doc, cols[0]["items"], pg, gim, before, mx0, mx0 + content_w, first=False)
            else:
                # nebeneinander: unsichtbare Tabelle, Spaltengrenzen in der Mitte der Lücken
                def _cut(i):
                    # Grenze zwischen Spalte i und i+1: ein Bild behält seine volle Breite, Text weicht aus
                    li = any(u["kind"] == "img" for u in cols[i]["items"])
                    ri = any(u["kind"] == "img" for u in cols[i + 1]["items"])
                    if li and not ri:
                        return cols[i]["x1"] + 8
                    if ri and not li:
                        return cols[i + 1]["x0"] - 8
                    return (cols[i]["x1"] + cols[i + 1]["x0"]) / 2
                bounds = [mx0] + [_cut(i) for i in range(len(cols) - 1)] + [mx0 + content_w]
                # gleiche Spaltenaufteilung wie die Zeile davor (Tabelle ohne Linien, Liste „Fach – Note“)?
                # Dann als weitere Zeile derselben unsichtbaren Tabelle – in Word eine echte, editierbare Tabelle
                lb = last_bl
                same = (lb is not None and lb["n"] == len(cols) and not any(u["kind"] == "img" for c in cols for u in c["items"])
                        and all(abs(c["x0"] - x) < 20 or abs(c["x1"] - x1_) < 20 for c, x, x1_ in zip(cols, lb["x0s"], lb["x1s"]))
                        and bd["y0"] - lb["y1"] < 2.5 * max(u.get("size", 10) for c in cols for u in c["items"]))
                if same:
                    row = lb["t"].add_row()
                    for i, c in enumerate(cols):
                        _emit_column(row.cells[i], c["items"], pg, gim, 0, lb["bounds"][i], lb["bounds"][i + 1], first=True)
                    lb["y1"] = bd["y1"]
                    continue
                if before > 1:
                    sp = doc.add_paragraph()
                    _para_fmt(sp, 0, 0)
                    sp.paragraph_format.line_spacing = Pt(max(1, min(before, 40)))
                t = doc.add_table(rows=1, cols=len(cols))
                _no_borders(t)
                _cell_margins(t, 0)
                _fixed_widths(t, [max(10.0, (bounds[i + 1] - bounds[i])) * scale for i in range(len(cols))])
                for i, c in enumerate(cols):
                    _emit_column(t.cell(0, i), c["items"], pg, gim, 0, bounds[i], bounds[i + 1], first=True)
                last_bl = {"t": t, "n": len(cols), "x0s": [c["x0"] for c in cols], "x1s": [c["x1"] for c in cols], "bounds": bounds, "y1": bd["y1"]}
                continue
            last_bl = None
        # Seitenwechsel kommt über den neuen Abschnitt
    doc.save(out_path)


def _emit_column(container, items, pg, gim, before, cx0, cx1, first):
    items = sorted(items, key=lambda u: (u["box"][1], u["box"][0]))
    # Stücke derselben Zeile zusammenführen (z. B. „Nom :“ + „BANDOUINE …“)
    lines = []
    for it in items:
        cy = (it["box"][1] + it["box"][3]) / 2
        if it["kind"] == "text" and lines and lines[-1]["kind"] == "text" and abs(cy - lines[-1]["cy"]) < it["size"] * 0.5:
            L = lines[-1]
            L["text"] += " " + it["text"]
            L["box"] = [min(L["box"][0], it["box"][0]), min(L["box"][1], it["box"][1]), max(L["box"][2], it["box"][2]), max(L["box"][3], it["box"][3])]
            L["bold"] = L["bold"] or it["bold"]
        else:
            lines.append(dict(it, cy=cy))
    prev = None
    w = cx1 - cx0
    for it in lines:
        b = before if prev is None else max(0.0, it["box"][1] - prev) * pg.s * 0.65
        b = min(b, 60)
        prev = it["box"][3]
        x0, x1 = it["box"][0], it["box"][2]
        mid = (x0 + x1) / 2
        if abs(mid - (cx0 + cx1) / 2) < w * 0.06 and x0 - cx0 > w * 0.05:
            al, ind = "center", 0
        elif cx1 - x1 < w * 0.05 and x0 - cx0 > w * 0.3:
            al, ind = "right", 0
        else:
            al, ind = "left", max(0.0, x0 - cx0) * pg.s
        if it["kind"] == "img":
            _add_img(container, it, pg, gim, b, al if al != "left" else "left", first=first)
        else:
            if not it.get("single", True):
                al = "left" if it["align"] not in ("center", "right", "justify") else it["align"]
            _add_text(container, it, pg, b, al, ind, first=first)
        first = False
