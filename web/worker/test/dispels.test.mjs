// Dispel timeline lanes, breakdown detail, utility links, event filters and
// parser-count parity on public fixtures and synthetic invented logs.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const fixture = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const aclFixture = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const wasmModule = new WebAssembly.Module(fs.readFileSync(path.join(testdataDir, "..", "out", "scribe_parser.wasm")));

function parseRawWasm(raw) {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
  const inPtr = e.blood_alloc(raw.length, 16) >>> 0;
  assert.ok(inPtr > 0);
  new Uint8Array(e.memory.buffer, inPtr, raw.length).set(raw);
  let outCap = 256 * 1024;
  let outPtr = e.blood_alloc(outCap, 16) >>> 0;
  let rc = e.scribe_parse_json(inPtr, raw.length, outPtr, outCap);
  if (rc === -3) {
    const need = Number(new DataView(e.memory.buffer).getBigUint64(outPtr, true));
    outCap = need + 16;
    outPtr = e.blood_alloc(outCap, 16) >>> 0;
    rc = e.scribe_parse_json(inPtr, raw.length, outPtr, outCap);
  }
  assert.ok(rc > 0, `parse rc ${rc}`);
  return JSON.parse(Buffer.from(new Uint8Array(e.memory.buffer, outPtr, rc)).toString("utf8"));
}

function pad2(n) { return String(n).padStart(2, "0"); }
function stamp(secondsFromStart) {
  const total = 5 * 60 + secondsFromStart;
  return `7/27/2026 20:${pad2(Math.floor(total / 60))}:${pad2(total % 60)}.000-4`;
}

