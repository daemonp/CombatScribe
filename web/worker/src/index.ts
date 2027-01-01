import { classIconBytes } from "./icons";
import { fontAsset } from "./fonts";
import { reportHtml } from "./report";
import { homeHtml } from "./home";
import {
  HOME_CSS_PATH,
  HOME_JS_PATH,
  PARSER_WASM_PATH,
  PARSER_WORKER_PATH,
  REPORT_CSS_PATH,
  REPORT_JS_PATH,
} from "./parser-assets";
import {
  MAX_COMPRESSED_BYTES,
  MAX_COMPRESSED_MIB,
  MAX_LOOT_BYTES,
  MAX_LOOT_ITEMS,
} from "./limits";
import {
  cleanMetaText,
  createUploadPrefixScanner,
  fitMetadata,
  LogPrefixError,
  parseTrashUploadHeaders,
  parseUploadPrefix,
  parseUploadSummaryHeaders,
  pullMetadata,
  UploadHeaderError,
  validateTrashPrefix,
} from "./logmeta";
import type { PullSummary, TrashUploadHeaders, UploadSummaryHeaders } from "./logmeta";
import {
  checkFingerprint,
  deleteRaidRecord,
  getRaidRecord,
  listRaidPulls,
  listSessions,
  publicUploadsEnabled,
  putHeartbeat,
  putLiveHeartbeat,
  putRoster,
  recordAnonUsage,
  refreshRaidSummary,
} from "./sessions";
import {
  parseRosterHeader,
  rosterMetadataValue,
} from "./roster";
import {
  SHARED_CACHE_TTL_SECONDS,
  defaultSharedCache,
  invalidateSharedCache,
  withSharedCache,
  type SharedCachePurger,
} from "./cache";
import {
  allowFreshBypass,
  authorizeHeartbeat,
  authorizeLootEdit,
  authorizePresenceWrite,
  authorizeTrashUpload,
  authorizeUpload,
  checkPublicCaps,
  claimUpload,
  finishUploadRecords,
  UploadError,
} from "./upload";
import {
  PRESENCE_BODY_MAX_BYTES,
  PRESENCE_EXPIRE_MS,
  PRESENCE_ID_RE,
  PRESENCE_MAX_ACTIVE,
  PresenceValidationError,
  buildPresenceMeta,
  deletePresenceMeta,
  headPresence,
  listPresenceEntries,
  markPresenceUploaded,
  presenceIsActive,
  presenceVisibleKey,
  putPresenceMeta,
  validatePresenceBody,
} from "./presence";
import { editKeyMatches } from "./identity";
import {
  LootValidationError,
  mergeLootDocuments,
  serializeLootDocument,
  validateLootDocument,
  type LootDocument,
} from "./loot";

export interface Env {
  LOGS: R2Bucket;
  PUBLIC_UPLOADS?: string;
  RATE_CREATE?: RateLimit;
  RATE_UPLOAD?: RateLimit;
}

const RAID_ID_RE = /^[0-9a-f]{32}$/;
const PULL_RE = /^[1-9][0-9]{0,2}$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

function baseHeaders(contentType: string): Headers {
  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  return headers;
}

