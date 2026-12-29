// Validated per-fight player rosters. Uploaders supply names and classes from
// the real parser; the Worker treats them as untrusted input, drops bad
// entries and keeps the stored metadata small.

export const ROSTER_MAX_PLAYERS = 40;
export const ROSTER_MAX_NAME_CODEPOINTS = 32;
export const ROSTER_MAX_NAME_BYTES = 64;
export const ROSTER_MAX_META_BYTES = 3000;
export const ROSTER_HEADER_MAX_CHARS = 8192;

export const ROSTER_CLASSES = [
  "warrior",
  "paladin",
  "hunter",
  "rogue",
  "priest",
  "shaman",
  "mage",
  "warlock",
  "druid",
] as const;

const CLASS_SET = new Set<string>(ROSTER_CLASSES);
const NAME_RE = /^[\p{L}][\p{L}\p{M}\p{N}' -]*$/u;

export interface RosterEntry {
  name: string;
  class: string;
}

export function validRosterName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name !== name.trim()) return false;
  if (name.endsWith("-") && name.length === 1) return false;
  let codepoints = 0;
  for (const _ch of name) codepoints++;
  if (codepoints > ROSTER_MAX_NAME_CODEPOINTS) return false;
  if (new TextEncoder().encode(name).length > ROSTER_MAX_NAME_BYTES) return false;
  return NAME_RE.test(name);
}

export function normalizeRosterClass(value: unknown): string {
  if (typeof value !== "string") return "";
  const cls = value.toLowerCase();
  return CLASS_SET.has(cls) ? cls : "";
}

export function normalizeRosterEntries(raw: unknown): RosterEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: RosterEntry[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= ROSTER_MAX_PLAYERS) break;
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const name = entry[0];
    const cls = normalizeRosterClass(entry[1]);
    if (!validRosterName(name) || !cls) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, class: cls });
  }
  return out;
}

function entriesToPairs(entries: RosterEntry[]): Array<[string, string]> {
  return entries.map((e) => [e.name, e.class]);
}

export function encodeRosterHeader(entries: RosterEntry[]): string {
  return encodeURIComponent(JSON.stringify(entriesToPairs(entries)));
}

export function parseRosterHeader(value: string | null): RosterEntry[] {
  if (value === null || value.length === 0 || value.length > ROSTER_HEADER_MAX_CHARS) return [];
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return [];
  }
  return normalizeRosterEntries(parsed);
}

export function rosterMetadataValue(entries: RosterEntry[]): string {
  const kept = entries.slice();
  while (kept.length > 0) {
    const text = JSON.stringify(entriesToPairs(kept));
    if (new TextEncoder().encode(text).length <= ROSTER_MAX_META_BYTES) return text;
    kept.pop();
  }
  return "";
}

export function parseRosterMetadata(value: unknown): RosterEntry[] {
  if (typeof value !== "string" || value.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  return normalizeRosterEntries(parsed);
}

export function mergeRosters(base: RosterEntry[], incoming: RosterEntry[]): RosterEntry[] {
  const out = base.slice();
  const seen = new Set(out.map((e) => e.name));
  for (const entry of incoming) {
    if (out.length >= ROSTER_MAX_PLAYERS) break;
    if (!validRosterName(entry.name) || !normalizeRosterClass(entry.class)) continue;
    if (seen.has(entry.name)) continue;
    seen.add(entry.name);
    out.push({ name: entry.name, class: normalizeRosterClass(entry.class) });
  }
  return out;
}
