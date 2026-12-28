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
  return fitMetadata({
    v: "1",
    zone: cleanMetaText(summary.zone),
    boss: cleanMetaText(summary.boss),
    res: summary.result,
    start: String(summary.startMs),
    dur: String(summary.durationMs),
    fp: fingerprint,
  });
}
