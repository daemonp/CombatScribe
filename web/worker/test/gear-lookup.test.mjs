import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  buildLookup,
  buildTalents,
  cleanName,
  itemEnchantable,
  parseEnchants,
  parseItems,
  parseSpells,
  parseTraits,
  safeJson,
} from "../scripts/build-gear-lookup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, "fixtures", "everlook");
const traitsFile = path.join(fixtureDir, "traits.json");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gear-lookup-test-"));
}

function fixtureItems() {
  return JSON.parse(fs.readFileSync(path.join(fixtureDir, "items.json"), "utf8"));
}
function fixtureEnchants() {
  return JSON.parse(fs.readFileSync(path.join(fixtureDir, "enchants.json"), "utf8"));
}
function fixtureSpells() {
  return JSON.parse(fs.readFileSync(path.join(fixtureDir, "spells.json"), "utf8"));
}

test("lookup build writes split hashed assets and a manifest with only page-needed data", async () => {
  const out = tmpDir();
  const logs = [];
  const res = await buildLookup({ sourceDir: fixtureDir, outDir: out, traitsFile, log: (l) => logs.push(l) });
  assert.equal(res.build, "1.60.1.71619");
  const manifestPath = path.join(out, "gear-lookup.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.v, 1);
  assert.equal(manifest.build, "1.60.1.71619");
  for (const kind of ["items", "enchants", "talents"]) {
    assert.match(manifest[kind], new RegExp(`^/assets/gear-${kind}\\.[0-9a-f]{16}\\.json$`));
    const file = path.join(out, manifest[kind]);
    assert.ok(fs.existsSync(file));
    const bytes = fs.readFileSync(file);
    const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    assert.ok(manifest[kind].includes(`.${hash}.json`));
    assert.ok(res.summary[kind].rawBytes > 0 && res.summary[kind].gzipBytes > 0);
  }
  const items = JSON.parse(fs.readFileSync(path.join(out, manifest.items), "utf8"));
  assert.equal(items.v, 1);
  assert.equal(items.build, "1.60.1.71619");
  assert.equal(items.items["90001"][0], "Test Helm <script>alert(1)</script>");
  assert.equal(items.items["90001"][1], 3); // rare
  assert.equal(items.items["90001"][2], 1); // head: capable, information only
  assert.equal(items.items["90002"][2], 1); // chest
  assert.equal(items.items["90003"][2], 1); // sword
  assert.equal(items.items["90004"][2], 1); // shield
  assert.equal(items.items["90005"][2], 0); // fishing pole
  assert.equal(items.items["90006"][2], 1); // bow capable, ranged information only
  assert.equal(items.items["90007"][2], 0); // wand never enchantable
  assert.equal(items.items["90008"][2], 1); // gun (Everlook lists slot wand)
  assert.equal(items.items["90009"][2], 1); // holdable offhand
  assert.equal(items.items["90010"][2], 1); // back
  assert.equal(items.items["90011"][2], 1); // shoulder capable, information only
  assert.equal(items.items["90013"][2], 0); // ring
  assert.equal(items.items["90012"], undefined); // non-equipment item excluded
  assert.equal(Object.keys(items.items).length, 22);
  const enchants = JSON.parse(fs.readFileSync(path.join(out, manifest.enchants), "utf8"));
  assert.deepEqual(enchants.enchants["9001"], ["Test Enchant <b>", 0]);
  assert.deepEqual(enchants.enchants["9002"], ["Test Oil & Stone", 1]);
  assert.equal(Object.keys(enchants.enchants).length, 2);
  const talents = JSON.parse(fs.readFileSync(path.join(out, manifest.talents), "utf8"));
  assert.deepEqual(talents.talents["5001"], ["Test Talent <img src=x onerror=alert(1)>", 5]);
  assert.deepEqual(talents.talents["5002"], ["Test Other Talent", 2]);
  assert.equal(talents.talents["5003"], undefined); // spell missing from spells download
  assert.equal(Object.keys(talents.talents).length, 2);
  // No spells field / full Everlook rows are shipped to the page.
  assert.deepEqual(Object.keys(items).sort(), ["build", "items", "v"]);
  assert.deepEqual(Object.keys(enchants).sort(), ["build", "enchants", "v"]);
  assert.deepEqual(Object.keys(talents).sort(), ["build", "talents", "v"]);
});

test("generated JSON escapes untrusted markup and characters", async () => {
  const out = tmpDir();
  const res = await buildLookup({ sourceDir: fixtureDir, outDir: out, traitsFile });
  for (const kind of ["items", "enchants", "talents"]) {
    const raw = fs.readFileSync(path.join(out, res.manifest[kind]), "utf8");
    assert.ok(!raw.includes("<script>"), `${kind} raw script tag`);
    assert.ok(!raw.includes("<b>"), `${kind} raw b tag`);
    assert.ok(!raw.includes("<img"), `${kind} raw img tag`);
    assert.ok(raw.includes("\\u003c"), `${kind} escaped <`);
  }
  const itemsRaw = fs.readFileSync(path.join(out, res.manifest.items), "utf8");
  assert.ok(itemsRaw.includes("\\u0026")); // &
  assert.equal(safeJson({ x: "<a>&\u2028" }), '{"x":"\\u003ca\\u003e\\u0026\\u2028"}');
});

test("build is deterministic, removes stale hashed assets, and reports gzip sizes", async () => {
  const out = tmpDir();
  const first = await buildLookup({ sourceDir: fixtureDir, outDir: out, traitsFile });
  const names = fs.readdirSync(path.join(out, "assets")).sort();
  const second = await buildLookup({ sourceDir: fixtureDir, outDir: out, traitsFile });
  assert.deepEqual(second.manifest, first.manifest);
  assert.deepEqual(fs.readdirSync(path.join(out, "assets")).sort(), names);
  for (const kind of ["items", "enchants", "talents"]) {
    const bytes = fs.readFileSync(path.join(out, first.manifest[kind]));
    assert.equal(first.summary[kind].rawBytes, bytes.length);
    assert.equal(first.summary[kind].gzipBytes, zlib.gzipSync(bytes).length);
  }
  // Stale gear asset from an older hash is removed.
  fs.writeFileSync(path.join(out, "assets", "gear-items.0123456789abcdef.json"), "{}");
  await buildLookup({ sourceDir: fixtureDir, outDir: out, traitsFile });
  assert.ok(!fs.existsSync(path.join(out, "assets", "gear-items.0123456789abcdef.json")));
});

test("strict validation rejects malformed item data", () => {
  const base = { build: "1.60.1.71619", data: [{ id: 1, name: "Ok", quality: "rare", slot: "chest", category: "Armor", type: "Plate" }] };
  const bad = (mut, pattern) => {
    const copy = structuredClone(base);
    mut(copy);
    assert.throws(() => parseItems(copy), pattern);
  };
  bad((x) => { delete x.build; }, /invalid build/);
  bad((x) => { x.data = {}; }, /data array/);
  bad((x) => { x.data = new Array(100001).fill(null); }, /too many rows/);
  bad((x) => { x.data[0].id = "1"; }, /positive integer/);
  bad((x) => { x.data[0].id = 0; }, /positive integer/);
  bad((x) => { x.data[0].name = ""; }, /name length/);
  bad((x) => { x.data[0].name = "Bad\nName"; }, /control characters/);
  bad((x) => { x.data[0].quality = "mythic"; }, /invalid quality/);
  bad((x) => { x.data[0].slot = "bank"; }, /invalid slot/);
  bad((x) => { x.data[0].category = 5; }, /invalid category/);
  bad((x) => { x.data[0].type = null; }, /invalid type/);
  bad((x) => { x.data.push({ ...x.data[0] }); }, /duplicate id/);
  bad((x) => { x.data[0] = "nope"; }, /expected an object/);
  assert.throws(() => parseItems(null), /expected an object/);
});

test("strict validation rejects malformed enchants, spells, traits and build mismatch", () => {
  const ench = (data) => ({ build: "1.60.1.71619", data });
  assert.deepEqual(parseEnchants(ench([{ id: 1, name: "X", temporary: 0 }, { id: 1, name: "X", temporary: 0 }])).enchants, { "1": ["X", 0] });
  assert.throws(() => parseEnchants(ench([{ id: 1, name: "X", temporary: 0 }, { id: 1, name: "Y", temporary: 0 }])), /conflicting duplicate/);
  assert.throws(() => parseEnchants(ench([{ id: 1, name: "X", temporary: true }])), /expected 0 or 1/);
  assert.deepEqual(parseEnchants(ench([{ id: 1, name: " X ", temporary: 0 }])).enchants, { "1": ["X", 0] });
  const spells = (data) => ({ build: "1.60.1.71619", data });
  assert.equal(parseSpells(spells([{ id: 1, name: "Ok" }, { id: 2, name: "" }])).names.size, 1);
  assert.throws(() => parseSpells(spells([{ id: 1, name: "A" }, { id: 1, name: "B" }])), /conflicting duplicate/);
  assert.throws(() => parseSpells(spells([{ id: 1, name: "A\u0000B" }])), /control characters/);
  assert.throws(() => parseSpells({ build: "1.60.1.71619", data: [{ id: 1, name: 7 }] }), /expected a string/);
  assert.equal(parseTraits({ "10": [20, 5] }).get(10)[1], 5);
  assert.throws(() => parseTraits({ "x": [20, 5] }), /invalid entry id/);
  assert.throws(() => parseTraits({ "10": [20] }), /expected \[spellId, maxRanks\]/);
  assert.throws(() => parseTraits({ "10": [0, 5] }), /positive integer/);
  assert.throws(() => parseTraits({ "10": [20, 101] }), /maxRanks/);
  assert.equal(cleanName(" x ", "test"), "x");
  assert.throws(() => cleanName("   ", "test"), /name length/);
  assert.equal(itemEnchantable("ranged", "Bows"), 1);
  assert.equal(itemEnchantable("head", "Plate"), 1);
  assert.equal(itemEnchantable("shoulder", "Leather"), 1);
  assert.equal(itemEnchantable("waist", "Plate"), 0);
  assert.equal(itemEnchantable("relic", "Idols"), 0);
  assert.equal(itemEnchantable("ranged", "Wands"), 0);
  assert.equal(itemEnchantable("twohand", "Fishing Pole"), 0);
  assert.equal(itemEnchantable("holdable", "Miscellaneous"), 1);
  const builtTalents = buildTalents(parseTraits({ "10": [20, 5] }), parseSpells({ build: "1.60.1.71619", data: [{ id: 20, name: "N" }] }));
  assert.equal(builtTalents["10"][0], "N");
});

test("mismatched Everlook builds, missing files and wrong expected build fail", async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "items.json"), JSON.stringify(fixtureItems()));
  fs.writeFileSync(path.join(dir, "enchants.json"), JSON.stringify({ ...fixtureEnchants(), build: "1.60.2.0" }));
  fs.writeFileSync(path.join(dir, "spells.json"), JSON.stringify(fixtureSpells()));
  await assert.rejects(() => buildLookup({ sourceDir: dir, outDir: tmpDir(), traitsFile }), /build mismatch/);
  await assert.rejects(() => buildLookup({ sourceDir: fixtureDir, outDir: tmpDir(), traitsFile, expectedBuild: "1.60.2.0" }), /build mismatch/);
  await assert.rejects(() => buildLookup({ sourceDir: path.join(here, "no-such-dir"), outDir: tmpDir(), traitsFile }), /ENOENT|no such file/);
});
