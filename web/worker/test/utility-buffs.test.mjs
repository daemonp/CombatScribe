// Combined Utility Buff Uptime: one row per buff per player, uptime over the
// player's own combined fight time, summed gains/fades, and unchanged single
// boss pages. Same-name spell ids are already merged by the parser contract.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, summaryHeadersFor } from "./server.mjs";

const hasChromium = chromiumAvailable();
const EDIT_KEY = "0123456789abcdef0123456789abcdef";
let ipCounter = 1;
const nextIp = () => `198.51.100.${(ipCounter++ % 210) + 10}`;
const pad = (n, l = 2) => String(n).padStart(l, "0");
function stamp(baseMin, sec) {
  const total = 20 * 3600 + baseMin * 60 + sec;
  const whole = Math.floor(total);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ms = Math.round((total - whole) * 1000);
  return `12/3/2026 ${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}-5`;
}
const GUID = {
  Alice: "Player-3000-00000001",
  Bob: "Player-3000-00000002",
  Cara: "Player-3000-00000003",
};
function swing(baseMin, t, name, boss) {
  const guid = GUID[name];
  return `${stamp(baseMin, t)}  SWING_DAMAGE,${guid},"${name}",0x511,0x80000000,Creature-0-3000-409-12345-9999-00000001,"${boss}",0xa48,0x80,${guid},0000000000000000,120000,150000,100,0,9800,0,0,0,1,84,100,0,-810.12,2148.30,2287,3.1416,639,5000,600,-1,1,0,0,0,nil,nil,nil`;
}
function aura(baseMin, t, name, spellId, spellName, applied) {
  const guid = GUID[name];
  return `${stamp(baseMin, t)}  SPELL_AURA_${applied ? "APPLIED" : "REMOVED"},${guid},"${name}",0x511,0x80000000,${guid},"${name}",0x511,0x80000000,${spellId},"${spellName}",0x2,BUFF`;
}
function makeLog({ boss, baseMin, duration, present, buffs }) {
  const lines = [
    `${stamp(baseMin, 0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18`,
    `${stamp(baseMin, 0)}  ZONE_CHANGE,409,"Molten Core",1`,
    `${stamp(baseMin, 0)}  ENCOUNTER_START,9999,"${boss}",3,10,409`,
  ];
  for (const name of present) lines.push(swing(baseMin, 1, name, boss));
  for (let t = 15; t < duration; t += 15) lines.push(swing(baseMin, t, present[0], boss));
  for (const b of buffs) {
    lines.push(aura(baseMin, b.from, b.player, b.id, b.name, true));
    lines.push(aura(baseMin, b.to, b.player, b.id, b.name, false));
  }
  lines.push(`${stamp(baseMin, duration)}  ENCOUNTER_END,9999,"${boss}",3,10,1,${duration * 1000}`);
  return Buffer.from(lines.join("\n") + "\n", "utf8");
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

async function putPull(raid, n, raw) {
  const res = await fetch(`${server.base}/api/raids/${raid}/pulls/${n}`, {
    method: "PUT",
    headers: { ...summaryHeadersFor(raw, EDIT_KEY), "CF-Connecting-IP": nextIp() },
    body: zlib.gzipSync(raw),
  });
  assert.equal(res.status, 201, `put pull ${n}: ${await res.text()}`);
}
async function openReport(raid, hash) {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}${hash}` });
  await cdp.waitFor("document.readyState === 'complete' && !!document.getElementById('status') && document.getElementById('status').textContent.indexOf('Loading') === -1", { timeout: 15000 });
}
async function buffRows(player) {
  return cdp.evaluate(`(function () {
    var block = document.querySelector('#utility-buffs details[data-buff-player="${player}"]');
    if (!block) return null;
    var rows = Array.from(block.querySelectorAll('table tbody tr')).map(function (tr) {
      return Array.from(tr.children).map(function (td) { return td.textContent; });
    });
    return { summary: block.querySelector('summary').textContent, rows: rows };
  })()`);
}
async function waitUtility(player, rowText, timeout = 15000) {
  await cdp.waitFor(`(function () {
    var block = document.querySelector('#utility-buffs details[data-buff-player="${player}"]');
    return !!block && block.textContent.indexOf(${JSON.stringify(rowText)}) !== -1 && !document.getElementById('tab-utility').hidden;
  })()`, { timeout, label: "utility " + player });
}

test("combined Utility merges repeated buffs per player over the player's fights; single boss unchanged", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const raid = crypto.randomBytes(16).toString("hex");
  const pull1 = makeLog({
    boss: "Boss One", baseMin: 0, duration: 100, present: ["Alice", "Cara"],
    buffs: [
      // Two different spell ids sharing one name: the parser contracts buffs by
      // name, so this is already one interval/gain set on a single pull.
      { player: "Alice", id: 17, name: "Power Word: Shield", from: 10, to: 50 },
      { player: "Alice", id: 12345, name: "Power Word: Shield", from: 60, to: 80 },
    ],
  });
  const pull2 = makeLog({
    boss: "Boss Two", baseMin: 10, duration: 200, present: ["Alice", "Bob", "Cara"],
    buffs: [
      { player: "Alice", id: 17, name: "Power Word: Shield", from: 20, to: 180 },
      { player: "Bob", id: 555, name: "Power Word: Shield", from: 5, to: 105 },
    ],
  });
  await putPull(raid, 1, pull1);
  await putPull(raid, 2, pull2);

  // Single pull 1: parser already merged same-name ids; unchanged single path.
  await openReport(raid, "#pull=1");
  await cdp.evaluate('document.getElementById("tab-btn-utility").click(); true');
  await waitUtility("Alice", "Power Word: Shield");
  assert.deepEqual(await buffRows("Alice"), {
    summary: "Alice · 1 aura",
    rows: [["Power Word: Shield", "60.0%", "1:00", "2", "2"]],
  });
  assert.equal(await buffRows("Bob"), null);

  // Single pull 2: Bob's 100 s over this 200 s fight is 50%.
  await openReport(raid, "#pull=2");
  await cdp.evaluate('document.getElementById("tab-btn-utility").click(); true');
  await waitUtility("Bob", "Power Word: Shield");
  assert.deepEqual(await buffRows("Alice"), {
    summary: "Alice · 1 aura",
    rows: [["Power Word: Shield", "80.0%", "2:40", "1", "1"]],
  });
  assert.deepEqual(await buffRows("Bob"), {
    summary: "Bob · 1 aura",
    rows: [["Power Word: Shield", "50.0%", "1:40", "1", "1"]],
  });

  // Combined overview: Alice 220 s / 300 s across both fights; Bob 100 s /
  // 200 s because he was only in pull 2, not 100 s / 300 s total raid time.
  await openReport(raid, "#overview/utility");
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"');
  await waitUtility("Alice", "3:40");
  assert.deepEqual(await buffRows("Alice"), {
    summary: "Alice · 1 aura",
    rows: [["Power Word: Shield", "73.3%", "3:40", "3", "3"]],
  });
  assert.deepEqual(await buffRows("Bob"), {
    summary: "Bob · 1 aura",
    rows: [["Power Word: Shield", "50.0%", "1:40", "1", "1"]],
  });
  const counts = await cdp.evaluate(`({
    alice: document.querySelectorAll('#utility-buffs details[data-buff-player="Alice"] table tbody tr').length,
    bob: document.querySelectorAll('#utility-buffs details[data-buff-player="Bob"] table tbody tr').length,
    header: document.querySelector('#utility-buffs .panel-sub').textContent
  })`);
  assert.deepEqual(counts, { alice: 1, bob: 1, header: "2 players · 1 unique aura" });

  // Group combined All Kills uses the same merge.
  await openReport(raid, "#kills/utility");
  await cdp.waitFor('document.getElementById("summary").textContent.includes("ALL KILLS")');
  await waitUtility("Alice", "3:40");
  assert.deepEqual(await buffRows("Alice"), {
    summary: "Alice · 1 aura",
    rows: [["Power Word: Shield", "73.3%", "3:40", "3", "3"]],
  });
  assert.deepEqual(await buffRows("Bob"), {
    summary: "Bob · 1 aura",
    rows: [["Power Word: Shield", "50.0%", "1:40", "1", "1"]],
  });
});
