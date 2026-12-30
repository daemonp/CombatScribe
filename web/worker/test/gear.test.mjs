import test from "node:test";
import assert from "node:assert/strict";
import { GEAR_SLOT_NAMES, WORLD_BUFF_NAMES, missingEnchantSlots } from "../src/gear.ts";

const items = new Map([
  [100, ["Helm", 4, "head", 1, 1]],
  [101, ["Sword", 4, "mainhand", 2, 1]],
  [102, ["Shield", 4, "shield", 3, 1]],
  [103, ["Wand", 3, "wand", 4, 0]],
  [104, ["Ring", 4, "finger", 5, 0]],
  [105, ["Gloves", 4, "hands", 6, 1]],
]);
const lookup = (id) => items.get(id);

function g(slot, itemId, enchant = 0, tempEnchant = 0) {
  return { slot, itemId, ilvl: 60, enchant, tempEnchant, bonusIds: [] };
}

test("gear slot names match the parser's 19 slots", () => {
  assert.equal(GEAR_SLOT_NAMES.length, 19);
  assert.equal(GEAR_SLOT_NAMES[0], "head");
  assert.equal(GEAR_SLOT_NAMES[15], "mainhand");
  assert.equal(GEAR_SLOT_NAMES[16], "offhand");
  assert.equal(GEAR_SLOT_NAMES[17], "ranged");
  assert.equal(GEAR_SLOT_NAMES[18], "tabard");
});

test("missingEnchantSlots respects enchantable items and never flags rings, wands, unknown or empty slots", () => {
  const gear = [
    g(0, 100, 0), // head: flagged
    null, // neck empty
    g(4, 999, 0), // unknown item: not flagged
    g(9, 105, 0, 0), // hands: flagged
    g(10, 104, 0), // ring: never flagged
    g(15, 101, 0, 2627), // main hand with only temporary oil: permanent missing
    g(16, 102, 0), // shield: enchantable, flagged
    g(17, 103, 0), // wand: not flagged
    g(15, 101, 1900, 0), // enchanted weapon: not flagged
  ];
  // slot indexes must be respected even if an array index differs
  assert.deepEqual(missingEnchantSlots(gear, lookup), [0, 9, 15, 16]);
});

test("world buff canonical ids have display names", () => {
  for (const id of [22888, 460939, 16609, 15366, 22817, 22818, 22820, 24426]) {
    assert.equal(typeof WORLD_BUFF_NAMES[id], "string");
    assert.ok(WORLD_BUFF_NAMES[id].length > 0);
  }
});
