"""Generate SnapGrab toolbar/store icons (16, 48, 128 px PNG).

Pure standard library: shapes are described in a 0..1 coordinate space and
rasterised with supersampling, so the result is anti-aliased and crisp at
every size. Run from the project root:  python tools/make_icons.py
"""
import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")

# Per-size tuning: small icons get thicker strokes so they stay legible.
SIZES = {
    16: dict(margin=0.0, frame=0.125, radius=0.25, shaft_w=0.125, shaft_top=0.19, head_top=0.44,
             head_w=0.42, tip=0.68, tray_top=0.71, tray_h=0.09, tray_x=0.28, ss=8),
    48: dict(margin=0.02, frame=0.095, radius=0.24, shaft_w=0.11, shaft_top=0.22, head_top=0.47,
             head_w=0.42, tip=0.69, tray_top=0.745, tray_h=0.07, tray_x=0.27, ss=6),
    128: dict(margin=0.02, frame=0.085, radius=0.23, shaft_w=0.10, shaft_top=0.22, head_top=0.48,
              head_w=0.40, tip=0.69, tray_top=0.745, tray_h=0.065, tray_x=0.27, ss=4),
}

GRAD_A = (124, 92, 255)   # violet, top-left
GRAD_B = (34, 211, 238)   # cyan, bottom-right
SCREEN_A = (17, 19, 38)   # inner "media screen", top
SCREEN_B = (30, 27, 64)   # inner "media screen", bottom
WHITE = (255, 255, 255)


def lerp(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


def in_round_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def in_triangle(px, py, a, b, c):
    def sign(p1, p2, p3):
        return (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1])
    p = (px, py)
    d1, d2, d3 = sign(p, a, b), sign(p, b, c), sign(p, c, a)
    neg = d1 < 0 or d2 < 0 or d3 < 0
    pos = d1 > 0 or d2 > 0 or d3 > 0
    return not (neg and pos)


def sample(x, y, p):
    """Colour (r, g, b, a) of the icon at point (x, y) in 0..1 space."""
    m = p["margin"]
    if not in_round_rect(x, y, m, m, 1 - m, 1 - m, p["radius"]):
        return (0, 0, 0, 0)
    # Gradient frame.
    t = min(max((x + y) / 2, 0), 1)
    col = lerp(GRAD_A, GRAD_B, t)
    f = m + p["frame"]
    inner_r = max(p["radius"] - p["frame"] * 0.9, 0.02)
    if in_round_rect(x, y, f, f, 1 - f, 1 - f, inner_r):
        col = lerp(SCREEN_A, SCREEN_B, (y - f) / (1 - 2 * f))
        # Download arrow: shaft + head, then a tray underneath.
        sw = p["shaft_w"] / 2
        ht, hw = p["head_top"], p["head_w"] / 2
        shaft = in_round_rect(x, y, 0.5 - sw, p["shaft_top"], 0.5 + sw, ht + 0.02, sw * 0.6)
        head = in_triangle(x, y, (0.5 - hw, ht), (0.5 + hw, ht), (0.5, p["tip"]))
        ty, th, tx = p["tray_top"], p["tray_h"], p["tray_x"]
        tray = in_round_rect(x, y, tx, ty, 1 - tx, ty + th, th / 2)
        if shaft or head or tray:
            # Arrow picks up a faint tint of the gradient for a sleeker look.
            col = lerp(WHITE, lerp(GRAD_A, GRAD_B, y), 0.12) if not tray else lerp(WHITE, GRAD_B, 0.35)
    return (*col, 255)


def render(size):
    p = SIZES[size]
    ss = p["ss"]
    rows = []
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r = g = b = a = 0.0
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    cr, cg, cb, ca = sample(x, y, p)
                    w = ca / 255
                    r += cr * w
                    g += cg * w
                    b += cb * w
                    a += w
            n = ss * ss
            if a > 0:
                row += bytes((round(r / a), round(g / a), round(b / a), round(255 * a / n)))
            else:
                row += b"\x00\x00\x00\x00"
        rows.append(bytes(row))
    return rows


def write_png(path, size, rows):
    raw = b"".join(b"\x00" + r for r in rows)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as fh:
        fh.write(png)


if __name__ == "__main__":
    os.makedirs(OUT_DIR, exist_ok=True)
    for s in SIZES:
        out = os.path.join(OUT_DIR, f"icon{s}.png")
        write_png(out, s, render(s))
        print("wrote", os.path.normpath(out))
