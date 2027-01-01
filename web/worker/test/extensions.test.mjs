import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";
import { chromiumAvailable, launchChromium } from "./cdp.mjs";
import { PARSER_VERSION } from "../src/parser-assets.ts";

const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const sfk = fs.readFileSync(path.join(testdataDir, "sfk_boss_tail.txt"));
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));

const RAID = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
const RAID_DEATHS = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7";
const RAID_XSS = "c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8";
const BLANK_RAID = "0".repeat(32);
const hasChromium = chromiumAvailable();

let server;
let browser;
let cdp;

before(async () => {
  server = await startWorker();
  if (hasChromium) {
    browser = await launchChromium();
    cdp = browser.cdp;
    await cdp.send("Page.navigate", { url: `${server.base}/r/${BLANK_RAID}` });
    await cdp.waitFor("document.readyState === 'complete' && !!window.CslParser", { timeout: 15000 });
  }
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

async function putPull(raidId, n, body, extraHeaders = {}) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: {
      ...summaryHeadersFor(body),
      ...extraHeaders,
    },
    body: zlib.gzipSync(body),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
}

async function pullEtag(raidId, n) {
  const res = await fetch(`${server.base}/api/raids/${raidId}`);
  if (res.status !== 200) return "";
  const body = await res.json();
  const p = body.pulls.find((x) => x.pull === n);
  return p ? p.etag : "";
}

async function parseView(raidId, n, view, query = "") {
  const etag = await pullEtag(raidId, n);
  const url = `/api/raids/${raidId}/pulls/${n}/raw`;
  const params = {
    raidId,
    n,
    etag,
    url,
    view,
    query,
    priority: 0,
  };
  const expr = `(async function () {
    var p = window.CslParser;
    var params = ${JSON.stringify(params)};
    try {
      var data = ${view === "main" ? "await p.parseMain(params)" : "await p.parseLazy(params)"};
      return { ok: true, data: data };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e), status: e && e.status ? e.status : 0, code: e && e.code ? e.code : "" };
    }
  })()`;
  return cdp.evaluate(expr);
}

async function parseOk(raidId, n, view, query = "") {
  const r = await parseView(raidId, n, view, query);
  assert.equal(r.ok, true, `${view} ${query}: ${r.error}`);
  return r.data;
}

async function parseJson(raidId, n, view, query = "") {
  return parseOk(raidId, n, view, query);
}

function checkRawSecurityHeaders(res) {
  assert.equal(res.headers.get("content-type"), "application/gzip");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
}

test("browser parser views are versioned, cached locally and served from same-origin static wasm", async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  await putPull(RAID, 1, context);
  const raw = await fetch(`${server.base}/api/raids/${RAID}/pulls/1/raw`);
  assert.equal(raw.status, 200);
  checkRawSecurityHeaders(raw);
  await raw.arrayBuffer();

  const urls = [
    ["main", "", (j) => {
      assert.ok(j.partial && j.consumableUses && j.utility);
      assert.ok(j.players.every((p) => "petDamage" in p && p.mitigation && p.avoidance));
    }],
    ["detail", "player=Thraxx", (j) => {
      assert.equal(j.player, "Thraxx");
      assert.ok(j.opener && j.damage && j.healingTaken && j.mitigation && j.consumables);
    }],
    ["timeline", "", (j) => {
      assert.ok(Array.isArray(j.buckets) && j.buckets.length === 61);
      assert.ok(j.max && Array.isArray(j.events));
    }],
    ["auras", "", (j) => {
      assert.ok(j.partial && Array.isArray(j.available) && Array.isArray(j.intervals));
    }],
    ["events", "limit=5", (j) => {
      assert.equal(j.total, 35);
      assert.equal(j.events.length, 5);
      assert.equal(j.hasMore, true);
    }],
    ["gear", "", (j) => {
      assert.ok(Array.isArray(j.players));
      assert.ok(j.players.length > 0);
      for (const p of j.players) {
        assert.ok(p.status === "known" || p.status === "unknown");
        if (p.status === "unknown") {
          assert.equal(p.gear, null);
          assert.equal(p.worldBuffs, null);
        } else {
          assert.ok(Array.isArray(p.gear) && Array.isArray(p.talents));
          assert.ok(Array.isArray(p.auras) && Array.isArray(p.worldBuffs));
          assert.ok(Array.isArray(p.worldBuffLosses));
        }
      }
    }],
  ];
  for (const [view, query, verify] of urls) {
    const first = await parseJson(RAID, 1, view, query);
    verify(first);
    const second = await parseJson(RAID, 1, view, query);
    assert.deepEqual(second, first, `${view}: ${query}`);
  }
  const entries = await cdp.evaluate("window.CslParser.cache.entries()");
  const myEntries = entries.filter((e) => e.raidId === RAID);
  assert.ok(myEntries.length >= urls.length);
  for (const e of myEntries) {
    assert.equal(e.version, PARSER_VERSION);
    assert.match(e.key, new RegExp(`/${PARSER_VERSION}/`));
  }
  assert.equal(await cdp.evaluate("window.CslParser.version"), PARSER_VERSION);
  const wasm = await fetch(`${server.base}${await cdp.evaluate("window.CslParser.wasmUrl")}`);
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  assert.match(wasm.headers.get("cache-control") || "", /immutable/);
  assert.equal(wasm.headers.get("x-content-type-options"), "nosniff");
  await wasm.arrayBuffer();
});

