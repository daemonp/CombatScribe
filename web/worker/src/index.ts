import parserModule from "../../parser/out/scribe_parser.wasm";
import { classIconBytes } from "./icons";
import { fontAsset } from "./fonts";
import { reportHtml } from "./report";
import { homeHtml } from "./home";
import { getIdentity } from "./identity";
import {
  MAX_COMPRESSED_BYTES,
  MAX_COMPRESSED_MIB,
  MAX_DECOMPRESSED_BYTES,
  MAX_DECOMPRESSED_MIB,
} from "./limits";
import { LogSummaryStream } from "./logmeta";
import { pullMetadata } from "./logmeta";
import { checkFingerprint, listSessions, publicUploadsEnabled } from "./sessions";
import {
  authorizeUpload,
  checkPublicCaps,
  claimUpload,
  finishUploadRecords,
  UploadError,
} from "./upload";

export interface Env {
  LOGS: R2Bucket;
  INGEST_TOKEN: string;
  PUBLIC_UPLOADS?: string;
  RATE_CREATE?: RateLimit;
  RATE_UPLOAD?: RateLimit;
}

// Bump when the wrapper or parser output changes; part of every parsed cache key.
const PARSER_VERSION = "scribe-a8034e6-pull-json-4";

const EVENT_CHUNK_MAX = 256 * 1024;
const EVENT_CACHE_VERSION = 1;
const EVENT_LINE_TYPES = [
  "damage",
  "healing",
  "death",
  "resurrect",
  "dispel",
  "interrupt",
  "aura_gain",
  "aura_fade",
] as const;
const DEATH_LINE_TYPES = [
  "damage",
  "healing",
  "death",
  "resurrect",
  "dispel",
  "interrupt",
] as const;

const RAID_ID_RE = /^[0-9a-f]{32}$/;
const PULL_RE = /^[1-9][0-9]{0,2}$/;
const INITIAL_OUT_CAP = 256 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

