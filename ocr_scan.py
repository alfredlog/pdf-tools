"""
Text auf gescannten Seiten und Fotos für „Text ändern“ im PDF-Editor.

Zwei Schritte (dazwischen fragt der Server einmal die KI):

  python3 ocr_scan.py prepare seite.jpg BREITE_PT HÖHE_PT SPRACHEN ARBEITSORDNER
      Texterkennung wie bei „PDF übersetzen“ (Licht ausgleichen, Tabellenlinien weg, gerade drehen,
      zwei Tesseract-Modi). Wörter → Zeilen, Zeilen → Schrift-Gruppen (Titel, Fließtext, Kleingedrucktes …).
      Legt ab: prep.json (Zeilen, Gruppen), ai_page.jpg (Seite verkleinert), ai_gN.jpg (Beispielzeile je Gruppe).

  python3 ocr_scan.py finish ARBEITSORDNER ki.json ausgabe.json
      ki.json = {"fix": {"l3": "korrigierter Text"}, "fonts": {"g0": ["Arial", …]}} (darf leer sein).
      Wählt je Gruppe die Schrift, deren Rendering dem Scan am ähnlichsten ist (KI-Vorschläge + gängige Schriften),
      prüft dann jede Zeile gegen alle Schriften der Seite und misst Größe, Grundlinie, Fett, Farben von Tinte und Papier.

Koordinaten der Ausgabe: PDF-Punkte der Originalseite (nicht gerade gedreht), y nach unten.
"angle" = Neigung der Zeilen im Original in Grad, im Uhrzeigersinn positiv (wie in Fabric/CSS).
"""
import json
import math
import os
import re
import shutil
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pdf_ai  # noqa: E402  (OCR-Hilfen von „PDF übersetzen“)

MAX_GROUPS = 5
LOW_CONF = 80  # Zeilen mit einem unsicheren Wort darunter → KI liest gegen
# Gängige Dokumentschriften – werden immer mitgeprüft, auch wenn die KI danebenliegt.
# (Calibri → Carlito, Cambria → Caladea, Arial → Liberation Sans … über fontconfig)
COMMON = ["Arial", "Helvetica", "Times New Roman", "Calibri", "Cambria", "Verdana", "Tahoma", "Georgia",
          "Courier New", "DejaVu Sans", "DejaVu Serif", "Open Sans", "Roboto", "Segoe UI", "Garamond"]


# --------------------------------------------------------------------------- Hilfen
def save_json(path, data):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)


def ink_mask(gray):
    """Tinte = deutlich dunkler als das Papier (gray ist schon licht-ausgeglichen: Papier ≈ 255)."""
    return gray < 160


def ink_box(mask):
    ys, xs = np.nonzero(mask)
    if not len(xs):
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def stroke_width(mask):
    """Mittlere Strichstärke: Tintenfläche geteilt durch Kantenlänge/2 (fette Schrift ≈ 1,5–2× dicker)."""
    m = mask.astype(np.int8)
    edges = np.abs(np.diff(m, axis=0)).sum() + np.abs(np.diff(m, axis=1)).sum()
    return float(2 * m.sum() / max(1, edges))


def hexcolor(rgb):
    return "#" + "".join(f"{int(max(0, min(255, round(c)))):02x}" for c in rgb)


# --------------------------------------------------------------------------- Schritt 1: Texterkennung
def group_lines(words, mh):
    """Wörter (im gerade gedrehten Bild) zu Zeilen: gleiche Höhe im Bild und kein großer Abstand
    (große Lücken = andere Spalte oder Tabellenzelle → eigene Zeile, damit man jede Zelle einzeln ändern kann)."""
    rows = []
    for w in sorted(words, key=lambda w: (w["y0"] + w["y1"]) / 2):
        cy = (w["y0"] + w["y1"]) / 2
        if rows and abs(cy - rows[-1][0]) < mh * 0.5:
            rows[-1][1].append(w)
        else:
            rows.append([cy, [w]])
    lines = []
    for _, ws in rows:
        ws.sort(key=lambda w: w["x0"])
        cur = [ws[0]]
        for w in ws[1:]:
            h = max(w["y1"] - w["y0"], cur[-1]["y1"] - cur[-1]["y0"])
            if w["x0"] - cur[-1]["x1"] > h * 1.8:
                lines.append(cur)
                cur = [w]
            else:
                cur.append(w)
        lines.append(cur)
    return lines


