import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { startWorker, testdataDir, TOKEN } from "./server.mjs";

const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));

const RAID = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
const RAID_DEATHS = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7";
const RAID_XSS = "c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8";

let server;

before(async () => {
  server = await startWorker();
});

after(async () => {
  if (server) await server.stop();
});

async function putPull(raidId, n, body) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/gzip",
    },
    body: zlib.gzipSync(body),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
}

async function getJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { res, text, json };
}

function checkSecurityHeaders(res) {
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
  const version = res.headers.get("x-parser-version");
  assert.ok(version && version !== "scribe-a8034e6-pull-json-3", `parser version bumped: ${version}`);
}

test("new pull endpoints are cached, versioned and keep the existing headers", async () => {
  await putPull(RAID, 1, context);
  const base = `${server.base}/api/raids/${RAID}/pulls/1`;

  const urls = [
    ["", (j) => {
      assert.ok(j.partial && j.consumableUses && j.utility);
      assert.ok(j.players.every((p) => "petDamage" in p && p.mitigation && p.avoidance));
    }],
    ["/detail?player=Thraxx", (j) => {
      assert.equal(j.player, "Thraxx");
      assert.ok(j.opener && j.damage && j.healingTaken && j.mitigation && j.consumables);
    }],
    ["/timeline", (j) => {
      assert.ok(Array.isArray(j.buckets) && j.buckets.length === 61);
      assert.ok(j.max && Array.isArray(j.events));
    }],
    ["/auras", (j) => {
      assert.ok(j.partial && Array.isArray(j.available) && Array.isArray(j.intervals));
    }],
    ["/events?limit=5", (j) => {
      assert.equal(j.total, 35);
      assert.equal(j.events.length, 5);
      assert.equal(j.hasMore, true);
    }],
  ];
  for (const [suffix, verify] of urls) {
    const first = await getJson(base + suffix);
    assert.equal(first.res.status, 200, suffix);
    checkSecurityHeaders(first.res);
    assert.equal(first.res.headers.get("x-cache"), "miss", suffix);
    verify(first.json);
    const second = await getJson(base + suffix);
    assert.equal(second.res.status, 200, suffix);
    assert.equal(second.res.headers.get("x-cache"), "hit", suffix);
    assert.equal(second.text, first.text, suffix);
  }
});

test("main JSON new fields reconcile and detail/timeline/auras serve values over HTTP", async () => {
  const base = `${server.base}/api/raids/${RAID}/pulls/1`;
  const main = (await getJson(base)).json;
  assert.deepEqual(Object.keys(main.partial).sort(), ["buffs", "consumables", "timelineAuras"]);
  const kael = main.players.find((p) => p.name === "Kael'thar");
  assert.equal(kael.petDamage, 30450);
  assert.equal(kael.damage - kael.petDamage, 136750);
  assert.equal(kael.mitigation.damageTaken, kael.damageTaken);
  assert.equal(main.utility.dispels[0][0], "Mírelle");
  assert.deepEqual(main.utility.deaths, [["Mírelle", 1]]);

  const detail = (await getJson(`${base}/detail?player=${encodeURIComponent("Kael'thar")}`)).json;
  const kp = main.players.find((p) => p.name === "Kael'thar");
  assert.equal(detail.damage.total, kp.damage);
  assert.equal(detail.damage.abilities.reduce((a, b) => a + b[1], 0), kp.damage);
  assert.equal(detail.opener.damage[0].spell, "Aimed Shot");
  assert.equal(detail.info.itemLevel, 640);
  assert.equal(detail.consumables.total, 0);

  const timeline = (await getJson(`${base}/timeline`)).json;
  assert.equal(timeline.buckets.reduce((a, b) => a + b[1], 0), main.players.reduce((a, p) => a + p.damage, 0));
  assert.equal(timeline.buckets.reduce((a, b) => a + b[2], 0), main.players.reduce((a, p) => a + p.damageTaken, 0));
  assert.equal(timeline.buckets.reduce((a, b) => a + b[3], 0), main.players.reduce((a, p) => a + p.effectiveHealing, 0));
  assert.deepEqual(timeline.events.at(-1), [55, "death", "Mírelle died"]);

  const auras = (await getJson(`${base}/auras`)).json;
  assert.deepEqual(auras.available, ["Power Word: Shield"]);
  assert.deepEqual(auras.intervals, [["Power Word: Shield", [["Thraxx", 16.5, 60]]]]);
});

