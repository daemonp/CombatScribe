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

// Compact row from the generated lookup table:
// [name, quality, slot, iconFileDataID, enchantable].
export type LookupItem = readonly [string, number, string, number, number];

export interface GearEntry {
  slot: number;
  itemId: number;
  ilvl: number;
  enchant: number;
  tempEnchant: number;
  bonusIds: number[];
}

// Slots whose equipped item can take an enchant but has no permanent enchant
// (enchant === 0). Temporary weapon oils/stones do not count as permanent.
// Items absent from the lookup are never flagged, so an unknown item type
// cannot produce a false "missing enchant".
export function missingEnchantSlots(
  gear: readonly (GearEntry | null)[],
  lookup: (itemId: number) => LookupItem | undefined,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < gear.length; i++) {
    const g = gear[i];
    if (!g || g.enchant > 0) continue;
    const row = lookup(g.itemId);
    if (row && row[4] === 1) out.push(g.slot);
  }
  return out;
}
