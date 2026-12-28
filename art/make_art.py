"""Cuts art/source/*.webp into the images the app uses. Run from anywhere: python art/make_art.py"""
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SRC, OUT = ROOT / 'art/source', ROOT / 'hub/public/img'
OUT.mkdir(parents=True, exist_ok=True)

def load(name): return Image.open(SRC / f'{name}.webp').convert('RGBA')

def label(mask):
    """Connected blobs, by joining horizontal runs. Returns (label image, [(area, x0, y0, x1, y1)])."""
    parent, runs, prev = [], [], []
    def find(i):
        while parent[i] != i: parent[i] = parent[parent[i]]; i = parent[i]
        return i
    for y, row in enumerate(mask):
        edge = np.flatnonzero(np.diff(np.concatenate(([0], row.astype(np.int8), [0]))))
        cur = []
        for a, b in zip(edge[::2], edge[1::2]):
            i = len(parent); parent.append(i); runs.append((y, a, b)); cur.append((a, b, i))
            for pa, pb, p in prev:
                if pa <= b and a <= pb: parent[find(p)] = find(i)
        prev = cur
    lab, ids, boxes = np.zeros(mask.shape, int), {}, []
    for i, (y, a, b) in enumerate(runs):
        r = find(i)
        if r not in ids: ids[r] = len(boxes); boxes.append([0, a, y, b, y + 1])
        k = ids[r]; lab[y, a:b] = k + 1
        t = boxes[k]; t[0] += b - a; t[1] = min(t[1], a); t[3] = max(t[3], b); t[4] = y + 1
    return lab, boxes

def pieces(im, cols, rows, small=60):
    """One clean cut-out per grid cell. Blobs go to the cell holding their middle, so tall ears are never sliced."""
    a = np.array(im); a[a[..., 3] < 60] = 0
    lab, boxes = label(a[..., 3] > 0)
    w, h = im.width / cols, im.height / rows
    owner = np.full(len(boxes) + 1, -1)
    for k, (area, x0, y0, x1, y1) in enumerate(boxes):
        if area >= small: owner[k + 1] = int((y0 + y1) / 2 // h) * cols + int((x0 + x1) / 2 // w)
    own = owner[lab]
    out = []
    for c in range(cols * rows):
        b = a.copy(); b[own != c] = 0
        p = Image.fromarray(b); out.append(p.crop(p.getbbox()))
    return out

def cut_solid(im, is_background):
    """Clears background pixels reachable from the edge of the image."""
    a = np.array(im); lab, _ = label(is_background(a[..., :3].astype(int)))
    edge = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
    gone = Image.fromarray((np.isin(lab, list(edge)) * 255).astype(np.uint8))
    # one pixel tighter, then softened, so no dark fringe is left
    keep = Image.eval(gone.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.GaussianBlur(.7)), lambda v: 255 - v)
    im = im.copy(); im.putalpha(keep); return im

def fit(im, size, square=False):
    im = im.copy(); im.thumbnail((size, size), Image.LANCZOS)
    if not square: return im
    s = Image.new('RGBA', (size, size)); s.alpha_composite(im, ((size - im.width) // 2, (size - im.height) // 2)); return s

def pale_prints(im):
    """The paw prints are black, which vanishes on a dark page. Everything that is not Murmur turns pink."""
    a = np.array(im); lab, boxes = label(a[..., 3] > 0)
    big = 1 + max(range(len(boxes)), key=lambda k: boxes[k][0])
    a[(lab > 0) & (lab != big), :3] = (255, 122, 184); return Image.fromarray(a)

def save(im, name): im.save(OUT / f'{name}.webp', quality=90, method=6)

save(fit(pieces(load('murmur-master'), 1, 1, 5000)[0], 640), 'murmur')
for p, n in zip(pieces(load('moods'), 3, 3), 'welcome alone delivery eaten listening tangled tracks key asleep'.split()): save(fit(pale_prints(p) if n == 'tracks' else p, 400), 'murmur-' + n)
for p, n in zip(pieces(load('badges'), 3, 2), 'pc server laptop phone controller gadget'.split()): save(fit(p, 160, True), 'kind-' + n)

# The four burrows share one frame size, so swapping them never makes the hole jump.
holes = pieces(load('burrows'), 2, 2)
w, h = max(p.width for p in holes), max(p.height for p in holes)
for p, n in zip(holes, 'awake blink empty hiding'.split()):
    f = Image.new('RGBA', (w, h)); f.alpha_composite(p); save(fit(f, 420), 'burrow-' + n)

logo = cut_solid(load('wordmark'), lambda c: c.max(-1) < 40)
save(fit(logo.crop(logo.getbbox()), 800), 'wordmark')

# Bonus sheet: each icon has a pale rim, so the dark behind it stops there.
app = pieces(cut_solid(load('extras-app'), lambda c: c.max(-1) < 70), 3, 3, 400)
for i, n in ((0, 'nav-keys'), (8, 'nav-drops')): save(fit(app[i], 96, True), n)
# This one has black outlines and a glow instead: everything up to the (thickened) black line is background.
loot = load('extras-loot').crop((1050, 345, 1440, 668))
dark = Image.fromarray(((np.array(loot)[..., :3].max(-1) < 18) * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5))
line = np.array(dark) > 0
lab, _ = label(~line)
edge = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
gone = Image.fromarray((np.isin(lab, list(edge)) * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))
loot.putalpha(Image.eval(gone.filter(ImageFilter.GaussianBlur(.7)), lambda v: 255 - v))
save(fit(pieces(loot, 1, 1, 400)[0], 96, True), 'nav-tracks')

bg = Image.open(SRC / 'tunnels.webp').convert('RGB'); bg.save(OUT / 'tunnels.webp', quality=86, method=6)

icon = pieces(load('icon'), 1, 1, 5000)[0]
fit(icon, 512, True).save(ROOT / 'hub/public/icon.png', optimize=True)
# Tray sizes show only the face, or the eyes turn to mush.
W, H = icon.size
face = icon.crop((int(W * .13), int(H * .5), int(W * .9), int(H * .5) + int(W * .77)))
small = [fit(face, 256, True).resize((n, n), Image.LANCZOS) for n in (16, 20, 24, 32)]
large = [fit(icon, 256, True).resize((n, n), Image.LANCZOS) for n in (48, 64, 128, 256)]
large[-1].save(ROOT / 'agent/warren.ico', sizes=[i.size for i in small + large], append_images=small + large[:-1])
