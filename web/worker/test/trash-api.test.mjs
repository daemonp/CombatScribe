// Trash stretch storage: contract, caps, idempotency and listing alongside pulls.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { startWorker, testdataDir, EDIT_KEY } from "./server.mjs";
import { MAX_UPLOAD_PREFIX_BYTES } from "../src/logmeta.ts";

const OTHER_KEY = "fedcba9876543210fedcba9876543210";
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));

let server;
before(async () => { server = await startWorker(); });
after(async () => { if (server) await server.stop(); });

function gz(buf) { return zlib.gzipSync(buf); }
function rid() { return crypto.randomBytes(16).toString("hex"); }
function digest(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

function trashLog(extra = "") {
  return Buffer.from(
    "11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18\n" +
    '11/16/2026 23:10:56.6371  ZONE_CHANGE,33,"Shadowfang Keep",1\n' +
    '11/16/2026 23:10:57.0000  SWING_DAMAGE,Player-1000-00000002,"Player2-Realm",0x511,0x80000000,Creature-0-1-1-1-1-1,"Trash Mob",0xa48,0x80,Player-1000-00000002,0000000000000000,500,600,0,0,0,0,0,0,1,84,100,0,-1,1,2,3,4,5,6,7,-1,1,0,0,0,nil,nil,nil\n' +
    extra,
    "utf8",
  );
}

function putPull(raidId, n, body, key = EDIT_KEY) {
  const log = zlib.gunzipSync(body);
  return fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "X-Edit-Key": key,
      "CF-Connecting-IP": "198.51.100.77",
      "X-Pull-Result": "kill",
      "X-Pull-Duration-Ms": "1000",
      "X-Pull-End": "1",
      "X-Pull-Fingerprint": digest(log),
    },
    body,
  });
}

function trashHeaders(body, overrides = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body ?? []);
  let log = raw;
  try { log = zlib.gunzipSync(raw); } catch {}
  return {
    "Content-Type": "application/gzip",
    "X-Edit-Key": EDIT_KEY,
    "CF-Connecting-IP": "198.51.100.78",
    "X-Trash-Start-Ms": "1763334656000",
    "X-Trash-End-Ms": "1763334686000",
    "X-Trash-Map": "33",
    "X-Trash-Fingerprint": digest(log),
    ...overrides,
  };
}

function putTrash(raidId, n, body, opts = {}) {
  const headers = { ...trashHeaders(body, opts.overrides || {}) };
  if (opts.key !== undefined) headers["X-Edit-Key"] = opts.key;
  if (headers["X-Edit-Key"] === null) delete headers["X-Edit-Key"];
  return fetch(`${server.base}/api/raids/${raidId}/trash/${n}`, { method: "PUT", headers, body });
}

