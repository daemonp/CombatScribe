// Overview raid timeline browser tests: rates, mixed step sizes, 1-second
// pull, placeholders, live arrival, 40x300 performance, navigation, payloads
// and 390px fit.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chromiumAvailable, launchChromium } from "./cdp.mjs";
import { startWorker } from "./server.mjs";

const hasChromium = chromiumAvailable();
let server;
let browser;
let cdp;
let control;

function hit() {
  return crypto.randomBytes(16).toString("hex");
}

function makeParsed({
  boss = "Boss",
  kill = true,
  zone = "Test Zone",
  duration = 10,
  step = 1,
  buckets = null,
  deaths = [],
  players = null,
} = {}) {
  const b = buckets || Array.from({ length: Math.max(1, Math.floor(duration / step)) }, (_, i) => [
    i * step,
    100 * (i + 1),
    50 * (i + 1),
    25 * (i + 1),
  ]);
  const plist = players || [{
    name: "Player1-Realm",
    class: "WARRIOR",
    damage: b.reduce((s, x) => s + (Array.isArray(x) ? Number(x[1]) || 0 : 0), 0),
    healing: 0,
    effectiveHealing: b.reduce((s, x) => s + (Array.isArray(x) ? Number(x[2]) || 0 : 0), 0),
    deaths: deaths.length,
    overhealing: 0,
    damageTaken: 0,
    friendlyDamage: 0,
    abilities: [],
    friendlyAbilities: [],
    healingAbilities: [],
    damageTakenBy: [],
  }];
  return {
    encounter: {
      name: boss,
      kill,
      boss: true,
      zone,
      start: 1000,
      end: 1000 + duration,
      duration,
      year: 2026,
    },
    players: plist,
    petOwners: {},
    deaths: deaths.map((d) => ({
      player: d.player ?? "Player1-Realm",
      t: d.t,
      killer: null,
      ability: null,
      amount: null,
      recap: [],
    })),
    timeline: { step, buckets: b },
    interrupts: [],
    dispels: [],
    resurrects: [],
    absorbs: [],
    buffs: [],
    consumables: [],
  };
}

function installControl(devtools) {
  control = {
    raidId: hit(),
    listPulls: [],
    parsed: new Map(),
    failPulls: new Map(),
    holdPulls: new Map(),
    status: new Map(),
    requests: 0,
  };
  devtools.on("Fetch.requestPaused", (params) => {
    const req = params.request;
    let url;
    try { url = new URL(req.url); } catch { return; }
    const listRe = new RegExp(`^/api/raids/${control.raidId}$`);
    const testParseRe = /^\/__test\/parse\/(\d+)$/;
    let m;
    if (req.method === "GET" && listRe.test(url.pathname)) {
      control.requests++;
      const body = JSON.stringify({
        pulls: control.listPulls.map((p) => {
          const data = control.parsed.get(p);
          const enc = data && data.encounter ? data.encounter : null;
          return {
            pull: p,
            size: 100,
            etag: control.status.get(p) || `e${p}`,
            uploaded: "2026-12-28T20:00:00.000Z",
            boss: enc && typeof enc.name === "string" ? enc.name : "",
            result: enc ? (enc.kill ? "kill" : "wipe") : "",
            startMs: enc ? 1000000 + p : null,
            durationMs: enc ? Math.round(Number(enc.duration) * 1000) : null,
            zone: enc && typeof enc.zone === "string" ? enc.zone : "",
          };
        }),
      });
      devtools.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
        body: Buffer.from(body).toString("base64"),
      }).catch(() => {});
      return;
    }
    if (req.method === "GET" && (m = testParseRe.exec(url.pathname))) {
      const n = Number(m[1]);
      (async () => {
        if (control.holdPulls.has(n)) {
          if (control.holdPulls.get(n) === true || typeof control.holdPulls.get(n) !== "function") {
            await new Promise((resolve) => control.holdPulls.set(n, resolve));
          }
        }
        const fail = control.failPulls.get(n);
        if (fail) {
          await devtools.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: fail,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "injected failure" })).toString("base64"),
          });
          return;
        }
        const data = control.parsed.get(n);
        if (!data) {
          await devtools.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 404,
            responseHeaders: [{ name: "Content-Type", value: "application/json" }],
            body: Buffer.from(JSON.stringify({ error: "missing" })).toString("base64"),
          });
          return;
        }
        await devtools.send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
          body: Buffer.from(JSON.stringify(data)).toString("base64"),
        });
      })().catch(() => {});
      return;
    }
    devtools.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
  });
}

