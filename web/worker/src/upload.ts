// Upload authorization, anonymous abuse limits and session record bookkeeping.
import { editKeyMatches, hashEditKey } from "./identity.ts";
import type { PullSummary } from "./logmeta.ts";
import {
  anchorMetadata,
  anchorKeyFor,
  anonCapError,
  anonUsageSummary,
  deleteAnchor,
  ensureFingerprintIndex,
  getRaidRecord,
  parseAnchorStart,
  publicUploadsEnabled,
  putAnchorIfAbsent,
  putFingerprintIfAbsent,
  putRaidRecordIfAbsent,
  recordAnonUsage,
  sha256Hex,
  updateRaidRecord,
} from "./sessions.ts";
import type { AnchorMeta, RaidRecord } from "./sessions.ts";

export interface UploadEnv {
  LOGS: R2Bucket;
  PUBLIC_UPLOADS?: string;
  RATE_CREATE?: RateLimit;
  RATE_UPLOAD?: RateLimit;
}

export class UploadError extends Error {
  readonly status: number;
  readonly headers?: Record<string, string>;

  constructor(status: number, message: string, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export interface UploadAuth {
  record: RaidRecord | null;
  isNew: boolean;
  editKeyHash: string | null;
  editKey: string | null;
}

export interface UploadClaim {
  record: RaidRecord;
  created: boolean;
}

export function checkOrigin(request: Request): void {
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    const expected = new URL(request.url).origin;
    if (origin !== expected) throw new UploadError(403, "cross-origin request refused");
  }
  if (request.headers.get("Sec-Fetch-Site") === "cross-site") {
    throw new UploadError(403, "cross-origin request refused");
  }
}


// The rate limiter never sees the raw address: its key is a SHA-256 digest
// over the action and client address.
async function rateKey(_env: UploadEnv, request: Request, kind: string): Promise<string> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  return sha256Hex(`rate:${kind}:${ip}`);
}

async function enforceRate(
  env: UploadEnv,
  limiter: RateLimit | undefined,
  request: Request,
  kind: string,
  message: string,
): Promise<void> {
  if (!limiter) return;
  const key = await rateKey(env, request, kind);
  const outcome = await limiter.limit({ key });
  if (!outcome.success) {
    throw new UploadError(429, message, { "Retry-After": "60" });
  }
}

// ?fresh= skips the shared list cache. It is rate limited on the create
// limiter (10/min per hashed client address) so it cannot be used to turn
// every request into an origin rebuild; denied bypasses just serve the normal
// cache path. Uploads still invalidate the cache, so the uploader sees their
// own run immediately even when a fresh request is denied.
export async function allowFreshBypass(env: UploadEnv, request: Request): Promise<boolean> {
  const limiter = env.RATE_CREATE ?? env.RATE_UPLOAD;
  if (!limiter) return true;
  try {
    const key = await rateKey(env, request, "fresh");
    const outcome = await limiter.limit({ key });
    return outcome.success;
  } catch {
    return false;
  }
}

function editKeyFromRequest(request: Request): string {
  const key = request.headers.get("X-Edit-Key") ?? "";
  if (!/^[0-9a-f]{32}$/.test(key)) {
    throw new UploadError(403, "forbidden");
  }
  return key;
}

export async function authorizeUpload(
  request: Request,
  env: UploadEnv,
  raidId: string,
): Promise<UploadAuth> {
  checkOrigin(request);
  if (!publicUploadsEnabled(env)) {
    throw new UploadError(403, "public uploads are closed");
  }
  await enforceRate(env, env.RATE_UPLOAD, request, "upload", "too many uploads; try again later");

  const record = await getRaidRecord(env.LOGS, raidId);
  if (record) {
    const key = editKeyFromRequest(request);
    if (!record.editKeyHash || !(await editKeyMatches(key, record.editKeyHash))) {
      throw new UploadError(403, "forbidden");
    }
    return { record, isNew: false, editKeyHash: record.editKeyHash, editKey: key };
  }

  const key = editKeyFromRequest(request);
  // An existing raid without a record (legacy helper raid) cannot be claimed
  // or modified; uploads can only create a brand-new raid id.
  const existing = await env.LOGS.list({ prefix: `raids/${raidId}/pulls/`, limit: 1 });
  if (existing.objects.length > 0) {
    throw new UploadError(403, "forbidden");
  }
  await enforceRate(env, env.RATE_CREATE, request, "create", "too many new sessions; try again later");
  return {
    record: null,
    isNew: true,
    editKeyHash: await hashEditKey(key),
    editKey: key,
  };
}

