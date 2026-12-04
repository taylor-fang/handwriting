#!/usr/bin/env python3
"""
Make a fake phone photo of the alphabet written on ordinary paper, for testing the
freeform reader (js/freeform.js).

Writes a-z, A-Z, 0-9 in order, in rows with random breaks and spacing, with a
handwriting-style font (each letter jittered in size, slant and position), on lined,
squared, dotted or plain paper; then tilts the sheet in perspective, lays it on a
table, adds uneven light, a soft shadow, blur, noise and JPEG compression.

    python3 test/make_freeform.py OUT_DIR --font FONT.ttf [--seed N] [--paper lined|grid|dots|plain]
           [--rotate DEG] [--skip "kQ"] [--touch N] [--dark-lines] [--same-size] [--chars "..."]

OUT_DIR gets photo.jpg, photo.pgm (the same photo as 8-bit gray, for Node tests) and
truth.json: each character's box in photo pixels.
"""
import argparse
import json
import math
import os
import random

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ORDER = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'


def solve_h(src, dst):
    A, b = [], []
    for (x, y), (u, v) in zip(src, dst):
        A.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.append(u)
        A.append([0, 0, 0, x, y, 1, -v * x, -v * y]); b.append(v)
    return list(np.linalg.solve(np.array(A, float), np.array(b, float))) + [1.0]