test("events endpoint pages and filters on the server and generates the cache lazily", async () => {
  await putPull(RAID, 2, acl);
  const base = `${server.base}/api/raids/${RAID}/pulls/2/events`;

  const first = await getJson(`${base}?limit=10&offset=0`);
  assert.equal(first.res.status, 200);
  assert.equal(first.res.headers.get("x-cache"), "miss");
  assert.equal(first.json.total, 150);
  assert.equal(first.json.events.length, 10);
  assert.equal(first.json.hasMore, true);

  const all = await getJson(`${base}?limit=500`);
  assert.equal(all.res.headers.get("x-cache"), "hit");
  assert.equal(all.json.events.length, 150);
  assert.equal(all.json.hasMore, false);
  assert.deepEqual(first.json.events, all.json.events.slice(0, 10));

  const second = await getJson(`${base}?limit=10&offset=10`);
  assert.equal(second.res.headers.get("x-cache"), "hit");
  assert.deepEqual(second.json.events, all.json.events.slice(10, 20));

  const last = await getJson(`${base}?limit=10&offset=140`);
  assert.equal(last.json.events.length, 10);
  assert.equal(last.json.hasMore, false);

  const beyond = await getJson(`${base}?limit=10&offset=9999`);
  assert.equal(beyond.json.events.length, 0);
  assert.equal(beyond.json.total, 150);
  assert.equal(beyond.json.hasMore, false);

  const desc = await getJson(`${base}?limit=500&order=desc`);
  assert.deepEqual(desc.json.events, all.json.events.slice().reverse());
  const descPage = await getJson(`${base}?limit=5&offset=3&order=desc`);
  assert.deepEqual(descPage.json.events, all.json.events.slice().reverse().slice(3, 8));

  const player = await getJson(`${base}?player=${encodeURIComponent("Player1 Realm")}&limit=500`);
  assert.ok(player.json.total > 0 && player.json.total < 150);
  for (const ev of player.json.events) {
    const involves = ev.type === "death"
      ? ev.player === "Player1 Realm"
      : ev.source === "Player1 Realm" || ev.target === "Player1 Realm";
    assert.ok(involves, `event not involving player: ${JSON.stringify(ev)}`);
  }

  const dmg = await getJson(`${base}?type=damage&limit=500`);
  assert.ok(dmg.json.events.length > 0);
  assert.ok(dmg.json.events.every((e) => e.type === "damage"));
  const heal = await getJson(`${base}?type=healing&limit=500`);
  assert.ok(heal.json.events.every((e) => e.type === "healing"));
  const both = await getJson(`${base}?type=damage,healing&limit=500`);
  assert.equal(both.json.total, dmg.json.total + heal.json.total);
  const aura = await getJson(`${base}?type=aura&limit=500`);
  assert.ok(aura.json.events.length > 0);
  assert.ok(aura.json.events.every((e) => e.type === "aura_gain" || e.type === "aura_fade"));
  const bothAura = await getJson(`${base}?type=aura_gain,aura_fade&limit=500`);
  assert.equal(bothAura.json.total, aura.json.total);

  const aclKey = await getJson(`${base}?mode=key&limit=500`);
  assert.equal(aclKey.json.total, 0);
  const contextEvents = `${server.base}/api/raids/${RAID}/pulls/1/events`;
  const key = await getJson(`${contextEvents}?mode=key&limit=500`);
  assert.ok(key.json.events.length > 0);
  for (const ev of key.json.events) {
    const isKey =
      ev.type === "death" || ev.type === "dispel" || ev.type === "interrupt" || ev.type === "resurrect" ||
      (ev.type === "damage" && ev.amount >= 2000 && ev.targetPlayer === true);
    assert.ok(isKey, `not a key event: ${JSON.stringify(ev)}`);
  }
  const combo = await getJson(`${contextEvents}?mode=key&player=Thraxx&type=damage&limit=500`);
  for (const ev of combo.json.events) {
    assert.equal(ev.type, "damage");
    assert.ok(ev.amount >= 2000 && ev.targetPlayer === true);
  }
});

