// Live "waiting for first boss" presence placeholders. One small R2 object
// per active stream visit; the session list reads them in one bounded list.
import { editKeyMatches } from "./identity.ts";
import { metadataSize } from "./logmeta.ts";
import {
  normalizeRosterClass,
  parseRosterMetadata,
  rosterMetadataValue,
  sortRoster,
  validRosterName,
  ROSTER_MAX_PLAYERS,
  type RosterEntry,
} from "./roster.ts";

export const PRESENCE_ID_RE = /^[0-9a-f]{32}$/;
export const PRESENCE_EXPIRE_MS = 3 * 60 * 1000;
export const PRESENCE_MAX_ACTIVE = 50;
export const PRESENCE_BODY_MAX_BYTES = 4096;
export const PRESENCE_MAX_FIGHT_MS = 24 * 60 * 60 * 1000;
export const PRESENCE_MAX_METADATA_BYTES = 2048;
export const PRESENCE_STATES = ["waiting", "waiting_next", "fighting"] as const;
export type PresenceState = (typeof PRESENCE_STATES)[number];

const MAX_TEXT_CODEPOINTS = 128;
const MAX_TEXT_BYTES = 384;
const UTF8 = new TextEncoder();

export class PresenceValidationError extends Error {}

export interface PresenceInput {
  raid: string;
  map: number;
  zone: string;
  visit: number;
  state: PresenceState;
  boss: string;
  encounter: number;
  roster: RosterEntry[];
  fightMs: number;
  uploaded: boolean;
}

export interface PresenceMeta {
  presenceId: string;
  raid: string;
  mapId: number;
  zone: string;
  visitId: number;
  state: PresenceState;
  boss: string;
  encounterId: number;
  startedAt: number;
  uploaded: boolean;
  at: number;
  editKeyHash: string;
  roster: RosterEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validText(value: unknown, allowEmpty: boolean): string {
  if (typeof value !== "string") throw new PresenceValidationError("invalid text field");
  if (!allowEmpty && value.length === 0) throw new PresenceValidationError("empty text field");
  let codepoints = 0;
  for (const ch of value) {
    codepoints++;
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) throw new PresenceValidationError("control character in text field");
  }
  if (codepoints > MAX_TEXT_CODEPOINTS) throw new PresenceValidationError("text field is too long");
  if (UTF8.encode(value).length > MAX_TEXT_BYTES) throw new PresenceValidationError("text field is too long");
  return value;
}

function validInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new PresenceValidationError("invalid number field");
  }
  return value;
}

function validateRoster(raw: unknown): RosterEntry[] {
  if (!Array.isArray(raw)) throw new PresenceValidationError("roster must be an array");
  if (raw.length > ROSTER_MAX_PLAYERS) throw new PresenceValidationError("roster is too large");
  const out: RosterEntry[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new PresenceValidationError("invalid roster entry");
    const name = entry[0];
    const clsRaw = entry[1];
    if (typeof name !== "string" || !validRosterName(name)) throw new PresenceValidationError("invalid roster name");
    if (typeof clsRaw !== "string") throw new PresenceValidationError("invalid roster class");
    const cls = normalizeRosterClass(clsRaw);
    if (!cls || cls !== clsRaw) throw new PresenceValidationError("invalid roster class");
    if (seen.has(name)) throw new PresenceValidationError("duplicate roster name");
    seen.add(name);
    out.push({ name, class: cls });
  }
  return sortRoster(out);
}

export function validatePresenceBody(raw: unknown): PresenceInput {
  if (!isRecord(raw)) throw new PresenceValidationError("presence body must be an object");
  const keys = Object.keys(raw).sort();
  const want = ["boss", "encounter", "fightMs", "map", "raid", "roster", "state", "uploaded", "visit", "zone"];
  if (keys.length !== want.length || keys.some((k, i) => k !== want[i])) {
    throw new PresenceValidationError("invalid presence fields");
  }
  const raid = raw.raid;
  if (typeof raid !== "string" || !/^[0-9a-f]{32}$/.test(raid)) throw new PresenceValidationError("invalid raid");
  const map = validInt(raw.map, 1, 1000000);
  const zone = validText(raw.zone, true);
  const visit = validInt(raw.visit, 1, 1000000000);
  if (typeof raw.state !== "string" || !(PRESENCE_STATES as readonly string[]).includes(raw.state)) {
    throw new PresenceValidationError("invalid presence state");
  }
  const state = raw.state as PresenceState;
  const boss = validText(raw.boss, state !== "fighting");
  const encounter = validInt(raw.encounter, 0, 1000000000);
  const fightMs = validInt(raw.fightMs, 0, PRESENCE_MAX_FIGHT_MS);
  if (state === "fighting") {
    if (boss.length === 0) throw new PresenceValidationError("fighting needs a boss");
    if (fightMs < 0) throw new PresenceValidationError("invalid fight time");
  } else {
    if (boss.length !== 0 || encounter !== 0 || fightMs !== 0) {
      throw new PresenceValidationError("waiting presence cannot carry encounter fields");
    }
  }
  if (typeof raw.uploaded !== "boolean") throw new PresenceValidationError("invalid uploaded flag");
  const roster = validateRoster(raw.roster);
  return { raid, map, zone, visit, state, boss, encounter, roster, fightMs, uploaded: raw.uploaded };
}