async function openRaid() {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${control.raidId}` });
  await cdp.waitFor(
    "document.readyState === 'complete' && !!document.getElementById('overview-timeline-chart') && document.getElementById('status').textContent.indexOf('Loading') === -1",
    { timeout: 15000, label: "report loaded" },
  );
}

async function pollNow() {
  await cdp.evaluate('window.dispatchEvent(new Event("focus")); true');
}

async function waitModel(expr, timeout = 15000) {
  await cdp.waitFor(
    `(function(){ var m = document.getElementById('overview-timeline-chart')._model; return !!m && (${expr}); })()`,
    { timeout },
  );
}

async function pressKey(key) {
  await cdp.evaluate(`document.querySelector('#overview-timeline-chart svg').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
}

function setupPulls(parsedList, { list } = {}) {
  control.listPulls = list || parsedList.map((_, i) => i + 1);
  control.parsed = new Map();
  control.failPulls = new Map();
  control.holdPulls = new Map();
  control.status = new Map();
  parsedList.forEach((data, i) => {
    if (data !== null) control.parsed.set(i + 1, data);
  });
}

before(async () => {
  if (!hasChromium) return;
  server = await startWorker();
  browser = await launchChromium();
  cdp = browser.cdp;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(function () {
      var parserValue;
      Object.defineProperty(window, "CslParser", {
        configurable: true,
        get: function () { return parserValue; },
        set: function (v) {
          parserValue = v;
          v.parseMain = function (params) {
            return fetch("/__test/parse/" + params.n).then(function (res) {
              if (!res.ok) {
                return res.json().catch(function () { return {}; }).then(function (body) {
                  var e = new Error(body && body.error ? body.error : "HTTP " + res.status);
                  e.status = res.status;
                  throw e;
                });
              }
              return res.json();
            });
          };
          v.parseLazy = function () { return Promise.resolve(null); };
        }
      });
    })();`,
  });
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/raids/*", requestStage: "Request" },
      { urlPattern: "*/__test/*", requestStage: "Request" },
    ],
  });
  installControl(cdp);
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

test("overview timeline rates match per-pull buckets, mixed steps, boundaries, deaths, keyboard readout and navigation", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.raidId = hit();
  const pull1 = makeParsed({
    boss: "Boss One",
    duration: 10,
    step: 1,
    buckets: Array.from({ length: 10 }, (_, i) => [i, (i + 1) * 100, (i + 1) * 10, (i + 1) * 5]),
    deaths: [{ player: "Player1-Realm", t: 2 }],
  });
  const pull2 = makeParsed({
    boss: "Boss Two",
    kill: false,
    duration: 20,
    step: 5,
    buckets: [
      [0, 1000, 100, 200],
      [5, 2000, 200, 400],
      [10, 3000, 300, 600],
      [15, 4000, 400, 800],
    ],
    deaths: [{ player: "Player1-Realm", t: 7 }],
  });
  const pull3 = makeParsed({
    boss: "Reset Boss",
    duration: 1,
    step: 1,
    buckets: [[0, 250, 50, 100]],
  });
  setupPulls([pull1, pull2, pull3]);
  await openRaid();
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })");

  const model = await cdp.evaluate(`(function(){
    var m = document.getElementById('overview-timeline-chart')._model;
    return {
      segments: m.segments.map(function(s){
        return {pull: s.pull, boss: s.boss, duration: s.duration, width: s.width, x0: s.x0,
          k0: s.points[0] && {dps: s.points[0].dps, hps: s.points[0].hps, dtps: s.points[0].dtps},
          kLast: s.points[s.points.length - 1] && {dps: s.points[s.points.length - 1].dps}
        };
      }),
      detailPoints: m.detailPoints,
      drawPoints: m.drawPoints,
      paths: document.querySelectorAll('#overview-timeline-chart .overview-segment-series').length,
      deathLines: document.querySelectorAll('#overview-timeline-chart .death-line').length,
      bands: Array.from(document.querySelectorAll('#overview-timeline-chart .overview-band')).map(function(b){
        return {pull: b.getAttribute('data-band-pull'), text: b.textContent, aria: b.getAttribute('aria-label'),
          tabindex: b.getAttribute('tabindex'), role: b.getAttribute('role')};
      })
    };
  })()`);
  assert.equal(model.detailPoints, 15);
  assert.equal(model.segments[0].k0.dps, 100);
  assert.equal(model.segments[0].k0.hps, 10);
  assert.equal(model.segments[0].k0.dtps, 5);
  assert.equal(model.segments[0].kLast.dps, 1000);
  assert.equal(model.segments[1].k0.dps, 200);
  assert.equal(model.segments[1].k0.hps, 20);
  assert.equal(model.segments[1].k0.dtps, 40);
  assert.equal(model.segments[1].kLast.dps, 800);
  assert.equal(model.segments[2].k0.dps, 250);
  assert.equal(model.segments[2].duration, 1);
  // Regular pulls keep widths proportional to time (10s vs 20s).
  const ratio = model.segments[1].width / model.segments[0].width;
  assert.ok(Math.abs(ratio - 2) < 0.02, `width ratio ${ratio}`);
  // 1-second pull has a visible minimum width.
  assert.ok(model.segments[2].width >= 20, `1s width ${model.segments[2].width}`);
  assert.equal(model.deathLines, 2);
  assert.equal(model.bands.length, 3);
  assert.equal(model.bands[0].role, "button");
  assert.equal(model.bands[0].tabindex, "0");
  assert.ok(model.bands[0].text.includes("Boss One"));
  assert.ok(model.bands[0].text.includes("Kill"));
  assert.ok(model.bands[1].text.includes("Boss Two"));
  assert.ok(model.bands[1].text.includes("Wipe"));
  assert.ok(model.bands[1].aria.includes("Boss Two") && model.bands[1].aria.includes("Wipe"));
  // Pull 3 is long enough for the Kill label at 3+ pulls.
  assert.ok(model.bands[2].text.includes("Kill"));

  // Keyboard readout: Home, boundary crossing, End; boss and time into fight.
  await cdp.evaluate("document.querySelector('#overview-timeline-chart svg').focus()");
  await pressKey("Home");
  let readout = await cdp.evaluate("document.getElementById('overview-timeline-readout').textContent");
  assert.ok(readout.includes("Boss One"), readout);
  assert.ok(readout.includes("Fight time 0:00"), readout);
  assert.ok(readout.includes("DPS 100.0"), readout);
  assert.ok(readout.includes("HPS 10.0"), readout);
  assert.ok(readout.includes("DTPS 5.0"), readout);
  await pressKey("ArrowRight");
  readout = await cdp.evaluate("document.getElementById('overview-timeline-readout').textContent");
  assert.ok(readout.includes("DPS 200.0"), readout);
  await pressKey("End");
  readout = await cdp.evaluate("document.getElementById('overview-timeline-readout').textContent");
  assert.ok(readout.includes("Reset Boss"), readout);
  assert.ok(readout.includes("Fight time 0:00"), readout);
  assert.ok(readout.includes("DPS 250.0"), readout);
  // Walk back across the boundary to the last point of pull 2.
  await pressKey("ArrowLeft");
  readout = await cdp.evaluate("document.getElementById('overview-timeline-readout').textContent");
  assert.ok(readout.includes("Boss Two"), readout);
  assert.ok(readout.includes("DPS 800.0"), readout);
  // Deaths readout at pull 1 t=2.
  await cdp.evaluate("document.querySelector('#overview-timeline-chart svg').focus()");
  await pressKey("Home");
  await pressKey("ArrowRight");
  await pressKey("ArrowRight");
  readout = await cdp.evaluate("document.getElementById('overview-timeline-readout').textContent");
  assert.ok(readout.includes("Deaths: Player1-Realm"), readout);

  // Series toggles hide series and deaths.
  await cdp.evaluate("document.querySelector('#overview-timeline-legend button[data-overview-series=\"deaths\"]').click()");
  assert.equal(await cdp.evaluate("document.querySelectorAll('#overview-timeline-chart .death-line').length"), 0);
  await cdp.evaluate("document.querySelector('#overview-timeline-legend button[data-overview-series=\"deaths\"]').click()");
  assert.equal(await cdp.evaluate("document.querySelectorAll('#overview-timeline-chart .death-line').length"), 2);

  // Click a band opens that pull.
  await cdp.evaluate("document.querySelector('#overview-timeline-chart .overview-band[data-band-pull=\"2\"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))");
  await cdp.waitFor("location.hash === '#pull=2' && document.getElementById('pull-view').hidden === false", { timeout: 5000 });
  // Reload and use the keyboard on a band.
  await openRaid();
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })");
  await cdp.evaluate(`(function(){
    var b = document.querySelector('#overview-timeline-chart .overview-band[data-band-pull="3"]');
    b.focus();
    b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await cdp.waitFor("location.hash === '#pull=3' && document.getElementById('pull-view').hidden === false", { timeout: 5000 });
});

test("overview timeline shows loading and failed placeholder bands and no line across failures", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.raidId = hit();
  setupPulls([
    makeParsed({ boss: "First Boss", duration: 5, step: 1 }),
    makeParsed({ boss: "Broken Boss", duration: 10, step: 1 }),
    makeParsed({ boss: "Last Boss", duration: 5, step: 1 }),
  ]);
  control.failPulls.set(2, 422);
  control.holdPulls.set(2, true); // hold pull 2 so the loading placeholder is observable
  await openRaid();
  await waitModel("m.segments.length === 3 && m.segments[1].kind === 'loading' && m.segments[2].kind === 'fight'");
  let info = await cdp.evaluate(`(function(){
    var m = document.getElementById('overview-timeline-chart')._model;
    var bands = Array.from(document.querySelectorAll('#overview-timeline-chart .overview-band'));
    return {
      seg1: m.segments[1].kind,
      bands: bands.map(function(b){ return {cls: b.getAttribute('class'), text: b.textContent, aria: b.getAttribute('aria-label')}; }),
      paths: Array.from(document.querySelectorAll('#overview-timeline-chart .overview-segment-series')).map(function(p){ return p.getAttribute('data-pull'); })
    };
  })()`);
  assert.ok(info.bands[1].cls.includes("loading"));
  assert.ok(info.bands[1].text.includes("loading"), info.bands[1].text);
  assert.ok(info.bands[1].aria.includes("loading"));
  assert.deepEqual([...new Set(info.paths)].sort(), ["3"]);

  // Release the held request with a 422 failure -> permanent failed placeholder.
  control.failPulls.set(2, 422);
  const releaseHold = control.holdPulls.get(2);
  assert.equal(typeof releaseHold, "function", "pull request is held");
  releaseHold();
  await cdp.waitFor("(function(){ var m=document.getElementById('overview-timeline-chart')._model; return m && m.segments[0].kind === 'fight' && m.segments[1].kind === 'failed' && m.segments[2].kind === 'fight'; })()", { timeout: 10000 });
  info = await cdp.evaluate(`(function(){
    var m = document.getElementById('overview-timeline-chart')._model;
    var bands = Array.from(document.querySelectorAll('#overview-timeline-chart .overview-band'));
    return {
      seg: m.segments[1].kind,
      band: {cls: bands[1].getAttribute('class'), text: bands[1].textContent, aria: bands[1].getAttribute('aria-label')},
      paths: Array.from(document.querySelectorAll('#overview-timeline-chart .overview-segment-series')).map(function(p){ return p.getAttribute('data-pull'); })
    };
  })()`);
  assert.equal(info.seg, "failed");
  assert.ok(info.band.cls.includes("failed"));
  assert.ok(info.band.text.includes("failed"), info.band.text);
  assert.ok(info.band.aria.includes("unavailable"), info.band.aria);
  assert.deepEqual([...new Set(info.paths)].sort(), ["1", "3"]);
});

test("live pull arrival keeps hover, focus and toggles", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.raidId = hit();
  setupPulls([
    makeParsed({ boss: "Live One", duration: 10, step: 1 }),
    makeParsed({ boss: "Live Two", duration: 10, step: 1 }),
  ]);
  await openRaid();
  await waitModel("m.segments.length === 2 && m.segments.every(function(s){ return s.kind === 'fight'; })");
  // Pin the overview so a live pull does not auto-follow to the pull page.
  await cdp.evaluate("document.getElementById('overview-button').click()");
  await waitModel("m.segments.length === 2 && m.segments.every(function(s){ return s.kind === 'fight'; })");
  // Toggle DPS off, hover a point with keyboard, then focus band 1.
  await cdp.evaluate("document.querySelector('#overview-timeline-legend button[data-overview-series=\"dps\"]').click()");
  assert.equal(await cdp.evaluate("document.querySelector('#overview-timeline-legend button[data-overview-series=\"dps\"]').getAttribute('aria-pressed')"), "false");
  await cdp.evaluate("document.querySelector('#overview-timeline-chart svg').focus()");
  await pressKey("ArrowRight");
  const readoutBefore = await cdp.evaluate("document.getElementById('overview-timeline-readout').textContent");
  assert.ok(readoutBefore.includes("Live One"));
  await cdp.evaluate("document.querySelector('#overview-timeline-chart .overview-band[data-band-pull=\"1\"]').focus()");
  // Add pull 3 to the list and parsed map; next poll brings it in.
  control.listPulls = [1, 2, 3];
  control.parsed.set(3, makeParsed({ boss: "Live Three", duration: 10, step: 1 }));
  control.status.set(3, '"e3"');
  await pollNow();
  await cdp.waitFor("(function(){ var m=document.getElementById('overview-timeline-chart')._model; return m && m.segments.length === 3 && m.segments[2].kind === 'fight'; })()", { timeout: 12000 });
  const state = await cdp.evaluate(`({
    focusBand: document.activeElement && document.activeElement.getAttribute('data-band-pull'),
    dpsPressed: document.querySelector('#overview-timeline-legend button[data-overview-series="dps"]').getAttribute('aria-pressed'),
    readout: document.getElementById('overview-timeline-readout').textContent,
    hoverVisible: document.querySelector('#overview-timeline-chart .hover-line').getAttribute('visibility'),
    bands: document.querySelectorAll('#overview-timeline-chart .overview-band').length,
    pull3Paths: document.querySelectorAll('#overview-timeline-chart .overview-segment-series[data-pull="3"]').length
  })`);
  assert.equal(state.focusBand, "1");
  assert.equal(state.dpsPressed, "false");
  assert.ok(state.readout.includes("Live One"), state.readout);
  assert.equal(state.hoverVisible, "visible");
  assert.equal(state.bands, 3);
  assert.ok(state.pull3Paths >= 2, "pull 3 has hps/dtps paths");
});

