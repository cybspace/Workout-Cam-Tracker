"""Generate crisp PNG PWA icons (180x180, 192x192, 512x512) using Python stdlib only."""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent.parent / "app" / "icons"


def png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def write_rgba_png(path: Path, width: int, height: int, pixels: bytearray) -> None:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0 (None)
        raw.extend(pixels[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    png = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)


def dist_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    denom = vx * vx + vy * vy
    t = 0.0 if denom == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / denom))
    cx, cy = ax + t * vx, ay + t * vy
    return math.hypot(px - cx, py - cy)


def render_icon(size: int) -> bytearray:
    buf = bytearray(size * size * 4)
    # Minimalist dark badge with glowing camera-frame corners & stylized emerald pose angle
    ax, ay = 0.28, 0.72
    bx, by = 0.50, 0.34
    cx, cy = 0.74, 0.66

    for y in range(size):
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size
            # Subtle radial gradient dark slate background
            r_bg = math.hypot(nx - 0.5, ny - 0.45)
            mix = max(0.0, min(1.0, 1.0 - r_bg * 1.15))
            r = int(11 + 14 * mix)
            g = int(15 + 22 * mix)
            b = int(23 + 34 * mix)

            # Outer subtle ring (camera viewfinder)
            ring_d = abs(math.hypot(nx - 0.5, ny - 0.5) - 0.39)
            if ring_d < 0.018:
                alpha = max(0.0, min(1.0, (0.018 - ring_d) / 0.008)) * 0.45
                r = int(r * (1 - alpha) + 56 * alpha)
                g = int(g * (1 - alpha) + 189 * alpha)
                b = int(b * (1 - alpha) + 248 * alpha)

            # Two pose skeleton segments (cyan -> emerald)
            d1 = dist_segment(nx, ny, ax, ay, bx, by)
            d2 = dist_segment(nx, ny, bx, by, cx, cy)
            d_seg = min(d1, d2)
            seg_radius = 0.042
            if d_seg < seg_radius + 0.012:
                alpha = max(0.0, min(1.0, (seg_radius + 0.012 - d_seg) / 0.012))
                sr, sg, sb = (34, 197, 94) if d2 < d1 else (56, 189, 248)
                r = int(r * (1 - alpha) + sr * alpha)
                g = int(g * (1 - alpha) + sg * alpha)
                b = int(b * (1 - alpha) + sb * alpha)

            # Three joint dots (vertex bright white)
            for idx, (jx, jy) in enumerate(((ax, ay), (bx, by), (cx, cy))):
                jd = math.hypot(nx - jx, ny - jy)
                jr = 0.068 if idx == 1 else 0.056
                if jd < jr + 0.010:
                    alpha = max(0.0, min(1.0, (jr + 0.010 - jd) / 0.010))
                    jr_c, jg_c, jb_c = (255, 255, 255) if idx == 1 else (34, 197, 94) if idx == 2 else (56, 189, 248)
                    r = int(r * (1 - alpha) + jr_c * alpha)
                    g = int(g * (1 - alpha) + jg_c * alpha)
                    b = int(b * (1 - alpha) + jb_c * alpha)

            offset = (y * size + x) * 4
            buf[offset] = r
            buf[offset + 1] = g
            buf[offset + 2] = b
            buf[offset + 3] = 255
    return buf


def main() -> None:
    targets = [
        ("apple-touch-icon.png", 180),
        ("icon-192.png", 192),
        ("icon-512.png", 512),
    ]
    for name, sz in targets:
        out = OUT_DIR / name
        write_rgba_png(out, sz, sz, render_icon(sz))
        print(f"Generated {out.name} ({sz}x{sz}, {out.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
