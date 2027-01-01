// R2-only storage for session records, immutable session anchors, per-pull
// summary metadata, fingerprints and anonymous abuse counters.
import {
  ANON_USAGE_SHARDS,
  MAX_ANON_DAILY_BYTES,
  MAX_ANON_SESSIONS_PER_DAY,
  MAX_ANON_TOTAL_BYTES,
  MAX_METADATA_FIELD_BYTES,
  MAX_METADATA_TOTAL_BYTES,
  SESSION_PAGE_SIZE,
} from "./limits.ts";
import { cleanMetaText, fitMetadata, metadataSize } from "./logmeta.ts";
import {
  normalizeRosterEntries,
  parseRosterMetadata,
  sortRoster,
  type RosterEntry,
} from "./roster.ts";
import { listActivePresences, type PresenceMeta } from "./presence.ts";

// Reuse parsed rosters within one request; fights in a raid and raids in a
// page usually share the same player roster string.
function parseRosterCached(raw: string, cache: Map<string, RosterEntry[]>): RosterEntry[] {
  const hit = cache.get(raw);
  if (hit) return hit;
  const entries = parseRosterMetadata(raw);
  if (cache.size < 256) cache.set(raw, entries);
  return entries;
}

export interface RaidRecord {
  v: 1;
  created: string;
  editKeyHash?: string;
  anchorKey?: string;
  anchorStart?: number;
  etag?: string;
}

export interface AnchorMeta {
  raidId: string;
  startMs: number;
  zone: string;
  fingerprint: string;
}

export function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  let out = "";
  for (const x of b) out += x.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  let out = "";
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, "0");
  return out;
}

export function raidRecordKey(raidId: string): string {
  return `raids/${raidId}/record.json`;
}

export function anchorKeyFor(startMs: number, raidId: string): string {
  // Inverted timestamp so R2's ascending key order is newest first.
  const inv = String(99999999999999 - Math.max(0, Math.floor(startMs))).padStart(14, "0");
  return `sessions/${inv}-${raidId}.json`;
}

export function parseAnchorStart(key: string): number | null {
  const m = /^sessions\/(\d{14})-[0-9a-f]{32}\.json$/.exec(key);
  if (!m) return null;
  const start = 99999999999999 - Number(m[1]);
  return Number.isFinite(start) ? start : null;
}

export async function deleteRaidRecord(bucket: R2Bucket, raidId: string): Promise<void> {
  await bucket.delete(raidRecordKey(raidId));
}

export async function getRaidRecord(
  bucket: R2Bucket,
  raidId: string,
): Promise<RaidRecord | null> {
  const obj = await bucket.get(raidRecordKey(raidId));
  if (!obj) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await obj.text());
  } catch {
    return { v: 1, created: "", etag: obj.etag };
  }
  const r = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const record: RaidRecord = {
    v: 1,
    created: typeof r.created === "string" ? r.created : "",
    etag: obj.etag,
  };
  if (typeof r.editKeyHash === "string") record.editKeyHash = r.editKeyHash;
  if (typeof r.anchorKey === "string") record.anchorKey = r.anchorKey;
  if (typeof r.anchorStart === "number") record.anchorStart = r.anchorStart;
  return record;
}

export async function putRaidRecordIfAbsent(
  bucket: R2Bucket,
  raidId: string,
  record: RaidRecord,
): Promise<RaidRecord | null> {
  const { etag: _etag, ...body } = record;
  const stored = await bucket.put(raidRecordKey(raidId), JSON.stringify(body), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    onlyIf: new Headers({ "If-None-Match": "*" }),
  });
  if (!stored) return null;
  return { ...record, etag: stored.etag };
}

export async function updateRaidRecord(
  bucket: R2Bucket,
  raidId: string,
  previousEtag: string,
  next: RaidRecord,
): Promise<RaidRecord | null> {
  const { etag: _etag, ...body } = next;
  const stored = await bucket.put(raidRecordKey(raidId), JSON.stringify(body), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    onlyIf: { etagMatches: previousEtag },
  });
  if (!stored) return null;
  return { ...next, etag: stored.etag };
}

export function anchorMetadata(anchor: AnchorMeta): Record<string, string> {
  return fitMetadata({
    v: "1",
    raid: anchor.raidId,
    start: String(anchor.startMs),
    zone: cleanMetaText(anchor.zone, MAX_METADATA_FIELD_BYTES),
    fp: anchor.fingerprint,
  });
}

export const SUMMARY_META_KEY = "sum";
export const SUMMARY_VERSION = 1;
export const SUMMARY_REVALIDATE_MS = 5 * 60 * 1000;
export const SUMMARY_OBJECT_MAX_BYTES = 64 * 1024;
export const SUMMARY_OMITTED_MARKER = "x";
export const MAX_READ_BACKFILLS = 20;
const SUMMARY_OBJECT_MARKER_RE = /^o:([0-9a-f]{16})$/;

function anchorSuffix(anchorKey: string): string | null {
  const m = /^sessions\/(\d{14}-[0-9a-f]{32})\.json$/.exec(anchorKey);
  return m ? m[1] : null;
}

function summaryObjectKey(raidId: string, token: string): string {
  return `summaries/${raidId}/${token}.json`;
}

function previousSummaryObjectKey(raidId: string, meta: Record<string, string> | undefined): string | null {
  const raw = meta?.[SUMMARY_META_KEY];
  if (typeof raw !== "string") return null;
  const m = SUMMARY_OBJECT_MARKER_RE.exec(raw);
  return m ? summaryObjectKey(raidId, m[1]) : null;
}

export function liveKeyForAnchor(anchorKey: string): string | null {
  const suffix = anchorSuffix(anchorKey);
  return suffix ? `live/${suffix}.json` : null;
}

export async function putLiveHeartbeat(
  bucket: R2Bucket,
  anchorKey: string,
  raidId: string,
  ended: boolean,
  now = Date.now(),
): Promise<boolean> {
  const key = liveKeyForAnchor(anchorKey);
  if (!key) return false;
  await bucket.put(key, JSON.stringify({ at: now, ended }), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    customMetadata: { v: "1", raid: raidId, at: String(now), ended: ended ? "1" : "0" },
  });
  return true;
}

