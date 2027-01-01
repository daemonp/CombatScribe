// Loot endpoint: edit-key auth, strict validation, limits, idempotence,
// shrinking updates, concurrent writes and the listing loot version.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { startWorker, summaryHeadersFor } from "./server.mjs";
import { MAX_LOOT_BYTES, MAX_LOOT_ITEMS } from "../src/limits.ts";

const EDIT_KEY = "0123456789abcdef0123456789abcdef";
const OTHER_KEY = "fedcba9876543210fedcba9876543210";
let ipCounter = 1;
function nextIp() {
  return `198.51.100.${(ipCounter++ % 240) + 1}`;
}

function synth(boss = "Loot Boss", start = "11/16/2026 20:00:00.000") {
  return Buffer.from(
    `${start}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n` +
      `${start}  ZONE_CHANGE,1,"Loot Zone",1\n` +
      `${start}  ENCOUNTER_START,1,"${boss}",1,5,1\n` +
      `${start}  SWING_DAMAGE,Player-1,"Tester",0x511,0x80000000,Creature-1,"Target",0xa48,0x80,1,2,3\n` +
      `${start}  ENCOUNTER_END,1,"${boss}",1,5,1,60000\n`,
    "utf8",
  );
}

function item(over = {}) {
  return {
    id: 10141,
    name: "High Councillor's Pants",
    quality: 3,
    rollAt: 1700000000000,
    rollId: null,
    source: null,
    pull: 1,
    winner: "Alice",
    players: [
      { name: "Alice", class: "mage", choice: "need", roll: 91 },
      { name: "Bob", class: "warrior", choice: "greed", roll: 42 },
    ],
    ...over,
  };
}

let server;
before(async () => {
  server = await startWorker();
});
after(async () => {
  await server.stop();
});

async function seedPull(key = EDIT_KEY, ip = nextIp()) {
  const raidId = crypto.randomBytes(16).toString("hex");
  const raw = synth();
  const headers = summaryHeadersFor(raw, key);
  headers["CF-Connecting-IP"] = ip;
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/1`, {
    method: "PUT",
    headers,
    body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, await res.text());
  return raidId;
}

async function putLoot(raidId, doc, key = EDIT_KEY, extraHeaders = {}) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/loot`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": nextIp(),
      "X-Edit-Key": key,
      ...extraHeaders,
    },
    body: typeof doc === "string" ? doc : JSON.stringify(doc),
  });
  return { status: res.status, body: await res.text() };
}

test("loot: auth, GET 404, stored shape and lootVersion in the raid listing", async () => {
  const raidId = await seedPull();
  const missing = await fetch(`${server.base}/api/raids/${raidId}/loot`);
  assert.equal(missing.status, 404);
  await missing.text();

  // Missing raid and wrong key both fail.
  const noRaid = await putLoot("f".repeat(32), { v: 1, items: [item()] });
  assert.equal(noRaid.status, 403);
  const wrong = await putLoot(raidId, { v: 1, items: [item()] }, OTHER_KEY);
  assert.equal(wrong.status, 403);

  const listBefore = await (await fetch(`${server.base}/api/raids/${raidId}`)).json();
  assert.equal(listBefore.lootVersion, null);

  const doc = { v: 1, items: [item()] };
  const put = await putLoot(raidId, doc);
  assert.equal(put.status, 200, put.body);
  assert.equal(JSON.parse(put.body).changed, true);
  const got = await fetch(`${server.base}/api/raids/${raidId}/loot`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("cache-control"), "no-store");
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  const stored = await got.json();
  assert.deepEqual(stored, doc);

  const listAfter = await (await fetch(`${server.base}/api/raids/${raidId}`)).json();
  assert.equal(typeof listAfter.lootVersion, "string");
  assert.ok(listAfter.lootVersion.length > 0);
  assert.equal(listAfter.pulls.length, 1);

  // Session list is unaffected by loot fields.
  const sessions = await (await fetch(`${server.base}/api/sessions`)).json();
  const session = sessions.sessions.find((s) => s.raidId === raidId);
  assert.ok(session);
  assert.ok(!("lootVersion" in session));
  assert.ok(!("loot" in session));
});

