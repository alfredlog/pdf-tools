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

MAX_TEXT_PAGES = 100000000
MAX_TRANSLATE_PAGES = 40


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


def _along(mask, axis, L, fill=0.92):
    """Pixel, die zu einem Lauf von mindestens L (92 % gefüllt) entlang der Achse gehören – also zu einer Linie."""
    import numpy as np
    n = mask.shape[axis]
    if n <= L:
        return np.zeros_like(mask)
    cs = np.concatenate([np.zeros_like(mask.take([0], axis=axis), dtype=np.int32), np.cumsum(mask, axis=axis, dtype=np.int32)], axis=axis)
    full = (cs.take(range(L, n + 1), axis=axis) - cs.take(range(0, n - L + 1), axis=axis)) >= L * fill
    cf = np.concatenate([np.zeros_like(full.take([0], axis=axis), dtype=np.int32), np.cumsum(full, axis=axis, dtype=np.int32)], axis=axis)
    idx = np.arange(n)
    lo, hi = np.clip(idx - L + 1, 0, full.shape[axis]), np.clip(idx + 1, 0, full.shape[axis])
    return ((cf.take(hi, axis=axis) - cf.take(lo, axis=axis)) > 0) & mask


def _remove_rules(gray):
    """Lange waagerechte und senkrechte Linien (Tabellenrahmen, Unterstreichungen) aus dem Bild entfernen.
    Tesseract übersieht sonst ganze Tabellenzeilen und misst die Wörter samt Rahmen (zu hohe Boxen)."""
    import numpy as np
    dark = gray < 150
    L = max(40, gray.shape[1] // 25)
    m = _along(dark, 1, L) | _along(dark, 0, L)
    m2 = m.copy()
    m2[1:] |= m[:-1]
    m2[:-1] |= m[1:]
    m2[:, 1:] |= m[:, :-1]
    m2[:, :-1] |= m[:, 1:]
    out = gray.copy()
    out[m2] = 255
    return out


def _em_factor(text):
    """Anteil der Schriftgröße, den die Tinte eines Worts in der Höhe einnimmt:
    mit Unterlängen/Klammern ≈ 0,93 · Größe, mit Großbuchstaben/Oberlängen ≈ 0,71, nur Kleinbuchstaben ≈ 0,5."""
    if re.search(r"[gjpqyçQ()\[\]{}|;,]", text):
        return 0.93
    if re.search(r"[A-ZÀ-Þbdfhklt0-9'’!?/%àâáäéèêëîïíìôóòöûúùüÿ]", text):
        return 0.71
    return 0.5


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


def _clean_rgb(img):
    """Seite „wie aus der Scanner-App“: Hintergrund je Farbkanal ausgleichen (Schatten, gelbliches Papier weg),
    dann Weiß- und Schwarzpunkt setzen – Papier wird überall reinweiß, Schrift kräftig. Farben (blauer Stempel) bleiben."""
    import numpy as np
    from PIL import Image, ImageFilter
    out = np.empty(img.shape, dtype=np.float32)
    for c in range(3):
        g = Image.fromarray(img[:, :, c])
        small = g.resize((max(8, g.width // 16), max(8, g.height // 16)), Image.BILINEAR).filter(ImageFilter.MaxFilter(3))
        bg = np.asarray(small.resize(g.size, Image.BILINEAR)).astype(np.float32)
        out[:, :, c] = img[:, :, c] / np.maximum(bg, 40) * 255
    out = (out - 35) / (246 - 35) * 255  # Papierrauschen → weiß, Schrift dunkler; feine graue Linien bleiben
    return np.clip(out, 0, 255).astype(np.uint8)


def _detect_lines(gray, clean=None):
    """Tabellenrahmen als gerade Linien (Pixel). Alle Linienpixel werden mit der gemeinsamen Neigung der Seite
    auf eine Achse projiziert; Häufungen ergeben die Linien (auch schief gescannte Rahmen werden durchgehend
    gerade erkannt, statt in Treppenstücke zu zerfallen). Ergebnis: [(x0, y0, x1, y1, dicke)] waagerecht/senkrecht."""
    import numpy as np
    H, W = gray.shape
    L = max(40, W // 25)
    strong = gray < 150
    faint = gray < 238

    def thin(m, axis):
        # dünne Struktur quer zur Achse: 5 Pixel darüber UND darunter (bzw. links und rechts) ist Papier
        lt = ~m
        a_ = np.zeros_like(m); b_ = np.zeros_like(m)
        if axis == 0:
            a_[5:] = lt[:-5]; b_[:-5] = lt[5:]
        else:
            a_[:, 5:] = lt[:, :-5]; b_[:, :-5] = lt[:, 5:]
        return m & a_ & b_

    # kräftige Linien wie bisher; feine, hellgraue Rasterlinien nur, wenn sie wirklich dünn sind (keine Schrift)
    # kräftige Linien (wie bisher); blasse Raster ergänzen _add_faint_vlines/_add_faint_hlines gezielt
    dark_h = strong
    dark_v = strong

    def trace(d, fill=0.92):
        """Waagerechte Linien in Maske d: Läufe je Pixelzeile (3 Zeilen dick betrachtet, damit leicht schiefe
        Linien nicht in kurze Treppenstufen zerfallen), treppenförmig verbinden, Gerade per Ausgleichsrechnung."""
        thick = d.copy()
        thick[1:] |= d[:-1]
        thick[:-1] |= d[1:]
        lm = _along(thick, 1, L, fill) & d
        runs = []
        for i in np.where(lm.sum(axis=1) >= L * 0.5)[0]:
            dd = np.diff(np.concatenate([[0], lm[i].astype(np.int8), [0]]))
            st, en = np.where(dd == 1)[0], np.where(dd == -1)[0]
            j = 0
            while j < len(st):
                a, b = st[j], en[j]
                while j + 1 < len(st) and st[j + 1] - b <= 8:
                    j += 1
                    b = en[j]
                if b - a >= 20:
                    runs.append((int(i), int(a), int(b)))
                j += 1
        groups = []
        for r, a, b in sorted(runs):
            for g in groups:
                if 0 <= r - g["last"] <= 3 and a <= g["x1"] + 10 and b >= g["x0"] - 10 and abs(r - g["yat"](a, b)) <= 4:
                    g["runs"].append((r, a, b))
                    g["last"] = r
                    g["x0"], g["x1"] = min(g["x0"], a), max(g["x1"], b)
                    break
            else:
                g = {"runs": [(r, a, b)], "last": r, "x0": a, "x1": b}
                g["yat"] = (lambda gg: (lambda a, b: max(rr for rr, aa, bb in gg["runs"] if aa <= b + 10 and bb >= a - 10) if any(aa <= b + 10 and bb >= a - 10 for rr, aa, bb in gg["runs"]) else gg["last"]))(g)
                groups.append(g)
        out = []
        for g in groups:
            if g["x1"] - g["x0"] < L * 1.5:
                continue
            xs = np.array([(a + b) / 2 for r, a, b in g["runs"]], dtype=float)
            ys = np.array([r for r, a, b in g["runs"]], dtype=float)
            wt = np.array([b - a for r, a, b in g["runs"]], dtype=float)
            if len(set(xs.tolist())) > 1:
                sl, ic = np.polyfit(xs, ys, 1, w=np.sqrt(wt))
            else:
                sl, ic = 0.0, float(np.average(ys, weights=wt))
            th = wt.sum() / max(1, g["x1"] - g["x0"])
            resid = np.abs(ys - (ic + sl * xs))
            if abs(sl) > 0.025 or np.average(resid, weights=wt) > 2.5 or th > max(16, W / 100):
                # schräg, zwei Linien vermischt oder eine graue Fläche (Schattierung) statt einer Linie
                continue  # schräg oder zwei verschiedene Linien vermischt → keine Tabellenlinie
            out.append([float(g["x0"]), float(ic + sl * g["x0"]), float(g["x1"]), float(ic + sl * g["x1"]), float(th)])
        return out

    hlines = [ln for ln in trace(dark_h) if H * 0.015 < min(ln[1], ln[3]) and max(ln[1], ln[3]) < H * 0.985]
    vlines = [[y0, x0, y1, x1, th] for x0, y0, x1, y1, th in trace(dark_v.T)]
    if len([l for l in hlines if abs(l[2] - l[0]) > W * 0.15]) < 3:
        # kaum kräftige Linien: fein gedrucktes, hellgraues Raster? Dann mit der „dünn & hell“-Maske suchen.
        # Kurze Stücke sind dabei meist Unterkanten von Schrift → nur lange waagerechte Linien zählen
        hlines = [ln for ln in trace(thin(faint, 0)) if H * 0.015 < min(ln[1], ln[3]) and max(ln[1], ln[3]) < H * 0.985 and abs(ln[2] - ln[0]) > W * 0.2]
        vlines = [[y0, x0, y1, x1, th] for x0, y0, x1, y1, th in trace(thin(faint, 1).T)]
    vlines = [ln for ln in vlines if W * 0.015 < min(ln[0], ln[2]) and max(ln[0], ln[2]) < W * 0.985]
    # Stücke derselben Linie (blasser Druck, gewelltes Papier) verbinden: Lücke bis 250 px, Versatz bis 7 px
    def merge(lines, a0, c0, a1, c1, gapmax=250):
        lines = sorted(lines, key=lambda l: l[a0])
        out = []
        for ln in lines:
            for o in out:
                if 0 <= ln[a0] - o[a1] <= gapmax and abs(ln[c0] - o[c1]) <= 7 and abs(ln[c1] - o[c0]) <= max(7, (ln[a1] - o[a0]) * 0.025):
                    o[a1], o[c1] = ln[a1], ln[c1]
                    o[4] = (o[4] + ln[4]) / 2
                    break
            else:
                out.append(list(ln))
        return out

    hlines = merge(hlines, 0, 1, 2, 3)
    vlines = merge(vlines, 1, 0, 3, 2, gapmax=90)
    # Enden an die nächste Querlinie heranziehen (saubere Ecken; kurze Lücken am Rahmen schließen)
    for _ in range(2):
        for ln in hlines:
            for e in (0, 2):
                for vl in vlines:
                    vxm = (vl[0] + vl[2]) / 2
                    if abs(ln[e] - vxm) <= 60 and min(vl[1], vl[3]) - 14 <= ln[e + 1] <= max(vl[1], vl[3]) + 14:
                        ln[e] = vxm
        for vl in vlines:
            for e in (1, 3):
                for ln in hlines:
                    hym = (ln[1] + ln[3]) / 2
                    if abs(vl[e] - hym) <= 60 and min(ln[0], ln[2]) - 14 <= vl[e - 1] <= max(ln[0], ln[2]) + 14:
                        vl[e] = hym
    # doppelt erkannte, fast deckungsgleiche Linien zu einer zusammenfassen
    def dedupe(lines, a0, c0, a1, c1):
        out = []
        for ln in sorted(lines, key=lambda l: -(l[a1] - l[a0])):
            for o in out:
                if abs((ln[c0] + ln[c1]) / 2 - (o[c0] + o[c1]) / 2) <= 14 and min(ln[a1], o[a1]) - max(ln[a0], o[a0]) > -20:
                    if ln[a0] < o[a0]:
                        o[a0], o[c0] = ln[a0], ln[c0]
                    if ln[a1] > o[a1]:
                        o[a1], o[c1] = ln[a1], ln[c1]
                    break
            else:
                out.append(ln)
        return out

    hlines = dedupe(hlines, 0, 1, 2, 3)
    vlines = dedupe(vlines, 1, 0, 3, 2)
    # Spaltenlinien, die oben/unten nur blass oder unterbrochen gedruckt sind: Ist in ihrer Spalte bis zum
    # Tabellenrand durchgehend Tinte (≥ 60 %), Linie bis dorthin verlängern
    if len(vlines) >= 2:
        vt = min(min(l[1], l[3]) for l in vlines)
        vb = max(max(l[1], l[3]) for l in vlines)
        for vl in vlines:
            xm = int((vl[0] + vl[2]) / 2)
            col = (gray[:, max(0, xm - 4):xm + 5] < 200).any(axis=1)
            t0, t1 = int(min(vl[1], vl[3])), int(max(vl[1], vl[3]))
            if t0 - vt > 20 and col[int(vt):t0].mean() >= 0.6:
                vl[1], vl[3] = vt, max(vl[1], vl[3])
            if vb - t1 > 20 and col[t1:int(vb)].mean() >= 0.6:
                vl[1], vl[3] = min(vl[1], vl[3]), vb
    # Tabellenzeilen, die im Scan nur teilweise sichtbar sind (blasser Druck), bis zum äußeren Rahmen verlängern
    for ln in hlines:
        ym = (ln[1] + ln[3]) / 2
        cover = [vl for vl in vlines if min(vl[1], vl[3]) - 14 <= ym <= max(vl[1], vl[3]) + 14]
        if len(cover) < 2:
            continue
        left = min(cover, key=lambda vl: vl[0] + vl[2])
        right = max(cover, key=lambda vl: vl[0] + vl[2])
        lx, rx = (left[0] + left[2]) / 2, (right[0] + right[2]) / 2
        if rx - lx > 0 and (ln[2] - ln[0]) >= (rx - lx) * 0.25 and lx - 20 <= ln[0] and ln[2] <= rx + 20:
            sl = (ln[3] - ln[1]) / max(1, ln[2] - ln[0])
            ln[1], ln[0] = ln[1] + sl * (lx - ln[0]), lx
            ln[3], ln[2] = ln[3] + sl * (rx - ln[2]), rx
    return hlines, vlines


def _table_cells(hlines, vlines, mh):
    """Zellen aus erkannten Tabellenlinien: zwischen benachbarten senkrechten Linien und benachbarten
    waagerechten Linien, die beide die Zelle ganz überspannen."""
    cells = []
    vs = sorted(vlines, key=lambda l: (l[0] + l[2]) / 2)
    hs = sorted(hlines, key=lambda l: (l[1] + l[3]) / 2)
    for i in range(len(vs) - 1):
        for j in range(i + 1, len(vs)):
            xl, xr = (vs[i][0] + vs[i][2]) / 2, (vs[j][0] + vs[j][2]) / 2
            if xr - xl < mh:
                continue
            ys_ok = [h for h in hs if min(h[0], h[2]) <= xl + 8 and max(h[0], h[2]) >= xr - 8]
            for a, b in zip(ys_ok, ys_ok[1:]):
                ya, yb = (a[1] + a[3]) / 2, (b[1] + b[3]) / 2
                ym = (ya + yb) / 2
                if not (mh * 0.9 <= yb - ya <= mh * 3.5):
                    continue
                if not all(min(v[1], v[3]) - 8 <= ym <= max(v[1], v[3]) + 8 for v in (vs[i], vs[j])):
                    continue
                # keine senkrechte Linie dazwischen (sonst gehört die Zelle zu einem schmaleren Paar)
                if any(xl + 4 < (v[0] + v[2]) / 2 < xr - 4 and min(v[1], v[3]) <= ym <= max(v[1], v[3]) for v in vs):
                    continue
                cells.append((xl, ya, xr, yb))
            break  # nur das nächste rechte Nachbarpaar mit Zellen
    # Zellen, in denen eine Trennlinie fehlt (doppelt so hoch wie üblich), in gleich hohe Zeilen teilen
    if cells:
        hts = sorted(c[3] - c[1] for c in cells)
        med = hts[len(hts) // 2]
        out = []
        for xl, ya, xr, yb in cells:
            n = int(round((yb - ya) / med)) if med else 1
            if n >= 2 and (yb - ya) > med * 1.6:
                step = (yb - ya) / n
                out += [(xl, ya + i * step, xr, ya + (i + 1) * step) for i in range(n)]
            else:
                out.append((xl, ya, xr, yb))
        cells = out
    return cells


def _ocr_cell(crop):
    """Eine Tabellenzelle als Zahl lesen (Noten, Credits, Summen). Mehrere Versuche: als Zeile, als Wort und
    als Einzelzeichen, auf doppelte Größe vergrößert – einzelne, blasse Ziffern („3“) werden sonst oft übersehen."""
    import numpy as np, tempfile
    from PIL import Image
    pad = np.full((crop.shape[0] + 30, crop.shape[1] + 30), 255, dtype=np.uint8)
    pad[15:-15, 15:-15] = crop.astype(np.uint8)
    im = Image.fromarray(pad)
    im = im.resize((im.width * 2, im.height * 2), Image.LANCZOS)
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
        im.save(tmp.name)
    try:
        for psm in ("7", "8", "10"):
            out = subprocess.run(["tesseract", tmp.name, "-", "--psm", psm, "-c", "tessedit_char_whitelist=0123456789,./%:-", "tsv"],
                                 capture_output=True, text=True, timeout=30).stdout
            parts = []
            for row in out.splitlines()[1:]:
                c = row.split("\t")
                if len(c) >= 12 and c[0] == "5" and c[11].strip() and float(c[10]) >= 40:
                    parts.append(c[11].strip())
            txt = " ".join(parts)
            if re.search(r"[0-9]", txt):
                return txt
    finally:
        os.unlink(tmp.name)
    return ""

def _add_faint_vlines(gray, hlines, vlines, words):
    """Blasse, unterbrochene Spaltenlinien in Tabellen (z. B. fein gedruckte Raster): Spalten innerhalb des
    Tabellenbereichs mit viel dünner, hellgrauer Tinte, die nie durch ein erkanntes Wort laufen."""
    import numpy as np
    H, W = gray.shape
    long_h = [l for l in hlines if abs(l[2] - l[0]) > W * 0.15]
    if len(long_h) < 3:
        return vlines
    ys = sorted((l[1] + l[3]) / 2 for l in long_h)
    y0, y1 = int(ys[0]), int(ys[-1])
    x0 = int(min(min(l[0], l[2]) for l in long_h)) - 80
    x1 = int(max(max(l[0], l[2]) for l in long_h)) + 80
    sub = gray[y0:y1, max(0, x0):min(W, x1)]
    if sub.size == 0:
        return vlines
    # Tabellen mit kräftigen, durchgehenden Spaltenlinien brauchen das nicht (und Schrift könnte stören)
    if sum(1 for l in vlines if abs(l[3] - l[1]) > (y1 - y0) * 0.5) >= 3:
        return vlines
    m = sub < 238
    lt = ~m
    a_ = np.zeros_like(m); b_ = np.zeros_like(m)
    a_[:, 8:] = lt[:, :-8]; b_[:, :-8] = lt[:, 8:]
    thin = m & a_ & b_
    cov = thin.mean(axis=0)
    # Spalten, durch die erkannte Wörter laufen, sind keine Linien
    blocked = np.zeros(len(cov), dtype=bool)
    for w in words:
        if w["y1"] > y0 and w["y0"] < y1 and w.get("conf", 100) >= 60 and re.search(r"[A-Za-zÀ-ÿ0-9]{2}", w["text"]):
            # Rand der Wortbox nicht sperren: die Erkennung zieht einen anliegenden Strich gern als „|“ mit hinein
            m_ = max(2, int((w["x1"] - w["x0"]) * 0.15))
            blocked[max(0, w["x0"] - x0 + m_):max(0, w["x1"] - x0 - m_)] = True
    cov[blocked] = 0
    out = list(vlines)
    have = [(l[0] + l[2]) / 2 for l in vlines]
    for i in np.argsort(-cov):
        if cov[i] < 0.3:
            break
        x = i + max(0, x0)
        near = [l for l in out if abs((l[0] + l[2]) / 2 - x) < 12]
        if near:
            # vorhandenes Bruchstück derselben Spaltenlinie über die ganze Tabellenhöhe verlängern
            for l in near:
                l[1], l[3] = min(l[1], l[3], y0), max(l[1], l[3], y1)
            continue
        if any(abs(x - hx) < 12 for hx in have):
            continue
        have.append(x)
        out.append([float(x), float(y0), float(x), float(y1), 2.0])
    # breitere blasse Rahmenlinien: schmale Spitze in der Tintendichte (deutlich dichter als die Umgebung)
    cov2 = m.mean(axis=0)
    cov2[blocked] = 0
    for i in np.argsort(-cov2):
        if cov2[i] < 0.3:
            break
        lo_, hi_ = max(0, i - 30), min(len(cov2), i + 31)
        env = np.concatenate([cov2[lo_:max(lo_, i - 10)], cov2[min(hi_, i + 11):hi_]])
        if env.size and cov2[i] < 1.4 * float(np.median(env)):
            continue
        x = i + max(0, x0)
        xs_ = [(l[0] + l[2]) / 2 for l in out]
        if any(abs(xx - x) < 15 for xx in xs_):
            continue
        if xs_ and min(xs_) - 15 < x < max(xs_) + 15:
            continue  # nur fehlende AUSSENRAHMEN ergänzen
        out.append([float(x), float(y0), float(x), float(y1), 2.0])
    return out


def _drop_lines_through_words(hlines, vlines, words):
    """Eine echte Tabellenlinie läuft nie mitten durch Schrift. „Linien“, die durch das Innere mehrerer sicher
    gelesener Wörter gehen, sind Fehlerkennungen (z. B. Unterkanten einer Textzeile bei blassem Druck)."""
    good = [w for w in words if w.get("conf", 100) >= 60 and re.search(r"[A-Za-zÀ-ÿ0-9]", w["text"])]

    def h_ok(l):
        y = (l[1] + l[3]) / 2
        x0, x1 = min(l[0], l[2]), max(l[0], l[2])
        hit, n = 0.0, 0
        for w in good:
            hh = w["y1"] - w["y0"]
            if w["y0"] + hh * 0.25 < y < w["y1"] - hh * 0.2:
                ov = min(x1, w["x1"]) - max(x0, w["x0"])
                if ov > 0:
                    hit += ov
                    n += 1
        return not (n >= 3 or hit > (x1 - x0) * 0.25)

    def v_fix(l):
        """Senkrechte Linie: Wörter an ihren Enden (z. B. Titel direkt über der Tabelle) → Linie dort kürzen;
        mehrere Wörter mitten auf der Strecke → keine Linie."""
        x = (l[0] + l[2]) / 2
        y0, y1 = min(l[1], l[3]), max(l[1], l[3])
        hits = []
        for w in good:
            ww = w["x1"] - w["x0"]
            if re.search(r"[A-Za-zÀ-ÿ0-9]", w["text"]) and w["x0"] + ww * 0.2 < x < w["x1"] - ww * 0.2 and min(y1, w["y1"]) - max(y0, w["y0"]) > 0:
                hits.append(w)
        for w in sorted(hits, key=lambda w: w["y0"]):
            hh = w["y1"] - w["y0"]
            if w["y0"] - y0 < hh * 2.5:
                y0 = max(y0, w["y1"] + 2)
            elif y1 - w["y1"] < hh * 2.5:
                y1 = min(y1, w["y0"] - 2)
        inner = [w for w in hits if w["y0"] > y0 and w["y1"] < y1]
        # lange, kräftige Spaltenlinie: ein paar Wörter, die die Erkennung über die Linie hinweg zusammenzog
        # („universitaires3“), machen sie nicht falsch – nur wenn Schrift einen guten Teil der Strecke bedeckt
        covered = sum(w["y1"] - w["y0"] for w in inner)
        if (len(inner) >= 2 and covered > (y1 - y0) * 0.2) or y1 - y0 < 20:
            return None
        return [x, y0, x, y1, l[4]]

    vl = [v for v in (v_fix(l) for l in vlines) if v]
    return [l for l in hlines if h_ok(l)], vl


def _add_faint_hlines(gray, hlines, vlines, words):
    """Blasse Zeilenlinien einer Tabelle (zwischen den äußeren Spaltenlinien): Pixelzeilen mit viel dünner
    hellgrauer Tinte, die durch kein erkanntes Wort laufen. Vorhandene Bruchstücke werden auf volle Breite gezogen."""
    import numpy as np
    H, W = gray.shape
    tall = [l for l in vlines if abs(l[3] - l[1]) > H * 0.1]
    if len(tall) < 2:
        return hlines
    xs = sorted((l[0] + l[2]) / 2 for l in tall)
    x0, x1 = int(xs[0]), int(xs[-1])
    y0 = int(min(min(l[1], l[3]) for l in tall)) - 10
    y1 = int(max(max(l[1], l[3]) for l in tall)) + 10
    if x1 - x0 < W * 0.3:
        return hlines
    sub = gray[max(0, y0):min(H, y1), x0 + 4:x1 - 4]
    m = sub < 238
    lt = ~m
    a_ = np.zeros_like(m); b_ = np.zeros_like(m)
    a_[5:] = lt[:-5]; b_[:-5] = lt[5:]
    cov = (m & a_ & b_).mean(axis=1)
    blocked = np.zeros(len(cov), dtype=bool)
    for w in words:
        if w["x1"] > x0 and w["x0"] < x1 and w.get("conf", 100) >= 60 and re.search(r"[A-Za-zÀ-ÿ0-9]{2}", w["text"]):
            m_ = max(2, int((w["y1"] - w["y0"]) * 0.2))
            blocked[max(0, w["y0"] - max(0, y0) + m_):max(0, w["y1"] - max(0, y0) - m_)] = True
    cov[blocked] = 0
    out = [list(l) for l in hlines]
    for i in np.argsort(-cov):
        if cov[i] < 0.3:
            break
        if cov[i] < cov[max(0, i - 4):i + 5].max():
            continue  # nur das Maximum einer Linie
        y = i + max(0, y0)
        near = [l for l in out if abs((l[1] + l[3]) / 2 - y) < 8 and min(l[2], x1) - max(l[0], x0) > -20]
        if near:
            for l in near:
                l[0], l[2] = min(l[0], x0), max(l[2], x1)
            continue
        out.append([float(x0), float(y), float(x1), float(y), 2.0])
    return out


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
    scanpages = {}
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
        # ganze Seite reinigen (weißes Papier überall) – radierte Stellen fallen dann nicht mehr als hellere Flecken auf
        raw_gray = gray
        img = _clean_rgb(img)
        gray = img.mean(axis=2)
        base_name = f"scanbase_{pno}.jpg"
        Image.fromarray(img).save(os.path.join(os.path.dirname(os.path.abspath(out_path)), base_name), quality=88)
        clean = _remove_rules(gray)
        hlines, vlines = _detect_lines(gray, clean)
        # Pixelband entlang der erkannten Tabellenlinien: wird beim Radieren geschützt (Fassung A)
        # und in der neu gesetzten Fassung durch Vektorlinien ersetzt (gerade Kanten im Logo zählen nicht dazu)
        band = np.zeros(gray.shape, dtype=bool)
        for x0_, y0_, x1_, y1_, th_ in hlines:
            n = int(x1_ - x0_) + 1
            xs = np.linspace(x0_, x1_, n).astype(int)
            ys = np.linspace(y0_, y1_, n)
            w_ = int(th_ / 2 + 5)
            for dy in range(-w_, w_ + 1):
                yy = np.clip((ys + dy).astype(int), 0, gray.shape[0] - 1)
                band[yy, np.clip(xs, 0, gray.shape[1] - 1)] = True
        for x0_, y0_, x1_, y1_, th_ in vlines:
            n = int(y1_ - y0_) + 1
            ys = np.linspace(y0_, y1_, n).astype(int)
            xs = np.linspace(x0_, x1_, n)
            w_ = int(th_ / 2 + 5)
            for dx in range(-w_, w_ + 1):
                xx = np.clip((xs + dx).astype(int), 0, gray.shape[1] - 1)
                band[np.clip(ys, 0, gray.shape[0] - 1), xx] = True
        # gereinigtes und rohes Bild lesen und zusammenführen – jede Variante findet andere Zeilen
        words = _dedupe(_ocr_words(clean, langs) + _ocr_words(_remove_rules(raw_gray), langs))
        vlines = _add_faint_vlines(gray, hlines, vlines, words)
        hlines = _add_faint_hlines(gray, hlines, vlines, words)
        hlines, vlines = _drop_lines_through_words(hlines, vlines, words)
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
        def vline_between(xa, xb, ya, yb):
            for vl in vlines:
                vx = (vl[0] + vl[2]) / 2
                if xa - 2 < vx < xb + 2 and min(vl[1], vl[3]) < (ya + yb) / 2 < max(vl[1], vl[3]):
                    return True
            return False

        segs = []
        for r in rows:
            ws = sorted(r["ws"], key=lambda w: w["x0"])
            h = sorted(w["y1"] - w["y0"] for w in ws)[len(ws) // 2]
            # viel höher als die übrigen Wörter der Zeile und nicht sicher gelesen → Unterschrift/Paraphe, kein Text
            tall = [w for w in ws if (w["y1"] - w["y0"]) > h * 1.8 and w["conf"] < 92]
            if tall and len(tall) < len(ws):
                ws = [w for w in ws if w not in tall]
            cur = [ws[0]]
            for w in ws[1:]:
                if w["x0"] - cur[-1]["x1"] > max(h * 1.6, 12) or vline_between(cur[-1]["x1"], w["x0"], w["y0"], w["y1"]):
                    segs.append((None, cur))
                    cur = [w]
                else:
                    cur.append(w)
            segs.append((None, cur))

        # Stücke derselben Zeile wieder verbinden, wenn nur eine Wortlücke dazwischen liegt und kein Tabellenstrich
        # (die Erkennung teilt z. B. „Mathématiques | préliminaires“ oder „Le | Secrétaire …“)
        segs = [ws for _, ws in segs]
        changed = True
        while changed:
            changed = False
            segs.sort(key=lambda ws: min(w["x0"] for w in ws))
            for i, a in enumerate(segs):
                ax0, ay0 = min(w["x0"] for w in a), min(w["y0"] for w in a)
                ax1, ay1 = max(w["x1"] for w in a), max(w["y1"] for w in a)
                for j, b in enumerate(segs):
                    if i == j:
                        continue
                    bx0, by0 = min(w["x0"] for w in b), min(w["y0"] for w in b)
                    bx1, by1 = max(w["x1"] for w in b), max(w["y1"] for w in b)
                    hh = max(ay1 - ay0, by1 - by0, mh)
                    ov = min(ay1, by1) - max(ay0, by0)
                    gap = bx0 - ax1
                    ta, tb = " ".join(w["text"] for w in a), " ".join(w["text"] for w in b)
                    numeric = not re.search(r"[A-Za-zÀ-ÿ]", ta) or not re.search(r"[A-Za-zÀ-ÿ]", tb)
                    if -hh * 0.3 < gap < hh * 1.2 and ov > min(ay1 - ay0, by1 - by0) * 0.4 and not numeric and not vline_between(ax1, bx0, max(ay0, by0), min(ay1, by1)):
                        segs[i] = a + b
                        del segs[j]
                        changed = True
                        break
                if changed:
                    break
        segs = [(None, ws) for ws in segs]
        units, statics, extras = [], [], []
        for key, ws in segs:
            text = " ".join(w["text"] for w in sorted(ws, key=lambda w: w["x0"]))
            letters = len(re.findall(r"[A-Za-zÀ-ÿ]", text))
            conf = sum(w["conf"] for w in ws) / len(ws)
            seg_h = max(w["y1"] for w in ws) - min(w["y0"] for w in ws)
            if seg_h > mh * 1.9 and conf < 90 and len(ws) <= 2:
                continue  # einzelnes übergroßes, unsicher gelesenes „Wort“: Unterschrift/Paraphe → bleibt Grafik
            if letters < 3 or conf < 65:
                digits = re.fullmatch(r"[0-9][0-9.,/%:+\-]*", text) is not None
                sx, sy = (min(w["x0"] for w in ws) + max(w["x1"] for w in ws)) / 2, (min(w["y0"] for w in ws) + max(w["y1"] for w in ws)) / 2
                in_table = sum(1 for vl in vlines if min(vl[1], vl[3]) < sy < max(vl[1], vl[3])) >= 2 and \
                    any((vl[0] + vl[2]) / 2 < sx for vl in vlines) and any((vl[0] + vl[2]) / 2 > sx for vl in vlines)
                if (digits and conf >= (55 if in_table else 80)) or (in_table and letters >= 2 and conf >= 85):
                    # Zahlen/Kürzel: für die neu gesetzte Fassung merken (dort werden sie mit getippt)
                    statics.append({"text": text, "box": [min(w["x0"] for w in ws), min(w["y0"] for w in ws), max(w["x1"] for w in ws), max(w["y1"] for w in ws)],
                                    "h": sorted(_ink_height(clean, w) for w in ws)[-1], "conf": conf})
                else:
                    # unsicher gelesen: bleibt im Bild – die KI-Durchsicht kann es aber als echten Text bestätigen
                    extras.append({"text": text, "box": [min(w["x0"] for w in ws), min(w["y0"] for w in ws), max(w["x1"] for w in ws), max(w["y1"] for w in ws)],
                                   "h": sorted(_ink_height(clean, w) for w in ws)[-1], "conf": conf})
                continue  # Zahlen, Kürzel, unsichere Stellen: Bild bleibt unverändert
            ys0 = sorted(w["y0"] for w in ws)
            ys1 = sorted(w["y1"] for w in ws)
            box = [min(w["x0"] for w in ws), ys0[len(ys0) // 2], max(w["x1"] for w in ws), ys1[len(ys1) // 2]]
            # Höhe: höchstes Wort der Zeile (Ober- bis Unterlänge) – nicht die Gesamtbox, die bei schiefen Fotos wächst
            hs = sorted(_ink_height(clean, w) for w in ws)
            ems = sorted(_ink_height(clean, w) / _em_factor(w["text"]) for w in ws if len(w["text"]) >= 2) or [hs[-1] / 0.8]
            em = ems[len(ems) // 2]
            # zweite Schätzung über die Wortbreite (Zeichen sind im Mittel ~0,47 Größe breit, Versalien ~0,65)
            wid = sorted((w["x1"] - w["x0"]) / len(w["text"]) / (0.65 if w["text"].isupper() else 0.47)
                         for w in ws if len(w["text"]) >= 4 and w["text"].isalpha())
            if wid:
                em = (em + wid[len(wid) // 2]) / 2
            units.append({"key": key, "box": box, "text": text, "h": hs[-1] if len(hs) < 3 else hs[-2], "n": len(ws), "ws": ws, "em": em})
        # Tabellenzellen ohne Text (Noten, Credits): Inhalt einzeln als Zahl lesen – für die neu gesetzte Fassung
        cells = _table_cells(hlines, vlines, mh)
        cell_statics, unread_cells = [], []
        for cx0, cy0, cx1, cy1 in cells:
            ix0, iy0, ix1, iy1 = int(cx0 + 6), int(cy0 + 5), int(cx1 - 6), int(cy1 - 5)
            if ix1 - ix0 < 10 or iy1 - iy0 < 10:
                continue
            if any(min(u["box"][2], ix1) - max(u["box"][0], ix0) > 4 and min(u["box"][3], iy1) - max(u["box"][1], iy0) > 4 for u in units):
                continue
            inkc = clean[iy0:iy1, ix0:ix1] < 128
            if inkc.sum() < 30:
                continue
            ys_, xs_ = np.nonzero(inkc)
            box = [ix0 + int(xs_.min()), iy0 + int(ys_.min()), ix0 + int(xs_.max()) + 1, iy0 + int(ys_.max()) + 1]
            inside = [st for st in statics if box[0] - 6 <= (st["box"][0] + st["box"][2]) / 2 <= box[2] + 6 and box[1] - 6 <= (st["box"][1] + st["box"][3]) / 2 <= box[3] + 6]
            txt = " ".join(st["text"] for st in inside if st.get("conf", 0) >= 80)
            if not txt:
                txt = _ocr_cell(clean[iy0:iy1, ix0:ix1])
            if not txt:
                # nicht lesbar: der KI-Durchsicht zeigen („?“) – sie liest die Zahl aus dem Bild
                unread_cells.append({"text": "?", "box": box, "h": box[3] - box[1], "conf": 0})
            if txt:
                # in der Zellmitte setzen (Noten stehen zentriert); Höhe = Ziffernhöhe
                # in der Zellmitte setzen, wenn die Ziffern dort stehen; sonst (links-/rechtsbündige Spalte) dort,
                # wo die Tinte wirklich ist – sonst stünden „8“ und „16“ einer linksbündigen Spalte versetzt
                cxm, cym = (cx0 + cx1) / 2, (box[1] + box[3]) / 2
                if abs((box[0] + box[2]) / 2 - cxm) > (cx1 - cx0) * 0.22:
                    cxm = (box[0] + box[2]) / 2
                half = (box[2] - box[0]) / 2
                cell_statics.append({"text": txt, "box": [int(cxm - half), box[1], int(cxm + half), box[3]], "h": min(box[3] - box[1], mh * 1.2), "cell": [ix0, iy0, ix1, iy1], "incell": True})
        if cells:
            def in_cell(st):
                cx, cy = (st["box"][0] + st["box"][2]) / 2, (st["box"][1] + st["box"][3]) / 2
                return any(c[0] < cx < c[2] and c[1] < cy < c[3] for c in cells)
            # Wort-Zahlen in Zellen ersetzt das Zellenergebnis; liegt dort aber nur eine unlesbare Zelle, bleibt die Wort-Zahl
            def in_unread(st):
                cx, cy = (st["box"][0] + st["box"][2]) / 2, (st["box"][1] + st["box"][3]) / 2
                return any(u["box"][0] - 8 < cx < u["box"][2] + 8 and u["box"][1] - 8 < cy < u["box"][3] + 8 for u in unread_cells)
            keep_words = [st for st in statics if in_cell(st) and in_unread(st)]
            unread_cells = [u for u in unread_cells if not any(u["box"][0] - 8 < (st["box"][0] + st["box"][2]) / 2 < u["box"][2] + 8 and u["box"][1] - 8 < (st["box"][1] + st["box"][3]) / 2 < u["box"][3] + 8 for st in keep_words)]
            statics = [st for st in statics if (not in_cell(st) or st in keep_words) and (st["box"][2] - st["box"][0]) < max(1, len(st["text"])) * mh * 1.3] + cell_statics
            extras.extend(unread_cells)
        # Zeilen mitten in Stempel/Unterschrift/Logo: viel fremde Tinte rundherum → eher Fehlerkennung, nicht anfassen
        inkm = (clean < 200).copy()
        for u in units:
            bx0, by0, bx1, by1 = u["box"]
            inkm[max(0, by0 - 2):by1 + 2, max(0, bx0 - 2):bx1 + 2] = False
        kept = []
        for u in units:
            bx0, by0, bx1, by1 = u["box"]
            hh = max(by1 - by0, 1)
            env = inkm[max(0, by0 - hh):by1 + hh, max(0, bx0 - hh):bx1 + hh]
            dens = float(env.mean()) if env.size else 0
            conf = sum(w["conf"] for w in u["ws"]) / len(u["ws"])
            if os.environ.get("SCANDBG"):
                print(round(dens, 3), round(conf), u["text"][:40], file=sys.stderr)
            if dens > 0.06 and conf < 88:
                extras.append({"text": u["text"], "box": list(u["box"]), "h": u["h"], "conf": conf})
                continue
            ux, uy = (bx0 + bx1) / 2, (by0 + by1) / 2
            if any(c[0] < ux < c[2] and c[1] - hh < uy < c[3] + hh for c in cells) or \
                    sum(1 for vl in vlines if min(vl[1], vl[3]) < uy < max(vl[1], vl[3]) and ((vl[0] + vl[2]) / 2 < ux)) >= 1 and \
                    sum(1 for vl in vlines if min(vl[1], vl[3]) < uy < max(vl[1], vl[3]) and ((vl[0] + vl[2]) / 2 > ux)) >= 1:
                dens = 0.0  # in einer Tabelle: Linienreste sind keine Grafik
            u["dens"] = dens
            kept.append(u)
        units = kept
        units.sort(key=lambda u: (u["box"][1], u["box"][0]))
        # 3) Fließtext: Zeile läuft bis (fast) zum rechten Rand → mit der nächsten Zeile verbinden
        right = max(u["box"][2] for u in units) if units else 0
        merged = []
        for u in units:
            if merged:
                m = merged[-1]
                last = m["lines"][-1]
                same_col = abs(u["box"][0] - m["lines"][0][0]) < u["h"] * 1.2
                # Zeilenabstand: Lücke kleiner als eine Zeilenhöhe (größere Lücke = neuer Absatz); bei mehrzeiligen
                # Absätzen zusätzlich nicht deutlich größer als die bisherigen Lücken
                gap_ = u["box"][1] - last[3]
                prev_gaps = [m["lines"][i + 1][1] - m["lines"][i][3] for i in range(len(m["lines"]) - 1)]
                close = 0 <= gap_ < max(u["h"], m["h"]) * 1.15 and (not prev_gaps or gap_ <= max(prev_gaps) * 1.5 + 4)
                # rechter Rand des Absatzes = weitester Zeilenschluss in dieser Spalte (nicht der ganzen Seite –
                # sonst verhindern rechtsbündige Angaben wie das Datum die Erkennung von Fließtext)
                col_right = max([v["box"][2] for v in units if abs(v["box"][0] - m["lines"][0][0]) < u["h"] * 1.2] + [last[2]])
                # „voll“ = das erste Wort der nächsten Zeile hätte nicht mehr in diese Zeile gepasst (Flattersatz)
                fw_ = min(u["ws"], key=lambda w: w["x0"]) if u.get("ws") else None
                first_w = (fw_["x1"] - fw_["x0"]) if fw_ else u["h"] * 2
                full = last[2] > col_right - max(u["h"] * 3, first_w + u["h"] * 0.6)
                # Fließtextzeilen sind lang (viele Wörter); Tabellenzeilen sind durch eine Linie getrennt
                wordy = len(m["text"].split()) >= 6 if len(m["lines"]) == 1 else True
                ruled = any(min(l[1], l[3]) - 3 < (last[3] + u["box"][1]) / 2 + u["h"] * 0.6 and max(l[1], l[3]) + 3 > (last[3] + u["box"][1]) / 2 - u["h"] * 0.6
                            and min(l[0], l[2]) < u["box"][0] + u["h"] and max(l[0], l[2]) > u["box"][0] + u["h"]
                            # Unterstreichung einzelner Wörter ist keine Zeilentrennung: die Linie muss fast die ganze Zeile queren
                            and abs(l[2] - l[0]) > min(last[2] - last[0], u["box"][2] - u["box"][0]) * 0.6 for l in hlines)
                if same_col and close and full and wordy and not ruled and abs(u["h"] - m["h"]) < m["h"] * 0.3:
                    m["lines"].append(u["box"])
                    m["hs"].append(u["h"])
                    m["ems"].append(u.get("em", u["h"]))
                    m["text"] += " " + u["text"]
                    m["ws"] += u["ws"]
                    continue
            merged.append({"key": u["key"], "lines": [u["box"]], "text": u["text"], "h": u["h"], "hs": [u["h"]], "ems": [u.get("em", u["h"])], "ws": list(u["ws"]), "dens": u.get("dens", 0)})
        # Abgesetztes Satzzeichen direkt rechts hinter einer Zeile („Nom :“, „Total .“) – die Erkennung lässt es oft
        # weg; ein schmales Tintenstück mit freiem Raum dahinter gehört zur Zeile und wird mit ihr radiert
        for m in merged:
            for li, lb in enumerate(m["lines"]):
                lh = lb[3] - lb[1]
                zx0, zx1 = int(lb[2]) + 1, min(pix.width, int(lb[2] + lh * 1.3))
                if zx1 - zx0 < 4 or lh < 4:
                    continue
                colink = (gray[max(0, int(lb[1])):int(lb[3]), zx0:zx1] < 150).any(axis=0)
                new_x1 = None
                st_ = 0
                if colink[0]:
                    # Kasten endet mitten im letzten Buchstaben: den Rest des Buchstabens dazunehmen
                    while st_ < len(colink) and colink[st_]:
                        st_ += 1
                    if st_ > lh * 0.6:
                        continue  # kein abgeschnittener Buchstabe, sondern weiterer Inhalt
                    new_x1 = zx0 + st_
                xs_ = np.nonzero(colink[st_:])[0] + st_
                if len(xs_) and xs_[0] - st_ <= lh * 0.7:
                    e_ = xs_[0]
                    while e_ + 1 < len(colink) and colink[e_ + 1]:
                        e_ += 1
                    after = colink[e_ + 1:e_ + 1 + int(lh * 0.4)]
                    if e_ - xs_[0] + 1 < lh * 0.3 and not after.any() and len(after) == int(lh * 0.4):
                        new_x1 = zx0 + e_ + 1
                if new_x1 is not None:
                    nb_ = list(lb); nb_[2] = new_x1
                    m["lines"][li] = type(lb)(nb_)
        page_mid = pix.width / 2
        outdir = os.path.dirname(os.path.abspath(out_path))
        erased = img.copy()  # Seitenbild, in dem nur die erkannten Schriftpixel mit Papierfarbe übermalt sind
        # Pixel der erkannten Tabellenlinien: beim Radieren der Schrift tabu – sonst entstehen Lücken in den
        # Linien überall dort, wo Unterlängen (g, p) oder der Zeilenanfang die Linie berührten
        rule_mask = np.zeros(gray.shape, dtype=bool)
        for ln in hlines:
            xa, xb = int(min(ln[0], ln[2])), int(max(ln[0], ln[2]))
            hw = int(ln[4] / 2 + 1)
            for xs0 in range(xa, xb + 1, 40):
                xs1 = min(xb + 1, xs0 + 40)
                t_ = (xs0 + xs1) / 2 - ln[0]
                yc = int(round(ln[1] + (ln[3] - ln[1]) * (t_ / max(1, ln[2] - ln[0]))))
                rule_mask[max(0, yc - hw):yc + hw + 1, max(0, xs0):xs1] = True
        for ln in vlines:
            ya, yb = int(min(ln[1], ln[3])), int(max(ln[1], ln[3]))
            hw = int(ln[4] / 2 + 1)
            for ys0 in range(ya, yb + 1, 40):
                ys1 = min(yb + 1, ys0 + 40)
                t_ = (ys0 + ys1) / 2 - ln[1]
                xc = int(round(ln[0] + (ln[2] - ln[0]) * (t_ / max(1, ln[3] - ln[1]))))
                rule_mask[max(0, ys0):ys1, max(0, xc - hw):xc + hw + 1] = True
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
            # Strichstärke = 2 · Tintenfläche / Umfang (mittlere Strichbreite), relativ zur Schriftgröße –
            # unabhängig von Auflösung und Schriftart; fett liegt deutlich über dem normalen Text derselben Seite
            em_px = max(4.0, sorted(m["ems"])[len(m["ems"]) // 2])
            def _stroke_of(ax0, ay0, ax1, ay1):
                im_ = gray[max(0, int(ay0)):int(ay1), max(0, int(ax0)):int(ax1)] < 140
                if im_.sum() < 30:
                    return None
                pe_ = im_ & ~(np.roll(im_, 1, 0) & np.roll(im_, -1, 0) & np.roll(im_, 1, 1) & np.roll(im_, -1, 1))
                return float(2 * im_.sum() / max(1, pe_.sum()) / em_px)
            # je Wort messen, dann Median: ein einzelnes fettes Wort in einem Absatz macht nicht den ganzen Absatz fett
            w_st = [v for v in (_stroke_of(w["x0"], w["y0"], w["x1"], w["y1"]) for w in m["ws"]) if v]
            if w_st:
                stroke = sorted(w_st)[len(w_st) // 2]
            else:
                stroke = _stroke_of(x0, y0, x1, y1) or 0
            # Abdeckung: Ausschnitt des Fotos, in dem NUR die Schriftpixel (ohne Linien) mit Papierfarbe übermalt sind
            pad = 3
            px0, py0, px1, py1 = max(0, x0 - pad), max(0, y0 - pad), min(pix.width, x1 + pad), min(pix.height, y1 + pad)
            # Patch etwas höher als die Zeile: Ober-/Unterlängen ragen über die Median-Box hinaus
            # oben mehr Luft: Akzente auf Großbuchstaben (É, Ê) sind nicht mit dem Buchstaben verbunden und lägen
            # sonst knapp außerhalb – als „Akzentreste“ über der Übersetzung sichtbar
            ext = int((y1 - y0) * 0.22)
            ext_top = int((y1 - y0) * 0.38)
            py0, py1 = max(0, y0 - ext_top), min(pix.height, y1 + ext)
            paper_l = float(np.mean(paper)) * 255
            # OCR-Kästen sind oft etwas zu niedrig: Buchstaben, die aus dem Kasten ragen, über die Tinte verfolgen
            grow = int((y1 - y0) * 0.6)
            gy0, gy1 = max(0, y0 - grow), min(pix.height, y1 + grow)
            inkg = clean[gy0:gy1, px0:px1] < paper_l - 28
            # schwarze/graue Druckschrift über einem farbigen Stempel: nur die neutrale Tinte radieren, sonst
            # entsteht ein weißes Loch im Stempelring
            sub_rgb = img[gy0:gy1, px0:px1].astype(np.int16)
            chroma = sub_rgb.max(axis=2) - sub_rgb.min(axis=2)
            core = chroma[(clean[gy0:gy1, px0:px1] < paper_l - 90)]
            if core.size > 20 and np.median(core) < 25:
                inkg &= chroma < 45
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
            for _ in range(max(3, int((y1 - y0) * 0.08))):  # Kantenpixel (Kantenglättung) mitnehmen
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
            # Tabellenrahmen nie anradieren: Linienpixel (von der Linienentfernung erkannt) entlang erkannter Linien
            dil &= ~(band[py0:py1, px0:px1] & (gray[py0:py1, px0:px1] < 150) & (clean[py0:py1, px0:px1] >= 250))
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
            dil &= ~rule_mask[py0:py1, px0:px1]  # Tabellenlinien unter/neben der Schrift stehen lassen
            erased[py0:py1, px0:px1][dil] = (np.array(paper) * 255).astype(np.uint8)
            # Strichformen sammeln: waagerechte Läufe = Breite senkrechter Striche, senkrechte = Dicke waagerechter.
            # Serifenschriften (Times) haben deutlich dünnere waagerechte als senkrechte Striche.
            tb = gray[y0:y1, x0:x1] < 140
            lim_ = em_px * 0.25
            for row in tb:
                d = np.diff(np.concatenate([[0], row.astype(np.int8), [0]]))
                r_ = np.where(d == -1)[0] - np.where(d == 1)[0]
                hruns.extend(r_[r_ < lim_].tolist())
            for col in tb.T:
                d = np.diff(np.concatenate([[0], col.astype(np.int8), [0]]))
                r_ = np.where(d == -1)[0] - np.where(d == 1)[0]
                vruns.extend(r_[r_ < lim_].tolist())
            # Schriftgröße aus der Tintenhöhe der Wörter, je nach Buchstabenform umgerechnet (Großbuchstaben ≠ Unterlängen)
            size = sorted(m["ems"])[len(m["ems"]) // 2] * k
            align = "left"
            if len(m["lines"]) == 1 and abs((x0 + x1) / 2 - page_mid) < m["h"] * 1.5 and x0 > pix.width * 0.12:
                align = "center"
            blocks.append({
                "page": pno, "bbox": [round(x0 * k, 2), round(y0 * k, 2), round(x1 * k, 2), round(y1 * k, 2)],
                "text": m["text"], "markup": html.escape(m["text"], quote=False), "size": round(size, 1),
                "color": "#%02x%02x%02x" % tuple(int(c) for c in ink), "font": "Helvetica", "bold": False, "italic": False,
                "underline": False, "strike": False, "serif": False, "mono": False, "align": align, "single": len(m["lines"]) == 1,
                "decos": [], "palette": {}, "scanned": True, "paper": paper, "density": density, "stroke": round(stroke, 3), "room": round(m["h"] * k * 0.2, 2),
                "erase": erase_name, "zoom": zoom, "graphic": m.get("dens", 0) > 0.025, "vpad": round(max(ext, y0 - py0, py1 - y1) * k, 2), "base": base_name,
                "words": [[w["text"], round(w["x0"] * k, 2), round(w["y0"] * k, 2), round(w["x1"] * k, 2), round(w["y1"] * k, 2)] for w in sorted(m["ws"], key=lambda w: (w["y0"] // max(1, m["h"]), w["x0"]))],
            })
        Image.fromarray(erased).save(os.path.join(outdir, erase_name), quality=92)
        # „fett“: deutlich mehr Tinte pro Fläche als der Durchschnitt der Seite
        page_units = [b for b in blocks if b["page"] == pno]
        # Serifenschrift (Times & Co.): waagerechte Striche deutlich dünner als senkrechte
        if page_units and len(hruns) > 50 and len(vruns) > 50:
            serif = bool((float(np.median(vruns)) / max(1.0, float(np.median(hruns)))) < 0.86)
            for b in page_units:
                b["serif"] = serif
                b["font"] = "Times" if serif else "Helvetica"
        # Fließtext und Tabellen haben in echten Dokumenten eine einheitliche Größe: nahe am Median → Median
        if page_units:
            body = sorted(b["size"] for b in page_units)[len(page_units) // 2]
            for b in page_units:
                if body * 0.4 <= b["size"] <= body * 1.45:
                    b["size"] = round(body, 1)
        if page_units:
            # Bezug = normaler Text der Seite (unteres Viertel der Strichstärken); fett = mindestens 22 % kräftiger
            sts = sorted(b["stroke"] for b in page_units if b["stroke"] > 0)
            base_st = sts[len(sts) // 4] if sts else 0
            for b in page_units:
                b["bold"] = bool(base_st > 0 and b["stroke"] > base_st * 1.22)
        # Linksbündige Zeilen einer Spalte beginnen gleich weit links (die Erkennung verschiebt Kästen um ein paar Pixel)
        lefts = [b for b in page_units if b["single"] and b["align"] == "left"]
        for b in page_units:
            b["ebox"] = list(b["bbox"])  # Originalposition zum Radieren (bbox kann gleich verschoben werden)
        # Gruppen = untereinander stehende Zeilen (kleiner Abstand), deren Anfänge nah beieinander liegen – auch
        # über eine Kette (Schräglage des Fotos verschiebt jede Zeile ein Stück); alle auf denselben linken Rand
        lefts.sort(key=lambda o: o["bbox"][1])
        groups_l = []
        for b in lefts:
            for g_ in groups_l:
                prev = g_[-1]
                if (0 <= b["bbox"][1] - prev["bbox"][3] < max(b["size"], prev["size"]) * 1.6
                        and abs(b["bbox"][0] - prev["bbox"][0]) < max(b["size"], prev["size"]) * 1.6):
                    g_.append(b)
                    break
            else:
                groups_l.append([b])
        for g_ in groups_l:
            if len(g_) >= 2:
                xs_l = sorted(o["bbox"][0] for o in g_)
                if xs_l[-1] - xs_l[0] < g_[0]["size"] * 2.2:
                    x_ = round(xs_l[len(xs_l) // 2], 2)
                    for o in g_:
                        o["bbox"][0] = x_
        # Platz links/rechts bis zum nächsten Tabellenstrich, Nachbartext oder Seitenrand (für längere Übersetzungen)
        others_px = [[min(x[0] for x in m["lines"]), min(x[1] for x in m["lines"]), max(x[2] for x in m["lines"]), max(x[3] for x in m["lines"])] for m in merged] + [st["box"] for st in statics]
        for b in page_units:
            if not b["single"]:
                continue
            x0, y0, x1, y1 = [v / k for v in b["bbox"]]
            cy = (y0 + y1) / 2
            lim_l, lim_r = pix.width * 0.05, pix.width * 0.95
            for vl in vlines:
                vx = (vl[0] + vl[2]) / 2
                if min(vl[1], vl[3]) < cy < max(vl[1], vl[3]):
                    if vx <= x0 + 2:
                        lim_l = max(lim_l, vx)
                    elif vx >= x1 - 2:
                        lim_r = min(lim_r, vx)
            for o in others_px:
                if o[1] < y1 and o[3] > y0 and not (o[0] >= x0 - 1 and o[2] <= x1 + 1):
                    if o[2] <= x0:
                        lim_l = max(lim_l, o[2])
                    elif o[0] >= x1:
                        lim_r = min(lim_r, o[0])
            gap = b["size"] / k * 0.4
            b["side"] = [round(max(0, x0 - lim_l - gap) * k, 2), round(max(0, lim_r - x1 - gap) * k, 2)]
        # Fassung „neu gesetzt“: Grafikebene (Logo, Stempel, Unterschriften – ohne Schrift und ohne Tabellenlinien),
        # Linien als Vektoren und die Zahlen/Kürzel zum Mittippen
        gfx = erased.copy()
        gfx[band & (gfx.mean(axis=2) < 230)] = 255
        for st in statics:
            sx0, sy0, sx1, sy1 = st["box"]
            sx0, sy0, sx1, sy1 = max(0, sx0 - 4), max(0, sy0 - 6), min(pix.width, sx1 + 4), min(pix.height, sy1 + 6)
            sub = gfx[sy0:sy1, sx0:sx1]
            sub[sub.mean(axis=2) < 215] = 255
        # Text, der neu getippt wird: alle Tinte in seinen Zeilenkästen weg (auch Reste, die die Erkennung nicht sicher las)
        for st in statics:
            if st.get("cell"):
                c = st["cell"]
                gfx[c[1]:c[3], c[0]:c[2]] = 255
        for m in merged:
            if m.get("dens", 0) > 0.025:
                # Text in/an Grafik (Stempel, Unterschrift): Originalpixel bleiben; wird er übersetzt, deckt die
                # neu gesetzte Fassung ihn ab
                for lb in m["lines"]:
                    gfx[max(0, lb[1] - 4):lb[3] + 4, max(0, lb[0] - 4):lb[2] + 4] = img[max(0, lb[1] - 4):lb[3] + 4, max(0, lb[0] - 4):lb[2] + 4]
                continue
            for lb in m["lines"]:
                hh = (lb[3] - lb[1]) * 0.2
                gfx[max(0, int(lb[1] - hh)):int(lb[3] + hh), max(0, lb[0] - 4):lb[2] + 4] = 255
        g2 = gfx.mean(axis=2)
        ink = g2 <= 205
        # Reste von Tabellenlinien (kurze, dünne waagerechte/senkrechte Stücke) im Tabellenbereich entfernen
        # Tabellenbereich = Ausdehnung der senkrechten Rahmenlinien (Logo, Stempel, Unterschriften liegen außerhalb)
        allx = [v for ln in vlines for v in (ln[0], ln[2])]
        ally = [v for ln in vlines for v in (ln[1], ln[3])]
        if len(vlines) >= 2:
            tx0, tx1 = int(max(0, min(allx) - 15)), int(min(pix.width, max(allx) + 15))
            ty0, ty1 = int(max(0, min(ally) - 15)), int(min(pix.height, max(ally) + 15))
            sub = ink[ty0:ty1, tx0:tx1]
            thin = np.zeros_like(sub)
            for ax in (0, 1):  # ax 0: waagerechte Stücke (geringe Höhe), ax 1: senkrechte
                m_ = sub if ax == 0 else sub.T
                th_ = thin if ax == 0 else thin.T
                # Dicke senkrecht zur Linie: Tinte innerhalb ±4 Pixel, aber nicht ±8 → dünner Strich
                up = np.zeros_like(m_)
                up[8:] |= m_[:-8]; up[:-8] |= m_[8:]
                cand = m_ & ~up
                for i in range(cand.shape[0]):
                    row = cand[i]
                    if row.sum() < 25:
                        continue
                    d = np.diff(np.concatenate([[0], row.astype(np.int8), [0]]))
                    for a, b in zip(np.where(d == 1)[0], np.where(d == -1)[0]):
                        if b - a >= 25:
                            th_[max(0, i - 5):i + 6, a:b] |= m_[max(0, i - 5):i + 6, a:b]
            gfx[ty0:ty1, tx0:tx1][thin] = 255
            ink[ty0:ty1, tx0:tx1] &= ~thin
        # einzelne Punkte/Krümel entfernen: nur Tinte behalten, wo in der Umgebung genug Tinte ist
        B = 16
        hb, wb = ink.shape[0] // B, ink.shape[1] // B
        cnt = ink[: hb * B, : wb * B].reshape(hb, B, wb, B).sum(axis=(1, 3))
        nb = cnt.copy()
        nb[1:] += cnt[:-1]; nb[:-1] += cnt[1:]; nb[:, 1:] += cnt[:, :-1]; nb[:, :-1] += cnt[:, 1:]
        keep = np.repeat(np.repeat(nb >= 40, B, axis=0), B, axis=1)
        full = np.zeros_like(ink); full[: hb * B, : wb * B] = keep
        mx, my = int(pix.width * 0.025), int(pix.height * 0.02)  # Scannerränder/Schatten am Blattrand
        full[:my] = False; full[-my:] = False; full[:, :mx] = False; full[:, -mx:] = False
        gfx[~full & (g2 < 250)] = 255
        gfx_name = f"scangfx_{pno}.jpg"
        gfx[gfx.mean(axis=2) > 232] = 255  # Papier überall reinweiß
        Image.fromarray(gfx).save(os.path.join(outdir, gfx_name), quality=85)
        # Grafikzonen (Logo, Stempel, Unterschriften): zusammenhängende Gruppen dichter Kacheln
        gk = (nb >= 40) & (cnt > 0)
        gk[: max(1, my // B)] = False; gk[-max(1, my // B):] = False; gk[:, : max(1, mx // B)] = False; gk[:, -max(1, mx // B):] = False
        graphics, seen = [], np.zeros_like(gk)
        for gy, gx in zip(*np.nonzero(gk)):
            if seen[gy, gx]:
                continue
            stack, comp = [(gy, gx)], []
            seen[gy, gx] = True
            while stack:
                cy_, cx_ = stack.pop()
                comp.append((cy_, cx_))
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        ny, nx = cy_ + dy, cx_ + dx
                        if 0 <= ny < gk.shape[0] and 0 <= nx < gk.shape[1] and gk[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            stack.append((ny, nx))
            if len(comp) >= 12:
                ys_c, xs_c = [c[0] for c in comp], [c[1] for c in comp]
                gb = [min(xs_c) * B, min(ys_c) * B, (max(xs_c) + 1) * B, (max(ys_c) + 1) * B]
                # flache, lange Streifen (gepunktete Ausfüllzeilen, Unterstreichungen) sind keine Bilder,
                # die Text verdrängen dürfen – sie bleiben im Bild, zählen aber nicht als Hindernis
                if gb[3] - gb[1] <= max(2 * B, mh * 1.1) and gb[2] - gb[0] > (gb[3] - gb[1]) * 4:
                    continue
                graphics.append(gb)
        # verkleinertes Seitenbild für die KI-Durchsicht (Text gegen das Bild prüfen)
        ai_name = f"scanai_{pno}.jpg"
        ai_s = 1600 / max(pix.width, pix.height)
        Image.fromarray(img).resize((int(pix.width * ai_s), int(pix.height * ai_s)), Image.LANCZOS).save(os.path.join(outdir, ai_name), quality=80)
        serif_p = bool(page_units and page_units[0]["serif"])
        body_p = sorted(b["size"] for b in page_units)[len(page_units) // 2] if page_units else 10
        scanpages[str(pno)] = {
            "gfx": gfx_name, "zoom": zoom,
            "hlines": [[round(v * k, 2) for v in ln[:4]] + [round(max(0.5, ln[4] * k), 2)] for ln in hlines],
            "vlines": [[round(v * k, 2) for v in ln[:4]] + [round(max(0.5, ln[4] * k), 2)] for ln in vlines],
            "statics": [{"text": st["text"], "bbox": [round(v * k, 2) for v in st["box"]],
                         "size": round(body_p if st.get("incell") or 0.6 * body_p <= st["h"] * k * 0.95 <= 1.45 * body_p else st["h"] * k * 0.95, 1),
                         "bold": False} for st in statics],
            "serif": serif_p,
            "graphics": [[round(v * k, 2) for v in g] for g in graphics],
            "extras": [{"text": ex["text"], "bbox": [round(v * k, 2) for v in ex["box"]], "size": round(body_p if 0.5 * body_p <= ex["h"] * k * 0.95 <= 1.45 * body_p else ex["h"] * k * 0.95, 1)} for ex in extras],
            "ai": {"image": ai_name, "scale": round(ai_s / k, 5), "body": body_p, "base": base_name, "erase": erase_name},
            "size": [round(pix.width * k, 2), round(pix.height * k, 2)],
        }
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"blocks": blocks, "pageCount": doc.page_count, "maxPages": MAX_TRANSLATE_PAGES}, fh, ensure_ascii=False)
    with open(os.path.join(os.path.dirname(os.path.abspath(out_path)), "scanpages.json"), "w", encoding="utf-8") as fh:
        json.dump(scanpages, fh)


_NOT_TEXT = {"logo", "stamp", "signature", "noise"}


def _norm_tok(t):
    import unicodedata
    t = unicodedata.normalize("NFD", t.lower())
    return re.sub(r"[^a-z0-9]", "", t)


def cmd_scanrefine(blocks_path, review_path):
    """Ergebnis der KI-Durchsicht einarbeiten: korrigierter Text, Rolle, Ausrichtung, Fettdruck je Zeile.
    Falsch erkannte Stellen (Logo-/Stempelteile) werden verworfen und ihre Pixel in den Seitenbildern
    zurückgeholt; von der KI bestätigte unsichere Stellen werden zu normalen Zeilen bzw. Zahlen."""
    import numpy as np
    from difflib import SequenceMatcher
    from PIL import Image
    base_dir = os.path.dirname(os.path.abspath(blocks_path))
    with open(blocks_path, encoding="utf-8") as fh:
        data = json.load(fh)
    with open(review_path, encoding="utf-8") as fh:
        review = json.load(fh)
    sp_path = os.path.join(base_dir, "scanpages.json")
    with open(sp_path, encoding="utf-8") as fh:
        scanpages = json.load(fh)
    imgs = {}

    def arr(name):
        if name not in imgs:
            imgs[name] = np.asarray(Image.open(os.path.join(base_dir, name)).convert("RGB")).copy()
        return imgs[name]

    def region(info, bb, pad=4):
        z = info["zoom"]
        x0, y0, x1, y1 = [int(round(v * z)) for v in bb]
        return max(0, x0 - pad), max(0, y0 - pad), x1 + pad, y1 + pad

    def restore(info, bb):
        """Originalpixel (gereinigte Seite) zurück in Grafik- und Radierbild – z. B. Logo-Teile."""
        x0, y0, x1, y1 = region(info, bb)
        src = arr(info["ai"]["base"])
        for name in (info["gfx"], info["ai"]["erase"]):
            arr(name)[y0:y1, x0:x1] = src[y0:y1, x0:x1]

    def wipe(info, bb):
        """Schrift an dieser Stelle aus Grafik- und Radierbild entfernen (sie wird neu gesetzt)."""
        x0, y0, x1, y1 = region(info, bb, 5)
        for name in (info["gfx"], info["ai"]["erase"]):
            a = arr(name)
            sub = a[y0:y1, x0:x1]
            sub[sub.mean(axis=2) < 235] = 255  # auch hellgraue Kantenpixel, sonst bleibt ein Schatten

    # alle korrigierten Texte je Seite – um verworfene Stücke zu erkennen, deren Inhalt die KI einer
    # Nachbar-ID zugeschlagen hat (dann sind sie Duplikate und müssen weg, nicht zurück ins Bild)
    page_texts = {}
    for key, rv in review.items():
        t = str((rv or {}).get("text") or "")
        m = re.match(r"[bsx](\d+)", key)
        if key.startswith("b"):
            bi = int(key[1:]) if key[1:].isdigit() else -1
            pg = data["blocks"][bi].get("page") if 0 <= bi < len(data["blocks"]) else None
        else:
            pg = int(m.group(1)) if m else None
        page_texts.setdefault(str(pg), []).append(_norm_tok(t))

    def drop(info, pno, ocr_text, bb, role):
        n = _norm_tok(ocr_text)
        dup = len(n) >= 4 and any(n in t for t in page_texts.get(str(pno), []) if t)
        in_gfx = any(g[0] < bb[2] and g[2] > bb[0] and g[1] < bb[3] and g[3] > bb[1] for g in info.get("graphics", []))
        if role in _NOT_TEXT and in_gfx and not dup:
            restore(info, bb)  # Teil von Logo/Stempel: Bild wieder vollständig machen
        else:
            wipe(info, bb)  # Duplikat oder Schmutz: weg

    def dark_wipe(info, bb):
        """Nur die dunkle Druckschrift entfernen – ein darunterliegender (hellerer) Stempel bleibt stehen."""
        x0, y0, x1, y1 = region(info, bb, 4)
        for name in (info["gfx"], info["ai"]["erase"]):
            a = arr(name)
            sub = a[y0:y1, x0:x1]
            m_ = sub.mean(axis=2) < 125
            # leicht verbreitern (Kantenpixel der Buchstaben)
            m2 = m_.copy()
            for _ in range(max(3, int((y1 - y0) * 0.08))):  # Kantenbreite wächst mit der Schriftgröße
                t_ = m2.copy()
                t_[1:] |= m2[:-1]; t_[:-1] |= m2[1:]; t_[:, 1:] |= m2[:, :-1]; t_[:, :-1] |= m2[:, 1:]
                m2 = t_
            sub[m2 & (sub.mean(axis=2) < 235)] = 255

    out = []
    for i, b in enumerate(data["blocks"]):
        rv = review.get(f"b{i}")
        info = scanpages.get(str(b.get("page")))
        if not b.get("scanned") or rv is None or info is None:
            out.append(b)
            continue
        t = str(rv.get("text") or "").strip()
        role = str(rv.get("role") or "text")
        if not t or role in _NOT_TEXT:
            drop(info, b["page"], b["text"], b.get("ebox") or b["bbox"], role)
            continue
        if b.get("single", True) and b.get("words"):
            toks = [_norm_tok(x) for x in t.split()]
            toks = [x for x in toks if x]

            def hit(w):
                n = _norm_tok(w[0])
                return bool(n) and any(n == x or (len(n) >= 3 and SequenceMatcher(None, n, x).ratio() >= 0.6) for x in toks)

            ws = b["words"]
            ocr_n = [_norm_tok(w[0]) for w in ws]
            # hat die KI Wörter eingesetzt, die die Erkennung nicht (richtig) gelesen hatte?
            b["_gained"] = any(x and not any(x == o_ or SequenceMatcher(None, x, o_).ratio() >= 0.6 for o_ in ocr_n) for x in toks)
            lo, hi = 0, len(ws)
            while lo < hi and not hit(ws[lo]):
                lo += 1
            while hi > lo and not hit(ws[hi - 1]):
                hi -= 1
            if lo < hi and (lo > 0 or hi < len(ws)):
                kept = ws[lo:hi]
                eb = b.get("ebox") or b["bbox"]
                nb = [min(w[1] for w in kept), eb[1], max(w[3] for w in kept), eb[3]]
                # Abgeschnittene Wörter: Hat die KI dafür ein eigenes Wort eingesetzt (z. B. „CDE“ → „Le“), war es
                # nur falsch gelesen → mit radieren. Sonst war es Logo/Stempel (z. B. „EN“) → Bild wiederherstellen.
                kept_n = [_norm_tok(w[0]) for w in kept]
                misread = any(x and not any(x == k_ or SequenceMatcher(None, x, k_).ratio() >= 0.6 for k_ in kept_n) for x in toks)
                fix = wipe if misread else restore
                vp = b.get("vpad", 0)
                if nb[0] > eb[0] + 1:
                    fix(info, [eb[0] - 3, eb[1] - vp, nb[0] - 2, eb[3] + vp])
                if nb[2] < eb[2] - 1:
                    fix(info, [nb[2] + 2, eb[1] - vp, eb[2] + 3, eb[3] + vp])
                if misread:
                    nb = [min(nb[0], eb[0]), nb[1], max(nb[2], eb[2]), nb[3]]  # Platz für das ergänzte Wort
                b["ebox"] = nb
                b["bbox"] = [max(nb[0], b["bbox"][0]) if b["bbox"][0] > eb[0] + 0.5 else nb[0], nb[1], nb[2], nb[3]]
                b["words"] = kept
        gained_left = gained_right = 0
        if b.get("single", True) and b.get("words") and b.get("_gained"):
            ocr_n2 = [_norm_tok(w[0]) for w in b["words"]]
            tt = [x for x in t.split() if _norm_tok(x)]
            ok = [any(_norm_tok(x) == o_ or SequenceMatcher(None, _norm_tok(x), o_).ratio() >= 0.6 for o_ in ocr_n2) for x in tt]
            i_ = 0
            while i_ < len(tt) and not ok[i_]:
                gained_left += len(tt[i_]) + 1
                i_ += 1
            j_ = len(tt) - 1
            while j_ >= i_ and not ok[j_]:
                gained_right += len(tt[j_]) + 1
                j_ -= 1
        # ergänzte Zeichen ohne Buchstaben/Ziffern am Zeilenende („70,2 %“, „…, 2026.“): zählen auch, sonst
        # bleibt das Original-„%“ stehen und erscheint neben dem übersetzten doppelt
        if b.get("single", True) and b.get("words"):
            ocr_raw = " ".join(w[0] for w in b["words"]).strip()
            m_end = re.search(r"[%€$£°§#*+]+\s*$", t.strip())
            if m_end and not re.search(re.escape(m_end.group(0).strip()) + r"\s*$", ocr_raw):
                gained_right = max(gained_right, len(m_end.group(0).strip()) + 1)
                b["_gained"] = True
        if b.get("single", True) and (gained_left or gained_right or len(_norm_tok(t)) >= len(_norm_tok(b["text"])) + 3):
            # die KI hat Wörter ergänzt, die die Erkennung nicht hatte: die Tinte dieser Zeile links/rechts
            # verfolgen, damit sie mit radiert und nicht doppelt sichtbar wird
            eb = list(b.get("ebox") or b["bbox"])
            z = info["zoom"]
            g = arr(info["ai"]["base"]).mean(axis=2)
            y0p, y1p = int(eb[1] * z), int(eb[3] * z) + 1
            hpx = max(4, y1p - y0p)
            band = (g[max(0, y0p):y1p] < 160).any(axis=0)
            x0p, x1p = int(eb[0] * z), int(eb[2] * z)
            stop = np.zeros(len(band), dtype=bool)
            cyp = (eb[1] + eb[3]) / 2
            for l in info.get("vlines", []):
                if min(l[1], l[3]) < cyp < max(l[1], l[3]):
                    stop[max(0, int((l[0] + l[2]) / 2 * z) - 3):int((l[0] + l[2]) / 2 * z) + 4] = True
            for o in data["blocks"]:
                if o is b or o.get("page") != b.get("page"):
                    continue
                ob = o.get("ebox") or o["bbox"]
                if ob[1] < eb[3] and ob[3] > eb[1]:
                    stop[max(0, int(ob[0] * z)):int(ob[2] * z) + 1] = True
            band &= ~stop
            band[stop] = False
            # höchstens so weit, wie die ergänzten Zeichen Platz brauchen (nicht in Stempel/Nachbarn hinein)
            per = b["size"] * z * 0.7
            max_r = x1p + (gained_right * per + b["size"] * z if gained_right else (len(band) if not gained_left else 0))
            max_l = x0p - (gained_left * per + b["size"] * z if gained_left else (len(band) if not gained_right else 0))
            gap = 0
            while x1p < min(len(band) - 1, max_r) and gap < hpx * 1.2 and not stop[x1p + 1]:
                x1p += 1
                gap = 0 if band[x1p] else gap + 1
            x1p -= gap
            gap = 0
            while x0p > max(0, max_l) and gap < hpx * 1.2 and not stop[x0p - 1]:
                x0p -= 1
                gap = 0 if band[x0p] else gap + 1
            x0p += gap
            ne = [round(x0p / z, 2), eb[1], round(x1p / z, 2), eb[3]]
            if ne[0] < eb[0] - 1 or ne[2] > eb[2] + 1:
                # nicht in fremde Zeilen/Grafik laufen lassen
                if True:  # Weite ist durch die ergänzten Zeichen begrenzt
                    # auf freiem Papier ganz radieren (auch die hellgrauen Kantenpixel – sonst bleibt bei großer,
                    # fetter Schrift ein „Geisterwort“); nur über Logo/Stempel die schonende Variante
                    on_gfx = any(g_[0] < ne[2] and g_[2] > ne[0] and g_[1] < ne[3] and g_[3] > ne[1]
                                 for g_ in info.get("graphics", []))
                    (dark_wipe if on_gfx else wipe)(info, ne)
                    b["ebox"] = ne
                    b["bbox"] = [min(b["bbox"][0], ne[0]), b["bbox"][1], max(b["bbox"][2], ne[2]), b["bbox"][3]]
        if b.get("graphic") and role != "name":
            # Text an einer Grafik (z. B. Amtsbezeichnung über dem Stempel): Schrift aus dem Bild nehmen und
            # neu tippen – der Stempel darunter bleibt, statt von einem weißen Kasten zerschnitten zu werden
            dark_wipe(info, b.get("ebox") or b["bbox"])
            b["graphic"] = False
        b["text"] = t
        b["markup"] = html.escape(t, quote=False)
        b["role"] = role
        b["reviewed"] = True
        if rv.get("align") in ("left", "center", "right") and b.get("single", True):
            b["align"] = rv["align"]
        if isinstance(rv.get("bold"), bool):
            b["bold"] = rv["bold"]
        out.append(b)

    for pno, info in scanpages.items():
        pr = review.get(f"p{pno}")
        if pr and isinstance(pr.get("serif"), bool):
            # Schriftart laut KI (sicherer als die Strichmessung bei kleinen oder blassen Scans)
            info["serif"] = pr["serif"]
            for b in out:
                if str(b.get("page")) == pno and b.get("scanned"):
                    b["serif"] = pr["serif"]
                    b["font"] = "Times" if pr["serif"] else "Helvetica"
        tmpl = next((b for b in out if str(b.get("page")) == pno and b.get("scanned")), None)
        stat = []
        for j, st in enumerate(info.get("statics", [])):
            rv = review.get(f"s{pno}_{j}")
            if rv is not None:
                t = str(rv.get("text") or "").strip()
                m_dup = re.fullmatch(r"(\S+)(?: \1)+", st["text"].strip())
                if not t and m_dup and re.search(r"\d", m_dup.group(1)):
                    t = m_dup.group(1)  # „3 3“ = doppelt gelesene 3
                if not t or rv.get("role") in _NOT_TEXT:
                    restore(info, st["bbox"])
                    continue
                st["text"] = t
                st["reviewed"] = True
                if isinstance(rv.get("bold"), bool):
                    st["bold"] = rv["bold"]
            stat.append(st)
        for j, ex in enumerate(info.get("extras", [])):
            rv = review.get(f"x{pno}_{j}")
            if rv is None:
                continue
            t = str(rv.get("text") or "").strip()
            role = str(rv.get("role") or "text")
            if not t or role in _NOT_TEXT:
                n = _norm_tok(ex["text"])
                eb_ = ex["bbox"]
                # direkt neben einer Zeile, in die die KI ein fehlendes Wort eingesetzt hat (z. B. „Le“)?
                if (len(n) >= 4 and any(n in tt for tt in page_texts.get(pno, []) if tt)):
                    wipe(info, eb_)  # steckt schon in einer anderen Zeile → Duplikat weg
                continue
            in_big_gfx = any(g_[0] < ex["bbox"][2] and g_[2] > ex["bbox"][0] and g_[1] < ex["bbox"][3] and g_[3] > ex["bbox"][1]
                             for g_ in info.get("graphics", []))
            if in_big_gfx and len(t) < 3 and role not in ("table", "field"):
                continue  # ein, zwei „Zeichen“ in Unterschrift/Stempel/Logo: Fehlerkennung, Bild bleibt
            wipe(info, ex["bbox"])
            if len(re.findall(r"[^\W\d_]", t)) >= 2 and tmpl is not None:
                nb = dict(tmpl)
                for key in ("_split", "translation", "side", "markup"):
                    nb.pop(key, None)
                nb.update({
                    "bbox": list(ex["bbox"]), "ebox": list(ex["bbox"]), "text": t, "markup": html.escape(t, quote=False),
                    "size": ex["size"], "single": True, "graphic": False, "role": role, "reviewed": True,
                    "align": rv.get("align") if rv.get("align") in ("left", "center", "right") else "left",
                    "bold": bool(rv.get("bold")), "vpad": 0, "words": [[t] + list(ex["bbox"])], "side": [0, 0],
                })
                out.append(nb)
            else:
                stat.append({"text": t, "bbox": list(ex["bbox"]), "size": ex["size"], "bold": bool(rv.get("bold"))})
        info["statics"] = stat
        info["reviewed"] = True

    # Stücke derselben gedruckten Zeile (z. B. „B.P. 8251“ + „KINSHASA 1 – R.D.C.“) zu einer Zeile verbinden,
    # sonst würden beide auf dieselbe Mittelachse gesetzt und sich überdecken
    def same_row(a, c):
        ea, ec = a.get("ebox") or a["bbox"], c.get("ebox") or c["bbox"]
        ov = min(ea[3], ec[3]) - max(ea[1], ec[1])
        return ov > min(ea[3] - ea[1], ec[3] - ec[1]) * 0.5

    merged_out, used = [], set()
    for i, a in enumerate(out):
        if i in used:
            continue
        if not (a.get("scanned") and a.get("reviewed") and a.get("single", True) and a.get("role") in ("header", "title", "field", "text")):
            merged_out.append(a)
            continue
        info = scanpages.get(str(a.get("page")))
        group = [a]
        for j in range(i + 1, len(out)):
            c = out[j]
            if j in used or c.get("page") != a.get("page") or not (c.get("scanned") and c.get("reviewed") and c.get("single", True)):
                continue
            if c.get("role") != a.get("role") or not same_row(a, c):
                continue
            ea, ec = a.get("ebox") or a["bbox"], c.get("ebox") or c["bbox"]
            gap = max(ec[0] - ea[2], ea[0] - ec[2])
            if gap < a["size"] * 3 and not any(min(l[1], l[3]) < (ea[1] + ea[3]) / 2 < max(l[1], l[3]) and min(ea[2], ec[2]) - 2 < (l[0] + l[2]) / 2 < max(ea[0], ec[0]) + 2 for l in (info or {}).get("vlines", [])):
                group.append(c)
                used.add(j)
        if len(group) > 1:
            group.sort(key=lambda g_: (g_.get("ebox") or g_["bbox"])[0])
            eb = [min((g_.get("ebox") or g_["bbox"])[0] for g_ in group), min((g_.get("ebox") or g_["bbox"])[1] for g_ in group),
                  max((g_.get("ebox") or g_["bbox"])[2] for g_ in group), max((g_.get("ebox") or g_["bbox"])[3] for g_ in group)]
            if info:
                wipe(info, eb)  # auch Striche/Reste zwischen den Stücken
            a = dict(group[0])
            a["text"] = " ".join(g_["text"] for g_ in group)
            a["markup"] = html.escape(a["text"], quote=False)
            a["ebox"] = eb
            a["bbox"] = [min(g_["bbox"][0] for g_ in group), eb[1], max(g_["bbox"][2] for g_ in group), eb[3]]
            a["words"] = [w for g_ in group for w in (g_.get("words") or [])]
            a["size"] = max(g_["size"] for g_ in group)  # Bruchstücke („–“) haben oft eine zu kleine gemessene Größe
            if any(g_.get("align") == "center" for g_ in group):
                a["align"] = "center"
        merged_out.append(a)
    out = merged_out

    for pno, info in scanpages.items():
        name = info["gfx"]
        a = arr(name)
        gm = a.mean(axis=2)
        # helle Krümel/Halos ohne dunklen Kern in der Nähe (Reste radierter Buchstaben) → weiß
        dark = gm < 150
        near = dark.copy()
        for _ in range(4):
            t_ = near.copy()
            t_[1:] |= near[:-1]; t_[:-1] |= near[1:]; t_[:, 1:] |= near[:, :-1]; t_[:, :-1] |= near[:, 1:]
            near = t_
        prot = np.zeros_like(near)
        z = info["zoom"]
        big = info["ai"].get("body", 10) * z * 3
        for g_ in info.get("graphics", []):
            x0, y0, x1, y1 = [int(v * z) for v in g_]
            if x1 - x0 > big and y1 - y0 > big:
                prot[max(0, y0):y1, max(0, x0):x1] = True  # Logo/Stempel/Unterschrift: helle Teile gehören dazu
        a[(gm < 250) & ~near & ~prot] = 255
        a[a.mean(axis=2) > 232] = 255  # Papier überall reinweiß (keine helleren/dunkleren Rechtecke)
        # Grafikzonen, die nach dem Radieren leer sind (waren nur Textreste), nicht mehr als Hindernis zählen
        z = info["zoom"]
        keep_g = []
        for g_ in info.get("graphics", []):
            x0, y0, x1, y1 = [int(v * z) for v in g_]
            sub = a[max(0, y0):y1, max(0, x0):x1]
            if sub.size and (sub.mean(axis=2) < 150).mean() > 0.01:
                keep_g.append(g_)
        info["graphics"] = keep_g
    for name, a in imgs.items():
        if name.startswith("scangfx_"):
            a[a.mean(axis=2) > 232] = 255
        Image.fromarray(a).save(os.path.join(base_dir, name), quality=88)
    data["blocks"] = out
    with open(blocks_path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    with open(sp_path, "w", encoding="utf-8") as fh:
        json.dump(scanpages, fh)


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


def _straight_lines(info):
    """Tabellenlinien exakt waagerecht/senkrecht (gemittelt) – für die Platzierung und die neu gesetzte Fassung."""
    hl = [[min(l[0], l[2]), (l[1] + l[3]) / 2, max(l[0], l[2]), (l[1] + l[3]) / 2, l[4]] for l in info.get("hlines", [])]
    vl = [[(l[0] + l[2]) / 2, min(l[1], l[3]), (l[0] + l[2]) / 2, max(l[1], l[3]), l[4]] for l in info.get("vlines", [])]
    return hl, vl


def _scan_line_y0(b, size, hl, others=None):
    """Oberkante des Textkastens für eine einzeilige Scan-Zeile:
    - in einer Tabellenzelle: genau mittig zwischen der Linie darüber und darunter
    - sonst: auf der Grundlinie des Originals (Unterkante der Buchstaben ohne Unterlängen)."""
    eb = b.get("ebox") or b["bbox"]
    cx, cy = (eb[0] + eb[2]) / 2, (eb[1] + eb[3]) / 2
    above = [l[1] for l in hl if l[0] - 4 <= cx <= l[2] + 4 and l[1] < cy - size * 0.15]
    below = [l[1] for l in hl if l[0] - 4 <= cx <= l[2] + 4 and l[1] > cy + size * 0.15]
    if above and below:
        a, c = max(above), min(below)
        # mehrere Zeilen in derselben Zelle (z. B. „Moyenne“ / „(sur 20)“): nicht alle in die Mitte setzen
        crowded = any(o is not b and a < ((o.get("ebox") or o["bbox"])[1] + (o.get("ebox") or o["bbox"])[3]) / 2 < c
                      and min((o.get("ebox") or o["bbox"])[2], eb[2]) - max((o.get("ebox") or o["bbox"])[0], eb[0]) > 0
                      for o in (others or []))
        if size * 1.1 <= c - a <= size * 3.2 and not crowded:
            return (a + c) / 2 - size * 0.615
    words = [w for w in (b.get("words") or []) if len(w) >= 5]
    flat = [w[4] for w in words if not re.search(r"[gjpqyQ(),;/]", w[0])]
    if flat:
        base = sorted(flat)[len(flat) // 2]
    else:
        base = eb[3] - size * 0.2
    return base - size * 0.966


def _retype_page(page, pblocks, info, fonts, chars, note, base_dir, word=False):
    """Fassung „neu gesetzt“ für eine gescannte Seite: weißes Blatt, Logo/Stempel/Unterschriften als Bild an
    ihrer Stelle, Tabellenrahmen als gerade Linien, sämtlicher Text sauber getippt – in EINER Schriftfamilie,
    einheitlicher Farbe und festen Größen je Rolle (Kopf, Titel, Text, Tabelle).
    word=True (für PDF → Word): Grafiken als einzelne Bilder statt eines ganzseitigen Bildes – ein Bild über die
    ganze Seite würde Word als Hintergrund unter den Text legen und die Tabellen-/Absatzerkennung stören."""
    page.add_redact_annot(page.rect, fill=(1, 1, 1))
    page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_REMOVE, graphics=pymupdf.PDF_REDACT_LINE_ART_REMOVE_IF_TOUCHED)
    if not word:
        page.insert_image(page.rect, filename=os.path.join(base_dir, info["gfx"]))
    else:
        import io
        import numpy as np
        from PIL import Image
        gim = Image.open(os.path.join(base_dir, info["gfx"])).convert("RGB")
        kx, ky = gim.width / page.rect.width, gim.height / page.rect.height
        for g in info.get("graphics", []):
            gr = pymupdf.Rect(g) & page.rect
            if gr.width < 6 or gr.height < 6:
                continue
            crop = gim.crop((int(gr.x0 * kx), int(gr.y0 * ky), int(gr.x1 * kx), int(gr.y1 * ky)))
            a_ = np.asarray(crop.convert("L"))
            if (a_ < 200).mean() < 0.003:
                continue  # leer (Text wurde herausgenommen)
            buf = io.BytesIO()
            crop.save(buf, format="PNG")
            page.insert_image(gr, stream=buf.getvalue())
    ink = (0.1, 0.1, 0.1)
    reviewed = info.get("reviewed")
    hl, vl = _straight_lines(info)
    graphics = [pymupdf.Rect(g) for g in info.get("graphics", [])]
    _sz = sorted(b["size"] for b in pblocks if b.get("single", True)) or [10]
    body_guess = _sz[len(_sz) // 2]

    def through_text(y, x0, x1):
        # eine „Linie“ quer durch die Mitte einer Textzeile ist ein Erkennungsfehler (Unterstreichung, Rest)
        for b in pblocks:
            bx0, by0, bx1, by1 = (b.get("ebox") or b["bbox"])
            hh = by1 - by0
            if min(bx1, x1) - max(bx0, x0) > (bx1 - bx0) * 0.5 and by0 + hh * 0.3 < y < by1 - hh * 0.25:
                return True
        return False

    hl = [l for l in hl if not through_text(l[1], l[0], l[2])]
    if len(vl) >= 2:
        _ty0, _ty1 = min(l[1] for l in vl) - 8, max(l[3] for l in vl) + 8
        _tx0, _tx1 = min(l[0] for l in vl) - 30, max(l[0] for l in vl) + 30
    else:
        _ty0 = _ty1 = _tx0 = _tx1 = None

    def under_text(l):
        if _ty0 is not None and _ty0 <= l[1] <= _ty1 and l[0] >= _tx0 and l[2] <= _tx1:
            return False  # Tabellenlinien bleiben
        for b in pblocks:
            bx0, by0, bx1, by1 = (b.get("ebox") or b["bbox"])
            if by0 < l[1] < by1 + (by1 - by0) * 0.35 and min(bx1, l[2]) - max(bx0, l[0]) > (l[2] - l[0]) * 0.6:
                return True
        return False

    hl = [l for l in hl if not under_text(l)]
    # regelmäßiges Tabellenraster: Zeilenlinien, die an senkrechten Linien enden, laufen über die ganze Tabelle;
    # kurze Stücke ohne Anschluss (Unterstreichungsreste, Bruchstücke) fallen im Tabellenbereich weg
    long_hl = [l for l in hl if (l[2] - l[0]) > page.rect.width * 0.25]
    if len(vl) >= 2 or len(long_hl) >= 3:
        xs_ = [l[0] for l in vl] + [l[0] for l in long_hl] + [l[2] for l in long_hl]
        ys_ = [l[1] for l in vl] + [l[3] for l in vl] + [l[1] for l in long_hl]
        tx0, tx1 = min(xs_), max(xs_)
        ty0, ty1 = min(ys_), max(ys_)

        def touches(x, y):
            return any(abs(l[0] - x) <= 8 and l[1] - 8 <= y <= l[3] + 8 for l in vl)

        grid = []
        for l in hl:
            inside = ty0 - 8 <= l[1] <= ty1 + 8 and l[0] >= tx0 - 30 and l[2] <= tx1 + 30
            if not inside or len(vl) < 2:  # ohne Spaltenlinien: Zeilenlinien unverändert übernehmen
                grid.append(l)
                continue
            a, c = touches(l[0], l[1]), touches(l[2], l[1])
            if a and c:
                lft = [v[0] for v in vl if v[1] - 8 <= l[1] <= v[3] + 8]
                grid.append([min(lft + [l[0]]), l[1], max(lft + [l[2]]), l[1], l[4]])
            elif a or c:
                grid.append(l) if (l[2] - l[0]) > (tx1 - tx0) * 0.5 else None
        # Duplikate nach dem Verlängern entfernen
        hl = []
        for l in sorted(grid, key=lambda l: l[1]):
            if hl and abs(hl[-1][1] - l[1]) < 6 and min(hl[-1][2], l[2]) - max(hl[-1][0], l[0]) > 0:
                hl[-1] = [min(hl[-1][0], l[0]), hl[-1][1], max(hl[-1][2], l[2]), hl[-1][1], hl[-1][4]]
            else:
                hl.append(l)
        # oberste Tabellenlinie und Spaltenlinien: über die ganze Tabellenbreite bzw. bis zum oberen Rand
        tab = [l for l in hl if ty0 - 8 <= l[1] <= ty1 + 8]
        if tab:
            top = min(tab, key=lambda l: l[1])
            top[0], top[2] = min(top[0], tx0), max(top[2], tx1)
            for v in vl:
                if True:
                    above = [l[1] for l in tab if l[1] < v[1] - 4]
                    nxt = max(above) if above else None
                    if nxt is not None and nxt == top[1] and v[1] - nxt < body_guess * 4:
                        v[1] = nxt

        # Linierte Tabelle mit lückenhaft erkannten Zeilenlinien (blasser Druck): Zeilen der Tabelle aus dem Text
        # ableiten und zwischen ALLEN Zeilen eine durchgehende Linie ziehen – wenn schon die meisten Zwischenräume
        # eine Linie haben, hat sie das Original auch an den übrigen
        def _cy(b):
            e_ = b.get("ebox") or b["bbox"]
            return (e_[1] + e_[3]) / 2
        band = [b for b in pblocks if ty0 < _cy(b) < ty1]
        if len(vl) < 3:
            # Rahmen nur teilweise erkannt (blasser Druck): die Tabelle reicht so weit wie ihr Text in diesem Band
            near = [b for b in band if (b.get("ebox") or b["bbox"])[2] > tx0 - page.rect.width * 0.5]
            if near:
                tx0 = min(tx0, min((b.get("ebox") or b["bbox"])[0] for b in near) - 4)
                tx1 = max(tx1, max((b.get("ebox") or b["bbox"])[2] for b in near) + 4)
        rows_y = sorted(_cy(b) for b in band if tx0 - 10 < (b.get("ebox") or b["bbox"])[0] < tx1)
        rows_y += [(st_[1] + st_[3]) / 2 for st_ in [s_.get("bbox") for s_ in info.get("statics", [])] if st_
                   and ty0 < (st_[1] + st_[3]) / 2 < ty1 and tx0 - 10 < st_[0] < tx1]
        rows_y.sort()
        rows = []
        for y_ in rows_y:
            if rows and y_ - rows[-1][-1] < body_guess * 0.6:
                rows[-1].append(y_)
            else:
                rows.append([y_])
        centers_r = [sum(r) / len(r) for r in rows]
        tab_h = [l for l in hl if ty0 - 8 <= l[1] <= ty1 + 8 and (l[2] - l[0]) > (tx1 - tx0) * 0.3]
        if len(centers_r) >= 4:
            gaps_r = list(zip(centers_r, centers_r[1:]))
            has = [any(a_ < l[1] < c_ for l in tab_h) for a_, c_ in gaps_r]
            share = sum(has) / len(has)
            if 0.4 <= share < 1:
                centers_all = [_cy(b) for b in band] + [(st_["bbox"][1] + st_["bbox"][3]) / 2 for st_ in info.get("statics", [])]
                for (a_, c_), h_ in zip(gaps_r, has):
                    y_new = (a_ + c_) / 2
                    # Text, der genau auf der Höhe der neuen Linie steht, ist in einer zweizeiligen Zelle mittig
                    # gesetzt (Kopfzeile „Points obtenus / (sur 20)“) → dort ist keine Zeilentrennung
                    if any(abs(c__ - y_new) < max((c_ - a_) * 0.3, body_guess * 0.45) for c__ in centers_all):
                        continue
                    if not h_ and c_ - a_ < body_guess * 3.5:
                        # nur wo die Zeilen eng beieinander liegen (keine Lücke für einen Absatz o. Ä.)
                        hl.append([tx0, (a_ + c_) / 2, tx1, (a_ + c_) / 2, 1.0])
                for l in tab_h:
                    l[0], l[2] = min(l[0], tx0), max(l[2], tx1)
            elif share < 0.4 and len(tab_h) >= 1:
                # Gitter zu lückenhaft erkannt, um es sicher zu ergänzen: lieber eine saubere Tabelle ohne Linien
                # als ein halbes Gitter mit Linienstücken mitten zwischen den Zeilen
                hl = [l for l in hl if not (ty0 - 8 <= l[1] <= ty1 + 8 and l[0] >= tx0 - 30 and l[2] <= tx1 + 30)]
                vl = [v for v in vl if not (tx0 - 8 <= v[0] <= tx1 + 8 and v[1] >= ty0 - 30 and v[3] <= ty1 + 30)]
        # Zellen mit neu getipptem Inhalt ganz weiß machen (Reste wie „%“, „:“ oder halbe Ziffern aus dem Scan weg);
        # Zellen ohne erkannten Inhalt behalten das Originalbild
        ys = sorted(set(round(l[1], 1) for l in hl if ty0 - 8 <= l[1] <= ty1 + 8))
        xs = sorted(set(round(v[0], 1) for v in vl))
        typed = [((b.get("ebox") or b["bbox"])[0] + (b.get("ebox") or b["bbox"])[2]) / 2 for b in pblocks]
        centers = [(((b.get("ebox") or b["bbox"])[0] + (b.get("ebox") or b["bbox"])[2]) / 2, ((b.get("ebox") or b["bbox"])[1] + (b.get("ebox") or b["bbox"])[3]) / 2)
                   for b in pblocks if b.get("role") != "name"] + [((st["bbox"][0] + st["bbox"][2]) / 2, (st["bbox"][1] + st["bbox"][3]) / 2) for st in info.get("statics", [])]
        for ya, yb in zip(ys, ys[1:]):
            for xa, xb in zip(xs, xs[1:]):
                if any(xa < cx_ < xb and ya < cy_ < yb for cx_, cy_ in centers):
                    page.draw_rect(pymupdf.Rect(xa + 1.5, ya + 1.5, xb - 1.5, yb - 1.5), color=None, fill=(1, 1, 1), width=0)
    for x0, y0, x1, y1, th in hl + vl:
        page.draw_line((x0, y0), (x1, y1), color=ink, width=min(1.6, max(0.6, th)))
    serif = info.get("serif")
    probe = {"font": "Times" if serif else "Helvetica", "serif": serif, "mono": False}
    allchars = set()
    for b in pblocks:
        allchars.update(c for c in (b.get("translation") or b["text"]) if not c.isspace())
    for st in info.get("statics", []):
        allchars.update(st["text"])
    family = fonts.family_for(probe, allchars | chars)
    css = "\n".join(fonts.css)

    def put(rect, markup, size, bold, align):
        style = (f"font-family: {family}; font-size: {size}px; color: #1a1a1a; text-align: {align};"
                 f" font-weight: {'bold' if bold else 'normal'}; line-height: 1.15;")
        try:
            page.insert_htmlbox(rect, f'<div style="{style}">{markup}</div>', css=css, archive=fonts.archive)
        except (OverflowError, ValueError):
            pass

    # feste Größen: Text/Tabelle = Grundschrift; Kopfzeilen untereinander gleich groß; Titel bleibt groß
    singles = sorted(b["size"] for b in pblocks if b.get("single", True)) or [10]
    body = singles[len(singles) // 2]
    heads = sorted(b["size"] for b in pblocks if b.get("role") == "header")
    head = heads[len(heads) // 2] if heads else body

    # Zeilenabstand begrenzt die Schriftgröße: aufeinanderfolgende Zeilen dürfen sich nie berühren
    def pitch_cap(b):
        eb = b.get("ebox") or b["bbox"]
        cy = (eb[1] + eb[3]) / 2
        gaps = []
        for o in pblocks:
            if o is b:
                continue
            ob = o.get("ebox") or o["bbox"]
            if min(ob[2], eb[2]) - max(ob[0], eb[0]) <= 0:
                continue
            d = abs((ob[1] + ob[3]) / 2 - cy)
            if d > 1:
                gaps.append(d)
        above = [l[1] for l in hl if l[0] - 4 <= (eb[0] + eb[2]) / 2 <= l[2] + 4 and l[1] < cy]
        below = [l[1] for l in hl if l[0] - 4 <= (eb[0] + eb[2]) / 2 <= l[2] + 4 and l[1] > cy]
        if above and below:
            gaps.append((min(below) - max(above)) * 1.05)
        return min(gaps) * 0.8 if gaps else 1e9

    # einheitlich je Rolle: der typische (mittlere) Zeilenabstand der Rolle begrenzt alle Zeilen dieser Rolle gleich
    _caps = {}
    for b_ in pblocks:
        if b_.get("single", True):
            _caps.setdefault(b_.get("role") or "text", []).append(pitch_cap(b_))
    role_cap = {r: sorted(v)[len(v) // 2] for r, v in _caps.items() if v}

    def size_of(b):
        if b.get("role") == "title":
            return _size_of(b)  # der Titel steht frei und bleibt groß
        return min(_size_of(b), max(4.0, role_cap.get(b.get("role") or "text", 1e9)))

    def _size_of(b):
        role, sz = b.get("role"), b["size"]
        if role == "title":
            return max(sz, body * 1.3)
        if role == "header":
            return head if head * 0.5 <= sz <= head * 1.5 else sz
        return body if body * 0.45 <= sz <= body * 1.3 else sz

    # gemeinsame Mittelachse der zentrierten Kopf-/Titelzeilen
    cent = sorted(((b.get("ebox") or b["bbox"])[0] + (b.get("ebox") or b["bbox"])[2]) / 2
                  for b in pblocks if b.get("align") == "center" and b.get("role") in ("header", "title"))
    axis = cent[len(cent) // 2] if cent else None
    W = page.rect.width
    margin = W * 0.05

    def limits(y0, y1, x_ref):
        """Freier Bereich links/rechts von x_ref auf Höhe y0–y1: Seitenrand, Grafiken, senkrechte Linien."""
        L, Rr = margin, W - margin
        for g in graphics:
            if min(y1, g.y1) - max(y0, g.y0) > (y1 - y0) * 0.35:
                if g.x1 <= x_ref:
                    L = max(L, g.x1 + 4)
                elif g.x0 >= x_ref:
                    Rr = min(Rr, g.x0 - 4)
        for l in vl:
            if l[1] < (y0 + y1) / 2 < l[3]:
                if l[0] <= x_ref:
                    L = max(L, l[0] + 3)
                else:
                    Rr = min(Rr, l[0] - 3)
        return L, Rr

    for b in pblocks:
        tr = b.get("translation") or ""
        if (not tr and (b.get("graphic") or not reviewed)) or b.get("role") == "name":
            # Text an/in Grafik (Namen unter dem Stempel) oder ohne Durchsicht: Originalpixel – keine Lesefehler
            if b.get("base") and (not b.get("graphic") or b.get("role") == "name"):
                vp = min(b.get("vpad", 0), b["size"] * 0.15)
                _Eraser(base_dir).put(page, dict(b, erase=b["base"]), pymupdf.Rect(b.get("ebox") or b["bbox"]) + (-2, -vp, 2, vp))
            continue
        if b.get("graphic"):
            page.draw_rect(pymupdf.Rect(b.get("ebox") or b["bbox"]) + (-2, -2, 2, 2), color=None, fill=(1, 1, 1), width=0)
        markup = _html(re.sub(r"</?k>", "", tr)) if tr else html.escape(b["text"], quote=False)
        size = size_of(b)
        eb = pymupdf.Rect(b.get("ebox") or b["bbox"])
        if not b.get("single", True):
            r = pymupdf.Rect(b["bbox"])
            put(pymupdf.Rect(r.x0, r.y0 - size * 0.1, r.x1 + 2, r.y1 + b.get("room", size * 0.3)), markup, size, b.get("bold"), "left")
            continue
        y0 = _scan_line_y0(b, size, hl, pblocks)
        y1 = y0 + size * 1.3
        align = b.get("align", "left")
        # geschätzte Breite der neuen Zeile – kein Kasten darf deutlich schmaler sein (sonst schrumpft die Schrift)
        need = len(re.sub(r"<[^>]+>", "", tr or b["text"])) * size * 0.5 + size * 0.5
        if align == "center":
            cx = axis if (axis is not None and b.get("role") in ("header", "title") and abs((eb.x0 + eb.x1) / 2 - axis) < W * 0.12) else (eb.x0 + eb.x1) / 2
            L, Rr = limits(y0, y1, cx)
            half = max(4, min(cx - L, Rr - cx))
            if 2 * half >= need:
                rect = pymupdf.Rect(cx - half, y0, cx + half, y1)
            else:
                # zu eng für eine Mittelachse (Hindernis daneben): an der Originalposition linksbündig setzen
                lo_ = max(L, eb.x0 - 1)
                rect = pymupdf.Rect(lo_, y0, max(Rr, lo_ + need), y1)
                align = "left"
        elif align == "right":
            L, Rr = limits(y0, y1, eb.x1 - 1)
            # genug Platz für die Übersetzung lassen, auch wenn links eine Grafik (Stempel) beginnt
            need = len(re.sub(r"<[^>]+>", "", tr or b["text"])) * size * 0.52 + size
            L = max(margin, min(L, eb.x1 - need))
            rect = pymupdf.Rect(L, y0, eb.x1 + 2, y1)
        else:
            x0 = b["bbox"][0]
            # Bezugspunkt im ersten Buchstaben: eine Linie, die die Textkante streift, zählt als linker Rand
            L, Rr = limits(y0, y1, x0 + size)
            x0 = max(x0, L)  # nie in Logo/Stempel hinein
            rect = pymupdf.Rect(x0, y0, max(x0 + need * 0.85, Rr), y1)
        put(rect, markup, size, b.get("bold"), align)
    seen_cells = set()
    for st in info.get("statics", []):
        r = pymupdf.Rect(st["bbox"])
        cx = (r.x0 + r.x1) / 2
        cy_ = (r.y0 + r.y1) / 2
        # in einer Tabellenzelle: genau zwischen die beiden senkrechten Linien setzen; pro Zelle nur einmal
        lv = [l[0] for l in vl if l[1] - 4 < cy_ < l[3] + 4 and l[0] <= cx]
        rv_ = [l[0] for l in vl if l[1] - 4 < cy_ < l[3] + 4 and l[0] > cx]
        if lv and rv_ and abs(cx - (max(lv) + min(rv_)) / 2) < (min(rv_) - max(lv)) * 0.22:
            # nahe der Zellmitte → genau mittig; sonst (zusammengefasste Zellen, linksbündige Zahlen) an Ort und Stelle
            cx = (max(lv) + min(rv_)) / 2
            ya = [l[1] for l in hl if l[0] - 4 <= cx <= l[2] + 4 and l[1] <= cy_]
            key = (round(cx), round(max(ya)) if ya else round(cy_), st["text"].strip())
            if key in seen_cells:
                continue
            seen_cells.add(key)
        size = body if body * 0.45 <= st["size"] <= body * 1.45 else st["size"]
        y0 = _scan_line_y0({"bbox": st["bbox"], "words": [[st["text"]] + list(st["bbox"])]}, size, hl)
        # Zellbreite (zwischen senkrechten Linien) als Platz, Text in der Mitte
        L, Rr = limits(y0, y0 + size * 1.3, cx)
        half = max(min(cx - L, Rr - cx), size * 0.6 * len(st["text"]) / 2 + 2)
        put(pymupdf.Rect(cx - half, y0, cx + half, y0 + size * 1.3), html.escape(st["text"], quote=False), size, st.get("bold", False), "center")
    if note:
        fs = max(7, page.rect.width / 70)
        style = f"font-family: {family}; font-size: {fs}px; color: #666666; text-align: center; font-style: italic;"
        try:
            page.insert_htmlbox(pymupdf.Rect(36, fs * 1.2, page.rect.width - 36, fs * 3.2), f'<div style="{style}">{html.escape(note)}</div>', css=css, archive=fonts.archive)
        except (OverflowError, ValueError):
            pass


def _blend_into_scan(page, before_pix, fz):
    """Fassung „wie das Original“ für Scans/Fotos: Die neu gesetzte Übersetzung wird ins Seitenbild eingerechnet,
    damit sie aussieht wie gedruckt und mitgescannt – weiche Kanten wie die Scan-Schrift, leichtes Korn in der Tinte,
    keine gestochen scharfe Vektorschrift auf einem unscharfen Foto. Die Textebene bleibt UNTER dem Bild erhalten:
    Suchen, Markieren und Kopieren funktionieren weiter."""
    import io
    import numpy as np
    from PIL import Image, ImageFilter
    after = page.get_pixmap(matrix=pymupdf.Matrix(fz, fz), alpha=False)
    if (after.width, after.height) != (before_pix.width, before_pix.height):
        return
    b0 = np.frombuffer(before_pix.samples, np.uint8).reshape(before_pix.height, before_pix.width, before_pix.n)[:, :, :3].astype(np.int16)
    a1 = np.frombuffer(after.samples, np.uint8).reshape(after.height, after.width, after.n)[:, :, :3].astype(np.int16)
    diff = np.abs(a1 - b0).max(axis=2)
    if not (diff > 10).any():
        return
    # Bereich der neuen Schrift (etwas erweitert, damit die weichen Kanten mitkommen)
    m = diff > 10
    for _ in range(2):
        m = m | np.roll(m, 1, 0) | np.roll(m, -1, 0) | np.roll(m, 1, 1) | np.roll(m, -1, 1)
    # Weichzeichnen im Maß der Scan-Schärfe: Vektorschrift → Kanten wie ein gescannter Druck
    soft = np.asarray(Image.fromarray(a1.astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius=0.45 * fz)), dtype=np.int16)
    # Korn: Tinte ist im Scan nie ganz gleichmäßig – je dunkler das Pixel, desto mehr leichte Schwankung
    rng = np.random.default_rng(7)
    dark = (255 - soft.mean(axis=2, keepdims=True)) / 255.0
    noise = rng.normal(0, 7, size=soft.shape[:2] + (1,)) * dark
    soft = np.clip(soft + noise, 0, 255)
    out = b0.copy()
    out[m] = soft[m]
    img = Image.fromarray(out.astype(np.uint8))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=88)
    # über alles legen: sichtbar ist nur noch das Bild, die (deckungsgleiche) Textebene darunter bleibt durchsuchbar
    old = [im[0] for im in page.get_images(full=True)]
    page.insert_image(page.rect, stream=buf.getvalue(), overlay=True)
    # die alten Seitenbilder (Scan, Radier-Flicken) sind jetzt vollständig verdeckt: durch ein leeres Bild ersetzen,
    # sonst wäre die Datei doppelt so groß
    for xref in old:
        try:
            page.delete_image(xref)
        except Exception:
            pass


def cmd_apply(in_path, blocks_path, out_path, layout="original", note=""):
    doc = open_pdf(in_path)
    with open(blocks_path, encoding="utf-8") as fh:
        blocks = json.load(fh)["blocks"]
    allpages = {}
    sp_path = os.path.join(os.path.dirname(os.path.abspath(blocks_path)), "scanpages.json")
    if os.path.exists(sp_path):
        with open(sp_path, encoding="utf-8") as fh:
            allpages = json.load(fh)
    word = layout == "word"  # PDF → Word: Scan neu setzen, Text = erkannter Text (keine Übersetzung)
    if word:
        layout = "retype"
        for b in blocks:
            b["translation"] = b.get("translation") or html.escape(b.get("text") or "", quote=False)
            b["role"] = b.get("role") if b.get("role") != "name" else "text"
        for info in allpages.values():
            info["reviewed"] = True
    scanpages = allpages if layout == "retype" else {}
    by_page = {}
    for b in blocks:
        if word:
            break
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
    for key, info in scanpages.items():
        pno = int(key)
        pblocks = [b for b in blocks if b["page"] == pno and b.get("scanned")]
        _retype_page(doc[pno], pblocks, info, fonts, chars.get(("times" if info.get("serif") else "helvetica", False, info.get("serif")), set()), note, eraser.base_dir, word=word)
        by_page.pop(pno, None)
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
            rects = b["_split"][0] if b["_split"] else [pymupdf.Rect(b.get("ebox") or b["bbox"]) | pymupdf.Rect(b["bbox"])]
            if b.get("scanned") and b.get("erase"):
                vp = b.get("vpad", 0)
                if b["_split"]:
                    # Im radierten Bild ist NUR Schrift entfernt (Linien, Stempel bleiben) – daher die ganze Zeile
                    # überdecken, ausgenommen die stehen bleibenden Namen. Die Wortkästen der Erkennung sind oft
                    # schmaler als die Tinte (Akzente, Doppelpunkte zwischen den Wörtern) und ließen Reste stehen.
                    full = pymupdf.Rect(b.get("ebox") or b["bbox"]) | pymupdf.Rect(b["bbox"])
                    hp_ = 2 / b["zoom"] * 3 + 0.5  # seitlicher Zuschlag beim Überdecken (siehe unten)
                    kept = sorted((kr.x0 - hp_, kr.x1 + hp_) for kr in b["_split"][2]
                                  if kr.y1 > full.y0 and kr.y0 < full.y1)
                    xs_, cur = [], full.x0
                    for k0, k1 in kept:
                        if k0 > cur:
                            xs_.append((cur, k0))
                        cur = max(cur, k1)
                    if cur < full.x1:
                        xs_.append((cur, full.x1))
                    rects = [pymupdf.Rect(x0_, full.y0, x1_, full.y1) for x0_, x1_ in xs_ if x1_ - x0_ > 1]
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
        scan_info = allpages.get(str(pno)) if any(b.get("scanned") for b in items) else None
        if scan_info:
            # Seite ohne neue Schrift in Scan-Auflösung festhalten (für das Einbetten der Übersetzung ins Bild)
            fz = max(1.5, min(3.0, float(scan_info.get("zoom", 2.5))))
            before_pix = page.get_pixmap(matrix=pymupdf.Matrix(fz, fz), alpha=False)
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
            if b.get("scanned") and b.get("single"):
                # in Tabellenzellen mittig zwischen den Linien, sonst auf der Grundlinie des Originals
                info_a = allpages.get(str(b["page"]))
                hl_a = _straight_lines(info_a)[0] if info_a else []
                rect.y0 = _scan_line_y0(b, b["size"], hl_a, items + page_blocks)
                rect.y1 = rect.y0 + b["size"] * 1.3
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
        if scan_info:
            _blend_into_scan(page, before_pix, fz)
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
    elif cmd == "scanrefine":
        cmd_scanrefine(*sys.argv[2:4])
    elif cmd == "apply":
        cmd_apply(*sys.argv[2:7])
    elif cmd == "report":
        cmd_report(*sys.argv[2:5])
    else:
        print("unbekannter Befehl", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
