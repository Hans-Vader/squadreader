#!/usr/bin/env python3
"""Build the landing page's minimap thumbnails.

The full sqmaps are 2.5-6.4 MB each — fine for the replay canvas, which
loads one, ruinous for the landing grid, which shows six. This writes a
small square copy of every map mapFallbackData.ts can name.

    python3 scripts/gen_map_assets.py     # needs Pillow

Output lands in frontend/src/, not frontend/public/: the backend serves the
SPA and its `/assets/` build output and 404s anything else, so it has to go
through the bundler.

Run it by hand after adding a map to sqmaps/ or to mapFallbackData.ts —
then rebuild the frontend and commit both.
It is deliberately NOT wired into `npm run build`, which runs in a node image
that has neither this script nor python3.
"""
import re
import sys
from pathlib import Path

from PIL import Image

SIZE = 400          # square; the landing grid crops it to 16:9 with object-fit
QUALITY = 72

ROOT = Path(__file__).resolve().parent.parent
SQMAPS = ROOT / "sqmaps"
TABLE = ROOT / "frontend" / "src" / "canvas" / "mapFallbackData.ts"
OUT_THUMBS = ROOT / "frontend" / "src" / "assets" / "thumbs"

EXTS = {".webp", ".png", ".jpg", ".jpeg"}


def sources() -> dict[str, Path]:
    """Image files in sqmaps/, keyed by every stem spelling we match on."""
    by_stem: dict[str, Path] = {}
    for f in sorted(SQMAPS.iterdir()):
        if not f.is_file() or f.suffix.lower() not in EXTS:
            continue
        stem = f.stem.lower()
        by_stem.setdefault(stem, f)
        by_stem.setdefault(stem.replace("_", ""), f)
    return by_stem


def main() -> int:
    if not SQMAPS.is_dir():
        print(f"no sqmaps directory at {SQMAPS}", file=sys.stderr)
        return 1
    stock = sorted(set(re.findall(r'texture:\s*"([^"]+)"', TABLE.read_text())))
    if not stock:
        print(f"no textures found in {TABLE}", file=sys.stderr)
        return 1

    by_stem = sources()
    OUT_THUMBS.mkdir(parents=True, exist_ok=True)
    missing = []
    for t in stock:
        # Metadata textures carry Squad's asset decoration; the shipped files
        # mostly do not. Try the name, then without that suffix, then with the
        # underscores dropped (foolsroad.webp from Fools_Road).
        stem = re.sub(r"_(fmodel|Minimap)$", "", t, flags=re.I).lower()
        src = by_stem.get(t.lower()) or by_stem.get(stem) \
            or by_stem.get(stem.replace("_", ""))
        if src is None:
            missing.append(t)
            continue
        im = Image.open(src).convert("RGB")
        im.thumbnail((SIZE, SIZE), Image.LANCZOS)
        dst = OUT_THUMBS / f"{t}.webp"
        im.save(dst, "WEBP", quality=QUALITY, method=6)
        print(f"{t:<24} {src.name:<22} {dst.stat().st_size / 1024:6.1f} KB")
    if missing:
        print(f"\nno sqmaps file for: {', '.join(missing)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
