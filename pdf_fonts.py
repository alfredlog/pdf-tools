"""
Schriften einer PDF für die Vorschau im Editor.

Aufruf: python3 pdf_fonts.py eingabe.pdf ausgabe.json

Für jede Schrift: eingebettete Schrift (falls der Browser sie nutzen kann) mit ihren Zeichen,
und die Ersatzschriften (normal/fett/kursiv), die auch der Export verwendet. So sieht die Vorschau
auf jedem Gerät so aus wie die fertige PDF – unabhängig von den Schriften auf dem Computer.
"""
import base64
import json
import sys

import pymupdf

from pdf_edit import family_of, strip_subset, style_of, system_font_path, usable_font

MAX_PAGES = 500
MAX_EMBED = 3 * 1024 * 1024  # größere eingebettete Schriften nicht an den Browser schicken


def classify(page):
    """Art der Seite, damit der Editor weiß, wie er Text ändern kann:
    text  = echter, sichtbarer Text (normale PDF)
    scan  = Seite ist im Wesentlichen ein Bild (Scan/Foto) – auch mit unsichtbarer OCR-Textebene
    mixed = großes Bild UND sichtbarer Text (z. B. Scan mit getipptem Kopf oder digitalem Stempel)
    Dazu die Rechtecke des sichtbaren Texts: unsichtbarer OCR-Text darf nie „geändert“ werden,
    sonst bliebe der alte Text im Bild stehen."""
    area = abs(page.rect) or 1
    cover = 0.0
    try:
        for info in page.get_image_info():
            cover += abs(pymupdf.Rect(info["bbox"]) & page.rect)
    except Exception:
        pass
    visible, invisible, boxes = 0, 0, []
    try:
        for tr in page.get_texttrace():
            n = sum(1 for c in tr["chars"] if c[0] > 32)
            if tr.get("type") == 3 or tr.get("opacity", 1) == 0:
                invisible += n
            else:
                visible += n
                if n and len(boxes) < 3000:
                    boxes.append([round(v, 1) for v in tr["bbox"]])
    except Exception:
        visible = len(page.get_text("text").strip())
    image_page = cover / area > 0.5
    kind = "text" if not image_page else ("scan" if visible < 25 else "mixed")
    return {"kind": kind, "invisibleText": invisible > 0, "visibleBoxes": boxes if kind != "text" else []}


def main():
    in_path, out_path = sys.argv[1:3]
    doc = pymupdf.open(in_path)
    if doc.needs_pass:
        print("password", file=sys.stderr)
        return 3
    fonts = {}
    for page in doc.pages(0, min(doc.page_count, MAX_PAGES)):
        for xref, ext, _type, basefont, *_ in page.get_fonts(full=True):
            name = strip_subset(basefont)
            if not name or name in fonts:
                continue
            generic, bold, italic = style_of(name)
            family = family_of(name)
            info = {"family": family, "generic": generic, "bold": bold, "italic": italic, "embedded": None, "codepoints": [], "fallback": {}}
            usable = usable_font(doc, xref, basefont) if ext not in ("n/a", "") else None
            if usable and len(usable[0]) <= MAX_EMBED:
                info["embedded"] = base64.b64encode(usable[0]).decode("ascii")
                info["codepoints"] = usable[1]
            for b in (False, True):
                for i in (False, True):
                    path = system_font_path(family, generic, b, i)
                    if path:
                        info["fallback"][f"{'bold' if b else 'normal'}-{'italic' if i else 'normal'}"] = path
            fonts[name] = info
    pages = [classify(page) for page in doc.pages(0, min(doc.page_count, MAX_PAGES))]
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"fonts": fonts, "pages": pages}, fh)
    return 0


if __name__ == "__main__":
    sys.exit(main())