async function putLiveHeartbeatIfAbsent(
  bucket: R2Bucket,
  anchorKey: string,
  raidId: string,
  ended: boolean,
  now: number,
): Promise<void> {
  const key = liveKeyForAnchor(anchorKey);
  if (!key) return;
  await bucket.put(key, JSON.stringify({ at: now, ended }), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    customMetadata: { v: "1", raid: raidId, at: String(now), ended: ended ? "1" : "0" },
    onlyIf: new Headers({ "If-None-Match": "*" }),
  }).catch(() => null);
}

interface StoredRaidSummary {
  startMs: number;
  zone: string;
  fingerprint: string;
  bosses: string[];
  bossResults: BossResult[];
  kills: number;
  wipes: number;
  totalFightMs: number;
  lastBossEndMs: number;
  roster: RosterEntry[];
  updatedAt: number;
}

function encodeRaidSummary(s: StoredRaidSummary, updatedAt: number): string {
  return JSON.stringify({
    v: SUMMARY_VERSION,
    s: s.startMs,
    z: s.zone,
    k: s.kills,
    w: s.wipes,
    f: s.totalFightMs,
    e: s.lastBossEndMs,
    p: s.fingerprint,
    b: s.bossResults.map((r) => [r.name, r.kills, r.wipes]),
    r: s.roster.map((e) => [e.name, e.class]),
    u: updatedAt,
  });
}

function parseStoredRaidSummary(raw: unknown, maxBytes = MAX_METADATA_TOTAL_BYTES): StoredRaidSummary | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > maxBytes) return null;
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    o = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (o.v !== SUMMARY_VERSION) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const startMs = num(o.s);
  const kills = num(o.k);
  const wipes = num(o.w);
  const totalFightMs = num(o.f);
  const lastBossEndMs = num(o.e);
  const updatedAt = num(o.u);
  if (startMs === null || kills === null || wipes === null || totalFightMs === null || lastBossEndMs === null || updatedAt === null) return null;
  if (typeof o.z !== "string" || typeof o.p !== "string") return null;
  if (!(o.p === "" || /^[0-9a-f]{64}$/.test(o.p))) return null;
  const bossRows = Array.isArray(o.b) ? o.b : null;
  if (!bossRows) return null;
  const bossResults: BossResult[] = [];
  for (const row of bossRows) {
    if (!Array.isArray(row) || row.length !== 3) return null;
    if (typeof row[0] !== "string") return null;
    const bk = num(row[1]);
    const bw = num(row[2]);
    if (bk === null || bw === null) return null;
    bossResults.push({ name: cleanMetaText(row[0], MAX_METADATA_FIELD_BYTES), kills: bk, wipes: bw });
  }
  const rosterRaw = Array.isArray(o.r) ? o.r : null;
  if (!rosterRaw) return null;
  const roster = normalizeRosterEntries(rosterRaw);
  if (rosterRaw.length > 0 && roster.length === 0) return null;
  return {
    startMs,
    zone: o.z ? String(o.z) : "Unknown zone",
    fingerprint: o.p,
    bosses: bossResults.map((r) => r.name),
    bossResults,
    kills,
    wipes,
    totalFightMs,
    lastBossEndMs,
    roster,
    updatedAt,
  };
}

async function writeAnchorSummaryConditional(
  bucket: R2Bucket,
  key: string,
  anchor: AnchorMeta,
  summary: StoredRaidSummary | null,
  etag: string,
  previousMeta?: Record<string, string>,
): Promise<boolean> {
  const baseMeta = anchorMetadata(anchor);
  const meta: Record<string, string> = { ...baseMeta };
  let newObjectKey: string | null = null;
  if (summary !== null) {
    const value = encodeRaidSummary(summary, summary.updatedAt);
    const valueBytes = new TextEncoder().encode(value).length;
    if (metadataSize(baseMeta) + SUMMARY_META_KEY.length + valueBytes <= MAX_METADATA_TOTAL_BYTES) {
      meta[SUMMARY_META_KEY] = value;
    } else if (valueBytes <= SUMMARY_OBJECT_MAX_BYTES) {
      const token = randomHex(8);
      const candidate = summaryObjectKey(anchor.raidId, token);
      await bucket.put(candidate, value, {
        httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
      });
      const summaryMarker = `o:${token}`;
      if (metadataSize(baseMeta) + SUMMARY_META_KEY.length + summaryMarker.length <= MAX_METADATA_TOTAL_BYTES) {
        meta[SUMMARY_META_KEY] = summaryMarker;
        newObjectKey = candidate;
      } else {
        await bucket.delete(candidate).catch(() => undefined);
      }
    } else {
      meta[SUMMARY_META_KEY] = SUMMARY_OMITTED_MARKER;
    }
  }
  // R2's etag for a single-part put is the MD5 of the body only; custom
  // metadata is not part of it. Change the body on every summary write with
  // a random revision so an etag from before another upload cannot match.
  const body = JSON.stringify({ ...anchor, rev: randomHex(8) });
  let stored: R2Object | null = null;
  try {
    stored = await bucket.put(key, body, {
      httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
      customMetadata: meta,
      onlyIf: { etagMatches: etag },
    });
  } catch (err) {
    if (newObjectKey) await bucket.delete(newObjectKey).catch(() => undefined);
    throw err;
  }
  if (!stored) {
    if (newObjectKey) await bucket.delete(newObjectKey).catch(() => undefined);
    return false;
  }
  const oldKey = previousSummaryObjectKey(anchor.raidId, previousMeta);
  if (oldKey && oldKey !== newObjectKey) {
    await bucket.delete(oldKey).catch(() => undefined);
  }
  return true;
}

