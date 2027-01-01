// Consumes tab: four PR4 views, ordering, counts matching the parser, bars and
// ticks, tooltips, matrix scrolling/sticky player column and combined fights.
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
const aclFixture = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"), "utf8");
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

function insertBeforeEnd(text, newLines) {
  const lines = text.split("\n");
  const idx = lines.findIndex((l) => l.includes("ENCOUNTER_END"));
  assert.ok(idx > 0);
  lines.splice(idx, 0, ...newLines);
  return Buffer.from(lines.join("\n"), "utf8");
}

function potionLine(ts, guid, name, itemId, item) {
  return `${ts}  SPELL_CAST_SUCCESS,${guid},"${name}",0x512,0x80000000,0000000000000000,"nil",0x80000000,0x80000000,${itemId},"${item}",0x1,${guid},0000000000000000,1500,1500,430,26,792,0,0,0,3,100,100,0,-31.44,1862.78`;
}
function flaskLine(ts, guid, name, itemId, item) {
  return `${ts}  SPELL_AURA_APPLIED,${guid},"${name}",0x512,0x80000000,${guid},"${name}",0x512,0x80000000,${itemId},"${item}",0x1,BUFF`;
}

function contextWithConsumables() {
  const ctx = {
    guid: (n) => `Player-1168-0A1B2C0${n}`,
    thraxx: "Thraxx-Nebula-US",
    mirelle: "Mírelle-Nebula-US",
    kael: "Kael'thar-Nebula-US",
  };
  return insertBeforeEnd(contextFixture, [
    flaskLine("7/27/2026 20:05:20.000-4", ctx.guid(1), ctx.thraxx, 17626, "Flask of the Titans"),
    flaskLine("7/27/2026 20:05:21.000-4", ctx.guid(2), ctx.mirelle, 17626, "Flask of the Titans"),
    potionLine("7/27/2026 20:05:30.000-4", ctx.guid(1), ctx.thraxx, 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:31.000-4", ctx.guid(2), ctx.mirelle, 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:32.000-4", ctx.guid(3), ctx.kael, 17530, "Major Mana Potion"),
    potionLine("7/27/2026 20:05:40.000-4", ctx.guid(1), ctx.thraxx, 17530, "Major Mana Potion"),
  ]);
}

function aclWithConsumables() {
  const lines = [
    flaskLine("11/16/2026 23:43:10.0001", "Player-1000-00000001", "Player1-Realm-Normal-EU", 17626, "Flask of the Titans"),
    flaskLine("11/16/2026 23:43:11.0001", "Player-1000-00000003", "Player3-Realm-Normal-EU", 17626, "Flask of the Titans"),
    potionLine("11/16/2026 23:43:12.5001", "Player-1000-00000001", "Player1-Realm-Normal-EU", 17530, "Major Mana Potion"),
    potionLine("11/16/2026 23:43:13.5001", "Player-1000-00000003", "Player3-Realm-Normal-EU", 17528, "Mighty Rage Potion"),
    potionLine("11/16/2026 23:43:14.5001", "Player-1000-00000001", "Player1-Realm-Normal-EU", 17534, "Major Healing Potion"),
  ];
  return insertBeforeEnd(aclFixture, lines);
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

async function openConsumes(raidId, hash = "#pull=1") {
  const isGroup = hash === "#all" || hash === "#kills" || hash === "#wipes";
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raidId}${isGroup ? "" : hash}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('tab-btn-consumes')", { timeout: 15000 });
  if (isGroup) {
    await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 20000 });
    await cdp.evaluate(`document.querySelector('#pulls button[data-view="${hash.slice(1)}"]').click(); true`);
    await cdp.waitFor(`location.hash === "${hash}"`, { timeout: 10000 });
  } else {
    await cdp.waitFor("document.querySelectorAll('#pulls button[data-pull]').length > 0", { timeout: 15000 });
  }
  await cdp.evaluate('document.getElementById("tab-btn-consumes").click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-view-tab")', { timeout: 15000 });
}