test("40 pulls with 300 points each reduce draw points, keep peaks and render quickly", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.raidId = hit();
  const parsed = [];
  for (let i = 0; i < 40; i++) {
    const buckets = Array.from({ length: 300 }, (_, b) => [
      b,
      100 + ((b * (i + 3)) % 97) * 10 + (b === (i * 7) % 300 ? 90000 : 0),
      50 + ((b * (i + 5)) % 89) * 5 + (b === (i * 11 + 3) % 300 ? 40000 : 0),
      30 + ((b * (i + 7)) % 53) * 2,
    ]);
    parsed.push(makeParsed({ boss: `Boss ${i + 1}`, duration: 300, step: 1, buckets }));
  }
  setupPulls(parsed);
  await openRaid();
  await waitModel("m.segments.length === 40 && m.segments.every(function(s){ return s.kind === 'fight'; })", 60000);
  const stats = await cdp.evaluate(`(function(){
    var m = document.getElementById('overview-timeline-chart')._model;
    var peaksOk = true;
    var maxExact = {dps: 0, hps: 0, dtps: 0};
    for (var i = 0; i < m.segments.length; i++) {
      var s = m.segments[i];
      for (var k of ['dps', 'hps', 'dtps']) {
        var mx = 0;
        for (var j = 0; j < s.points.length; j++) if (s.points[j][k] > mx) mx = s.points[j][k];
        if (mx > maxExact[k]) maxExact[k] = mx;
        if (!s.drawMax || Math.abs(s.drawMax[k] - mx) > 1e-6) peaksOk = false;
      }
    }
    var pathCommands = 0;
    var paths = document.querySelectorAll('#overview-timeline-chart .series-line');
    for (var p = 0; p < paths.length; p++) {
      var d = paths[p].getAttribute('d') || '';
      pathCommands += (d.match(/[ML]/g) || []).length;
    }
    return {
      detailPoints: m.detailPoints,
      drawPoints: m.drawPoints,
      pathCommands: pathCommands,
      peaksOk: peaksOk,
      maxExact: maxExact,
      renderMs: Number(document.getElementById('overview-timeline-chart').getAttribute('data-render-ms')),
      bands: document.querySelectorAll('#overview-timeline-chart .overview-band').length
    };
  })()`);
  console.log("overview timeline 40x300:", JSON.stringify(stats));
  assert.equal(stats.detailPoints, 12000);
  assert.ok(stats.drawPoints < stats.detailPoints, "draw points reduced");
  assert.ok(stats.pathCommands < stats.detailPoints * 3, "path commands reduced");
  assert.equal(stats.peaksOk, true, "peaks preserved for all series/pulls");
  assert.ok(stats.renderMs >= 0 && stats.renderMs < 1000, `render ms ${stats.renderMs}`);
  assert.equal(stats.bands, 40);
});

