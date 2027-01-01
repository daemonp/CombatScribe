// Loads the tracked example Worker config for tests. Tests build a temporary
// config from wrangler.example.jsonc, so they never read or need a local
// wrangler.jsonc and work in a clean clone.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const workerDir = path.resolve(here, "..");

export function stripJsonc(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += c;
  }
  return out;
}

export function exampleConfigText() {
  return fs.readFileSync(path.join(workerDir, "wrangler.example.jsonc"), "utf8");
}

export function exampleConfig() {
  return JSON.parse(stripJsonc(exampleConfigText()));
}

export const EXAMPLE_BUCKET = exampleConfig().r2_buckets[0].bucket_name;
