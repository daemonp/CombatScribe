import test from "node:test";
import assert from "node:assert/strict";
import {
  GEAR_SLOT_NAMES,
  WORLD_BUFF_NAMES,
  WORLD_BUFF_SHORT_NAMES,
  COUNTED_ENCHANT_SLOTS,
  INFO_ONLY_ENCHANT_SLOTS,
  averageItemLevel,
  missingEnchantSlots,
} from "../src/gear.ts";

const items = new Map([
  [100, ["Helm", 4, 0]], // head: enchantable item but info-only slot
  [101, ["Sword", 4, 1]],
  [102, ["Shield", 4, 1]],
  [103, ["Wand", 3, 0]],
  [104, ["Ring", 4, 0]],
  [105, ["Gloves", 4, 1]],
  [106, ["Bow", 3, 1]],
  [107, ["Fishing Pole", 1, 0]],
]);
const lookup = (id) => items.get(id);

function g(slot, itemId, enchant = 0, tempEnchant = 0, ilvl = 60) {
  return { slot, itemId, ilvl, enchant, tempEnchant, bonusIds: [] };
}

test("gear slot names match the parser's 19 slots", () => {
  assert.equal(GEAR_SLOT_NAMES.length, 19);
  assert.equal(GEAR_SLOT_NAMES[0], "head");
  assert.equal(GEAR_SLOT_NAMES[15], "mainhand");
  assert.equal(GEAR_SLOT_NAMES[16], "offhand");
  assert.equal(GEAR_SLOT_NAMES[17], "ranged");
  assert.equal(GEAR_SLOT_NAMES[18], "tabard");
});

test("counted and information-only slots cover all 19 slots exactly once", () => {
  const all = [...COUNTED_ENCHANT_SLOTS, ...INFO_ONLY_ENCHANT_SLOTS].sort();
  assert.deepEqual(all, [...GEAR_SLOT_NAMES].sort());
  assert.equal(new Set(all).size, 19);
  assert.ok(COUNTED_ENCHANT_SLOTS.includes("neck"));
  assert.ok(INFO_ONLY_ENCHANT_SLOTS.includes("ranged"));
  assert.ok(!COUNTED_ENCHANT_SLOTS.includes("ranged"));
  assert.ok(INFO_ONLY_ENCHANT_SLOTS.includes("head"));
  assert.ok(INFO_ONLY_ENCHANT_SLOTS.includes("shoulder"));
});

test("missingEnchantSlots respects enchantable items and never flags info-only, unknown, empty, ranged, fishing or wands", () => {
  const gear = [
    g(0, 100, 0), // head: info only, never flagged even if enchantable bit set
    null, // neck empty
    g(4, 999, 0), // unknown item: not flagged
    g(9, 105, 0, 0), // hands: flagged
    g(10, 104, 0), // ring: never flagged
    g(15, 101, 0, 2627), // main hand with only temporary oil: permanent missing
    g(16, 102, 0), // shield: enchantable, flagged
    g(17, 103, 0), // wand: not flagged
    g(15, 107, 0), // fishing pole: never flagged
    g(17, 106, 0), // bow: ranged is information only, never flagged
    g(15, 101, 1900, 0), // enchanted weapon: not flagged
  ];
  assert.deepEqual(missingEnchantSlots(gear, lookup), [9, 15, 16]);
});

test("averageItemLevel excludes shirt and tabard and empty/zero ilvl slots and rounds down", () => {
  const gear = [
    g(0, 100, 0, 0, 61),
    g(3, 100, 0, 0, 100), // shirt excluded
    g(4, 105, 0, 0, 64),
    g(15, 101, 0, 0, 0), // zero ilvl ignored
    null,
    g(18, 100, 0, 0, 1), // tabard excluded
  ];
  assert.equal(averageItemLevel(gear), 62); // floor((61 + 64) / 2) = 62
  assert.equal(averageItemLevel([null, g(3, 100, 0, 0, 100)]), null);
});

test("world buff canonical ids have full and short display names", () => {
  for (const id of [22888, 460939, 16609, 15366, 22817, 22818, 22820, 24426]) {
    assert.equal(typeof WORLD_BUFF_NAMES[id], "string");
    assert.ok(WORLD_BUFF_NAMES[id].length > 0);
    assert.equal(typeof WORLD_BUFF_SHORT_NAMES[id], "string");
    assert.ok(WORLD_BUFF_SHORT_NAMES[id].length > 0);
  }
  assert.equal(WORLD_BUFF_SHORT_NAMES[22888], "Rallying Cry");
});