function json(status: number, body: unknown, extra?: Record<string, string>): Response {
  const headers = baseHeaders("application/json; charset=utf-8");
  if (extra) {
    for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function errorJson(status: number, message: string, extra?: Record<string, string>): Response {
  return json(status, { error: message }, extra);
}

function methodNotAllowed(allow: string): Response {
  return errorJson(405, "method not allowed", { Allow: allow });
}

// ---------------------------------------------------------------------------
// Request body and gzip helpers
// ---------------------------------------------------------------------------

async function readBodyCapped(request: Request, max: number, limitMessage = `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const declared = request.headers.get("Content-Length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) <= max) {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > max) throw new HttpError(413, limitMessage);
    return buf;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let over = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > max) {
        over = true;
        // Keep draining the request to end so the client can receive the 413
        // cleanly instead of seeing a reset socket; nothing over the cap is kept.
        chunks.length = 0;
        continue;
      }
      if (!over) chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released or cancelled
    }
  }
  if (over) throw new HttpError(413, limitMessage);
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

function padPull(n: number): string {
  return String(n).padStart(3, "0");
}

function rawKey(raidId: string, n: number): string {
  return `raids/${raidId}/pulls/${padPull(n)}.txt.gz`;
}

function trashKey(raidId: string, n: number): string {
  return `raids/${raidId}/trash/${padPull(n)}.txt.gz`;
}

function trashMetadata(headers: TrashUploadHeaders, rosterMeta: string): Record<string, string> {
  const meta: Record<string, string> = {
    v: "1",
    start: String(headers.startMs),
    end: String(headers.endMs),
    map: String(headers.mapId),
    fp: headers.fingerprint,
  };
  if (rosterMeta.length > 0) meta.r = rosterMeta;
  return fitMetadata(meta);
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function uploadSummaryFromPrefix(
  prefix: PullSummary,
  uploader: UploadSummaryHeaders,
): { summary: PullSummary; fingerprint: string } {
  if (!prefix.hasStart || !prefix.validEncounter) {
    throw new HttpError(400, "pull must contain an ENCOUNTER_START with a boss name and timestamp");
  }
  return {
    summary: {
      zone: prefix.zone,
      boss: prefix.boss,
      result: uploader.result,
      startMs: prefix.startMs,
      durationMs: uploader.durationMs,
      hasStart: true,
      hasEnd: uploader.hasEnd,
      validEncounter: true,
      summaryComplete: true,
    },
    fingerprint: uploader.fingerprint,
  };
}

async function storeBufferedUpload(
  env: Env,
  raidId: string,
  n: number,
  auth: Awaited<ReturnType<typeof authorizeUpload>>,
  prefix: PullSummary,
  uploader: UploadSummaryHeaders,
  rosterMeta: string,
  compressed: Uint8Array,
  purger?: SharedCachePurger | null,
  presenceId?: string | null,
  presenceKey?: string | null,
): Promise<Response> {
  const { summary, fingerprint } = uploadSummaryFromPrefix(prefix, uploader);
  await checkPublicCaps(env, auth, compressed.length);
  const claim = await claimUpload(env, raidId, auth, summary);
  let stored: R2Object | null;
  try {
    stored = await env.LOGS.put(rawKey(raidId, n), compressed, {
      httpMetadata: { contentType: "application/gzip", cacheControl: "no-store" },
      customMetadata: pullMetadata(summary, fingerprint),
    });
  } catch (err) {
    if (claim.created) await deleteRaidRecord(env.LOGS, raidId).catch(() => undefined);
    throw err;
  }
  const records = await finishUploadRecords(env, raidId, auth, claim, summary, fingerprint, compressed.length);
  await putRoster(env.LOGS, raidId, n, rosterMeta).catch(() => undefined);
  await refreshRaidSummary(env.LOGS, raidId, records.anchorKey).catch(() => false);
  if (presenceId && auth.editKeyHash) {
    await markPresenceUploaded(env.LOGS, presenceId, raidId, auth.editKeyHash, presenceKey ?? null, Date.now()).catch(() => false);
  }
  await invalidateSharedCache(defaultSharedCache(), raidId, purger);
  return json(201, {
    ok: true,
    pull: n,
    size: stored?.size ?? compressed.length,
    etag: stored?.httpEtag ?? null,
  });
}

async function handlePutKnownLength(
  request: Request,
  env: Env,
  raidId: string,
  n: number,
  auth: Awaited<ReturnType<typeof authorizeUpload>>,
  uploader: UploadSummaryHeaders,
  rosterMeta: string,
  totalLen: number,
  purger?: SharedCachePurger | null,
  presenceId?: string | null,
  presenceKey?: string | null,
): Promise<Response> {
  if (totalLen === 0) throw new HttpError(400, "request body is empty");
  if (!request.body) throw new HttpError(400, "request body is empty");
  // Validate only the prefix from a tee branch; the original request body
  // stays untouched and streams directly into R2 with its known length.
  let validation: Request;
  try {
    validation = request.clone();
  } catch {
    throw new HttpError(400, "request body could not be read");
  }
  const reader = validation.body ? validation.body.getReader() : null;
  if (!reader) throw new HttpError(400, "request body is empty");
  const scanner = createUploadPrefixScanner();
  let prefix: PullSummary;
  try {
    let found = false;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (!chunk || chunk.byteLength === 0) continue;
      if (await scanner.push(chunk)) {
        found = true;
        break;
      }
    }
    if (found) {
      prefix = scanner.result();
    } else {
      await scanner.finish();
      prefix = scanner.result();
    }
    await scanner.release();
  } catch (err) {
    await scanner.release().catch(() => undefined);
    await reader.cancel().catch(() => undefined);
    if (err instanceof HttpError || err instanceof LogPrefixError) throw err;
    throw new HttpError(400, "request body could not be read");
  }
  if (!prefix.hasStart || !prefix.validEncounter) {
    await reader.cancel().catch(() => undefined);
  } else {
    await reader.cancel().catch(() => undefined);
  }
  const { summary, fingerprint } = uploadSummaryFromPrefix(prefix, uploader);
  let claim;
  try {
    await checkPublicCaps(env, auth, totalLen);
    claim = await claimUpload(env, raidId, auth, summary);
  } catch (err) {
    await request.body.cancel().catch(() => undefined);
    throw err;
  }
  let stored: R2Object;
  try {
    const body = request.body;
    if (!body) throw new Error("missing body");
    stored = await env.LOGS.put(rawKey(raidId, n), body, {
      httpMetadata: { contentType: "application/gzip", cacheControl: "no-store" },
      customMetadata: pullMetadata(summary, fingerprint),
    });
  } catch (err) {
    if (claim.created) await deleteRaidRecord(env.LOGS, raidId).catch(() => undefined);
    if (err instanceof HttpError || err instanceof LogPrefixError) throw err;
    throw new HttpError(400, "request body could not be stored");
  }
  const storedSize = stored.size ?? totalLen;
  const records = await finishUploadRecords(env, raidId, auth, claim, summary, fingerprint, storedSize);
  await putRoster(env.LOGS, raidId, n, rosterMeta).catch(() => undefined);
  await refreshRaidSummary(env.LOGS, raidId, records.anchorKey).catch(() => false);
  if (presenceId && auth.editKeyHash) {
    await markPresenceUploaded(env.LOGS, presenceId, raidId, auth.editKeyHash, presenceKey ?? null, Date.now()).catch(() => false);
  }
  await invalidateSharedCache(defaultSharedCache(), raidId, purger);
  return json(201, {
    ok: true,
    pull: n,
    size: storedSize,
    etag: stored.httpEtag ?? null,
  });
}

async function handlePut(
  request: Request,
  env: Env,
  raidId: string,
  n: number,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const auth = await authorizeUpload(request, env, raidId);
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > MAX_COMPRESSED_BYTES) {
    throw new HttpError(413, `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`);
  }
  const parsedUploader = parseUploadSummaryHeaders(request.headers);
  if (parsedUploader === null) {
    throw new HttpError(400, "uploads require pull summary headers");
  }
  const uploader: UploadSummaryHeaders = parsedUploader;
  const rosterMeta = rosterMetadataValue(parseRosterHeader(request.headers.get("X-Pull-Roster")));
  const presenceRaw = request.headers.get("X-Presence-Id");
  const presenceId = presenceRaw !== null && PRESENCE_ID_RE.test(presenceRaw) ? presenceRaw : null;
  const presenceKeyRaw = request.headers.get("X-Presence-Key");
  const presenceKey = presenceId !== null && presenceKeyRaw !== null && /^[0-9a-f]{32}$/.test(presenceKeyRaw)
    ? presenceKeyRaw
    : null;
  if (declared !== null && /^[0-9]+$/.test(declared)) {
    const totalLen = Number(declared);
    if (!Number.isSafeInteger(totalLen)) {
      throw new HttpError(413, `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`);
    }
    if (totalLen > MAX_COMPRESSED_BYTES) {
      throw new HttpError(413, `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`);
    }
    return handlePutKnownLength(request, env, raidId, n, auth, uploader, rosterMeta, totalLen, purger, presenceId, presenceKey);
  }
  // Chunked request body (no Content-Length): R2 streams require a known
  // length, so buffer this bounded fallback path.
  const compressed = await readBodyCapped(request, MAX_COMPRESSED_BYTES);
  if (compressed.length === 0) throw new HttpError(400, "request body is empty");
  const prefix = await parseUploadPrefix(compressed);
  return storeBufferedUpload(env, raidId, n, auth, prefix, uploader, rosterMeta, compressed, purger, presenceId, presenceKey);
}

async function handlePutTrash(
  request: Request,
  env: Env,
  raidId: string,
  n: number,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const auth = await authorizeTrashUpload(request, env, raidId);
  const declared = request.headers.get("Content-Length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_COMPRESSED_BYTES) {
    throw new HttpError(413, `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`);
  }
  const headers = parseTrashUploadHeaders(request.headers);
  const rosterMeta = rosterMetadataValue(parseRosterHeader(request.headers.get("X-Pull-Roster")));
  const compressed = await readBodyCapped(request, MAX_COMPRESSED_BYTES);
  if (compressed.length === 0) throw new HttpError(400, "request body is empty");
  await validateTrashPrefix(compressed);
  const key = trashKey(raidId, n);
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await env.LOGS.head(key);
    if (existing) {
      const existingFp = existing.customMetadata?.fp ?? "";
      if (existingFp === headers.fingerprint) {
        return json(200, {
          ok: true,
          trash: n,
          size: existing.size,
          etag: existing.httpEtag ?? null,
        });
      }
      throw new HttpError(409, "trash slot already exists with a different fingerprint");
    }
    await checkPublicCaps(env, auth, compressed.length);
    let stored: R2Object | null = null;
    try {
      stored = await env.LOGS.put(key, compressed, {
        httpMetadata: { contentType: "application/gzip", cacheControl: "no-store" },
        customMetadata: trashMetadata(headers, rosterMeta),
        onlyIf: new Headers({ "If-None-Match": "*" }),
      });
    } catch {
      stored = null;
    }
    if (stored) {
      await recordAnonUsage(env.LOGS, stored.size ?? compressed.length, false).catch(() => undefined);
      await invalidateSharedCache(defaultSharedCache(), raidId, purger);
      return json(200, {
        ok: true,
        trash: n,
        size: stored.size ?? compressed.length,
        etag: stored.httpEtag ?? null,
      });
    }
  }
  throw new HttpError(503, "trash could not be stored; try again");
}

async function handleGetTrashRaw(
  request: Request,
  env: Env,
  raidId: string,
  n: number,
): Promise<Response> {
  const obj = await env.LOGS.get(trashKey(raidId, n));
  if (!obj) throw new HttpError(404, "trash not found");
  const httpEtag = obj.httpEtag || `"${obj.etag}"`;
  const headers = rawHeaders(httpEtag);
  const inm = request.headers.get("If-None-Match");
  if (inm !== null && rawEtagMatches(inm, httpEtag, obj.etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Disposition", `attachment; filename="trash-${n}.txt.gz"`);
  headers.set("Content-Length", String(obj.size));
  if (!obj.body) throw new HttpError(404, "trash not found");
  return new Response(obj.body as unknown as BodyInit, {
    status: 200,
    headers,
    encodeBody: "manual",
  } as ResponseInit);
}

function metadataNumber(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 20) return null;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export async function handleList(env: Env, raidId: string): Promise<Response> {
  return json(200, await listRaidPulls(env.LOGS, raidId));
}

function rawEtagMatches(header: string, httpEtag: string, etag: string): boolean {
  const normalize = (tag: string): string => {
    let t = tag.trim();
    if (t.startsWith("W/")) t = t.slice(2).trim();
    if (t.startsWith('"') && t.endsWith('"')) t = t.slice(1, -1);
    return t;
  };
  const wanted = new Set([normalize(httpEtag), normalize(etag)]);
  for (const part of header.split(",")) {
    const tag = part.trim();
    if (tag === "*") return true;
    if (wanted.has(normalize(tag))) return true;
  }
  return false;
}

function rawHeaders(etag: string): Headers {
  const headers = new Headers();
  headers.set("Content-Type", "application/gzip");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Disposition", 'attachment; filename="pull.txt.gz"');
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("ETag", etag);
  return headers;
}

async function handleGetRaw(
  request: Request,
  env: Env,
  raidId: string,
  n: number,
): Promise<Response> {
  const obj = await env.LOGS.get(rawKey(raidId, n));
  if (!obj) throw new HttpError(404, "pull not found");
  const httpEtag = obj.httpEtag || `"${obj.etag}"`;
  const headers = rawHeaders(httpEtag);
  const inm = request.headers.get("If-None-Match");
  if (inm !== null && rawEtagMatches(inm, httpEtag, obj.etag)) {
    return new Response(null, { status: 304, headers });
  }
  const disposition = `attachment; filename="pull-${n}.txt.gz"`;
  headers.set("Content-Disposition", disposition);
  headers.set("Content-Length", String(obj.size));
  if (!obj.body) throw new HttpError(404, "pull not found");
  // Stored bytes are already gzip; hand them through unchanged and make sure
  // the runtime does not transparently re-encode the response body.
  return new Response(obj.body as unknown as BodyInit, {
    status: 200,
    headers,
    encodeBody: "manual",
  } as ResponseInit);
}

function lootObjectKey(raidId: string): string {
  return `raids/${raidId}/loot.json`;
}

async function handleGetLoot(env: Env, raidId: string): Promise<Response> {
  const obj = await env.LOGS.get(lootObjectKey(raidId));
  if (!obj) throw new HttpError(404, "loot not found");
  const headers = baseHeaders("application/json; charset=utf-8");
  return new Response(obj.body as unknown as BodyInit, { status: 200, headers });
}

async function handlePutLoot(
  request: Request,
  env: Env,
  raidId: string,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const auth = await authorizeLootEdit(request, env, raidId);
  const declared = request.headers.get("Content-Length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_LOOT_BYTES) {
    throw new HttpError(413, "loot upload exceeds 256 KiB limit");
  }
  const bytes = await readBodyCapped(request, MAX_LOOT_BYTES, "loot upload exceeds 256 KiB limit");
  if (bytes.length === 0) throw new HttpError(400, "loot body is empty");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "loot body is not valid UTF-8");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "loot body is not valid JSON");
  }
  let incoming: LootDocument;
  try {
    incoming = validateLootDocument(raw, MAX_LOOT_ITEMS);
  } catch (err) {
    if (err instanceof LootValidationError) throw new HttpError(400, err.message);
    throw err;
  }
  await checkPublicCaps(env, auth, bytes.length);
  const key = lootObjectKey(raidId);
  for (let attempt = 0; attempt < 6; attempt++) {
    const existingObj = await env.LOGS.get(key);
    let existing: LootDocument | null = null;
    let existingText: string | null = null;
    if (existingObj) {
      try {
        existingText = await existingObj.text();
        existing = validateLootDocument(JSON.parse(existingText), MAX_LOOT_ITEMS);
      } catch {
        existing = null;
        existingText = null;
      }
    }
    const merged = mergeLootDocuments(existing, incoming);
    const out = serializeLootDocument(merged);
    const outBytes = new TextEncoder().encode(out);
    if (outBytes.length > MAX_LOOT_BYTES) {
      throw new HttpError(413, "loot upload exceeds 256 KiB limit");
    }
    if (existingObj && existingText === out) {
      return json(200, { ok: true, items: merged.items.length, size: outBytes.length, changed: false });
    }
    await checkPublicCaps(env, auth, outBytes.length);
    let stored: R2Object | null;
    try {
      stored = await env.LOGS.put(key, out, {
        httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
        customMetadata: { v: "1" },
        ...(existingObj
          ? { onlyIf: { etagMatches: existingObj.etag } }
          : { onlyIf: new Headers({ "If-None-Match": "*" }) }),
      });
    } catch {
      stored = null;
    }
    if (stored) {
      await recordAnonUsage(env.LOGS, outBytes.length, false).catch(() => undefined);
      await invalidateSharedCache(defaultSharedCache(), raidId, purger);
      return json(200, { ok: true, items: merged.items.length, size: outBytes.length, changed: true });
    }
  }
  throw new HttpError(503, "loot could not be stored; try again");
}

const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#202225"/><path d="M32 7 55 16v17c0 13-9 21-23 24C18 54 9 46 9 33V16z" fill="#26324b" stroke="#5a82ff" stroke-width="3"/><path d="M42 24c-2-4-6-6-10-6-7 0-13 5-13 14s6 14 13 14c5 0 9-2 11-6" fill="none" stroke="#f2bf33" stroke-width="5" stroke-linecap="round"/></svg>';

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function handleFavicon(): Response {
  const headers = baseHeaders("image/svg+xml");
  headers.set("Cache-Control", "public, max-age=86400, immutable");
  return new Response(FAVICON_SVG, { status: 200, headers });
}

function handleClassIcon(name: string): Response {
  const bytes = classIconBytes(name);
  if (!bytes) throw new HttpError(404, "not found");
  const headers = baseHeaders("image/png");
  headers.set("Cache-Control", "public, max-age=86400, immutable");
  return new Response(bytes as unknown as BodyInit, { status: 200, headers });
}

function handleFont(name: string): Response {
  const asset = fontAsset(name);
  if (!asset) throw new HttpError(404, "not found");
  const headers = baseHeaders(asset.contentType);
  headers.set("Cache-Control", asset.cacheControl);
  return new Response(asset.bytes as unknown as BodyInit, { status: 200, headers });
}

function handleHome(): Response {
  const headers = baseHeaders("text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  return new Response(homeHtml(), { status: 200, headers });
}

function handleReport(_raidId: string): Response {
  const headers = baseHeaders("text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  return new Response(reportHtml(), { status: 200, headers });
}

// A stale tab or a page loaded across a deploy may ask for an older hashed
// asset. The current version's asset is served instead of a 404.
function currentAssetFor(path: string): string | null {
  let m = /^\/assets\/scribe_parser\.[0-9a-f]{8,64}\.wasm$/.exec(path);
  if (m) return PARSER_WASM_PATH;
  m = /^\/assets\/parse_worker\.[0-9a-f]{8,64}\.js$/.exec(path);
  if (m) return PARSER_WORKER_PATH;
  m = /^\/assets\/report\.[0-9a-f]{8,64}\.js$/.exec(path);
  if (m) return REPORT_JS_PATH;
  m = /^\/assets\/report\.[0-9a-f]{8,64}\.css$/.exec(path);
  if (m) return REPORT_CSS_PATH;
  m = /^\/assets\/home\.[0-9a-f]{8,64}\.js$/.exec(path);
  if (m) return HOME_JS_PATH;
  m = /^\/assets\/home\.[0-9a-f]{8,64}\.css$/.exec(path);
  if (m) return HOME_CSS_PATH;
  return null;
}

function handleAssetFallback(request: Request, url: URL, current: string): Response {
  if (current === url.pathname) return errorJson(404, "not found");
  const target = new URL(current, url);
  if (request.method !== "GET") return methodNotAllowed("GET");
  const headers = baseHeaders("text/plain; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Location", target.toString());
  return new Response(null, { status: 302, headers });
}

function parseRaidId(raw: string): string {
  if (!RAID_ID_RE.test(raw)) {
    throw new HttpError(400, "raid id must be 32 lowercase hex characters");
  }
  return raw;
}

function parsePullNumber(raw: string): number {
  if (!PULL_RE.test(raw)) {
    throw new HttpError(400, "pull number must be an integer from 1 to 999");
  }
  return Number(raw);
}


async function readTinyBody(request: Request, max: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, "heartbeat body is too large");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function handleHeartbeat(
  request: Request,
  env: Env,
  raidId: string,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const record = await authorizeHeartbeat(request, env, raidId);
  const bytes = await readTinyBody(request, 64);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "invalid heartbeat body");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid heartbeat body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid heartbeat body");
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== "state") {
    throw new HttpError(400, "invalid heartbeat body");
  }
  const state = (parsed as Record<string, unknown>).state;
  if (state !== "live" && state !== "ended") {
    throw new HttpError(400, "invalid heartbeat body");
  }
  const ended = state === "ended";
  const at = await putHeartbeat(env.LOGS, raidId, ended);
  if (record.anchorKey) {
    await putLiveHeartbeat(env.LOGS, record.anchorKey, raidId, ended, at);
  }
  await invalidateSharedCache(defaultSharedCache(), raidId, purger);
  return json(200, { ok: true, state, serverNow: at });
}

function parsePresenceId(raw: string): string {
  if (!PRESENCE_ID_RE.test(raw)) {
    throw new HttpError(400, "presence id must be 32 lowercase hex characters");
  }
  return raw;
}

async function handlePutPresence(
  request: Request,
  env: Env,
  presenceId: string,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const auth = await authorizePresenceWrite(request, env);
  if (request.headers.get("Content-Length") !== null) {
    const declared = request.headers.get("Content-Length");
    if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > PRESENCE_BODY_MAX_BYTES) {
      throw new HttpError(413, "presence body is too large");
    }
  }
  const bytes = await readBodyCapped(request, PRESENCE_BODY_MAX_BYTES, "presence body is too large");
  if (bytes.length === 0) throw new HttpError(400, "presence body is empty");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "presence body is not valid UTF-8");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "presence body is not valid JSON");
  }
  let input;
  try {
    input = validatePresenceBody(raw);
  } catch (err) {
    if (err instanceof PresenceValidationError) throw new HttpError(400, err.message);
    throw err;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const now = Date.now();
    const current = await headPresence(env.LOGS, presenceId);
    if (current) {
      if (!(await editKeyMatches(auth.editKey, current.meta.editKeyHash))) {
        throw new HttpError(403, "forbidden");
      }
      if (current.meta.uploaded && current.meta.raid !== input.raid) {
        throw new HttpError(403, "forbidden");
      }
    }
    const record = await getRaidRecord(env.LOGS, input.raid);
    if (record) {
      if (!record.editKeyHash || !(await editKeyMatches(auth.editKey, record.editKeyHash))) {
        throw new HttpError(403, "forbidden");
      }
    } else if (input.uploaded) {
      throw new HttpError(403, "forbidden");
    }
    if (!current) {
      const entries = await listPresenceEntries(env.LOGS);
      let active = 0;
      const expired: string[] = [];
      for (const entry of entries) {
        if (presenceIsActive(entry.meta, now)) active++;
        else expired.push(entry.meta.presenceId);
      }
      if (active >= PRESENCE_MAX_ACTIVE) {
        throw new HttpError(403, "live placeholder limit reached");
      }
      for (const id of expired.slice(0, 8)) {
        await deletePresenceMeta(env.LOGS, id).catch(() => undefined);
      }
    }
    const meta = buildPresenceMeta(
      presenceId,
      input,
      current ? current.meta : null,
      auth.editKeyHash,
      now,
    );
    const stored = await putPresenceMeta(env.LOGS, meta, current ? current.etag : null).catch(() => null);
    if (!stored) continue;
    const changed = !current || presenceVisibleKey(current.meta) !== presenceVisibleKey(meta);
    if (changed) await invalidateSharedCache(defaultSharedCache(), meta.raid, purger);
    return json(200, {
      ok: true,
      presenceId,
      serverNow: now,
      expiresAt: now + PRESENCE_EXPIRE_MS,
    });
  }
  throw new HttpError(503, "presence could not be stored; try again");
}

async function handleDeletePresence(
  request: Request,
  env: Env,
  presenceId: string,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const auth = await authorizePresenceWrite(request, env);
  const current = await headPresence(env.LOGS, presenceId);
  if (!current) {
    return json(200, { ok: true, presenceId, cleared: false, serverNow: Date.now() });
  }
  if (!(await editKeyMatches(auth.editKey, current.meta.editKeyHash))) {
    throw new HttpError(403, "forbidden");
  }
  await deletePresenceMeta(env.LOGS, presenceId);
  await invalidateSharedCache(defaultSharedCache(), current.meta.raid, purger);
  return json(200, { ok: true, presenceId, cleared: true, serverNow: Date.now() });
}

async function serveSharedList(
  request: Request,
  env: Env,
  purger: SharedCachePurger | null | undefined,
  compute: () => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  const wantsFresh = url.searchParams.has("fresh");
  const freshAllowed = wantsFresh ? await allowFreshBypass(env, request) : false;
  const response = await withSharedCache(
    request,
    defaultSharedCache(),
    compute,
    SHARED_CACHE_TTL_SECONDS,
    wantsFresh ? freshAllowed : true,
  );
  if (wantsFresh && !freshAllowed) {
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Fresh-Bypass", "limited");
    return new Response(response.body, { status: response.status, headers });
  }
  return response;
}

async function route(
  request: Request,
  env: Env,
  purger?: SharedCachePurger | null,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  let m: RegExpExecArray | null;

  if ((m = /^\/api\/presence\/([^/]+)$/.exec(path))) {
    const presenceId = parsePresenceId(m[1]);
    if (request.method === "PUT") return handlePutPresence(request, env, presenceId, purger);
    if (request.method === "DELETE") return handleDeletePresence(request, env, presenceId, purger);
    return methodNotAllowed("PUT, DELETE");
  }

  if ((m = /^\/api\/raids\/([^/]+)\/loot$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    if (request.method === "GET") return handleGetLoot(env, raidId);
    if (request.method === "PUT") return handlePutLoot(request, env, raidId, purger);
    return methodNotAllowed("GET, PUT");
  }

  if ((m = /^\/api\/raids\/([^/]+)\/heartbeat$/.exec(path))) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const raidId = parseRaidId(m[1]);
    return handleHeartbeat(request, env, raidId, purger);
  }

  if ((m = /^\/api\/raids\/([^/]+)\/trash\/([^/]+)\/raw$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    const n = parsePullNumber(m[2]);
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleGetTrashRaw(request, env, raidId, n);
  }

  if ((m = /^\/api\/raids\/([^/]+)\/trash\/([^/]+)$/.exec(path))) {
    if (request.method === "PUT") {
      const raidId = parseRaidId(m[1]);
      const n = parsePullNumber(m[2]);
      return handlePutTrash(request, env, raidId, n, purger);
    }
    const raidId = parseRaidId(m[1]);
    parsePullNumber(m[2]);
    void raidId;
    return methodNotAllowed("PUT");
  }

  if ((m = /^\/api\/raids\/([^/]+)\/pulls\/([^/]+)\/raw$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    const n = parsePullNumber(m[2]);
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleGetRaw(request, env, raidId, n);
  }

  if ((m = /^\/api\/raids\/([^/]+)\/pulls\/([^/]+)$/.exec(path))) {
    if (request.method === "PUT") {
      const raidId = parseRaidId(m[1]);
      const n = parsePullNumber(m[2]);
      return handlePut(request, env, raidId, n, purger);
    }
    const raidId = parseRaidId(m[1]);
    parsePullNumber(m[2]);
    void raidId;
    return methodNotAllowed("PUT");
  }

  if ((m = /^\/api\/raids\/([^/]+)$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    if (request.method !== "GET") return methodNotAllowed("GET");
    return serveSharedList(request, env, purger, () => handleList(env, raidId));
  }

  if (path === "/api/config") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return json(200, { uploadsOpen: publicUploadsEnabled(env) });
  }

  if (path === "/api/sessions") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    const computePage = async () => {
      const page = await listSessions(
        env.LOGS,
        cursor && cursor.length > 0 ? cursor : undefined,
        Number.isFinite(limit) ? limit : undefined,
      );
      return json(200, page);
    };
    // Only the canonical first page shares an entry: paged/cursor responses
    // have their own URLs and cannot be invalidated by the bare list key.
    if (cursor === undefined && rawLimit === null) {
      return serveSharedList(request, env, purger, computePage);
    }
    return computePage();
  }

  if (path === "/api/sessions/check") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const fp = url.searchParams.get("fp") ?? "";
    if (!/^[0-9a-f]{64}$/.test(fp)) {
      throw new HttpError(400, "fingerprint must be 64 lowercase hex characters");
    }
    return json(200, await checkFingerprint(env.LOGS, fp));
  }

  if (path === "/") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleHome();
  }

  if (path === "/favicon.svg") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleFavicon();
  }

  if ((m = /^\/assets\/class-icons\/([a-z]+)\.png$/.exec(path))) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleClassIcon(m[1]);
  }

  if ((m = /^\/assets\/fonts\/(openmono-regular\.woff2|openmono-bold\.woff2|openmono-cond\.woff2|OpenMono-OFL)$/.exec(path))) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleFont(m[1]);
  }

  if ((m = /^\/r\/([^/]+)$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleReport(raidId);
  }

  const fallbackAsset = currentAssetFor(path);
  if (fallbackAsset) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleAssetFallback(request, url, fallbackAsset);
  }

  return errorJson(404, "not found");
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
        const headers = baseHeaders("text/plain; charset=utf-8");
        headers.set("Location", "https://" + url.host + url.pathname + url.search);
        return new Response(null, { status: 308, headers });
      }
      return await route(request, env, ctx && ctx.cache ? ctx.cache : null);
    } catch (err) {
      if (err instanceof HttpError) {
        return errorJson(err.status, err.message, err.headers);
      }
      if (err instanceof UploadError) {
        return errorJson(err.status, err.message, err.headers);
      }
      if (err instanceof UploadHeaderError || err instanceof LogPrefixError) {
        return errorJson(err.status, err.message);
      }
      return errorJson(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;
