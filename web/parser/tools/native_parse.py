#!/usr/bin/env python3
"""Run the natively built parser cdylib on a log file and print its JSON.

Usage: native_parse.py <libscribe_parser.so> <log-file>

Used only to regenerate the testdata/*.expected.json reference outputs; the
Worker never uses this file.
"""
import ctypes
import sys


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: native_parse.py <libscribe_parser.so> <log-file>", file=sys.stderr)
        return 2
    lib = ctypes.CDLL(sys.argv[1])
    lib.scribe_parse_json.argtypes = [
        ctypes.c_char_p,
        ctypes.c_size_t,
        ctypes.c_char_p,
        ctypes.c_size_t,
    ]
    lib.scribe_parse_json.restype = ctypes.c_int32
    with open(sys.argv[2], "rb") as f:
        data = f.read()
    out = ctypes.create_string_buffer(256 * 1024)
    rc = lib.scribe_parse_json(data, len(data), out, len(out))
    if rc == -3:
        need = int.from_bytes(out.raw[:8], "little")
        out = ctypes.create_string_buffer(need + 1024)
        rc = lib.scribe_parse_json(data, len(data), out, len(out))
    if rc < 0:
        print(f"parse failed: rc={rc}", file=sys.stderr)
        return 1
    sys.stdout.buffer.write(out.raw[:rc])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
