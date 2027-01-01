// Extract the small session summary the public list needs from a validated
// pull. Server uploads use LogSummaryStream while the log is already being
// decompressed, so chunk boundaries never matter and only one bounded line is
// buffered. summarizeLog is kept for tests and one-shot callers.
import {
  MAX_METADATA_FIELD_BYTES,
  MAX_METADATA_TOTAL_BYTES,
} from "./limits.ts";

export interface PullSummary {
  zone: string;
  boss: string;
  result: "kill" | "wipe" | "";
  startMs: number;
  durationMs: number;
  hasStart: boolean;
  hasEnd: boolean;
  validEncounter: boolean;
  // False only for internal summary parsing without uploader headers.
  summaryComplete: boolean;
}

// Zero-based CSV field split respecting double quotes, matching helper/util.blood.
export function nthField(line: string, target: number): string | null {
  let field = 0;
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      inQuotes = !inQuotes;
    } else if (c === "," && !inQuotes) {
      if (field === target) return line.slice(start, i);
      field++;
      start = i + 1;
    }
  }
  if (field === target) return line.slice(start);
  return null;
}

export function unquoteCsv(field: string): string {
  if (field.length >= 2 && field[0] === '"' && field[field.length - 1] === '"') {
    return field.slice(1, -1).replace(/""/g, '"');
  }
  return field;
}

// Event token before the first comma after the date/time, matching helper.
export function eventName(line: string): string {
  const comma = line.indexOf(",");
  if (comma < 0) return "";
  let end = comma;
  while (end > 0 && /\s/.test(line[end - 1])) end--;
  let start = end;
  while (start > 0 && !/\s/.test(line[start - 1])) start--;
  return line.slice(start, end);
}

const TS_RE = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?/;

// Log timestamps are wall-clock components with no reliable timezone. They
// are encoded as if those components were UTC so sorting is stable and the UI
// can display them with timeZone: "UTC" unchanged in every viewer timezone.
export function lineTimestampMs(line: string): number {
  const m = TS_RE.exec(line);
  if (!m) return 0;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const year = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  const frac = (m[7] ?? "").padEnd(3, "0").slice(0, 3);
  const ms = Number(frac || "0");
  if (
    month < 1 || month > 12 || day < 1 || day > 31 ||
    hour > 23 || min > 59 || sec > 59
  ) {
    return 0;
  }
  return Date.UTC(year, month - 1, day, hour, min, sec, ms);
}

function parseSuccess(field: string | null): "kill" | "wipe" | "" {
  if (field === null) return "";
  const v = Number(field.trim());
  if (!Number.isFinite(v)) return "";
  return v !== 0 ? "kill" : "wipe";
}

function parseDuration(field: string | null): number {
  if (field === null) return 0;
  const v = Number(field.trim());
  if (!Number.isFinite(v) || v < 0) return 0;
  return Math.floor(v);
}

class SummaryAccumulator {
  private zone = "";
  private start: { id: string; name: string; startMs: number } | null = null;
  private hasStart = false;
  private hasEnd = false;
  private encounter: {
    boss: string;
    result: "kill" | "wipe";
    startMs: number;
    durationMs: number;
  } | null = null;

  observe(line: string): void {
    if (line.length === 0) return;
    if (!line.includes("ENCOUNTER_") && !line.includes("ZONE_CHANGE")) return;
    const ev = eventName(line);
    if (ev === "ZONE_CHANGE") {
      const z = nthField(line, 2);
      if (z !== null) {
        const name = unquoteCsv(z);
        if (name.length > 0) this.zone = name;
      }
    } else if (ev === "ENCOUNTER_START") {
      this.hasStart = true;
      const id = (nthField(line, 1) ?? "").trim();
      const name = unquoteCsv(nthField(line, 2) ?? "");
      this.start = { id, name, startMs: lineTimestampMs(line) };
    } else if (ev === "ENCOUNTER_END") {
      this.hasEnd = true;
      const id = (nthField(line, 1) ?? "").trim();
      const name = unquoteCsv(nthField(line, 2) ?? "");
      if (this.start && this.encounter === null) {
        const matchId = id.length > 0 && id === this.start.id;
        const matchName = id.length === 0 && name.length > 0 && name === this.start.name;
        if ((matchId || matchName) && (name.length > 0 || this.start.name.length > 0)) {
          const result = parseSuccess(nthField(line, 5));
          if (result !== "") {
            const endMs = lineTimestampMs(line);
            let durationMs = parseDuration(nthField(line, 6));
            if (durationMs === 0 && endMs > 0 && endMs >= this.start.startMs) {
              durationMs = endMs - this.start.startMs;
            }
            this.encounter = {
              boss: this.start.name.length > 0 ? this.start.name : name,
              result,
              startMs: this.start.startMs,
              durationMs,
            };
          }
        }
      }
      this.start = null;
    }
  }