test("main JSON new fields reconcile and detail/timeline/auras match", async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const main = await parseJson(RAID, 1, "main");
  assert.deepEqual(Object.keys(main.partial).sort(), ["buffs", "consumables", "timelineAuras"]);
  const kael = main.players.find((p) => p.name === "Kael'thar");
  assert.equal(kael.petDamage, 30450);
  assert.equal(kael.damage - kael.petDamage, 136750);
  assert.equal(kael.mitigation.damageTaken, kael.damageTaken);
  assert.equal(main.utility.dispels[0][0], "Mírelle");
  assert.deepEqual(main.utility.deaths, [["Mírelle", 1]]);

  const detail = await parseJson(RAID, 1, "detail", "player=" + encodeURIComponent("Kael'thar"));
  const kp = main.players.find((p) => p.name === "Kael'thar");
  assert.equal(detail.damage.total, kp.damage);
  assert.equal(detail.damage.abilities.reduce((a, b) => a + b[1], 0), kp.damage);
  assert.equal(detail.opener.damage[0].spell, "Aimed Shot");
  assert.equal(detail.info.itemLevel, 640);
  assert.equal(detail.consumables.total, 0);

  const timeline = await parseJson(RAID, 1, "timeline");
  assert.equal(timeline.buckets.reduce((a, b) => a + b[1], 0), main.players.reduce((a, p) => a + p.damage, 0));
  assert.equal(timeline.buckets.reduce((a, b) => a + b[2], 0), main.players.reduce((a, p) => a + p.damageTaken, 0));
  assert.equal(timeline.buckets.reduce((a, b) => a + b[3], 0), main.players.reduce((a, p) => a + p.effectiveHealing, 0));
  assert.deepEqual(timeline.events.at(-1), [55, "death", "Mírelle died"]);

  const auras = await parseJson(RAID, 1, "auras");
  assert.deepEqual(auras.available, ["Power Word: Shield"]);
  assert.deepEqual(auras.intervals, [["Power Word: Shield", [["Thraxx", 16.5, 60]]]]);
});