async function readSummaryFromMeta(
  bucket: R2Bucket,
  raidId: string,
  meta: Record<string, string> | undefined,
): Promise<StoredRaidSummary | null> {
  const raw = meta?.[SUMMARY_META_KEY];
  if (typeof raw !== "string" || raw.length === 0 || raw === SUMMARY_OMITTED_MARKER) return null;
  const marker = SUMMARY_OBJECT_MARKER_RE.exec(raw);
  if (marker) {
    const obj = await bucket.get(summaryObjectKey(raidId, marker[1]));
    if (!obj) return null;
    if (typeof obj.size === "number" && obj.size > SUMMARY_OBJECT_MAX_BYTES) return null;
    const text = await obj.text();
    if (text.length > SUMMARY_OBJECT_MAX_BYTES) return null;
    return parseStoredRaidSummary(text, SUMMARY_OBJECT_MAX_BYTES);
  }
  return parseStoredRaidSummary(raw);
}

function parseAnchorMetadata(obj: R2Object): AnchorMeta | null {
  const m = /^sessions\/\d{14}-([0-9a-f]{32})\.json$/.exec(obj.key);
  if (!m) return null;
  const meta = obj.customMetadata ?? {};
  if (meta.v !== "1" || meta.raid !== m[1]) return null;
  const startMs = Number(meta.start);
  const fp = meta.fp ?? "";
  if (!Number.isFinite(startMs) || !(fp === "" || /^[0-9a-f]{64}$/.test(fp))) return null;
  return {
    raidId: m[1],
    startMs,
    zone: cleanMetaText(meta.zone ?? ""),
    fingerprint: fp,
  };
}

export async function putAnchorIfAbsent(
  bucket: R2Bucket,
  anchor: AnchorMeta,
): Promise<{ created: boolean; key: string }> {
  const key = anchorKeyFor(anchor.startMs, anchor.raidId);
  const safe: AnchorMeta = {
    raidId: anchor.raidId,
    startMs: anchor.startMs,
    zone: cleanMetaText(anchor.zone, MAX_METADATA_FIELD_BYTES),
    fingerprint: anchor.fingerprint,
  };
  const stored = await bucket.put(key, JSON.stringify(safe), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    customMetadata: anchorMetadata(safe),
    onlyIf: new Headers({ "If-None-Match": "*" }),
  });
  return { created: stored !== null, key };
}

export async function deleteAnchor(
  bucket: R2Bucket,
  key: string,
  previousMeta?: Record<string, string>,
): Promise<void> {
  const suffix = anchorSuffix(key);
  if (suffix) await bucket.delete(`live/${suffix}.json`).catch(() => undefined);
  const m = /^sessions\/\d{14}-([0-9a-f]{32})\.json$/.exec(key);
  if (m && previousMeta) {
    const oldSummary = previousSummaryObjectKey(m[1], previousMeta);
    if (oldSummary) await bucket.delete(oldSummary).catch(() => undefined);
  }
  await bucket.delete(key);
}

export async function putFingerprintIfAbsent(
  bucket: R2Bucket,
  fingerprint: string,
  raidId: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return false;
  const stored = await bucket.put(`fingerprints/${fingerprint}.json`, JSON.stringify({ raidId }), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    onlyIf: new Headers({ "If-None-Match": "*" }),
  });
  return stored !== null;
}

export async function ensureFingerprintIndex(
  bucket: R2Bucket,
  fingerprint: string,
  raidId: string,
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return;
  const key = `fingerprints/${fingerprint}.json`;
  const head = await bucket.head(key);
  if (!head) await putFingerprintIfAbsent(bucket, fingerprint, raidId);
}

export async function checkFingerprint(
  bucket: R2Bucket,
  fingerprint: string,
): Promise<{ duplicate: boolean; raidId?: string; link?: string }> {
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return { duplicate: false };
  const obj = await bucket.get(`fingerprints/${fingerprint}.json`);
  if (!obj) return { duplicate: false };
  try {
    const parsed = JSON.parse(await obj.text()) as { raidId?: unknown };
    if (typeof parsed.raidId === "string" && /^[0-9a-f]{32}$/.test(parsed.raidId)) {
      return { duplicate: true, raidId: parsed.raidId, link: `/r/${parsed.raidId}` };
    }
  } catch {
    // corrupt index entry behaves as absent
  }
  return { duplicate: false };
}

export interface HeartbeatMeta {
  at: number;
  ended: boolean;
}

export function heartbeatKey(raidId: string): string {
  return `raids/${raidId}/status.json`;
}

export function rosterKey(raidId: string, n: number): string {
  return `raids/${raidId}/rosters/${String(n).padStart(3, "0")}.json`;
}

export const HEARTBEAT_LIVE_MS = 3 * 60 * 1000;

export function heartbeatIsLive(at: number, ended: boolean, now = Date.now()): boolean {
  if (ended || !Number.isFinite(at) || at <= 0) return false;
  const diff = now - at;
  return diff >= -5000 && diff <= HEARTBEAT_LIVE_MS;
}

export async function putHeartbeat(
  bucket: R2Bucket,
  raidId: string,
  ended: boolean,
  now = Date.now(),
): Promise<number> {
  await bucket.put(heartbeatKey(raidId), JSON.stringify({ ended }), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    customMetadata: { v: "1", at: String(now), ended: ended ? "1" : "0" },
  });
  return now;
}

export async function putRoster(
  bucket: R2Bucket,
  raidId: string,
  n: number,
  rosterValue: string,
): Promise<void> {
  if (rosterValue.length === 0) return;
  await bucket.put(rosterKey(raidId, n), rosterValue, {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
    customMetadata: { v: "1", r: rosterValue },
  });
}