  finish(): PullSummary {
    if (!this.encounter || this.encounter.startMs === 0) {
      return {
        zone: this.zone,
        boss: "",
        result: "",
        startMs: 0,
        durationMs: 0,
        hasStart: this.hasStart,
        hasEnd: this.hasEnd,
        validEncounter: false,
        summaryComplete: true,
      };
    }
    return {
      zone: this.zone,
      boss: this.encounter.boss,
      result: this.encounter.result,
      startMs: this.encounter.startMs,
      durationMs: this.encounter.durationMs,
      hasStart: this.hasStart,
      hasEnd: this.hasEnd,
      validEncounter: this.encounter.boss.length > 0,
      summaryComplete: true,
    };
  }
}

export function summarizeLog(bytes: Uint8Array): PullSummary {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
  const acc = new SummaryAccumulator();
  let pos = 0;
  const n = text.length;
  while (pos < n) {
    let end = text.indexOf("\n", pos);
    if (end < 0) end = n;
    let lineEnd = end;
    if (lineEnd > pos && text[lineEnd - 1] === "\r") lineEnd--;
    acc.observe(text.slice(pos, lineEnd));
    pos = end + 1;
  }
  return acc.finish();
}

// Bounded partial-line streaming parser for ENCOUNTER_START / ENCOUNTER_END /
// ZONE_CHANGE. Non-matching lines are discarded after their event token is
// known; a matching line is truncated at MAX_SUMMARY_LINE_BYTES so the parser
// never retains a whole log line. Truncation happens at a fixed byte offset,
// so results are identical for any chunk split.
const PREFIX_CAP = 256;
const MAX_SUMMARY_LINE_BYTES = 256 * 1024;

export class LogSummaryStream {
  private lineStart: number[] = [];
  private lineLen = 0;
  private lineTruncated = false;
  private prefix: number[] = [];
  private event: string | null = null;
  private discardLine = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  private readonly acc = new SummaryAccumulator();

  private resetLine(): void {
    this.lineStart = [];
    this.lineLen = 0;
    this.lineTruncated = false;
    this.prefix = [];
    this.event = null;
    this.discardLine = false;
  }

  private observePrefix(): boolean {
    const text = this.decoder.decode(new Uint8Array(this.prefix));
    const ev = eventName(text + ",");
    const target = ev === "ZONE_CHANGE" || ev === "ENCOUNTER_START" || ev === "ENCOUNTER_END";
    if (!target) {
      this.discardLine = true;
      this.prefix = [];
      return false;
    }
    this.event = ev;
    return true;
  }

  push(chunk: Uint8Array): void {
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (c === 0x0a) {
        this.finishLine();
        continue;
      }
      if (this.discardLine) continue;
      if (this.event === null) {
        if (c === 0x2c) {
          // Include the comma in the buffered line start for the target parse.
          this.prefix.push(c);
          this.observePrefix();
          if (this.event !== null) {
            this.lineStart = this.prefix;
            this.lineLen = this.prefix.length;
          }
          this.prefix = [];
        } else if (this.prefix.length < PREFIX_CAP) {
          this.prefix.push(c);
        } else {
          this.discardLine = true;
          this.prefix = [];
        }
        continue;
      }
      if (this.lineLen < MAX_SUMMARY_LINE_BYTES) {
        this.lineStart.push(c);
        this.lineLen++;
      } else {
        this.lineTruncated = true;
      }
    }
  }

  private finishLine(): void {
    if (this.event !== null && this.lineStart.length > 0) {
      let len = this.lineStart.length;
      if (len > 0 && this.lineStart[len - 1] === 0x0d) len--;
      let line = this.decoder.decode(new Uint8Array(this.lineStart).subarray(0, len));
      if (this.lineTruncated) line += "\ufffd";
      this.acc.observe(line);
    }
    this.resetLine();
  }

  finish(): PullSummary {
    if (this.event !== null || this.prefix.length > 0 || this.lineStart.length > 0) {
      // Process a final line without a trailing newline.
      if (this.event === null && this.prefix.length > 0 && !this.discardLine) {
        const text = this.decoder.decode(new Uint8Array(this.prefix));
        const ev = eventName(text);
        if (ev === "ZONE_CHANGE" || ev === "ENCOUNTER_START" || ev === "ENCOUNTER_END") {
          this.lineStart = this.prefix;
          this.event = ev;
        }
      }
      if (this.event !== null) this.finishLine();
      else this.resetLine();
    }
    return this.acc.finish();
  }
}