test("script payloads in boss names stay text in bands, labels and readout", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.raidId = hit();
  const payload = '<img src=x onerror=alert(1)></text><script>alert(2)</script>';
  setupPulls([makeParsed({ boss: payload, duration: 10, step: 1 })]);
  await openRaid();
  await waitModel("m.segments.length === 1 && m.segments[0].kind === 'fight'");
  await cdp.evaluate("document.querySelector('#overview-timeline-chart svg').focus()");
  await pressKey("Home");
  const info = await cdp.evaluate(`({
    bandText: document.querySelector('#overview-timeline-chart .overview-band').textContent,
    aria: document.querySelector('#overview-timeline-chart .overview-band').getAttribute('aria-label'),
    readout: document.getElementById('overview-timeline-readout').textContent,
    injected: document.querySelectorAll('#overview-timeline-chart img, #overview-timeline-chart script').length,
    onerrorAttrs: Array.from(document.querySelectorAll('#overview-timeline-chart *')).filter(function(n){ return n.getAttribute && n.getAttribute('onerror'); }).length
  })`);
  assert.ok(info.aria.includes(payload), info.aria);
  assert.ok(info.readout.includes(payload), info.readout);
  assert.equal(info.injected, 0);
  assert.equal(info.onerrorAttrs, 0);
});

