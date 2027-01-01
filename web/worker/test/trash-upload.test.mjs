// Browser upload: overlapping encounters are cut as separate end-ordered pulls,
// and qualifying trash stretches are cut and uploaded after the report's boss.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker } from "./server.mjs";
import { PULLCUT_SOURCE } from "../src/client/pullcut.ts";
import { MAX_GZIP_BYTES, MAX_RAW_BYTES } from "../src/limits.ts";

const source = PULLCUT_SOURCE
  .replace("__MAX_RAW_BYTES__", String(MAX_RAW_BYTES))
  .replace("__MAX_GZIP_BYTES__", String(MAX_GZIP_BYTES));
const cut = new Function(source + "; return CslPullCut;")();

function pad(n, w = 2) { return String(n).padStart(w, "0"); }
function ts(ms) {
  const d = new Date(ms);
  const base = `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
  return base + "-0";
}
const T0 = Date.UTC(2026, 10, 16, 20, 0, 0);
function at(sec) { return ts(T0 + Math.round(sec * 1000)); }
function dmg(sec, src = "Player-1", srcName = "Tester", dst = "Creature-1", dstName = "Target", srcFlags = "0x511", dstFlags = "0xa48") {
  return `${at(sec)}  SWING_DAMAGE,${src},"${srcName}",${srcFlags},0x80000000,${dst},"${dstName}",${dstFlags},0x80,1,2,3`;
}
function runCutter(bytes) {
  const out = { pulls: [], pullsOversized: [], trashes: [], trashesOversized: [] };
  const cutter = cut.createCutter({
    onPull: (p) => { out.pulls.push(p); },
    onOversized: (p) => { out.pullsOversized.push(p); },
    onTrash: (t) => { out.trashes.push(t); },
    onTrashOversized: (t) => { out.trashesOversized.push(t); },
  });
  for (let i = 0; i < bytes.length; i += 53) cutter.push(bytes.subarray(i, i + 53));
  cutter.finish();
  return out;
}
function rebuild(bytes, p) {
  return Buffer.from(cut.buildRawPullBytes(p.prefix, bytes.subarray(p.startOffset, p.endOffset), p.startOffset, p.skipRanges || []));
}

test("browser cutter separates overlapping encounters with end-order numbers and filtered raw lines", () => {
  const lines = [
    `${at(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${at(0)}  ZONE_CHANGE,1,"Overlap Zone",1`,
    `${at(1)}  ENCOUNTER_START,101,"Boss A",1,5,1`,
    dmg(2),
    dmg(3),
    `${at(4)}  ENCOUNTER_START,102,"Boss B",1,5,1`,
    dmg(5),
    `${at(6)}  ENCOUNTER_END,101,"Boss A",1,5,1,5000`,
    dmg(7),
    `${at(8)}  ENCOUNTER_END,102,"Boss B",1,5,0,4000`,
  ];
  const bytes = Buffer.from(lines.join("\n") + "\n", "utf8");
  const out = runCutter(bytes);
  assert.equal(out.pulls.length, 2);
  assert.deepEqual(out.pulls.map((p) => [p.number, p.boss, p.complete, p.result, p.startId]), [
    [1, "Boss A", true, "kill", "101"],
    [2, "Boss B", true, "wipe", "102"],
  ]);
  const a = out.pulls[0];
  const b = out.pulls[1];
  assert.ok(a.skipRanges.some((r) => r.start >= 0));
  const aText = Buffer.from(a.bytes).toString("utf8");
  const bText = Buffer.from(b.bytes).toString("utf8");
  assert.ok(aText.includes("ENCOUNTER_START,101") && aText.includes("ENCOUNTER_END,101"));
  assert.ok(!aText.includes("Boss B"));
  assert.ok(aText.includes(at(5)) && !aText.includes(at(7)));
  assert.ok(bText.includes("ENCOUNTER_START,102") && bText.includes("ENCOUNTER_END,102"));
  assert.ok(!bText.includes("Boss A"));
  assert.ok(!bText.includes(at(2)));
  assert.ok(bText.includes(at(5)) && bText.includes(at(7)));
  assert.ok(bText.includes(at(5)));
  // Reading the file slice and skipping the other encounter's lines gives the same bytes.
  assert.ok(Buffer.from(a.bytes).equals(rebuild(bytes, a)));
  assert.ok(Buffer.from(b.bytes).equals(rebuild(bytes, b)));
});

test("browser cutter cuts trash between/around bosses, skips outside lines and requires 20 qualifying damage events", () => {
  function makeLog(leadingCount, outsideLines = false) {
    const lines = [
      `${at(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${at(0)}  ZONE_CHANGE,55,"Trash Zone",1`,
    ];
    for (let i = 0; i < leadingCount; i++) lines.push(dmg(1 + i * 0.2));
    lines.push(`${at(10)}  ENCOUNTER_START,1,"Zone Boss",1,5,55`);
    lines.push(dmg(11));
    lines.push(`${at(20)}  ENCOUNTER_END,1,"Zone Boss",1,5,1,9000`);
    for (let i = 0; i < 12; i++) lines.push(dmg(21 + i * 0.2));
    if (outsideLines) {
      lines.push(`${at(24)}  ZONE_CHANGE,0,"City",0`);
      lines.push(dmg(25)); // outside: left out and does not count
      lines.push(`11/16/2026 20:00:25.500-0  SAY,[1] "Tester", hello`);
    }
    lines.push(`${at(27)}  ZONE_CHANGE,55,"Trash Zone",1`);
    for (let i = 0; i < 8; i++) lines.push(dmg(28 + i * 0.2));
    lines.push(`${at(40)}  ENCOUNTER_START,2,"Second Boss",1,5,55`);
    lines.push(`${at(41)}  ENCOUNTER_END,2,"Second Boss",1,5,1,1000`);
    return Buffer.from(lines.join("\n") + "\n", "utf8");
  }
  // Leading stretch has 20 (passes); between bosses has 20 inside (12 + 8) (passes); outside line skipped.
  const bytes = makeLog(20, true);
  const out = runCutter(bytes);
  assert.equal(out.pulls.length, 2);
  assert.equal(out.trashes.length, 2);
  assert.equal(out.trashes[0].damageCount, 20);
  assert.equal(out.trashes[1].damageCount, 20);
  const t0 = out.trashes[0];
  const t1 = out.trashes[1];
  assert.equal(Math.round(t0.endMs), T0 + 10000);
  assert.equal(Math.round(t1.startMs), T0 + 20000);
  assert.equal(Math.round(t1.endMs), T0 + 40000);
  const t1Text = Buffer.from(t1.bytes).toString("utf8");
  assert.ok(t1Text.startsWith(t1.prefix));
  assert.ok(t1Text.includes(at(21)) && t1Text.includes(at(28.8)));
  assert.ok(!t1Text.includes("ENCOUNTER_"));
  assert.ok(!t1Text.includes("City") && !t1Text.includes("hello"));
  assert.ok(!t1Text.includes(at(25)));
  assert.ok(Buffer.from(t1.bytes).equals(rebuild(bytes, t1)));
  assert.ok(Buffer.from(t0.bytes).equals(rebuild(bytes, t0)));
  const minOut = runCutter(makeLog(19, false));
  assert.equal(minOut.trashes.length, 1, "between-boss stretch has 20; leading 19 dropped");
  assert.equal(minOut.trashes[0].startMs, T0 + 20000);
});

test("browser trash cutting ends at different instance map, 10 minutes outside, or a run split; near cap splits at a combat gap", () => {
  function base(lines) {
    return Buffer.from([
      `${at(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
      `${at(0)}  ZONE_CHANGE,66,"Map A",1`,
      ...lines,
    ].join("\n") + "\n", "utf8");
  }
  // Different instance map re-entered -> two stretches.
  const mapLines = [];
  for (let i = 0; i < 20; i++) mapLines.push(dmg(1 + i * 0.1));
  mapLines.push(`${at(3)}  ZONE_CHANGE,77,"Map B",1`);
  for (let i = 0; i < 20; i++) mapLines.push(dmg(4 + i * 0.1));
  const mapOut = runCutter(base(mapLines));
  assert.equal(mapOut.trashes.length, 2);
  assert.notEqual(mapOut.trashes[0].mapId, mapOut.trashes[1].mapId);

  // More than 10 minutes outside closes the stretch; returning starts a new one.
  const outsideLines = [];
  for (let i = 0; i < 20; i++) outsideLines.push(dmg(1 + i * 0.1));
  outsideLines.push(`${at(5)}  ZONE_CHANGE,0,"City",0`);
  outsideLines.push(`${at(5 + 11 * 60)}  ZONE_CHANGE,66,"Map A",1`);
  for (let i = 0; i < 20; i++) outsideLines.push(dmg(5 + 11 * 60 + 1 + i * 0.1));
  const outsideOut = runCutter(base(outsideLines));
  assert.equal(outsideOut.trashes.length, 2);
  assert.ok(outsideOut.trashes[0].endMs < outsideOut.trashes[1].startMs);

  // A run split gap over 4h closes the stretch too.
  const splitLines = [];
  for (let i = 0; i < 20; i++) splitLines.push(dmg(1 + i * 0.1));
  const after = 4 * 3600 + 30;
  for (let i = 0; i < 20; i++) splitLines.push(dmg(after + i * 0.1));
  const splitOut = runCutter(base(splitLines));
  assert.equal(splitOut.trashes.length, 2);

  // A stretch over the raw cap with a combat gap splits at that gap.
  const bigLines = [];
  const filler = "x".repeat(1000);
  for (let i = 0; i < 30; i++) bigLines.push(dmg(1 + i * 0.01) + " " + filler);
  let sec = 2;
  for (let i = 0; i < 32000; i++) {
    if (i === 30000) sec += 20; // gap in combat near the cap
    bigLines.push(dmg(sec) + " " + filler);
  }
  const bigOut = runCutter(base(bigLines));
  assert.equal(bigOut.trashesOversized.length, 0);
  assert.ok(bigOut.trashes.length >= 2, `expected split, got ${bigOut.trashes.length}`);
  for (const t of bigOut.trashes) {
    assert.ok(t.size <= MAX_RAW_BYTES, `trash size ${t.size}`);
    assert.ok(t.damageCount >= 20, `damage count ${t.damageCount}`);
  }
});

let server;
let browser;
let cdp;
let tmpDir;
before(async () => {
  if (!chromiumAvailable()) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-trash-upload-"));
});
after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function uploadLog() {
  const lines = [
    `${at(0)}  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1`,
    `${at(0)}  ZONE_CHANGE,88,"Upload Trash Zone",1`,
  ];
  for (let i = 0; i < 20; i++) lines.push(dmg(1 + i * 0.2));
  lines.push(`${at(10)}  ENCOUNTER_START,1,"Upload Boss",1,5,88`);
  lines.push(dmg(11));
  lines.push(`${at(20)}  ENCOUNTER_END,1,"Upload Boss",1,5,1,9000`);
  for (let i = 0; i < 20; i++) lines.push(dmg(21 + i * 0.2));
  lines.push(`${at(25)}  ZONE_CHANGE,0,"Outside City",0`);
  lines.push(dmg(25.5));
  lines.push(`${at(26)}  ZONE_CHANGE,88,"Upload Trash Zone",1`);
  lines.push(dmg(26.5));
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

test("browser upload sends cut trash after the report's first boss with the trash headers", { timeout: 60000 }, async (t) => {
  if (!chromiumAvailable()) return t.skip("chromium not installed");
  const log = uploadLog();
  const filePath = path.join(tmpDir, "trash upload.txt");
  fs.writeFileSync(filePath, log);
  const requests = [];
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/raids/*/pulls/*", requestStage: "Request" },
      { urlPattern: "*/api/raids/*/trash/*", requestStage: "Request" },
    ],
  });
  cdp.on("Fetch.requestPaused", async (params) => {
    const req = params.request;
    if (req.method === "PUT") {
      requests.push({ url: req.url, headers: req.headers, postData: req.postData || "" });
    }
    await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  });
  await cdp.send("Page.navigate", { url: server.base + "/" });
  await cdp.waitFor("document.readyState === 'complete' && document.getElementById('sessions-loading').hidden === true", { timeout: 15000 });
  await cdp.evaluate("document.getElementById('open-upload').click(); true");
  await cdp.send("DOM.enable");
  const doc = await cdp.send("DOM.getDocument");
  const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#file-input" });
  await cdp.send("DOM.setFileInputFiles", { files: [filePath], nodeId: node.nodeId });
  await cdp.waitFor("document.getElementById('preview').hidden === false && document.getElementById('upload-sessions').children.length === 1", { timeout: 15000 });
  const preview = await cdp.evaluate("document.getElementById('upload-sessions').innerText");
  assert.ok(preview.includes("Upload Boss"), preview);
  assert.ok(preview.includes("2 trash stretches"), preview);
  await cdp.evaluate("document.getElementById('start-upload').click(); true");
  await cdp.waitFor("document.getElementById('share-links').hidden === false", { timeout: 30000 });
  const share = await cdp.evaluate("document.getElementById('share-list').innerText");
  const raidId = /\/r\/([0-9a-f]{32})/.exec(share)[1];
  assert.equal(requests.length, 3, requests.map((r) => r.url).join(" "));
  assert.match(requests[0].url, new RegExp(`/api/raids/${raidId}/pulls/1$`));
  assert.match(requests[1].url, new RegExp(`/api/raids/${raidId}/trash/1$`));
  assert.match(requests[2].url, new RegExp(`/api/raids/${raidId}/trash/2$`));
  for (const req of requests.slice(1)) {
    const hdr = (name) => {
      for (const k of Object.keys(req.headers)) if (k.toLowerCase() === name.toLowerCase()) return req.headers[k];
      return undefined;
    };
    assert.equal(hdr("X-Edit-Key"), requests[0].headers["X-Edit-Key"] || hdr("X-Edit-Key"));
    assert.ok(hdr("X-Edit-Key"));
    assert.ok(hdr("X-Trash-Start-Ms"));
    assert.ok(hdr("X-Trash-End-Ms"));
    assert.equal(hdr("X-Trash-Map"), "88");
    assert.match(hdr("X-Trash-Fingerprint"), /^[0-9a-f]{64}$/);
  }
  const list = await (await fetch(`${server.base}/api/raids/${raidId}`)).json();
  assert.equal(list.pulls.length, 1);
  assert.equal(list.trash.length, 2);
  assert.deepEqual(list.trash.map((x) => x.n), [1, 2]);
  assert.ok(list.trash[0].startMs < list.trash[1].startMs);
  const raw1 = zlib.gunzipSync(Buffer.from(await (await fetch(`${server.base}/api/raids/${raidId}/trash/1/raw`)).arrayBuffer())).toString("utf8");
  const raw2 = zlib.gunzipSync(Buffer.from(await (await fetch(`${server.base}/api/raids/${raidId}/trash/2/raw`)).arrayBuffer())).toString("utf8");
  assert.ok(raw1.startsWith(`${at(0)}  COMBAT_LOG_VERSION`));
  assert.ok(raw1.includes("Upload Trash Zone") && !raw1.includes("ENCOUNTER_START"));
  assert.ok(raw2.includes(at(21)) && raw2.includes(at(26.5)) && !raw2.includes("Outside City") && !raw2.includes(at(25.5)));
  assert.ok(!raw2.includes("ENCOUNTER_"));
});