test("deaths endpoint pages deaths and filters leading events by window, player and type", async () => {
  let raw = context.toString("utf8").split("\n");
  const insertIdx = raw.findIndex((l) => l.includes("20:05:21.000"));
  const srcDamage = raw.find((l) => l.includes("SWING_DAMAGE,") && l.includes('"Thraxx-Nebula-US"'));
  const killedBy = srcDamage
    .replace("7/27/2026 20:05:01.100-4", "7/27/2026 20:05:19.500-4")
    .replace(
      'SWING_DAMAGE,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C01,',
      'SWING_DAMAGE,Creature-0-4232-2662-31585-214502-000012AB,"Ashen Warden",0xa48,0x80,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,Creature-0-4232-2662-31585-214502-000012AB,',
    );
  const diedThraxx = '7/27/2026 20:05:20.000-4  UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,Player-1168-0A1B2C01,"Thraxx-Nebula-US",0x511,0x80000000,0';
  assert.ok(insertIdx > 0);
  raw.splice(insertIdx, 0, killedBy, diedThraxx);
  await putPull(RAID_DEATHS, 1, Buffer.from(raw.join("\n"), "utf8"));

  const base = `${server.base}/api/raids/${RAID_DEATHS}/pulls/1/deaths`;
  const first = await getJson(`${base}?limit=1&offset=0`);
  assert.equal(first.res.status, 200);
  assert.equal(first.res.headers.get("x-cache"), "miss");
  assert.equal(first.json.total, 2);
  assert.equal(first.json.deaths.length, 1);
  assert.equal(first.json.hasMore, true);
  assert.equal(first.json.deaths[0].player, "Thraxx");
  assert.equal(first.json.deaths[0].killer, "Ashen Warden");
  assert.equal(first.json.deaths[0].ability, "Auto Attack");
  assert.equal(first.json.deaths[0].amount, 12500);
  assert.equal(first.json.deaths[0].t, 20);
  checkSecurityHeaders(first.res);
  assert.ok(first.json.deaths[0].events.some((e) => e.type === "death"));
  assert.ok(first.json.deaths[0].events.some((e) => e.type === "damage" && e.source === "Thraxx" || e.type === "damage" && e.target === "Thraxx"));

  const second = await getJson(`${base}?limit=1&offset=1`);
  assert.equal(second.res.headers.get("x-cache"), "hit");
  assert.equal(second.json.deaths.length, 1);
  assert.equal(second.json.deaths[0].player, "Mírelle");
  assert.equal(second.json.hasMore, false);
  assert.ok(second.json.deaths[0].events.every((e) => e.t >= 45 && e.t <= 55));

  const filtered = await getJson(`${base}?player=${encodeURIComponent("Mírelle")}&type=healing,death&window=30`);
  assert.equal(filtered.json.total, 1);
  assert.equal(filtered.json.window, 30);
  assert.ok(filtered.json.deaths[0].events.every((e) => e.type === "healing" || e.type === "death"));

  const onlyDamage = await getJson(`${base}?type=damage&limit=10`);
  assert.ok(onlyDamage.json.deaths.every((d) => d.events.every((e) => e.type === "damage")));
  const onlyDeaths = await getJson(`${base}?type=death&limit=10`);
  assert.ok(onlyDeaths.json.deaths.every((d) => d.events.every((e) => e.type === "death")));

  const beyond = await getJson(`${base}?limit=10&offset=50`);
  assert.deepEqual(beyond.json.deaths, []);
  assert.equal(beyond.json.total, 2);
  assert.equal(beyond.json.hasMore, false);
});