async function clickView(label) {
  await cdp.evaluate(`Array.from(document.querySelectorAll('#consumables-body .cons-view-tab')).find(function (b) { return b.textContent === ${JSON.stringify(label)}; }).click(); true`);
  await sleep(100);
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

test("four views, parser totals, ordering, exact times, breakdown, matrix and timeline bars/ticks", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raw = contextWithConsumables();
  const parsed = parseRawWasm(raw);
  const parserTotal = parsed.consumables.reduce((a, r) => a + r[3], 0);
  assert.equal(parsed.consumableUses.length, 6);
  assert.equal(parserTotal, 6);
  const raidId = crypto.randomBytes(16).toString("hex");
  await upload(raidId, raw);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  await openConsumes(raidId);

  const head = await cdp.evaluate(`(function () {
    var text = document.getElementById('consumables-body').innerText;
    return {
      tabs: Array.from(document.querySelectorAll('#consumables-body .cons-view-tab')).map(function (b) { return b.textContent; }),
      sub: document.querySelector('#consumables-body .panel-sub').textContent,
      partialCount: (text.match(/uses before the pull are missing/gi) || []).length,
      partial: document.querySelector('#consumables-body .cons-partial').textContent
    };
  })()`);
  assert.deepEqual(head.tabs, ["Raid Overview", "Player Breakdown", "Encounter Matrix", "Timeline"]);
  assert.equal(head.sub, "6 uses");
  assert.equal(head.partialCount, 1, "pre-pull note appears once");
  assert.match(head.partial, /uses before the pull are missing/i);

  // Raid Overview: player order by total then name, categories canonical, items by count.
  const overview = await cdp.evaluate(`(function () {
    var sections = Array.from(document.querySelectorAll('#consumables-body .cons-player-section'));
    return sections.map(function (s) {
      var header = s.querySelector('.cons-player-header');
      return {
        player: header.getAttribute('data-player'),
        expanded: header.getAttribute('aria-expanded'),
        total: header.querySelector('.cons-player-total').textContent,
        categories: Array.from(s.querySelectorAll('.cons-cat-row')).map(function (c) {
          return {
            cat: c.getAttribute('data-category'),
            dot: c.querySelector('.cons-dot').className,
            total: c.querySelector('.cons-cat-total').textContent
          };
        }),
        items: Array.from(s.querySelectorAll('.cons-item-row')).map(function (i) {
          return { item: i.getAttribute('data-item'), times: i.querySelector('.cons-item-times') ? i.querySelector('.cons-item-times').textContent : '', count: i.querySelector('.cons-item-count').textContent };
        })
      };
    });
  })()`);
  assert.deepEqual(overview.map((r) => r.player), ["Thraxx", "Mírelle", "Kael'thar"]);
  assert.deepEqual(overview.map((r) => r.total), ["3 uses", "2 uses", "1 use"]);
  assert.deepEqual(overview[0].categories.map((c) => c.cat), ["Flasks", "Potions"], "category canonical order, not count order");
  assert.ok(overview[0].categories[0].dot.includes("cons-flasks") && overview[0].categories[0].dot.includes("cons-dot"));
  assert.deepEqual(overview[0].items.filter((i) => i.item === "Major Mana Potion").map((i) => [i.count, i.times]), [["2", "0:30, 0:40"]]);
  assert.match(overview[0].items.find((i) => i.item === "Flask of the Titans").times, /0:20/);

  // Collapse and expand.
  await cdp.evaluate('document.querySelector(".cons-player-header[data-player=\\"Thraxx\\"]").click(); true');
  await cdp.waitFor('document.querySelector(".cons-player-header[data-player=\\"Thraxx\\"]").getAttribute("aria-expanded") === "false"');
  assert.equal(await cdp.evaluate('document.querySelectorAll(".cons-player-section")[0].querySelectorAll(".cons-item-row").length'), 0);
  await cdp.evaluate('document.querySelector(".cons-player-header[data-player=\\"Thraxx\\"]").click(); true');
  await cdp.waitFor('document.querySelector(".cons-player-header[data-player=\\"Thraxx\\"]").getAttribute("aria-expanded") === "true"');
  assert.ok(await cdp.evaluate('document.querySelectorAll(".cons-player-section")[0].querySelectorAll(".cons-item-row").length > 0'));

  // Player Breakdown: ranked by uses with bars and detail opens.
  await clickView("Player Breakdown");
  await cdp.waitFor('document.querySelectorAll("#consumables-body .cons-breakdown-row").length === 3');
  const breakdown = await cdp.evaluate(`Array.from(document.querySelectorAll('#consumables-body .cons-breakdown-row')).map(function (r) {
    return { name: r.getAttribute('data-player'), value: r.querySelector('.c-total').textContent, share: r.querySelector('.c-pct').textContent, bar: Number(r.querySelector('.cons-bar-fill').getAttribute('width')) };
  })`);
  assert.deepEqual(breakdown.map((r) => r.name), ["Thraxx", "Mírelle", "Kael'thar"]);
  assert.deepEqual(breakdown.map((r) => r.value), ["3", "2", "1"]);
  assert.equal(breakdown[0].bar, 100);
  assert.ok(breakdown[1].bar < breakdown[0].bar && breakdown[2].bar < breakdown[1].bar);
  await cdp.evaluate('document.querySelector("#consumables-body .cons-breakdown-row[data-player=\\"Thraxx\\"]").click(); true');
  await cdp.waitFor('document.getElementById("detail-dialog").open && document.getElementById("detail-title").textContent.includes("Consumable Usage")');
  let detail = await cdp.evaluate('document.getElementById("detail-body").innerText');
  assert.match(detail, /Total Consumable Uses: 3/);
  assert.match(detail, /Flasks[\s\S]*1/);
  assert.match(detail, /Major Mana Potion[\s\S]*2/);
  assert.match(detail, /0:30, 0:40/);
  await closeDetail();

  // Encounter Matrix: real PR4 matrix is players x used categories in enum order.
  await clickView("Encounter Matrix");
  await cdp.waitFor('document.querySelectorAll("#consumables-body .cons-matrix-table tbody tr").length === 3');
  const matrix = await cdp.evaluate(`(function () {
    var table = document.querySelector('#consumables-body .cons-matrix-table');
    return {
      headers: Array.from(table.querySelectorAll('thead th')).map(function (th) { return th.textContent; }),
      rows: Array.from(table.querySelectorAll('tbody tr')).map(function (tr) {
        return { player: tr.getAttribute('data-player'), cells: Array.from(tr.querySelectorAll('td')).map(function (td) { return td.textContent; }) };
      })
    };
  })()`);
  assert.deepEqual(matrix.headers, ["PLAYER", "Flask", "Potion", "TOTAL"]);
  assert.deepEqual(matrix.rows.map((r) => r.player), ["Thraxx", "Mírelle", "Kael'thar"]);
  assert.deepEqual(matrix.rows[0].cells, ["1", "2", "3"]);
  assert.deepEqual(matrix.rows[1].cells, ["1", "1", "2"]);
  assert.deepEqual(matrix.rows[2].cells, ["-", "1", "1"]);

  // Timeline: sidebar category filter, bars for intervals and ticks for moments.
  await clickView("Timeline");
  await cdp.waitFor('document.querySelectorAll("#consumables-body .cons-cat-option").length === 2');
  const side = await cdp.evaluate(`({
    cats: Array.from(document.querySelectorAll('#consumables-body .cons-cat-option')).map(function (b) { return b.getAttribute('data-category'); }),
    empty: document.querySelector('#consumables-body .cons-timeline-empty') ? document.querySelector('#consumables-body .cons-timeline-empty').textContent : ''
  })`);
  assert.deepEqual(side.cats, ["Flasks", "Potions"]);
  assert.match(side.empty, /Select categories from the sidebar/);
  await cdp.evaluate('document.querySelector("#consumables-body .cons-select-all").click(); true');
  await cdp.waitFor('document.querySelectorAll("#consumables-body .consume-cat-group").length === 2 && !!document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .cons-bar")', { timeout: 15000 });
  await sleep(300);
  const timeline = await cdp.evaluate(`(function () {
    var groups = Array.from(document.querySelectorAll('#consumables-body .consume-cat-group'));
    return {
      groups: groups.map(function (g) {
        return {
          cat: g.getAttribute('data-category'),
          lanes: Array.from(g.querySelectorAll('.consume-lane-row')).map(function (r) {
            return { player: r.getAttribute('data-player'), count: r.getAttribute('data-count'), bars: r.querySelectorAll('.cons-bar').length, ticks: r.querySelectorAll('.cons-tick').length };
          }),
          bars: g.querySelectorAll('.cons-bar').length,
          ticks: g.querySelectorAll('.cons-tick').length
        };
      }),
      axis: Array.from(document.querySelectorAll('#consumables-body .cons-axis-tick')).map(function (x) { return x.textContent; })
    };
  })()`);
  assert.deepEqual(timeline.groups.map((g) => g.cat), ["Flasks", "Potions"]);
  assert.deepEqual(timeline.axis, ["0:00", "0:15", "0:30", "0:45", "1:00"]);
  assert.deepEqual(timeline.groups[0].lanes.map((l) => [l.player, l.count, l.bars, l.ticks]), [["Mírelle", "1", 1, 0], ["Thraxx", "1", 1, 0]]);
  assert.deepEqual(timeline.groups[1].lanes.map((l) => [l.player, l.count, l.bars, l.ticks]), [["Kael'thar", "1", 0, 1], ["Mírelle", "1", 0, 1], ["Thraxx", "2", 0, 2]]);
  assert.equal(timeline.groups[0].bars + timeline.groups[1].ticks, 6, "bars + ticks equal parser total");

  // Keyboard focus and hover show exact time, player, category and item.
  await cdp.evaluate('document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"] .cons-tick").focus(); true');
  await cdp.waitFor('!document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"] .lane-readout").hidden');
  let readout = await cdp.evaluate('document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"] .lane-readout").textContent');
  assert.match(readout, /^0:\d\d · (Kael'thar|Mírelle|Thraxx) · Potions: (Major Mana Potion|Restore Mana)$/);
  const barBox = await cdp.evaluate('(function(){ var r=document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .cons-bar").getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()');
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: barBox.x, y: barBox.y });
  await cdp.waitFor('!document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .lane-readout").hidden');
  readout = await cdp.evaluate('document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .lane-readout").textContent');
  assert.match(readout, /^0:2[01] to 1:00 · Mírelle · Flasks: Flask of the Titans$/);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });

  // Category toggle and Bars/Ticks mode.
  await cdp.evaluate('document.querySelector("#consumables-body .cons-cat-option[data-category=\\"Potions\\"]").click(); true');
  await cdp.waitFor('!document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"]")');
  await cdp.evaluate('document.querySelector("#consumables-body .cons-cat-option[data-category=\\"Potions\\"]").click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"]")');
  await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-mode-btn")).find(function (b) { return b.textContent === "Ticks"; }).click(); true');
  await cdp.waitFor('document.querySelectorAll("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .cons-bar").length === 0 && document.querySelectorAll("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .cons-tick").length === 2');
  await cdp.evaluate('Array.from(document.querySelectorAll("#consumables-body .cons-mode-btn")).find(function (b) { return b.textContent === "Bars"; }).click(); true');
  await cdp.waitFor('document.querySelectorAll("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .cons-bar").length === 2');
  await cdp.evaluate('document.querySelector("#consumables-body .cons-clear-all").click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-timeline-empty")');

  // 390px timeline fits and keeps labels outside the plot.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openConsumes(raidId);
  await clickView("Timeline");
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-select-all")');
  await cdp.evaluate('document.querySelector("#consumables-body .cons-select-all").click(); true');
  await cdp.waitFor('!!document.querySelector("#consumables-body .consume-cat-group .cons-bar")', { timeout: 15000 });
  await sleep(200);
  const phone = await cdp.evaluate(`(function () {
    var body = document.querySelector('#consumables-body');
    var row = body.querySelector('.consume-lane-row');
    var label = row.querySelector('.lane-label').getBoundingClientRect();
    var plot = row.querySelector('.lane-plot').getBoundingClientRect();
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      labelRight: label.right,
      plotLeft: plot.left,
      plotWidth: plot.width,
      groups: body.querySelectorAll('.consume-cat-group').length
    };
  })()`);
  assert.ok(phone.scrollWidth <= phone.innerWidth + 1, `${phone.scrollWidth} > ${phone.innerWidth}`);
  assert.ok(phone.labelRight <= phone.plotLeft + 1, "label outside plot");
  assert.ok(phone.plotWidth > 100, `plot width ${phone.plotWidth}`);
  assert.equal(phone.groups, 2);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("combined fights and class colours: matrix scroll/sticky at 390, boundaries, combined totals", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const raw1 = contextWithConsumables();
  const raw2 = aclWithConsumables();
  const parsed1 = parseRawWasm(raw1);
  const parsed2 = parseRawWasm(raw2);
  const total1 = parsed1.consumables.reduce((a, r) => a + r[3], 0);
  const total2 = parsed2.consumables.reduce((a, r) => a + r[3], 0);
  assert.equal(total1, 6);
  assert.equal(total2, 5);
  const raidId = crypto.randomBytes(16).toString("hex");
  await upload(raidId, raw1, 1);
  await upload(raidId, raw2, 2);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  await openConsumes(raidId, "#kills");

  const head = await cdp.evaluate(`({
    sub: document.querySelector('#consumables-body .panel-sub').textContent,
    partialCount: (document.getElementById('consumables-body').innerText.match(/uses before the pull are missing/gi) || []).length
  })`);
  assert.equal(head.sub, (total1 + total2) + " uses · combined across 2 fights");
  assert.equal(head.partialCount, 1);
  // Class-coloured player headers and icons from the ACL pull.
  const classes = await cdp.evaluate(`(function () {
    var h = document.querySelector('.cons-player-header[data-player=\\"Player1 Realm\\"]');
    var p3 = document.querySelector('.cons-player-header[data-player=\\"Player3 Realm\\"]');
    return {
      p1Cls: h.className,
      p1Icon: h.querySelector('img').getAttribute('src'),
      p3Cls: p3.className,
      p3Icon: p3.querySelector('img').getAttribute('src')
    };
  })()`);
  assert.ok(classes.p1Cls.includes("cls-paladin"), classes.p1Cls);
  assert.equal(classes.p1Icon, "/assets/class-icons/paladin.png");
  assert.ok(classes.p3Cls.includes("cls-rogue"), classes.p3Cls);
  assert.equal(classes.p3Icon, "/assets/class-icons/rogue.png");

  // Combined matrix counts and 390px internal scroll with sticky player column.
  await clickView("Encounter Matrix");
  await cdp.waitFor('document.querySelectorAll("#consumables-body .cons-matrix-table tbody tr").length === 5');
  const matrix = await cdp.evaluate(`(function () {
    var table = document.querySelector('#consumables-body .cons-matrix-table');
    return {
      headers: Array.from(table.querySelectorAll('thead th')).map(function (th) { return th.textContent; }),
      rows: Array.from(table.querySelectorAll('tbody tr')).map(function (tr) {
        return { player: tr.getAttribute('data-player'), total: tr.querySelector('td.cons-matrix-total').textContent };
      })
    };
  })()`);
  assert.deepEqual(matrix.headers, ["PLAYER", "Flask", "Potion", "TOTAL"]);
  assert.equal(matrix.rows.reduce((a, r) => a + Number(r.total.replace(/,/g, "")), 0), total1 + total2);
  const p1row = matrix.rows.find((r) => r.player === "Player1 Realm");
  assert.equal(p1row.total, "3");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(150);
  const scroll = await cdp.evaluate(`(function () {
    var box = document.querySelector('#consumables-body .cons-matrix-scroll');
    var cell = box.querySelector('tbody th.cons-matrix-player');
    var before = cell.getBoundingClientRect().left;
    box.scrollLeft = 120;
    var after = cell.getBoundingClientRect().left;
    return {
      boxScrollWidth: box.scrollWidth, boxClientWidth: box.clientWidth,
      pageScrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
      before: before, after: after, boxLeft: box.getBoundingClientRect().left,
      sticky: getComputedStyle(cell).position
    };
  })()`);
  assert.ok(scroll.boxScrollWidth > scroll.boxClientWidth, "matrix scrolls inside its own box");
  assert.ok(scroll.pageScrollWidth <= scroll.innerWidth + 1, "no page sideways scroll");
  assert.equal(scroll.sticky, "sticky");
  assert.ok(Math.abs(scroll.after - scroll.boxLeft) <= 2, `sticky player cell moved ${scroll.before} -> ${scroll.after}`);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});

  // Combined timeline: boundaries at the fight split, pull labels, bars/ticks sum.
  await clickView("Timeline");
  await cdp.waitFor('!!document.querySelector("#consumables-body .cons-select-all")');
  await cdp.evaluate('document.querySelector("#consumables-body .cons-select-all").click(); true');
  await cdp.waitFor('document.querySelectorAll("#consumables-body .consume-cat-group").length === 2 && document.querySelectorAll("#consumables-body .consume-cat-group[data-category=\\"Flasks\\"] .cons-bar").length === 4', { timeout: 15000 });
  await sleep(300);
  const combined = await cdp.evaluate(`(function () {
    var groups = Array.from(document.querySelectorAll('#consumables-body .consume-cat-group'));
    var lanes = Array.from(document.querySelectorAll('#consumables-body .consume-lane-row'));
    var flasks = groups[0];
    var potions = groups[1];
    return {
      cats: groups.map(function (g) { return g.getAttribute('data-category'); }),
      flasksBars: flasks.querySelectorAll('.cons-bar').length,
      flasksTicks: flasks.querySelectorAll('.cons-tick').length,
      potionsTicks: potions.querySelectorAll('.cons-tick').length,
      potionsBars: potions.querySelectorAll('.cons-bar').length,
      boundaries: lanes.map(function (r) { return r.querySelectorAll('.cons-boundary').length; }),
      boundaryX: lanes[0].querySelector('.cons-boundary') ? lanes[0].querySelector('.cons-boundary').getAttribute('x1') : null,
      note: document.querySelector('#consumables-body .cons-combined-note') ? document.querySelector('#consumables-body .cons-combined-note').textContent : '',
      axis: Array.from(document.querySelectorAll('#consumables-body .cons-axis-tick')).map(function (x) { return x.textContent; }),
      pulls: Array.from(document.querySelectorAll('#consumables-body .cons-tick, #consumables-body .cons-bar')).map(function (m) { return m.getAttribute('data-pull'); })
    };
  })()`);
  assert.deepEqual(combined.cats, ["Flasks", "Potions"]);
  assert.equal(combined.flasksBars, 4);
  assert.equal(combined.flasksTicks, 0);
  assert.equal(combined.potionsBars, 0);
  assert.equal(combined.potionsTicks, 7);
  assert.equal(combined.flasksBars + combined.potionsTicks, total1 + total2);
  assert.ok(combined.boundaries.length >= 7 && combined.boundaries.every((n) => n === 1), JSON.stringify(combined.boundaries));
  const dur1 = parsed1.encounter.duration;
  const dur2 = parsed2.encounter.duration;
  const expectedX = (dur1 / (dur1 + dur2)) * 1000;
  assert.ok(Math.abs(Number(combined.boundaryX) - expectedX) <= 1.5, `boundary ${combined.boundaryX} expected ${expectedX}`);
  assert.match(combined.note, /laid end to end/i);
  assert.match(combined.note, /time between fights and trash are not shown/i);
  assert.match(combined.axis[4], /^\d+:\d\d$/);
  assert.ok(combined.pulls.includes("1") && combined.pulls.includes("2"));
  await cdp.evaluate('document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"] .cons-tick[data-pull=\\"2\\"]").focus(); true');
  await cdp.waitFor('!document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"] .lane-readout").hidden');
  assert.match(await cdp.evaluate('document.querySelector("#consumables-body .consume-cat-group[data-category=\\"Potions\\"] .lane-readout").textContent'), /^Pull 2 · \d+:\d\d · Player[13] Realm · Potions: /);
});
