// Edit-key helpers for per-session write access.

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return hex(new Uint8Array(digest));
}

function timingSafeEqual(a: ArrayBuffer | Uint8Array, b: ArrayBuffer | Uint8Array): boolean {
  const aa = a instanceof Uint8Array ? a : new Uint8Array(a);
  const bb = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (aa.length !== bb.length) return false;
  const subtle = crypto.subtle as unknown as { timingSafeEqual?: (x: Uint8Array, y: Uint8Array) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(aa, bb);
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i];
  return diff === 0;
}

export async function hashEditKey(key: string): Promise<string> {
  return sha256Hex("edit-key:" + key);
}

export async function editKeyMatches(key: string, storedHash: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(storedHash)) return false;
  const candidate = await hashEditKey(key);
  if (candidate.length !== storedHash.length) return false;
  const enc = new TextEncoder();
  return timingSafeEqual(enc.encode(candidate), enc.encode(storedHash));
}