export function presenceKey(presenceId: string): string {
  return `presence/${presenceId}.json`;
}

function presenceBody(): string {
  return `{"v":1}`;
}

export function presenceMetadata(meta: PresenceMeta): Record<string, string> {
  const base: Record<string, string> = {
    v: "1",
    raid: meta.raid,
    map: String(meta.mapId),
    zone: meta.zone,
    visit: String(meta.visitId),
    state: meta.state,
    boss: meta.state === "fighting" ? meta.boss : "",
    enc: meta.state === "fighting" ? String(meta.encounterId) : "0",
    start: meta.state === "fighting" ? String(meta.startedAt) : "0",
    up: meta.uploaded ? "1" : "0",
    at: String(meta.at),
    kh: meta.editKeyHash,
    r: "[]",
  };
  let roster = meta.roster.slice();
  for (;;) {
    const candidate = { ...base, r: rosterMetadataValue(roster) };
    if (metadataSize(candidate) <= PRESENCE_MAX_METADATA_BYTES) return candidate;
    if (roster.length > 0) {
      roster.pop();
      continue;
    }
    // Validation caps each field so this should be unreachable; keep the
    // guarantee even for direct callers by trimming zone then boss.
    let zone = base.zone;
    let boss = base.boss;
    while (metadataSize({ ...base, zone, boss }) > PRESENCE_MAX_METADATA_BYTES) {
      if (boss.length > 0) boss = boss.slice(0, -1);
      else if (zone.length > 0) zone = zone.slice(0, -1);
      else return { ...base, zone: "", boss: "" };
    }
    return { ...base, zone, boss };
  }
}

export function parsePresenceMetadata(
  key: string,
  meta: Record<string, string> | undefined,
): PresenceMeta | null {
  if (!meta || meta.v !== "1") return null;
  const m = /^presence\/([0-9a-f]{32})\.json$/.exec(key);
  if (!m) return null;
  const presenceId = m[1];
  if (typeof meta.raid !== "string" || !/^[0-9a-f]{32}$/.test(meta.raid)) return null;
  const mapId = metadataInt(meta.map, 1, 1000000);
  const visitId = metadataInt(meta.visit, 1, 1000000000);
  const encounterId = metadataInt(meta.enc, 0, 1000000000);
  const startedAt = metadataInt(meta.start, 0, 4102444800000);
  const at = metadataInt(meta.at, 1, 4102444800000);
  if (mapId === null || visitId === null || encounterId === null || startedAt === null || at === null) return null;
  const state = meta.state;
  if (state !== "waiting" && state !== "waiting_next" && state !== "fighting") return null;
  let zone = "";
  let boss = "";
  try {
    zone = validText(meta.zone ?? "", true);
    boss = validText(meta.boss ?? "", state !== "fighting");
  } catch {
    return null;
  }
  if (typeof meta.kh !== "string" || !/^[0-9a-f]{64}$/.test(meta.kh)) return null;
  if (state === "fighting" && (boss.length === 0 || startedAt <= 0)) return null;
  if (state !== "fighting" && (boss.length !== 0 || encounterId !== 0 || startedAt !== 0)) return null;
  const roster = parseRosterMetadata(meta.r);
  return {
    presenceId,
    raid: meta.raid,
    mapId,
    zone,
    visitId,
    state,
    boss,
    encounterId,
    startedAt,
    uploaded: meta.up === "1",
    at,
    editKeyHash: meta.kh,
    roster,
  };
}

function metadataInt(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 20) return null;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

export function presenceIsActive(meta: PresenceMeta, now = Date.now()): boolean {
  const diff = now - meta.at;
  return diff >= -5000 && diff <= PRESENCE_EXPIRE_MS;
}

