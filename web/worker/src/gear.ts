// Data-side helpers for the gear/talents and world-buff report views.
// Parser output uses equipment slot indexes 0..18 in this order:
export const GEAR_SLOT_NAMES = [
  "head", "neck", "shoulder", "shirt", "chest", "waist", "legs", "feet",
  "wrist", "hands", "finger1", "finger2", "trinket1", "trinket2", "back",
  "mainhand", "offhand", "ranged", "tabard",
] as const;

export const WORLD_BUFF_NAMES: Record<number, string> = {
  22888: "Rallying Cry of the Dragonslayer",
  460939: "Might of Stormwind",
  16609: "Warchief's Blessing",
  15366: "Songflower Serenade",
  22817: "Fengus' Ferocity",
  22818: "Mol'dar's Moxie",
  22820: "Slip'kik's Savvy",
  24426: "Spirit of Zandalar",
};

export const WORLD_BUFF_SHORT_NAMES: Record<number, string> = {
  22888: "Rallying Cry",
  460939: "Might of Stormwind",
  16609: "Warchief's Blessing",
  15366: "Songflower",
  22817: "Fengus' Ferocity",
  22818: "Mol'dar's Moxie",
  22820: "Slip'kik's Savvy",
  24426: "Spirit of Zandalar",
};

// Slots where a normal permanent enchant exists, real logs show players using
// it, and a missing enchant is counted. Head, shoulder and ranged are
// information only: head/shoulder enchants need quest/rare items and only
// 2.4% of worn ranged items have an enchant (mostly bows/guns/crossbows).
// Shirt, waist, rings, trinkets and tabard have no permanent enchant in the
// logs (0% coverage) and are information only. Fishing poles, wands and relics
// are never flagged (the lookup marks them non-enchantable).
export const COUNTED_ENCHANT_SLOTS = [
  "neck", "chest", "legs", "feet", "wrist", "hands", "back",
  "mainhand", "offhand",
] as const;
export const INFO_ONLY_ENCHANT_SLOTS = [
  "head", "shoulder", "ranged", "shirt", "waist", "finger1", "finger2",
  "trinket1", "trinket2", "tabard",
] as const;

// Compact row from the generated lookup table:
// [name, quality, enchantable] where quality is 0 poor .. 7 heirloom.
export type LookupItem = readonly [string, number, number];

export interface GearEntry {
  slot: number;
  itemId: number;
  ilvl: number;
  enchant: number;
  tempEnchant: number;
  bonusIds: number[];
}

// Mean item level of equipped slots, excluding shirt (3) and tabard (18),
// rounded down to match the parser's existing item level. Empty/zero-ilvl
// slots are ignored. Returns null when no item level is known.
export function averageItemLevel(gear: readonly (GearEntry | null)[]): number | null {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < gear.length; i++) {
    const g = gear[i];
    if (!g || !(g.ilvl > 0) || g.slot === 3 || g.slot === 18) continue;
    sum += g.ilvl;
    count += 1;
  }
  return count > 0 ? Math.floor(sum / count) : null;
}

// Slots whose equipped item can take a counted permanent enchant but has no
// permanent enchant (enchant === 0). Temporary weapon oils/stones do not
// count as permanent. Items absent from the lookup are never flagged, so an
// unknown item cannot produce a false "missing enchant"; fishing poles, wands,
// relics and information-only slots are non-enchantable/non-counted and never
// flagged.
export function missingEnchantSlots(
  gear: readonly (GearEntry | null)[],
  lookup: (itemId: number) => LookupItem | undefined,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < gear.length; i++) {
    const g = gear[i];
    if (!g || g.enchant > 0) continue;
    const slotName = GEAR_SLOT_NAMES[g.slot];
    if (!slotName || !(COUNTED_ENCHANT_SLOTS as readonly string[]).includes(slotName)) continue;
    const row = lookup(g.itemId);
    if (row && row[2] === 1) out.push(g.slot);
  }
  return out;
}
