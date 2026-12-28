// R2-only storage for ownership records, immutable session anchors, per-pull
// summary metadata, fingerprints and anonymous abuse counters.
import {
  ANON_USAGE_SHARDS,
  MAX_ANON_DAILY_BYTES,
  MAX_ANON_SESSIONS_PER_DAY,
  MAX_ANON_TOTAL_BYTES,
  MAX_METADATA_FIELD_BYTES,
  SESSION_PAGE_SIZE,
} from "./limits.ts";
import { cleanMetaText, fitMetadata } from "./logmeta.ts";

export interface RaidRecord {
  v: 1;
  created: string;
  editKeyHash?: string;
  owner?: boolean;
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
  if (r.owner === true) record.owner = true;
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

export async function deleteAnchor(bucket: R2Bucket, key: string): Promise<void> {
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

interface SessionView {
  raidId: string;
  link: string;
  zone: string;
  startMs: number;
  bosses: string[];
  kills: number;
  wipes: number;
  totalFightMs: number;
  fingerprint: string;
}

async function aggregateSession(
  bucket: R2Bucket,
  anchor: AnchorMeta,
): Promise<SessionView | null> {
  const prefix = `raids/${anchor.raidId}/pulls/`;
  let cursor: string | undefined;
  let startMs = 0;
  let zone = anchor.zone;
  let fingerprint = anchor.fingerprint;
  const bosses: string[] = [];
  let kills = 0;
  let wipes = 0;
  let totalFightMs = 0;
  let labeled = 0;
  for (;;) {
    const listed = await bucket.list({ prefix, cursor, limit: 1000, include: ["customMetadata"] });
    for (const obj of listed.objects) {
      const meta = obj.customMetadata;
      if (!meta || meta.v !== "1") continue;
      const pStart = Number(meta.start);
      const pDur = Number(meta.dur);
      const boss = cleanMetaText(meta.boss ?? "");
      const pZone = cleanMetaText(meta.zone ?? "");
      const pFp = typeof meta.fp === "string" ? meta.fp : "";
      if (!Number.isFinite(pStart) || pStart <= 0 || boss.length === 0) continue;
      labeled++;
      if (startMs === 0 || pStart < startMs) {
        startMs = pStart;
        fingerprint = /^[0-9a-f]{64}$/.test(pFp) ? pFp : fingerprint;
        if (pZone.length > 0) zone = pZone;
      }
      if (zone.length === 0 && pZone.length > 0) zone = pZone;
      if (!bosses.includes(boss)) bosses.push(boss);
      if (meta.res === "kill") kills++;
      else if (meta.res === "wipe") wipes++;
      if (Number.isFinite(pDur) && pDur > 0) totalFightMs += pDur;
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  if (labeled === 0) return null; // anchor without a stored pull is not listed
  if (startMs === 0) startMs = anchor.startMs;
  return {
    raidId: anchor.raidId,
    link: `/r/${anchor.raidId}`,
    zone: zone || "Unknown zone",
    startMs,
    bosses,
    kills,
    wipes,
    totalFightMs,
    fingerprint,
  };
}

export async function listSessions(
  bucket: R2Bucket,
  cursor: string | undefined,
  limit = SESSION_PAGE_SIZE,
): Promise<{ sessions: SessionView[]; nextCursor: string | null }> {
  const pageLimit = Math.max(1, Math.min(50, Math.floor(limit) || SESSION_PAGE_SIZE));
  const result: SessionView[] = [];
  let nextCursor: string | null = null;
  let inCursor = cursor;
  for (;;) {
    const listed = await bucket.list({
      prefix: "sessions/",
      cursor: inCursor,
      limit: pageLimit,
      include: ["customMetadata"],
    });
    const anchors: AnchorMeta[] = [];
    for (const obj of listed.objects) {
      const meta = parseAnchorMetadata(obj);
      if (meta) anchors.push(meta);
    }
    const views = await Promise.all(anchors.map((a) => aggregateSession(bucket, a)));
    for (const view of views) {
      if (!view) continue;
      if (result.some((r) => r.raidId === view.raidId)) continue;
      result.push(view);
      if (result.length >= pageLimit) break;
    }
    if (result.length >= pageLimit) {
      // If we stopped mid-page, keep the R2 cursor only when the whole listed
      // page fit; otherwise resume from the next full list call. Practically
      // all anchors are valid, so the simple cursor is correct for owned data.
      nextCursor = listed.truncated ? listed.cursor : null;
      if (listed.objects.length <= pageLimit && listed.truncated) nextCursor = listed.cursor;
      break;
    }
    if (!listed.truncated) {
      nextCursor = null;
      break;
    }
    inCursor = listed.cursor;
    if (inCursor === undefined) {
      nextCursor = null;
      break;
    }
  }
  return { sessions: result, nextCursor };
}