// Loot writes require an existing raid record and its edit key, use the
// normal upload rate limiter, and can never create a raid.
export async function authorizeTrashUpload(
  request: Request,
  env: UploadEnv,
  raidId: string,
): Promise<UploadAuth> {
  checkOrigin(request);
  if (!publicUploadsEnabled(env)) {
    throw new UploadError(403, "public uploads are closed");
  }
  await enforceRate(env, env.RATE_UPLOAD, request, "upload", "too many uploads; try again later");
  const key = editKeyFromRequest(request);
  const record = await getRaidRecord(env.LOGS, raidId);
  if (!record) {
    // A report cannot receive trash before its first boss upload claims it.
    throw new UploadError(409, "report has no boss upload yet");
  }
  if (!record.editKeyHash || !(await editKeyMatches(key, record.editKeyHash))) {
    throw new UploadError(403, "forbidden");
  }
  const existing = await env.LOGS.list({ prefix: `raids/${raidId}/pulls/`, limit: 1 });
  if (existing.objects.length === 0) {
    throw new UploadError(409, "report has no boss upload yet");
  }
  return { record, isNew: false, editKeyHash: record.editKeyHash, editKey: key };
}

export async function authorizeLootEdit(
  request: Request,
  env: UploadEnv,
  raidId: string,
): Promise<UploadAuth> {
  checkOrigin(request);
  if (!publicUploadsEnabled(env)) {
    throw new UploadError(403, "public uploads are closed");
  }
  await enforceRate(env, env.RATE_UPLOAD, request, "upload", "too many uploads; try again later");
  const key = editKeyFromRequest(request);
  const record = await getRaidRecord(env.LOGS, raidId);
  if (!record || !record.editKeyHash || !(await editKeyMatches(key, record.editKeyHash))) {
    throw new UploadError(403, "forbidden");
  }
  return { record, isNew: false, editKeyHash: record.editKeyHash, editKey: key };
}

export async function authorizeHeartbeat(
  request: Request,
  env: UploadEnv,
  raidId: string,
): Promise<RaidRecord> {
  checkOrigin(request);
  if (!publicUploadsEnabled(env)) {
    throw new UploadError(403, "public uploads are closed");
  }
  await enforceRate(env, env.RATE_UPLOAD, request, "heartbeat", "too many heartbeats; try again later");
  const key = editKeyFromRequest(request);
  const record = await getRaidRecord(env.LOGS, raidId);
  if (!record) throw new UploadError(403, "forbidden");
  if (!record.editKeyHash || !(await editKeyMatches(key, record.editKeyHash))) {
    throw new UploadError(403, "forbidden");
  }
  return record;
}

export interface PresenceAuth {
  editKey: string;
  editKeyHash: string;
}

export async function authorizePresenceWrite(
  request: Request,
  env: UploadEnv,
): Promise<PresenceAuth> {
  checkOrigin(request);
  if (!publicUploadsEnabled(env)) {
    throw new UploadError(403, "public uploads are closed");
  }
  await enforceRate(env, env.RATE_UPLOAD, request, "presence", "too many presence updates; try again later");
  const key = editKeyFromRequest(request);
  return { editKey: key, editKeyHash: await hashEditKey(key) };
}

export async function checkPublicCaps(
  env: UploadEnv,
  auth: UploadAuth,
  compressedBytes: number,
): Promise<void> {
  const usage = await anonUsageSummary(env.LOGS);
  const error = anonCapError(usage, compressedBytes, auth.isNew);
  if (error) throw new UploadError(403, error);
}

export async function claimUpload(
  env: UploadEnv,
  raidId: string,
  auth: UploadAuth,
  summary: PullSummary,
): Promise<UploadClaim> {
  if (!auth.isNew && auth.record) {
    return { record: auth.record, created: false };
  }
  if (!auth.editKeyHash) throw new UploadError(500, "internal error");
  const record: RaidRecord = {
    v: 1,
    created: new Date().toISOString(),
    editKeyHash: auth.editKeyHash,
  };
  if (summary.validEncounter) {
    record.anchorKey = anchorKeyFor(summary.startMs, raidId);
    record.anchorStart = summary.startMs;
  }
  const stored = await putRaidRecordIfAbsent(env.LOGS, raidId, record);
  if (stored) return { record: stored, created: true };

  // Conditional write refused: another request created the record first.
  const winner = await getRaidRecord(env.LOGS, raidId);
  if (!winner) throw new UploadError(500, "internal error");
  if (!auth.editKey || !winner.editKeyHash || !(await editKeyMatches(auth.editKey, winner.editKeyHash))) {
    throw new UploadError(403, "forbidden");
  }
  return { record: winner, created: false };
}

