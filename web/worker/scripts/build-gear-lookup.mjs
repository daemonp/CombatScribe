// Builds the deploy-time gear lookup assets from EverlookDB data downloads.
// The generated files (public/gear-lookup.json and public/assets/gear-*.json)
// are git-ignored. Nothing here is required for a clean clone to build, test
// or run: the page falls back to "Item #id" when the manifest is absent.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const workerDir = path.resolve(here, "..");
export const DEFAULT_BASE = "https://everlookdb.com/downloads";
export const DEFAULT_TRAITS = path.join(workerDir, "data", "gear-traits.json");
export const DEFAULT_OUT = path.join(workerDir, "public");

const MAX_ITEMS_BYTES = 128 * 1024 * 1024;
const MAX_ENCHANTS_BYTES = 16 * 1024 * 1024;
const MAX_SPELLS_BYTES = 128 * 1024 * 1024;
const MAX_ITEM_ROWS = 100000;
const MAX_ENCHANT_ROWS = 10000;
const MAX_SPELL_ROWS = 200000;
const MAX_TRAIT_ENTRIES = 5000;
const MAX_NAME_CHARS = 200;
const BUILD_RE = /^[0-9][0-9A-Za-z._-]{0,40}$/;

const QUALITY = new Map([
  ["poor", 0], ["common", 1], ["uncommon", 2], ["rare", 3],
  ["epic", 4], ["legendary", 5], ["artifact", 6], ["heirloom", 7],
]);
const SLOTS = new Set([
  "none", "head", "neck", "shoulder", "shirt", "chest", "waist", "legs",
  "feet", "wrist", "hands", "finger", "trinket", "onehand", "shield",
  "ranged", "back", "twohand", "bag", "tabard", "robe", "mainhand",
  "offhand", "holdable", "ammo", "thrown", "wand", "quiver", "relic",
]);
// Slots that can appear in Combatant Info gear tuples. Only these items are
// included in the items asset (the page uses item names/quality/enchantability
// for equipped gear only).
const GEAR_SLOTS = new Set([
  "head", "neck", "shoulder", "shirt", "chest", "waist", "legs", "feet",
  "wrist", "hands", "finger", "trinket", "back", "mainhand", "onehand",
  "twohand", "offhand", "shield", "holdable", "ranged", "wand", "thrown",
  "relic", "tabard", "robe",
]);
// Item slots that can carry a permanent enchant. `enchantable` means the item
// can take one for display ("Enchant: ..." vs "Not enchanted" in counted
// slots). Whether a missing enchant is counted is decided by slot in
// src/gear.ts: head/shoulder/ranged are information only; shirt/waist/rings/
// trinkets/tabard have no permanent enchant; wands/relics/fishing poles never.
const ENCHANTABLE_SLOTS = new Set([
  "head", "shoulder", "neck", "chest", "robe", "legs", "feet", "wrist",
  "hands", "back", "mainhand", "onehand", "twohand", "shield", "offhand",
  "holdable", "ranged", "wand",
]);

export function cleanName(raw, where) {
  if (typeof raw !== "string") throw new Error(`${where}: name must be a string`);
  const name = raw.trim();
  if (name.length < 1 || name.length > MAX_NAME_CHARS) throw new Error(`${where}: name length out of range`);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) throw new Error(`${where}: name has control characters`);
  return name;
}

function checkBuild(raw, label) {
  if (typeof raw !== "string" || !BUILD_RE.test(raw)) throw new Error(`${label}: invalid build`);
  return raw;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkPosInt(raw, where) {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) throw new Error(`${where}: expected a positive integer`);
  return raw;
}

function checkRows(raw, label, maxRows) {
  if (!isPlainObject(raw)) throw new Error(`${label}: expected an object`);
  const build = checkBuild(raw.build, label);
  if (!Array.isArray(raw.data)) throw new Error(`${label}: expected data array`);
  if (raw.data.length > maxRows) throw new Error(`${label}: too many rows`);
  return { build, rows: raw.data };
}

export function itemEnchantable(slot, type) {
  if (type === "Fishing Pole") return 0;
  if (!ENCHANTABLE_SLOTS.has(slot)) return 0;
  if (slot === "ranged" || slot === "wand") {
    return type === "Bows" || type === "Guns" || type === "Crossbows" ? 1 : 0;
  }
  return 1;
}