export function parseHeartbeatMetadata(meta: Record<string, string> | undefined): HeartbeatMeta | null {
  if (!meta || meta.v !== "1") return null;
  const at = Number(meta.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  return { at, ended: meta.ended === "1" };
}

// One bounded listing per raid returns pull metadata, roster objects,
// record.json and status.json. It starts at the pull prefix, and follows R2
// cursors for raids with more than 1000 keys.
export async function listRaidObjects(bucket: R2Bucket, raidId: string): Promise<R2Object[]> {
  const prefix = `raids/${raidId}/`;
  const out: R2Object[] = [];
  let cursor: string | undefined;
  for (;;) {
    const listed = await bucket.list({
      prefix,
      cursor,
      limit: 1000,
      include: ["customMetadata"],
    });
    for (const obj of listed.objects) out.push(obj);
    if (!listed.truncated) break;
    if (!listed.cursor || listed.cursor === cursor) break;
    cursor = listed.cursor;
  }
  return out;
}

export interface RaidPullView {
  pull: number;
  size: number;
  etag: string;
  uploaded: string;
  boss: string;
  result: "kill" | "wipe" | "";
  startMs: number | null;
  durationMs: number | null;
  zone: string;
  roster: RosterEntry[];
}

export interface RaidTrashView {
  n: number;
  startMs: number;
  endMs: number;
  size: number;
}

export interface RaidListView {
  pulls: RaidPullView[];
  trash: RaidTrashView[];
  now: number;
  heartbeatAt: number | null;
  heartbeatEnded: boolean;
  live: boolean;
  lootVersion: string | null;
}

function metadataNumber(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 20) return null;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

// One bounded R2 list per raid returns pulls, their rosters and heartbeat
// state.
export async function listRaidPulls(
  bucket: R2Bucket,
  raidId: string,
  now = Date.now(),
): Promise<RaidListView> {
  const objects = await listRaidObjects(bucket, raidId);
  const pullRe = new RegExp(`^raids/${raidId}/pulls/(\\d{3})\\.txt\\.gz$`);
  const trashRe = new RegExp(`^raids/${raidId}/trash/(\\d{3})\\.txt\\.gz$`);
  const rosterRe = new RegExp(`^raids/${raidId}/rosters/(\\d{3})\\.json$`);
  const heartbeatRe = new RegExp(`^raids/${raidId}/status\\.json$`);
  const lootRe = new RegExp(`^raids/${raidId}/loot\\.json$`);
  const rosterMap = new Map<number, RosterEntry[]>();
  const rosterCache = new Map<string, RosterEntry[]>();
  let heartbeatAt: number | null = null;
  let heartbeatEnded = false;
  let lootVersion: string | null = null;
  for (const obj of objects) {
    if (lootRe.test(obj.key)) {
      lootVersion = obj.etag || obj.httpEtag || null;
      continue;
    }
    if (rosterRe.test(obj.key)) {
      const m = rosterRe.exec(obj.key)!;
      const meta = obj.customMetadata;
      if (meta && meta.v === "1" && typeof meta.r === "string") {
        const entries = parseRosterCached(meta.r, rosterCache);
        if (entries.length > 0) rosterMap.set(Number(m[1]), entries);
      }
    } else if (heartbeatRe.test(obj.key)) {
      const hb = parseHeartbeatMetadata(obj.customMetadata);
      if (hb) {
        heartbeatAt = hb.at;
        heartbeatEnded = hb.ended;
      }
    }
  }
  const pulls: RaidPullView[] = [];
  for (const obj of objects) {
    const m = pullRe.exec(obj.key);
    if (!m) continue;
    const pull = Number(m[1]);
    if (!Number.isInteger(pull) || pull < 1 || pull > 999) continue;
    const meta = obj.customMetadata ?? {};
    const result = meta.res === "kill" || meta.res === "wipe" ? meta.res : "";
    const startMs = metadataNumber(meta.start);
    const durationMs = metadataNumber(meta.dur);
    pulls.push({
      pull,
      size: obj.size,
      etag: obj.etag,
      uploaded: obj.uploaded.toISOString(),
      boss: cleanMetaText(typeof meta.boss === "string" ? meta.boss : ""),
      result,
      startMs: startMs !== null && startMs > 0 ? startMs : null,
      durationMs,
      zone: cleanMetaText(typeof meta.zone === "string" ? meta.zone : ""),
      roster: rosterMap.get(pull) ?? [],
    });
  }
  pulls.sort((a, b) => a.pull - b.pull);
  const trash: RaidTrashView[] = [];
  for (const obj of objects) {
    const m = trashRe.exec(obj.key);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isInteger(n) || n < 1 || n > 999) continue;
    const meta = obj.customMetadata ?? {};
    if (meta.v !== "1") continue;
    const startMs = metadataNumber(meta.start);
    const endMs = metadataNumber(meta.end);
    if (startMs === null || startMs <= 0 || endMs === null || endMs < startMs) continue;
    trash.push({ n, startMs, endMs, size: obj.size });
  }
  trash.sort((a, b) => a.startMs - b.startMs || a.n - b.n);
  const live = heartbeatAt !== null && !heartbeatEnded && heartbeatIsLive(heartbeatAt, heartbeatEnded, now);
  return { pulls, trash, now, heartbeatAt, heartbeatEnded, live, lootVersion };
}

// ---------------------------------------------------------------------------
// Anonymous abuse limits (fixed shard counters, bounded R2 operations)
// ---------------------------------------------------------------------------

export function publicUploadsEnabled(env: { PUBLIC_UPLOADS?: string }): boolean {
  const raw = env.PUBLIC_UPLOADS;
  if (raw === undefined) return true;
  const v = String(raw).trim().toLowerCase();
  return v !== "false" && v !== "0" && v !== "no" && v !== "off";
}

export function utcDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export interface AnonUsage {
  day: string;
  daySessions: number;
  dayBytes: number;
  totalBytes: number;
}

interface ShardState {
  d: string;
  s: number;
  db: number;
  tb: number;
}

const USAGE_SHARD_PREFIX = "usage/shard/";

function usageShardKey(index: number): string {
  return `${USAGE_SHARD_PREFIX}${String(index).padStart(2, "0")}.json`;
}

function shardMetadata(state: ShardState): Record<string, string> {
  return {
    v: "1",
    d: state.d,
    s: String(state.s),
    db: String(state.db),
    tb: String(state.tb),
  };
}

function parseShardMeta(meta: Record<string, string> | undefined): ShardState | null {
  if (!meta || meta.v !== "1") return null;
  const d = typeof meta.d === "string" ? meta.d : "";
  const s = Number(meta.s);
  const db = Number(meta.db);
  const tb = Number(meta.tb);
  if (!Number.isFinite(s) || !Number.isFinite(db) || !Number.isFinite(tb)) return null;
  return { d, s: Math.max(0, s), db: Math.max(0, db), tb: Math.max(0, tb) };
}