// Replace control characters and truncate on a UTF-8 code point boundary.
export function cleanMetaText(value: string, maxBytes = MAX_METADATA_FIELD_BYTES): string {
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    cleaned += ch;
  }
  const enc = new TextEncoder();
  if (enc.encode(cleaned).length <= maxBytes) return cleaned;
  let out = "";
  let used = 0;
  for (const ch of cleaned) {
    const b = enc.encode(ch).length;
    if (used + b > maxBytes - 3) break;
    out += ch;
    used += b;
  }
  return out + "...";
}

export function metadataSize(meta: Record<string, string>): number {
  const enc = new TextEncoder();
  let total = 0;
  for (const [k, v] of Object.entries(meta)) {
    total += enc.encode(k).length + enc.encode(v).length;
  }
  return total;
}

export function fitMetadata(meta: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let total = 0;
  const enc = new TextEncoder();
  for (const [k, v] of Object.entries(meta)) {
    const keyBytes = enc.encode(k).length;
    let value = cleanMetaText(v, MAX_METADATA_FIELD_BYTES);
    let valueBytes = enc.encode(value).length;
    while (total + keyBytes + valueBytes > MAX_METADATA_TOTAL_BYTES && value.length > 0) {
      value = value.slice(0, -1);
      valueBytes = enc.encode(value).length;
    }
    if (total + keyBytes + valueBytes > MAX_METADATA_TOTAL_BYTES) continue;
    out[k] = value;
    total += keyBytes + valueBytes;
  }
  return out;
}

export function pullMetadata(summary: PullSummary, fingerprint: string): Record<string, string> {
  const complete = summary.summaryComplete !== false;
  const meta: Record<string, string> = {
    v: "1",
    zone: cleanMetaText(summary.zone),
    boss: cleanMetaText(summary.boss),
    res: complete ? summary.result : "",
    start: summary.startMs > 0 ? String(summary.startMs) : "",
    dur: complete ? String(summary.durationMs) : "",
    end: complete && summary.hasEnd ? "1" : "",
    fp: fingerprint,
  };
  return fitMetadata(meta);
}

export interface TrashUploadHeaders {
  startMs: number;
  endMs: number;
  mapId: number;
  fingerprint: string;
}

