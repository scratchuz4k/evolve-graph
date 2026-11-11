"""Render the app icons into web/ (pure Python, no dependencies).

Run: python3 scripts/make_icons.py
Keep the drawing in sync with web/icon.svg (same 100x100 design grid).
"""
import math
import os
import struct
import zlib

WEB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'web')
BG, BLUE, ORANGE = (0x21, 0x24, 0x2b), (0x4e, 0xa1, 0xff), (0xf7, 0x8c, 0x40)


def bezier(p0, p1, p2, p3, n=48):
    pts = []
    for i in range(n + 1):
        t = i / n
        a, b, c, d = (1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3
        pts.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
                    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]))
    return pts


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy or 1)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def rounded_rect_sd(x, y, r):
    """Signed distance to a 0..100 square with corner radius r."""
    qx, qy = abs(x - 50) - (50 - r), abs(y - 50) - (50 - r)
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r


def quad(p0, c, p1, n=32):
    return [((1 - t) ** 2 * p0[0] + 2 * t * (1 - t) * c[0] + t * t * p1[0],
             (1 - t) ** 2 * p0[1] + 2 * t * (1 - t) * c[1] + t * t * p1[1]) for t in (i / n for i in range(n + 1))]


def inside(px, py, pts):
    hit = False
    for (ax, ay), (bx, by) in zip(pts, pts[1:] + pts[:1]):
        if (ay > py) != (by > py) and px < ax + (py - ay) * (bx - ax) / (by - ay):
            hit = not hit
    return hit


# evolve-graph: a commit line that sprouts (a seedling growing out of the graph).
# Shapes in paint order: (kind, color, params). Distances are in design units.
GREEN = (0x57, 0xc7, 0x85)


def leaf(base, c1, tip, c2):
    return quad(base, c1, tip)[:-1] + quad(tip, c2, base)[:-1]


SHAPES = [
    ('poly', BLUE, ([(50, 61), (50, 82)], 3.5)),
    ('poly', GREEN, ([(50, 41), (50, 61)], 3.5)),
    ('fill', GREEN, (leaf((48, 44), (27.5, 47.3), (20, 28), (40.5, 24.7)), 0)),
    ('fill', GREEN, (leaf((52, 40), (75.3, 40.3), (82, 18), (58.7, 17.7)), 0)),
    ('poly', BG, ([(46, 42), (27, 32)], 1.1)),  # midribs
    ('poly', BG, ([(54, 38), (75, 23)], 1.1)),
    ('circle', BG, ((50, 61), 10)), ('circle', BLUE, ((50, 61), 7.5)),
    ('circle', BG, ((50, 82), 10)), ('circle', BLUE, ((50, 82), 7.5)),
]


def bbox(kind, params):
    if kind == 'circle':
        (cx, cy), r = params
        return cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1
    pts, w = params
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return min(xs) - w - 1, min(ys) - w - 1, max(xs) + w + 1, max(ys) + w + 1


def render(size, maskable):
    px = bytearray(size * size * 4)
    unit = size / 100.0
    # maskable icons get cropped to a circle: full-bleed background, art shrunk into the safe zone
    scale, radius = (0.78, 0) if maskable else (1.0, 22)
    boxes = [bbox(k, p) for k, p, in ((s[0], s[2]) for s in SHAPES)]
    for yi in range(size):
        for xi in range(size):
            x, y = (xi + 0.5) / unit, (yi + 0.5) / unit
            cov = max(0.0, min(1.0, 0.5 - rounded_rect_sd(x, y, radius) * unit))
            if cov <= 0:
                continue
            r, g, b = BG
            # art coordinates (undo the safe-zone scaling around the centre)
            ax, ay = 50 + (x - 50) / scale, 50 + (y - 50) / scale
            for (kind, col, params), (x0, y0, x1, y1) in zip(SHAPES, boxes):
                if not (x0 <= ax <= x1 and y0 <= ay <= y1):
                    continue
                if kind == 'circle':
                    (cx, cy), rad = params
                    d = math.hypot(ax - cx, ay - cy) - rad
                elif kind == 'fill':
                    pts = params[0]
                    d = min(seg_dist(ax, ay, *a, *b) for a, b in zip(pts, pts[1:] + pts[:1]))
                    d = -d if inside(ax, ay, pts) else d
                else:
                    pts, w = params
                    d = min(seg_dist(ax, ay, *pts[i], *pts[i + 1]) for i in range(len(pts) - 1)) - w
                a = max(0.0, min(1.0, 0.5 - d * unit * scale))
                if a > 0:
                    r, g, b = (r + (col[0] - r) * a, g + (col[1] - g) * a, b + (col[2] - b) * a)
            o = (yi * size + xi) * 4
            px[o:o + 4] = bytes((round(r), round(g), round(b), round(cov * 255)))
    return px


def png_bytes(size, px):
    raw = b''.join(b'\x00' + bytes(px[y * size * 4:(y + 1) * size * 4]) for y in range(size))

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    return (b'\x89PNG\r\n\x1a\n'
            + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def ico_bytes(sizes):
    """Windows .ico with PNG-compressed entries (supported since Vista)."""
    pngs = [png_bytes(s, render(s, False)) for s in sizes]
    head = struct.pack('<HHH', 0, 1, len(sizes))
    offset, entries = 6 + 16 * len(sizes), b''
    for s, data in zip(sizes, pngs):
        entries += struct.pack('<BBBBHHII', s % 256, s % 256, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    return head + entries + b''.join(pngs)


if __name__ == '__main__':
    for name, size, maskable in (('icon-192.png', 192, False), ('icon-512.png', 512, False),
                                 ('icon-maskable-512.png', 512, True)):
        with open(os.path.join(WEB, name), 'wb') as f:
            f.write(png_bytes(size, render(size, maskable)))
        print('wrote web/' + name)
    build = os.path.join(os.path.dirname(WEB), 'desktop', 'build')
    os.makedirs(build, exist_ok=True)
    with open(os.path.join(build, 'icon.ico'), 'wb') as f:
        f.write(ico_bytes([16, 24, 32, 48, 64, 128, 256]))
    print('wrote desktop/build/icon.ico')