async function setRecordAnchor(
  env: UploadEnv,
  raidId: string,
  record: RaidRecord,
  anchorKey: string,
  anchorStart: number,
  onlyIfStillOldKey?: string,
): Promise<RaidRecord | null> {
  let current = record;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!current.etag) {
      const fresh = await getRaidRecord(env.LOGS, raidId);
      if (!fresh) return null;
      current = fresh;
    }
    if (onlyIfStillOldKey !== undefined) {
      if (current.anchorKey !== onlyIfStillOldKey) return null;
      const currentStart = current.anchorStart ?? parseAnchorStart(current.anchorKey ?? "") ?? anchorStart;
      if (currentStart <= anchorStart) return null;
    } else if (current.anchorKey && current.anchorKey !== anchorKey) {
      return current;
    }
    const next: RaidRecord = {
      ...current,
      anchorKey,
      anchorStart,
    };
    delete next.etag;
    const updated = await updateRaidRecord(env.LOGS, raidId, current.etag!, next);
    if (updated) return updated;
    const fresh = await getRaidRecord(env.LOGS, raidId);
    if (!fresh) return null;
    current = fresh;
  }
  return null;
}

async function ensureAnchor(
  env: UploadEnv,
  raidId: string,
  record: RaidRecord,
  summary: PullSummary,
  fingerprint: string,
): Promise<RaidRecord | null> {
  if (!summary.validEncounter) return record;
  const desired: AnchorMeta = {
    raidId,
    startMs: summary.startMs,
    zone: summary.zone,
    fingerprint,
  };

  if (record.anchorKey) {
    const oldStart = record.anchorStart ?? parseAnchorStart(record.anchorKey) ?? summary.startMs;
    const head = await env.LOGS.head(record.anchorKey);
    const headFp = head && head.customMetadata && typeof head.customMetadata.fp === "string"
      ? head.customMetadata.fp
      : fingerprint;
    if (!head) {
      const recoveredAnchor: AnchorMeta = { ...desired, startMs: oldStart };
      await env.LOGS.put(
        record.anchorKey,
        JSON.stringify(recoveredAnchor),
        {
          httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
          customMetadata: anchorMetadata(recoveredAnchor),
          onlyIf: new Headers({ "If-None-Match": "*" }),
        },
      );
      await ensureFingerprintIndex(env.LOGS, headFp, raidId);
    } else {
      // A retry after a partial failure must repair a missing fingerprint index.
      await ensureFingerprintIndex(env.LOGS, headFp, raidId);
    }
    if (summary.startMs < oldStart) {
      const moved = await putAnchorIfAbsent(env.LOGS, desired);
      if (moved.created) {
        const updated = await setRecordAnchor(
          env,
          raidId,
          record,
          moved.key,
          summary.startMs,
          record.anchorKey,
        ).catch(async (err) => {
          await deleteAnchor(env.LOGS, moved.key);
          throw err;
        });
        if (updated && updated.anchorKey === moved.key) {
          await deleteAnchor(env.LOGS, record.anchorKey, head?.customMetadata);
          await putFingerprintIfAbsent(env.LOGS, fingerprint, raidId);
          return updated;
        } else {
          // A refused conditional update must not leave the new anchor behind.
          await deleteAnchor(env.LOGS, moved.key);
        }
      }
    }
    return record;
  }

  const anchor = await putAnchorIfAbsent(env.LOGS, desired);
  await ensureFingerprintIndex(env.LOGS, fingerprint, raidId);
  const updated = await setRecordAnchor(env, raidId, record, anchor.key, summary.startMs);
  return updated ?? { ...record, anchorKey: anchor.key, anchorStart: summary.startMs };
}

export interface UploadRecordsResult {
  anchorKey: string | null;
  anchorStart: number | null;
}

export async function finishUploadRecords(
  env: UploadEnv,
  raidId: string,
  _auth: UploadAuth,
  claim: UploadClaim,
  summary: PullSummary,
  fingerprint: string,
  compressedBytes: number,
): Promise<UploadRecordsResult> {
  await recordAnonUsage(env.LOGS, compressedBytes, claim.created);
  const record = await ensureAnchor(env, raidId, claim.record, summary, fingerprint);
  return {
    anchorKey: record?.anchorKey ?? null,
    anchorStart: record?.anchorStart ?? null,
  };
}

export async function rawFingerprint(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}