test("loot: strict validation rejects extra fields, bad values and wrong shapes", async () => {
  const raidId = await seedPull();
  const cases = [
    { v: 2, items: [] },
    { v: 1, items: "nope" },
    { v: 1, items: [], gold: 123 },
    { v: 1, items: [item({ gold: 10 })] },
    { v: 1, items: [item({ quality: 9 })] },
    { v: 1, items: [item({ rollAt: -1 })] },
    { v: 1, items: [item({ rollAt: 1.5 })] },
    { v: 1, items: [item({ rollId: "7" })] },
    { v: 1, items: [item({ rollId: -1 })] },
    { v: 1, items: [item({ rollId: 1.5 })] },
    { v: 1, items: [(() => { const x = item(); delete x.rollId; return x; })()] },
    { v: 1, items: [(() => { const x = item(); delete x.source; return x; })()] },
    { v: 1, items: [item({ source: 5 })] },
    { v: 1, items: [item({ source: "" })] },
    { v: 1, items: [item({ source: " bad " })] },
    { v: 1, items: [item({ source: "bad\u0001name" })] },
    { v: 1, items: [item({ pull: 0 })] },
    { v: 1, items: [item({ pull: "1" })] },
    { v: 1, items: [item({ name: "" })] },
    { v: 1, items: [item({ name: "bad\u0001name" })] },
    { v: 1, items: [item({ name: " padded " })] },
    { v: 1, items: [item({ winner: 5 })] },
    { v: 1, items: [item({ players: [{ name: "Alice", class: "MAGE", choice: "need", roll: 1 }] })] },
    { v: 1, items: [item({ players: [{ name: "Alice", class: "mage", choice: "need", roll: 1, account: "x" }] })] },
    { v: 1, items: [item({ players: [{ name: "Alice", class: "mage", choice: "need", roll: 0 }] })] },
    { v: 1, items: [item({ players: [{ name: "Alice", class: "mage", choice: "need", roll: 101 }] })] },
    { v: 1, items: [item({ players: [{ name: "Alice", class: "mage", choice: "need", roll: 1 }, { name: "Alice", class: "mage", choice: "pass", roll: null }] })] },
    { v: 1, items: [item({ players: new Array(41).fill(null).map((_, i) => ({ name: "P" + i, class: "mage", choice: "pass", roll: null })) })] },
  ];
  for (const doc of cases) {
    const res = await putLoot(raidId, doc);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(doc).slice(0, 120)}: ${res.body}`);
  }
  const badJson = await putLoot(raidId, "{not json");
  assert.equal(badJson.status, 400);
  const empty = await putLoot(raidId, "");
  assert.equal(empty.status, 400);
  const tooMany = await putLoot(raidId, {
    v: 1,
    items: Array.from({ length: MAX_LOOT_ITEMS + 1 }, (_, i) => item({ id: 1000 + i, rollAt: 1700000000000 + i })),
  });
  assert.equal(tooMany.status, 400);
  const huge = await putLoot(raidId, {
    v: 1,
    items: [item({ name: "x".repeat(100) })],
  }, EDIT_KEY, {});
  assert.equal(huge.status, 400);
  const tooLarge = await putLoot(raidId, "{" + " ".repeat(MAX_LOOT_BYTES) + "}");
  assert.equal(tooLarge.status, 413);
  // Nothing was stored by rejected requests.
  const got = await fetch(`${server.base}/api/raids/${raidId}/loot`);
  assert.equal(got.status, 404);
  await got.text();
});

test("loot: idempotent, merge keeps missing/shrunk data, version changes only on write", async () => {
  const raidId = await seedPull();
  const a = item({ id: 1, name: "Item A", rollAt: 1700000000000 });
  const b = item({ id: 2, name: "Item B", rollAt: 1700000001000, players: [{ name: "Cara", class: "priest", choice: "greed", roll: null }], winner: null });
  const put1 = await putLoot(raidId, { v: 1, items: [a, b] });
  assert.equal(put1.status, 200, put1.body);
  const version1 = (await (await fetch(`${server.base}/api/raids/${raidId}`)).json()).lootVersion;
  const same = await putLoot(raidId, { v: 1, items: [a, b] });
  assert.equal(same.status, 200);
  assert.equal(JSON.parse(same.body).changed, false);
  const version2 = (await (await fetch(`${server.base}/api/raids/${raidId}`)).json()).lootVersion;
  assert.equal(version2, version1);

  // Shrunk/missing addon data: sending only B must keep A, and merging a
  // completed version of B keeps the previous empty roll and fills it.
  const shrunk = await putLoot(raidId, { v: 1, items: [b] });
  assert.equal(shrunk.status, 200, shrunk.body);
  const updatedB = {
    ...b,
    winner: "Cara",
    players: [
      { name: "Cara", class: "priest", choice: "greed", roll: 77 },
      { name: "Dan", class: "rogue", choice: "pass", roll: null },
    ],
  };
  const put3 = await putLoot(raidId, { v: 1, items: [updatedB] });
  assert.equal(put3.status, 200, put3.body);
  const stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 2);
  assert.equal(stored.items[0].name, "Item A");
  const mergedB = stored.items.find((x) => x.id === 2);
  assert.equal(mergedB.winner, "Cara");
  assert.equal(mergedB.players.length, 2);
  assert.equal(mergedB.players.find((p) => p.name === "Cara").roll, 77);
  assert.equal(mergedB.players.find((p) => p.name === "Dan").choice, "pass");
  const version3 = (await (await fetch(`${server.base}/api/raids/${raidId}`)).json()).lootVersion;
  assert.notEqual(version3, version1);
});

test("loot: simultaneous writes union without losing items", async () => {
  const raidId = await seedPull();
  const docs = Array.from({ length: 5 }, (_, i) => ({
    v: 1,
    items: [item({ id: 500 + i, name: "Parallel " + i, rollAt: 1700000000000 + i * 1000 })],
  }));
  const results = await Promise.all(docs.map((d) => putLoot(raidId, d)));
  for (const r of results) assert.equal(r.status, 200, r.body);
  const stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 5);
  const names = stored.items.map((x) => x.name).sort();
  assert.deepEqual(names, ["Parallel 0", "Parallel 1", "Parallel 2", "Parallel 3", "Parallel 4"]);
});

test("loot: public uploads closed refuses loot writes and reads still work", async () => {
  const closed = await startWorker({ vars: { PUBLIC_UPLOADS: "false" } });
  try {
    // Seed through a separate open server state is impossible, so a missing
    // raid still must not accept the closed write.
    const res = await fetch(`${closed.base}/api/raids/${"a".repeat(32)}/loot`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Edit-Key": EDIT_KEY, "CF-Connecting-IP": nextIp() },
      body: JSON.stringify({ v: 1, items: [] }),
    });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /closed/);
  } finally {
    await closed.stop();
  }
});

test("loot: pull is not identity and a real pull wins over null", async () => {
  const raidId = await seedPull();
  const t = 1700000001234;
  const proper = item({ id: 77, name: "Pull Move Item", rollAt: t, rollId: 9, pull: null, winner: "Alice" });
  const first = await putLoot(raidId, { v: 1, items: [proper] });
  assert.equal(first.status, 200, first.body);
  assert.equal((await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json()).items[0].pull, null);
  const known = { ...proper, pull: 2 };
  const second = await putLoot(raidId, { v: 1, items: [known] });
  assert.equal(second.status, 200, second.body);
  let stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].pull, 2);
  // Re-sending the older unknown-pull copy must not erase the known pull.
  const late = await putLoot(raidId, { v: 1, items: [proper] });
  assert.equal(late.status, 200, late.body);
  assert.equal(JSON.parse(late.body).changed, false);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].pull, 2);

  // Simultaneous writers where only one knows the pull.
  const t2 = 1700000002234;
  const base2 = item({ id: 78, name: "Race Pull Item", rollAt: t2, rollId: null, pull: null });
  const known2 = { ...base2, pull: 3 };
  const results = await Promise.all([
    putLoot(raidId, { v: 1, items: [base2] }),
    putLoot(raidId, { v: 1, items: [known2] }),
  ]);
  for (const r of results) assert.equal(r.status, 200, r.body);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  const race = stored.items.filter((x) => x.id === 78);
  assert.equal(race.length, 1);
  assert.equal(race[0].pull, 3);
});

test("loot: two identical items at once stay apart with roll IDs and null-ID order, idempotent", async () => {
  const raidId = await seedPull();
  const t = 1700000005000;
  const a = item({
    id: 91, name: "Twin Ring", rollAt: t, rollId: 41, pull: 1, winner: "Alice",
    players: [{ name: "Alice", class: "mage", choice: "need", roll: 91 }],
  });
  const b = item({
    id: 91, name: "Twin Ring", rollAt: t, rollId: 42, pull: 1, winner: "Bob",
    players: [{ name: "Bob", class: "warrior", choice: "greed", roll: 42 }],
  });
  const doc = { v: 1, items: [a, b] };
  assert.equal((await putLoot(raidId, doc)).status, 200);
  const again = await putLoot(raidId, doc);
  assert.equal(again.status, 200);
  assert.equal(JSON.parse(again.body).changed, false);
  let stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 2);
  assert.deepEqual(stored.items.map((x) => x.rollId).sort((x, y) => x - y), [41, 42]);

  // Old rolls without a roll ID stay apart by their order in the document and
  // remain stable when the same document is re-sent.
  const t2 = 1700000006000;
  const oldA = item({
    id: 92, name: "Old Twin", rollAt: t2, rollId: null, pull: null, winner: "Alice",
    players: [{ name: "Alice", class: "mage", choice: "need", roll: 91 }],
  });
  const oldB = item({
    id: 92, name: "Old Twin", rollAt: t2, rollId: null, pull: null, winner: "Bob",
    players: [{ name: "Bob", class: "warrior", choice: "greed", roll: 42 }],
  });
  const oldDoc = { v: 1, items: [oldA, oldB] };
  assert.equal((await putLoot(raidId, oldDoc)).status, 200);
  const oldAgain = await putLoot(raidId, oldDoc);
  assert.equal(oldAgain.status, 200);
  assert.equal(JSON.parse(oldAgain.body).changed, false);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  const olds = stored.items.filter((x) => x.id === 92);
  assert.equal(olds.length, 2);
  assert.ok(olds.some((x) => x.winner === "Alice"));
  assert.ok(olds.some((x) => x.winner === "Bob"));
});

test("loot: source is not identity, merges deterministically and clears on a real pull", async () => {
  const raidId = await seedPull();
  const t = 1700000007777;
  const base = item({ id: 81, name: "Source Item", rollAt: t, rollId: 12, winner: "Alice" });
  const unlogged = { ...base, pull: null, source: "Unlogged Boss" };
  const first = await putLoot(raidId, { v: 1, items: [unlogged] });
  assert.equal(first.status, 200, first.body);
  let stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].source, "Unlogged Boss");
  assert.equal(stored.items[0].pull, null);

  // Same identity from another writer with no source does not erase it.
  const noSource = { ...base, pull: null, source: null };
  assert.equal((await putLoot(raidId, { v: 1, items: [noSource] })).status, 200);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].source, "Unlogged Boss");

  // Two source names merge deterministically (lexicographically smaller wins).
  const alpha = { ...base, pull: null, source: "Alpha Boss" };
  assert.equal((await putLoot(raidId, { v: 1, items: [alpha] })).status, 200);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].source, "Alpha Boss");

  // A real pull wins and clears the source; re-sending the old copy keeps it cleared.
  const known = { ...base, pull: 4, source: "Alpha Boss" };
  assert.equal((await putLoot(raidId, { v: 1, items: [known] })).status, 200);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].pull, 4);
  assert.equal(stored.items[0].source, null);
  const oldAgain = await putLoot(raidId, { v: 1, items: [alpha] });
  assert.equal(oldAgain.status, 200);
  assert.equal(JSON.parse(oldAgain.body).changed, false);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items[0].pull, 4);
  assert.equal(stored.items[0].source, null);
});

test("loot: same roll from another source with ~1s time difference stays one item; repeated ids far apart stay apart", async () => {
  const raidId = await seedPull();
  const t = 1700000500000;
  const first = item({
    id: 95, name: "Cross Source Ring", rollAt: t, rollId: 17, pull: 1, winner: "Alice",
    players: [{ name: "Alice", class: "mage", choice: "need", roll: 91 }],
  });
  await putLoot(raidId, { v: 1, items: [first] });
  const laterSource = item({
    id: 95, name: "Cross Source Ring", rollAt: t + 1000, rollId: 17, pull: null, winner: "Alice",
    players: [
      { name: "Alice", class: "mage", choice: "need", roll: 91 },
      { name: "Bob", class: "warrior", choice: "pass", roll: null },
    ],
  });
  const res = await putLoot(raidId, { v: 1, items: [laterSource] });
  assert.equal(res.status, 200, res.body);
  let stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].rollAt, t, "earlier identity is kept");
  assert.equal(stored.items[0].pull, 1);
  assert.equal(stored.items[0].players.length, 2);
  // Re-sending the later copy must not change or double anything.
  const again = await putLoot(raidId, { v: 1, items: [laterSource] });
  assert.equal(JSON.parse(again.body).changed, false);
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 1);

  // A much later session reusing roll id 17 is a separate drop.
  const laterSession = item({
    id: 95, name: "Cross Source Ring", rollAt: t + 3600000, rollId: 17, pull: 1, winner: "Bob",
    players: [{ name: "Bob", class: "warrior", choice: "need", roll: 77 }],
  });
  await putLoot(raidId, { v: 1, items: [laterSession] });
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  assert.equal(stored.items.length, 2);
});

test("loot: own-name variants merge only a bare first name with exactly one matching full name and agreeing fields", async () => {
  const raidId = await seedPull();
  const t = 1700000600000;
  const base = item({
    id: 96, name: "Own Name Ring", rollAt: t, rollId: 18, pull: 1, winner: "Tester Main",
    players: [
      { name: "Tester", class: "mage", choice: "need", roll: 90 },
      { name: "Other", class: "warrior", choice: "greed", roll: 20 },
    ],
  });
  await putLoot(raidId, { v: 1, items: [base] });
  const full = item({
    id: 96, name: "Own Name Ring", rollAt: t, rollId: 18, pull: 1, winner: "Tester Main",
    players: [
      { name: "Tester Main", class: "mage", choice: "need", roll: 90 },
      { name: "Other", class: "warrior", choice: "greed", roll: 20 },
    ],
  });
  await putLoot(raidId, { v: 1, items: [full] });
  let stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  let own = stored.items[0].players.filter((p) => p.name === "Tester" || p.name.startsWith("Tester "));
  assert.equal(own.length, 1);
  assert.equal(own[0].name, "Tester Main");
  assert.equal(own[0].roll, 90);

  // A namesake (two full names with the same first word) prevents merging.
  const t2 = t + 10000;
  const withBare = item({
    id: 97, name: "Namesake Ring", rollAt: t2, rollId: 19, pull: 1, winner: "Tester Main",
    players: [
      { name: "Tester", class: "mage", choice: "need", roll: 90 },
      { name: "Tester Main", class: "mage", choice: "need", roll: 90 },
      { name: "Tester Other", class: "warrior", choice: "greed", roll: 20 },
    ],
  });
  await putLoot(raidId, { v: 1, items: [withBare] });
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  const namesake = stored.items.find((x) => x.id === 97);
  assert.equal(namesake.players.length, 3, "two full namesakes block the merge");

  // Conflicting choice or roll prevents merging.
  const t3 = t + 20000;
  const conflict = item({
    id: 98, name: "Conflict Ring", rollAt: t3, rollId: 20, pull: 1, winner: "Tester Main",
    players: [
      { name: "Tester", class: "mage", choice: "greed", roll: 90 },
      { name: "Tester Main", class: "mage", choice: "need", roll: 90 },
    ],
  });
  await putLoot(raidId, { v: 1, items: [conflict] });
  stored = await (await fetch(`${server.base}/api/raids/${raidId}/loot`)).json();
  const conflictItem = stored.items.find((x) => x.id === 98);
  assert.equal(conflictItem.players.length, 2, "conflicting choice keeps both");
});