async function read(res) {
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

test("trash upload requires an existing boss upload and the raid edit key", async () => {
  const fresh = rid();
  const trash = gz(trashLog());
  let res = await read(await putTrash(fresh, 1, trash));
  assert.equal(res.status, 409, "fresh raid has no boss upload yet");
  assert.match(res.json.error, /no boss upload yet/i);
  assert.deepEqual((await read(await fetch(`${server.base}/api/raids/${fresh}`))).json.trash, []);

  const raid = rid();
  assert.equal((await putPull(raid, 1, gz(acl))).status, 201);
  res = await read(await putTrash(raid, 1, trash, { key: OTHER_KEY }));
  assert.equal(res.status, 403);
  assert.equal(res.json.error, "forbidden");
  res = await read(await putTrash(raid, 1, trash, { overrides: { "X-Edit-Key": null } }));
  assert.equal(res.status, 403);
  res = await read(await putTrash(raid, 1, trash, { overrides: { "X-Edit-Key": "not-a-key" } }));
  assert.equal(res.status, 403);
  // Nothing was stored by the rejected trash uploads.
  const list = await read(await fetch(`${server.base}/api/raids/${raid}`));
  assert.deepEqual(list.json.trash, []);
  assert.equal(list.json.pulls.length, 1);
});

test("trash upload validates headers, gzip, prefix rules and caps", async () => {
  const raid = rid();
  assert.equal((await putPull(raid, 1, gz(acl))).status, 201);

  for (const name of ["X-Trash-Start-Ms", "X-Trash-End-Ms", "X-Trash-Map", "X-Trash-Fingerprint"]) {
    const res = await read(await putTrash(raid, 1, gz(trashLog()), { overrides: { [name]: null } }));
    assert.equal(res.status, 400, name);
  }
  for (const [name, value] of [
    ["X-Trash-Start-Ms", "0"],
    ["X-Trash-Start-Ms", "abc"],
    ["X-Trash-End-Ms", "1"],
    ["X-Trash-Map", "-1"],
    ["X-Trash-Fingerprint", "XYZ"],
  ]) {
    const res = await read(await putTrash(raid, 1, gz(trashLog()), { overrides: { [name]: value } }));
    assert.equal(res.status, 400, `${name}=${value}`);
  }

  let res = await read(await putTrash(raid, 1, Buffer.from("not gzip")));
  assert.equal(res.status, 400);
  assert.equal(res.json.error, "invalid gzip");
  res = await read(await putTrash(raid, 1, gz(Buffer.alloc(0))));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /empty/);
  res = await read(await putTrash(raid, 1, gz(Buffer.from("hello world\n"))));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /not a WoW Forever combat log/);
  res = await read(await putTrash(raid, 1, gz(Buffer.from(
    '11/16/2026 23:10:56.6371  ZONE_CHANGE,33,"Shadowfang Keep",1\nSWING_DAMAGE,x\n',
  ))));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /COMBAT_LOG_VERSION/);
  res = await read(await putTrash(raid, 1, gz(trashLog(
    '11/16/2026 23:10:58.0000  ENCOUNTER_START,1,"Boss",1,5,33\n',
  ))));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /encounter lines/);

  // Prefix cap.
  const banner = "11/16/2026 23:10:56.6371  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n";
  const bombBody = gz(Buffer.concat([Buffer.from(banner), Buffer.alloc(MAX_UPLOAD_PREFIX_BYTES + 1024, 0x30)]));
  res = await read(await putTrash(raid, 1, bombBody));
  assert.equal(res.status, 400);
  assert.match(res.json.error, /prefix is too large/);

  // Compressed cap with and without Content-Length.
  const huge = Buffer.alloc(8 * 1024 * 1024 + 1, 0x41);
  res = await read(await putTrash(raid, 1, huge));
  assert.equal(res.status, 413);
  assert.match(res.json.error, /compressed upload exceeds 8 MiB/);
  const stream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(1024 * 1024).fill(0x41);
      for (let i = 0; i < 9; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  const raw = await fetch(`${server.base}/api/raids/${raid}/trash/1`, {
    method: "PUT",
    headers: trashHeaders(Buffer.alloc(0)),
    body: stream,
    duplex: "half",
  });
  const body = await raw.json();
  assert.equal(raw.status, 413);
  assert.match(body.error, /compressed upload exceeds 8 MiB/);

  res = await read(await putTrash(raid, 0, gz(trashLog())));
  assert.equal(res.status, 400);
  res = await read(await putTrash(raid, 1000, gz(trashLog())));
  assert.equal(res.status, 400);
  res = await read(await fetch(`${server.base}/api/raids/${raid}/trash/1`, { method: "DELETE" }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "PUT");
  res = await read(await fetch(`${server.base}/api/raids/${raid}/trash/1/raw`, { method: "PUT" }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");

  const list = await read(await fetch(`${server.base}/api/raids/${raid}`));
  assert.deepEqual(list.json.trash, []);
  assert.equal(list.json.pulls.length, 1);
});

test("trash upload stores, lists in time order, serves raw, is idempotent and conflicts on another fingerprint", async () => {
  const raid = rid();
  const pullBefore = await read(await fetch(`${server.base}/api/raids/${raid}`));
  assert.equal(pullBefore.json.pulls.length, 0);
  assert.equal((await putPull(raid, 1, gz(acl))).status, 201);
  const sessionsBefore = await read(await fetch(`${server.base}/api/sessions`));

  const log1 = trashLog();
  const log2 = trashLog('11/16/2026 23:11:00.0000  SWING_DAMAGE,Player-1000-00000002,"Player2-Realm",0x511,0x80000000,Creature-0-1-1-1-1-1,"Trash Mob",0xa48,0x80,Player-1000-00000002,0000000000000000,500,600,0,0,0,0,0,0,1,84,100,0,-1,1,2,3,4,5,6,7,-1,1,0,0,0,nil,nil,nil\n');
  const gz1 = gz(log1);
  const gz2 = gz(log2);

  // Upload trash 2 first, with an earlier start, then trash 1 later, to check time ordering.
  let res = await read(await putTrash(raid, 2, gz2, {
    overrides: {
      "X-Trash-Start-Ms": "1763334600000",
      "X-Trash-End-Ms": "1763334630000",
      "X-Pull-Roster": encodeURIComponent(JSON.stringify([["Player2", "warrior"]])),
    },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.trash, 2);
  assert.ok(res.json.size > 0);
  assert.ok(res.json.etag);

  res = await read(await putTrash(raid, 1, gz1, {
    overrides: { "X-Trash-Start-Ms": "1763334656000", "X-Trash-End-Ms": "1763334686000" },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.json.trash, 1);
  const etag1 = res.json.etag;
  const size1 = res.json.size;

  let list = await read(await fetch(`${server.base}/api/raids/${raid}`));
  assert.equal(list.json.pulls.length, 1);
  assert.deepEqual(list.json.trash, [
    { n: 2, startMs: 1763334600000, endMs: 1763334630000, size: list.json.trash[0].size },
    { n: 1, startMs: 1763334656000, endMs: 1763334686000, size: size1 },
  ]);

  // Session list counts and boss summary are unchanged by trash.
  const sessionsAfter = await read(await fetch(`${server.base}/api/sessions`));
  const sBefore = sessionsBefore.json.sessions.find((s) => s.raidId === raid);
  const sAfter = sessionsAfter.json.sessions.find((s) => s.raidId === raid);
  if (sBefore) {
    assert.deepEqual(
      { kills: sAfter.kills, wipes: sAfter.wipes, bosses: sAfter.bosses, totalFightMs: sAfter.totalFightMs },
      { kills: sBefore.kills, wipes: sBefore.wipes, bosses: sBefore.bosses, totalFightMs: sBefore.totalFightMs },
    );
  }

  // Raw route behaves like pulls.
  let raw = await fetch(`${server.base}/api/raids/${raid}/trash/1/raw`);
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/gzip");
  assert.equal(raw.headers.get("content-encoding"), null);
  assert.match(raw.headers.get("content-disposition"), /trash-1\.txt\.gz/);
  assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
  const rawEtag = raw.headers.get("etag");
  assert.ok(rawEtag);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())), log1);
  raw = await fetch(`${server.base}/api/raids/${raid}/trash/1/raw`, { headers: { "If-None-Match": rawEtag } });
  assert.equal(raw.status, 304);
  assert.equal(await raw.text(), "");
  raw = await fetch(`${server.base}/api/raids/${raid}/trash/9/raw`);
  assert.equal(raw.status, 404);
  assert.equal((await raw.json()).error, "trash not found");

  // Same n and fingerprint is idempotent: 200 with the same object.
  res = await read(await putTrash(raid, 1, gz1, {
    overrides: { "X-Trash-Start-Ms": "1763334656000", "X-Trash-End-Ms": "1763334686000" },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.json.etag, etag1);
  assert.equal(res.json.size, size1);

  // Same n with another fingerprint conflicts and keeps the first object.
  res = await read(await putTrash(raid, 1, gz2));
  assert.equal(res.status, 409);
  assert.match(res.json.error, /different fingerprint/);
  raw = await fetch(`${server.base}/api/raids/${raid}/trash/1/raw`);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())), log1);

  // Pull 1 and trash 1 both remain independently addressable.
  raw = await fetch(`${server.base}/api/raids/${raid}/pulls/1/raw`);
  assert.equal(raw.status, 200);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())), acl);
  list = await read(await fetch(`${server.base}/api/raids/${raid}`));
  assert.equal(list.json.pulls[0].pull, 1);
  assert.equal(list.json.trash.length, 2);
});