// One R2 list returns every fixed shard (64 objects), however much data was
// stored; this keeps cap checks at a constant number of operations.
export async function anonUsageSummary(bucket: R2Bucket, now = new Date()): Promise<AnonUsage> {
  const day = utcDate(now);
  let daySessions = 0;
  let dayBytes = 0;
  let totalBytes = 0;
  let cursor: string | undefined;
  for (;;) {
    const listed = await bucket.list({
      prefix: USAGE_SHARD_PREFIX,
      cursor,
      limit: 1000,
      include: ["customMetadata"],
    });
    for (const obj of listed.objects) {
      const state = parseShardMeta(obj.customMetadata);
      if (!state) continue;
      totalBytes += state.tb;
      if (state.d === day) {
        daySessions += state.s;
        dayBytes += state.db;
      }
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return { day, daySessions, dayBytes, totalBytes };
}

export function anonCapError(
  usage: AnonUsage,
  incomingBytes: number,
  newSession: boolean,
): string | null {
  if (newSession && usage.daySessions >= MAX_ANON_SESSIONS_PER_DAY) {
    return "daily anonymous session limit reached";
  }
  if (usage.totalBytes + incomingBytes > MAX_ANON_TOTAL_BYTES) {
    return "anonymous upload storage limit reached";
  }
  if (usage.dayBytes + incomingBytes > MAX_ANON_DAILY_BYTES) {
    return "daily anonymous upload storage limit reached";
  }
  return null;
}

// Optimistic per-shard update: get the chosen shard, add the increment and
// conditionally put it back. A refused conditional write retries on another
// shard, so concurrent uploads do not silently lose completed increments.
export async function recordAnonUsage(
  bucket: R2Bucket,
  bytes: number,
  newSession: boolean,
  now = new Date(),
): Promise<void> {
  const day = utcDate(now);
  for (let attempt = 0; attempt < 8; attempt++) {
    const rand = new Uint32Array(1);
    crypto.getRandomValues(rand);
    const index = rand[0] % ANON_USAGE_SHARDS;
    const key = usageShardKey(index);
    const existing = await bucket.get(key);
    let state: ShardState = { d: day, s: 0, db: 0, tb: 0 };
    if (existing) {
      let parsed: ShardState | null = null;
      try {
        const raw = JSON.parse(await existing.text()) as Partial<ShardState>;
        if (
          typeof raw.d === "string" &&
          Number.isFinite(raw.s) &&
          Number.isFinite(raw.db) &&
          Number.isFinite(raw.tb)
        ) {
          parsed = {
            d: raw.d,
            s: Math.max(0, Number(raw.s)),
            db: Math.max(0, Number(raw.db)),
            tb: Math.max(0, Number(raw.tb)),
          };
        }
      } catch {
        parsed = parseShardMeta(existing.customMetadata);
      }
      if (parsed) state = parsed;
      else state.tb = 0;
    }
    if (state.d !== day) {
      state.d = day;
      state.s = 0;
      state.db = 0;
    }
    state.s += newSession ? 1 : 0;
    state.db += bytes;
    state.tb += bytes;
    const stored = await bucket.put(key, JSON.stringify(state), {
      httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
      customMetadata: shardMetadata(state),
      onlyIf: existing
        ? { etagMatches: existing.etag }
        : new Headers({ "If-None-Match": "*" }),
    });
    if (stored) return;
  }
  throw new Error("usage counter update failed");
}

// ---------------------------------------------------------------------------
// Public session list (R2 list + custom metadata, no log parsing)
// ---------------------------------------------------------------------------

export interface BossResult {
  name: string;
  kills: number;
  wipes: number;
}

export interface SessionPresenceView {
  state: "waiting" | "waiting_next" | "fighting";
  boss: string;
  startedAt: number | null;
  encounterId: number;
}

export interface PresencePlaceholderView {
  presenceId: string;
  zone: string;
  mapId: number;
  state: "waiting" | "waiting_next" | "fighting";
  boss: string;
  startedAt: number | null;
  roster: RosterEntry[];
  updatedAt: number;
}

interface SessionView {
  raidId: string;
  link: string;
  zone: string;
  startMs: number;
  lastBossEndMs: number;
  bosses: string[];
  bossResults: BossResult[];
  kills: number;
  wipes: number;
  totalFightMs: number;
  fingerprint: string;
  roster: RosterEntry[];
  heartbeatAt: number | null;
  heartbeatEnded: boolean;
  live: boolean;
  liveBlocked?: boolean;
  presence?: SessionPresenceView;
}

interface AggregatedRaid {
  startMs: number;
  zone: string;
  fingerprint: string;
  bosses: string[];
  bossResults: BossResult[];
  kills: number;
  wipes: number;
  totalFightMs: number;
  lastBossEndMs: number;
  roster: RosterEntry[];
  heartbeatAt: number | null;
  heartbeatEnded: boolean;
}

function aggregateRaidObjects(
  objects: R2Object[],
  anchor: AnchorMeta,
  rosterCache: Map<string, RosterEntry[]>,
): AggregatedRaid | null {
  const pullRe = new RegExp(`^raids/${anchor.raidId}/pulls/(\\d{3})\\.txt\\.gz$`);
  const rosterRe = new RegExp(`^raids/${anchor.raidId}/rosters/(\\d{3})\\.json$`);
  const heartbeatRe = new RegExp(`^raids/${anchor.raidId}/status\\.json$`);
  let startMs = 0;
  let zone = anchor.zone;
  let fingerprint = anchor.fingerprint;
  const bosses: string[] = [];
  const bossResults: BossResult[] = [];
  const pullNumbers = new Set<number>();
  const rosterRawByPull = new Map<number, string>();
  let kills = 0;
  let wipes = 0;
  let totalFightMs = 0;
  let lastBossEndMs = 0;
  let labeled = 0;
  let heartbeatAt: number | null = null;
  let heartbeatEnded = false;
  for (const obj of objects) {
    if (rosterRe.test(obj.key)) {
      const m = rosterRe.exec(obj.key)!;
      const meta = obj.customMetadata;
      if (meta && meta.v === "1" && typeof meta.r === "string" && meta.r.length > 0) {
        rosterRawByPull.set(Number(m[1]), meta.r);
      }
      continue;
    }
    if (heartbeatRe.test(obj.key)) {
      const hb = parseHeartbeatMetadata(obj.customMetadata);
      if (hb) {
        heartbeatAt = hb.at;
        heartbeatEnded = hb.ended;
      }
      continue;
    }
    if (!pullRe.test(obj.key)) continue;
    const m = pullRe.exec(obj.key)!;
    const pull = Number(m[1]);
    const meta = obj.customMetadata;
    if (!meta || meta.v !== "1") continue;
    const pStart = Number(meta.start);
    const pDur = Number(meta.dur);
    const boss = cleanMetaText(meta.boss ?? "");
    const pZone = cleanMetaText(meta.zone ?? "");
    const pFp = typeof meta.fp === "string" ? meta.fp : "";
    if (!Number.isFinite(pStart) || pStart <= 0 || boss.length === 0) continue;
    pullNumbers.add(pull);
    labeled++;
    const pEnd = pStart + (Number.isFinite(pDur) && pDur > 0 ? pDur : 0);
    if (pEnd > lastBossEndMs) lastBossEndMs = pEnd;
    if (startMs === 0 || pStart < startMs) {
      startMs = pStart;
      fingerprint = /^[0-9a-f]{64}$/.test(pFp) ? pFp : fingerprint;
      if (pZone.length > 0) zone = pZone;
    }
    if (zone.length === 0 && pZone.length > 0) zone = pZone;
    if (!bosses.includes(boss)) bosses.push(boss);
    let brIdx = -1;
    for (let bi = 0; bi < bossResults.length; bi++) {
      if (bossResults[bi].name === boss) { brIdx = bi; break; }
    }
    if (brIdx < 0) {
      brIdx = bossResults.length;
      bossResults.push({ name: boss, kills: 0, wipes: 0 });
    }
    if (meta.res === "kill") { kills++; bossResults[brIdx].kills++; }
    else if (meta.res === "wipe") { wipes++; bossResults[brIdx].wipes++; }
    if (Number.isFinite(pDur) && pDur > 0) totalFightMs += pDur;
  }
  if (labeled === 0) return null;
  if (startMs === 0) startMs = anchor.startMs;
  if (lastBossEndMs === 0) lastBossEndMs = startMs;
  const roster: RosterEntry[] = [];
  const rosterSeen = new Set<string>();
  const orderedPulls = Array.from(pullNumbers).sort((a, b) => a - b);
  for (const pullNo of orderedPulls) {
    const raw = rosterRawByPull.get(pullNo);
    if (!raw) continue;
    const entries = parseRosterCached(raw, rosterCache);
    if (entries.length === 0) continue;
    for (const e of entries) {
      if (roster.length >= 40) break;
      if (rosterSeen.has(e.name)) continue;
      rosterSeen.add(e.name);
      roster.push(e);
    }
    if (roster.length >= 40) break;
  }
  return {
    startMs,
    zone: zone || "Unknown zone",
    fingerprint,
    bosses,
    bossResults,
    kills,
    wipes,
    totalFightMs,
    lastBossEndMs,
    roster: sortRoster(roster),
    heartbeatAt,
    heartbeatEnded,
  };
}

async function aggregateSession(
  bucket: R2Bucket,
  anchor: AnchorMeta,
  rosterCache: Map<string, RosterEntry[]>,
): Promise<AggregatedRaid | null> {
  const objects = await listRaidObjects(bucket, anchor.raidId);
  return aggregateRaidObjects(objects, anchor, rosterCache);
}

function viewFromSummary(
  raidId: string,
  s: StoredRaidSummary,
  heartbeatAt: number | null,
  heartbeatEnded: boolean,
): SessionView {
  return {
    raidId,
    link: `/r/${raidId}`,
    zone: s.zone || "Unknown zone",
    startMs: s.startMs,
    lastBossEndMs: s.lastBossEndMs,
    bosses: s.bosses.slice(),
    bossResults: s.bossResults.map((r) => ({ name: r.name, kills: r.kills, wipes: r.wipes })),
    kills: s.kills,
    wipes: s.wipes,
    totalFightMs: s.totalFightMs,
    fingerprint: s.fingerprint,
    roster: s.roster.map((e) => ({ name: e.name, class: e.class })),
    heartbeatAt,
    heartbeatEnded,
    live: false,
  };
}

function applySummaryToView(view: SessionView, s: StoredRaidSummary): void {
  view.zone = s.zone || "Unknown zone";
  view.startMs = s.startMs;
  view.lastBossEndMs = s.lastBossEndMs;
  view.bosses = s.bosses.slice();
  view.bossResults = s.bossResults.map((r) => ({ name: r.name, kills: r.kills, wipes: r.wipes }));
  view.kills = s.kills;
  view.wipes = s.wipes;
  view.totalFightMs = s.totalFightMs;
  view.fingerprint = s.fingerprint;
  view.roster = s.roster.map((e) => ({ name: e.name, class: e.class }));
}

function viewFromAggregate(raidId: string, agg: AggregatedRaid): SessionView {
  return {
    raidId,
    link: `/r/${raidId}`,
    zone: agg.zone || "Unknown zone",
    startMs: agg.startMs,
    lastBossEndMs: agg.lastBossEndMs,
    bosses: agg.bosses.slice(),
    bossResults: agg.bossResults.map((r) => ({ name: r.name, kills: r.kills, wipes: r.wipes })),
    kills: agg.kills,
    wipes: agg.wipes,
    totalFightMs: agg.totalFightMs,
    fingerprint: agg.fingerprint,
    roster: agg.roster.map((e) => ({ name: e.name, class: e.class })),
    heartbeatAt: agg.heartbeatAt,
    heartbeatEnded: agg.heartbeatEnded,
    live: false,
  };
}

function summaryFromAggregate(agg: AggregatedRaid, updatedAt: number): StoredRaidSummary {
  return {
    startMs: agg.startMs,
    zone: agg.zone,
    fingerprint: agg.fingerprint,
    bosses: agg.bosses,
    bossResults: agg.bossResults,
    kills: agg.kills,
    wipes: agg.wipes,
    totalFightMs: agg.totalFightMs,
    lastBossEndMs: agg.lastBossEndMs,
    roster: agg.roster,
    updatedAt,
  };
}

async function listLiveStatuses(
  bucket: R2Bucket,
  anchorKeys: string[],
): Promise<Map<string, HeartbeatMeta>> {
  const out = new Map<string, HeartbeatMeta>();
  const sorted = anchorKeys.slice().sort();
  if (sorted.length === 0) return out;
  const first = anchorSuffix(sorted[0]);
  const last = anchorSuffix(sorted[sorted.length - 1]);
  if (!first || !last) return out;
  const pageRaidIds = new Set<string>();
  for (const k of sorted) {
    const m = /^sessions\/\d{14}-([0-9a-f]{32})\.json$/.exec(k);
    if (m) pageRaidIds.add(m[1]);
  }
  if (pageRaidIds.size === 0) return out;
  const startAfter = `live/${first}`;
  const lastKey = `live/${last}.json`;
  let cursor: string | undefined;
  for (let loops = 0; loops < 10; loops++) {
    const listed = await bucket.list({
      prefix: "live/",
      cursor,
      startAfter: cursor === undefined ? startAfter : undefined,
      limit: Math.min(1000, Math.max(20, sorted.length * 2)),
      include: ["customMetadata"],
    });
    let pastRange = false;
    for (const obj of listed.objects) {
      if (obj.key > lastKey) { pastRange = true; break; }
      const m = /^live\/\d{14}-([0-9a-f]{32})\.json$/.exec(obj.key);
      if (!m || !pageRaidIds.has(m[1])) continue;
      const hb = parseHeartbeatMetadata(obj.customMetadata);
      if (hb) out.set(m[1], hb);
    }
    if (pastRange || !listed.truncated || !listed.cursor || listed.cursor === cursor) break;
    cursor = listed.cursor;
  }
  return out;
}

async function invalidateAnchorSummaryBestEffort(bucket: R2Bucket, key: string | null): Promise<void> {
  if (!key) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const head = await bucket.head(key);
      if (!head) return;
      const raw = head.customMetadata?.[SUMMARY_META_KEY];
      if (raw === undefined || raw === SUMMARY_OMITTED_MARKER) return;
      const anchor = parseAnchorMetadata(head);
      if (!anchor) return;
      const wrote = await writeAnchorSummaryConditional(bucket, key, anchor, null, head.etag, head.customMetadata);
      if (wrote) return;
    } catch {
      return;
    }
  }
}

