// Run overview timeline: whole-run trash bands, background loading, minimum
// band widths, the timeline Trash toggle and live trash arrival.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chromiumAvailable, launchChromium, sleep } from "./cdp.mjs";
import { startWorker } from "./server.mjs";

const hasChromium = chromiumAvailable();
let server;
let browser;
let cdp;
let control;

function hit() {
  return crypto.randomBytes(16).toString("hex");
}

function bucketsFor(duration, base = 100) {
  const step = duration <= 30 ? 1 : Math.max(1, Math.ceil(duration / 20));
  const buckets = [];
  for (let t = 0; t < duration; t += step) {
    buckets.push([t, base * (t + 1), base * (t + 1) / 2, base * (t + 1) / 4]);
  }
  if (buckets.length === 0) buckets.push([0, base, base / 2, base / 4]);
  return { step, buckets };
}

function makeParsed({
  boss = "Boss",
  trash = false,
  start = 100000,
  duration = 10,
  kill = true,
  deaths = [],
} = {}) {
  const tl = bucketsFor(duration);
  return {
    encounter: {
      name: trash ? null : boss,
      kill: trash ? false : kill,
      boss: !trash,
      zone: "Test Zone",
      start,
      end: start + duration,
      duration,
      year: 2026,
    },
    players: [{
      name: "Player1-Realm",
      class: "WARRIOR",
      damage: 100 * duration,
      healing: 50 * duration,
      effectiveHealing: 50 * duration,
      overhealing: 0,
      deaths: deaths.length,
      damageTaken: 0,
      friendlyDamage: 0,
      abilities: [],
      friendlyAbilities: [],
      healingAbilities: [],
      damageTakenBy: [],
    }],
    petOwners: {},
    deaths: deaths.map((d) => ({
      player: d.player ?? "Player1-Realm",
      t: d.t,
      killer: null,
      ability: null,
      amount: null,
      recap: [],
    })),
    timeline: tl,
    interrupts: [],
    dispels: [],
    resurrects: [],
    absorbs: [],
    buffs: [],
    consumables: [],
  };
}

function setupScenario(bosses, trashes = []) {
  control.raidId = hit();
  control.pulls = bosses.map((_, i) => i + 1);
  control.parsed = new Map();
  bosses.forEach((data, i) => control.parsed.set(i + 1, data));
  control.trash = trashes.map((t) => ({ n: t.n, startMs: t.startMs, endMs: t.endMs, size: 100 }));
  for (const t of trashes) {
    if (t.data) control.parsed.set(-t.n, t.data);
  }
  control.fail = new Map();
  control.gates = new Map();
  control.requests = [];
}

function hold(n) {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  control.gates.set(n, { promise, resolve });
}

function release(n) {
  const gate = control.gates.get(n);
  if (!gate) return;
  control.gates.delete(n);
  gate.resolve();
}

async function waitNode(expr, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (expr()) return;
    await sleep(20);
  }
  throw new Error("node wait timed out");
}