test("events views page and filter locally over the cached parse", async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  await putPull(RAID, 2, acl);
  const get = (query) => parseJson(RAID, 2, "events", query);

  const first = await get("limit=10&offset=0");
  assert.equal(first.total, 150);
  assert.equal(first.events.length, 10);
  assert.equal(first.hasMore, true);

  const all = await get("limit=500");
  assert.equal(all.events.length, 150);
  assert.equal(all.hasMore, false);
  assert.deepEqual(first.events, all.events.slice(0, 10));

  const second = await get("limit=10&offset=10");
  assert.deepEqual(second.events, all.events.slice(10, 20));

  const last = await get("limit=10&offset=140");
  assert.equal(last.events.length, 10);
  assert.equal(last.hasMore, false);

  const beyond = await get("limit=10&offset=9999");
  assert.equal(beyond.events.length, 0);
  assert.equal(beyond.total, 150);
  assert.equal(beyond.hasMore, false);

  const desc = await get("limit=500&order=desc");
  assert.deepEqual(desc.events, all.events.slice().reverse());
  const descPage = await get("limit=5&offset=3&order=desc");
  assert.deepEqual(descPage.events, all.events.slice().reverse().slice(3, 8));

  const player = await get("player=" + encodeURIComponent("Player1 Realm") + "&limit=500");
  assert.ok(player.total > 0 && player.total < 150);
  for (const ev of player.events) {
    const involves = ev.type === "death"
      ? ev.player === "Player1 Realm"
      : ev.source === "Player1 Realm" || ev.target === "Player1 Realm";
    assert.ok(involves, `event not involving player: ${JSON.stringify(ev)}`);
  }

  const dmg = await get("type=damage&limit=500");
  assert.ok(dmg.events.length > 0);
  assert.ok(dmg.events.every((e) => e.type === "damage"));
  const heal = await get("type=healing&limit=500");
  assert.ok(heal.events.every((e) => e.type === "healing"));
  const both = await get("type=damage,healing&limit=500");
  assert.equal(both.total, dmg.total + heal.total);
  const aura = await get("type=aura&limit=500");
  assert.ok(aura.events.length > 0);
  assert.ok(aura.events.every((e) => e.type === "aura_gain" || e.type === "aura_fade"));
  const bothAura = await get("type=aura_gain,aura_fade&limit=500");
  assert.equal(bothAura.total, aura.total);

  const aclKey = await get("mode=key&limit=500");
  assert.equal(aclKey.total, 0);
  const key = await parseJson(RAID, 1, "events", "mode=key&limit=500");
  assert.ok(key.events.length > 0);
  for (const ev of key.events) {
    const isKey =
      ev.type === "death" || ev.type === "dispel" || ev.type === "interrupt" || ev.type === "resurrect" ||
      (ev.type === "damage" && ev.amount >= 2000 && ev.targetPlayer === true);
    assert.ok(isKey, `not a key event: ${JSON.stringify(ev)}`);
  }
  const combo = await parseJson(RAID, 1, "events", "mode=key&player=Thraxx&type=damage&limit=500");
  for (const ev of combo.events) {
    assert.equal(ev.type, "damage");
    assert.ok(ev.amount >= 2000 && ev.targetPlayer === true);
  }
  const entries = await cdp.evaluate("window.CslParser.cache.entries()");
  assert.ok(entries.some((e) => e.raidId === RAID && e.pull === 2 && e.view.startsWith("events")));
});

test("deaths view pages deaths and filters leading events by window, player and type", async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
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
  const get = (query) => parseJson(RAID_DEATHS, 1, "deaths", query);

  const first = await get("limit=1&offset=0");
  assert.equal(first.total, 2);
  assert.equal(first.deaths.length, 1);
  assert.equal(first.hasMore, true);
  assert.equal(first.deaths[0].player, "Thraxx");
  assert.equal(first.deaths[0].killer, "Ashen Warden");
  assert.equal(first.deaths[0].ability, "Auto Attack");
  assert.equal(first.deaths[0].amount, 12500);
  assert.equal(first.deaths[0].t, 20);
  assert.ok(first.deaths[0].events.some((e) => e.type === "death"));
  assert.ok(first.deaths[0].events.some((e) => (e.type === "damage" && e.source === "Thraxx") || (e.type === "damage" && e.target === "Thraxx")));

  const second = await get("limit=1&offset=1");
  assert.equal(second.deaths.length, 1);
  assert.equal(second.deaths[0].player, "Mírelle");
  assert.equal(second.hasMore, false);
  assert.ok(second.deaths[0].events.every((e) => e.t >= 45 && e.t <= 55));

  const filtered = await get("player=" + encodeURIComponent("Mírelle") + "&type=healing,death&window=30");
  assert.equal(filtered.total, 1);
  assert.equal(filtered.window, 30);
  assert.ok(filtered.deaths[0].events.every((e) => e.type === "healing" || e.type === "death"));

  const onlyDamage = await get("type=damage&limit=10");
  assert.ok(onlyDamage.deaths.every((d) => d.events.every((e) => e.type === "damage")));
  const onlyDeaths = await get("type=death&limit=10");
  assert.ok(onlyDeaths.deaths.every((d) => d.events.every((e) => e.type === "death")));

  const beyond = await get("limit=10&offset=50");
  assert.deepEqual(beyond.deaths, []);
  assert.equal(beyond.total, 2);
  assert.equal(beyond.hasMore, false);
});