interface ParserExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  scribe_parse_json: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  scribe_stream_begin: () => bigint;
  scribe_stream_feed: (handle: bigint, inPtr: number, inLen: number) => number;
  scribe_stream_finish: (handle: bigint, outPtr: number, outLen: number) => number;
  scribe_stream_finish_detail: (
    handle: bigint,
    playerPtr: number,
    playerLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  scribe_stream_finish_timeline: (handle: bigint, outPtr: number, outLen: number) => number;
  scribe_stream_finish_auras: (handle: bigint, outPtr: number, outLen: number) => number;
  scribe_stream_prepare_events: (handle: bigint) => number;
  scribe_events_next: (
    handle: bigint,
    outPtr: number,
    outLen: number,
    maxEvents: number,
  ) => number;
  scribe_stream_free: (handle: bigint) => void;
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

async function readBodyCapped(request: Request, max: number): Promise<Uint8Array> {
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
        throw new HttpError(413, `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released or cancelled
    }
  }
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

class Utf8StreamValidator {
  ok = true;
  private need = 0;
  private lo = 0x80;
  private hi = 0xbf;

  push(b: Uint8Array): void {
    if (!this.ok) return;
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (this.need === 0) {
        if (c < 0x80) continue;
        if (c >= 0xc2 && c <= 0xdf) {
          this.need = 1;
          this.lo = 0x80;
          this.hi = 0xbf;
        } else if (c === 0xe0) {
          this.need = 2;
          this.lo = 0xa0;
          this.hi = 0xbf;
        } else if (c >= 0xe1 && c <= 0xec) {
          this.need = 2;
          this.lo = 0x80;
          this.hi = 0xbf;
        } else if (c === 0xed) {
          this.need = 2;
          this.lo = 0x80;
          this.hi = 0x9f;
        } else if (c >= 0xee && c <= 0xef) {
          this.need = 2;
          this.lo = 0x80;
          this.hi = 0xbf;
        } else if (c === 0xf0) {
          this.need = 3;
          this.lo = 0x90;
          this.hi = 0xbf;
        } else if (c >= 0xf1 && c <= 0xf3) {
          this.need = 3;
          this.lo = 0x80;
          this.hi = 0xbf;
        } else if (c === 0xf4) {
          this.need = 3;
          this.lo = 0x80;
          this.hi = 0x8f;
        } else {
          this.ok = false;
          return;
        }
      } else {
        if (c < this.lo || c > this.hi) {
          this.ok = false;
          return;
        }
        this.need -= 1;
        this.lo = 0x80;
        this.hi = 0xbf;
      }
    }
  }

  finish(): boolean {
    if (this.need !== 0) this.ok = false;
    return this.ok;
  }
}

// Same check as the parser's is_modern_log, applied to the first non-empty
// line streamed a byte at a time: the line's first token (before space/tab/newline)
// must be M/D/YYYY and the year part all digits. Does not buffer the line.
class ForeverLogStreamValidator {
  private inToken = false;
  private pendingCr = 0;
  private slashes = 0;
  private partLen = 0;
  private invalid = false;
  private decided = false;
  private result = false;

  private feedToken(c: number): void {
    if (c === 0x2f) {
      if (this.partLen === 0) this.invalid = true;
      this.slashes += 1;
      this.partLen = 0;
    } else {
      this.partLen += 1;
      if (this.slashes === 2 && (c < 0x30 || c > 0x39)) this.invalid = true;
    }
  }

  private flushCr(): void {
    while (this.pendingCr > 0) {
      this.feedToken(0x0d);
      this.pendingCr -= 1;
    }
  }

  private finishToken(): void {
    if (this.partLen === 0) this.invalid = true;
    this.result = !this.invalid && this.slashes === 2;
    this.decided = true;
  }

  push(b: Uint8Array): void {
    if (this.decided) return;
    for (let i = 0; i < b.length; i++) {
      if (this.decided) return;
      const c = b[i];
      if (!this.inToken) {
        if (c === 0x0a || c === 0x20 || c === 0x09 || c === 0x0d) continue;
        this.inToken = true;
        this.feedToken(c);
      } else if (c === 0x0d) {
        this.pendingCr += 1;
      } else if (c === 0x20 || c === 0x09) {
        this.flushCr();
        this.finishToken();
      } else if (c === 0x0a) {
        this.pendingCr = 0;
        this.finishToken();
      } else {
        this.flushCr();
        this.feedToken(c);
      }
    }
  }

  finish(): boolean {
    if (this.decided) return this.result;
    if (this.inToken) {
      this.pendingCr = 0;
      this.finishToken();
    } else {
      this.decided = true;
      this.result = false;
    }
    return this.result;
  }
}

// Streams gzip decompression, stopping as soon as a chunk would exceed the
// decompressed cap. Bad gzip is a 400.
async function readDecompressed(
  source: Uint8Array | ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
): Promise<void> {
  let inputStream: ReadableStream<Uint8Array>;
  if (source instanceof Uint8Array) {
    const body = new Response(source as unknown as BodyInit).body;
    if (!body) throw new HttpError(400, "invalid gzip");
    inputStream = body as ReadableStream<Uint8Array>;
  } else {
    inputStream = source;
  }
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = inputStream.pipeThrough(new DecompressionStream("gzip")) as ReadableStream<Uint8Array>;
  } catch {
    throw new HttpError(400, "invalid gzip");
  }
  const reader = stream.getReader();
  try {
    for (;;) {
      let done = false;
      let value: Uint8Array | undefined;
      try {
        const r = await reader.read();
        done = r.done;
        value = r.value;
      } catch {
        throw new HttpError(400, "invalid gzip");
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      await onChunk(value);
    }
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      // already closed or cancelled
    }
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released or cancelled
    }
  }
}

async function validateLogStream(
  source: Uint8Array | ReadableStream<Uint8Array>,
  label: string,
  onValidChunk?: (chunk: Uint8Array) => void | Promise<void>,
): Promise<void> {
  let total = 0;
  const utf8 = new Utf8StreamValidator();
  const forever = new ForeverLogStreamValidator();
  await readDecompressed(source, async (chunk) => {
    total += chunk.byteLength;
    if (total > MAX_DECOMPRESSED_BYTES) {
      throw new HttpError(
        413,
        `decompressed log exceeds ${MAX_DECOMPRESSED_MIB} MiB limit`,
      );
    }
    utf8.push(chunk);
    forever.push(chunk);
    if (onValidChunk && utf8.ok) await onValidChunk(chunk);
  });
  if (total === 0) throw new HttpError(400, label + " is empty");
  if (!utf8.finish()) throw new HttpError(400, label + " is not valid UTF-8");
  if (!forever.finish()) throw new HttpError(400, label + " is not a WoW Forever combat log");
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

function parsedKey(raidId: string, n: number, etag: string): string {
  const safeEtag = etag.replace(/[^a-zA-Z0-9_-]/g, "");
  return `raids/${raidId}/parsed/${padPull(n)}/${PARSER_VERSION}/${safeEtag}.json`;
}

// ---------------------------------------------------------------------------
// Parser (fresh WebAssembly instance per parse; never cached globally)
// ---------------------------------------------------------------------------

async function withWasmPull<T>(
  compressed: ReadableStream<Uint8Array>,
  run: (wasm: ParserExports, handle: bigint) => Promise<T> | T,
): Promise<T> {
  const instance = new WebAssembly.Instance(parserModule, {});
  const wasm = instance.exports as unknown as ParserExports;
  if (typeof wasm.__wasm_call_ctors === "function") wasm.__wasm_call_ctors();
  let handle: bigint | null = null;
  try {
    handle = wasm.scribe_stream_begin();
    await validateLogStream(compressed, "stored log", (chunk) => {
      const ptr = wasm.blood_alloc(chunk.byteLength, 16) >>> 0;
      if (ptr === 0) throw new HttpError(413, "log too large to parse");
      try {
        new Uint8Array(wasm.memory.buffer, ptr, chunk.byteLength).set(chunk);
        const rc = wasm.scribe_stream_feed(handle!, ptr, chunk.byteLength);
        if (rc === -1) throw new HttpError(400, "stored log is not valid UTF-8");
        if (rc !== 0) throw new HttpError(422, "pull could not be parsed");
      } finally {
        wasm.blood_free(ptr, chunk.byteLength);
      }
    });
    return await run(wasm, handle);
  } finally {
    if (handle !== null) {
      try {
        wasm.scribe_stream_free(handle);
      } catch {
        // ignore
      }
    }
  }
}

function mapWasmError(rc: number): never {
  if (rc === -1) throw new HttpError(400, "log is not valid UTF-8");
  if (rc === -2) throw new HttpError(422, "no encounter found in pull");
  if (rc === -5) throw new HttpError(404, "player not found");
  throw new HttpError(422, "pull could not be parsed");
}

// Runs a finish-style wasm export that writes JSON into a caller buffer.
function callWasmJson(
  wasm: ParserExports,
  invoke: (ptr: number, cap: number) => number,
): string {
  let outCap = INITIAL_OUT_CAP;
  let outPtr = wasm.blood_alloc(outCap, 16) >>> 0;
  if (outPtr === 0) throw new HttpError(413, "log too large to parse");
  try {
    let rc = invoke(outPtr, outCap);
    if (rc === -3) {
      const need = Number(new DataView(wasm.memory.buffer).getBigUint64(outPtr, true));
      wasm.blood_free(outPtr, outCap);
      outPtr = 0;
      if (!Number.isSafeInteger(need) || need <= 0 || need > MAX_DECOMPRESSED_BYTES) {
        throw new HttpError(422, "pull could not be parsed");
      }
      outCap = need + 1024;
      outPtr = wasm.blood_alloc(outCap, 16) >>> 0;
      if (outPtr === 0) throw new HttpError(413, "log too large to parse");
      rc = invoke(outPtr, outCap);
    }
    if (rc < 0) mapWasmError(rc);
    const output = new Uint8Array(wasm.memory.buffer, outPtr, rc).slice();
    return new TextDecoder("utf-8", { fatal: true }).decode(output);
  } finally {
    if (outPtr !== 0) {
      try {
        wasm.blood_free(outPtr, outCap);
      } catch {
        // ignore
      }
    }
  }
}

async function parseCompressedPull(compressed: ReadableStream<Uint8Array>): Promise<string> {
  return withWasmPull(compressed, (wasm, handle) =>
    callWasmJson(wasm, (ptr, cap) => wasm.scribe_stream_finish(handle, ptr, cap)),
  );
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

async function handlePut(
  request: Request,
  env: Env,
  raidId: string,
  n: number,
  isOwner: boolean,
): Promise<Response> {
  const auth = await authorizeUpload(request, env, raidId, isOwner);
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > MAX_COMPRESSED_BYTES) {
    throw new HttpError(413, `compressed upload exceeds ${MAX_COMPRESSED_MIB} MiB limit`);
  }
  const compressed = await readBodyCapped(request, MAX_COMPRESSED_BYTES);
  if (compressed.length === 0) throw new HttpError(400, "request body is empty");
  const summaryStream = new LogSummaryStream();
  const digestStream = new crypto.DigestStream("SHA-256");
  const digestWriter = digestStream.getWriter();
  let fingerprint = "";
  try {
    await validateLogStream(compressed, "log", async (chunk) => {
      summaryStream.push(chunk);
      await digestWriter.write(chunk);
    });
    await digestWriter.close();
    fingerprint = hexOf(new Uint8Array(await digestStream.digest));
  } catch (err) {
    try {
      await digestWriter.abort(err);
    } catch {
      // already closed or errored
    }
    throw err;
  }
  const summary = summaryStream.finish();
  if (!isOwner && !summary.validEncounter) {
    throw new HttpError(
      400,
      "anonymous pull must contain an ENCOUNTER_START with a matching ENCOUNTER_END",
    );
  }
  await checkPublicCaps(env, auth, compressed.length);
  const claim = await claimUpload(env, raidId, auth, summary);
  const stored = await env.LOGS.put(rawKey(raidId, n), compressed, {
    httpMetadata: { contentType: "application/gzip", cacheControl: "no-store" },
    customMetadata: pullMetadata(summary, fingerprint),
  });
  await finishUploadRecords(env, raidId, auth, claim, summary, fingerprint, compressed.length);
  return json(201, {
    ok: true,
    pull: n,
    size: stored?.size ?? compressed.length,
    etag: stored?.httpEtag ?? null,
  });
}

async function handleList(env: Env, raidId: string): Promise<Response> {
  const prefix = `raids/${raidId}/pulls/`;
  const keyRe = new RegExp(`^raids/${raidId}/pulls/(\\d{3})\\.txt\\.gz$`);
  const pulls: Array<{ pull: number; size: number; etag: string; uploaded: string }> = [];
  let cursor: string | undefined;
  for (;;) {
    const listed = await env.LOGS.list({ prefix, cursor, limit: 1000 });
    for (const obj of listed.objects) {
      const m = keyRe.exec(obj.key);
      if (!m) continue;
      const pull = Number(m[1]);
      if (!Number.isInteger(pull) || pull < 1 || pull > 999) continue;
      pulls.push({
        pull,
        size: obj.size,
        etag: obj.etag,
        uploaded: obj.uploaded.toISOString(),
      });
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  pulls.sort((a, b) => a.pull - b.pull);
  return json(200, { pulls });
}

function parsedResponse(body: string, cache: "hit" | "miss"): Response {
  const headers = baseHeaders("application/json; charset=utf-8");
  headers.set("X-Cache", cache);
  headers.set("X-Parser-Version", PARSER_VERSION);
  return new Response(body, { status: 200, headers });
}

async function handleGetParsed(env: Env, raidId: string, n: number): Promise<Response> {
  const raw = await env.LOGS.get(rawKey(raidId, n));
  if (!raw) throw new HttpError(404, "pull not found");

  const cached = await env.LOGS.get(parsedKey(raidId, n, raw.etag));
  if (cached) {
    return parsedResponse(await cached.text(), "hit");
  }

  if (!raw.body) throw new HttpError(500, "pull could not be parsed");
  const parsed = await parseCompressedPull(raw.body as ReadableStream<Uint8Array>);
  // Guard the cache against a malformed parser result.
  try {
    JSON.parse(parsed);
  } catch {
    throw new HttpError(500, "parser produced invalid JSON");
  }
  await env.LOGS.put(parsedKey(raidId, n, raw.etag), parsed, {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
  });
  return parsedResponse(parsed, "miss");
}


function lazyKey(raidId: string, n: number, etag: string, name: string): string {
  const safeEtag = etag.replace(/[^a-zA-Z0-9_-]/g, "");
  return `raids/${raidId}/parsed/${padPull(n)}/${PARSER_VERSION}/${safeEtag}/${name}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return hexOf(new Uint8Array(digest));
}

async function handleGetLazyJson(
  env: Env,
  raidId: string,
  n: number,
  name: string,
  finish: (wasm: ParserExports, handle: bigint, ptr: number, cap: number) => number,
): Promise<Response> {
  const raw = await env.LOGS.get(rawKey(raidId, n));
  if (!raw) throw new HttpError(404, "pull not found");
  const key = lazyKey(raidId, n, raw.etag, name);
  const cached = await env.LOGS.get(key);
  if (cached) return parsedResponse(await cached.text(), "hit");
  if (!raw.body) throw new HttpError(500, "pull could not be parsed");
  const body = await withWasmPull(raw.body as ReadableStream<Uint8Array>, (wasm, handle) =>
    callWasmJson(wasm, (ptr, cap) => finish(wasm, handle, ptr, cap)),
  );
  try {
    JSON.parse(body);
  } catch {
    throw new HttpError(500, "parser produced invalid JSON");
  }
  await env.LOGS.put(key, body, {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
  });
  return parsedResponse(body, "miss");
}

function handleGetTimeline(env: Env, raidId: string, n: number): Promise<Response> {
  return handleGetLazyJson(env, raidId, n, "timeline.json", (wasm, handle, ptr, cap) =>
    wasm.scribe_stream_finish_timeline(handle, ptr, cap),
  );
}

function handleGetAuras(env: Env, raidId: string, n: number): Promise<Response> {
  return handleGetLazyJson(env, raidId, n, "auras.json", (wasm, handle, ptr, cap) =>
    wasm.scribe_stream_finish_auras(handle, ptr, cap),
  );
}

function playerParam(url: URL, required: boolean): string | null {
  const raw = url.searchParams.get("player");
  if (raw === null) {
    if (required) throw new HttpError(400, "player is required");
    return null;
  }
  if (raw.length === 0 || new TextEncoder().encode(raw).length > 200) {
    throw new HttpError(400, "player must be 1-200 bytes");
  }
  return raw;
}

function intParam(url: URL, name: string, def: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return def;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new HttpError(400, `${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${name} out of range`);
  }
  return value;
}

async function handleGetDetail(env: Env, raidId: string, n: number, url: URL): Promise<Response> {
  const player = playerParam(url, true)!;
  const raw = await env.LOGS.get(rawKey(raidId, n));
  if (!raw) throw new HttpError(404, "pull not found");
  const digest = await sha256Hex(player);
  const key = lazyKey(raidId, n, raw.etag, `detail/${digest}.json`);
  const cached = await env.LOGS.get(key);
  if (cached) return parsedResponse(await cached.text(), "hit");
  if (!raw.body) throw new HttpError(500, "pull could not be parsed");
  const body = await withWasmPull(raw.body as ReadableStream<Uint8Array>, (wasm, handle) => {
    const playerBytes = new TextEncoder().encode(player);
    const playerPtr = wasm.blood_alloc(playerBytes.byteLength, 16) >>> 0;
    if (playerPtr === 0) throw new HttpError(413, "log too large to parse");
    try {
      new Uint8Array(wasm.memory.buffer, playerPtr, playerBytes.byteLength).set(playerBytes);
      return callWasmJson(wasm, (ptr, cap) =>
        wasm.scribe_stream_finish_detail(handle, playerPtr, playerBytes.byteLength, ptr, cap),
      );
    } finally {
      wasm.blood_free(playerPtr, playerBytes.byteLength);
    }
  });
  try {
    JSON.parse(body);
  } catch {
    throw new HttpError(500, "parser produced invalid JSON");
  }
  await env.LOGS.put(key, body, {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
  });
  return parsedResponse(body, "miss");
}

// ---------------------------------------------------------------------------
// Event cache (NDJSON chunks in R2) and paged/filtered endpoints
// ---------------------------------------------------------------------------

interface EventManifest {
  v: number;
  chunks: number;
  events: number;
  bytes: number;
}

const TYPE_ALIASES: Record<string, string[]> = {
  damage: ["damage"],
  healing: ["healing"],
  death: ["death"],
  deaths: ["death"],
  resurrect: ["resurrect"],
  resurrects: ["resurrect"],
  dispel: ["dispel"],
  dispels: ["dispel"],
  interrupt: ["interrupt"],
  interrupts: ["interrupt"],
  aura: ["aura_gain", "aura_fade"],
  auras: ["aura_gain", "aura_fade"],
  aura_gain: ["aura_gain"],
  aura_fade: ["aura_fade"],
};

function parseTypes(
  url: URL,
  allowed: Set<string>,
  defaultAll: string[] | null,
): Set<string> | null {
  const raw = url.searchParams.get("type");
  if (raw === null) return defaultAll === null ? null : new Set(defaultAll);
  if (raw.length === 0) throw new HttpError(400, "type must not be empty");
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) throw new HttpError(400, "type must not be empty");
    const mapped = TYPE_ALIASES[token];
    if (!mapped) throw new HttpError(400, `unknown event type: ${token}`);
    for (const t of mapped) {
      if (!allowed.has(t)) throw new HttpError(400, `unknown event type: ${token}`);
      out.add(t);
    }
  }
  return out;
}