test("overview timeline fits at 390px and labels stay inside their bands", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  control.raidId = hit();
  setupPulls([
    makeParsed({ boss: "Long Boss Name Number One", duration: 10, step: 1 }),
    makeParsed({ boss: "Reset", duration: 1, step: 1 }),
    makeParsed({ boss: "Another Very Long Boss Name", duration: 25, step: 5 }),
    makeParsed({ boss: "Fourth", duration: 8, step: 2, kill: false }),
    makeParsed({ boss: "Fifth Boss", duration: 12, step: 3 }),
  ]);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openRaid();
  await waitModel("m.segments.length === 5 && m.segments.every(function(s){ return s.kind === 'fight'; })");
  const info = await cdp.evaluate(`(function(){
    var m = document.getElementById('overview-timeline-chart')._model;
    var wrap = document.getElementById('overview-timeline-chart');
    var rect = wrap.getBoundingClientRect();
    var bands = Array.from(wrap.querySelectorAll('.overview-band'));
    var inside = true;
    var overflow = [];
    for (var i = 0; i < bands.length; i++) {
      var bandRect = bands[i].querySelector('.band-rect').getBoundingClientRect();
      var texts = bands[i].querySelectorAll('text');
      for (var j = 0; j < texts.length; j++) {
        var tr = texts[j].getBoundingClientRect();
        if (tr.width > 0 && (tr.left < bandRect.left - 0.5 || tr.right > bandRect.right + 0.5)) {
          inside = false;
          overflow.push(texts[j].textContent);
        }
      }
    }
    return {
      rectLeft: rect.left, rectRight: rect.right, scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth, inside: inside, overflow: overflow,
      resetWidth: m.segments[1].width,
      chartWidth: m.w
    };
  })()`);
  assert.ok(info.rectLeft >= 0 && info.rectRight <= 390.5, JSON.stringify(info));
  assert.ok(info.scrollWidth <= info.innerWidth, `scroll ${info.scrollWidth} > ${info.innerWidth}`);
  assert.ok(info.resetWidth >= 15, `1s reset band width ${info.resetWidth}`);
  assert.equal(info.inside, true, `labels overflow: ${info.overflow.join(", ")}`);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});
