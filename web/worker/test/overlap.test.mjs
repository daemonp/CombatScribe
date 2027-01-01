// Overlapping uploaded boss pulls: Run overview counts shared seconds once
// while each pull's own page stays unchanged.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const contextFixture = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"), "utf8");
const wasmModule = new WebAssembly.Module(fs.readFileSync(path.join(testdataDir, "..", "out", "scribe_parser.wasm")));

function parseRawWasm(raw) {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  const inPtr = e.blood_alloc(raw.length, 16) >>> 0;
  const outCap = 1024 * 1024;
  const outPtr = e.blood_alloc(outCap, 16) >>> 0;
  new Uint8Array(e.memory.buffer, inPtr, raw.length).set(raw);
  const rc = e.scribe_parse_json(inPtr, raw.length, outPtr, outCap);
  assert.ok(rc > 0, `parse rc ${rc}`);
  return JSON.parse(Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc)).toString("utf8"));
}

function potionLine(ts, guid, name, itemId, item) {
  return `${ts}  SPELL_CAST_SUCCESS,${guid},"${name}",0x512,0x80000000,0000000000000000,"nil",0x80000000,0x80000000,${itemId},"${item}",0x1,${guid},0000000000000000,1500,1500,430,26,792,0,0,0,3,100,100,0,-31.44,1862.78`;
}
function flaskLine(ts, guid, name, itemId, item) {
  return `${ts}  SPELL_AURA_APPLIED,${guid},"${name}",0x512,0x80000000,${guid},"${name}",0x512,0x80000000,${itemId},"${item}",0x1,BUFF`;
}
function contextWithConsumables() {
  const lines = contextFixture.split("\n");
  const idx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  const insert = [
    flaskLine("7/27/2026 20:05:20.000-4", "Player-1168-0A1B2C01", "Thraxx-Nebula-US", 17626, "Flask of the Titans"),
    flaskLine("7/27/2026 20:05:21.000-4", "Player-1168-0A1B2C02", "Mírelle-Nebula-US", 17626, "Flask of the Titans"),
    potionLine("7/27/2026 20:05:30.000-4", "Player-1168-0A1B2C01", "Thraxx-Nebula-US", 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:31.000-4", "Player-1168-0A1B2C02", "Mírelle-Nebula-US", 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:32.000-4", "Player-1168-0A1B2C03", "Kael'thar-Nebula-US", 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:40.000-4", "Player-1168-0A1B2C01", "Thraxx-Nebula-US", 17530, "Major Mana Potion"),
  ];
  lines.splice(idx, 0, ...insert);
  return lines.join("\n");
}
function extraDamageLine() {
  const sample = contextFixture.split("\n").find((l) => l.includes("SWING_DAMAGE,"));
  const body = sample.slice(sample.indexOf("SWING_DAMAGE,"));
  return "7/27/2026 20:06:10.000-4  " + body;
}
function pullB() {
  return Buffer.from(
    contextWithConsumables()
      .replace("7/27/2026 20:05:00.000-4  ENCOUNTER_START", "7/27/2026 20:05:30.000-4  ENCOUNTER_START")
      .replace("7/27/2026 20:06:00.000-4  ENCOUNTER_END", "7/27/2026 20:06:30.000-4  ENCOUNTER_END")
      .replace(/\n$/, "\n" + extraDamageLine() + "\n"),
    "utf8",
  );
}
function pullBSharedOnly() {
  return Buffer.from(
    contextWithConsumables()
      .replace("7/27/2026 20:05:00.000-4  ENCOUNTER_START", "7/27/2026 20:05:30.000-4  ENCOUNTER_START"),
    "utf8",
  );
}
function totals(parsed) {
  return {
    damage: parsed.players.reduce((a, p) => a + p.damage, 0),
    healing: parsed.players.reduce((a, p) => a + p.effectiveHealing, 0),
    deaths: parsed.deaths.length,
    consumes: parsed.consumableUses.length,
  };
}

let server;
let browser;
let cdp;

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
});
after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

async function upload(raidId, n, raw) {
  const gz = zlib.gzipSync(raw);
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: summaryHeadersFor(gz),
    body: gz,
  });
  assert.equal(res.status, 201, await res.clone().text());
  await res.text();
}