def features(prep, box, words):
    """Merkmale einer Zeile für die Gruppierung: Höhe und Strichstärke. Die Strichstärke ist der Median über die
    Wörter – ein einzelnes fettes Wort („Hinweis:“) soll die Zeile nicht in eine andere Gruppe schieben."""
    x0, y0, x1, y1 = box
    sws = []
    for wx0, wy0, wx1, wy1, _t in words:
        m = ink_mask(prep[wy0:wy1, wx0:wx1])
        if m.sum() > 20:
            sws.append(stroke_width(m))
    sw = sorted(sws)[len(sws) // 2] if sws else stroke_width(ink_mask(prep[y0:y1, x0:x1]))
    # Schriftgröße statt Zeilenhöhe: eine Zeile ohne Unterlängen (g, p, y …) ist sonst kleiner als ihre Nachbarn
    ems = [(wy1 - wy0) / pdf_ai._em_factor(t) for wx0, wy0, wx1, wy1, t in words if t.strip()]
    h = sorted(ems)[len(ems) // 2] if ems else float(y1 - y0)
    return {"sw": sw, "h": float(h)}


def cluster(lines):
    """Zeilen mit ähnlicher Größe und Strichstärke bilden eine Schrift-Gruppe (höchstens MAX_GROUPS)."""
    groups = []
    for ln in sorted(lines, key=lambda l: -len(l["text"])):
        f = ln["feat"]
        best = None
        for g in groups:
            if abs(f["h"] - g["h"]) <= 0.18 * g["h"] and abs(f["sw"] - g["sw"]) <= 0.3 * g["sw"]:
                best = g
                break
        if best is None and len(groups) >= MAX_GROUPS:
            best = min(groups, key=lambda g: abs(f["h"] - g["h"]) / g["h"] + abs(f["sw"] - g["sw"]) / g["sw"])
        if best is None:
            best = {"id": f"g{len(groups)}", "h": f["h"], "sw": max(f["sw"], 0.5), "lines": []}
            groups.append(best)
        best["lines"].append(ln["id"])
        ln["group"] = best["id"]
    return groups


def prepare(img_path, page_w, page_h, lang, work):
    rgb = np.asarray(Image.open(img_path).convert("RGB"))
    gray = (0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]).astype(np.float32)
    zoom = rgb.shape[1] / page_w
    prep = pdf_ai._normalize(gray)
    clean = pdf_ai._remove_rules(prep)
    angle = pdf_ai._skew_angle(pdf_ai._ocr_words(clean, lang, quick=True))
    if abs(angle) <= 0.25:
        angle = 0.0
    if angle:
        rot = lambda a, fill: np.asarray(Image.fromarray(a).rotate(angle, resample=Image.BICUBIC, fillcolor=fill))
        prep = rot(prep.astype(np.uint8), 255).astype(np.float32)
        clean = rot(clean.astype(np.uint8), 255).astype(np.float32)
        rgb = rot(rgb, (255, 255, 255))
    words = [w for w in pdf_ai._ocr_words(clean, lang) if w["text"].strip() and w["conf"] >= 20]
    lines = []
    if words:
        mh = sorted(w["y1"] - w["y0"] for w in words)[len(words) // 2]
        for ws in group_lines(words, mh):
            text = " ".join(w["text"] for w in ws).strip()
            if not re.search(r"\w", text):
                continue
            box = [min(w["x0"] for w in ws), min(w["y0"] for w in ws), max(w["x1"] for w in ws), max(w["y1"] for w in ws)]
            ln = {"id": f"l{len(lines)}", "text": text, "box": box, "conf": min(w["conf"] for w in ws),
                  "words": [[w["x0"], w["y0"], w["x1"], w["y1"], w["text"]] for w in ws]}
            ln["feat"] = features(prep, box, ln["words"])
            lines.append(ln)
    groups = cluster(lines) if lines else []
    np.save(os.path.join(work, "prep.npy"), prep.astype(np.uint8))
    np.save(os.path.join(work, "rgb.npy"), rgb)
    # Bilder für die KI: die ganze Seite (verkleinert) + je Gruppe die längste Zeile in voller Auflösung
    page = Image.fromarray(rgb)
    page.thumbnail((1600, 1600))
    page.save(os.path.join(work, "ai_page.jpg"), quality=85)
    scale = page.width / rgb.shape[1]
    by_id = {l["id"]: l for l in lines}
    for g in groups:
        ln = by_id[g["lines"][0]]
        x0, y0, x1, y1 = ln["box"]
        pad = int((y1 - y0) * 0.3)
        crop = Image.fromarray(rgb[max(0, y0 - pad): y1 + pad, max(0, x0 - pad): x1 + pad])
        if crop.width > 1800:
            crop = crop.resize((1800, max(1, int(crop.height * 1800 / crop.width))))
        crop.save(os.path.join(work, f"ai_{g['id']}.jpg"), quality=92)
        g["sample"] = ln["id"]
    save_json(os.path.join(work, "prep.json"), {
        "zoom": zoom, "angle": angle, "width": rgb.shape[1], "height": rgb.shape[0], "aiScale": scale,
        "lines": lines, "groups": [{k: g[k] for k in ("id", "lines", "sample")} for g in groups],
    })
    return 0


# --------------------------------------------------------------------------- Schritt 2: Schriften
_fc_cache = {}


def font_file(family, bold):
    """Installierte Schriftdatei zu einem Namen – nur wenn fontconfig wirklich diese Familie (oder ihren
    metrisch gleichen Ersatz wie Carlito für Calibri) liefert, nicht irgendeine Standardschrift."""
    key = (family.lower(), bold)
    if key in _fc_cache:
        return _fc_cache[key]
    result = None
    if shutil.which("fc-match"):
        fam = re.sub(r"[:,\\-]", " ", family).strip()
        try:
            out = subprocess.run(["fc-match", "-f", "%{family}\t%{file}\t%{weight}", fam + (":weight=bold" if bold else ":weight=regular")],
                                 capture_output=True, text=True, timeout=5).stdout.strip()
            got, path, weight = (out.split("\t") + ["", "", "0"])[:3]
            alias = {"arial": "liberation sans", "helvetica": "liberation sans", "times new roman": "liberation serif",
                     "times": "liberation serif", "courier new": "liberation mono", "calibri": "carlito", "cambria": "caladea"}
            want = fam.lower()
            names = [n.strip().lower() for n in got.split(",")]
            same = any(n == want or n == alias.get(want) or (want in n and len(want) > 4) for n in names)
            is_bold = int(float(weight.split()[0] if weight else 0)) >= 180
            if same and path.lower().endswith((".ttf", ".otf")) and os.path.isfile(path) and is_bold == bold:
                result = (names[0].title() if names else family, path)
        except Exception:
            result = None
    _fc_cache[key] = result
    return result


_render_cache = {}


def render(path, text, size=100):
    """Text mit der Schrift rendern; Rückgabe: Tintenmaske und Lage der Tinte relativ zum Grundlinien-Anfang."""
    key = (path, text, size)
    if key in _render_cache:
        return _render_cache[key]
    font = ImageFont.truetype(path, size)
    w = int(font.getlength(text)) + size * 2
    img = Image.new("L", (w, size * 3), 255)
    ImageDraw.Draw(img).text((size, size * 2), text, font=font, fill=0, anchor="ls")
    m = np.asarray(img) < 128
    box = ink_box(m)
    res = None
    if box:
        x0, y0, x1, y1 = box
        res = {"mask": m[y0:y1, x0:x1], "left": x0 - size, "top": y0 - size * 2, "w": x1 - x0, "h": y1 - y0}
    _render_cache[key] = res
    return res


def resize_mask(m, w, h):
    return np.asarray(Image.fromarray((m * 255).astype(np.uint8)).resize((max(1, w), max(1, h)), Image.BILINEAR)) > 100


def score(crop_mask, path, text):
    """Ähnlichkeit Rendering ↔ Scan (1 = gleich): gleiche Höhe einstellen, dann Breite und Form vergleichen."""
    r = render(path, text)
    box = ink_box(crop_mask)
    if not r or not box or r["h"] < 2:
        return -9, None
    x0, y0, x1, y1 = box
    cm = crop_mask[y0:y1, x0:x1]
    k = (y1 - y0) / r["h"]
    width_err = abs(r["w"] * k - (x1 - x0)) / max(1, x1 - x0)
    rm = resize_mask(r["mask"], x1 - x0, y1 - y0)
    inter = (rm & cm).sum()
    iou = inter / max(1, (rm | cm).sum())
    dens = stroke_width(cm) / max(0.3, stroke_width(resize_mask(r["mask"], int(r["w"] * k), y1 - y0)))
    s = iou - 1.5 * width_err - 0.6 * abs(math.log(max(0.05, dens)))
    return s, {"k": k, "box": box, "r": r}


def word_runs(prep, ln, line_bold, family):
    """Fette einzelne Wörter in einer Zeile: jedes Wort normal und fett in der Schrift der Zeile rendern und mit
    dem Scan vergleichen (fette Schrift ist dicker UND breiter). Vorsichtig – im Zweifel bekommt das Wort den Stil
    der Zeile. Rückgabe: [{"text", "bold"}] oder None."""
    words = ln.get("words") or []
    tokens = ln["text"].split(" ")
    if len(words) < 2 or len(tokens) != len(words):
        return None  # KI hat die Wörter verändert → Zuordnung unsicher
    reg, bld = font_file(family, False), font_file(family, True)
    if not reg or not bld:
        return None
    # diff > 0: Wort sieht eher fett aus. Entscheidend ist der Abstand zum Rest der Zeile – auf unscharfen Fotos
    # liegen alle Werte nah beieinander, dann bleibt die Zeile einheitlich.
    diffs = []
    for (x0, y0, x1, y1, _t), tok in zip(words, tokens):
        if len(re.sub(r"\W", "", tok)) < 3 and not (len(re.sub(r"\W", "", tok)) == 2 and tok.isupper()):
            diffs.append(None)  # kurze Wörter: zu wenig Tinte für ein sicheres Urteil
            continue
        pad = max(1, (y1 - y0) // 8)
        m = ink_mask(prep[max(0, y0 - pad): y1 + pad, max(0, x0 - pad): x1 + pad])
        diffs.append(score(m, bld[1], tok)[0] - score(m, reg[1], tok)[0])
    valid = sorted(d for d in diffs if d is not None)
    if len(valid) < 2:
        return None
    med = valid[len(valid) // 2]
    flags = [None if d is None else True if d > 0.15 and d - med > 0.35 else False if d < -0.15 and med - d > 0.35 else None for d in diffs]
    # Was nicht klar abweicht, hat den Stil der Mehrheit; ist die Mehrheit fett, sind die dünnen Wörter normal
    base = line_bold
    if flags.count(True) > len(flags) / 2:
        base = True
    bold = [f if f is not None else base for f in flags]
    if all(b == bold[0] for b in bold):
        return None
    runs = []
    for i, (tok, b) in enumerate(zip(tokens, bold)):
        piece = tok if i == 0 else " " + tok
        if runs and runs[-1]["bold"] == b:
            runs[-1]["text"] += piece
        else:
            if runs and piece.startswith(" "):  # Leerzeichen gehört zum vorigen Stück
                runs[-1]["text"] += " "
                piece = piece[1:]
            runs.append({"text": piece, "bold": b})
    return runs


def finish(work, ai_path, out_path):
    with open(os.path.join(work, "prep.json"), encoding="utf-8") as fh:
        P = json.load(fh)
    try:
        with open(ai_path, encoding="utf-8") as fh:
            ai = json.load(fh) or {}
    except Exception:
        ai = {}
    prep = np.load(os.path.join(work, "prep.npy")).astype(np.float32)
    rgb = np.load(os.path.join(work, "rgb.npy"))
    zoom, angle = P["zoom"], P["angle"]
    lines = P["lines"]
    by_id = {l["id"]: l for l in lines}

    # KI-Korrekturen der Texterkennung übernehmen – aber nie, wenn sich dadurch Ziffern ändern
    fixes = ai.get("fix") or {}
    for lid, txt in fixes.items():
        ln = by_id.get(lid)
        if ln and isinstance(txt, str) and txt.strip() and re.findall(r"\d", txt) == re.findall(r"\d", ln["text"]) and len(txt) < len(ln["text"]) * 1.5 + 5:
            ln["text"] = txt.strip()

    def crop_of(ln):
        x0, y0, x1, y1 = ln["box"]
        pad = int((y1 - y0) * 0.15)
        y0, y1 = max(0, y0 - pad), min(prep.shape[0], y1 + pad)
        x0, x1 = max(0, x0 - pad), min(prep.shape[1], x1 + pad)
        return (x0, y0, x1, y1), ink_mask(prep[y0:y1, x0:x1])

    # 1) je Gruppe: KI-Vorschläge + gängige Schriften, normal und fett, an bis zu 3 Zeilen messen
    ai_fonts = ai.get("fonts") or {}
    page_fonts = {}  # (name, path) → für die Prüfung jeder Zeile
    for g in P["groups"]:
        names = [n for n in (ai_fonts.get(g["id"]) or []) if isinstance(n, str)][:4] + COMMON
        cands = []
        for n in names:
            for b in (False, True):
                f = font_file(n, b)
                if f and f not in [c[1:] for c in cands]:
                    cands.append((b, *f))
        sample = sorted((by_id[i] for i in g["lines"]), key=lambda l: -len(l["text"]))[:3]
        best = None
        for b, name, path in cands:
            total = 0
            for ln in sample:
                _, m = crop_of(ln)
                total += score(m, path, ln["text"])[0]
            if best is None or total > best[0]:
                best = (total, b, name, path)
        if best:
            page_fonts[(best[2], best[3])] = best[1]
            g["font"] = {"name": best[2], "bold": best[1]}
            # die andere Stärke derselben Familie auch zulassen (fettes Wort in einer normalen Gruppe)
            other = font_file(best[2], not best[1])
            if other:
                page_fonts[other] = not best[1]

    # 2) jede Zeile: beste Schrift unter den Schriften der Seite, dann Größe, Grundlinie, Farben
    cx, cy = P["width"] / 2, P["height"] / 2
    a = math.radians(angle)
    ca, sa = math.cos(a), math.sin(a)

    def back(x, y):
        """Punkt aus dem gerade gedrehten Bild zurück ins Original (PIL dreht gegen den Uhrzeigersinn), in PDF-Punkten."""
        mx, my = x - cx, y - cy
        return (cx + mx * ca - my * sa) / zoom, (cy + mx * sa + my * ca) / zoom

    groups_by_id = {g["id"]: g for g in P["groups"]}
    out = []
    for ln in lines:
        (ox0, oy0, ox1, oy1), m = crop_of(ln)
        # Erst die Schrift der eigenen Gruppe; eine andere Schrift der Seite nur, wenn sie deutlich besser passt
        # (eine einzelne Zeile ist zu wenig, um z. B. fett/normal bei unscharfen Fotos sicher zu unterscheiden)
        gf = groups_by_id.get(ln.get("group"), {}).get("font")
        best = None
        if gf:
            gfile = font_file(gf["name"], gf["bold"])
            if gfile:
                s0, info0 = score(m, gfile[1], ln["text"])
                if info0:
                    best = (s0 + 0.12, gfile[0], gfile[1], gf["bold"], info0)
        for (name, path), bold in page_fonts.items():
            s, info = score(m, path, ln["text"])
            if info and (best is None or s > best[0]):
                best = (s, name, path, bold, info)
        if not best:
            continue
        _, name, path, bold, info = best
        k, (bx0, by0, bx1, by1), r = info["k"], info["box"], info["r"]
        size_px = 100 * k
        # Größe genauer aus einzelnen Wörtern: über eine lange Zeile macht eine Rest-Schräglage von 0,1–0,2°
        # die Zeile ein paar Pixel höher, ein einzelnes Wort kaum
        ks = []
        for wx0, wy0, wx1, wy1, wt in ln.get("words") or []:
            if len(re.sub(r"\W", "", wt)) >= 3 and len(ln.get("words")) == len(ln["text"].split(" ")):
                wm = ink_mask(prep[max(0, wy0 - 2): wy1 + 2, max(0, wx0 - 2): wx1 + 2])
                wr, wb = render(path, wt), ink_box(wm)
                if wr and wb and wr["h"] > 2:
                    ks.append((wb[3] - wb[1]) / wr["h"])
        if len(ks) >= 2:
            size_px = 100 * sorted(ks)[len(ks) // 2]
        # Grundlinie und linker Rand aus der Lage der gerenderten Tinte
        base_x = ox0 + bx0 - r["left"] * k
        base_y = oy0 + by0 - r["top"] * k
        ink = prep[oy0:oy1, ox0:ox1] < 160
        region = rgb[oy0:oy1, ox0:ox1].reshape(-1, 3)
        flat = ink.reshape(-1)
        paper_px = region[(~flat) & (prep[oy0:oy1, ox0:ox1].reshape(-1) > 200)]
        core = (prep[oy0:oy1, ox0:ox1] < 90).reshape(-1)  # Kern der Striche – Kantenglättung macht die Ränder heller
        ink_px = region[core] if core.sum() > 20 else region[flat]
        paper = np.median(paper_px, axis=0) if len(paper_px) else np.array([255, 255, 255])
        inkc = np.median(ink_px, axis=0) if len(ink_px) else np.array([0, 0, 0])
        # Abdeckung etwas größer als die Tinte, damit keine Ränder alter Buchstaben stehen bleiben
        top = base_y - size_px * 0.97
        height = size_px * 1.3
        left = ox0 + bx0 - max(2, size_px * 0.06)
        right = ox0 + bx1 + max(2, size_px * 0.06)
        # Rechteck der alten Zeile (im geraden Bild) → vier Ecken im Original
        cover = [back(left, top), back(right, top), back(right, top + height), back(left, top + height)]
        bx, by = back(base_x, base_y)
        out.append({
            "id": ln["id"], "text": ln["text"], "conf": ln["conf"], "group": ln.get("group"),
            "x": bx, "y": by, "size": size_px / zoom, "w": ImageFont.truetype(path, 100).getlength(ln["text"]) * k / zoom, "angle": angle,
            "cover": cover, "family": name, "bold": bool(bold),
            "generic": "cour" if re.search(r"mono|courier", name, re.I) else "tiro" if re.search(r"serif|times|caladea|georgia|garamond|bonum|termes|charter|gelasio|lora", name, re.I) and not re.search(r"sans", name, re.I) else "helv",
            "ink": hexcolor(inkc), "paper": hexcolor(paper),
            "runs": word_runs(prep, ln, bool(bold), name),
        })
    # Gleiche Schrift und fast gleiche Größe = meist dieselbe Schriftgröße: kleine Messschwankungen glätten
    for key in {(o["family"], o["bold"]) for o in out}:
        same = [o for o in out if (o["family"], o["bold"]) == key]
        med = sorted(o["size"] for o in same)[len(same) // 2]
        for o in same:
            if abs(o["size"] - med) <= 0.08 * med:
                o["size"] = med
    # Schriftdateien je Familie (normal/fett) – der Server macht daraus Adressen für die Vorschau im Browser
    files = {}
    for n in sorted({n for (n, _p) in page_fonts}):
        files[n] = {}
        for b in (False, True):
            f = font_file(n, b)
            if f:
                files[n][f"{'bold' if b else 'normal'}-normal"] = f[1]
    save_json(out_path, {"angle": angle, "lines": out, "fontFiles": files})
    return 0


def main():
    cmd = sys.argv[1]
    if cmd == "prepare":
        img, w, h, lang, work = sys.argv[2:7]
        if not re.fullmatch(r"[a-z_]{3,8}(\+[a-z_]{3,8}){0,3}", lang or ""):
            lang = "deu+eng+fra"
        return prepare(img, float(w), float(h), lang, work)
    if cmd == "finish":
        return finish(*sys.argv[2:5])
    return 2


if __name__ == "__main__":
    sys.exit(main())