function parseOrder(url: URL): "asc" | "desc" {
  const raw = url.searchParams.get("order");
  if (raw === null) return "asc";
  if (raw !== "asc" && raw !== "desc") throw new HttpError(400, "order must be asc or desc");
  return raw;
}

function parseMode(url: URL): "all" | "key" {
  const raw = url.searchParams.get("mode");
  if (raw === null) return "all";
  if (raw !== "all" && raw !== "key") throw new HttpError(400, "mode must be all or key");
  return raw;
}

function eventInvolves(ev: any, name: string): boolean {
  if (ev.type === "death") return ev.player === name;
  if (ev.type === "aura_gain" || ev.type === "aura_fade") return ev.source === name;
  return ev.source === name || ev.target === name;
}

function eventMatches(
  ev: any,
  player: string | null,
  types: Set<string> | null,
  mode: "all" | "key",
): boolean {
  if (types !== null && !types.has(ev.type)) return false;
  if (player !== null && !eventInvolves(ev, player)) return false;
  if (mode === "key") {
    if (ev.type === "death" || ev.type === "dispel" || ev.type === "interrupt" || ev.type === "resurrect") {
      return true;
    }
    return ev.type === "damage" && ev.amount >= 2000 && ev.targetPlayer === true;
  }
  return true;
}