def apply_h(H, x, y):
    w = H[6] * x + H[7] * y + H[8]
    return ((H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w)


def emnist_tiles(folder, seed):
    """One real handwritten sample per character from EMNIST's test split (white ink on black, upright)."""
    import gzip
    def idx(path):
        data = gzip.open(path).read()
        n = data[3]
        dims = [int.from_bytes(data[4 + 4 * i:8 + 4 * i], 'big') for i in range(n)]
        return np.frombuffer(data, np.uint8, offset=4 + 4 * n).reshape(dims)
    x = idx(os.path.join(folder, 'emnist-byclass-test-images-idx3-ubyte.gz')).transpose(0, 2, 1)
    y = idx(os.path.join(folder, 'emnist-byclass-test-labels-idx1-ubyte.gz'))
    labels = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
    r = np.random.default_rng(seed)
    out = {}
    for k, ch in enumerate(labels):
        ids = np.nonzero(y == k)[0]
        out[ch] = x[r.choice(ids)]
    return out


# height of each kind of character, in capital heights, and how far it hangs below the line
def em_size(ch):
    if ch in 'gpqy': return 0.95, 0.33
    if ch == 'j': return 1.2, 0.33
    if ch == 'f': return 1.0, 0.0
    if ch in 'bdhklt': return (0.85 if ch == 't' else 1.0), 0.0
    if ch == 'i': return 0.9, 0.0
    if ch in 'acemnorsuvwxz': return 0.62, 0.0
    return 1.0, 0.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('out')
    ap.add_argument('--font', default='')
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--paper', default='lined', choices=['lined', 'grid', 'dots', 'plain'])
    ap.add_argument('--rotate', type=float, default=None, help='turn the whole sheet this many degrees')
    ap.add_argument('--skip', default='', help='characters to leave out')
    ap.add_argument('--touch', type=int, default=0, help='this many neighbouring pairs written touching')
    ap.add_argument('--dark-lines', action='store_true', help='ruling as dark as the pen')
    ap.add_argument('--same-size', action='store_true', help='write c o s as big as C O S')
    ap.add_argument('--chars', default=ORDER)
    ap.add_argument('--size', type=float, default=1.0, help='writing size multiplier')
    ap.add_argument('--photo', type=int, default=2400, help='long side of the photo')
    ap.add_argument('--zoom', type=float, default=1.0, help='bigger than 1 crops the sheet (the photo was taken too close)')
    ap.add_argument('--emnist', default='', help='folder with EMNIST byclass test files: write with real handwriting from it instead of --font')
    args = ap.parse_args()
    rnd = random.Random(args.seed)
    os.makedirs(args.out, exist_ok=True)

    # the sheet, at 8 px/mm, A5-ish landscape-or-portrait area of writing
    k = 8
    W, H = int(180 * k), int(240 * k)
    paper_tone = (rnd.randint(238, 252), rnd.randint(236, 250), rnd.randint(226, 244))
    sheet = Image.new('RGB', (W, H), paper_tone)
    d = ImageDraw.Draw(sheet)
    pitch = int(9 * k * max(1, args.size))  # line spacing
    line_col = (40, 40, 60) if args.dark_lines else (150 + rnd.randint(-10, 10), 180, 215)
    lw = 3 if args.dark_lines else 2
    if args.paper == 'lined':
        for y in range(int(25 * k), H - 10, pitch):
            d.line([(0, y), (W, y)], fill=line_col, width=lw)
        d.line([(int(22 * k), 0), (int(22 * k), H)], fill=(220, 120, 120) if not args.dark_lines else line_col, width=lw)
    elif args.paper == 'grid':
        g = int(5 * k)
        for y in range(0, H, g): d.line([(0, y), (W, y)], fill=line_col, width=1 if not args.dark_lines else 2)
        for x in range(0, W, g): d.line([(x, 0), (x, H)], fill=line_col, width=1 if not args.dark_lines else 2)
    elif args.paper == 'dots':
        g = int(5 * k)
        for y in range(0, H, g):
            for x in range(0, W, g): d.ellipse([x - 2, y - 2, x + 2, y + 2], fill=line_col)

    chars = [c for c in args.chars if c not in args.skip]
    cap_px = int(rnd.uniform(5.5, 7.0) * k * args.size)  # capital height
    font_size = int(cap_px / 0.7)
    em = emnist_tiles(args.emnist, args.seed) if args.emnist else None
    if not em and not args.font:
        ap.error('give --font or --emnist')
    ink = (rnd.randint(10, 40), rnd.randint(10, 40), rnd.randint(30, 90))
    stroke = rnd.choice([0, 0, 1])

    # lay out: rows on the ruled lines; break rows at random (and at the a-z / A-Z / 0-9 changes sometimes)
    x0 = int(26 * k) if args.paper == 'lined' else int(12 * k)
    x, row_y = x0, int(25 * k) + pitch  # baseline of first row
    truth = []
    touch_at = set(rnd.sample(range(1, len(chars)), args.touch)) if args.touch else set()
    for i, ch in enumerate(chars):
        if i and ((ch in 'A0' and rnd.random() < 0.7) or x > W - 12 * k - cap_px or (rnd.random() < 0.04)):
            x, row_y = x0 + rnd.randint(0, 3 * k), row_y + pitch * (2 if rnd.random() < 0.3 else 1)
        scale = rnd.uniform(0.92, 1.08)
        if args.same_size and ch in 'cos':
            scale *= 1.45
        pad = 20
        if em:
            src = em[ch].astype(np.float32)
            ys_, xs_ = np.nonzero(src > 60)
            src = src[ys_.min():ys_.max() + 1, xs_.min():xs_.max() + 1]
            hgt, below = em_size(ch)
            th = max(4, int(cap_px * hgt * scale))
            tw = max(2, int(src.shape[1] * th / src.shape[0]))
            g = Image.fromarray(src.astype(np.uint8)).resize((tw, th), Image.BICUBIC)
            gw, gh = tw, th
            tile = Image.new('L', (gw + 2 * pad, gh + 2 * pad), 0)
            tile.paste(g, (pad, pad))
            base_in_tile = pad + th - int(below * cap_px * scale)
        else:
            f = ImageFont.truetype(args.font, int(font_size * scale))
            bbox = f.getbbox(ch, stroke_width=stroke)
            gw, gh = bbox[2] - bbox[0], bbox[3] - bbox[1]
            tile = Image.new('L', (gw + 2 * pad, gh + 2 * pad), 0)
            ImageDraw.Draw(tile).text((pad - bbox[0], pad - bbox[1]), ch, font=f, fill=255, stroke_width=stroke, stroke_fill=255)
            # where the font's baseline falls in the tile
            ascent = f.getmetrics()[0]
            base_in_tile = pad - bbox[1] + ascent
        ang = rnd.uniform(-6, 6)
        tile = tile.rotate(ang, resample=Image.BICUBIC, expand=False)
        if i in touch_at:
            x -= int(cap_px * 0.18)  # pull this letter into the previous one
        gx = int(x)
        gy = int(row_y - base_in_tile + rnd.uniform(-0.04, 0.04) * cap_px)
        sheet.paste(Image.new('RGB', tile.size, ink), (gx, gy), tile)
        arr = np.array(tile) > 60
        ys, xs = np.nonzero(arr)
        if len(xs):
            truth.append({'ch': ch, 'box': [gx + int(xs.min()), gy + int(ys.min()), gx + int(xs.max()) + 1, gy + int(ys.max()) + 1]})
        x += gw + rnd.uniform(0.25, 0.7) * cap_px
        if i in touch_at:
            pass

    # photo: sheet in perspective on a table
    PW, PH = (args.photo, int(args.photo * 0.75)) if rnd.random() < 0.0 else (int(args.photo * 0.75), args.photo)
    rot = args.rotate if args.rotate is not None else rnd.uniform(-8, 8)
    cx, cy = PW / 2 + rnd.uniform(-0.03, 0.03) * PW, PH / 2 + rnd.uniform(-0.03, 0.03) * PH
    a_ = math.radians(rot)
    ew, eh = W * abs(math.cos(a_)) + H * abs(math.sin(a_)), W * abs(math.sin(a_)) + H * abs(math.cos(a_))
    sc = min(PW / ew, PH / eh) * rnd.uniform(0.86, 0.97) * args.zoom
    corners = []
    for (sx, sy) in [(0, 0), (W, 0), (W, H), (0, H)]:
        dx, dy = (sx - W / 2) * sc, (sy - H / 2) * sc
        a = math.radians(rot)
        px, py = cx + dx * math.cos(a) - dy * math.sin(a), cy + dx * math.sin(a) + dy * math.cos(a)
        corners.append((px + rnd.uniform(-0.03, 0.03) * PW, py + rnd.uniform(-0.03, 0.03) * PH))
    Hs = solve_h([(0, 0), (W, 0), (W, H), (0, H)], corners)  # sheet -> photo
    Hinv = solve_h(corners, [(0, 0), (W, 0), (W, H), (0, H)])  # photo -> sheet
    table = Image.new('RGB', (PW, PH), (rnd.randint(70, 140), rnd.randint(60, 110), rnd.randint(40, 90)))
    warped = sheet.transform((PW, PH), Image.PERSPECTIVE, Hinv[:8], resample=Image.BICUBIC)
    mask = Image.new('L', (W, H), 255).transform((PW, PH), Image.PERSPECTIVE, Hinv[:8], resample=Image.BILINEAR)
    photo = Image.composite(warped, table, mask)
    a = np.asarray(photo).astype(np.float32)
    yy, xx = np.mgrid[0:PH, 0:PW]
    light = 1 - 0.18 * ((xx / PW - rnd.random()) ** 2 + (yy / PH - rnd.random()) ** 2)
    # a soft shadow from the phone across one side
    sx0 = rnd.uniform(0.2, 0.8) * PW
    shadow = 1 - 0.22 / (1 + np.exp(-(xx - sx0) / (0.05 * PW))) * (rnd.random() < 0.6)
    a = a * (light * shadow)[..., None]
    img = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(rnd.uniform(0.4, 1.1)))
    a = np.asarray(img).astype(np.float32) + np.random.default_rng(args.seed).normal(0, 3.0, (PH, PW, 3))
    img = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
    if args.rotate is not None and abs(args.rotate) > 60:
        pass
    path = os.path.join(args.out, 'photo.jpg')
    img.save(path, quality=rnd.randint(78, 92))
    Image.open(path).convert('L').save(os.path.join(args.out, 'photo.pgm'))

    out = []
    for t in truth:
        x0_, y0_, x1_, y1_ = t['box']
        pts = [apply_h(Hs, px, py) for px, py in [(x0_, y0_), (x1_, y0_), (x1_, y1_), (x0_, y1_)]]
        out.append({'ch': t['ch'], 'box': [min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts)]})
    json.dump({'chars': out, 'size': [PW, PH], 'skip': args.skip, 'font': os.path.basename(args.font) if args.font else 'emnist'}, open(os.path.join(args.out, 'truth.json'), 'w'), indent=1)
    print('wrote', path, PW, 'x', PH, len(out), 'characters')


if __name__ == '__main__':
    main()