export async function headPresence(
  bucket: R2Bucket,
  presenceId: string,
): Promise<{ meta: PresenceMeta; etag: string; key: string } | null> {
  const key = presenceKey(presenceId);
  const head = await bucket.head(key);
  if (!head) return null;
  const meta = parsePresenceMetadata(key, head.customMetadata);
  if (!meta) return null;
  return { meta, etag: head.etag, key };
}

export async function putPresenceMeta(
  bucket: R2Bucket,
  meta: PresenceMeta,
  previousEtag?: string | null,
): Promise<R2Object | null> {
  const key = presenceKey(meta.presenceId);
  return bucket.put(key, presenceBody(), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    customMetadata: presenceMetadata(meta),
    ...(previousEtag
      ? { onlyIf: { etagMatches: previousEtag } }
      : { onlyIf: new Headers({ "If-None-Match": "*" }) }),
  });
}

export async function deletePresenceMeta(bucket: R2Bucket, presenceId: string): Promise<void> {
  await bucket.delete(presenceKey(presenceId));
}

export interface PresenceListEntry {
  meta: PresenceMeta;
  key: string;
  etag: string;
}

export async function listPresenceEntries(bucket: R2Bucket): Promise<PresenceListEntry[]> {
  const out: PresenceListEntry[] = [];
  let cursor: string | undefined;
  for (let loops = 0; loops < 4; loops++) {
    const listed = await bucket.list({
      prefix: "presence/",
      cursor,
      limit: 1000,
      include: ["customMetadata"],
    });
    for (const obj of listed.objects) {
      const meta = parsePresenceMetadata(obj.key, obj.customMetadata);
      if (meta) out.push({ meta, key: obj.key, etag: obj.etag });
    }
    if (!listed.truncated || !listed.cursor || listed.cursor === cursor) break;
    cursor = listed.cursor;
  }
  return out;
}

export async function listActivePresences(bucket: R2Bucket, now = Date.now()): Promise<PresenceMeta[]> {
  const entries = await listPresenceEntries(bucket);
  return entries.map((e) => e.meta).filter((m) => presenceIsActive(m, now));
}

export function presenceVisibleKey(meta: PresenceMeta): string {
  return JSON.stringify([
    meta.raid,
    meta.mapId,
    meta.zone,
    meta.visitId,
    meta.state,
    meta.boss,
    meta.encounterId,
    meta.startedAt,
    meta.uploaded,
    meta.roster,
  ]);
}

export function buildPresenceMeta(
  presenceId: string,
  input: PresenceInput,
  existing: PresenceMeta | null,
  editKeyHash: string,
  now: number,
): PresenceMeta {
  let startedAt = 0;
  if (input.state === "fighting") {
    const sameFight =
      existing !== null &&
      existing.state === "fighting" &&
      existing.boss === input.boss &&
      existing.encounterId === input.encounter &&
      existing.visitId === input.visit &&
      existing.mapId === input.map;
    if (sameFight) {
      startedAt = existing.startedAt;
    } else {
      const elapsed = Math.max(0, Math.min(PRESENCE_MAX_FIGHT_MS, input.fightMs));
      startedAt = Math.max(1, now - elapsed);
    }
  }
  return {
    presenceId,
    raid: input.raid,
    mapId: input.map,
    zone: input.zone,
    visitId: input.visit,
    state: input.state,
    boss: input.state === "fighting" ? input.boss : "",
    encounterId: input.state === "fighting" ? input.encounter : 0,
    startedAt,
    uploaded: (existing ? existing.uploaded : false) || input.uploaded,
    at: now,
    editKeyHash: existing ? existing.editKeyHash : editKeyHash,
    roster: input.roster,
  };
}

export async function markPresenceUploaded(
  bucket: R2Bucket,
  presenceId: string,
  raidId: string,
  uploadKeyHash: string,
  presenceKey: string | null = null,
  now = Date.now(),
): Promise<boolean> {
  if (!PRESENCE_ID_RE.test(presenceId)) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await headPresence(bucket, presenceId);
    if (!current) return false;
    const authorized =
      current.meta.editKeyHash === uploadKeyHash ||
      (presenceKey !== null &&
        /^[0-9a-f]{32}$/.test(presenceKey) &&
        (await editKeyMatches(presenceKey, current.meta.editKeyHash)));
    if (!authorized) return false;
    if (current.meta.uploaded && current.meta.raid === raidId && current.meta.editKeyHash === uploadKeyHash) {
      return true;
    }
    const next: PresenceMeta = {
      ...current.meta,
      raid: raidId,
      uploaded: true,
      at: now,
      editKeyHash: uploadKeyHash,
    };
    const stored = await putPresenceMeta(bucket, next, current.etag).catch(() => null);
    if (stored) return true;
  }
  return false;
}
