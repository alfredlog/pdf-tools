"""
Hilfsschritte für die KI-Werkzeuge (Zusammenfassen, Übersetzen). Die KI selbst ruft server/ai.js auf.

  python3 pdf_ai.py text    eingabe.pdf text.json           → {"pages": ["…", …]}
  python3 pdf_ai.py blocks  eingabe.pdf blocks.json         → Textblöcke mit Position und Stil (für die Übersetzung)
  python3 pdf_ai.py apply   eingabe.pdf blocks.json aus.pdf → übersetzte Blöcke an derselben Stelle einsetzen
  python3 pdf_ai.py report  inhalt.html titel aus.pdf       → Zusammenfassung als PDF
"""
import html
import json
import os
import re
import subprocess
import sys

import pymupdf

MAX_TEXT_PAGES = 200
MAX_TRANSLATE_PAGES = 30


def open_pdf(path):
    doc = pymupdf.open(path)
    if doc.needs_pass:
        print("password", file=sys.stderr)
        sys.exit(3)
    return doc


def cmd_text(in_path, out_path):
    doc = open_pdf(in_path)
    pages = [p.get_text("text") for p in doc.pages(0, min(doc.page_count, MAX_TEXT_PAGES))]
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"pages": pages, "pageCount": doc.page_count}, fh, ensure_ascii=False)


def _span_text(s):
    return "".join(ch["c"] for ch in s.get("chars", [])) if "chars" in s else s.get("text", "")


# ---------------------------------------------------------------------------- Schrift & Stil eines Textstücks
SUBSET = re.compile(r"^[A-Z]{6}\+")


def _is_bold(span):
    return bool(span["flags"] & 16) or bool(re.search(r"bold|black|heavy|semibold|demi", span.get("font", ""), re.I))


def _is_italic(span):
    return bool(span["flags"] & 2) or bool(re.search(r"italic|oblique", span.get("font", ""), re.I))


def _family(fontname):
    """„ABCDEF+TimesNewRomanPS-BoldMT“ → „Times New Roman“ (für die Suche nach einer passenden Schrift)."""
    name = SUBSET.sub("", fontname or "")
    name = re.split(r"[-,]", name)[0]
    name = re.sub(r"(PSMT|PS|MT)$", "", name)
    name = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name)  # CamelCase → Wörter
    return name.strip() or "Helvetica"


# ---------------------------------------------------------------------------- Unterstreichen / Durchstreichen
LINE_COLOR = {}  # Linie → Farbe (für farbige Unterstreichungen)


def _hex(rgb):
    if not rgb:
        return None
    return "#%02x%02x%02x" % tuple(max(0, min(255, round(c * 255))) for c in rgb[:3])


def _page_lines(page):
    """Dünne Linien der Seite: waagerechte (Unterstreichung, Durchstreichung, Tabellenrahmen) und senkrechte (Zellgrenzen)."""
    horiz, vert = [], []
    try:
        drawings = page.get_drawings()
    except Exception:
        return horiz, vert
    for d in drawings:
        r = d.get("rect")
        if r is None:
            continue
        if r.width >= 2 and r.height <= 2.5:
            rr = pymupdf.Rect(r)
            LINE_COLOR[tuple(round(v, 2) for v in rr)] = d.get("color") or d.get("fill")
            horiz.append(rr)
        elif r.height >= 2 and r.width <= 2.5:
            vert.append(pymupdf.Rect(r))
    return horiz, vert


def _span_deco(span, lines):
    """Liegt eine Linie unter (Unterstreichung) oder mitten durch (Durchstreichung) dieses Textstücks?"""
    x0, y0, x1, y1 = span["bbox"]
    size = span["size"]
    width = max(x1 - x0, 1)
    under = strike = None
    for r in lines:
        overlap = min(r.x1, x1) - max(r.x0, x0)
        if overlap < width * 0.5:
            continue
        y = (r.y0 + r.y1) / 2
        if y1 - size * 0.35 <= y <= y1 + size * 0.3:
            under = r
        elif y0 + (y1 - y0) * 0.35 <= y <= y0 + (y1 - y0) * 0.75:
            strike = r
    return under, strike


def _style(run):
    _t, span, u, st, rects = run[:5]
    return {"b": _is_bold(span), "i": _is_italic(span), "u": u, "s": st, "_lines": rects}


# ---------------------------------------------------------------------------- Textblöcke
def _unit(pno, rect, runs, lines, page_rect, line_boxes, margins=None):
    """runs: [text, span, unterstrichen, durchgestrichen, linien] in Lesereihenfolge. Erzeugt einen Übersetzungsblock mit Stil, Ausrichtung und Markierungen."""
    text = re.sub(r"\s+", " ", "".join(r[0] for r in runs)).strip()
    flat = [(r[0], r[1]) for r in runs if r[0].strip()]
    if not flat or not re.search(r"[^\W\d_]{2,}", text):
        return None  # nur Blöcke mit Wörtern übersetzen (Zahlen, Datumsangaben usw. bleiben)
    styled = [(r[0], r[1], _style(r)) for r in runs]
    # vorherrschender Stil (nach Anzahl Zeichen)
    def major(key):
        yes = sum(len(t) for t, _, st in styled if st[key] and t.strip())
        return yes * 2 > sum(len(t) for t, _, _ in styled if t.strip())
    dom = {k: major(k) for k in "bius"}
    sizes, fonts, colors = {}, {}, {}
    for t, sp in flat:
        n = len(t)
        sizes[round(sp["size"], 1)] = sizes.get(round(sp["size"], 1), 0) + n
        fonts[sp.get("font", "")] = fonts.get(sp.get("font", ""), 0) + n
        colors[int(sp.get("color", 0))] = colors.get(int(sp.get("color", 0)), 0) + n
    main_color = max(colors, key=colors.get)
    palette = {}  # abweichende Farben → c1, c2 …
    # Abweichende Stellen als Tags markieren – die KI behält sie bei
    parts = []
    for t, sp, st in styled:
        col = int(sp.get("color", 0))
        st["c"] = None
        if t.strip() and col != main_color:
            palette.setdefault(col, f"c{len(palette) + 1}")
            st["c"] = palette[col]
        piece = html.escape(t, quote=False)
        if piece.strip():
            core = piece.strip()
            lead, trail = piece[: len(piece) - len(piece.lstrip())], piece[len(piece.rstrip()):]
            for k in "bius":
                if st[k] and not dom[k]:
                    core = f"<{k}>{core}</{k}>"
            if st["c"]:
                core = f"<{st['c']}>{core}</{st['c']}>"
            piece = lead + core + trail  # Leerzeichen außerhalb der Tags – sonst wird der Abstand mit unterstrichen
        parts.append(piece)
    markup = re.sub(r"\s+", " ", "".join(parts)).strip()
    for k in list("bius") + list(palette.values()):  # benachbarte gleiche Tags zusammenfassen: </b> <b> → Leerzeichen
        markup = re.sub(rf"</{k}>(\s*)<{k}>", r"\1", markup)
    # Linien, die wir mit dem Text verschieben (nur so breit wie der Block – Tabellenrahmen bleiben)
    decos = []
    for _, _, st in styled:
        for r in st["_lines"]:
            if r.width <= (rect[2] - rect[0]) + 4 and list(r) not in decos:
                decos.append([round(v, 2) for v in r])
    # Farbe der Unter-/Durchstreichung, falls sie sich von der Textfarbe unterscheidet (z. B. roter Strich unter schwarzem Text)
    deco_color = None
    for r in decos:
        c = _hex(LINE_COLOR.get(tuple(round(v, 2) for v in r)))
        if c and c != "#%06x" % max(colors, key=colors.get):
            deco_color = c
            break
    # Ausrichtung aus den Zeilen ablesen
    size = max(sizes, key=sizes.get)
    align = "left"
    if len(line_boxes) >= 2:
        tol = size * 0.6
        lefts = [b[0] for b in line_boxes]
        rights = [b[2] for b in line_boxes]
        centers = [(b[0] + b[2]) / 2 for b in line_boxes]
        if max(lefts) - min(lefts) < tol:
            align = "justify" if len(line_boxes) >= 3 and max(rights[:-1]) - min(rights[:-1]) < tol else "left"
        elif max(rights) - min(rights) < tol:
            align = "right"
        elif max(centers) - min(centers) < tol and max(rights) - min(rights) > tol:
            align = "center"
    elif line_boxes and margins:
        # einzelne Zeile: mit den Rändern des Textbereichs der Seite vergleichen
        b = line_boxes[0]
        lm, rm = margins
        tol = max(3, size * 0.5)
        narrow = (b[2] - b[0]) < (rm - lm) * 0.7  # fast volle Zeilen sind nie „zentriert“
        if narrow and b[0] > lm + tol and abs(b[2] - rm) < tol:
            align = "right"
        elif narrow and b[0] > lm + tol and abs((b[0] + b[2]) / 2 - (lm + rm) / 2) < tol:
            align = "center"
    return {
        "page": pno,
        "bbox": [round(v, 2) for v in rect],
        "text": text,
        "markup": markup,
        "size": size,
        "color": "#%06x" % main_color,
        "palette": {v: "#%06x" % k for k, v in palette.items()},
        "font": max(fonts, key=fonts.get),
        "bold": dom["b"],
        "italic": dom["i"],
        "underline": dom["u"],
        "strike": dom["s"],
        "serif": bool(flat[0][1]["flags"] & 4),
        "mono": bool(flat[0][1]["flags"] & 8) or bool(re.search(r"mono|courier|consol", max(fonts, key=fonts.get), re.I)),
        "align": align,
        "single": len(line_boxes) <= 1,
        "decos": decos,
        "deco_color": deco_color,
    }