function eventsPrefix(raidId: string, n: number, etag: string): string {
  const safeEtag = etag.replace(/[^a-zA-Z0-9_-]/g, "");
  return `raids/${raidId}/parsed/${padPull(n)}/${PARSER_VERSION}/${safeEtag}/events`;
}

function eventChunkKey(prefix: string, index: number): string {
  return `${prefix}/${String(index).padStart(5, "0")}.ndjson`;
}

async function loadEventManifest(env: Env, prefix: string): Promise<EventManifest | null> {
  const obj = await env.LOGS.get(`${prefix}/manifest.json`);
  if (!obj) return null;
  try {
    const m = (await obj.json()) as Partial<EventManifest>;
    if (
      m &&
      m.v === EVENT_CACHE_VERSION &&
      Number.isInteger(m.chunks) &&
      (m.chunks as number) >= 0 &&
      Number.isInteger(m.events) &&
      (m.events as number) >= 0
    ) {
      return {
        v: EVENT_CACHE_VERSION,
        chunks: m.chunks as number,
        events: m.events as number,
        bytes: Number(m.bytes) || 0,
      };
    }
  } catch {
    // corrupt manifest: regenerate below
  }
  return null;
}

async function ensureEventCache(
  env: Env,
  raidId: string,
  n: number,
  raw: R2ObjectBody,
): Promise<{ prefix: string; manifest: EventManifest; hit: boolean }> {
  const prefix = eventsPrefix(raidId, n, raw.etag);
  const existing = await loadEventManifest(env, prefix);
  if (existing) return { prefix, manifest: existing, hit: true };
  if (!raw.body) throw new HttpError(500, "pull could not be parsed");
  const manifest = await withWasmPull(raw.body as ReadableStream<Uint8Array>, async (wasm, handle) => {
    let outCap = INITIAL_OUT_CAP;
    let outPtr = wasm.blood_alloc(outCap, 16) >>> 0;
    if (outPtr === 0) throw new HttpError(413, "log too large to parse");
    try {
      let rc = wasm.scribe_stream_prepare_events(handle);
      if (rc < 0) mapWasmError(rc);
      let pending = "";
      let chunks = 0;
      let events = 0;
      let bytes = 0;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      for (;;) {
        rc = wasm.scribe_events_next(handle, outPtr, outCap, 512);
        if (rc === -3) {
          const need = Number(new DataView(wasm.memory.buffer).getBigUint64(outPtr, true));
          wasm.blood_free(outPtr, outCap);
          outPtr = 0;
          if (!Number.isSafeInteger(need) || need <= 0 || need > MAX_DECOMPRESSED_BYTES) {
            throw new HttpError(422, "pull could not be parsed");
          }
          outCap = need + 1024;
          outPtr = wasm.blood_alloc(outCap, 16) >>> 0;
          if (outPtr === 0) throw new HttpError(413, "log too large to parse");
          continue;
        }
        if (rc < 0) mapWasmError(rc);
        if (rc === 0) break;
        const chunkBytes = new Uint8Array(wasm.memory.buffer, outPtr, rc).slice();
        const text = decoder.decode(chunkBytes);
        pending += text;
        for (let i = 0; i < text.length; i++) {
          if (text.charCodeAt(i) === 10) events += 1;
        }
        bytes += rc;
        while (pending.length >= EVENT_CHUNK_MAX) {
          let cut = pending.lastIndexOf("\n", EVENT_CHUNK_MAX);
          if (cut < 0) cut = pending.length;
          else cut += 1;
          const part = pending.slice(0, cut);
          await env.LOGS.put(eventChunkKey(prefix, chunks), part, {
            httpMetadata: {
              contentType: "application/x-ndjson; charset=utf-8",
              cacheControl: "no-store",
            },
          });
          chunks += 1;
          pending = pending.slice(cut);
        }
      }
      if (pending.length > 0) {
        await env.LOGS.put(eventChunkKey(prefix, chunks), pending, {
          httpMetadata: {
            contentType: "application/x-ndjson; charset=utf-8",
            cacheControl: "no-store",
          },
        });
        chunks += 1;
      }
      const m: EventManifest = { v: EVENT_CACHE_VERSION, chunks, events, bytes };
      await env.LOGS.put(`${prefix}/manifest.json`, JSON.stringify(m), {
        httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
      });
      return m;
    } finally {
      if (outPtr !== 0) {
        try {
          wasm.blood_free(outPtr, outCap);
        } catch {
          // ignore
        }
      }
    }
  });
  return { prefix, manifest, hit: false };
}