function installControl(devtools) {
  control = {
    raidId: hit(),
    pulls: [],
    trash: [],
    parsed: new Map(),
    fail: new Map(),
    gates: new Map(),
    requests: [],
    status: new Map(),
  };
  devtools.on("Fetch.requestPaused", (params) => {
    const req = params.request;
    let url;
    try { url = new URL(req.url); } catch { return; }
    const listRe = new RegExp(`^/api/raids/${control.raidId}$`);
    if (req.method === "GET" && listRe.test(url.pathname)) {
      const body = JSON.stringify({
        pulls: control.pulls.map((p) => {
          const data = control.parsed.get(p);
          const enc = data && data.encounter ? data.encounter : null;
          return {
            pull: p,
            size: 100,
            etag: control.status.get(p) || `e${p}`,
            uploaded: "2026-12-28T20:00:00.000Z",
            boss: enc && typeof enc.name === "string" ? enc.name : "",
            result: enc && !enc.boss ? "" : (enc ? (enc.kill ? "kill" : "wipe") : ""),
            startMs: enc ? Math.round(Number(enc.start) * 1000) : 1000000 + p,
            durationMs: enc ? Math.round(Number(enc.duration) * 1000) : null,
            zone: enc && typeof enc.zone === "string" ? enc.zone : "",
          };
        }),
        trash: control.trash.map((t) => ({ n: t.n, startMs: t.startMs, endMs: t.endMs, size: t.size })),
      });
      devtools.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
        body: Buffer.from(body).toString("base64"),
      }).catch(() => {});
      return;
    }
    const m = /^\/__test\/parse\/(-?\d+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const n = Number(m[1]);
      control.requests.push(n);
      (async () => {
        const gate = control.gates.get(n);
        if (gate) await gate.promise;
        const fail = control.fail.get(n);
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

async function openRaid(hash = "") {
  await cdp.send("Page.navigate", { url: `${server.base}/r/${control.raidId}${hash}` });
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

async function timelineSnapshot() {
  return cdp.evaluate(`(function(){
    var wrap = document.getElementById('overview-timeline-chart');
    var m = wrap._model;
    var svg = wrap.querySelector('svg');
    var bands = Array.from(wrap.querySelectorAll('.overview-band'));
    return {
      note: document.getElementById('overview-timeline-note').textContent,
      caption: document.getElementById('overview-timeline-caption').textContent,
      idle: document.getElementById('overview-timeline-readout').textContent,
      aria: svg ? svg.getAttribute('aria-label') : '',
      sub: document.getElementById('overview-timeline-sub').textContent,
      chartWidth: m.w,
      totalDuration: m.duration,
      segments: m.segments.map(function(s){
        return { pull:s.pull, kind:s.kind, trash:!!s.trash, boss:s.boss, width:s.width, x0:s.x0, duration:s.duration };
      }),
      bands: bands.map(function(b){
        return { pull:b.getAttribute('data-band-pull'), cls:b.getAttribute('class'), text:b.textContent, aria:b.getAttribute('aria-label') };
      }),
      axis: Array.from(svg.querySelectorAll('text')).filter(function(t){ return /^\\d+:\\d\\d$/.test(t.textContent); }).map(function(t){
        var p = t.textContent.split(':');
        return { text:t.textContent, seconds:Number(p[0]) * 60 + Number(p[1]), x:Number(t.getAttribute('x')) };
      }),
      svgWidth: svg ? svg.getAttribute('width') : '',
      wrapClass: wrap.className,
      wrapScrollWidth: wrap.scrollWidth,
      wrapClientWidth: wrap.clientWidth
    };
  })()`);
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

test("timeline always draws bosses and trash in time order regardless of the overview switch", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const b1 = makeParsed({ boss: "Boss One", start: 100000, duration: 20 });
  const b2 = makeParsed({ boss: "Boss Two", start: 120000, duration: 30, kill: false });
  const tr1 = makeParsed({ trash: true, start: 110000, duration: 10 });
  const tr2 = makeParsed({ trash: true, start: 130000, duration: 15 });
  setupScenario([b1, b2], [
    { n: 1, startMs: 110000000, endMs: 110010000, data: tr1 },
    { n: 2, startMs: 130000000, endMs: 130015000, data: tr2 },
  ]);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openRaid();
  await waitModel("m.segments.length === 4 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  const snap = await timelineSnapshot();
  assert.deepEqual(snap.segments.map((s) => s.pull), [1, -1, 2, -2]);
  assert.deepEqual(snap.segments.map((s) => s.trash), [false, true, false, true]);
  assert.deepEqual(snap.bands.map((b) => b.cls), ["overview-band kill", "overview-band neutral", "overview-band wipe", "overview-band neutral"]);
  const fills = await cdp.evaluate(`Array.from(document.querySelectorAll('#overview-timeline-chart .overview-band')).map(function(b){
    var cs = getComputedStyle(b.querySelector('.band-rect'));
    return { fill: cs.fill, stroke: cs.stroke };
  })`);
  const alpha = (c) => { var m = /rgba?\(([^)]+)\)/.exec(c); if (!m) return 1; var p = m[1].split(','); return p.length > 3 ? Number(p[3]) : 1; };
  assert.ok(alpha(fills[1].fill) < alpha(fills[0].fill) || alpha(fills[1].fill) < alpha(fills[2].fill), JSON.stringify(fills));

  // Opening a trash band still opens that trash page.
  await cdp.evaluate('document.querySelector("#overview-timeline-chart .overview-band[data-band-pull=\\"-1\\"]").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); true');
  await cdp.waitFor('location.hash === "#trash=1" && document.getElementById("summary").textContent.startsWith("Trash")', { timeout: 10000 });
  await cdp.evaluate('document.getElementById("overview-button").click(); true');
  await waitModel("location.hash === '#overview' && m.segments.length === 4 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);

  const copyBefore = await cdp.evaluate('({ note: document.getElementById("overview-timeline-note").textContent, caption: document.getElementById("overview-timeline-caption").textContent, idle: document.getElementById("overview-timeline-readout").textContent, aria: document.querySelector("#overview-timeline-chart svg").getAttribute("aria-label"), sub: document.getElementById("overview-timeline-sub").textContent })');
  for (const scope of ["trash", "all"]) {
    await cdp.evaluate(`document.querySelector("#overview-scope button[data-overview-scope=${scope}]").click(); true`);
    await cdp.waitFor(`document.querySelector("#overview-scope button[data-overview-scope=${scope}]").getAttribute("aria-pressed") === "true"`, { timeout: 10000 });
    await waitModel("m.segments.length === 4 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
    const current = await timelineSnapshot();
    assert.deepEqual(current.segments.map((s) => s.pull), [1, -1, 2, -2], scope);
    const copy = await cdp.evaluate('({ note: document.getElementById("overview-timeline-note").textContent, caption: document.getElementById("overview-timeline-caption").textContent, idle: document.getElementById("overview-timeline-readout").textContent, aria: document.querySelector("#overview-timeline-chart svg").getAttribute("aria-label"), sub: document.getElementById("overview-timeline-sub").textContent })');
    assert.deepEqual(copy, copyBefore, scope);
  }
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("overview switch sits below the timeline above the pulls table and keeps mode numbers", { timeout: 60000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const b1 = makeParsed({ boss: "Boss One", start: 100000, duration: 20 });
  const b2 = makeParsed({ boss: "Boss Two", start: 120000, duration: 30 });
  const tr1 = makeParsed({ trash: true, start: 110000, duration: 10 });
  setupScenario([b1, b2], [{ n: 1, startMs: 110000000, endMs: 110010000, data: tr1 }]);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openRaid();
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);

  const rowInfo = () => cdp.evaluate(`(function(){
    var row = document.getElementById('overview-scope-row');
    var timeline = document.querySelector('.overview-timeline');
    var pulls = document.getElementById('overview-pulls').closest('section');
    var tr = timeline.getBoundingClientRect();
    var rr = row.getBoundingClientRect();
    var pr = pulls.getBoundingClientRect();
    return {
      hidden: row.hidden,
      afterTimeline: tr.bottom <= rr.top + 1,
      beforePulls: rr.bottom <= pr.top + 1,
      inSummary: document.getElementById('tab-summary').contains(row),
      pressed: Array.from(row.querySelectorAll('button')).map(function(b){ return [b.textContent, b.getAttribute('aria-pressed')]; })
    };
  })()`);
  const modeSnapshot = () => cdp.evaluate(`(function(){
    return {
      stats: Array.from(document.querySelectorAll('#summary .stat')).map(function(s){ return [s.querySelector('.stat-label').textContent, s.querySelector('.stat-value').textContent]; }),
      heroSub: document.querySelector('#summary .hero-sub').textContent,
      progress: document.getElementById('overview-progress').textContent,
      rows: Array.from(document.querySelectorAll('#overview-pulls tbody tr')).map(function(r){ return r.textContent; }),
      deaths: document.getElementById('overview-deaths').textContent,
      timelineIds: document.getElementById('overview-timeline-chart')._model.segments.map(function(s){ return s.pull; })
    };
  })()`);
  const info = await rowInfo();
  assert.equal(info.hidden, false);
  assert.equal(info.afterTimeline, true, JSON.stringify(info));
  assert.equal(info.beforePulls, true, JSON.stringify(info));
  assert.equal(info.inSummary, true);
  assert.deepEqual(info.pressed, [["Bosses", "true"], ["Trash", "false"], ["All", "false"]]);

  const bosses = await modeSnapshot();
  assert.deepEqual(bosses.stats, [["Kills", "2"], ["Wipes", "0"], ["Pulls", "2 of 2"], ["Total fight time", "50s"]]);
  assert.match(bosses.heroSub, /Pulls 1/);
  assert.equal(bosses.rows.length, 2);
  assert.ok(!bosses.rows.join(" ").includes("Trash"));
  assert.deepEqual(bosses.timelineIds, [1, -1, 2]);

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=trash]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 stretch loaded"', { timeout: 10000 });
  assert.equal((await rowInfo()).afterTimeline, true);
  const trash = await modeSnapshot();
  assert.deepEqual(trash.stats, [["Trash stretches", "1 of 1"], ["Deaths", "0"], ["Total fight time", "10s"], ["Players", "1"]]);
  assert.match(trash.heroSub, /1 trash stretch/);
  assert.equal(trash.rows.length, 1);
  assert.ok(trash.rows[0].includes("Trash"));
  assert.deepEqual(trash.timelineIds, [1, -1, 2]);

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=all]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 3 loaded"', { timeout: 10000 });
  assert.equal((await rowInfo()).afterTimeline, true);
  const all = await modeSnapshot();
  assert.deepEqual(all.stats, [["Kills", "2"], ["Wipes", "0"], ["Bosses", "2"], ["Trash", "1"], ["Total fight time", "1:00"]]);
  assert.match(all.heroSub, /Bosses 2 · Trash 1/);
  assert.equal(all.rows.length, 3);
  assert.deepEqual(all.timelineIds, [1, -1, 2]);

  // Consumes, Deaths and Utility keep their own switch in its old place.
  for (const tab of ["consumes", "deathlog", "utility"]) {
    await cdp.evaluate(`document.querySelector("#tab-btn-${tab}").click(); true`);
    await cdp.waitFor(`document.getElementById("tab-${tab}").hidden === false`, { timeout: 10000 });
    const tabSwitch = await cdp.evaluate(`(function(){
      var row = document.getElementById('overview-scope-row');
      var panel = document.getElementById('tab-${tab}');
      return { hidden: row.hidden, inSummary: document.getElementById('tab-summary').contains(row), abovePanel: row.getBoundingClientRect().bottom <= panel.getBoundingClientRect().top + 1, pressed: Array.from(row.querySelectorAll('button')).map(function(b){ return b.getAttribute('aria-pressed'); }) };
    })()`);
    assert.equal(tabSwitch.hidden, false, tab);
    assert.equal(tabSwitch.abovePanel, true, tab);
    assert.deepEqual(tabSwitch.pressed, ["false", "false", "true"], tab);
  }
  await cdp.evaluate('document.querySelector("#tab-btn-summary").click(); true');
  await cdp.waitFor('document.getElementById("tab-summary").hidden === false', { timeout: 10000 });
  const back = await rowInfo();
  assert.equal(back.afterTimeline, true);
  assert.equal(back.beforePulls, true);
  assert.deepEqual(back.pressed, [["Bosses", "false"], ["Trash", "false"], ["All", "true"]]);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("overview summary loads bosses first then trash placeholders with stable widths, failures and direct boss pages", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const b1 = makeParsed({ boss: "Boss One", start: 100000, duration: 20 });
  const b2 = makeParsed({ boss: "Boss Two", start: 120000, duration: 10 });
  const tr1 = makeParsed({ trash: true, start: 110000, duration: 12 });
  const tr2 = makeParsed({ trash: true, start: 130000, duration: 8 });
  setupScenario([b1, b2], [
    { n: 1, startMs: 110000000, endMs: 110030000, data: tr1 },
    { n: 2, startMs: 130000000, endMs: 130020000, data: tr2 },
  ]);
  hold(-1);
  hold(-2);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openRaid();
  await waitModel("m.segments.length === 4 && m.segments[0].kind === 'fight' && m.segments[2].kind === 'fight' && m.segments[1].kind === 'loading' && m.segments[3].kind === 'loading'", 10000);
  assert.deepEqual(control.requests.filter((n) => n > 0), [2, 1]);
  const firstTrash = control.requests.findIndex((n) => n < 0);
  assert.ok(firstTrash === -1 || firstTrash >= 2, control.requests.join(","));
  const loading = await timelineSnapshot();
  assert.deepEqual(loading.segments.map((s) => s.kind), ["fight", "loading", "fight", "loading"]);
  assert.match(loading.sub, /2 pulls · 2 trash stretches/);
  assert.match(loading.sub, /loading/);
  assert.ok(loading.bands[1].cls.includes("placeholder"));
  assert.match(loading.bands[1].text, /Trash 1/);
  assert.match(loading.bands[1].text, /loading/);
  assert.match(loading.bands[1].aria, /loading/);

  release(-1);
  release(-2);
  await waitModel("m.segments.length === 4 && m.segments.every(function(s){ return s.kind === 'fight'; })", 10000);
  const loaded = await timelineSnapshot();
  const geom = (s) => s.segments.map((x) => [x.pull, x.width, x.x0]);
  assert.deepEqual(geom(loaded), geom(loading), "trash placeholders keep their final width and position");
  assert.equal(loaded.chartWidth, loading.chartWidth);
  assert.equal(loaded.svgWidth, loading.svgWidth);
  assert.equal(loaded.wrapScrollWidth, loading.wrapScrollWidth);
  assert.equal(loaded.segments[1].duration, 12);
  assert.equal(loaded.segments[3].duration, 8);
  assert.equal(loaded.totalDuration, 50, "axis duration uses parsed fighting time, not metadata span");
  assert.ok(loaded.axis.length > 0);
  for (const label of loaded.axis) assert.ok(label.seconds <= 50.001, JSON.stringify(label));
  assert.ok(!loaded.bands[1].text.includes("loading"));

  // One trash stretch fails permanently; the rest of the timeline still works.
  const boss = makeParsed({ boss: "Boss Solo", start: 100000, duration: 20 });
  const broken = makeParsed({ trash: true, start: 110000, duration: 10 });
  const good = makeParsed({ trash: true, start: 130000, duration: 8 });
  setupScenario([boss], [
    { n: 1, startMs: 110000000, endMs: 110010000, data: broken },
    { n: 2, startMs: 130000000, endMs: 130008000, data: good },
  ]);
  control.parsed.delete(-1);
  control.fail.set(-1, 422);
  await openRaid();
  await waitModel("m.segments.length === 3 && m.segments[0].kind === 'fight' && m.segments[1].kind === 'failed' && m.segments[2].kind === 'fight'", 10000);
  const failed = await timelineSnapshot();
  assert.ok(failed.bands[1].cls.includes("failed"));
  assert.match(failed.bands[1].text, /failed/);
  assert.match(failed.bands[1].aria, /unavailable/);
  await cdp.evaluate('document.querySelector("#overview-timeline-chart .overview-band[data-band-pull=\\"-2\\"]").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); true');
  await cdp.waitFor('location.hash === "#trash=2" && document.getElementById("summary").textContent.startsWith("Trash")', { timeout: 10000 });

  // A direct boss page does not download trash.
  setupScenario([makeParsed({ boss: "Boss Only", start: 100000, duration: 20 })], [
    { n: 1, startMs: 110000000, endMs: 110010000, data: makeParsed({ trash: true, start: 110000, duration: 10 }) },
  ]);
  await openRaid("#pull=1");
  await cdp.waitFor('document.getElementById("summary").textContent.includes("Boss Only")', { timeout: 10000 });
  await sleep(400);
  assert.ok(control.requests.every((n) => n > 0), "direct boss page requested trash: " + control.requests.join(","));
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("overview timeline keeps usable boss band widths and honest time labels at 1440 and 390", { timeout: 120000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const specs = [
    { trash: false, duration: 1, start: 100000 },
    { trash: true, duration: 576, start: 100002 },
    { trash: false, duration: 2, start: 100600 },
    { trash: true, duration: 25, start: 100603 },
    { trash: false, duration: 10, start: 100630 },
    { trash: true, duration: 973, start: 100641 },
    { trash: false, duration: 41, start: 101620 },
    { trash: true, duration: 369, start: 101662 },
    { trash: false, duration: 163, start: 102040 },
  ];
  const bosses = [];
  const trashes = [];
  for (const spec of specs) {
    if (spec.trash) {
      trashes.push({ n: trashes.length + 1, startMs: spec.start * 1000, endMs: (spec.start + spec.duration) * 1000, data: makeParsed({ trash: true, start: spec.start, duration: spec.duration }) });
    } else {
      bosses.push(makeParsed({ boss: "Boss " + (bosses.length + 1), start: spec.start, duration: spec.duration }));
    }
  }
  setupScenario(bosses, trashes);
  const checkWidths = async (width) => {
    const info = await cdp.evaluate(`(function(){
      var wrap = document.getElementById('overview-timeline-chart');
      var m = wrap._model;
      var svg = wrap.querySelector('svg');
      var bands = Array.from(wrap.querySelectorAll('.overview-band'));
      var inside = true;
      for (var i = 0; i < bands.length; i++) {
        var r = bands[i].querySelector('.band-rect').getBoundingClientRect();
        var texts = bands[i].querySelectorAll('text');
        for (var j = 0; j < texts.length; j++) {
          var tr = texts[j].getBoundingClientRect();
          if (tr.width > 0 && (tr.left < r.left - 0.5 || tr.right > r.right + 0.5)) inside = false;
        }
      }
      return {
        bossWidths: m.segments.filter(function(s){ return !s.trash; }).map(function(s){ return s.width; }),
        trashWidths: m.segments.filter(function(s){ return s.trash; }).map(function(s){ return s.width; }),
        segments: m.segments.length,
        inside: inside,
        docScroll: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        wrapLeft: wrap.getBoundingClientRect().left,
        wrapRight: wrap.getBoundingClientRect().right,
        wrapClientWidth: wrap.clientWidth,
        wrapScrollWidth: wrap.scrollWidth,
        totalDuration: m.duration,
        axis: Array.from(svg.querySelectorAll('text')).filter(function(t){ return /^\\d+:\\d\\d$/.test(t.textContent); }).map(function(t){
          var p = t.textContent.split(':');
          return { seconds:Number(p[0]) * 60 + Number(p[1]), x:Number(t.getAttribute('x')) };
        }),
        left: m.left,
        plotRight: m.left + m.plotW
      };
    })()`);
    assert.equal(info.segments, 9, "width " + width);
    assert.equal(info.bossWidths.length, 5);
    for (const w of info.bossWidths) assert.ok(w >= 64 - 0.01, `boss width ${w} at ${width}`);
    assert.ok(info.inside, "band labels stay inside their bands at " + width);
    assert.ok(info.docScroll <= info.innerWidth + 1, `page overflow at ${width}: ${info.docScroll}`);
    assert.ok(info.wrapLeft >= -0.5 && info.wrapRight <= width + 0.5, `chart wrapper fits at ${width}`);
    assert.ok(info.axis.length > 0);
    for (let i = 0; i < info.axis.length; i++) {
      assert.ok(info.axis[i].seconds <= info.totalDuration + 0.001, `axis label past parsed duration at ${width}`);
      assert.ok(info.axis[i].x >= info.left - 1 && info.axis[i].x <= info.plotRight + 1, `axis label inside plot at ${width}`);
      if (i > 0) assert.ok(info.axis[i].x >= info.axis[i - 1].x - 0.01, "axis labels move forward");
    }
    assert.equal(info.totalDuration, 2160);
    return info;
  };
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openRaid();
  await waitModel("m.segments.length === 9 && m.segments.every(function(s){ return s.kind === 'fight'; })", 10000);
  await checkWidths(1440);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(350);
  await waitModel("m.segments.length === 9 && m.segments.every(function(s){ return s.kind === 'fight'; })", 10000);
  await checkWidths(390);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("overview timeline trash toggle restores the boss-only view from cache and is independent of the overview switch", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const b1 = makeParsed({ boss: "Boss One", start: 100000, duration: 20 });
  const b2 = makeParsed({ boss: "Boss Two", start: 120000, duration: 10 });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  setupScenario([b1, b2], []);
  await openRaid();
  await waitModel("m.segments.length === 2 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  assert.equal(await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").hidden'), true);
  const baseline = await timelineSnapshot();

  const tr1 = makeParsed({ trash: true, start: 110000, duration: 15 });
  setupScenario([b1, b2], [{ n: 1, startMs: 110000000, endMs: 110015000, data: tr1 }]);
  await openRaid();
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  const toggle = await cdp.evaluate(`(function(){
    var b = document.querySelector('#overview-timeline-legend button[data-overview-series=trash]');
    return { hidden: b.hidden, text: b.textContent, pressed: b.getAttribute('aria-pressed'), cls: b.className, tag: b.tagName };
  })()`);
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.tag, "BUTTON");
  assert.equal(toggle.pressed, "true");
  assert.ok(toggle.cls.includes("legend-btn"));
  assert.equal(toggle.text.trim(), "Trash");
  const trashRequests = () => control.requests.filter((n) => n === -1).length;
  assert.equal(trashRequests(), 1);

  await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").click(); true');
  await waitModel("m.segments.length === 2 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  assert.equal(await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").getAttribute("aria-pressed")'), "false");
  const off = await timelineSnapshot();
  assert.deepEqual(off, baseline, "trash off equals today's boss-only timeline");

  // Keyboard toggles it back on without another download or parse.
  await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").focus(); true');
  const requestCount = control.requests.length;
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  assert.equal(await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").getAttribute("aria-pressed")'), "true");
  assert.equal(control.requests.length, requestCount);
  assert.equal(trashRequests(), 1);

  // The two controls are independent.
  await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").click(); true');
  await waitModel("m.segments.length === 2", 8000);
  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=trash]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 1 stretch loaded"', { timeout: 10000 });
  let snap = await timelineSnapshot();
  assert.deepEqual(snap.segments.map((s) => s.pull), [1, 2]);
  assert.equal(snap.caption, "Boss fights only, time between pulls is not shown");
  assert.ok(!(await cdp.evaluate('document.getElementById("overview-pulls").textContent')).includes("Boss One"));
  assert.match(await cdp.evaluate('document.getElementById("overview-pulls").textContent'), /T1Trash/);

  await cdp.evaluate('document.querySelector("#overview-timeline-legend button[data-overview-series=trash]").click(); true');
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  snap = await timelineSnapshot();
  assert.deepEqual(snap.segments.map((s) => s.pull), [1, -1, 2]);
  assert.match(snap.caption, /time between/);
  assert.equal(await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=trash]").getAttribute("aria-pressed")'), "true");
  assert.match(await cdp.evaluate('document.getElementById("overview-pulls").textContent'), /T1Trash/);
  assert.ok(!(await cdp.evaluate('document.getElementById("overview-pulls").textContent')).includes("Boss One"));

  await cdp.evaluate('document.querySelector("#overview-scope button[data-overview-scope=bosses]").click(); true');
  await cdp.waitFor('document.getElementById("overview-progress").textContent === "All 2 pulls loaded"', { timeout: 10000 });
  snap = await timelineSnapshot();
  assert.deepEqual(snap.segments.map((s) => s.pull), [1, -1, 2]);
  assert.ok((await cdp.evaluate('document.getElementById("overview-pulls").textContent')).includes("Boss One"));
  assert.equal(trashRequests(), 1);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});

test("no-trash overview timeline is unchanged and a live trash stretch keeps hover, focus and scroll", { timeout: 90000 }, async (t) => {
  if (!hasChromium) return t.skip("chromium not available");
  const b1 = makeParsed({ boss: "Live One", start: 100000, duration: 10 });
  const b2 = makeParsed({ boss: "Live Two", start: 120000, duration: 10 });
  setupScenario([b1, b2], []);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 500, deviceScaleFactor: 1, mobile: false });
  await openRaid();
  await waitModel("m.segments.length === 2 && m.segments.every(function(s){ return s.kind === 'fight'; })", 8000);
  const noTrash = await cdp.evaluate(`(function(){
    var b = document.querySelector('#overview-timeline-legend button[data-overview-series=trash]');
    return {
      hidden: b.hidden,
      visibleLegend: Array.from(document.querySelectorAll('#overview-timeline-legend button')).filter(function(x){ return x.offsetParent !== null; }).map(function(x){ return x.textContent; }),
      note: document.getElementById('overview-timeline-note').textContent,
      caption: document.getElementById('overview-timeline-caption').textContent,
      idle: document.getElementById('overview-timeline-readout').textContent,
      aria: document.querySelector('#overview-timeline-chart svg').getAttribute('aria-label'),
      sub: document.getElementById('overview-timeline-sub').textContent,
      scrollClass: document.getElementById('overview-timeline-chart').className
    };
  })()`);
  assert.equal(noTrash.hidden, true);
  assert.deepEqual(noTrash.visibleLegend, ["Raid DPS", "Raid HPS", "Raid DTPS", "Deaths"]);
  assert.equal(noTrash.note, "Rates are per pull · hover or use arrow keys");
  assert.equal(noTrash.caption, "Boss fights only, time between pulls is not shown");
  assert.equal(noTrash.idle, "Hover or focus the chart to read rates by fight. Activate a pull band to open that pull.");
  assert.match(noTrash.aria, /Boss fights are laid end to end with time between pulls removed/);
  assert.equal(noTrash.sub, "2 pulls");
  assert.ok(!noTrash.scrollClass.includes("overview-chart-scroll"));

  await cdp.evaluate('document.querySelector("#overview-timeline-chart svg").focus(); true');
  await cdp.evaluate('document.querySelector("#overview-timeline-chart svg").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); true');
  await cdp.evaluate('document.querySelector("#overview-timeline-chart .overview-band[data-band-pull=\\"1\\"]").focus(); true');
  await cdp.evaluate('window.scrollTo(0, 140); true');
  await sleep(80);
  const before = await cdp.evaluate(`({
    scroll: window.scrollY,
    readout: document.getElementById('overview-timeline-readout').textContent,
    hoverVisible: document.querySelector('#overview-timeline-chart .hover-line').getAttribute('visibility'),
    focusBand: document.activeElement && document.activeElement.getAttribute('data-band-pull')
  })`);
  assert.ok(before.scroll > 0, "page is scrolled");
  assert.ok(before.readout.includes("Live One"), before.readout);
  assert.equal(before.hoverVisible, "visible");
  assert.equal(before.focusBand, "1");

  const tr1 = makeParsed({ trash: true, start: 110000, duration: 10 });
  hold(-1);
  control.trash.push({ n: 1, startMs: 110000000, endMs: 110010000, size: 100 });
  control.parsed.set(-1, tr1);
  await pollNow();
  await waitModel("m.segments.length === 3 && m.segments[1].kind === 'loading'", 10000);
  let live = await cdp.evaluate(`({
    scroll: window.scrollY,
    readout: document.getElementById('overview-timeline-readout').textContent,
    hoverVisible: document.querySelector('#overview-timeline-chart .hover-line').getAttribute('visibility'),
    focusBand: document.activeElement && document.activeElement.getAttribute('data-band-pull'),
    toggleHidden: document.querySelector('#overview-timeline-legend button[data-overview-series=trash]').hidden,
    togglePressed: document.querySelector('#overview-timeline-legend button[data-overview-series=trash]').getAttribute('aria-pressed')
  })`);
  assert.equal(live.toggleHidden, false);
  assert.equal(live.togglePressed, "true");
  assert.deepEqual({ scroll: live.scroll, readout: live.readout, hoverVisible: live.hoverVisible, focusBand: live.focusBand }, before);
  release(-1);
  await waitModel("m.segments.length === 3 && m.segments.every(function(s){ return s.kind === 'fight'; })", 10000);
  live = await cdp.evaluate(`({
    scroll: window.scrollY,
    readout: document.getElementById('overview-timeline-readout').textContent,
    hoverVisible: document.querySelector('#overview-timeline-chart .hover-line').getAttribute('visibility'),
    focusBand: document.activeElement && document.activeElement.getAttribute('data-band-pull')
  })`);
  assert.deepEqual({ scroll: live.scroll, readout: live.readout, hoverVisible: live.hoverVisible, focusBand: live.focusBand }, before);
  assert.equal(control.requests.filter((n) => n === -1).length, 1);
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
});