test("overlapping bosses count shared damage, healing, deaths and consumables once in Run overview only", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const rawA = Buffer.from(contextWithConsumables(), "utf8");
  const rawB = pullB();
  const parsedA = parseRawWasm(rawA);
  const parsedB = parseRawWasm(rawB);
  const parsedBShared = parseRawWasm(pullBSharedOnly());
  const tA = totals(parsedA);
  const tB = totals(parsedB);
  const tBS = totals(parsedBShared);
  const expected = {
    damage: tA.damage + (tB.damage - tBS.damage),
    healing: tA.healing + (tB.healing - tBS.healing),
    deaths: tA.deaths + (tB.deaths - tBS.deaths),
    consumes: tA.consumes + (tB.consumes - tBS.consumes),
  };
  assert.ok(tB.damage > tBS.damage, "pull B has a unique hit after the shared seconds");
  assert.ok(tB.deaths === tBS.deaths, "pull B death is inside the shared seconds");
  assert.ok(tB.consumes === tBS.consumes, "pull B consumables are inside the shared seconds");

  const raid = crypto.randomBytes(16).toString("hex");
  await upload(raid, 1, rawA);
  await upload(raid, 2, rawB);
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}` });
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 30000 });
  await cdp.waitFor('document.querySelectorAll("#overview-pulls tbody tr").length === 2', { timeout: 10000 });

  const overview = await cdp.evaluate('(function () { return { summary: document.getElementById("summary").textContent, damageSub: document.getElementById("overview-damage-sub").textContent, healingSub: document.getElementById("overview-healing-sub").textContent, deaths: document.getElementById("overview-deaths").textContent, tlDamage: Array.from(document.querySelectorAll("#overview-timeline-chart .overview-segment-series[data-series=dps] path.series-line")).length }; })()'.replace("Array.from(document.querySelectorAll(\"#overview-timeline-chart .overview-segment-series[data-series=dps] path.series-line\")).length", "document.getElementById('overview-timeline-chart')._model ? document.getElementById('overview-timeline-chart')._model.segments.filter(function(s){return s.trash!==true;}).reduce(function(a,s){return a+s.points.reduce(function(b,p){return b+p.damage;},0);},0) : -1"));
  const parseNum = (s) => Number(String(s).replace(/,/g, ""));
  const damageTotal = parseNum((/^([\d,]+) total/.exec(overview.damageSub) || [])[1]);
  assert.equal(damageTotal, expected.damage, `damage overview ${overview.damageSub}`);
  const healingTotal = parseNum((/^([\d,]+) effective/.exec(overview.healingSub) || [])[1]);
  assert.equal(healingTotal, expected.healing, `healing overview ${overview.healingSub}`);
  assert.ok(damageTotal < tA.damage + tB.damage, "shared damage is not counted twice");
  assert.equal(overview.tlDamage, expected.damage, "overview timeline damage also shared once");
  assert.match(overview.deaths, new RegExp(String(expected.deaths) + (expected.deaths === 1 ? " death" : " deaths")));
  assert.ok(!overview.deaths.includes(String(tA.deaths + tB.deaths) + " deaths"), overview.deaths);

  await cdp.evaluate('document.querySelector("#tab-btn-consumes").click(); true');
  await cdp.waitFor('document.getElementById("consumables-body").textContent.includes("uses")', { timeout: 15000 });
  const consumesSub = await cdp.evaluate('document.querySelector("#consumables-body .panel-sub").textContent');
  assert.match(consumesSub, new RegExp("^" + expected.consumes + " uses"));
  assert.ok(!consumesSub.startsWith(String(tA.consumes + tB.consumes) + " uses"), consumesSub);
  await cdp.evaluate('document.querySelector("#tab-btn-deathlog").click(); true');
  await cdp.waitFor('document.getElementById("deathlog-body").textContent.includes("death")', { timeout: 15000 });
  const deathSub = await cdp.evaluate('document.querySelector("#deathlog-body .panel-sub").textContent');
  assert.match(deathSub, new RegExp("^" + expected.deaths + " death"));

  // Each pull's own page stays unchanged.
  await cdp.evaluate('document.querySelectorAll("#pulls button[data-pull]")[1].click(); true');
  await cdp.waitFor('document.getElementById("summary").textContent.includes("The Ashen Warden") && document.getElementById("summary").textContent.includes("Pull 2")', { timeout: 15000 });
  const pullSummary = await cdp.evaluate('document.getElementById("summary").textContent');
  assert.ok(pullSummary.includes(tB.damage.toLocaleString("en-US")), `pull B page keeps full damage: ${pullSummary}`);
  await cdp.evaluate('document.querySelector("#tab-btn-deathlog").click(); true');
  await cdp.waitFor('document.getElementById("deathlog-body").textContent.includes("1 death")', { timeout: 10000 });
  await cdp.evaluate('document.querySelector("#tab-btn-consumes").click(); true');
  await cdp.waitFor('document.getElementById("consumables-body").textContent.includes("uses")', { timeout: 10000 });
  assert.match(await cdp.evaluate('document.querySelector("#consumables-body .panel-sub").textContent'), new RegExp("^" + tB.consumes + " uses"));
});