async function scanEventChunks(
  env: Env,
  prefix: string,
  manifest: EventManifest,
  reverse: boolean,
  onEvent: (ev: any, line: string) => void,
): Promise<void> {
  for (let i = 0; i < manifest.chunks; i++) {
    const index = reverse ? manifest.chunks - 1 - i : i;
    const obj = await env.LOGS.get(eventChunkKey(prefix, index));
    if (!obj) throw new HttpError(500, "event cache missing");
    const text = await obj.text();
    const lines = text.split("\n");
    if (reverse) {
      for (let j = lines.length - 1; j >= 0; j--) {
        const line = lines[j];
        if (!line) continue;
        onEvent(JSON.parse(line), line);
      }
    } else {
      for (let j = 0; j < lines.length; j++) {
        const line = lines[j];
        if (!line) continue;
        onEvent(JSON.parse(line), line);
      }
    }
  }
}

async function handleGetEvents(env: Env, raidId: string, n: number, url: URL): Promise<Response> {
  const player = playerParam(url, false);
  const types = parseTypes(url, new Set(EVENT_LINE_TYPES), null);
  const mode = parseMode(url);
  const order = parseOrder(url);
  const offset = intParam(url, "offset", 0, 0, 1_000_000_000);
  const limit = intParam(url, "limit", 100, 1, 500);
  const raw = await env.LOGS.get(rawKey(raidId, n));
  if (!raw) throw new HttpError(404, "pull not found");
  const cache = await ensureEventCache(env, raidId, n, raw);
  const page: string[] = [];
  let total = 0;
  await scanEventChunks(env, cache.prefix, cache.manifest, order === "desc", (ev, line) => {
    if (!eventMatches(ev, player, types, mode)) return;
    if (total >= offset && page.length < limit) page.push(line);
    total += 1;
  });
  const hasMore = offset + page.length < total;
  const body = `{"total":${total},"offset":${offset},"limit":${limit},"hasMore":${hasMore},"events":[${page.join(",")}]}`;
  return parsedResponse(body, cache.hit ? "hit" : "miss");
}