export function parseItems(raw) {
  const { build, rows } = checkRows(raw, "items", MAX_ITEM_ROWS);
  const items = {};
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const where = `items[${i}]`;
    if (!isPlainObject(row)) throw new Error(`${where}: expected an object`);
    const id = checkPosInt(row.id, `${where}.id`);
    const name = cleanName(row.name, `${where}.name`);
    const qualityName = row.quality;
    if (typeof qualityName !== "string" || !QUALITY.has(qualityName)) throw new Error(`${where}.quality: invalid quality`);
    const slot = row.slot;
    if (typeof slot !== "string" || !SLOTS.has(slot)) throw new Error(`${where}.slot: invalid slot`);
    if (typeof row.category !== "string" || row.category.length > 80) throw new Error(`${where}.category: invalid category`);
    if (typeof row.type !== "string" || row.type.length > 80) throw new Error(`${where}.type: invalid type`);
    if (Object.prototype.hasOwnProperty.call(items, String(id))) throw new Error(`${where}.id: duplicate id ${id}`);
    if (!GEAR_SLOTS.has(slot)) continue;
    items[String(id)] = [name, QUALITY.get(qualityName), itemEnchantable(slot, row.type)];
  }
  return { build, items };
}

export function parseEnchants(raw) {
  const { build, rows } = checkRows(raw, "enchants", MAX_ENCHANT_ROWS);
  const enchants = {};
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const where = `enchants[${i}]`;
    if (!isPlainObject(row)) throw new Error(`${where}: expected an object`);
    const id = checkPosInt(row.id, `${where}.id`);
    const name = cleanName(row.name, `${where}.name`);
    if (row.temporary !== 0 && row.temporary !== 1) throw new Error(`${where}.temporary: expected 0 or 1`);
    const key = String(id);
    const prev = enchants[key];
    if (prev) {
      if (prev[0] !== name || prev[1] !== row.temporary) throw new Error(`${where}: conflicting duplicate id ${id}`);
      continue;
    }
    enchants[key] = [name, row.temporary];
  }
  return { build, enchants };
}

export function parseSpells(raw) {
  const { build, rows } = checkRows(raw, "spells", MAX_SPELL_ROWS);
  const names = new Map();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const where = `spells[${i}]`;
    if (!isPlainObject(row)) throw new Error(`${where}: expected an object`);
    const id = checkPosInt(row.id, `${where}.id`);
    if (typeof row.name !== "string") throw new Error(`${where}.name: expected a string`);
    if (row.name.length > MAX_NAME_CHARS) throw new Error(`${where}.name: too long`);
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(row.name)) throw new Error(`${where}.name: control characters`);
    if (row.name === "") continue;
    const clean = cleanName(row.name, `${where}.name`);
    const prev = names.get(id);
    if (prev !== undefined && prev !== clean) throw new Error(`${where}: conflicting duplicate id ${id}`);
    names.set(id, clean);
  }
  return { build, names };
}

export function parseTraits(raw) {
  if (!isPlainObject(raw)) throw new Error("traits: expected an object");
  const keys = Object.keys(raw);
  if (keys.length > MAX_TRAIT_ENTRIES) throw new Error("traits: too many entries");
  const out = new Map();
  for (const key of keys) {
    if (!/^[1-9][0-9]*$/.test(key)) throw new Error(`traits: invalid entry id ${key}`);
    const row = raw[key];
    if (!Array.isArray(row) || row.length !== 2) throw new Error(`traits[${key}]: expected [spellId, maxRanks]`);
    const spellId = checkPosInt(row[0], `traits[${key}].spellId`);
    if (!Number.isInteger(row[1]) || row[1] < 0 || row[1] > 100) throw new Error(`traits[${key}].maxRanks: invalid`);
    out.set(Number(key), [spellId, row[1]]);
  }
  return out;
}

export function buildTalents(traits, spells) {
  const talents = {};
  for (const [entryId, [spellId, maxRanks]] of traits.entries()) {
    const name = spells.names.get(spellId);
    if (!name) continue;
    talents[String(entryId)] = [name, maxRanks];
  }
  return talents;
}

// JSON.stringify keeps strings safe for JSON.parse. Also escape HTML-significant
// characters so a name containing markup cannot appear raw in the asset, and
// reject nothing here: the values are later rendered only with textContent.
export function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