export async function refreshRaidSummary(
  bucket: R2Bucket,
  raidId: string,
  preferredAnchorKey?: string | null,
  now = Date.now(),
): Promise<boolean> {
  let key = preferredAnchorKey ?? null;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      // Read the anchor etag before listing the raid on every attempt. If
      // another upload changes the anchor after this head, the conditional
      // put is refused and the next attempt re-reads both.
      if (!key) {
        const record = await getRaidRecord(bucket, raidId);
        key = record?.anchorKey ?? null;
        if (!key) return false;
      }
      const head = await bucket.head(key);
      if (!head) {
        const record = await getRaidRecord(bucket, raidId);
        if (record?.anchorKey && record.anchorKey !== key) { key = record.anchorKey; continue; }
        return false;
      }
      const anchor = parseAnchorMetadata(head);
      if (!anchor) return false;
      const objects = await listRaidObjects(bucket, raidId);
      const agg = aggregateRaidObjects(objects, anchor, new Map());
      const summary = agg ? summaryFromAggregate(agg, now) : null;
      let wrote = false;
      try {
        wrote = await writeAnchorSummaryConditional(bucket, key, anchor, summary, head.etag, head.customMetadata);
      } catch {
        wrote = false;
      }
      if (wrote) {
        if (agg && agg.heartbeatAt !== null) {
          await putLiveHeartbeatIfAbsent(bucket, key, raidId, agg.heartbeatEnded, agg.heartbeatAt).catch(() => undefined);
        }
        return true;
      }
    }
  } catch {
    // A failed refresh must not leave a stale summary trusted for five
    // minutes. Fall through to best-effort summary invalidation so the next
    // read aggregates from the raid list and writes a repaired summary.
  }
  await invalidateAnchorSummaryBestEffort(bucket, key);
  return false;
}