def _segments(line, lines_art=(), vlines=()):
    """Teile einer Zeile, die durch große Lücken getrennt sind (z. B. Tabellenzellen) – zeichengenau, mit Textstücken je Schrift."""
    segs = []
    prev_x1 = None
    for span in line["spans"]:
        for ch in span.get("chars", []):
            c = ch["c"]
            if c.isspace():
                if segs and segs[-1]["runs"] and not segs[-1]["runs"][-1][0].endswith(" "):
                    segs[-1]["runs"][-1][0] += " "
                continue
            x0, x1 = ch["bbox"][0], ch["bbox"][2]
            cy = (ch["bbox"][1] + ch["bbox"][3]) / 2
            border = prev_x1 is not None and any(prev_x1 - 0.5 <= v.x0 <= x0 + 0.5 and v.y0 <= cy <= v.y1 for v in vlines)
            if not segs or prev_x1 is None or x0 - prev_x1 > span["size"] * 0.9 or border:
                segs.append({"runs": [], "bbox": list(ch["bbox"])})
            seg = segs[-1]
            u, st = _span_deco({"bbox": ch["bbox"], "size": span["size"]}, lines_art) if lines_art else (None, None)
            last = seg["runs"][-1] if seg["runs"] else None
            if last and last[1] is span and last[2] == bool(u) and last[3] == bool(st):
                last[0] += c
                last[5] = [min(last[5][0], ch["bbox"][0]), min(last[5][1], ch["bbox"][1]), max(last[5][2], ch["bbox"][2]), max(last[5][3], ch["bbox"][3])]
            else:
                last = [c, span, bool(u), bool(st), [], list(ch["bbox"])]
                seg["runs"].append(last)
            for r in (u, st):
                if r is not None and r not in last[4]:
                    last[4].append(r)
            seg["bbox"] = [min(seg["bbox"][0], ch["bbox"][0]), min(seg["bbox"][1], ch["bbox"][1]), max(seg["bbox"][2], ch["bbox"][2]), max(seg["bbox"][3], ch["bbox"][3])]
            prev_x1 = x1
    for seg in segs:
        seg["text"] = "".join(r[0] for r in seg["runs"]).strip()
    return segs


def _room_below(bbox, others, size, page_rect):
    """Freier Platz unter einem Block (bis zum nächsten Text darunter), damit längere Übersetzungen umbrechen statt zu schrumpfen."""
    x0, _, x1, y1 = bbox
    limit = page_rect.y1 - 20
    for o in others:
        if o[1] >= y1 - 0.5 and min(o[2], x1) - max(o[0], x0) > 1:
            limit = min(limit, o[1])
    return max(size * 0.3, min(limit - y1 - 1, size * 2.6))


def _room_side(bbox, others, vlines, margins, page_rect):
    """Freier Platz links und rechts einer einzelnen Zeile (bis zum nächsten Text, einer Zellgrenze oder dem Textrand)."""
    x0, y0, x1, y1 = bbox
    lm, rm = margins if margins else (page_rect.x0 + 20, page_rect.x1 - 20)
    left_lim = lm if x0 >= lm - 1 else page_rect.x0 + 20
    right_lim = rm if x1 <= rm + 1 else page_rect.x1 - 20
    for o in list(others) + [list(v) for v in vlines]:
        if min(o[3], y1) - max(o[1], y0) <= 1:
            continue  # nicht auf gleicher Höhe
        if o[0] >= x1 - 0.5:
            right_lim = min(right_lim, o[0])
        elif o[2] <= x0 + 0.5:
            left_lim = max(left_lim, o[2])
    return [round(max(0, x0 - left_lim - 2), 2), round(max(0, right_lim - x1 - 2), 2)]


BULLET = re.compile(r"^[\s›‣•▪▫■□●○◦·∙→➔➢►▶✓✔☐☑*–\-]+$")


def _strip_bullet(lines):
    """Führendes Aufzählungszeichen (›, •, →, – …) bleibt im Original stehen (Farbe, Position) – nur der Text dahinter wird übersetzt."""
    first = lines[0]
    runs = first["runs"]
    k = 0
    while k < len(runs) and BULLET.match(runs[k][0]):
        k += 1
    if k == 0 or k == len(runs):
        return lines
    # Ein Run kann Zeichen und Text mischen („› Large“) – dann am ersten Buchstaben teilen geht nicht ohne Zeichenboxen;
    # solche Fälle bleiben unverändert.
    rest = runs[k:]
    box = [min(r[5][0] for r in rest), min(r[5][1] for r in rest), max(r[5][2] for r in rest), max(r[5][3] for r in rest)]
    return [{"runs": rest, "bbox": box}] + lines[1:]


def _starts_bullet(line):
    t = "".join(r[0] for r in line["runs"]).lstrip()
    return bool(t) and bool(BULLET.match(t[0])) and t[0] not in "-–"


def _line_bold(line):
    chars = [(len(r[0].strip()), _is_bold(r[1])) for r in line["runs"] if r[0].strip()]
    total = sum(n for n, _ in chars)
    return total and sum(n for n, b in chars if b) * 2 > total


def _paragraphs(line_list):
    """Zeilen eines Textblocks in Absätze teilen: Leerzeile, neues Aufzählungszeichen, oder die vorige Zeile endet
    deutlich vor dem rechten Rand (Absatzende) – z. B. eine fette Kurzzeile über normalem Text."""
    groups = []
    right = max((ln["bbox"][2] for ln in line_list), default=0)
    for ln in line_list:
        if groups:
            prev = groups[-1][-1]
            size = max(r[1]["size"] for r in ln["runs"])
            gap = ln["bbox"][1] - prev["bbox"][3]
            short = prev["bbox"][2] < right - size * 4
            if gap > size * 0.5 or _starts_bullet(ln) or (short and _line_bold(ln) != _line_bold(prev)) or (short and gap > size * 0.15):
                groups.append([ln])
                continue
            groups[-1].append(ln)
        else:
            groups.append([ln])
    return groups


def _continues(a, b):
    """Ist b die Fortsetzung von a (z. B. zweite Zeile eines Aufzählungspunkts, die PyMuPDF als eigenen Block liefert)?"""
    la, lb = a[-1], b[0]
    size = max(r[1]["size"] for r in la["runs"])
    if abs(max(r[1]["size"] for r in lb["runs"]) - size) > 0.6 or _starts_bullet(lb):
        return False
    if not (0 <= lb["bbox"][1] - la["bbox"][3] < size * 0.6) or lb["bbox"][0] < a[0]["bbox"][0] - 2:
        return False
    ta = "".join(r[0] for r in la["runs"]).rstrip()
    tb = "".join(r[0] for r in lb["runs"]).lstrip()
    return ta.endswith(("-", ",")) or (tb[:1].islower())