async function handleGetDeaths(env: Env, raidId: string, n: number, url: URL): Promise<Response> {
  const windowRaw = url.searchParams.get("window");
  let windowSecs = 10;
  if (windowRaw !== null) {
    if (windowRaw !== "10" && windowRaw !== "15" && windowRaw !== "20" && windowRaw !== "30") {
      throw new HttpError(400, "window must be 10, 15, 20 or 30");
    }
    windowSecs = Number(windowRaw);
  }
  const player = playerParam(url, false);
  const types = parseTypes(url, new Set(DEATH_LINE_TYPES), [...DEATH_LINE_TYPES])!;
  const offset = intParam(url, "offset", 0, 0, 1_000_000_000);
  const limit = intParam(url, "limit", 50, 1, 200);
  const raw = await env.LOGS.get(rawKey(raidId, n));
  if (!raw) throw new HttpError(404, "pull not found");
  const cache = await ensureEventCache(env, raidId, n, raw);

  interface DeathMeta {
    player: string;
    class: string;
    t: number;
    ts: number;
    killer: string | null;
    ability: string | null;
    amount: number | null;
  }
  const deaths: DeathMeta[] = [];
  await scanEventChunks(env, cache.prefix, cache.manifest, false, (ev) => {
    if (ev.type !== "death") return;
    if (player !== null && ev.player !== player) return;
    deaths.push({
      player: ev.player,
      class: ev.class ?? "",
      t: ev.t,
      ts: ev.ts,
      killer: ev.killer ?? null,
      ability: ev.ability ?? null,
      amount: ev.amount ?? null,
    });
  });
  const total = deaths.length;
  const selected = deaths.slice(offset, offset + limit);
  const selectedEvents: string[][] = selected.map(() => []);
  if (selected.length > 0) {
    const windows = selected.map((d) => ({
      start: Math.max(0, d.t - windowSecs),
      end: d.t,
      player: d.player,
    }));
    await scanEventChunks(env, cache.prefix, cache.manifest, false, (ev, line) => {
      if (!types!.has(ev.type)) return;
      for (let i = 0; i < windows.length; i++) {
        const w = windows[i];
        if (ev.t < w.start || ev.t > w.end) continue;
        const involves =
          ev.type === "death" ? ev.player === w.player : ev.source === w.player || ev.target === w.player;
        if (involves) selectedEvents[i].push(line);
      }
    });
  }
  const deathParts: string[] = [];
  for (let i = 0; i < selected.length; i++) {
    const d = selected[i];
    const meta = JSON.stringify({
      player: d.player,
      class: d.class,
      t: d.t,
      ts: d.ts,
      killer: d.killer,
      ability: d.ability,
      amount: d.amount,
    });
    deathParts.push(`${meta.slice(0, -1)},"events":[${selectedEvents[i].join(",")}]}`);
  }
  const hasMore = offset + selected.length < total;
  const body = `{"window":${windowSecs},"total":${total},"offset":${offset},"limit":${limit},"hasMore":${hasMore},"deaths":[${deathParts.join(",")}]}`;
  return parsedResponse(body, cache.hit ? "hit" : "miss");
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
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  let nonce = "";
  for (const b of nonceBytes) nonce += b.toString(16).padStart(2, "0");
  const headers = baseHeaders("text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  return new Response(homeHtml(nonce), { status: 200, headers });
}

function handleReport(raidId: string): Response {
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  let nonce = "";
  for (const b of nonceBytes) nonce += b.toString(16).padStart(2, "0");
  const headers = baseHeaders("text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  return new Response(reportHtml(nonce), { status: 200, headers });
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

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  let m: RegExpExecArray | null;

  if ((m = /^\/api\/raids\/([^/]+)\/pulls\/([^/]+)\/(events|deaths|timeline|auras|detail)$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    const n = parsePullNumber(m[2]);
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (m[3] === "events") return handleGetEvents(env, raidId, n, url);
    if (m[3] === "deaths") return handleGetDeaths(env, raidId, n, url);
    if (m[3] === "timeline") return handleGetTimeline(env, raidId, n);
    if (m[3] === "auras") return handleGetAuras(env, raidId, n);
    return handleGetDetail(env, raidId, n, url);
  }

  if ((m = /^\/api\/raids\/([^/]+)\/pulls\/([^/]+)$/.exec(path))) {
    if (request.method === "PUT") {
      const identity = await getIdentity(request, env);
      const isOwner = !!identity?.isOwner;
      const authHeader = request.headers.get("Authorization");
      if (authHeader !== null && !isOwner) {
        return errorJson(401, "unauthorized", { "WWW-Authenticate": "Bearer" });
      }
      if (!isOwner && request.headers.get("X-Edit-Key") === null) {
        return errorJson(401, "unauthorized", { "WWW-Authenticate": "Bearer" });
      }
      const raidId = parseRaidId(m[1]);
      const n = parsePullNumber(m[2]);
      return handlePut(request, env, raidId, n, isOwner);
    }
    const raidId = parseRaidId(m[1]);
    const n = parsePullNumber(m[2]);
    if (request.method === "GET") return handleGetParsed(env, raidId, n);
    return methodNotAllowed("GET, PUT");
  }

  if ((m = /^\/api\/raids\/([^/]+)$/.exec(path))) {
    const raidId = parseRaidId(m[1]);
    if (request.method !== "GET") return methodNotAllowed("GET");
    return handleList(env, raidId);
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
    const page = await listSessions(
      env.LOGS,
      cursor && cursor.length > 0 ? cursor : undefined,
      Number.isFinite(limit) ? limit : undefined,
    );
    return json(200, page);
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

  return errorJson(404, "not found");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
        const headers = baseHeaders("text/plain; charset=utf-8");
        headers.set("Location", "https://" + url.host + url.pathname + url.search);
        return new Response(null, { status: 308, headers });
      }
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) {
        return errorJson(err.status, err.message, err.headers);
      }
      if (err instanceof UploadError) {
        return errorJson(err.status, err.message, err.headers);
      }
      return errorJson(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;
