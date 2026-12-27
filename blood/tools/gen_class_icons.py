#!/usr/bin/env python3
import os
import struct
import sys
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ICON_DIR = os.path.join(ROOT, "assets", "class_icons")
OUT = os.path.join(ROOT, "blood", "src", "ui_icons.blood")

CLASSES = [
    ("WARRIOR", "warrior.png"),
    ("PALADIN", "paladin.png"),
    ("HUNTER", "hunter.png"),
    ("ROGUE", "rogue.png"),
    ("PRIEST", "priest.png"),
    ("SHAMAN", "shaman.png"),
    ("MAGE", "mage.png"),
    ("WARLOCK", "warlock.png"),
    ("DRUID", "druid.png"),
]


def paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png_rgba(path):
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG: " + path)
    pos = 8
    width = height = bit_depth = color_type = interlace = None
    idat = bytearray()
    while pos < len(data):
        size = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        payload = data[pos + 8:pos + 8 + size]
        pos += 12 + size
        if kind == b"IHDR":
            width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(">IIBBBBB", payload)
            if bit_depth != 8 or color_type != 2 or interlace != 0 or comp != 0 or flt != 0:
                raise ValueError("unsupported PNG format in " + path)
        elif kind == b"IDAT":
            idat.extend(payload)
        elif kind == b"IEND":
            break
    if width is None or height is None:
        raise ValueError("missing IHDR: " + path)
    raw = zlib.decompress(bytes(idat))
    bpp = 3
    stride = width * bpp
    if len(raw) != height * (stride + 1):
        raise ValueError("unexpected PNG data size: " + path)
    prev = bytearray(stride)
    rgba = bytearray()
    at = 0
    for _y in range(height):
        ft = raw[at]
        at += 1
        line = bytearray(raw[at:at + stride])
        at += stride
        for i in range(stride):
            x = line[i]
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if ft == 0:
                val = x
            elif ft == 1:
                val = (x + a) & 0xff
            elif ft == 2:
                val = (x + b) & 0xff
            elif ft == 3:
                val = (x + ((a + b) >> 1)) & 0xff
            elif ft == 4:
                val = (x + paeth(a, b, c)) & 0xff
            else:
                raise ValueError("bad PNG filter: " + path)
            line[i] = val
        for i in range(0, stride, 3):
            rgba.append(line[i])
            rgba.append(line[i + 1])
            rgba.append(line[i + 2])
            rgba.append(255)
        prev = line
    return width, height, bytes(rgba)


def bytes_literal(raw):
    return 'b"' + ''.join('\\x%02x' % b for b in raw) + '"'


def main():
    icons = []
    dims = None
    for cls, fname in CLASSES:
        w, h, rgba = decode_png_rgba(os.path.join(ICON_DIR, fname))
        if dims is None:
            dims = (w, h)
        elif dims != (w, h):
            raise ValueError("icon dimensions differ")
        icons.append((cls, rgba))
    w, h = dims
    out = ["namespace combat_scribe", ""]
    out.append(f"pub const CLASS_ICON_SIZE: u64 = {w}u64")
    out.append("")
    for cls, rgba in icons:
        out.append(f"priv const {cls}_RGBA: [u8; {len(rgba)}] = {bytes_literal(rgba)}")
        out.append("")
    out.append("pub fn class_icon_rgba(class: str) -> Vec<u8> {")
    out.append(f"    let out: Vec<u8> = Vec.with_capacity<u8>({w * h * 4}u64)")
    out.append("    match class {")
    for cls, _ in icons:
        out.append(f'        "{cls}" => out.push_bytes({cls}_RGBA),')
    out.append("        _ => {}")
    out.append("    }")
    out.append("    out")
    out.append("}")
    with open(OUT, "w", encoding="ascii", newline="\n") as f:
        f.write("\n".join(out) + "\n")
    print(f"wrote {OUT} icons={len(icons)} size={w}x{h}")


if __name__ == "__main__":
    main()
