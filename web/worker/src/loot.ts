// Per-report loot document: strict validation, deterministic merging and
// canonical serialization. Only the fields listed here can be stored; the
// Worker never sees addon files or raw archives.
export const LOOT_VERSION = 1;
export const MAX_LOOT_NAME_CHARS = 80;
export const MAX_LOOT_CLASSES = [
  "warrior", "paladin", "hunter", "rogue", "priest",
  "shaman", "mage", "warlock", "druid",
] as const;
export const LOOT_CHOICES = ["need", "greed", "de", "pass"] as const;
export const MAX_LOOT_QUALITY = 6;
export const MAX_LOOT_ROLL = 100;

export type LootChoice = (typeof LOOT_CHOICES)[number];
export type LootClass = (typeof MAX_LOOT_CLASSES)[number];

export interface LootPlayer {
  name: string;
  class: LootClass | null;
  choice: LootChoice | null;
  roll: number | null;
}

export interface LootItem {
  id: number;
  name: string;
  quality: number;
  rollAt: number;
  rollId: number | null;
  source: string | null;
  pull: number | null;
  winner: string | null;
  players: LootPlayer[];
}

export interface LootDocument {
  v: 1;
  items: LootItem[];
}

export class LootValidationError extends Error {}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function exactKeys(obj: Record<string, unknown>, expected: string[], where: string): void {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!expected.includes(key)) throw new LootValidationError(`${where}: unexpected field`);
  }
  for (const key of expected) {
    if (!(key in obj)) throw new LootValidationError(`${where}: missing field ${key}`);
  }
}

function validName(v: unknown, where: string): string {
  if (typeof v !== "string") throw new LootValidationError(`${where}: name must be a string`);
  const name = v;
  if (name.length === 0 || name.length > MAX_LOOT_NAME_CHARS) {
    throw new LootValidationError(`${where}: invalid name length`);
  }
  if (name !== name.trim()) throw new LootValidationError(`${where}: name has surrounding whitespace`);
  let bytes = 0;
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) throw new LootValidationError(`${where}: name has control characters`);
    bytes += new TextEncoder().encode(ch).length;
    if (bytes > 240) throw new LootValidationError(`${where}: name is too long`);
  }
  return name;
}

function parseItem(raw: unknown, where: string): LootItem {
  if (!isPlainObject(raw)) throw new LootValidationError(`${where}: item must be an object`);
  exactKeys(raw, ["id", "name", "quality", "rollAt", "rollId", "source", "pull", "winner", "players"], where);
  const id = raw.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || id > 1_000_000_000) {
    throw new LootValidationError(`${where}: invalid item id`);
  }
  const name = validName(raw.name, `${where}.name`);
  const quality = raw.quality;
  if (typeof quality !== "number" || !Number.isSafeInteger(quality) || quality < 0 || quality > MAX_LOOT_QUALITY) {
    throw new LootValidationError(`${where}: invalid quality`);
  }
  const rollAt = raw.rollAt;
  if (typeof rollAt !== "number" || !Number.isSafeInteger(rollAt) || rollAt < 0 || rollAt > 4_102_444_800_000) {
    throw new LootValidationError(`${where}: invalid roll time`);
  }
  let rollId: number | null = null;
  if (raw.rollId !== null) {
    if (typeof raw.rollId !== "number" || !Number.isSafeInteger(raw.rollId) || raw.rollId < 0 || raw.rollId > 1_000_000_000) {
      throw new LootValidationError(`${where}: invalid roll id`);
    }
    rollId = raw.rollId;
  }
  let source: string | null = null;
  if (raw.source !== null) source = validName(raw.source, `${where}.source`);
  let pull: number | null = null;
  if (raw.pull !== null) {
    if (typeof raw.pull !== "number" || !Number.isSafeInteger(raw.pull) || raw.pull < 1 || raw.pull > 999) {
      throw new LootValidationError(`${where}: invalid pull`);
    }
    pull = raw.pull;
  }
  let winner: string | null = null;
  if (raw.winner !== null) winner = validName(raw.winner, `${where}.winner`);
  if (!Array.isArray(raw.players)) throw new LootValidationError(`${where}: players must be an array`);
  if (raw.players.length > 40) throw new LootValidationError(`${where}: too many players`);
  const seen = new Set<string>();
  const players: LootPlayer[] = [];
  for (let i = 0; i < raw.players.length; i++) {
    const p = raw.players[i];
    const pw = `${where}.players[${i}]`;
    if (!isPlainObject(p)) throw new LootValidationError(`${pw}: player must be an object`);
    exactKeys(p, ["name", "class", "choice", "roll"], pw);
    const pn = validName(p.name, `${pw}.name`);
    if (seen.has(pn)) throw new LootValidationError(`${pw}: duplicate player`);
    seen.add(pn);
    let cls: LootClass | null = null;
    if (p.class !== null) {
      if (typeof p.class !== "string" || !(MAX_LOOT_CLASSES as readonly string[]).includes(p.class)) {
        throw new LootValidationError(`${pw}: invalid class`);
      }
      cls = p.class as LootClass;
    }
    let choice: LootChoice | null = null;
    if (p.choice !== null) {
      if (typeof p.choice !== "string" || !(LOOT_CHOICES as readonly string[]).includes(p.choice)) {
        throw new LootValidationError(`${pw}: invalid choice`);
      }
      choice = p.choice as LootChoice;
    }
    let roll: number | null = null;
    if (p.roll !== null) {
      if (typeof p.roll !== "number" || !Number.isSafeInteger(p.roll) || p.roll < 1 || p.roll > MAX_LOOT_ROLL) {
        throw new LootValidationError(`${pw}: invalid roll`);
      }
      roll = p.roll;
    }
    players.push({ name: pn, class: cls, choice, roll });
  }
  return { id, name, quality, rollAt, rollId, source, pull, winner, players };
}

