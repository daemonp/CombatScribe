#!/usr/bin/env python3
"""Generate Blood lookup tables from data/raids.toml and data/consumables.toml.

Mirrors the codegen in build.rs. Run from anywhere:
    python3 blood/tools/gen_tables.py
Writes blood/src/raid_tables.blood and blood/src/consumable_tables.blood.
"""
import itertools
import os
import tomllib

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(ROOT, "blood", "src")


def q(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def str_array(name: str, items: list[str], pub: bool = True) -> str:
    vis = "pub " if pub else "priv "
    out = [f"{vis}const {name}: [str; {len(items)}] = ["]
    for x in items:
        out.append(f"    {q(x)},")
    out.append("]")
    return "\n".join(out)


def num_array(name: str, ty: str, items: list[int], pub: bool = True) -> str:
    vis = "pub " if pub else "priv "
    out = [f"{vis}const {name}: [{ty}; {len(items)}] = ["]
    for x in items:
        out.append(f"    {x},")
    out.append("]")
    return "\n".join(out)


def generate_raid():
    with open(os.path.join(DATA, "raids.toml"), "rb") as f:
        db = tomllib.load(f)

    npc_to_raid = []
    boss_to_raid = []
    all_bosses = []
    raid_encounter_counts = []
    for raid in db["raid"]:
        raid_lower = raid["name"].lower()
        raid_encounter_counts.append((raid_lower, int(raid["encounter_count"])))
        for boss in raid.get("bosses", []):
            low = boss.lower()
            npc_to_raid.append((low, raid_lower))
            boss_to_raid.append((low, raid_lower))
            all_bosses.append(low)
        for trash in raid.get("trash", []):
            low = trash.lower()
            npc_to_raid.append((low, raid_lower))

    boss_to_encounter = []
    for raid in db["raid"]:
        for group in raid.get("encounter_groups", []):
            for boss in group["bosses"]:
                boss_to_encounter.append((boss.lower(), group["name"]))
    boss_to_encounter.sort()

    npc_to_raid.sort()
    npc_to_raid = [next(g) for _, g in itertools.groupby(npc_to_raid, key=lambda x: x[0])]
    boss_to_raid.sort()
    boss_to_raid = [next(g) for _, g in itertools.groupby(boss_to_raid, key=lambda x: x[0])]
    all_bosses.sort()
    all_bosses = list(dict.fromkeys(all_bosses))
    raid_encounter_counts.sort()

    zone_aliases = sorted((k.lower(), v.lower()) for k, v in db["zone_aliases"].items())
    overworld = sorted(z.lower() for z in db["overworld"]["zones"])
    raid_names = sorted(r["name"].lower() for r in db["raid"])
    dungeon_names = sorted(r["name"].lower() for r in db["raid"] if r.get("dungeon", False))

    parts = ["namespace combat_scribe", ""]
    parts.append(str_array("NPC_TO_RAID_KEYS", [k for k, _ in npc_to_raid]))
    parts.append(str_array("NPC_TO_RAID_VALS", [v for _, v in npc_to_raid]))
    parts.append(str_array("BOSS_TO_RAID_KEYS", [k for k, _ in boss_to_raid]))
    parts.append(str_array("BOSS_TO_RAID_VALS", [v for _, v in boss_to_raid]))
    parts.append(str_array("ALL_BOSSES", all_bosses))
    parts.append(str_array("BOSS_TO_ENCOUNTER_KEYS", [k for k, _ in boss_to_encounter]))
    parts.append(str_array("BOSS_TO_ENCOUNTER_VALS", [v for _, v in boss_to_encounter]))
    parts.append(str_array("RAID_ENCOUNTER_COUNTS_KEYS", [k for k, _ in raid_encounter_counts]))
    parts.append(num_array("RAID_ENCOUNTER_COUNTS_VALS", "u64", [v for _, v in raid_encounter_counts]))
    parts.append(str_array("ZONE_ALIASES_KEYS", [k for k, _ in zone_aliases]))
    parts.append(str_array("ZONE_ALIASES_VALS", [v for _, v in zone_aliases]))
    parts.append(str_array("OVERWORLD_ZONES", overworld))
    parts.append(str_array("ALL_RAID_ZONES", raid_names))
    parts.append(str_array("DUNGEON_ZONES", dungeon_names))
    with open(os.path.join(OUT, "raid_tables.blood"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n\n".join(parts) + "\n")


def generate_consumable():
    with open(os.path.join(DATA, "consumables.toml"), "rb") as f:
        db = tomllib.load(f)

    ignored = sorted(db["ignored"]["items"])

    item_to_cat = []
    for cat_idx, cat in enumerate(db["category"]):
        for item in cat["items"]:
            item_to_cat.append((item, cat_idx))
    item_to_cat.sort(key=lambda x: x[0])

    prefixes = []
    for cat_idx, cat in enumerate(db["category"]):
        if "prefix" in cat and cat["prefix"] is not None:
            prefixes.append((cat["prefix"], cat_idx))

    display_names = [cat["display"] for cat in db["category"]]

    buff_to_cat = []
    for cat_idx, cat in enumerate(db["category"]):
        for buff in cat.get("buff_names", []):
            buff_to_cat.append((buff, cat_idx))
    buff_to_cat.sort(key=lambda x: x[0])

    death_persistent = [
        idx for idx, cat in enumerate(db["category"]) if cat.get("death_persistent", False)
    ]

    parts = ["namespace combat_scribe", ""]
    parts.append(str_array("IGNORED_ITEMS", ignored))
    parts.append(str_array("ITEM_TO_CATEGORY_KEYS", [k for k, _ in item_to_cat]))
    parts.append(num_array("ITEM_TO_CATEGORY_VALS", "u8", [v for _, v in item_to_cat]))
    parts.append(str_array("CATEGORY_PREFIXES_KEYS", [k for k, _ in prefixes]))
    parts.append(num_array("CATEGORY_PREFIXES_VALS", "u8", [v for _, v in prefixes]))
    parts.append(str_array("CATEGORY_DISPLAY_NAMES", display_names))
    parts.append(str_array("BUFF_TO_CATEGORY_KEYS", [k for k, _ in buff_to_cat]))
    parts.append(num_array("BUFF_TO_CATEGORY_VALS", "u8", [v for _, v in buff_to_cat]))
    parts.append(num_array("DEATH_PERSISTENT_CATEGORIES", "u8", death_persistent))
    with open(os.path.join(OUT, "consumable_tables.blood"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n\n".join(parts) + "\n")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    generate_raid()
    generate_consumable()