export function parseTrashUploadHeaders(headers: Headers): TrashUploadHeaders {
  const startRaw = headers.get("X-Trash-Start-Ms");
  const endRaw = headers.get("X-Trash-End-Ms");
  const mapRaw = headers.get("X-Trash-Map");
  const fpRaw = headers.get("X-Trash-Fingerprint");
  if (startRaw === null || endRaw === null || mapRaw === null || fpRaw === null) {
    throw new UploadHeaderError("trash uploads require start, end, map and fingerprint headers");
  }
  for (const [name, value] of [
    ["X-Trash-Start-Ms", startRaw],
    ["X-Trash-End-Ms", endRaw],
    ["X-Trash-Map", mapRaw],
    ["X-Trash-Fingerprint", fpRaw],
  ] as const) {
    if (value.length === 0 || value.length > 64) {
      throw new UploadHeaderError(`invalid ${name} header`);
    }
  }
  const parseNonNeg = (raw: string, name: string): number => {
    if (!/^(0|[1-9][0-9]{0,15})$/.test(raw)) {
      throw new UploadHeaderError(`${name} must be a non-negative integer`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
      throw new UploadHeaderError(`${name} is out of range`);
    }
    return value;
  };
  const startMs = parseNonNeg(startRaw, "X-Trash-Start-Ms");
  const endMs = parseNonNeg(endRaw, "X-Trash-End-Ms");
  if (startMs <= 0) throw new UploadHeaderError("X-Trash-Start-Ms is out of range");
  if (endMs < startMs) throw new UploadHeaderError("X-Trash-End-Ms must not be before X-Trash-Start-Ms");
  const mapId = parseNonNeg(mapRaw, "X-Trash-Map");
  if (!/^[0-9a-f]{64}$/.test(fpRaw)) {
    throw new UploadHeaderError("X-Trash-Fingerprint must be 64 lowercase hex characters");
  }
  return { startMs, endMs, mapId, fingerprint: fpRaw };
}

export interface UploadSummaryHeaders {
  result: "kill" | "wipe";
  durationMs: number;
  hasEnd: true;
  fingerprint: string;
}

export class UploadHeaderError extends Error {
  readonly status = 400;
}

export const MAX_UPLOAD_DURATION_MS = 24 * 60 * 60 * 1000;

const HEADER_RESULT = "X-Pull-Result";
const HEADER_DURATION = "X-Pull-Duration-Ms";
const HEADER_END = "X-Pull-End";
const HEADER_FINGERPRINT = "X-Pull-Fingerprint";

// Uploader-declared summary. All four headers must be present and valid
// together; an absent set returns null and the caller rejects the upload.
// Values are strictly bounded and never echoed in errors.
export function parseUploadSummaryHeaders(headers: Headers): UploadSummaryHeaders | null {
  const resRaw = headers.get(HEADER_RESULT);
  const durRaw = headers.get(HEADER_DURATION);
  const endRaw = headers.get(HEADER_END);
  const fpRaw = headers.get(HEADER_FINGERPRINT);
  const present = [resRaw, durRaw, endRaw, fpRaw].filter((v) => v !== null).length;
  if (present === 0) return null;
  if (present !== 4) {
    throw new UploadHeaderError("pull summary headers must be sent together");
  }
  for (const [name, value] of [
    [HEADER_RESULT, resRaw!],
    [HEADER_DURATION, durRaw!],
    [HEADER_END, endRaw!],
    [HEADER_FINGERPRINT, fpRaw!],
  ] as const) {
    if (value.length === 0 || value.length > 128) {
      throw new UploadHeaderError(`invalid ${name} header`);
    }
  }
  if (resRaw !== "kill" && resRaw !== "wipe") {
    throw new UploadHeaderError("X-Pull-Result must be kill or wipe");
  }
  if (!/^(0|[1-9][0-9]{0,8})$/.test(durRaw!)) {
    throw new UploadHeaderError("X-Pull-Duration-Ms must be a non-negative integer");
  }
  const durationMs = Number(durRaw);
  if (!Number.isSafeInteger(durationMs) || durationMs > MAX_UPLOAD_DURATION_MS) {
    throw new UploadHeaderError("X-Pull-Duration-Ms is out of range");
  }
  if (endRaw !== "1") {
    throw new UploadHeaderError("X-Pull-End must be 1");
  }
  if (!/^[0-9a-f]{64}$/.test(fpRaw!)) {
    throw new UploadHeaderError("X-Pull-Fingerprint must be 64 lowercase hex characters");
  }
  return {
    result: resRaw as "kill" | "wipe",
    durationMs,
    hasEnd: true,
    fingerprint: fpRaw!,
  };
}

// Upload validation decompresses only this fixed-size prefix of the log.
// Context lines (COMBATANT_INFO / SPELL_SUMMON) can be hundreds of KiB, so the
// cap is generous but fixed and independent of the full pull size.
export const MAX_UPLOAD_PREFIX_BYTES = 1024 * 1024;

export class LogPrefixError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function isForeverFirstLine(line: string): boolean {
  return /^\s*\d{1,2}\/\d{1,2}\/\d{4}(?:\s|$)/.test(line);
}

// Reads only the upload prefix: validates gzip + UTF-8 + Forever first line and
// finds the first ENCOUNTER_START (with the latest preceding ZONE_CHANGE).
// Decompression stops as soon as that line is complete (or at the fixed cap).
export interface UploadPrefixScanner {
  /** Feed compressed bytes; resolves true when ENCOUNTER_START has been found. */
  push(chunk: Uint8Array): Promise<boolean>;
  /** Signal end of compressed input and drain the prefix. */
  finish(): Promise<void>;
  /** Final summary (valid only after push returned true or finish resolved). */
  result(): PullSummary;
  /** Release native decompressor resources. */
  release(): Promise<void>;
}

export function createUploadPrefixScanner(): UploadPrefixScanner {
  let decompressor: DecompressionStream;
  try {
    decompressor = new DecompressionStream("gzip");
  } catch {
    // Keep errors lazy so callers see the same 400 path as other bad gzip.
    throw new LogPrefixError(400, "invalid gzip");
  }
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending: Uint8Array = new Uint8Array(0);
  let zone = "";
  let boss = "";
  let startMs = 0;
  let hasStart = false;
  let sawNonEmpty = false;
  let totalBytes = 0;
  let stopped = false;
  let released = false;
  let failure: LogPrefixError | null = null;
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const TIMEOUT = Symbol("timeout");
  const readAvailable = async (): Promise<ReadableStreamReadResult<Uint8Array> | typeof TIMEOUT> => {
    if (!pendingRead) pendingRead = reader.read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), 0);
    });
    const result = await Promise.race([pendingRead, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (result === TIMEOUT) return TIMEOUT;
    pendingRead = null;
    return result;
  };
  const processLine = (lineBytes: Uint8Array): boolean => {
    let end = lineBytes.length;
    if (end > 0 && lineBytes[end - 1] === 0x0d) end--;
    let line: string;
    try {
      line = decoder.decode(lineBytes.subarray(0, end));
    } catch {
      throw new LogPrefixError(400, "log is not valid UTF-8");
    }
    if (line.trim().length === 0) return false;
    if (!sawNonEmpty) {
      sawNonEmpty = true;
      if (!isForeverFirstLine(line)) {
        throw new LogPrefixError(400, "log is not a WoW Forever combat log");
      }
    }
    const ev = eventName(line);
    if (ev === "ZONE_CHANGE") {
      const z = nthField(line, 2);
      if (z !== null) {
        const name = unquoteCsv(z);
        if (name.length > 0) zone = name;
      }
    } else if (ev === "ENCOUNTER_START") {
      boss = unquoteCsv(nthField(line, 2) ?? "");
      startMs = lineTimestampMs(line);
      hasStart = true;
      return true;
    }
    return false;
  };
  const processPending = (): boolean => {
    let offset = 0;
    for (;;) {
      let nl = -1;
      for (let i = offset; i < pending.length; i++) {
        if (pending[i] === 0x0a) { nl = i; break; }
      }
      if (nl < 0) break;
      const lineBytes = pending.subarray(offset, nl);
      offset = nl + 1;
      if (processLine(lineBytes)) {
        pending = pending.subarray(offset);
        return true;
      }
    }
    if (offset > 0) pending = pending.subarray(offset);
    return false;
  };
  const consumeChunk = (chunk: Uint8Array): boolean => {
    if (!chunk || chunk.byteLength === 0) return false;
    const remaining = MAX_UPLOAD_PREFIX_BYTES - totalBytes;
    if (chunk.byteLength > remaining) {
      const part = chunk.subarray(0, Math.max(0, remaining));
      totalBytes += part.length;
      pending = concatBytes(pending, part);
      if (processPending()) {
        stopped = true;
        return true;
      }
      throw new LogPrefixError(400, "log prefix is too large to find ENCOUNTER_START");
    }
    totalBytes += chunk.byteLength;
    pending = concatBytes(pending, chunk);
    if (processPending()) {
      stopped = true;
      return true;
    }
    return false;
  };
  const handleRead = (step: ReadableStreamReadResult<Uint8Array>): boolean => {
    if (step.done) {
      if (pending.length > 0 && processLine(pending)) stopped = true;
      pending = new Uint8Array(0);
      return true;
    }
    return consumeChunk(step.value);
  };
  const drainAvailable = async (): Promise<void> => {
    for (;;) {
      const step = await readAvailable();
      if (step === TIMEOUT) return;
      if (handleRead(step)) return;
    }
  };

  return {
    async push(chunk: Uint8Array): Promise<boolean> {
      if (failure) throw failure;
      if (stopped) return true;
      try {
        for (let off = 0; off < chunk.length && !stopped; off += 512) {
          await writer.write(chunk.subarray(off, Math.min(chunk.length, off + 512)));
          await drainAvailable();
        }
      } catch (err) {
        if (err instanceof LogPrefixError) failure = err;
        else failure = new LogPrefixError(400, "invalid gzip");
        throw failure;
      }
      return stopped;
    },
    async finish(): Promise<void> {
      if (failure) throw failure;
      if (stopped) return;
      try {
        await writer.close();
        for (;;) {
          const step = await reader.read();
          if (handleRead(step)) break;
        }
      } catch (err) {
        if (err instanceof LogPrefixError) failure = err;
        else failure = new LogPrefixError(400, "invalid gzip");
        throw failure;
      }
    },
    result(): PullSummary {
      if (failure) throw failure;
      if (totalBytes === 0 && !hasStart) throw new LogPrefixError(400, "log is empty");
      if (!sawNonEmpty && !hasStart) throw new LogPrefixError(400, "log is empty");
      return {
        zone,
        boss,
        result: "",
        startMs,
        durationMs: 0,
        hasStart,
        hasEnd: false,
        validEncounter: hasStart && boss.length > 0 && startMs > 0,
        summaryComplete: false,
      };
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      try { await reader.cancel(); } catch { /* ignore */ }
      try { await writer.abort(); } catch { /* ignore */ }
    },
  };
}