/** Strictly validates one loot JSON document. */
export function validateLootDocument(raw: unknown, maxItems: number): LootDocument {
  if (!isPlainObject(raw)) throw new LootValidationError("loot must be an object");
  exactKeys(raw, ["v", "items"], "loot");
  if (raw.v !== LOOT_VERSION) throw new LootValidationError("unsupported loot version");
  if (!Array.isArray(raw.items)) throw new LootValidationError("items must be an array");
  if (raw.items.length > maxItems) throw new LootValidationError("too many items");
  const items: LootItem[] = [];
  for (let i = 0; i < raw.items.length; i++) items.push(parseItem(raw.items[i], `items[${i}]`));
  return { v: LOOT_VERSION, items };
}

/** Base identity for a roll: item, roll start, and roll id. Pull is metadata. */
export function lootItemBaseKey(item: Pick<LootItem, "id" | "rollAt" | "rollId">): string {
  return `${item.id}|${item.rollAt}|${item.rollId === null ? "" : item.rollId}`;
}

interface KeyedItem {
  item: LootItem;
  key: string;
  ordinal: number;
}

// A document's items in order. Items without a roll id (old rolls) are kept
// apart by their order among identical item/time entries in that document.
function indexDocument(doc: LootDocument): KeyedItem[] {
  const nullCounts = new Map<string, number>();
  const out: KeyedItem[] = [];
  for (const item of doc.items) {
    let key: string;
    let ordinal = 0;
    if (item.rollId === null) {
      const base = `${item.id}|${item.rollAt}`;
      ordinal = nullCounts.get(base) ?? 0;
      nullCounts.set(base, ordinal + 1);
      key = `${base}|null:${ordinal}`;
    } else {
      key = lootItemBaseKey(item);
    }
    out.push({ item, key, ordinal });
  }
  return out;
}

function startsWithFullName(full: string, bare: string): boolean {
  return full.length > bare.length + 1 && full.startsWith(bare) && full[bare.length] === " ";
}

function variantCompatible(a: LootPlayer, b: LootPlayer): boolean {
  if (a.choice !== null && b.choice !== null && a.choice !== b.choice) return false;
  if (a.roll !== null && b.roll !== null && a.roll !== b.roll) return false;
  return true;
}

// Merge own-name variants inside one roll: a bare first name and exactly one
// full name starting with it, when choice and roll agree or are missing.
function normalizeVariantPlayers(players: LootPlayer[]): LootPlayer[] {
  const skip = new Set<number>();
  const mergeBare = new Map<number, number>();
  for (let i = 0; i < players.length; i++) {
    const bare = players[i];
    if (bare.name.includes(" ")) continue;
    let fullIdx = -1;
    let count = 0;
    for (let j = 0; j < players.length; j++) {
      if (j !== i && startsWithFullName(players[j].name, bare.name)) {
        count++;
        fullIdx = j;
      }
    }
    if (count === 1 && variantCompatible(bare, players[fullIdx]) && !mergeBare.has(fullIdx)) {
      skip.add(i);
      mergeBare.set(fullIdx, i);
    }
  }
  const out: LootPlayer[] = [];
  for (let i = 0; i < players.length; i++) {
    if (skip.has(i)) continue;
    const bareIdx = mergeBare.get(i);
    if (bareIdx === undefined) {
      out.push({ ...players[i] });
    } else {
      const full = players[i];
      const bare = players[bareIdx];
      out.push({
        name: full.name,
        class: full.class !== null ? full.class : bare.class,
        choice: full.choice !== null ? full.choice : bare.choice,
        roll: full.roll !== null ? full.roll : bare.roll,
      });
    }
  }
  return out;
}