async function downloadJson(url, maxBytes) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: "follow" });
  } catch (err) {
    throw new Error(`download failed: ${url}: ${err && err.message ? err.message : err}`);
  }
  if (!res.ok) throw new Error(`download failed: ${url}: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) throw new Error(`download too large: ${url}`);
  if (!res.body) throw new Error(`download returned no body: ${url}`);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error(`download too large: ${url}`);
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks, total);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    throw new Error(`invalid JSON from ${url}: ${err && err.message ? err.message : err}`);
  }
}

export async function loadSources({ sourceDir = "", base = DEFAULT_BASE } = {}) {
  const files = [
    ["items", MAX_ITEMS_BYTES],
    ["enchants", MAX_ENCHANTS_BYTES],
    ["spells", MAX_SPELLS_BYTES],
  ];
  const out = {};
  for (const [name, maxBytes] of files) {
    if (sourceDir) {
      const file = path.join(sourceDir, `${name}.json`);
      const stat = fs.statSync(file);
      if (stat.size > maxBytes) throw new Error(`${name}: file too large`);
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (err) {
        throw new Error(`${name}: invalid JSON: ${err && err.message ? err.message : err}`);
      }
      out[name] = raw;
    } else {
      out[name] = await downloadJson(`${base.replace(/\/$/, "")}/${name}.json`, maxBytes);
    }
  }
  return { items: out.items, enchants: out.enchants, spells: out.spells };
}

export async function buildLookup({
  sourceDir = "",
  base = DEFAULT_BASE,
  outDir = DEFAULT_OUT,
  traitsFile = DEFAULT_TRAITS,
  expectedBuild = "",
  log = () => {},
} = {}) {
  const raw = await loadSources({ sourceDir, base });
  const traitsRaw = JSON.parse(fs.readFileSync(traitsFile, "utf8"));
  const traits = parseTraits(traitsRaw);
  const items = parseItems(raw.items);
  const enchants = parseEnchants(raw.enchants);
  const spells = parseSpells(raw.spells);
  if (items.build !== enchants.build || items.build !== spells.build) {
    throw new Error(`build mismatch: items=${items.build} enchants=${enchants.build} spells=${spells.build}`);
  }
  if (expectedBuild && items.build !== expectedBuild) {
    throw new Error(`build mismatch: wanted ${expectedBuild}, got ${items.build}`);
  }
  const build = items.build;
  const talents = buildTalents(traits, spells);
  const files = {
    items: safeJson({ v: 1, build, items: items.items }),
    enchants: safeJson({ v: 1, build, enchants: enchants.enchants }),
    talents: safeJson({ v: 1, build, talents }),
  };
  const assetsDir = path.join(outDir, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  const manifest = { v: 1, build };
  const summary = {};
  const newAssetNames = new Set();
  // Write the new content-addressed files first. The previous manifest keeps
  // pointing at the last built table until the new manifest is written, so a
  // failed build or download leaves the old table intact.
  for (const kind of ["items", "enchants", "talents"]) {
    const bytes = Buffer.from(files[kind] + "\n", "utf8");
    const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const fileName = `gear-${kind}.${hash}.json`;
    const filePath = path.join(assetsDir, fileName);
    fs.writeFileSync(filePath, bytes);
    newAssetNames.add(fileName);
    manifest[kind] = `/assets/${fileName}`;
    summary[kind] = {
      file: fileName,
      rawBytes: bytes.length,
      gzipBytes: zlib.gzipSync(bytes).length,
      rows: kind === "items" ? Object.keys(items.items).length
        : kind === "enchants" ? Object.keys(enchants.enchants).length
        : Object.keys(talents).length,
    };
    log(`${kind}: ${fileName} ${summary[kind].rawBytes} B raw, ${summary[kind].gzipBytes} B gzip, ${summary[kind].rows} rows`);
  }
  const manifestBytes = Buffer.from(safeJson(manifest) + "\n", "utf8");
  const manifestPath = path.join(outDir, "gear-lookup.json");
  const tempManifest = manifestPath + ".tmp";
  fs.writeFileSync(tempManifest, manifestBytes);
  fs.renameSync(tempManifest, manifestPath);
  for (const name of fs.readdirSync(assetsDir)) {
    if (/^gear-(items|enchants|talents)\.[0-9a-f]+\.json$/.test(name) && !newAssetNames.has(name)) {
      fs.rmSync(path.join(assetsDir, name), { force: true });
    }
  }
  log(`manifest: gear-lookup.json ${manifestBytes.length} B (build ${build})`);
  return { build, manifest, summary };
}

function parseArgs(argv) {
  const opts = {
    sourceDir: "",
    base: DEFAULT_BASE,
    outDir: DEFAULT_OUT,
    traitsFile: DEFAULT_TRAITS,
    expectedBuild: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === "--source-dir") opts.sourceDir = path.resolve(next());
    else if (arg === "--base") opts.base = next();
    else if (arg === "--out-dir") opts.outDir = path.resolve(next());
    else if (arg === "--traits") opts.traitsFile = path.resolve(next());
    else if (arg === "--build") opts.expectedBuild = next();
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/build-gear-lookup.mjs [--source-dir DIR] [--base URL] [--out-dir DIR] [--traits FILE] [--build VERSION]");
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildLookup({ ...parseArgs(process.argv.slice(2)), log: (line) => console.log(line) }).catch((err) => {
    console.error(`gear lookup build failed: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}