function synthDispelLog({ zone = "Dispel Test Zone", boss = "Dispel Boss", counts = [1], duration = 60, namePrefix = "Caster" } = {}) {
  const ts0 = stamp(0);
  const names = counts.map((_, i) => `${namePrefix}${pad2(i + 1)}`);
  const lines = [
    `${ts0}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,12.0.0,PROJECT_ID,1`,
    `${ts0}  ZONE_CHANGE,2769,"${zone}",16`,
    `${ts0}  ENCOUNTER_START,9999,"${boss}",15,3,2769`,
    `${stamp(1)}  SWING_DAMAGE,Player-1-00000001,"Tank",0x511,0x80000000,Creature-0-1-1-1-1-00000001,"${boss}",0xa48,0x80,Player-1-00000001,0000000000000000,100,100,1,0,0,0,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`,
  ];
  const timed = [];
  for (let i = 0; i < counts.length; i++) {
    const name = names[i];
    const guid = `Player-1-${(0x100 + i).toString(16).padStart(8, "0")}`;
    lines.push(`${stamp(1)}  SWING_DAMAGE,${guid},"${name}",0x511,0x80000000,Creature-0-1-1-1-1-00000001,"${boss}",0xa48,0x80,${guid},0000000000000000,100,100,1,0,0,0,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`);
    for (let j = 0; j < counts[i]; j++) {
      const t = 2 + ((i * 17 + j * 11) % Math.max(1, duration - 4));
      const targetGuid = j % 2 === 0 ? "Player-1-00000001" : `Player-1-${(0x100 + ((i + 1) % counts.length)).toString(16).padStart(8, "0")}`;
      const targetName = j % 2 === 0 ? "Tank" : names[(i + 1) % counts.length];
      const spell = j % 3 === 0 ? "Purify" : j % 3 === 1 ? "Cleanse" : "Abolish Disease";
      const debuff = `Debuff ${j % 4}`;
      // Keep combat active across long gaps; dispels alone do not reset idle combat.
      timed.push([t, `${stamp(t)}  SWING_DAMAGE,Player-1-00000001,"Tank",0x511,0x80000000,Creature-0-1-1-1-1-00000001,"${boss}",0xa48,0x80,Player-1-00000001,0000000000000000,100,100,1,0,0,0,0,0,0,1,84,100,0,0,0,0,0,0,100,200,-1,1,0,0,0,nil,nil,nil`]);
      timed.push([t, `${stamp(t)}  SPELL_DISPEL,${guid},"${name}",0x511,0x80000000,${targetGuid},"${targetName}",0x511,0x80000000,527,"${spell}",0x2,371995,"${debuff}",0x8,DEBUFF`]);
    }
  }
  timed.sort((a, b) => a[0] - b[0]);
  for (const [, line] of timed) lines.push(line);
  lines.push(`${stamp(duration)}  ENCOUNTER_END,9999,"${boss}",15,3,1,${duration * 1000}`);
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

let server;
let browser;
let cdp;

async function upload(raidId, raw, n = 1) {
  const res = await fetch(`${server.base}/api/raids/${raidId}/pulls/${n}`, {
    method: "PUT",
    headers: summaryHeadersFor(raw),
    body: zlib.gzipSync(raw),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
}

async function openTimeline(raidId, hash = "#pull=1") {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}${hash}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('timeline-chart')", { timeout: 15000 });
  await cdp.waitFor("document.querySelectorAll('#pulls button[data-pull]').length > 0", { timeout: 15000 });
  await cdp.evaluate('document.getElementById("tab-btn-timeline").click(); true');
  await cdp.waitFor('!!document.querySelector("#timeline-chart[data-timeline-loaded=\\"1\\"] svg") && !!document.querySelector("#timeline-trackers .dispel-lane-group")', { timeout: 20000, label: "timeline dispels" });
  await sleep(300);
}

async function closeDetail() {
  await cdp.evaluate('document.getElementById("detail-close").click(); true');
  await cdp.waitFor('!document.getElementById("detail-dialog").open', { timeout: 5000 });
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  await cdp.send("Page.bringToFront").catch(() => {});
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("public fixture: dispel lanes, breakdown, utility click, player detail and filters match parser", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const parsed = parseRawWasm(fixture);
  assert.equal(parsed.dispels.length, 1);
  assert.equal(parsed.utility.dispels.reduce((a, r) => a + r[1], 0), parsed.dispels.length);
  const raidId = crypto.randomBytes(16).toString("hex");
  await upload(raidId, fixture);
  await openTimeline(raidId);

  const info = await cdp.evaluate(`(function () {
    var group = document.querySelector('#timeline-trackers .dispel-lane-group');
    var row = group.querySelector('.dispel-lane-row[data-caster="Mírelle"]');
    var label = row.querySelector('button.lane-label');
    var plot = row.querySelector('.lane-plot');
    var mark = row.querySelector('.dispel-mark');
    var grid = document.querySelector('#timeline-chart svg .chart-grid');
    var trackers = document.getElementById('timeline-trackers');
    return {
      total: group.getAttribute('data-dispel-total'),
      laneCount: group.getAttribute('data-dispel-lanes'),
      summary: group.querySelector('.panel-sub').textContent,
      caster: row.getAttribute('data-caster'),
      count: row.getAttribute('data-count'),
      countText: row.querySelector('.lane-count').textContent,
      labelTag: label.tagName,
      labelCls: label.className,
      markCls: mark.getAttribute('class'),
      markCount: row.querySelectorAll('.dispel-mark').length,
      aria: mark.getAttribute('aria-label'),
      tagName: mark.tagName,
      tabindex: mark.getAttribute('tabindex'),
      labelRect: label.getBoundingClientRect().toJSON(),
      plotRect: plot.getBoundingClientRect().toJSON(),
      gridX1: Number(grid.getAttribute('x1')),
      trackersLeft: trackers.getBoundingClientRect().left,
      chartSvgLeft: document.querySelector('#timeline-chart svg').getBoundingClientRect().left
    };
  })()`);
  assert.equal(info.total, "1");
  assert.equal(info.laneCount, "1");
  assert.equal(info.summary, "1 total");
  assert.equal(info.caster, "Mírelle");
  assert.equal(info.count, "1");
  assert.equal(info.countText, "1");
  assert.equal(info.labelTag, "BUTTON");
  assert.match(info.labelCls, /\bcls-[a-z]+\b/);
  assert.match(info.markCls, /\bcls-[a-z]+\b/);
  assert.equal(info.markCount, 1);
  assert.equal(info.aria, "0:36 · Mírelle dispels Creeping Blight on Thraxx");
  assert.equal(info.tagName.toLowerCase(), "rect");
  assert.equal(info.tabindex, "0");
  // Label column is outside the plot and its width matches the chart plot left margin.
  assert.ok(info.labelRect.right <= info.plotRect.left + 1, `${info.labelRect.right} > ${info.plotRect.left}`);
  assert.ok(Math.abs((info.plotRect.left - info.trackersLeft) - info.gridX1) <= 1.5, `plot left ${info.plotRect.left - info.trackersLeft} vs chart ${info.gridX1}`);

  // Keyboard focus and pointer hover show time, spell and target.
  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-mark\').focus(); true');
  await cdp.waitFor("document.querySelector('#timeline-trackers .lane-readout').hidden === false");
  assert.equal(await cdp.evaluate("document.querySelector('#timeline-trackers .lane-readout').textContent"), "0:36 · Mírelle dispels Creeping Blight on Thraxx");
  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-mark\').blur(); true');
  assert.equal(await cdp.evaluate("document.querySelector('#timeline-trackers .lane-readout').hidden"), true);
  const box = await cdp.evaluate('(function(){ var r=document.querySelector("#timeline-trackers .dispel-mark").getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()');
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await cdp.waitFor("document.querySelector('#timeline-trackers .lane-readout').hidden === false && document.querySelector('#timeline-trackers .lane-readout').textContent.includes('Mírelle dispels Creeping Blight on Thraxx')");
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });

  // Legend toggle still hides and restores the dispel lanes.
  await cdp.evaluate('document.querySelector(\'#timeline-legend button[data-series="dispels"]\').click(); true');
  await cdp.waitFor('!document.querySelector("#timeline-trackers .dispel-lane-group")');
  await cdp.evaluate('document.querySelector(\'#timeline-legend button[data-series="dispels"]\').click(); true');
  await cdp.waitFor('!!document.querySelector("#timeline-trackers .dispel-lane-group")');

  // Clicking the lane name opens the Dispel Breakdown.
  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-lane-row[data-caster="Mírelle"] button.lane-label\').click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent.includes("Dispel Breakdown")');
  let body = await cdp.evaluate('document.getElementById("detail-body").innerText');
  assert.match(body, /Total Dispels: 1/);
  assert.match(body, /By Spell[\s\S]*Creeping Blight[\s\S]*1/);
  assert.match(body, /Top Targets[\s\S]*Thraxx[\s\S]*1/);
  assert.match(body, /0:36[\s\S]*Creeping Blight[\s\S]*Thraxx/);
  await closeDetail();

  // Utility panel row opens the same breakdown.
  await cdp.evaluate('document.getElementById("tab-btn-utility").click(); true');
  await cdp.waitFor('document.querySelectorAll("#utility-body .utility-row").length > 0');
  const clickedUtility = await cdp.evaluate(`(function(){
    var row = Array.from(document.querySelectorAll('#utility-body .utility-row')).find(function (b) { return b.textContent.indexOf('Mírelle') !== -1 && b.closest('.utility-panel').textContent.indexOf('Dispels/Decurses') !== -1; });
    if (!row) return false; row.click(); return true;
  })()`);
  assert.equal(clickedUtility, true);
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent.includes("Dispel Breakdown")');
  body = await cdp.evaluate('document.getElementById("detail-body").innerText');
  assert.match(body, /Total Dispels: 1/);
  assert.match(body, /Creeping Blight/);
  assert.match(body, /Thraxx/);
  await closeDetail();

  // The ordinary player detail Utility section also carries spell, target and count.
  await cdp.evaluate('document.getElementById("tab-btn-meters").click(); true');
  await cdp.waitFor('document.querySelectorAll("#damage button.meter-row, #healing button.meter-row").length > 0');
  const openedPlayer = await cdp.evaluate(`(function(){
    var row = document.querySelector('#damage button.meter-row[data-player="Mírelle"]') || document.querySelector('#healing button.meter-row[data-player="Mírelle"]');
    if (!row) return false; row.click(); return true;
  })()`);
  assert.equal(openedPlayer, true);
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent === "Mírelle"');
  body = await cdp.evaluate('document.getElementById("detail-body").innerText');
  assert.match(body, /Dispels/);
  assert.match(body, /Creeping Blight/);
  assert.match(body, /Thraxx/);
  await closeDetail();
  await cdp.waitFor('!document.getElementById("detail-dialog").open');

  // Timeline event log Dispel filter toggles the dispel row; Key Events respects it.
  await cdp.evaluate('document.getElementById("tab-btn-timeline").click(); true');
  await cdp.waitFor('!!document.querySelector("#timeline-chart[data-timeline-loaded=\\"1\\"] svg")');
  await cdp.waitFor('document.querySelector("#timeline-log").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") !== -1', { timeout: 10000 });
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Dispel"; }).click(); true');
  await cdp.waitFor('document.querySelector("#timeline-log").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") === -1');
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Dispel"; }).click(); true');
  await cdp.waitFor('document.querySelector("#timeline-log").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") !== -1');
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Key Events"; }).click(); true');
  await cdp.waitFor('document.querySelector("#timeline-log").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") !== -1');
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Dispel"; }).click(); true');
  await cdp.waitFor('document.querySelector("#timeline-log").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") === -1');
  await cdp.evaluate('Array.from(document.querySelectorAll("#timeline-log-filters .filter-btn")).find(function (b) { return b.textContent === "Dispel"; }).click(); true');

  // Events tab has the Dispel filter and player matching.
  await cdp.evaluate('document.getElementById("tab-btn-events").click(); true');
  await cdp.waitFor('document.querySelector("#events-body .log-row") && document.getElementById("events-body").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") !== -1', { timeout: 10000 });
  await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .filter-btn")).find(function (b) { return b.textContent === "Dispel"; }).click(); true');
  await cdp.waitFor('document.getElementById("events-body").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") === -1');
  await cdp.evaluate('Array.from(document.querySelectorAll("#events-body .filter-btn")).find(function (b) { return b.textContent === "Dispel"; }).click(); true');
  await cdp.waitFor('document.getElementById("events-body").innerText.indexOf("Mírelle dispels Creeping Blight on Thraxx") !== -1');
});