test("trash upload accepts real-sized bodies larger than the validation prefix", async () => {
  const raid = rid();
  assert.equal((await putPull(raid, 1, gz(acl))).status, 201);
  const sample = trashLog().toString("utf8").split("\n").find((l) => l.includes("SWING_DAMAGE,"));
  const big = trashLog().toString("utf8") + (sample + "\n").repeat(8000);
  assert.ok(Buffer.byteLength(big) > 1024 * 1024, "body exceeds the 1 MiB validation prefix");
  assert.ok(Buffer.byteLength(big) < 32 * 1024 * 1024);
  const res = await read(await putTrash(raid, 2, gz(Buffer.from(big, "utf8")), {
    overrides: { "X-Trash-Start-Ms": "1763334656000", "X-Trash-End-Ms": "1763334686000" },
  }));
  assert.equal(res.status, 200, res.text);
  assert.ok(res.json.size > 1024);
  const raw = await fetch(`${server.base}/api/raids/${raid}/trash/2/raw`);
  assert.equal(raw.status, 200);
  assert.ok(zlib.gunzipSync(Buffer.from(await raw.arrayBuffer())).length > 1024 * 1024);
});

test("trash objects do not break pull summary refresh or legacy/repair reads", async () => {
  const raid = rid();
  assert.equal((await putPull(raid, 1, gz(acl))).status, 201);
  assert.equal((await putTrash(raid, 1, gz(trashLog()))).status, 200);
  // Force a fresh raid list (bypassing the shared cache) and confirm both lists.
  const fresh = await read(await fetch(`${server.base}/api/raids/${raid}?fresh=${Date.now()}`));
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.pulls.length, 1);
  assert.equal(fresh.json.trash.length, 1);
  // Re-upload the boss pull: summary refresh still succeeds with trash present.
  assert.equal((await putPull(raid, 1, gz(context))).status, 201);
  const after = await read(await fetch(`${server.base}/api/raids/${raid}?fresh=${Date.now()}`));
  assert.equal(after.json.pulls[0].boss, "The Ashen Warden");
  assert.equal(after.json.trash.length, 1);
});
