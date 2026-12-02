#!/usr/bin/env python3
"""Crop a 512x512 card background out of a DDNet map preview.

Map previews are 360x225 and carry the map title, so a square window only fits
if its left edge is placed to miss the lettering. That choice is made by eye:
the script takes the window position and does the boring part.

    python3 scripts/yearly-bg.py "Chill Wood" --x 135 --out chill-wood

--size shrinks the window (it is then upscaled more): useful when the title
runs into the right edge and a sliver of it still shows.
"""

import argparse
import io
import json
import urllib.request
from pathlib import Path

from PIL import Image

MAPS = 'https://teeworlds.cn/api/maps'
OUT = Path(__file__).resolve().parent.parent / 'static' / 'assets' / 'yearly'


def thumbnail(name: str) -> bytes:
    maps = json.load(urllib.request.urlopen(MAPS, timeout=30))
    entry = next((m for m in maps if m['name'] == name), None)
    if entry is None:
        close = [m['name'] for m in maps if name.lower() in m['name'].lower()]
        raise SystemExit(f'no map called {name!r}. close matches: {close[:8]}')
    return urllib.request.urlopen(entry['thumbnail'], timeout=30).read()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('map')
    p.add_argument('--x', type=int, default=68, help='left edge of the window, 0..135')
    p.add_argument('--size', type=int, default=225, help='window edge, at most 225')
    p.add_argument('--out', help='file name without .png')
    args = p.parse_args()

    src = Image.open(io.BytesIO(thumbnail(args.map))).convert('RGB')
    if src.size != (360, 225):
        raise SystemExit(f'unexpected preview size {src.size}')
    if args.x < 0 or args.x + args.size > src.width or args.size > src.height:
        raise SystemExit(f'window {args.x}+{args.size} does not fit {src.size}')

    crop = src.crop((args.x, 0, args.x + args.size, args.size))
    crop = crop.resize((512, 512), Image.LANCZOS)
    out = OUT / f'{args.out or args.map.lower().replace(" ", "-")}.png'
    crop.save(out)
    print(out)


if __name__ == '__main__':
    main()
