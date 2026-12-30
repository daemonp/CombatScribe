import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLookup } from "../scripts/build-gear-lookup.mjs";
import {
  deployWithLookup,
  hasUsableLookup,
  prepareLookupForDeploy,
} from "../scripts/deploy-with-lookup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, "fixtures", "everlook");
const traitsFile = path.join(fixtureDir, "traits.json");

async function seedLookup(outDir) {
  return buildLookup({ sourceDir: fixtureDir, outDir, traitsFile });
}

test("deploy runs lookup then wrangler; plain deploy remains separate", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));
  assert.equal(pkg.scripts.deploy, "node scripts/deploy-with-lookup.mjs");
  assert.equal(pkg.scripts["build-lookup"], "node scripts/build-gear-lookup.mjs");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-lookup-ok-"));
  let built = 0;
  let called = null;
  const code = await deployWithLookup({
    outDir: out,
    args: ["--dry-run"],
    build: async (opts) => { built += 1; return seedLookup(opts.outDir); },
    spawn: (bin, args, opts) => { called = { bin, args, opts }; return { status: 0 }; },
    log: () => {},
  });
  assert.equal(code, 0);
  assert.equal(built, 1);
  assert.ok(called.bin.endsWith(path.join("node_modules", ".bin", "wrangler")));
  assert.deepEqual(called.args, ["deploy", "--dry-run"]);
  assert.equal(hasUsableLookup(out), true);
});

test("failed download keeps the last built table, warns, and deploys with it", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-lookup-keep-"));
  const seeded = await seedLookup(out);
  const before = new Map();
  for (const rel of ["gear-lookup.json", ...Object.values(seeded.manifest).filter((v) => typeof v === "string" && v.startsWith("/assets/"))]) {
    const p = path.join(out, rel.replace(/^\//, ""));
    before.set(rel, fs.readFileSync(p));
  }
  const warnings = [];
  let spawned = false;
  const code = await deployWithLookup({
    outDir: out,
    build: async () => { throw new Error("download failed: HTTP 503"); },
    warn: (m) => warnings.push(m),
    log: () => {},
    spawn: () => { spawned = true; return { status: 0 }; },
  });
  assert.equal(code, 0);
  assert.equal(spawned, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /download failed: HTTP 503/);
  assert.match(warnings[0], /Keeping the last built lookup table/);
  for (const [rel, bytes] of before) {
    assert.deepEqual(fs.readFileSync(path.join(out, rel.replace(/^\//, ""))), bytes);
  }
  assert.equal(hasUsableLookup(out), true);
});

test("failed download with no last table stops deploy instead of shipping without names", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-lookup-none-"));
  let spawned = false;
  await assert.rejects(
    deployWithLookup({
      outDir: out,
      build: async () => { throw new Error("network down"); },
      spawn: () => { spawned = true; return { status: 0 }; },
      log: () => {},
      warn: () => {},
    }),
    /No previous lookup table exists.*Plain npx wrangler deploy/,
  );
  assert.equal(spawned, false);
  assert.equal(hasUsableLookup(out), false);
});

test("hasUsableLookup rejects a missing or incomplete table", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-lookup-check-"));
  assert.equal(hasUsableLookup(out), false);
  fs.writeFileSync(path.join(out, "gear-lookup.json"), "{}");
  assert.equal(hasUsableLookup(out), false);
  fs.mkdirSync(path.join(out, "assets"), { recursive: true });
  const bad = { v: 1, build: "1.60.1.71619", items: "/assets/gear-items.0123456789abcdef.json", enchants: "/assets/gear-enchants.0123456789abcdef.json", talents: "/assets/gear-talents.0123456789abcdef.json" };
  fs.writeFileSync(path.join(out, "gear-lookup.json"), JSON.stringify(bad));
  assert.equal(hasUsableLookup(out), false);
  for (const k of ["items", "enchants", "talents"]) {
    fs.writeFileSync(path.join(out, bad[k].slice(1)), "{}");
  }
  assert.equal(hasUsableLookup(out), true);
});

test("a failed lookup build leaves an existing built table untouched", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-lookup-untouched-"));
  const seeded = await seedLookup(out);
  const manifestBefore = fs.readFileSync(path.join(out, "gear-lookup.json"), "utf8");
  const assetBefore = fs.readFileSync(path.join(out, seeded.manifest.items.slice(1)), "utf8");
  const missing = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-lookup-empty-"));
  await assert.rejects(() => buildLookup({ sourceDir: missing, outDir: out, traitsFile }), /ENOENT|no such file/);
  assert.equal(fs.readFileSync(path.join(out, "gear-lookup.json"), "utf8"), manifestBefore);
  assert.equal(fs.readFileSync(path.join(out, seeded.manifest.items.slice(1)), "utf8"), assetBefore);
  assert.deepEqual(fs.readdirSync(path.join(out, "assets")).sort(), [seeded.manifest.items, seeded.manifest.enchants, seeded.manifest.talents].map((p) => path.basename(p)).sort());
});