test("parser lazy views reject bad input and unknown players", async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const cases = [
    ["events", "type=bogus", 400],
    ["events", "type=damage,,healing", 400],
    ["events", "type=", 400],
    ["events", "limit=0", 400],
    ["events", "limit=501", 400],
    ["events", "limit=1.5", 400],
    ["events", "offset=-1", 400],
    ["events", "offset=abc", 400],
    ["events", "mode=key-events", 400],
    ["events", "order=newest", 400],
    ["events", "player=" + "x".repeat(201), 400],
    ["events", "player=", 400],
    ["deaths", "window=12", 400],
    ["deaths", "window=10s", 400],
    ["deaths", "type=aura", 400],
    ["deaths", "type=aura_gain", 400],
    ["deaths", "limit=0", 400],
    ["deaths", "limit=201", 400],
    ["deaths", "offset=-5", 400],
    ["detail", "", 400],
    ["detail", "player=", 400],
    ["detail", "player=" + "x".repeat(201), 400],
    ["detail", "player=NotAPlayer", 404],
  ];
  for (const [view, query, status] of cases) {
    const r = await parseView(RAID, 1, view, query);
    assert.equal(r.ok, false, `${view}?${query}`);
    assert.equal(r.status, status, `${view}?${query}: ${r.error}`);
    assert.ok(typeof r.error === "string" && r.error.length > 0, `${view}?${query}`);
  }
  for (const view of ["events", "deaths", "timeline", "auras", "detail"]) {
    const query = view === "detail" ? "player=Thraxx" : "";
    const r = await parseView(RAID, 7, view, query);
    assert.equal(r.ok, false, view);
    assert.equal(r.status, 404, view);
    assert.equal(r.error, "pull not found", view);
  }
  for (const view of ["events", "deaths", "timeline", "auras", "detail"]) {
    const query = view === "detail" ? "player=Thraxx" : "";
    const r = await parseView("not-a-raid-id", 1, view, query);
    assert.equal(r.ok, false, view);
    assert.equal(r.status, 400, view);
  }
});

test("script payloads in parser views remain JSON strings", async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raw = sfk.toString("utf8")
    .split("Player1-Realm-Normal-EU").join('<img src=x onerror=alert(1)>')
    .split("Razorclaw the Butcher").join("<script>alert(2)</script>");
  await putPull(RAID_XSS, 1, Buffer.from(raw, "utf8"));
  const main = await parseJson(RAID_XSS, 1, "main");
  const name = main.players.find((p) => p.name.startsWith("<img")).name;
  const detail = await parseJson(RAID_XSS, 1, "detail", "player=" + encodeURIComponent(name));
  assert.equal(detail.player, name);
  const events = await parseJson(RAID_XSS, 1, "events", "limit=500");
  assert.ok(events.events.some((e) => typeof e.source === "string" && e.source.startsWith("<img")));
  assert.ok(events.events.some((e) => typeof e.target === "string" && e.target.startsWith("<script>")));
  await parseOk(RAID_XSS, 1, "timeline");
  await parseOk(RAID_XSS, 1, "auras");
  await parseOk(RAID_XSS, 1, "deaths");
  assert.equal(typeof main.encounter.name, "string");
  assert.equal(main.encounter.name, "<script>alert(2)</script>");
  const rawRes = await fetch(`${server.base}/api/raids/${RAID_XSS}/pulls/1/raw`);
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers.get("content-type"), "application/gzip");
  await rawRes.arrayBuffer();
});