test("invented log: 12 dispellers, 127 marks with no 80 cap, sorted counts, focus text and 390px fit", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const counts = [16, 15, 14, 13, 12, 11, 11, 9, 8, 7, 6, 5];
  const totalDispels = counts.reduce((a, b) => a + b, 0);
  assert.equal(totalDispels, 127);
  const raw = synthDispelLog({ counts, duration: 300 });
  const parsed = parseRawWasm(raw);
  assert.equal(parsed.dispels.length, totalDispels);
  const raidId = crypto.randomBytes(16).toString("hex");
  await upload(raidId, raw);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  await openTimeline(raidId);

  const info = await cdp.evaluate(`(function () {
    var group = document.querySelector('#timeline-trackers .dispel-lane-group');
    var rows = Array.from(group.querySelectorAll('.dispel-lane-row'));
    return {
      total: Number(group.getAttribute('data-dispel-total')),
      summary: group.querySelector('.panel-sub').textContent,
      lanes: rows.map(function (r) { return { caster: r.getAttribute('data-caster'), count: Number(r.getAttribute('data-count')), marks: r.querySelectorAll('.dispel-mark').length }; }),
      allMarks: group.querySelectorAll('.dispel-mark').length,
      firstAria: group.querySelector('.dispel-mark').getAttribute('aria-label'),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    };
  })()`);
  assert.equal(info.total, totalDispels);
  assert.equal(info.summary, totalDispels + " total");
  assert.equal(info.lanes.length, 12);
  assert.equal(info.allMarks, totalDispels, "every parser dispel has a mark (no 80 cap)");
  assert.deepEqual(info.lanes.map((l) => l.caster), ["Caster01","Caster02","Caster03","Caster04","Caster05","Caster06","Caster07","Caster08","Caster09","Caster10","Caster11","Caster12"]);
  assert.deepEqual(info.lanes.map((l) => l.count), counts);
  for (const lane of info.lanes) assert.equal(lane.marks, lane.count, `${lane.caster} marks`);
  assert.match(info.firstAria, /^\d+:\d\d · Caster01 dispels /);
  assert.ok(info.scrollWidth <= info.innerWidth, "desktop fit");

  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-lane-row[data-caster="Caster01"] .dispel-mark\').focus(); true');
  await cdp.waitFor("document.querySelector('#timeline-trackers .lane-readout').hidden === false");
  const readout = await cdp.evaluate("document.querySelector('#timeline-trackers .lane-readout').textContent");
  assert.match(readout, /^\d+:\d\d · Caster01 dispels Debuff \d on (Tank|Caster\d\d)$/);
  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-lane-row[data-caster="Caster01"] button.lane-label\').click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent.includes("Dispel Breakdown")');
  const detail = await cdp.evaluate(`({
    body: document.getElementById("detail-body").innerText,
    rows: document.querySelectorAll("#detail-body table tbody tr").length,
    title: document.getElementById("detail-title").textContent
  })`);
  assert.equal(detail.title, "Caster01 - Dispel Breakdown");
  assert.match(detail.body, /Total Dispels: 16/);
  assert.equal(detail.rows, 16);
  assert.match(detail.body, /By Spell/);
  assert.match(detail.body, /Top Targets/);
  await closeDetail();

  // 390px: narrow label column still outside the plot, no sideways scroll.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openTimeline(raidId);
  const phone = await cdp.evaluate(`(function () {
    var group = document.querySelector('#timeline-trackers .dispel-lane-group');
    var row = group.querySelector('.dispel-lane-row');
    var label = row.querySelector('button.lane-label').getBoundingClientRect();
    var plot = row.querySelector('.lane-plot').getBoundingClientRect();
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      labelRight: label.right,
      plotLeft: plot.left,
      plotWidth: plot.width,
      marks: group.querySelectorAll('.dispel-mark').length,
      labelWidth: label.width
    };
  })()`);
  assert.ok(phone.scrollWidth <= phone.innerWidth + 1, `${phone.scrollWidth} > ${phone.innerWidth}`);
  assert.ok(phone.labelRight <= phone.plotLeft + 1, "label outside plot at 390px");
  assert.ok(phone.plotWidth > 100, `plot too narrow: ${phone.plotWidth}`);
  assert.ok(phone.labelWidth >= 60 && phone.labelWidth <= 80, `narrow label width ${phone.labelWidth}`);
  assert.equal(phone.marks, totalDispels);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("combined fights: dispel lanes include every selected pull with clear boundaries", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raw1 = synthDispelLog({ zone: "Combined Zone", boss: "Boss One", counts: [2], duration: 60, namePrefix: "Alpha" });
  const raw2 = synthDispelLog({ zone: "Combined Zone", boss: "Boss Two", counts: [3], duration: 90, namePrefix: "Beta" });
  assert.equal(parseRawWasm(raw1).dispels.length, 2);
  assert.equal(parseRawWasm(raw2).dispels.length, 3);
  const raidId = crypto.randomBytes(16).toString("hex");
  await upload(raidId, raw1, 1);
  await upload(raidId, raw2, 2);
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}` });
  await cdp.waitFor('document.readyState === "complete" && document.querySelectorAll("#pulls button[data-pull]").length === 2', { timeout: 15000 });
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 20000 });
  await cdp.evaluate('document.querySelector(\'#pulls button[data-view="all"]\').click(); true');
  await cdp.waitFor('location.hash === "#all" && !document.getElementById("pull-view").hidden', { timeout: 10000 });
  await cdp.evaluate('document.getElementById("tab-btn-timeline").click(); true');
  await cdp.waitFor('!!document.querySelector("#timeline-chart[data-timeline-loaded=\\"1\\"] svg") && !!document.querySelector("#timeline-trackers .dispel-lane-group")', { timeout: 20000 });
  await sleep(300);
  const info = await cdp.evaluate(`(function () {
    var group = document.querySelector('#timeline-trackers .dispel-lane-group');
    var rows = Array.from(group.querySelectorAll('.dispel-lane-row'));
    return {
      total: group.getAttribute('data-dispel-total'),
      summary: group.querySelector('.panel-sub').textContent,
      lanes: rows.map(function (r) {
        return {
          caster: r.getAttribute('data-caster'),
          count: r.getAttribute('data-count'),
          marks: r.querySelectorAll('.dispel-mark').length,
          pulls: Array.from(r.querySelectorAll('.dispel-mark')).map(function (m) { return m.getAttribute('data-pull'); }),
          boundaries: Array.from(r.querySelectorAll('.lane-boundary')).map(function (b) { return b.getAttribute('x1'); })
        };
      }),
      title: document.getElementById('timeline-sub').textContent
    };
  })()`);
  assert.equal(info.total, "5");
  assert.match(info.summary, /5 total · 2 fights/);
  assert.deepEqual(info.lanes.map((l) => l.caster), ["Beta01", "Alpha01"]);
  assert.deepEqual(info.lanes[0].pulls.sort(), ["2", "2", "2"]);
  assert.deepEqual(info.lanes[1].pulls.sort(), ["1", "1"]);
  assert.ok(info.lanes.every((l) => l.marks === Number(l.count)));
  assert.ok(info.lanes.every((l) => l.boundaries.length === 1), JSON.stringify(info.lanes));
  assert.ok(Math.abs(Number(info.lanes[0].boundaries[0]) - (60 / 150) * 1000) < 1.5, `boundary ${info.lanes[0].boundaries[0]}`);
  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-lane-row .dispel-mark[data-pull="2"]\').focus(); true');
  await cdp.waitFor("document.querySelector('#timeline-trackers .lane-readout').hidden === false");
  const readout = await cdp.evaluate("document.querySelector('#timeline-trackers .lane-readout').textContent");
  assert.match(readout, /^Pull 2 · 1:\d\d · Beta01 dispels /);
  await cdp.evaluate('document.querySelector(\'#timeline-trackers .dispel-lane-row button.lane-label\').click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent.includes("Dispel Breakdown")');
  const detail = await cdp.evaluate('document.getElementById("detail-body").innerText');
  const detailClass = await cdp.evaluate('document.getElementById("detail-class").textContent');
  assert.match(detail, /Total Dispels: 3/);
  assert.match(detail, /Beta01/);
  assert.match(detailClass, /COMBINED ACROSS 2 FIGHTS/);
});
test("class-coloured dispel lane and mark use the parser class on a public fixture", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const lines = aclFixture.toString("utf8").split("\n");
  const endIdx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  assert.ok(endIdx > 0);
  lines.splice(endIdx, 0, '11/16/2026 23:43:18.5000  SPELL_DISPEL,Player-1000-00000003,"Player3-Realm-Normal-EU",0x512,0x80000000,Player-1000-00000001,"Player1-Realm-Normal-EU",0x512,0x80000000,527,"Purify",0x2,371995,"Curse of Weakness",0x20,DEBUFF');
  const raw = Buffer.from(lines.join("\n"), "utf8");
  const parsed = parseRawWasm(raw);
  assert.equal(parsed.dispels.length, 1);
  assert.equal(parsed.dispels[0][3], "Curse of Weakness");
  assert.equal(parsed.utility.dispels.reduce((a, r) => a + r[1], 0), 1);
  const caster = parsed.dispels[0][1];
  assert.equal(parsed.players.find((p) => p.name === caster).class, "ROGUE");
  const raidId = crypto.randomBytes(16).toString("hex");
  await upload(raidId, raw);
  await openTimeline(raidId);
  const color = await cdp.evaluate(`(function () {
    var row = document.querySelector('#timeline-trackers .dispel-lane-row[data-caster=${JSON.stringify(caster)}]');
    if (!row) return null;
    var mark = row.querySelector('.dispel-mark');
    var label = row.querySelector('button.lane-label');
    return {
      labelCls: label.className,
      markCls: mark.getAttribute("class"),
      fill: getComputedStyle(mark).fill,
      count: row.getAttribute('data-count'),
      aria: mark.getAttribute('aria-label')
    };
  })()`);
  assert.ok(color);
  assert.ok(color.labelCls.includes("cls-rogue"), color.labelCls);
  assert.ok(color.markCls.includes("cls-rogue"), color.markCls);
  assert.equal(color.fill, "rgb(255, 245, 105)");
  assert.equal(color.count, "1");
  assert.match(color.aria, /Curse of Weakness on Player1 Realm/);
});