test("new endpoints reject bad input and unknown players", async () => {
  const base = `${server.base}/api/raids/${RAID}/pulls/1`;
  const cases = [
    ["/events?type=bogus", 400],
    ["/events?type=damage,,healing", 400],
    ["/events?type=", 400],
    ["/events?limit=0", 400],
    ["/events?limit=501", 400],
    ["/events?limit=1.5", 400],
    ["/events?offset=-1", 400],
    ["/events?offset=abc", 400],
    ["/events?mode=key-events", 400],
    ["/events?order=newest", 400],
    [`/events?player=${"x".repeat(201)}`, 400],
    ["/events?player=", 400],
    ["/deaths?window=12", 400],
    ["/deaths?window=10s", 400],
    ["/deaths?type=aura", 400],
    ["/deaths?type=aura_gain", 400],
    ["/deaths?limit=0", 400],
    ["/deaths?limit=201", 400],
    ["/deaths?offset=-5", 400],
    ["/detail", 400],
    ["/detail?player=", 400],
    [`/detail?player=${"x".repeat(201)}`, 400],
    ["/detail?player=NotAPlayer", 404],
  ];
  for (const [suffix, status] of cases) {
    const r = await getJson(base + suffix);
    assert.equal(r.res.status, status, `${suffix}: ${r.text}`);
    assert.ok(r.json && typeof r.json.error === "string", suffix);
  }
  for (const suffix of ["/events", "/deaths", "/timeline", "/auras", "/detail?player=Thraxx"]) {
    const r = await getJson(`${server.base}/api/raids/${RAID}/pulls/7${suffix}`);
    assert.equal(r.res.status, 404, suffix);
    assert.equal(r.json.error, "pull not found");
    const post = await fetch(base + suffix, { method: "POST" });
    assert.equal(post.status, 405, suffix);
    assert.equal(post.headers.get("allow"), "GET");
    await post.text();
  }
  for (const suffix of ["/events", "/deaths", "/timeline", "/auras", "/detail?player=Thraxx"]) {
    const r = await getJson(`${server.base}/api/raids/not-a-raid-id/pulls/1${suffix}`);
    assert.equal(r.res.status, 400, suffix);
  }
});

test("script payloads in new endpoints remain JSON strings", async () => {
  const raw = sfk.toString("utf8")
    .split("Player1-Realm-Normal-EU").join('<img src=x onerror=alert(1)>')
    .split("Razorclaw the Butcher").join("<script>alert(2)</script>");
  await putPull(RAID_XSS, 1, Buffer.from(raw, "utf8"));
  const base = `${server.base}/api/raids/${RAID_XSS}/pulls/1`;
  const main = await getJson(base);
  assert.equal(main.res.status, 200);
  const name = main.json.players.find((p) => p.name.startsWith("<img")).name;
  const detail = await getJson(`${base}/detail?player=${encodeURIComponent(name)}`);
  assert.equal(detail.res.status, 200);
  assert.equal(detail.json.player, name);
  const events = await getJson(`${base}/events?limit=500`);
  assert.equal(events.res.status, 200);
  assert.ok(events.json.events.some((e) => typeof e.source === "string" && e.source.startsWith("<img")));
  assert.ok(events.json.events.some((e) => typeof e.target === "string" && e.target.startsWith("<script>")));
  const timeline = await getJson(`${base}/timeline`);
  assert.equal(timeline.res.status, 200);
  const auras = await getJson(`${base}/auras`);
  assert.equal(auras.res.status, 200);
  const deaths = await getJson(`${base}/deaths`);
  assert.equal(deaths.res.status, 200);
  for (const r of [main, detail, events, timeline, auras, deaths]) {
    assert.match(r.res.headers.get("content-type"), /^application\/json/);
  }
});
