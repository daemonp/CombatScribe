// Desktop and phone browser check for trash stretches, with screenshots.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker, testdataDir, summaryHeadersFor, EDIT_KEY } from "./server.mjs";

const hasChromium = chromiumAvailable();
const acl = fs.readFileSync(path.join(testdataDir, "acl_fenrus_pull.txt"));
const context = fs.readFileSync(path.join(testdataDir, "context_prefix_pull.txt"));
const trashRaw = Buffer.from(
  context.toString("utf8").split("\n").filter((l) => !l.includes("ENCOUNTER_START") && !l.includes("ENCOUNTER_END")).join("\n"),
  "utf8",
);
const shotsDir = process.env.TRASH_SHOTS_DIR || path.join(os.tmpdir(), "csl-trash-shots");

let server;
let browser;
let cdp;

before(async () => {
  if (!hasChromium) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
});
after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

async function seed() {
  const raid = crypto.randomBytes(16).toString("hex");
  async function put(pathName, headers, body) {
    const res = await fetch(`${server.base}${pathName}`, { method: "PUT", headers, body: zlib.gzipSync(body) });
    assert.equal(res.status, 201, `pull ${await res.clone().text()}`);
  }
  await put(`/api/raids/${raid}/pulls/1`, summaryHeadersFor(zlib.gzipSync(context)), context);
  await put(`/api/raids/${raid}/pulls/2`, summaryHeadersFor(zlib.gzipSync(acl)), acl);
  const list = await (await fetch(`${server.base}/api/raids/${raid}`)).json();
  const starts = list.pulls.map((p) => p.startMs).sort((a, b) => a - b);
  const start = Math.round((starts[0] + starts[1]) / 2);
  const res = await fetch(`${server.base}/api/raids/${raid}/trash/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/gzip",
      "X-Edit-Key": EDIT_KEY,
      "X-Trash-Start-Ms": String(start),
      "X-Trash-End-Ms": String(start + 300000),
      "X-Trash-Map": "229",
      "X-Trash-Fingerprint": crypto.createHash("sha256").update(trashRaw).digest("hex"),
    },
    body: zlib.gzipSync(trashRaw),
  });
  assert.equal(res.status, 200, await res.text());
  return raid;
}

async function shot(name, width, height) {
  const res = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const file = path.join(shotsDir, name);
  fs.writeFileSync(file, Buffer.from(res.data, "base64"));
  assert.ok(fs.statSync(file).size > 1000, `screenshot written: ${file}`);
  return file;
}

test("browser check and screenshots at 1440 and 390 with keyboard scope switching", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not installed");
  const raid = await seed();
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}` });
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 30000 });
  await cdp.waitFor('document.querySelectorAll("#pulls .rail-trash").length === 1');
  await shot("overview-bosses-1440.png", 1440, 1000);
  const desktopOverflow = await cdp.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth");
  assert.ok(desktopOverflow <= 1, `desktop overflow ${desktopOverflow}`);

  // Keyboard: focus Trash and press Enter.
  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=trash]").focus(); true');
  const focusedTag = await cdp.evaluate('document.activeElement && document.activeElement.getAttribute("data-overview-scope")');
  assert.equal(focusedTag, "trash");
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 stretch loaded"', { timeout: 30000 });
  await sleep(150);
  await shot("overview-trash-1440.png", 1440, 1000);
  assert.match(await cdp.evaluate('document.getElementById("summary").textContent'), /Fighting time excludes gaps over 15s without combat/);

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=all]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 loaded"', { timeout: 30000 });
  await sleep(150);
  await shot("overview-all-1440.png", 1440, 1000);

  await cdp.evaluate('document.querySelector("#pulls .rail-trash").click(); true');
  await cdp.waitFor('location.hash === "#trash=1" && document.querySelectorAll("#damage .meter-row").length > 0', { timeout: 30000 });
  await sleep(150);
  await shot("trash-page-1440.png", 1440, 1000);
  assert.ok(!(await cdp.evaluate('document.getElementById("summary").textContent')).includes("WIPE"));

  // Phone width.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send("Page.navigate", { url: `${server.base}/r/${raid}?scope=all#overview` });
  await cdp.waitFor('location.search.includes("scope=all") && document.getElementById("overview-progress").textContent === "All 3 loaded"', { timeout: 30000 });
  await sleep(250);
  const phoneInfo = await cdp.evaluate('(function () { var row = document.getElementById("overview-scope-row"); var r = row.getBoundingClientRect(); var buttons = Array.from(row.querySelectorAll("button")).map(function (b) { var br = b.getBoundingClientRect(); return { text: b.textContent, left: br.left, right: br.right, pressed: b.getAttribute("aria-pressed") }; }); return { hidden: row.hidden, docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth, buttons: buttons, trashRail: document.querySelectorAll("#pulls .rail-trash").length, tableScroll: document.querySelector("#overview-pulls .table-scroll").scrollWidth, tableClient: document.querySelector("#overview-pulls .table-scroll").clientWidth }; })()');
  assert.equal(phoneInfo.hidden, false);
  assert.ok(phoneInfo.docScroll <= phoneInfo.docClient + 1, JSON.stringify(phoneInfo));
  assert.equal(phoneInfo.trashRail, 1);
  assert.equal(phoneInfo.buttons.length, 3);
  assert.ok(phoneInfo.buttons.every((b) => b.left >= 0 && b.right <= 390), JSON.stringify(phoneInfo.buttons));
  assert.deepEqual(phoneInfo.buttons.map((b) => b.pressed), ["false", "false", "true"]);
  await shot("overview-all-390.png", 390, 844);

  await cdp.evaluate('document.querySelector("#pulls .rail-trash").click(); true');
  await cdp.waitFor('location.hash === "#trash=1" && document.querySelectorAll("#damage .meter-row").length > 0', { timeout: 30000 });
  await sleep(200);
  const phoneTrash = await cdp.evaluate('({ docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth, tabs: Array.from(document.querySelectorAll("#pull-tabs button[data-tab]")).filter(function (b) { return !b.hidden && !b.disabled && b.offsetParent !== null; }).map(function (b) { return b.getAttribute("data-tab"); }) })');
  assert.ok(phoneTrash.docScroll <= phoneTrash.docClient + 1, JSON.stringify(phoneTrash));
  await shot("trash-page-390.png", 390, 844);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});
