// Deploy helper: build the deploy-time EverlookDB lookup, then run wrangler
// deploy. If the download/build fails and a previous lookup table is still in
// public/, keep that table, warn, and continue with it. If there is no usable
// previous table, stop without deploying so a normal deploy cannot silently
// ship Item #id fallbacks by accident. Plain `npx wrangler deploy` still
// works when that is intentional.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLookup, DEFAULT_OUT, workerDir } from "./build-gear-lookup.mjs";

const LOOKUP_ASSET_RE = /^\/assets\/gear-(items|enchants|talents)\.[0-9a-f]{16}\.json$/;

export function hasUsableLookup(outDir = DEFAULT_OUT) {
  try {
    const manifestPath = path.join(outDir, "gear-lookup.json");
    if (!fs.existsSync(manifestPath)) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (!manifest || manifest.v !== 1 || typeof manifest.build !== "string" || !manifest.build) return false;
    for (const kind of ["items", "enchants", "talents"]) {
      const rel = manifest[kind];
      if (typeof rel !== "string" || !LOOKUP_ASSET_RE.test(rel)) return false;
      const file = path.join(outDir, rel.slice(1));
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size === 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function prepareLookupForDeploy({
  outDir = DEFAULT_OUT,
  build = buildLookup,
  warn = (msg) => console.warn(msg),
  log = (msg) => console.log(msg),
} = {}) {
  try {
    const result = await build({ outDir, log });
    return { built: true, usedExisting: false, build: result && result.build ? result.build : "" };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    if (hasUsableLookup(outDir)) {
      warn(`Warning: EverlookDB lookup build failed: ${message}. Keeping the last built lookup table and deploying with it.`);
      return { built: false, usedExisting: true, build: "" };
    }
    throw new Error(`EverlookDB lookup build failed: ${message}. No previous lookup table exists, so deploy was stopped to avoid shipping without item names. Plain npx wrangler deploy can still deploy the Item #id fallback if that is intentional.`);
  }
}

export function runWranglerDeploy({ args = [], spawn = spawnSync, cwd = workerDir } = {}) {
  const bin = path.join(cwd, "node_modules", ".bin", "wrangler");
  if (!fs.existsSync(bin)) {
    throw new Error(`wrangler not found at ${bin}; run npm ci first`);
  }
  const result = spawn(bin, ["deploy", ...args], { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status === null ? 1 : result.status;
}

export async function deployWithLookup({
  outDir = DEFAULT_OUT,
  args = [],
  build = buildLookup,
  spawn = spawnSync,
  warn = (msg) => console.warn(msg),
  log = (msg) => console.log(msg),
  cwd = workerDir,
} = {}) {
  await prepareLookupForDeploy({ outDir, build, warn, log });
  return runWranglerDeploy({ args, spawn, cwd });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  deployWithLookup({ args: process.argv.slice(2) }).then((code) => {
    process.exit(code);
  }).catch((err) => {
    console.error(`deploy stopped: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}