export async function parseUploadPrefix(compressed: Uint8Array): Promise<PullSummary> {
  if (compressed.length === 0) throw new LogPrefixError(400, "log is empty");
  const scanner = createUploadPrefixScanner();
  try {
    const stopped = await scanner.push(compressed);
    if (!stopped) await scanner.finish();
    return scanner.result();
  } finally {
    await scanner.release();
  }
}


// Trash stretches have no ENCOUNTER_START. Validate the same bounded gzip
// prefix (Forever first line, valid UTF-8, a COMBAT_LOG_VERSION first line)
// and reject any encounter lines inside the prefix.
export async function validateTrashPrefix(compressed: Uint8Array): Promise<void> {
  if (compressed.length === 0) throw new LogPrefixError(400, "log is empty");
  let decompressor: DecompressionStream;
  try {
    decompressor = new DecompressionStream("gzip");
  } catch {
    throw new LogPrefixError(400, "invalid gzip");
  }
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();
  let writeFailure: unknown = null;
  const writeDone = (async () => {
    try {
      for (let off = 0; off < compressed.length; off += 512) {
        await writer.write(compressed.subarray(off, Math.min(compressed.length, off + 512)));
      }
      await writer.close();
    } catch (err) {
      writeFailure = err;
    }
  })();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (!chunk || chunk.byteLength === 0) continue;
      if (total + chunk.byteLength > MAX_UPLOAD_PREFIX_BYTES) {
        truncated = true;
        try { await reader.cancel(); } catch { /* ignore */ }
        try { await writer.abort(); } catch { /* ignore */ }
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } catch {
    try { await writer.abort(); } catch { /* ignore */ }
    throw new LogPrefixError(400, "invalid gzip");
  } finally {
    await writeDone.catch(() => undefined);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  if (writeFailure !== null && !(writeFailure instanceof Error && /abort/i.test(writeFailure.message))) {
    // The reader usually reports the same failure first; this is a fallback.
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  let validateLen = total;
  if (truncated) {
    let lastNl = -1;
    let firstNl = -1;
    for (let i = 0; i < total; i++) {
      if (all[i] === 0x0a) {
        if (firstNl < 0) firstNl = i;
        lastNl = i;
      }
    }
    if (lastNl < 0 || lastNl === firstNl) {
      throw new LogPrefixError(400, "log prefix is too large");
    }
    validateLen = lastNl + 1;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(all.subarray(0, validateLen));
  } catch {
    throw new LogPrefixError(400, "log is not valid UTF-8");
  }
  let first = true;
  let pos = 0;
  while (pos < text.length) {
    let end = text.indexOf("\n", pos);
    if (end < 0) end = text.length;
    let line = text.slice(pos, end);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    pos = end + 1;
    if (line.trim().length === 0) continue;
    if (first) {
      first = false;
      if (!isForeverFirstLine(line)) {
        throw new LogPrefixError(400, "log is not a WoW Forever combat log");
      }
      if (eventName(line) !== "COMBAT_LOG_VERSION") {
        throw new LogPrefixError(400, "trash log must start with COMBAT_LOG_VERSION");
      }
    }
    const ev = eventName(line);
    if (ev === "ENCOUNTER_START" || ev === "ENCOUNTER_END") {
      throw new LogPrefixError(400, "trash log must not contain encounter lines");
    }
  }
  if (first) throw new LogPrefixError(400, "log is empty");
}