def cmd_blocks(in_path, out_path, scanned=""):
    doc = open_pdf(in_path)
    blocks = []
    for pno, page in enumerate(doc.pages(0, min(doc.page_count, MAX_TRANSLATE_PAGES))):
        lines_art, vlines = _page_lines(page)
        raw = [b for b in page.get_text("rawdict", flags=pymupdf.TEXTFLAGS_TEXT)["blocks"] if b.get("type") == 0]
        all_boxes = [b["bbox"] for b in raw]
        margins = (min(b[0] for b in all_boxes), max(b[2] for b in all_boxes)) if all_boxes else None
        cands = []  # (Zeilen, ist_Zelle)
        for b in raw:
            lines = [l for l in b["lines"] if abs(l.get("dir", (1, 0))[1]) <= 0.01]
            segs = [_segments(l, lines_art, vlines) for l in lines]
            # Zeilen nebeneinander auf gleicher Höhe = Tabellenzellen oder Spalten
            side_by_side = any(
                abs((a["bbox"][1] + a["bbox"][3]) / 2 - (c["bbox"][1] + c["bbox"][3]) / 2) < (a["bbox"][3] - a["bbox"][1]) * 0.5
                for i, a in enumerate(lines) for c in lines[i + 1:]
            )
            if not side_by_side and all(len(sg) <= 1 for sg in segs):
                line_list = [sg[0] for sg in segs if sg and sg[0]["runs"]]
                for group in _paragraphs(line_list):
                    if cands and not cands[-1][1] and _continues(cands[-1][0], group):
                        cands[-1][0].extend(group)  # Fortsetzung aus dem nächsten PyMuPDF-Block
                    else:
                        cands.append((group, False))
                continue
            # Tabelle oder Spalten: jede Zelle einzeln
            for line_segs in segs:
                for seg in line_segs:
                    if seg["runs"]:
                        cands.append(([seg], True))
        page_blocks = []
        for group, cell in cands:
            group = _strip_bullet(group)
            runs = []
            for ln in group:
                if runs:
                    joiner = "" if "".join(r[0] for r in runs).rstrip().endswith("-") and "".join(r[0] for r in ln["runs"])[:1].islower() else " "
                    if joiner == "":
                        runs[-1] = [runs[-1][0].rstrip()[:-1]] + runs[-1][1:]  # Silbentrennung „Kommunikations-|lösungen“ auflösen
                    else:
                        runs.append([" ", ln["runs"][0][1], False, False, [], ln["runs"][0][5]])
                runs.extend(ln["runs"])
            boxes = [ln["bbox"] for ln in group]
            rect = [min(x[0] for x in boxes), min(x[1] for x in boxes), max(x[2] for x in boxes), max(x[3] for x in boxes)]
            unit = _unit(pno, rect, runs, lines_art, page.rect, [] if cell else boxes, None if cell else margins)
            if unit:
                page_blocks.append(unit)
        for u in page_blocks:
            own = [pymupdf.Rect(r) for r in u["decos"]]
            rules = [list(r) for r in lines_art if not any(abs(r.y0 - o.y0) < 0.6 and abs(r.x0 - o.x0) < 0.6 for o in own)]
            others = [o["bbox"] for o in page_blocks if o is not u] + rules
            u["room"] = round(_room_below(u["bbox"], others, u["size"], page.rect), 2)
            if u.get("single"):
                u["side"] = _room_side(u["bbox"], [o["bbox"] for o in page_blocks if o is not u], vlines, margins, page.rect)
        if scanned:
            # Text stammt aus der Texterkennung (unsichtbare Schicht über dem Scan): beim Einsetzen wird die Stelle
            # im Bild mit der Papierfarbe abgedeckt; Schrift neutral, Farbe schwarz.
            for u in page_blocks:
                u.update(scanned=True, color="#000000", font="Helvetica", serif=False, mono=False, decos=[], palette={})
        blocks.extend(page_blocks)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"blocks": blocks, "pageCount": doc.page_count, "maxPages": MAX_TRANSLATE_PAGES}, fh, ensure_ascii=False)


# ---------------------------------------------------------------------------- Gescannte Seiten (Foto, Scan)
def _tesseract_words(img_path, langs, psm="3"):
    """Tesseract direkt (TSV): jedes Wort mit Box und Erkennungssicherheit (conf)."""
    out = subprocess.run(["tesseract", img_path, "-", "-l", langs, "--psm", psm, "tsv"], capture_output=True, text=True, timeout=240).stdout
    words = []
    for row in out.splitlines()[1:]:
        c = row.split("\t")
        if len(c) < 12 or c[0] != "5" or not c[11].strip():
            continue
        words.append({"x0": int(c[6]), "y0": int(c[7]), "x1": int(c[6]) + int(c[8]), "y1": int(c[7]) + int(c[9]), "conf": float(c[10]), "text": c[11]})
    return words