function combineChoice(a: LootChoice | null, b: LootChoice | null): LootChoice | null {
  if (a === null) return b;
  if (b === null) return a;
  return a <= b ? a : b;
}

function combineClass(a: LootClass | null, b: LootClass | null): LootClass | null {
  if (a === null) return b;
  if (b === null) return a;
  return a <= b ? a : b;
}

function combinePull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function combineSource(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a <= b ? a : b;
}

function mergePlayer(a: LootPlayer, b: LootPlayer): LootPlayer {
  return {
    name: a.name,
    class: combineClass(a.class, b.class),
    choice: combineChoice(a.choice, b.choice),
    roll: a.roll === null ? b.roll : (b.roll === null ? a.roll : Math.max(a.roll, b.roll)),
  };
}

function mergeItem(a: LootItem, b: LootItem): LootItem {
  const byName = new Map<string, LootPlayer>();
  for (const p of a.players) byName.set(p.name, { ...p });
  for (const p of b.players) {
    const prev = byName.get(p.name);
    byName.set(p.name, prev ? mergePlayer(prev, p) : { ...p });
  }
  const players = Array.from(byName.values()).sort((x, y) => x.name < y.name ? -1 : x.name > y.name ? 1 : 0);
  const winner = a.winner !== null ? (b.winner !== null && b.winner < a.winner ? b.winner : a.winner)
    : b.winner;
  const pull = combinePull(a.pull, b.pull);
  return {
    id: a.id,
    name: a.name,
    quality: Math.max(a.quality, b.quality),
    rollAt: a.rollAt,
    rollId: a.rollId,
    source: pull !== null ? null : combineSource(a.source, b.source),
    pull,
    winner,
    players,
  };
}

function compareKeyed(a: KeyedItem, b: KeyedItem): number {
  if (a.item.rollAt !== b.item.rollAt) return a.item.rollAt - b.item.rollAt;
  if (a.item.id !== b.item.id) return a.item.id - b.item.id;
  const ar = a.item.rollId;
  const br = b.item.rollId;
  if (ar !== br) {
    if (ar === null) return 1;
    if (br === null) return -1;
    return ar - br;
  }
  if (ar === null && a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
  const ap = a.item.pull;
  const bp = b.item.pull;
  if (ap !== bp) {
    if (ap === null) return 1;
    if (bp === null) return -1;
    return ap - bp;
  }
  if (a.item.name !== b.item.name) return a.item.name < b.item.name ? -1 : 1;
  return 0;
}

// Two entries describe the same drop when they share the item and the game's
// roll id and their start times are within three seconds (the addon and
// OneForAll can disagree by about one second). Roll ids repeat between play
// sessions, so the time window keeps separate sessions apart.
const SAME_DROP_SLACK_MS = 3000;

function sameDropEntry(a: KeyedItem, b: KeyedItem): boolean {
  if (a.item.rollId !== null && b.item.rollId !== null) {
    return a.item.id === b.item.id && a.item.rollId === b.item.rollId &&
      Math.abs(a.item.rollAt - b.item.rollAt) <= SAME_DROP_SLACK_MS;
  }
  return a.key === b.key;
}

function canonicalFromKeyed(entries: KeyedItem[]): LootDocument {
  const list: KeyedItem[] = [];
  for (const entry of entries) {
    const normalized = entry.item.pull !== null && entry.item.source !== null
      ? { ...entry.item, source: null }
      : entry.item;
    let prev: KeyedItem | null = null;
    for (const candidate of list) {
      if (sameDropEntry(candidate, { ...entry, item: normalized })) {
        prev = candidate;
        break;
      }
    }
    if (!prev) {
      list.push({ item: normalized, key: entry.key, ordinal: entry.ordinal });
      continue;
    }
    const merged = mergeItem(prev.item, normalized);
    if (normalized.rollId !== null && normalized.rollAt < prev.item.rollAt) {
      merged.rollAt = normalized.rollAt;
    }
    prev.item = merged;
  }
  list.sort(compareKeyed);
  return {
    v: LOOT_VERSION,
    items: list.map((x) => ({ ...x.item, players: normalizeVariantPlayers(x.item.players) })),
  };
}

function normalizeDocument(items: LootItem[]): LootDocument {
  return canonicalFromKeyed(indexDocument({ v: LOOT_VERSION, items }));
}

/** Commutative union without pulling: missing/shrunk updates never erase loot. */
export function mergeLootDocuments(existing: LootDocument | null, incoming: LootDocument): LootDocument {
  const entries: KeyedItem[] = [];
  if (existing) for (const e of indexDocument(existing)) entries.push(e);
  for (const e of indexDocument(incoming)) entries.push(e);
  return canonicalFromKeyed(entries);
}

export function serializeLootDocument(doc: LootDocument): string {
  return JSON.stringify(normalizeDocument(doc.items));
}