interface PageEntry {
  obj: R2Object;
  anchor: AnchorMeta;
  summary: StoredRaidSummary | null;
  summaryOmitted: boolean;
  agg: AggregatedRaid | null;
  view: SessionView | null;
}

export async function listSessions(
  bucket: R2Bucket,
  cursor: string | undefined,
  limit = SESSION_PAGE_SIZE,
  now = Date.now(),
): Promise<{
  sessions: SessionView[];
  placeholders: PresencePlaceholderView[];
  nextCursor: string | null;
  now: number;
}> {
  const pageLimit = Math.max(1, Math.min(50, Math.floor(limit) || SESSION_PAGE_SIZE));
  const rosterCache = new Map<string, RosterEntry[]>();
  const result: SessionView[] = [];
  const pageEntries: PageEntry[] = [];
  let nextCursor: string | null = null;
  let inCursor = cursor;
  let backfills = 0;
  let revalidated = false;

  for (;;) {
    const remaining = pageLimit - result.length;
    if (remaining <= 0) break;
    const listed = await bucket.list({
      prefix: "sessions/",
      cursor: inCursor,
      limit: remaining,
      include: ["customMetadata"],
    });
    const entries: PageEntry[] = [];
    for (const obj of listed.objects) {
      const anchor = parseAnchorMetadata(obj);
      if (!anchor) continue;
      const summary = await readSummaryFromMeta(bucket, anchor.raidId, obj.customMetadata).catch(() => null);
      const summaryOmitted = obj.customMetadata?.[SUMMARY_META_KEY] === SUMMARY_OMITTED_MARKER;
      entries.push({ obj, anchor, summary, summaryOmitted, agg: null, view: null });
    }

    // Legacy anchors without summaries fall back to the bounded per-raid
    // aggregate and gain a conditional summary (plus a separate live mirror)
    // so later reads are served from list metadata alone. The number of
    // backfilled sessions per request is capped.
    for (const entry of entries) {
      if (entry.summary) continue;
      entry.agg = await aggregateSession(bucket, entry.anchor, rosterCache).catch(() => null);
      if (!entry.agg) continue;
      if (!entry.summaryOmitted && backfills < MAX_READ_BACKFILLS) {
        backfills++;
        const summary = summaryFromAggregate(entry.agg, now);
        const wrote = await writeAnchorSummaryConditional(
          bucket,
          entry.obj.key,
          entry.anchor,
          summary,
          entry.obj.etag,
          entry.obj.customMetadata,
        ).catch(() => false);
        if (wrote && entry.agg.heartbeatAt !== null) {
          await putLiveHeartbeatIfAbsent(
            bucket,
            entry.obj.key,
            entry.anchor.raidId,
            entry.agg.heartbeatEnded,
            entry.agg.heartbeatAt,
          ).catch(() => undefined);
        }
      }
    }

    // Slow bounded self-heal: at most one stale summary per request is
    // revalidated from the raid's own list (oldest updatedAt first). Direct
    // R2 edits/deletes therefore self-heal without an admin step or an
    // unbounded read.
    if (!revalidated) {
      let candidate: PageEntry | null = null;
      for (const entry of entries) {
        if (!entry.summary) continue;
        if (now - entry.summary.updatedAt < SUMMARY_REVALIDATE_MS) continue;
        if (!candidate || !candidate.summary || entry.summary.updatedAt < candidate.summary.updatedAt) {
          candidate = entry;
        }
      }
      if (candidate && candidate.summary) {
        revalidated = true;
        const objects = await listRaidObjects(bucket, candidate.anchor.raidId).catch(() => null);
        if (objects) {
          const agg = aggregateRaidObjects(objects, candidate.anchor, rosterCache);
          const fresh = agg ? summaryFromAggregate(agg, now) : null;
          const wrote = await writeAnchorSummaryConditional(
            bucket,
            candidate.obj.key,
            candidate.anchor,
            fresh,
            candidate.obj.etag,
            candidate.obj.customMetadata,
          ).catch(() => false);
          if (wrote) {
            candidate.summary = fresh;
            candidate.agg = agg;
            if (agg && agg.heartbeatAt !== null) {
              await putLiveHeartbeatIfAbsent(
                bucket,
                candidate.obj.key,
                candidate.anchor.raidId,
                agg.heartbeatEnded,
                agg.heartbeatAt,
              ).catch(() => undefined);
            }
          }
        }
      }
    }

    for (const entry of entries) {
      if (result.length >= pageLimit) break;
      let view: SessionView | null = null;
      if (entry.summary) {
        view = viewFromSummary(entry.anchor.raidId, entry.summary, null, false);
      } else if (entry.agg) {
        view = viewFromAggregate(entry.anchor.raidId, entry.agg);
      }
      if (!view) continue;
      if (result.some((r) => r.raidId === view!.raidId)) continue;
      entry.view = view;
      result.push(view);
      pageEntries.push(entry);
    }

    if (result.length >= pageLimit) {
      nextCursor = listed.truncated && listed.cursor ? listed.cursor : null;
      break;
    }
    if (!listed.truncated) {
      nextCursor = null;
      break;
    }
    if (!listed.cursor || listed.cursor === inCursor) {
      nextCursor = null;
      break;
    }
    inCursor = listed.cursor;
  }

  // Heartbeat state lives in a separate live/ object per raid so heartbeats
  // never rewrite summaries. Read the live/ range matching this anchor page
  // in one list call.
  const summaryEntries = pageEntries.filter((e) => e.summary !== null);
  if (summaryEntries.length > 0) {
    const liveMap = await listLiveStatuses(bucket, summaryEntries.map((e) => e.obj.key));
    for (const entry of summaryEntries) {
      const hb = liveMap.get(entry.anchor.raidId);
      const view = entry.view;
      if (!view) continue;
      if (hb) {
        view.heartbeatAt = hb.at;
        view.heartbeatEnded = hb.ended;
      } else if (entry.agg && entry.agg.heartbeatAt !== null) {
        view.heartbeatAt = entry.agg.heartbeatAt;
        view.heartbeatEnded = entry.agg.heartbeatEnded;
      } else {
        view.heartbeatAt = null;
        view.heartbeatEnded = false;
      }
    }
  }

  for (const view of result) {
    if (view.heartbeatAt !== null) {
      view.live = heartbeatIsLive(view.heartbeatAt, view.heartbeatEnded, now);
    }
  }

  // Live presence placeholders share one bounded R2 list. A visit attached to
  // a listed report is folded into that report's row; everything else stays a
  // non-link placeholder.
  let presences: PresenceMeta[] = [];
  try {
    presences = await listActivePresences(bucket, now);
  } catch {
    presences = [];
  }
  const sessionsById = new Map(result.map((view) => [view.raidId, view]));
  const placeholders: PresencePlaceholderView[] = [];
  for (const p of presences) {
    if (p.uploaded) {
      const view = sessionsById.get(p.raid);
      if (view) {
        view.presence = {
          state: p.state,
          boss: p.state === "fighting" ? p.boss : "",
          startedAt: p.state === "fighting" ? p.startedAt : null,
          encounterId: p.state === "fighting" ? p.encounterId : 0,
        };
        view.live = true;
        delete view.liveBlocked;
      }
      continue;
    }
    const blocked = sessionsById.get(p.raid);
    if (blocked) {
      blocked.live = false;
      blocked.liveBlocked = true;
    }
    placeholders.push({
      presenceId: p.presenceId,
      zone: p.zone,
      mapId: p.mapId,
      state: p.state,
      boss: p.state === "fighting" ? p.boss : "",
      startedAt: p.state === "fighting" ? p.startedAt : null,
      roster: p.roster.map((e) => ({ name: e.name, class: e.class })),
      updatedAt: p.at,
    });
  }
  placeholders.sort((a, b) => {
    if (a.zone !== b.zone) return a.zone < b.zone ? -1 : 1;
    return a.presenceId < b.presenceId ? -1 : a.presenceId > b.presenceId ? 1 : 0;
  });
  return { sessions: result, placeholders, nextCursor, now };
}