def _remove_rules(gray):
    """Lange waagerechte und senkrechte Linien (Tabellenrahmen, Unterstreichungen) aus dem Bild entfernen.
    Tesseract übersieht sonst ganze Tabellenzeilen und misst die Wörter samt Rahmen (zu hohe Boxen)."""
    import numpy as np
    dark = gray < 150
    L = max(40, gray.shape[1] // 25)

    def along(mask, axis):
        n = mask.shape[axis]
        if n <= L:
            return np.zeros_like(mask)
        cs = np.concatenate([np.zeros_like(mask.take([0], axis=axis), dtype=np.int32), np.cumsum(mask, axis=axis, dtype=np.int32)], axis=axis)
        full = (cs.take(range(L, n + 1), axis=axis) - cs.take(range(0, n - L + 1), axis=axis)) >= L * 0.92
        cf = np.concatenate([np.zeros_like(full.take([0], axis=axis), dtype=np.int32), np.cumsum(full, axis=axis, dtype=np.int32)], axis=axis)
        idx = np.arange(n)
        lo, hi = np.clip(idx - L + 1, 0, full.shape[axis]), np.clip(idx + 1, 0, full.shape[axis])
        return ((cf.take(hi, axis=axis) - cf.take(lo, axis=axis)) > 0) & mask

    m = along(dark, 1) | along(dark, 0)
    m2 = m.copy()
    m2[1:] |= m[:-1]
    m2[:-1] |= m[1:]
    m2[:, 1:] |= m[:, :-1]
    m2[:, :-1] |= m[:, 1:]
    out = gray.copy()
    out[m2] = 255
    return out


def _ink_height(img, w):
    """Echte Schrifthöhe eines Worts: größter zusammenhängender Bereich von Pixelzeilen mit Tinte.
    Reste von Tabellenlinien über oder unter dem Wort (durch eine Lücke getrennt) zählen nicht mit."""
    import numpy as np
    crop = img[max(0, w["y0"]):w["y1"], max(0, w["x0"]):w["x1"]]
    if crop.size == 0:
        return w["y1"] - w["y0"]
    prof = (crop < 128).mean(axis=1) > 0.02
    best = cur = gap = 0
    runs = []
    start = None
    for i, on in enumerate(list(prof) + [False] * 4):
        if on:
            if start is None:
                start = i
            gap = 0
            end = i
        elif start is not None:
            gap += 1
            if gap > 3:  # mehr als 3 leere Zeilen = neuer Bereich
                runs.append(end - start + 1)
                start, gap = None, 0
    return max(runs) if runs else w["y1"] - w["y0"]


def _normalize(gray):
    """Hintergrund ausgleichen: jedes Pixel durch die (stark weichgezeichnete) Umgebung teilen.
    Schatten und ungleichmäßiges Licht verschwinden, blasse Schrift wird kräftiger – besser für die Texterkennung."""
    import numpy as np
    from PIL import Image, ImageFilter
    g = Image.fromarray(gray.astype(np.uint8))
    small = g.resize((max(8, g.width // 16), max(8, g.height // 16)), Image.BILINEAR).filter(ImageFilter.MaxFilter(3))
    bg = np.asarray(small.resize(g.size, Image.BILINEAR)).astype(np.float32)
    return np.clip(gray / np.maximum(bg, 40) * 255, 0, 255)


def _skew_angle(words):
    """Schräglage in Grad: Steigung der Wortunterkanten innerhalb einer Zeile (Median über alle Zeilen)."""
    import math
    if len(words) < 6:
        return 0.0
    mh = sorted(w["y1"] - w["y0"] for w in words)[len(words) // 2]
    rows = []
    for w in sorted(words, key=lambda w: (w["y0"] + w["y1"]) / 2):
        cy = (w["y0"] + w["y1"]) / 2
        for r in rows:
            if abs(cy - r[-1][0]) < mh * 0.6:
                r.append((cy, (w["x0"] + w["x1"]) / 2, w["y1"]))
                break
        else:
            rows.append([(cy, (w["x0"] + w["x1"]) / 2, w["y1"])])
    slopes = []
    for r in rows:
        if len(r) >= 3:
            xs = [p[1] for p in r]
            ys = [p[2] for p in r]
            mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
            var = sum((x - mx) ** 2 for x in xs)
            if var > 0 and max(xs) - min(xs) > mh * 8:
                slopes.append(sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / var)
    if len(slopes) < 3:
        return 0.0
    slope = sorted(slopes)[len(slopes) // 2]
    return math.degrees(math.atan(slope))


def _ocr_words(gray, langs, quick=False):
    """Zwei Tesseract-Durchläufe (Block-Modus und „verstreuter Text“) zusammenführen – jeder findet andere Zeilen.
    Überlappende Wörter: das sicherer erkannte gewinnt."""
    import numpy as np, tempfile
    from PIL import Image
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
        Image.fromarray(gray.astype(np.uint8)).save(tmp.name)
        words = _tesseract_words(tmp.name, langs, "6") if quick else _tesseract_words(tmp.name, langs, "6") + _tesseract_words(tmp.name, langs, "11")
    os.unlink(tmp.name)
    return _dedupe(words)


def _dedupe(words):
    """Überlappende Wörter aus mehreren Durchläufen: das sicherer erkannte gewinnt."""
    words = sorted(words, key=lambda w: -w["conf"])
    kept = []
    for w in words:
        a = (w["x1"] - w["x0"]) * (w["y1"] - w["y0"])
        dup = False
        for k in kept:
            ix = min(w["x1"], k["x1"]) - max(w["x0"], k["x0"])
            iy = min(w["y1"], k["y1"]) - max(w["y0"], k["y0"])
            if ix > 0 and iy > 0 and ix * iy > 0.4 * min(a, (k["x1"] - k["x0"]) * (k["y1"] - k["y0"])):
                dup = True
                break
        if not dup:
            kept.append(w)
    return kept


def cmd_scanblocks(in_path, out_path, langs="deu+eng+fra"):
    """Übersetzungsblöcke für gescannte Seiten – Zeile für Zeile statt über die (ungenaue) OCR-Textschicht.
    - Tabellenlinien vor der Erkennung entfernen, zwei Tesseract-Modi kombinieren
    - nur Wörter mit hoher Erkennungssicherheit (Stempel, Unterschriften, Logos fallen weg)
    - Zeilen geometrisch bilden und an großen Lücken teilen (Tabellenspalten); reine Zahlen bleiben im Bild
    - Fließtext-Zeilen, die bis zum rechten Rand laufen, werden zu Absätzen verbunden
    - Schriftgröße aus der Wortgröße, Papier- und Schriftfarbe aus dem Bild, „fett“ aus der Tintendichte"""
    import numpy as np
    doc = open_pdf(in_path)
    blocks = []
    for pno, page in enumerate(doc.pages(0, min(doc.page_count, MAX_TRANSLATE_PAGES))):
        zoom = 3000 / max(page.rect.width, page.rect.height)  # lange Seite ≈ 3000 px (A4 ≈ 260 dpi)
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), colorspace=pymupdf.csRGB, alpha=False)
        img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3)
        gray = img.mean(axis=2)
        from PIL import Image
        base_name = None
        # Schräglage (schief fotografiert) messen und das Bild gerade drehen – dann bleiben Wörter einer Zeile zusammen
        angle = _skew_angle(_ocr_words(_remove_rules(_normalize(gray)), langs, quick=True))
        if abs(angle) > 0.25:
            pil = Image.fromarray(img).rotate(angle, resample=Image.BICUBIC, fillcolor=tuple(int(x) for x in np.percentile(img.reshape(-1, 3), 90, axis=0)))
            img = np.asarray(pil).copy()
            gray = img.mean(axis=2)
            base_name = f"scanbase_{pno}.jpg"
            pil.save(os.path.join(os.path.dirname(os.path.abspath(out_path)), base_name), quality=90)
        clean = _remove_rules(gray)
        # Originalbild und ausgeglichenes Bild lesen und zusammenführen – jede Variante findet andere Zeilen
        words = _dedupe(_ocr_words(_remove_rules(gray), langs) + _ocr_words(_remove_rules(_normalize(gray)), langs))
        k = 1 / zoom  # Pixel → PDF-Punkte
        good = []
        for w in words:
            t = w["text"]
            cw = (w["x1"] - w["x0"]) / max(1, len(t))
            lead = re.match(r"^[_“”„\"'\[\]|(){}~—–-]+", t)
            trail = re.search(r"[_“”„\"'\[\]|{}~—–]+$", t)
            if lead:
                w["x0"] += int(cw * len(lead.group(0)))
                t = t[len(lead.group(0)):]
            if trail and t:
                w["x1"] -= int(cw * len(trail.group(0)))
                t = t[: -len(trail.group(0))]
            w["text"] = t
            w["junk"] = bool(lead or trail)
            if t and w["conf"] >= 55 and re.search(r"[0-9A-Za-zÀ-ÿ]", t) and w["x1"] > w["x0"]:
                good.append(w)
        if not good:
            continue
        mh = sorted(w["y1"] - w["y0"] for w in good)[len(good) // 2]
        # Wörter mit Rahmenresten sind oft nach oben gestreckt (Linienrest über dem Wort): Box von oben kürzen
        for w in good:
            if w["junk"] and (w["y1"] - w["y0"]) > mh * 1.25:
                w["y0"] = w["y1"] - int(mh * 1.05)
        # Zeilen geometrisch bilden: gleiche Höhe (Mittelpunkt) = gleiche Zeile
        good.sort(key=lambda w: (w["y0"] + w["y1"]) / 2)
        rows = []
        for w in good:
            cy = (w["y0"] + w["y1"]) / 2
            for r in rows:
                if abs(cy - r["cy"]) < max(mh, w["y1"] - w["y0"]) * 0.45:
                    r["ws"].append(w)
                    r["cy"] = sum((x["y0"] + x["y1"]) / 2 for x in r["ws"]) / len(r["ws"])
                    break
            else:
                rows.append({"cy": cy, "ws": [w]})
        segs = []
        for r in rows:
            ws = sorted(r["ws"], key=lambda w: w["x0"])
            h = sorted(w["y1"] - w["y0"] for w in ws)[len(ws) // 2]
            cur = [ws[0]]
            for w in ws[1:]:
                if w["x0"] - cur[-1]["x1"] > max(h * 1.6, 12):
                    segs.append((None, cur))
                    cur = [w]
                else:
                    cur.append(w)
            segs.append((None, cur))
        units = []
        for key, ws in segs:
            text = " ".join(w["text"] for w in ws)
            letters = len(re.findall(r"[A-Za-zÀ-ÿ]", text))
            if letters < 3 or sum(w["conf"] for w in ws) / len(ws) < 65:
                continue  # Zahlen, Kürzel, unsichere Stellen: Bild bleibt unverändert
            ys0 = sorted(w["y0"] for w in ws)
            ys1 = sorted(w["y1"] for w in ws)
            box = [min(w["x0"] for w in ws), ys0[len(ys0) // 2], max(w["x1"] for w in ws), ys1[len(ys1) // 2]]
            # Höhe: höchstes Wort der Zeile (Ober- bis Unterlänge) – nicht die Gesamtbox, die bei schiefen Fotos wächst
            hs = sorted(_ink_height(clean, w) for w in ws)
            units.append({"key": key, "box": box, "text": text, "h": hs[-1] if len(hs) < 3 else hs[-2], "n": len(ws), "ws": ws})
        units.sort(key=lambda u: (u["box"][1], u["box"][0]))
        # 3) Fließtext: Zeile läuft bis (fast) zum rechten Rand → mit der nächsten Zeile verbinden
        right = max(u["box"][2] for u in units) if units else 0
        merged = []
        for u in units:
            if merged:
                m = merged[-1]
                last = m["lines"][-1]
                same_col = abs(u["box"][0] - m["lines"][0][0]) < u["h"] * 1.2
                close = 0 <= u["box"][1] - last[3] < u["h"] * 0.9
                full = last[2] > right - u["h"] * 3
                if same_col and close and full and abs(u["h"] - m["h"]) < m["h"] * 0.3:
                    m["lines"].append(u["box"])
                    m["hs"].append(u["h"])
                    m["text"] += " " + u["text"]
                    m["ws"] += u["ws"]
                    continue
            merged.append({"key": u["key"], "lines": [u["box"]], "text": u["text"], "h": u["h"], "hs": [u["h"]], "ws": list(u["ws"])})
        page_mid = pix.width / 2
        outdir = os.path.dirname(os.path.abspath(out_path))
        erased = img.copy()  # Seitenbild, in dem nur die erkannten Schriftpixel mit Papierfarbe übermalt sind
        erase_name = f"scanerase_{pno}.jpg"
        hruns, vruns = [], []  # für die Erkennung „mit/ohne Serifen“
        for ui, m in enumerate(merged):
            x0 = min(b[0] for b in m["lines"]); y0 = min(b[1] for b in m["lines"])
            x1 = max(b[2] for b in m["lines"]); y1 = max(b[3] for b in m["lines"])
            patch = gray[max(0, y0):y1, max(0, x0):x1]
            rgbp = img[max(0, y0):y1, max(0, x0):x1].reshape(-1, 3)
            if patch.size == 0:
                continue
            light = rgbp[patch.reshape(-1) >= np.percentile(patch, 70)]
            dark = rgbp[patch.reshape(-1) <= np.percentile(patch, 8)]
            paper = (light.mean(axis=0) / 255).tolist() if len(light) else [1, 1, 1]
            ink = dark.mean(axis=0) if len(dark) else np.array([20, 20, 20])
            ink = np.clip(ink * 0.85, 0, 255)  # Kanten sind heller als der Strich selbst
            density = float((patch < 128).mean())
            # Strichstärke: mittlere Länge waagerechter Tintenläufe im Verhältnis zur Zeilenhöhe → fett?
            cb = clean[max(0, y0):y1, max(0, x0):x1] < 128
            runs = []
            for row in cb[:: max(1, cb.shape[0] // 12)]:
                d = np.diff(np.concatenate([[0], row.astype(np.int8), [0]]))
                st, en = np.where(d == 1)[0], np.where(d == -1)[0]
                runs.extend((en - st).tolist())
            stroke = (sorted(runs)[len(runs) // 2] / max(1, sorted(m["hs"])[len(m["hs"]) // 2])) if runs else 0
            # Abdeckung: Ausschnitt des Fotos, in dem NUR die Schriftpixel (ohne Linien) mit Papierfarbe übermalt sind
            pad = 3
            px0, py0, px1, py1 = max(0, x0 - pad), max(0, y0 - pad), min(pix.width, x1 + pad), min(pix.height, y1 + pad)
            # Patch etwas höher als die Zeile: Ober-/Unterlängen ragen über die Median-Box hinaus
            ext = int((y1 - y0) * 0.22)
            py0, py1 = max(0, y0 - ext), min(pix.height, y1 + ext)
            paper_l = float(np.mean(paper)) * 255
            # OCR-Kästen sind oft etwas zu niedrig: Buchstaben, die aus dem Kasten ragen, über die Tinte verfolgen
            grow = int((y1 - y0) * 0.6)
            gy0, gy1 = max(0, y0 - grow), min(pix.height, y1 + grow)
            inkg = clean[gy0:gy1, px0:px1] < paper_l - 28
            # nicht über eine Tabellenlinie hinweg in die Nachbarzeile wachsen (die könnte unerkannt sein)
            Wg = max(200, (px1 - px0) // 2)
            barrier = (gray[gy0:gy1, max(0, px0 - Wg):min(pix.width, px1 + Wg)] < paper_l - 28).mean(axis=1) > 0.5
            inkg[barrier] = False
            # Tinte anderer Zeilen gehört nicht zu dieser Zeile (Unterlänge der Zeile darüber, Unterstreichung …)
            mcy = (y0 + y1) / 2
            for other in merged:
                if other is m:
                    continue
                for ob in other["lines"]:
                    if ob[2] <= px0 or ob[0] >= px1 or ob[3] <= gy0 or ob[1] >= gy1:
                        continue
                    ocy = (ob[1] + ob[3]) / 2
                    mid = (mcy + ocy) / 2
                    r0, r1 = (ob[1] - 4, min(ob[3] + 4, mid)) if ocy < mcy else (max(ob[1] - 4, mid), ob[3] + 4)
                    r0, r1 = int(max(gy0, r0)) - gy0, int(min(gy1, r1)) - gy0
                    if r1 > r0:
                        inkg[r0:r1, max(0, ob[0] - px0):max(0, ob[2] - px0)] = False
            reach_m = np.zeros_like(inkg)
            reach_m[py0 - gy0:py1 - gy0] = inkg[py0 - gy0:py1 - gy0]
            for _ in range(grow):
                nxt = reach_m.copy()
                nxt[1:] |= reach_m[:-1]
                nxt[:-1] |= reach_m[1:]
                nxt[:, 1:] |= reach_m[:, :-1]
                nxt[:, :-1] |= reach_m[:, 1:]
                nxt &= inkg
                if (nxt == reach_m).all():
                    break
                reach_m = nxt
            rows_any = np.where(reach_m.any(axis=1))[0]
            if len(rows_any):
                py0, py1 = gy0 + rows_any.min(), gy0 + rows_any.max() + 1
            txt = reach_m[py0 - gy0:py1 - gy0]
            dil = txt.copy()
            for _ in range(3):  # Kantenpixel (Kantenglättung) mitnehmen
                d2 = dil.copy()
                d2[1:] |= dil[:-1]
                d2[:-1] |= dil[1:]
                d2[:, 1:] |= dil[:, :-1]
                d2[:, :-1] |= dil[:, 1:]
                dil = d2
            # Linien schützen: Pixelzeilen/-spalten, die fast durchgehend dunkel sind, sind Tabellenrahmen (auch schief)
            darkp = clean[py0:py1, px0:px1] < paper_l - 28
            # Prüfung in einem breiteren Streifen: Linien laufen weit über den Text hinaus, Schrift nicht
            W = max(200, (px1 - px0) // 2)
            wide = gray[py0:py1, max(0, px0 - W):min(pix.width, px1 + W)] < paper_l - 28
            widec = clean[py0:py1, max(0, px0 - W):min(pix.width, px1 + W)] < paper_l - 28
            rows_line = (wide.mean(axis=1) > 0.6) & (widec.mean(axis=1) < 0.3)  # im bereinigten Bild weg = Linie
            for i in np.where(rows_line)[0]:
                dil[max(0, i - 1):i + 2, :] = False
            tall = gray[max(0, py0 - 150):min(pix.height, py1 + 150), px0:px1] < paper_l - 28
            tallc = clean[max(0, py0 - 150):min(pix.height, py1 + 150), px0:px1] < paper_l - 28
            # linksbündige Zeilen haben Buchstabenstämme genau untereinander – die bleiben im bereinigten Bild, Linien nicht
            # sehr lange senkrechte Striche (Tabellenrand, auch leicht schief) sind immer Linien
            tall2 = gray[max(0, py0 - 500):min(pix.height, py1 + 500), max(0, px0 - 3):min(pix.width, px1 + 3)] < paper_l - 28
            t2 = tall2.mean(axis=0)
            t2 = np.maximum.reduce([t2[i:i + px1 - px0] for i in range(min(7, len(t2) - (px1 - px0) + 1))])
            cols_line = (tall.mean(axis=0) > 0.7) & ((tallc.mean(axis=0) < 0.3) | (t2 > 0.8))
            for j in np.where(cols_line)[0]:
                dil[:, max(0, j - 1):j + 2] = False
            # Pixel, die die Linienentfernung als Linie erkannt hat (im Original dunkel, im bereinigten Bild weiß), bleiben
            rule = (gray[py0:py1, px0:px1] < paper_l - 28) & (clean[py0:py1, px0:px1] >= 250)
            # Nur Linien schützen, die über den Text hinausgehen (Tabellenrahmen). Eine Unterstreichung endet mit
            # dem Text – sie wird mit radiert, denn die Übersetzung wird neu unterstrichen.
            L0, R0 = max(0, px0 - W), min(pix.width, px1 + W)
            rule_all = rule.copy()
            for i in np.where(rule.any(axis=1))[0]:
                # die Linie in dieser Pixelzeile nach links und rechts verfolgen (kleine Lücken erlaubt)
                rowd = (gray[max(0, py0 + i - 1):py0 + i + 2, L0:R0] < paper_l - 28).any(axis=0)
                cols = np.where(rule[i])[0] + (px0 - L0)
                lo, hi = cols.min(), cols.max()
                gap = 0
                while lo > 0 and gap <= 4:
                    lo -= 1
                    gap = 0 if rowd[lo] else gap + 1
                gap = 0
                while hi < len(rowd) - 1 and gap <= 4:
                    hi += 1
                    gap = 0 if rowd[hi] else gap + 1
                # Ein Tabellenrahmen läuft deutlich weiter (> 1 Zeilenhöhe); ein senkrechter Rand direkt neben dem
                # Text verlängert den Lauf nur um ein paar Pixel – das zählt nicht als Linie
                reach = max(30, y1 - y0)
                if lo + L0 > px0 - reach and hi + L0 < px1 + reach:
                    rule[i] = False  # endet mit dem Text → Unterstreichung, wird mit radiert
            # freigegebene Unterstreichungen ausdrücklich mit radieren (im bereinigten Bild fehlen sie)
            und = rule_all & ~rule
            und2 = und.copy()
            und2[1:] |= und[:-1]
            und2[:-1] |= und[1:]
            dil |= und2
            rule2 = rule.copy()
            rule2[1:] |= rule[:-1]
            rule2[:-1] |= rule[1:]
            dil &= ~rule2
            # nicht in fremde Zeilen hineinradieren
            for other in merged:
                if other is m:
                    continue
                for ob in other["lines"]:
                    ox0, oy0, ox1, oy1 = ob[0] - px0, ob[1] - py0, ob[2] - px0, ob[3] - py0
                    if ox1 > 0 and oy1 > 0 and ox0 < dil.shape[1] and oy0 < dil.shape[0]:
                        # Überlappen sich die Kästen, gehört jede Pixelzeile der Zeile, deren Mitte näher liegt
                        # (sonst bleiben Oberlängen dieser Zeile stehen, weil der Kasten darüber zu tief reicht)
                        mc, oc = (y0 + y1) / 2 - py0, (oy0 + oy1) / 2
                        mid = int((mc + oc) / 2)
                        r0, r1 = (oy0, min(oy1, mid)) if oc < mc else (max(oy0, mid), oy1)
                        if r1 > r0:
                            dil[max(0, r0):max(0, r1), max(0, ox0):max(0, ox1)] = False
            erased[py0:py1, px0:px1][dil] = (np.array(paper) * 255).astype(np.uint8)
            # Strichformen sammeln: waagerechte Läufe = Breite senkrechter Striche, senkrechte = Dicke waagerechter
            tb = clean[y0:y1, x0:x1] < 128
            for row in tb[:: max(1, tb.shape[0] // 8)]:
                d = np.diff(np.concatenate([[0], row.astype(np.int8), [0]]))
                hruns.extend((np.where(d == -1)[0] - np.where(d == 1)[0]).tolist())
            for col in tb.T[:: max(1, tb.shape[1] // 40)]:
                d = np.diff(np.concatenate([[0], col.astype(np.int8), [0]]))
                vr = (np.where(d == -1)[0] - np.where(d == 1)[0])
                vruns.extend(vr[vr < (y1 - y0) * 0.3].tolist())
            size = sorted(m["hs"])[len(m["hs"]) // 2] * k * 0.95
            align = "left"
            if len(m["lines"]) == 1 and abs((x0 + x1) / 2 - page_mid) < m["h"] * 1.5 and x0 > pix.width * 0.12:
                align = "center"
            blocks.append({
                "page": pno, "bbox": [round(x0 * k, 2), round(y0 * k, 2), round(x1 * k, 2), round(y1 * k, 2)],
                "text": m["text"], "markup": html.escape(m["text"], quote=False), "size": round(size, 1),
                "color": "#%02x%02x%02x" % tuple(int(c) for c in ink), "font": "Helvetica", "bold": False, "italic": False,
                "underline": False, "strike": False, "serif": False, "mono": False, "align": align, "single": len(m["lines"]) == 1,
                "decos": [], "palette": {}, "scanned": True, "paper": paper, "density": density, "stroke": round(stroke, 3), "room": round(m["h"] * k * 0.2, 2),
                "erase": erase_name, "zoom": zoom, "vpad": round(max(ext, y0 - py0, py1 - y1) * k, 2), "base": base_name,
                "words": [[w["text"], round(w["x0"] * k, 2), round(w["y0"] * k, 2), round(w["x1"] * k, 2), round(w["y1"] * k, 2)] for w in sorted(m["ws"], key=lambda w: (w["y0"] // max(1, m["h"]), w["x0"]))],
            })
        Image.fromarray(erased).save(os.path.join(outdir, erase_name), quality=92)
        # „fett“: deutlich mehr Tinte pro Fläche als der Durchschnitt der Seite
        page_units = [b for b in blocks if b["page"] == pno]
        # Serifenschrift (Times & Co.): waagerechte Striche deutlich dünner als senkrechte
        if page_units and len(hruns) > 50 and len(vruns) > 50:
            serif = (sorted(vruns)[len(vruns) // 2] / max(1, sorted(hruns)[len(hruns) // 2])) < 0.75
            for b in page_units:
                b["serif"] = serif
                b["font"] = "Times" if serif else "Helvetica"
        # Fließtext und Tabellen haben in echten Dokumenten eine einheitliche Größe: nahe am Median → Median
        if page_units:
            body = sorted(b["size"] for b in page_units)[len(page_units) // 2]
            for b in page_units:
                if body * 0.6 <= b["size"] <= body * 1.45:
                    b["size"] = round(body, 1)
        if page_units:
            med = sorted(b["density"] for b in page_units)[len(page_units) // 2]
            for b in page_units:
                b["bold"] = b["stroke"] > 0.145
            for sz in set(b["size"] for b in page_units):
                grp = [b for b in page_units if b["size"] == sz]
                if len(grp) >= 4:
                    maj = sum(b["bold"] for b in grp) * 2 > len(grp)
                    for b in grp:
                        b["bold"] = maj
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"blocks": blocks, "pageCount": doc.page_count, "maxPages": MAX_TRANSLATE_PAGES}, fh, ensure_ascii=False)


# ---------------------------------------------------------------------------- Schriften für die Übersetzung
def _fc_match(pattern):
    try:
        out = subprocess.run(["fc-match", "-f", "%{file}", pattern], capture_output=True, text=True, timeout=10).stdout.strip()
        return out if out and os.path.exists(out) else None
    except Exception:
        return None


def _covers(buf, chars):
    try:
        f = pymupdf.Font(fontbuffer=buf)
        return all(f.has_glyph(ord(c)) for c in chars)
    except Exception:
        return False


class Fonts:
    """Wählt je Schriftfamilie und Schnitt (normal/fett/kursiv) eine Schriftdatei:
    1. die im PDF eingebettete Schrift – wenn sie alle Zeichen der Übersetzung enthält (oft nur Teilmengen!),
    2. sonst eine metrisch gleiche Schrift vom Server (Arial → Liberation Sans, Calibri → Carlito, …)."""

    VARIANTS = {(False, False): "", (True, False): ":weight=200", (False, True): ":slant=100", (True, True): ":weight=200:slant=100"}

    def __init__(self, doc):
        self.doc = doc
        self.embedded = {}  # (Familie, fett, kursiv) → xref
        for pno in range(min(doc.page_count, MAX_TRANSLATE_PAGES)):
            for xref, ext, _type, basefont, *_ in doc.get_page_fonts(pno):
                if ext not in ("ttf", "otf", "cff"):
                    continue
                name = SUBSET.sub("", basefont)
                key = (_family(name), bool(re.search(r"bold|black|heavy|semibold|demi", name, re.I)), bool(re.search(r"italic|oblique", name, re.I)))
                self.embedded.setdefault(key, xref)
        self.archive = pymupdf.Archive()
        self.css = []
        self.families = {}

    def family_for(self, block, chars):
        fam = _family(block.get("font"))
        generic = "monospace" if block.get("mono") else ("serif" if block.get("serif") else "sans-serif")
        key = (fam, generic)
        if key in self.families:
            return self.families[key]
        css_name = f"F{len(self.families) + 1}"
        for (bold, italic), suffix in self.VARIANTS.items():
            buf, ext = None, "ttf"
            xref = self.embedded.get((fam, bold, italic))
            if xref:
                try:
                    _n, ext, _t, content = self.doc.extract_font(xref)
                    if content and _covers(content, chars):
                        buf = content
                except Exception:
                    buf = None
            if buf is None:
                path = _fc_match(f"{fam},{generic}{suffix}") or _fc_match(f"{generic}{suffix}")
                if not path:
                    continue
                with open(path, "rb") as fh:
                    content = fh.read()
                if not _covers(content, chars):
                    path = _fc_match(f"DejaVu {'Serif' if generic == 'serif' else 'Sans'}{suffix}")
                    if not path:
                        continue
                    with open(path, "rb") as fh:
                        content = fh.read()
                buf, ext = content, os.path.splitext(path)[1].lstrip(".") or "ttf"
            fname = f"{css_name}-{int(bold)}{int(italic)}.{ext}"
            self.archive.add(buf, fname)
            self.css.append(f"@font-face {{ font-family: {css_name}; src: url({fname}); font-weight: {'bold' if bold else 'normal'}; font-style: {'italic' if italic else 'normal'}; }}")
        self.families[key] = f"{css_name}, {generic}"
        return self.families[key]


def _paper_color(pix, page, rect):
    """Median-Farbe am Rand eines Textbereichs im Scan – damit die Abdeckung wie das Papier aussieht."""
    sx, sy = pix.width / page.rect.width, pix.height / page.rect.height
    r = rect + (-3, -3, 3, 3)
    pts = []
    for i in range(12):
        x = r.x0 + (r.x1 - r.x0) * i / 11
        y = r.y0 + (r.y1 - r.y0) * i / 11
        pts += [(x, r.y0), (x, r.y1), (r.x0, y), (r.x1, y)]
    cols = []
    for x, y in pts:
        px, py = int(x * sx), int(y * sy)
        if 0 <= px < pix.width and 0 <= py < pix.height:
            cols.append(pix.pixel(px, py)[:3])
    if not cols:
        return (1, 1, 1)
    med = [sorted(c[k] for c in cols)[len(cols) // 2] / 255 for k in range(3)]
    return tuple(med)


ALLOWED = re.compile(r"&lt;(/?)([bius]|c\d{1,2})&gt;")


def _html(translation, palette=None):
    """Übersetzung sicher als HTML: alles maskieren, nur <b> <i> <u> <s> wieder erlauben – und zwar ausbalanciert:
    Ein vergessenes </u> der KI darf nicht den ganzen Rest unterstreichen, ein loses </b> wird ignoriert."""
    t = html.escape(html.unescape(translation), quote=False)
    out, pos, open_tags = [], 0, []
    for m in ALLOWED.finditer(t):
        out.append(t[pos:m.start()])
        pos = m.end()
        closing, tag = m.group(1) == "/", m.group(2)
        if not closing:
            if tag.startswith("c") and tag not in (palette or {}):
                continue  # unbekannte Farbe: Tag ignorieren
            if tag not in open_tags:
                open_tags.append(tag)
                out.append(f"<{tag}>")
        elif tag in open_tags:
            # innere Tags schließen, den gesuchten schließen, innere wieder öffnen
            idx = open_tags.index(tag)
            inner = open_tags[idx + 1:]
            out.append("".join(f"</{x}>" for x in reversed(inner)) + f"</{tag}>" + "".join(f"<{x}>" for x in inner))
            open_tags.pop(idx)
    out.append(t[pos:])
    out.append("".join(f"</{x}>" for x in reversed(open_tags)))
    res = "".join(out)
    # Farb-Tags in echte Farben umsetzen
    for tag, col in (palette or {}).items():
        res = res.replace(f"<{tag}>", f'<span style="color:{col}">').replace(f"</{tag}>", "</span>")
    return res


def _nw(t):
    """Vergleichsform eines Textes: ohne Tags, Satzzeichen und Groß/Klein."""
    return re.sub(r"[\W_]+", "", html.unescape(re.sub(r"<[^>]*>", "", t or ""))).lower()


def _plan_split(b, words):
    """Zeile um Eigennamen herum aufteilen: Die KI hat Namen, Firmen, Orte usw. mit <k>…</k> markiert.
    Diese Wörter bleiben im Original stehen (Schrift bzw. Bildpunkte), nur die Stücke dazwischen werden
    gelöscht und an derselben Stelle übersetzt eingesetzt. Ergebnis: (Lösch-Rechtecke, [(Text, Rechteck)])
    oder None, wenn das nicht sauber geht (dann wird die ganze Zeile neu gesetzt)."""
    t = b.get("translation") or ""
    if "<k>" not in t or not b.get("single") or not words:
        return None
    parts = re.split(r"<k>(.*?)</k>", t, flags=re.S)
    texts, keeps = parts[0::2], parts[1::2]
    spans, pos = [], 0
    for K in keeps:  # gemerkte Wörter in derselben Reihenfolge im Original suchen
        target = _nw(K)
        if not target:
            return None
        found = None
        for i in range(pos, len(words)):
            acc = ""
            for j in range(i, min(len(words), i + 12)):
                acc += _nw(words[j][0])
                if acc == target:
                    found = (i, j)
                    break
                if not target.startswith(acc):
                    break
            if found:
                break
        if not found:
            return None
        spans.append(found)
        pos = found[1] + 1
    size = b["size"]
    box = pymupdf.Rect(b["bbox"])
    right_room = (b.get("side") or [0, 0])[1]
    krects = [pymupdf.Rect(min(w[1] for w in words[i:j + 1]), box.y0, max(w[3] for w in words[i:j + 1]), box.y1) for i, j in spans]
    gaps = [words[: spans[0][0]]] + [words[spans[k - 1][1] + 1 : spans[k][0]] for k in range(1, len(spans))] + [words[spans[-1][1] + 1 :]]
    erase, pieces = [], []
    for i, piece in enumerate(texts):
        piece = piece.strip()
        if i > 0:  # Satzzeichen, das schon am gemerkten Wort hängt („Kinshasa,“), nicht doppeln
            last = words[spans[i - 1][1]][0][-1:]
            if last and not last.isalnum() and piece.startswith(last):
                piece = piece[1:].strip()
        left = krects[i - 1].x1 + size * 0.28 if i > 0 else box.x0
        right = krects[i].x0 - size * 0.28 if i < len(krects) else box.x1 + right_room + 2
        if _nw(piece) and right - left < size * 1.2:
            return None  # kein Platz für das Stück
        for w in gaps[i]:
            erase.append(pymupdf.Rect(w[1], w[2], w[3], w[4]))
        if piece:
            pieces.append((piece, pymupdf.Rect(left, box.y0, right, box.y1 + b.get("room", size * 0.3))))
        elif not gaps[i]:
            continue
    return erase, pieces, krects


class _Eraser:
    """Bei Scans: Ausschnitte aus dem „radierten“ Seitenbild (nur Schriftpixel entfernt) über das Original legen."""

    def __init__(self, base_dir):
        self.base_dir, self.cache = base_dir, {}

    def put(self, page, b, rect):
        from PIL import Image
        import io
        path = os.path.join(self.base_dir, b["erase"])
        if path not in self.cache:
            self.cache[path] = Image.open(path).convert("RGB")
        im, z = self.cache[path], b["zoom"]
        r = rect & page.rect
        box = (int(r.x0 * z), int(r.y0 * z), int(r.x1 * z) + 1, int(r.y1 * z) + 1)
        if box[2] <= box[0] or box[3] <= box[1]:
            return
        buf = io.BytesIO()
        im.crop(box).save(buf, "PNG")
        page.insert_image(pymupdf.Rect(box[0] / z, box[1] / z, box[2] / z, box[3] / z), stream=buf.getvalue())


def cmd_apply(in_path, blocks_path, out_path):
    doc = open_pdf(in_path)
    with open(blocks_path, encoding="utf-8") as fh:
        blocks = json.load(fh)["blocks"]
    by_page = {}
    for b in blocks:
        # Übersetzung gleich Original (Namen, Zahlen, Stempeltext)? Dann bleibt die Stelle unangetastet.
        if b.get("translation") and _nw(b["translation"]) == _nw(b.get("text")):
            b["translation"] = ""
    for b in blocks:
        if b.get("translation"):
            by_page.setdefault(b["page"], []).append(b)
    fonts = Fonts(doc)
    # Alle Zeichen je Schriftfamilie sammeln, damit die gewählte Schrift sie sicher enthält
    chars = {}
    for b in blocks:
        if b.get("translation"):
            key = (_family(b.get("font")), b.get("mono"), b.get("serif"))
            chars.setdefault(key, set()).update(c for c in re.sub(r"<[^>]*>", "", html.unescape(b["translation"])) if not c.isspace())
    eraser = _Eraser(os.path.dirname(os.path.abspath(blocks_path)))
    for pno, items in by_page.items():
        page = doc[pno]
        # Zeilen, die NICHT neu geschrieben werden (Zahlen, Namen, unverändert) – deren Schrift darf nicht verschwinden
        keep_ids = {id(o) for o in items}
        page_blocks = [o for o in blocks if o["page"] == pno and id(o) not in keep_ids]
        # 0) Gerade gezogener Scan: das begradigte Seitenbild liegt über dem Original
        base = next((b.get("base") for b in items if b.get("base")), None)
        if base:
            page.insert_image(page.rect, filename=os.path.join(eraser.base_dir, base))
        # 1) Aufteilung um Eigennamen planen (Wörter vor dem Löschen erfassen)
        pdf_words = None
        for b in items:
            if b.get("scanned"):
                words = [tuple(w) for w in b.get("words", [])]
            else:
                if pdf_words is None:
                    pdf_words = page.get_text("words")
                bb = pymupdf.Rect(b["bbox"]) + (-1, -1, 1, 1)
                words = sorted(((w[4], w[0], w[1], w[2], w[3]) for w in pdf_words if bb.contains(pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2))), key=lambda w: (round(w[2]), w[1]))
            b["_split"] = _plan_split(b, words)
            if not b["_split"]:
                b["translation"] = re.sub(r"</?k>", "", b["translation"])
        # 2) Originaltext entfernen (nur Text – Bilder, Linien und Hintergründe bleiben).
        #    Scans: nur die Schriftpixel werden mit dem „radierten“ Seitenbild überdeckt.
        pix = None
        redacted = False
        for b in items:
            rects = b["_split"][0] if b["_split"] else [pymupdf.Rect(b["bbox"])]
            if b.get("scanned") and b.get("erase"):
                vp = b.get("vpad", 0)
                others = [pymupdf.Rect(o["bbox"]) for o in page_blocks]
                # stehen bleibende Namen (<k>) aller Zeilen der Seite schützen
                others += [kr for o in items if o.get("_split") for kr in o["_split"][2] if o is not b]
                for r in rects:
                    rr = r + (-2 / b["zoom"] * 3, -vp, 2 / b["zoom"] * 3, vp)
                    # nicht in benachbarte Zeilen hineinreichen (deren Schrift ist im radierten Bild ebenfalls weg)
                    for o in others:
                        if min(o.x1, rr.x1) - max(o.x0, rr.x0) <= 0:
                            continue
                        oc, rc = (o.y0 + o.y1) / 2, (r.y0 + r.y1) / 2
                        if oc > rc and o.y0 < rr.y1:  # unveränderte Zeile darunter
                            rr.y1 = max(rc, o.y0)
                        if oc < rc and o.y1 > rr.y0:  # unveränderte Zeile darüber
                            rr.y0 = min(rc, o.y1)
                    eraser.put(page, b, rr)
                continue
            fill = False
            if b.get("scanned"):
                if pix is None:
                    pix = page.get_pixmap(dpi=50)
                fill = tuple(b["paper"]) if b.get("paper") else _paper_color(pix, page, pymupdf.Rect(b["bbox"]))
            pad = b["size"] * 0.12 if fill else 0
            for r in rects:
                page.add_redact_annot(r + (-pad, -pad, pad, pad), fill=fill, cross_out=False)
                redacted = True
        if redacted:
            page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE, graphics=pymupdf.PDF_REDACT_LINE_ART_NONE)
        # 3) Unter-/Durchstreichungen entfernen – sie werden mit dem neuen Text neu gezeichnet
        decos = [r for b in items if not b["_split"] for r in b.get("decos", [])]
        if decos:
            for r in decos:
                page.add_redact_annot(pymupdf.Rect(r) + (-0.5, -0.5, 0.5, 0.5), fill=False, cross_out=False)
            page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE, graphics=pymupdf.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED, text=pymupdf.PDF_REDACT_TEXT_NONE)
        # 4) Übersetzung einsetzen; zu lange Texte werden verkleinert
        for b in items:
            family = fonts.family_for(b, chars.get((_family(b.get("font")), b.get("mono"), b.get("serif")), set()))
            deco = " ".join(x for x, on in (("underline", b.get("underline")), ("line-through", b.get("strike"))) if on) or "none"

            def style(align):
                return (
                    f"font-family: {family}; font-size: {b['size']}px; color: {b.get('color', '#000000')}; text-align: {align};"
                    f" font-weight: {'bold' if b.get('bold') else 'normal'}; font-style: {'italic' if b.get('italic') else 'normal'};"
                    f" text-decoration: {deco}; line-height: 1.15;"
                )

            if b["_split"]:
                for piece, r in b["_split"][1]:
                    r = pymupdf.Rect(r)
                    if r.width < 2 or r.height < 2 or not piece.strip():
                        continue  # leeres oder winziges Stück (z. B. nur Leerzeichen zwischen zwei Namen)
                    try:
                        page.insert_htmlbox(r, f'<div style="{style("left")}">{_html(piece, b.get("palette"))}</div>', css="\n".join(fonts.css), archive=fonts.archive)
                    except (OverflowError, ValueError):
                        pass
                continue
            rect = pymupdf.Rect(b["bbox"])
            rect.x1 += 2
            rect.y1 += b.get("room", max(1.0, b["size"] * 0.3))
            # einzelne Zeilen (Überschrift, Tabellenzelle): erst seitlich Platz nutzen, passend zur Ausrichtung
            left, right = b.get("side", [0, 0])
            align = b.get("align", "left")
            if align == "center":
                rect.x0 -= min(left, right)
                rect.x1 += min(left, right)
            elif align == "right":
                rect.x0 -= left
            else:
                rect.x1 += right

            def flat_lines():
                # alle waagerechten Linienstücke der Seite (MuPDF fasst Unterstreichungen zu einem Pfad zusammen)
                out = []
                for d in page.get_drawings():
                    for item in d["items"]:
                        if item[0] == "l" and abs(item[1].y - item[2].y) < 0.3:
                            out.append((round(item[1].x, 1), round(item[1].y, 1), round(item[2].x, 1), round(item[2].y, 1), d.get("width") or 0.7))
                        elif item[0] == "re" and item[1].height <= 2.5:
                            r = item[1]
                            out.append((round(r.x0, 1), round(r.y0, 1), round(r.x1, 1), round(r.y1, 1), -1))
                return out

            before = set(flat_lines()) if b.get("deco_color") else None
            page.insert_htmlbox(rect, f'<div style="{style(align)}">{_html(b["translation"], b.get("palette"))}</div>', css="\n".join(fonts.css), archive=fonts.archive)
            if before is not None:
                # Die neue Unterstreichung hat die Textfarbe – in der Originalfarbe exakt darüber zeichnen
                col = tuple(int(b["deco_color"][i:i + 2], 16) / 255 for i in (1, 3, 5))
                for x0, y0, x1, y1, w in flat_lines():
                    if (x0, y0, x1, y1, w) in before or not rect.intersects(pymupdf.Rect(min(x0, x1), y0 - 1, max(x0, x1), y1 + 1)):
                        continue
                    if w < 0:
                        page.draw_rect(pymupdf.Rect(x0, y0, x1, y1), color=None, fill=col, width=0)
                    else:
                        page.draw_line((x0, y0), (x1, y1), color=col, width=w + 0.05)
    # Eingebettete Schriften auf die verwendeten Zeichen verkleinern – sonst wird aus 30 KB schnell mehrere MB
    try:
        doc.subset_fonts()
    except Exception:
        pass
    doc.save(out_path, garbage=4, deflate=True, deflate_fonts=True)


def cmd_report(html_path, title, out_path):
    with open(html_path, encoding="utf-8") as fh:
        body = fh.read()
    css = """
      * { font-family: sans-serif; color: #16213d; font-size: 11pt; line-height: 1.45; }
      h1 { font-size: 18pt; margin: 0 0 4pt 0; }
      .src { font-size: 9pt; color: #6b7389; margin: 0 0 16pt 0; }
      h2 { font-size: 13pt; margin: 14pt 0 4pt 0; color: #2b4bdb; }
      h3 { font-size: 11.5pt; margin: 10pt 0 3pt 0; }
      p { margin: 0 0 6pt 0; }
      li { margin: 0 0 3pt 0; }
      .note { font-size: 8.5pt; color: #6b7389; margin-top: 18pt; }
    """
    full = (
        f"<h1>Zusammenfassung</h1><p class='src'>{html.escape(title)}</p>{body}"
        "<p class='note'>Automatisch mit KI erstellt – wichtige Angaben bitte im Originaldokument prüfen.</p>"
    )
    story = pymupdf.Story(html=full, user_css=css)
    writer = pymupdf.DocumentWriter(out_path)
    mediabox = pymupdf.paper_rect("a4")
    where = mediabox + (56, 56, -56, -56)
    more = 1
    while more:
        dev = writer.begin_page(mediabox)
        more, _ = story.place(where)
        story.draw(dev)
        writer.end_page()
    writer.close()


def main():
    cmd = sys.argv[1]
    if cmd == "text":
        cmd_text(*sys.argv[2:4])
    elif cmd == "blocks":
        cmd_blocks(*sys.argv[2:5])
    elif cmd == "scanblocks":
        cmd_scanblocks(*sys.argv[2:5])
    elif cmd == "apply":
        cmd_apply(*sys.argv[2:5])
    elif cmd == "report":
        cmd_report(*sys.argv[2:5])
    else:
        print("unbekannter Befehl", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
