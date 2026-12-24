#!/usr/bin/env python3
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DEFAULT_SRC = os.path.join(ROOT, "src", "forever_data.rs")
OUT = os.path.join(ROOT, "blood", "src", "forever_tables.blood")


def extract_block(text: str, start_marker: str, end_marker: str = "];") -> str:
    i = text.index(start_marker) + len(start_marker)
    j = text.index(end_marker, i)
    return text[i:j]


def main() -> None:
    src_path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SRC
    with open(src_path, "r", encoding="utf-8") as f:
        text = f.read()

    classes_block = extract_block(text, "const CLASSES: [&str; 13] = [")
    classes = re.findall(r'"([^"]*)"', classes_block)

    class_block = extract_block(
        text, "static CLASS_SPELLS: &[(u32, u8)] = &["
    )
    class_pairs = [(int(a), int(b)) for a, b in re.findall(r"\((\d+),(\d+)\)", class_block)]

    maps_block = extract_block(text, "static INSTANCE_MAPS: &[u32] = &[")
    maps = [int(x) for x in re.findall(r"\d+", maps_block)]

    item_block = extract_block(
        text, "static ITEM_SPELLS: &[(u32, u8)] = &["
    )
    item_pairs = [(int(a), int(b)) for a, b in re.findall(r"\((\d+),(\d+)\)", item_block)]

    parts = ["namespace combat_scribe", ""]

    def str_array(name: str, items, ty: str | None = None) -> None:
        elem = ty if ty is not None else "str"
        line = f"pub const {name}: [{elem}; {len(items)}] = ["
        if ty is None:
            for x in items:
                line += "\n    " + '"' + x.replace("\\", "\\\\").replace('"', '\\"') + '",'
        else:
            for x in items:
                line += f"\n    {x},"
        line += "\n]"
        parts.append(line)

    def key_val_arrays(prefix: str, pairs) -> None:
        str_array(f"{prefix}_KEYS", [a for a, _ in pairs], "u32")
        str_array(f"{prefix}_VALS", [b for _, b in pairs], "u8")

    str_array("FOREVER_CLASSES", classes)
    key_val_arrays("CLASS_SPELLS", class_pairs)
    str_array("INSTANCE_MAPS", maps, "u32")
    key_val_arrays("ITEM_SPELLS", item_pairs)

    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n\n".join(parts) + "\n")


if __name__ == "__main__":
    main()
