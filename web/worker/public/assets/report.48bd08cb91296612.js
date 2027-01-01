
(function () {
  "use strict";
  var CONFIG = {
    wasmUrl: "/assets/scribe_parser.327ab412c7fcef9a.wasm",
    workerUrl: "/assets/parse_worker.dfaba9aac2ea032a.js",
    version: "scribe-327ab412c7fc-dfaba9aa",
    maxRawBytes: 33554432,
    maxGzipBytes: 8388608,
    cacheLimitBytes: 67108864
  };
  var META_STORE = "meta";
  var DATA_STORE = "data";
  var DB_NAME = "csl-parser-cache-v1";
  var cacheLimitBytes = CONFIG.cacheLimitBytes;
  var cacheEnabled = true;
  var cacheChain = Promise.resolve();
  var dbPromise = null;

  function capabilityError() {
    if (typeof WebAssembly !== "object" || typeof WebAssembly.instantiate !== "function") {
      return "This browser does not support WebAssembly, so pull logs cannot be parsed here.";
    }
    if (typeof DecompressionStream !== "function") {
      return "This browser does not support DecompressionStream, so pull logs cannot be decompressed here.";
    }
    if (typeof Worker !== "function") {
      return "This browser does not support Web Workers, so pull logs cannot be parsed here.";
    }
    return "";
  }

  function makeError(message, status, code) {
    var err = new Error(message || "pull could not be parsed");
    err.status = typeof status === "number" ? status : 0;
    err.code = code || "";
    return err;
  }

  function cancelledError() {
    var err = makeError("parse cancelled", 0, "cancelled");
    err.cancelled = true;
    return err;
  }

  function cacheSerialize(fn) {
    var run = function () {
      try {
        return Promise.resolve(fn());
      } catch (e) {
        return Promise.resolve(null);
      }
    };
    var p = cacheChain.then(run, run);
    cacheChain = p.then(function () {}, function () {});
    return p;
  }

  function openDb() {
    if (!cacheEnabled) return Promise.resolve(null);
    if (typeof indexedDB === "undefined" || !indexedDB) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve) {
      var settled = false;
      function done(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      var req;
      try {
        req = indexedDB.open(DB_NAME, 1);
      } catch (e) {
        done(null);
        return;
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        try {
          if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "key" });
          if (!db.objectStoreNames.contains(DATA_STORE)) db.createObjectStore(DATA_STORE, { keyPath: "key" });
        } catch (e) {
          // ignore
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        try {
          db.onversionchange = function () {
            try { db.close(); } catch (e) { /* ignore */ }
            dbPromise = null;
          };
        } catch (e) {
          // ignore
        }
        done(db);
      };
      req.onerror = function () { done(null); };
      req.onblocked = function () { done(null); };
      setTimeout(function () { done(null); }, 2500);
    });
    return dbPromise;
  }

  function cacheGet(key) {
    if (!cacheEnabled) return Promise.resolve(null);
    return cacheSerialize(function () {
      return openDb().then(function (db) {
        if (!db) return null;
        return new Promise(function (resolve) {
          var out = null;
          try {
            var tx = db.transaction([META_STORE, DATA_STORE], "readwrite");
            var metaStore = tx.objectStore(META_STORE);
            var dataStore = tx.objectStore(DATA_STORE);
            var mreq = metaStore.get(key);
            var dreq = dataStore.get(key);
            mreq.onsuccess = function () {
              var meta = mreq.result;
              if (meta) {
                meta.lastUsed = Date.now();
                try { metaStore.put(meta); } catch (e) { /* ignore */ }
              }
            };
            dreq.onsuccess = function () {
              var rec = dreq.result;
              if (rec && typeof rec.data === "string") out = rec.data;
            };
            tx.oncomplete = function () { resolve(out); };
            tx.onerror = function () { resolve(null); };
            tx.onabort = function () { resolve(null); };
          } catch (e) {
            resolve(null);
          }
        });
      }).catch(function () { return null; });
    }).then(function (value) { return value === undefined ? null : value; }, function () { return null; });
  }

  function cachePut(key, data, info) {
    if (!cacheEnabled) return Promise.resolve(false);
    if (typeof data !== "string") return Promise.resolve(false);
    var size = data.length;
    if (size > cacheLimitBytes) return Promise.resolve(false);
    return cacheSerialize(function () {
      return openDb().then(function (db) {
        if (!db) return false;
        return new Promise(function (resolve) {
          try {
            var tx = db.transaction([META_STORE, DATA_STORE], "readwrite");
            var metaStore = tx.objectStore(META_STORE);
            var dataStore = tx.objectStore(DATA_STORE);
            var allReq = metaStore.getAll();
            allReq.onsuccess = function () {
              var all = allReq.result || [];
              var entries = [];
              var total = 0;
              for (var i = 0; i < all.length; i++) {
                var e = all[i];
                if (!e || typeof e.key !== "string" || e.key === key) continue;
                total += Number(e.size) || 0;
                entries.push(e);
              }
              entries.sort(function (a, b) {
                return (Number(a.lastUsed) || 0) - (Number(b.lastUsed) || 0);
              });
              var idx = 0;
              while (total + size > cacheLimitBytes && idx < entries.length) {
                var victim = entries[idx++];
                metaStore.delete(victim.key);
                dataStore.delete(victim.key);
                total -= Number(victim.size) || 0;
              }
              metaStore.put({
                key: key,
                size: size,
                lastUsed: Date.now(),
                raidId: info && info.raidId ? info.raidId : "",
                pull: info && info.pull ? info.pull : 0,
                etag: info && info.etag ? info.etag : "",
                version: CONFIG.version,
                view: info && info.view ? info.view : ""
              });
              dataStore.put({ key: key, data: data });
            };
            tx.oncomplete = function () { resolve(true); };
            tx.onerror = function () { resolve(false); };
            tx.onabort = function () { resolve(false); };
          } catch (e) {
            resolve(false);
          }
        });
      }).catch(function () { return false; });
    }).then(function (value) { return value === true; }, function () { return false; });
  }

  function cacheClear() {
    return cacheSerialize(function () {
      return openDb().then(function (db) {
        if (!db) return false;
        return new Promise(function (resolve) {
          try {
            var tx = db.transaction([META_STORE, DATA_STORE], "readwrite");
            tx.objectStore(META_STORE).clear();
            tx.objectStore(DATA_STORE).clear();
            tx.oncomplete = function () { resolve(true); };
            tx.onerror = function () { resolve(false); };
            tx.onabort = function () { resolve(false); };
          } catch (e) {
            resolve(false);
          }
        });
      }).catch(function () { return false; });
    });
  }

  function cacheEntries() {
    return cacheSerialize(function () {
      return openDb().then(function (db) {
        if (!db) return [];
        return new Promise(function (resolve) {
          try {
            var tx = db.transaction(META_STORE, "readonly");
            var req = tx.objectStore(META_STORE).getAll();
            req.onsuccess = function () {
              var out = [];
              var all = req.result || [];
              for (var i = 0; i < all.length; i++) {
                out.push({
                  key: all[i].key,
                  size: all[i].size,
                  lastUsed: all[i].lastUsed,
                  raidId: all[i].raidId,
                  pull: all[i].pull,
                  etag: all[i].etag,
                  version: all[i].version,
                  view: all[i].view
                });
              }
              resolve(out);
            };
            tx.onerror = function () { resolve([]); };
            tx.onabort = function () { resolve([]); };
          } catch (e) {
            resolve([]);
          }
        });
      }).catch(function () { return []; });
    });
  }

  function cacheKeyFor(params) {
    var view = params.view || "main";
    var extra = (view === "detail" || view === "events" || view === "deaths" || view === "window") ? ":" + (params.query || "") : "";
    return params.raidId + "/" + params.n + "/" + (params.etag || "") + "/" + CONFIG.version + "/" + view + extra;
  }

  var worker = null;
  var current = null;
  var queue = [];
  var nextId = 1;
  var inflight = new Map();

  function createWorker() {
    var w = new Worker(CONFIG.workerUrl);
    w.onmessage = function (ev) { onWorkerMessage(w, ev.data || {}); };
    w.onerror = function (ev) {
      var msg = ev && ev.message ? ev.message : "parser worker failed";
      onWorkerFailure(w, makeError(msg, 500, "worker"));
    };
    w.onmessageerror = function () {
      onWorkerFailure(w, makeError("parser worker message failed", 500, "worker"));
    };
    return w;
  }

  function finishJob(job, err, value) {
    if (job.finished) return;
    job.finished = true;
    if (current === job) current = null;
    if (err) job.reject(err);
    else job.resolve(value);
    schedule();
  }

  function cancelJob(job) {
    if (!job || job.finished) return;
    job.cancelled = true;
    if (job.state === "pending") {
      var idx = queue.indexOf(job);
      if (idx !== -1) queue.splice(idx, 1);
      finishJob(job, cancelledError(), null);
      return;
    }
    if (job.state === "running" && current === job) {
      try { if (worker) worker.postMessage({ type: "cancel", id: job.id }); } catch (e) { /* ignore */ }
      if (worker) {
        try { worker.terminate(); } catch (e) { /* ignore */ }
        worker = null;
      }
      finishJob(job, cancelledError(), null);
    }
  }

  function schedule() {
    if (current || queue.length === 0) return;
    queue.sort(function (a, b) {
      return (a.priority - b.priority) || (a.id - b.id);
    });
    var job = queue.shift();
    if (!job || job.finished) {
      schedule();
      return;
    }
    if (!worker) {
      try {
        worker = createWorker();
      } catch (e) {
        finishJob(job, makeError("Parser worker could not start", 500, "worker"), null);
        return;
      }
    }
    current = job;
    job.state = "running";
    try {
      worker.postMessage({
        type: "parse",
        id: job.id,
        url: job.params.url,
        view: job.params.view || "main",
        query: job.params.query || "",
        raidId: job.params.raidId,
        n: job.params.n,
        etag: job.params.etag || "",
        wasmUrl: CONFIG.wasmUrl,
        maxRawBytes: CONFIG.maxRawBytes,
        maxGzipBytes: CONFIG.maxGzipBytes
      });
    } catch (e) {
      if (worker) {
        try { worker.terminate(); } catch (e2) { /* ignore */ }
        worker = null;
      }
      finishJob(job, makeError("Could not start the parser worker", 500, "worker"), null);
    }
  }

  function onWorkerMessage(w, msg) {
    if (!current || w !== worker) return;
    var job = current;
    if (msg.type !== "result" || msg.id !== job.id) return;
    if (msg.ok) {
      finishJob(job, null, msg.data);
    } else {
      var info = msg.error || {};
      var err = makeError(info.message, info.status, info.code);
      if (info.code === "cancelled") err.cancelled = true;
      finishJob(job, err, null);
    }
  }

  function onWorkerFailure(w, err) {
    if (w !== worker) return;
    var job = current;
    worker = null;
    if (job) finishJob(job, err, null);
  }

  function enqueueWorker(params, key) {
    return new Promise(function (resolve, reject) {
      var view = params.view || "main";
      var extra = (view === "detail" || view === "events" || view === "deaths" || view === "window") ? ":" + (params.query || "") : "";
      var job = {
        id: nextId++,
        key: key,
        params: params,
        priority: typeof params.priority === "number" ? params.priority : 1,
        resolve: resolve,
        reject: reject,
        state: "pending",
        cancelled: false,
        finished: false
      };
      queue.push(job);
      schedule();
    });
  }

  function requestCached(params) {
    var cap = capabilityError();
    if (cap) return Promise.reject(makeError(cap, 422, "unsupported"));
    var key = cacheKeyFor(params);
    if (inflight.has(key)) return inflight.get(key);
    var promise = cacheGet(key).then(function (cached) {
      if (cached !== null) {
        try {
          return JSON.parse(cached);
        } catch (e) {
          // corrupt cache entry: treat as a miss and overwrite it later
        }
      }
      return enqueueWorker(params, key).then(function (dataText) {
        var parsed;
        try {
          parsed = JSON.parse(dataText);
        } catch (e) {
          throw makeError("parser produced invalid JSON", 500);
        }
        return cachePut(key, dataText, {
          raidId: params.raidId,
          pull: params.n,
          etag: params.etag || "",
          view: (params.view || "main") + ((params.view === "detail" || params.view === "events" || params.view === "deaths") ? ":" + (params.query || "") : "")
        }).then(function () { return parsed; });
      });
    });
    inflight.set(key, promise);
    var cleanup = function () {
      if (inflight.get(key) === promise) inflight.delete(key);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  function parseMain(params) {
    var p = {};
    for (var k in params) if (Object.prototype.hasOwnProperty.call(params, k)) p[k] = params[k];
    p.view = "main";
    p.query = "";
    if (typeof p.priority !== "number") p.priority = 0;
    return requestCached(p);
  }

  function parseLazy(params) {
    var p = {};
    for (var k in params) if (Object.prototype.hasOwnProperty.call(params, k)) p[k] = params[k];
    if (!p.view) p.view = "timeline";
    if (typeof p.priority !== "number") p.priority = 0;
    return requestCached(p);
  }

  function focusPull(n, etag) {
    if (n === null && !etag) return;
    var jobs = queue.slice();
    for (var i = 0; i < jobs.length; i++) {
      var job = jobs[i];
      if (n !== null && job.params.n !== n) cancelJob(job);
      else if (etag !== undefined && job.params.etag && etag !== null && job.params.etag !== etag) cancelJob(job);
    }
    if (current) {
      if (n !== null && current.params.n !== n) cancelJob(current);
      else if (etag !== undefined && current.params.etag && etag !== null && current.params.etag !== etag) cancelJob(current);
    }
  }

  function cancelPull(raidId, n) {
    var jobs = queue.slice();
    for (var i = 0; i < jobs.length; i++) {
      if (jobs[i].params.n === n && (!raidId || jobs[i].params.raidId === raidId)) cancelJob(jobs[i]);
    }
    if (current && current.params.n === n && (!raidId || current.params.raidId === raidId)) cancelJob(current);
  }

  function setCacheLimitForTest(bytes) {
    if (typeof bytes === "number" && bytes >= 0) cacheLimitBytes = Math.floor(bytes);
    return cacheLimitBytes;
  }

  function setCacheEnabled(enabled) {
    cacheEnabled = !!enabled;
    return cacheEnabled;
  }

  function getCacheLimit() { return cacheLimitBytes; }
  function getCacheEnabled() { return cacheEnabled; }

  window.CslParser = {
    version: CONFIG.version,
    wasmUrl: CONFIG.wasmUrl,
    workerUrl: CONFIG.workerUrl,
    capabilityError: capabilityError,
    parseMain: parseMain,
    parseLazy: parseLazy,
    focusPull: focusPull,
    cancelPull: cancelPull,
    cache: {
      get: cacheGet,
      put: cachePut,
      clear: cacheClear,
      entries: cacheEntries,
      keyFor: cacheKeyFor,
      setLimit: setCacheLimitForTest,
      getLimit: getCacheLimit,
      setEnabled: setCacheEnabled,
      isEnabled: getCacheEnabled
    }
  };
  window.CslParserRuntime = window.CslParser;
})();


(function () {
  "use strict";
  var RAID_RE = /^[0-9a-f]{32}$/;
  var match = /^\/r\/([^/]+)$/.exec(location.pathname);
  var raidId = match && RAID_RE.test(match[1]) ? match[1] : null;
  var RETRY_DELAYS = [2000,4000,8000,16000,32000,60000,60000,60000,60000,60000,60000,60000];

  var statusEl = document.getElementById("status");
  var pullCountEl = document.getElementById("pull-count");
  var railSessionTitleEl = document.getElementById("rail-session-title");
  var railSessionMetaEl = document.getElementById("rail-session-meta");
  var pullsEl = document.getElementById("pulls");
  var summaryEl = document.getElementById("summary");
  var overviewScopeRowEl = document.getElementById("overview-scope-row");
  var overviewScopeEl = document.getElementById("overview-scope");
  var overviewScopeButtons = overviewScopeEl ? Array.from(overviewScopeEl.querySelectorAll("button[data-overview-scope]")) : [];
  var overviewScopeTopEl = document.getElementById("overview-scope-top");
  var overviewPullsPanelEl = document.getElementById("overview-pulls-panel");
  var lastUpdatedEl = document.getElementById("last-updated");
  var liveBadgeEl = document.getElementById("report-live-badge");
  var damageEl = document.getElementById("damage");
  var healingEl = document.getElementById("healing");
  var damageSubEl = document.getElementById("damage-sub");
  var healingSubEl = document.getElementById("healing-sub");
  var deathsEl = document.getElementById("deaths");
  var deathsSubEl = document.getElementById("deaths-sub");
  var petsEl = document.getElementById("pets");
  var petsSubEl = document.getElementById("pets-sub");
  var timelineSubEl = document.getElementById("timeline-sub");
  var timelineChartEl = document.getElementById("timeline-chart");
  var timelineReadoutEl = document.getElementById("timeline-readout");
  var legendEl = document.getElementById("timeline-legend");
  var overviewTimelineSubEl = document.getElementById("overview-timeline-sub");
  var overviewTimelineChartEl = document.getElementById("overview-timeline-chart");
  var overviewTimelineReadoutEl = document.getElementById("overview-timeline-readout");
  var overviewTimelineLegendEl = document.getElementById("overview-timeline-legend");
  var overviewTimelineNoteEl = document.getElementById("overview-timeline-note");
  var overviewTimelineCaptionEl = document.getElementById("overview-timeline-caption");
  var overviewLegendButtons = Array.from(overviewTimelineLegendEl.querySelectorAll("button[data-overview-series]"));
  var healEffectiveBtn = document.getElementById("heal-effective");
  var healRawBtn = document.getElementById("heal-raw");
  var detailDialog = document.getElementById("detail-dialog");
  var detailTitle = document.getElementById("detail-title");
  var detailClass = document.getElementById("detail-class");
  var detailIcon = document.getElementById("detail-icon");
  var detailBody = document.getElementById("detail-body");
  var detailCloseBtn = document.getElementById("detail-close");
  var overviewViewEl = document.getElementById("tab-summary");
  var pullViewEl = document.getElementById("pull-view");
  var overviewPullsEl = document.getElementById("overview-pulls");
  var overviewProgressEl = document.getElementById("overview-progress");
  var overviewDamageEl = document.getElementById("overview-damage");
  var overviewDamageSubEl = document.getElementById("overview-damage-sub");
  var overviewHealingEl = document.getElementById("overview-healing");
  var overviewHealingSubEl = document.getElementById("overview-healing-sub");
  var overviewDeathsEl = document.getElementById("overview-deaths");
  var overviewDeathsSubEl = document.getElementById("overview-deaths-sub");
  var pullTabsEl = document.getElementById("pull-tabs");
  var utilityBodyEl = document.getElementById("utility-body");
  var buffsBodyEl = document.getElementById("buffs-body");
  var consumablesBodyEl = document.getElementById("consumables-body");
  var gearBodyEl = document.getElementById("gear-body");
  var deathlogBodyEl = document.getElementById("deathlog-body");
  var eventsBodyEl = document.getElementById("events-body");
  var lootBodyEl = document.getElementById("loot-body");
  var pullLootEl = document.getElementById("pull-loot");
  var timelinePartialEl = document.getElementById("timeline-partial");
  var curveChartEl = document.getElementById("fight-curve-chart");
  var curvePeaksEl = document.getElementById("curve-peaks");
  var curveDurationEl = document.getElementById("curve-duration");
  var fightCurveEl = document.getElementById("fight-curve");
  var lowerPanelsEl = document.getElementById("lower-panels");
  var tooltipEl = document.getElementById("meter-tooltip");
  var auraPickerEl = document.getElementById("aura-picker");
  var auraListEl = document.getElementById("aura-list");
  var auraPresetsEl = document.getElementById("aura-presets");
  var auraSearchEl = document.getElementById("aura-search");
  var timelineTrackersEl = document.getElementById("timeline-trackers");
  var timelineFiltersEl = document.getElementById("timeline-log-filters");
  var timelineLogEl = document.getElementById("timeline-log");
  var zoomBarEl = document.getElementById("timeline-zoom-bar");
  var zoomTextEl = document.getElementById("timeline-zoom-text");
  var zoomResetBtn = document.getElementById("timeline-zoom-reset");
  var tabButtons = Array.from(pullTabsEl.querySelectorAll("button[data-tab]"));
  var tabPanels = {
    summary: document.getElementById("tab-summary"),
    meters: document.getElementById("tab-meters"),
    utility: document.getElementById("tab-utility"),
    deathlog: document.getElementById("tab-deathlog"),
    timeline: document.getElementById("tab-timeline"),
    consumes: document.getElementById("tab-consumes"),
    gear: document.getElementById("tab-gear"),
    loot: document.getElementById("tab-loot"),
    events: document.getElementById("tab-events"),
    buffs: document.getElementById("tab-buffs")
  };
  var SVG_NS = "http://www.w3.org/2000/svg";
  var MAJOR_BUFFS = [
    "rallying cry of the dragonslayer", "spirit of zandalar", "songflower serenade",
    "warchief's blessing", "mol'dar's moxie", "fengus' ferocity", "slip'kik's savvy",
    "power word: fortitude", "prayer of fortitude", "arcane intellect", "arcane brilliance",
    "mark of the wild", "gift of the wild", "blessing of might", "blessing of wisdom",
    "blessing of kings", "blessing of salvation", "blessing of sanctuary",
    "divine spirit", "prayer of spirit", "shadow protection", "prayer of shadow protection",
    "thorns", "aspect of the hawk", "aspect of the mongoose", "trueshot aura",
    "moonkin aura", "leader of the pack", "flask of the titans", "flask of supreme power",
    "flask of distilled wisdom", "flask of chromatic resistance"
  ];
  var CLASS_ICON = {
    WARRIOR: "warrior",
    PALADIN: "paladin",
    HUNTER: "hunter",
    ROGUE: "rogue",
    PRIEST: "priest",
    SHAMAN: "shaman",
    MAGE: "mage",
    WARLOCK: "warlock",
    DRUID: "druid"
  };
  var SERIES_KEYS = ["dps", "hps", "dtps", "bossHeals"];

  if (!raidId) {
    setStatus("Invalid report URL.", true);
    return;
  }

  var apiBase = "/api/raids/" + raidId;
  var state = {
    pulls: [],
    trash: [],
    overviewScope: "bosses",
    overviewTrim: new Map(),
    etags: new Map(),
    meta: new Map(),
    parsed: new Map(),
    failed: new Map(),
    capabilityError: (window.CslParser && typeof window.CslParser.capabilityError === "function") ? window.CslParser.capabilityError() : "This browser does not support the browser parser.",
    classes: new Map(),
    selected: null,
    following: true,
    loading: null,
    retryTimer: null,
    retryAt: 0,
    polling: false,
    pollTimer: null,
    refreshStopped: false,
    refreshQueued: false,
    lastChangeAt: 0,
    loot: null,
    lootVersion: null,
    lootFetchVersion: null,
    lootOpen: {},
    serverNowBase: 0,
    serverNowPerf: 0,
    heartbeatAt: null,
    heartbeatEnded: false,
    live: false,
    healingMode: "effective",
    visibility: { dps: true, hps: true, dtps: true, deaths: true, bossHeals: true, bigHit: true, alive: true, dispels: true },
    chartModel: null,
    chartData: null,
    hoverIndex: -1,
    detailName: null,
    lastDetailName: null,
    detailReturnFocus: null,
    pendingDetailBack: false,
    tab: "summary",
    tabShownComplete: {},
    utilityOpen: {},
    hashInitialized: false,
    lastUploadedMs: null,
    pollFailed: false,
    overviewVisibility: { dps: true, hps: true, dtps: true, deaths: true, trash: true },
    overviewChartModel: null,
    overviewHover: null,
    overviewTimelineSig: "",
    damageType: "damage",
    healingType: "healing",
    detailScope: "pull",
    detailMode: "all",
    lastDetailMode: "all",
    lazy: new Map(),
    curveData: null,
    timelineUi: {
      zoom: null,
      dragStart: null,
      dragEnd: null,
      tracked: new Set(),
      auraSearch: "",
      logMode: "all",
      logTypes: { damage: true, healing: true, death: true, dispel: true, interrupt: true, resurrect: false, aura: false },
      logPlayer: "all",
      logOffset: 0,
      logLimit: 100,
      logRows: [],
      logTotal: 0,
      logHasMore: false,
      logSignature: "",
      events: [],
      auras: null,
      hoverSecond: null,
      clickedSecond: null
    },
    eventsUi: { mode: "all", types: { damage: true, healing: true, death: true, dispel: true, interrupt: true, resurrect: true }, player: "all", offset: 0, limit: 100, rows: [], total: 0, hasMore: false, signature: "" },
    deathsUi: { mode: "player", window: 10, player: "all", rows: [], total: 0, hasMore: false, data: null, expanded: null, signature: "" },
    consumesUi: { mode: "overview", collapsed: {}, tracked: new Set(), viewMode: "bars" },
    gearOpen: {},
    gearPrimary: {},
    gearOverviewReady: false,
    gearLookup: {
      manifest: undefined,
      manifestPromise: null,
      items: null,
      itemsState: "idle",
      itemsPromise: null,
      itemsError: "",
      enchants: null,
      talents: null,
      namesState: "idle",
      namesPromise: null,
      namesError: ""
    }
  };
  (function () {
    try {
      var sc = new URLSearchParams(location.search).get("scope");
      if (sc === "trash" || sc === "all") state.overviewScope = sc;
    } catch (e) { /* ignore */ }
  })();
  var GROUPS = { all: "All Combat", kills: "All Kills", wipes: "All Wipes" };
  var TAB_LABELS = {
    summary: "Summary",
    meters: "Damage & Healing",
    utility: "Utility",
    deathlog: "Death Log",
    timeline: "Timeline",
    consumes: "Consumes",
    gear: "Gear",
    loot: "Loot",
    events: "Events"
  };
  var VIEW_TABS = {
    overview: ["summary", "loot", "consumes", "gear", "deathlog", "utility"],
    all: ["meters", "timeline", "events"],
    kills: ["meters", "utility", "deathlog", "timeline", "consumes", "events"],
    wipes: ["meters", "utility", "deathlog", "timeline", "consumes", "events"],
    pull: ["meters", "utility", "deathlog", "timeline", "consumes", "gear", "loot", "events"],
    trash: ["meters", "utility", "deathlog", "timeline", "consumes", "gear", "events"]
  };
  var MOVED_FROM_ALL = { loot: true, consumes: true, deathlog: true, utility: true };
  var pullNodes = new Map();

  function setStatus(text, isError) {
    statusEl.textContent = text;
    statusEl.className = isError ? "err" : "";
  }

  function isOverviewView() { return state.selected === null; }
  function isGroupView() { return typeof state.selected === "string"; }
  function selectedPullNumber() { return typeof state.selected === "number" ? state.selected : null; }
  function selectedGroupKey() { return typeof state.selected === "string" ? state.selected : null; }
  function viewKeyFor(view) { return view === null ? "overview" : String(view); }
  function viewKey() { return viewKeyFor(state.selected); }

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }

  function svgEl(tag) {
    return document.createElementNS(SVG_NS, tag);
  }

  function toNum(value) {
    var n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function nonNeg(value) {
    var n = toNum(value);
    return n > 0 ? n : 0;
  }

  function fmt(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) v = 0;
    return Math.round(v).toLocaleString();
  }

  function fmtOne(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) v = 0;
    return v.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }

  function fmtPerSecond(value, duration) {
    var rate = duration > 0 ? (Number(value) || 0) / duration : 0;
    return fmtOne(rate);
  }

  function fmtDuration(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    var total = Math.floor(s);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var sec = total % 60;
    if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
    if (m > 0) return m + ":" + String(sec).padStart(2, "0");
    return total + "s";
  }

  function fmtClock(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    var total = Math.floor(s);
    var m = Math.floor(total / 60);
    var sec = total % 60;
    return m + ":" + String(sec).padStart(2, "0");
  }

  function fmtClockFine(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    var m = Math.floor(s / 60);
    var sec = s - m * 60;
    return m + ":" + sec.toFixed(1).padStart(4, "0");
  }

  function fmtSecondsValue(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    return fmtOne(s) + "s";
  }

  function fmtPct(part, whole) {
    if (!(whole > 0)) return 0;
    return (part / whole) * 100;
  }

  function retryDelay(attempt) {
    var i = Math.max(1, Math.floor(Number(attempt) || 1)) - 1;
    return RETRY_DELAYS[Math.min(i, RETRY_DELAYS.length - 1)];
  }

  function normalizeClass(cls) {
    var upper = typeof cls === "string" ? cls.toUpperCase() : "";
    return CLASS_ICON[upper] ? upper : "";
  }

  function classCss(cls) {
    var c = normalizeClass(cls);
    return "cls-" + (c ? c.toLowerCase() : "unknown");
  }

  function iconUrl(cls) {
    var c = normalizeClass(cls);
    return "/assets/class-icons/" + (c ? CLASS_ICON[c] : "unknown") + ".png";
  }

  function cleanStr(value) {
    return typeof value === "string" ? value : "";
  }

  function cleanOptStr(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  function cleanOptNum(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function safeArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function safeMitigation(m) {
    var src = m && typeof m === "object" ? m : {};
    var out = {};
    var keys = ["damageTaken", "armorMitigated", "blocked", "absorbed", "resisted", "totalMitigated", "totalIncoming", "landedHits", "crits", "crushingHits", "partialBlocks", "fullBlocks", "totalBlocks", "dodges", "parries", "misses", "fullAbsorbs", "fullResists", "avoided", "totalSwings"];
    for (var i = 0; i < keys.length; i++) out[keys[i]] = nonNeg(src[keys[i]]);
    var pctKeys = ["mitigationPct", "avoidancePct", "blockPct", "critPct", "crushPct"];
    for (var j = 0; j < pctKeys.length; j++) out[pctKeys[j]] = toNum(src[pctKeys[j]]);
    out.defensiveBuffs = safeBuffsFrom(src.defensiveBuffs);
    return out;
  }

  function safeAvoidance(a) {
    var src = a && typeof a === "object" ? a : {};
    var out = {};
    var keys = ["dodges", "parries", "blocks", "missedBy", "misses", "fullResists", "fullAbsorbs", "fullBlocks", "total", "totalFullMitigation"];
    for (var i = 0; i < keys.length; i++) out[keys[i]] = nonNeg(src[keys[i]]);
    return out;
  }

  function safeBuffsFrom(list) {
    var out = [];
    var arr = Array.isArray(list) ? list : [];
    for (var i = 0; i < arr.length; i++) {
      var e = arr[i];
      if (!Array.isArray(e) || typeof e[0] !== "string") continue;
      out.push([e[0], Math.max(0, Math.min(1, toNum(e[1]))), nonNeg(e[2]), nonNeg(e[3])]);
    }
    return out;
  }

  function safePartial(data) {
    var src = data && data.partial && typeof data.partial === "object" ? data.partial : {};
    var out = {};
    var keys = Object.keys(src);
    for (var i = 0; i < keys.length; i++) {
      if (typeof src[keys[i]] === "string" && src[keys[i]].length > 0) out[keys[i]] = src[keys[i]];
    }
    return out;
  }

  function safeUtility(data) {
    var u = data && data.utility && typeof data.utility === "object" ? data.utility : null;
    if (!u) return null;
    var out = { uniqueBuffs: nonNeg(u.uniqueBuffs) };
    var pairKeys = ["dispels", "interrupts", "deaths", "resurrections", "absorbs", "buffs"];
    for (var i = 0; i < pairKeys.length; i++) {
      var list = Array.isArray(u[pairKeys[i]]) ? u[pairKeys[i]] : [];
      var rows = [];
      for (var j = 0; j < list.length; j++) {
        var r = list[j];
        if (!Array.isArray(r) || typeof r[0] !== "string") continue;
        rows.push([r[0], nonNeg(r[1])]);
      }
      out[pairKeys[i]] = rows;
    }
    var av = Array.isArray(u.avoidance) ? u.avoidance : [];
    out.avoidance = [];
    for (var k = 0; k < av.length; k++) {
      var a = av[k];
      if (!Array.isArray(a) || typeof a[0] !== "string") continue;
      var vals = [a[0]];
      for (var v = 1; v <= 9; v++) vals.push(nonNeg(a[v]));
      out.avoidance.push(vals);
    }
    return out;
  }

  function safeConsumableUses(data) {
    var out = [];
    var arr = data && Array.isArray(data.consumableUses) ? data.consumableUses : [];
    for (var i = 0; i < arr.length; i++) {
      var e = arr[i];
      if (!Array.isArray(e) || typeof e[1] !== "string" || typeof e[2] !== "string" || typeof e[3] !== "string") continue;
      out.push([nonNeg(e[0]), e[1], e[2], e[3]]);
    }
    return out;
  }

  function safePlayers(data) {
    var out = [];
    var list = data && Array.isArray(data.players) ? data.players : [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p || typeof p.name !== "string") continue;
      var abilities = [];
      var rawAbilities = safeArray(p.abilities);
      for (var a = 0; a < rawAbilities.length; a++) {
        var ab = rawAbilities[a];
        if (!Array.isArray(ab) || typeof ab[0] !== "string") continue;
        abilities.push([
          ab[0],
          nonNeg(ab[1]),
          nonNeg(ab[2]),
          nonNeg(ab[3]),
          nonNeg(ab[4]),
          ab[5] ? 1 : 0
        ]);
      }
      var friendlyAbilities = [];
      var rawFriendly = safeArray(p.friendlyAbilities);
      for (var fa = 0; fa < rawFriendly.length; fa++) {
        var fab = rawFriendly[fa];
        if (!Array.isArray(fab) || typeof fab[0] !== "string") continue;
        friendlyAbilities.push([
          fab[0],
          nonNeg(fab[1]),
          nonNeg(fab[2]),
          nonNeg(fab[3]),
          nonNeg(fab[4]),
          fab[5] ? 1 : 0
        ]);
      }
      var healingAbilities = [];
      var rawHealing = safeArray(p.healingAbilities);
      for (var h = 0; h < rawHealing.length; h++) {
        var ha = rawHealing[h];
        if (!Array.isArray(ha) || typeof ha[0] !== "string") continue;
        healingAbilities.push([
          ha[0],
          nonNeg(ha[1]),
          nonNeg(ha[2]),
          nonNeg(ha[3]),
          nonNeg(ha[4]),
          nonNeg(ha[5]),
          nonNeg(ha[6])
        ]);
      }
      var takenBy = [];
      var rawTakenBy = safeArray(p.damageTakenBy);
      for (var s = 0; s < rawTakenBy.length; s++) {
        var src = rawTakenBy[s];
        if (!Array.isArray(src) || typeof src[0] !== "string") continue;
        var srcAbs = [];
        var rawSrcAbs = safeArray(src[1]);
        for (var k = 0; k < rawSrcAbs.length; k++) {
          var ta = rawSrcAbs[k];
          if (!Array.isArray(ta) || typeof ta[0] !== "string") continue;
          srcAbs.push([
            ta[0],
            nonNeg(ta[1]),
            nonNeg(ta[2]),
            nonNeg(ta[3]),
            nonNeg(ta[4]),
            nonNeg(ta[5]),
            nonNeg(ta[6]),
            nonNeg(ta[7]),
            nonNeg(ta[8]),
            nonNeg(ta[9])
          ]);
        }
        takenBy.push([src[0], srcAbs]);
      }
      out.push({
        name: p.name,
        cls: cleanStr(p.class),
        damage: nonNeg(p.damage),
        healing: nonNeg(p.healing),
        effectiveHealing: nonNeg(p.effectiveHealing),
        overhealing: nonNeg(p.overhealing),
        deaths: nonNeg(p.deaths),
        damageTaken: nonNeg(p.damageTaken),
        friendlyDamage: nonNeg(p.friendlyDamage),
        petDamage: nonNeg(p.petDamage),
        healingTaken: nonNeg(p.healingTaken),
        effectiveHealingTaken: nonNeg(p.effectiveHealingTaken),
        overhealingTaken: nonNeg(p.overhealingTaken),
        mitigation: safeMitigation(p.mitigation),
        avoidance: safeAvoidance(p.avoidance),
        abilities: abilities,
        friendlyAbilities: friendlyAbilities,
        healingAbilities: healingAbilities,
        damageTakenBy: takenBy
      });
    }
    return out;
  }

  function safeDeaths(data) {
    var out = [];
    var list = data && Array.isArray(data.deaths) ? data.deaths : [];
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      if (!d || typeof d.player !== "string") continue;
      var t = Number(d.t);
      if (!Number.isFinite(t)) continue;
      var recap = [];
      var rawRecap = safeArray(d.recap);
      for (var r = 0; r < rawRecap.length && r < 40; r++) {
        var ev = rawRecap[r];
        if (!Array.isArray(ev) || typeof ev[2] !== "string" || typeof ev[3] !== "string") continue;
        var evt = Number(ev[0]);
        if (!Number.isFinite(evt)) continue;
        recap.push([
          evt,
          ev[1] ? 1 : 0,
          ev[2],
          ev[3],
          nonNeg(ev[4]),
          ev[5] ? 1 : 0
        ]);
      }
      out.push({
        player: d.player,
        t: Math.max(0, t),
        killer: cleanOptStr(d.killer),
        ability: cleanOptStr(d.ability),
        amount: cleanOptNum(d.amount),
        recap: recap
      });
    }
    out.sort(function (a, b) { return a.t - b.t || a.player.localeCompare(b.player); });
    return out;
  }

  function safeTimedEvents(data, key) {
    var out = [];
    var list = data && Array.isArray(data[key]) ? data[key] : [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!Array.isArray(e) || e.length < 4) continue;
      if (typeof e[1] !== "string" || typeof e[2] !== "string" || typeof e[3] !== "string") continue;
      var t = Number(e[0]);
      if (!Number.isFinite(t)) continue;
      out.push([Math.max(0, t), e[1], e[2], e[3]]);
    }
    out.sort(function (a, b) { return a[0] - b[0]; });
    return out;
  }

  function safeAbsorbs(data) {
    var out = [];
    var list = data && Array.isArray(data.absorbs) ? data.absorbs : [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!Array.isArray(e) || typeof e[0] !== "string") continue;
      var amount = nonNeg(e[1]);
      if (amount > 0) out.push([e[0], amount]);
    }
    return out;
  }

  function safeBuffs(data) {
    var out = [];
    var list = data && Array.isArray(data.buffs) ? data.buffs : [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "string") continue;
      var frac = Math.max(0, Math.min(1, toNum(e[2])));
      out.push([e[0], e[1], frac, nonNeg(e[3]), nonNeg(e[4])]);
    }
    return out;
  }

  function mergedBuffRows(parsed) {
    var playerDuration = new Map();
    for (var pi = 0; pi < parsed.length; pi++) {
      var data = parsed[pi].data;
      var dur = durationOf(data);
      var seen = new Set();
      var players = safePlayers(data);
      for (var i = 0; i < players.length; i++) seen.add(players[i].name);
      var rows = safeBuffs(data);
      for (var j = 0; j < rows.length; j++) seen.add(rows[j][0]);
      seen.forEach(function (name) {
        playerDuration.set(name, (playerDuration.get(name) || 0) + dur);
      });
    }
    var byKey = new Map();
    for (var pj = 0; pj < parsed.length; pj++) {
      var pullData = parsed[pj].data;
      var pullDur = durationOf(pullData);
      var pullRows = safeBuffs(pullData);
      for (var k = 0; k < pullRows.length; k++) {
        var row = pullRows[k];
        var key = row[0] + "\u0000" + row[1];
        var agg = byKey.get(key);
        if (!agg) {
          agg = { player: row[0], name: row[1], uptime: 0, gains: 0, fades: 0 };
          byKey.set(key, agg);
        }
        agg.uptime += row[2] * pullDur;
        agg.gains += row[3];
        agg.fades += row[4];
      }
    }
    var out = [];
    byKey.forEach(function (agg) {
      var total = playerDuration.get(agg.player) || 0;
      var frac = total > 0 ? Math.min(1, agg.uptime / total) : 0;
      out.push([agg.player, agg.name, frac, agg.gains, agg.fades, agg.uptime]);
    });
    return { rows: out, playerDuration: playerDuration };
  }

  function safeConsumables(data) {
    var out = [];
    var list = data && Array.isArray(data.consumables) ? data.consumables : [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "string" || typeof e[2] !== "string") continue;
      out.push([e[0], e[1], e[2], nonNeg(e[3])]);
    }
    return out;
  }

  function displayZoneText(zone) {
    var text = cleanStr(zone).trim();
    if (!text) return "";
    var words = text.split(/\s+/);
    var minor = ["of", "the", "and", "in", "on", "at", "to", "for", "a", "an"];
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (!w) continue;
      var lower = w.toLowerCase();
      if (i > 0 && minor.indexOf(lower) !== -1) words[i] = lower;
      else words[i] = w.charAt(0).toUpperCase() + w.slice(1);
    }
    return words.join(" ");
  }

  function classFor(player) {
    if (player.cls) return player.cls;
    var known = state.classes.get(player.name);
    return known || "";
  }

  function durationOf(data) {
    var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : {};
    var duration = Number(enc.duration);
    if (!Number.isFinite(duration) || duration < 0) duration = 0;
    return duration;
  }

  function pullBossKey(data) {
    var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : {};
    return cleanStr(enc.name) + "\u0000" + cleanStr(enc.zone);
  }

  // Each pull is parsed alone, so attempts come from the raid's pull order:
  // position among pulls with the same encounter name and zone. The number is
  // withheld until every earlier pull parsed, and only shown when that boss
  // has at least two pulls in the raid.
  function attemptForPull(n) {
    var data = state.parsed.get(n);
    if (!data) return null;
    for (var i = 0; i < state.pulls.length; i++) {
      var m = state.pulls[i];
      if (m < n && !state.parsed.has(m)) return null;
    }
    var key = pullBossKey(data);
    var rank = 1;
    var same = 0;
    for (var j = 0; j < state.pulls.length; j++) {
      var p = state.pulls[j];
      var pd = state.parsed.get(p);
      if (!pd) continue;
      if (pullBossKey(pd) === key) {
        same += 1;
        if (p < n) rank += 1;
      }
    }
    if (same <= 1) return null;
    return rank;
  }

  // ── Selection, URL hash and pull navigation ─────────────────────────────

  function isTrashId(view) { return typeof view === "number" && view < 0; }
  function trashNumberFor(view) { return -view; }
  function isKnownView(view) {
    if (isTrashId(view)) return state.trash.indexOf(-view) !== -1;
    return state.pulls.indexOf(view) !== -1;
  }
  function pullRefLabel(view) {
    return isTrashId(view) ? "Trash " + (-view) : "Pull " + view;
  }
  function pullCompactLabel(view) {
    return isTrashId(view) ? "T" + (-view) : "P" + view;
  }
  function isTrashContextView() {
    return isTrashId(state.selected) || (isOverviewView() && state.overviewScope === "trash");
  }
  function isAllContextView() {
    return isOverviewView() && state.overviewScope === "all";
  }
  function countParsedScopes(parsed) {
    var boss = 0, trash = 0;
    var list = Array.isArray(parsed) ? parsed : [];
    for (var i = 0; i < list.length; i++) {
      if (isTrashId(list[i].n)) trash++;
      else boss++;
    }
    return { boss: boss, trash: trash };
  }
  function pluralWord(n, singular, plural) {
    return fmt(n) + " " + (n === 1 ? singular : plural);
  }
  function viewKindFor(view) {
    if (view === null) return "overview";
    if (typeof view === "string") return GROUPS[view] ? view : "overview";
    if (isTrashId(view)) return "trash";
    return "pull";
  }

  function lootTabAvailable() {
    if (state.loot !== null) return lootHasItems();
    return state.lootVersion !== null || state.lootFetchVersion !== null;
  }

  function tabsForViewKind(kind) {
    var list = (VIEW_TABS[kind] || VIEW_TABS.pull).slice();
    if (!lootTabAvailable()) {
      list = list.filter(function (key) { return key !== "loot"; });
    }
    return list;
  }

  function defaultTabForKind(kind) {
    return kind === "overview" ? "summary" : "meters";
  }

  function normalizeTabKey(tab) {
    if (typeof tab !== "string" || tab === "") return null;
    if (tab === "deaths") return "deathlog";
    return tab;
  }

  function resolveTab(kind, requested) {
    var key = normalizeTabKey(requested);
    var list = tabsForViewKind(kind);
    if (key && list.indexOf(key) !== -1) return key;
    var def = defaultTabForKind(kind);
    if (list.indexOf(def) !== -1) return def;
    return list.length > 0 ? list[0] : def;
  }

  function decodeHashPlayer(raw) {
    if (!raw) return null;
    try {
      var decoded = decodeURIComponent(raw);
      return decoded.length > 0 ? decoded : null;
    } catch (e) {
      return null;
    }
  }

  function encodeHashPlayer(player) {
    return encodeURIComponent(String(player)).replace(/'/g, "%27");
  }

  function parseHashState() {
    var h = location.hash || "";
    if (h.charAt(0) === "#") h = h.slice(1);
    if (!h) return { view: null, tab: null, player: null, legacyMoved: false };
    var m = /^trash=(\d+)(?:\/([A-Za-z0-9_-]+))?(?:\/player=([^/]+))?$/.exec(h);
    if (m) {
      var tn = Number(m[1]);
      if (tn >= 1 && tn <= 999) {
        return { view: -tn, tab: normalizeTabKey(m[2] || null), player: decodeHashPlayer(m[3]), legacyMoved: false };
      }
      return { view: null, tab: null, player: null, legacyMoved: false };
    }
    m = /^pull=(\d+)(?:\/([A-Za-z0-9_-]+))?(?:\/player=([^/]+))?$/.exec(h);
    if (m) {
      var n = Number(m[1]);
      if (n >= 1 && n <= 999) {
        return { view: n, tab: normalizeTabKey(m[2] || null), player: decodeHashPlayer(m[3]), legacyMoved: false };
      }
      return { view: null, tab: null, player: null, legacyMoved: false };
    }
    m = /^(overview|all|kills|wipes)(?:\/([A-Za-z0-9_-]+))?(?:\/player=([^/]+))?$/.exec(h);
    if (m) {
      var base = m[1] === "overview" ? null : m[1];
      var tab = normalizeTabKey(m[2] || null);
      if (base === "all" && tab && MOVED_FROM_ALL[tab]) {
        return { view: null, tab: tab, player: null, legacyMoved: true };
      }
      return { view: base, tab: tab, player: decodeHashPlayer(m[3]), legacyMoved: false };
    }
    return { view: null, tab: null, player: null, legacyMoved: false };
  }

  function hashForState(view, tab, player) {
    var kind = viewKindFor(view);
    var base = view === null ? "#overview" : (typeof view === "string" ? "#" + view : (isTrashId(view) ? "#trash=" + (-view) : "#pull=" + view));
    var key = normalizeTabKey(tab);
    var out = (!key || key === defaultTabForKind(kind)) ? base : base + "/" + key;
    if (key === "gear" && player) out += "/player=" + encodeHashPlayer(player);
    return out;
  }

  function currentHashPlayer() {
    if (state.tab !== "gear") return null;
    var vk = viewKeyFor(state.selected);
    var name = state.gearPrimary[vk];
    if (!name) return null;
    return state.gearOpen[gearOpenKey(vk, name)] ? name : null;
  }

  function syncHash(replace) {
    var target = hashForState(state.selected, state.tab, currentHashPlayer());
    if (location.hash === target) return;
    var url = location.pathname + location.search + target;
    try {
      if (replace) history.replaceState(null, "", url);
      else history.pushState({}, "", url);
    } catch (e) { /* history unavailable */ }
  }

  function focusSelectedParse() {
    if (window.CslParser && typeof state.selected === "number") {
      window.CslParser.focusPull(state.selected, state.etags.get(state.selected) || "");
    }
  }

  function selectView(view, following, pushHistory, explicitTab) {
    var kind = viewKindFor(view);
    var tab = explicitTab ? resolveTab(kind, explicitTab) : resolveTab(kind, state.tab);
    state.selected = view;
    state.following = following;
    state.tab = tab;
    focusSelectedParse();
    closeDetail(true);
    setHoverIndex(-1);
    if (pushHistory) syncHash(false);
    else syncHash(true);
    render();
    pump();
  }

  function applyHashState(hs, fromHistory) {
    var view = hs.view;
    if (typeof view === "number" && !isKnownView(view)) view = null;
    if (typeof view === "string" && !GROUPS[view]) view = null;
    var kind = viewKindFor(view);
    var tab = resolveTab(kind, hs.tab);
    if (tab === "gear" && fromHistory) {
      if (hs.player) setGearOpenFor(view, hs.player, true);
      else clearGearOpenFor(view);
    } else if (tab === "gear" && hs.player) {
      setGearOpenFor(view, hs.player, true);
    }
    if (state.selected === view && state.tab === tab) {
      if (fromHistory && state.hashInitialized) {
        var sameTarget = hashForState(state.selected, state.tab, currentHashPlayer());
        if (location.hash !== sameTarget) syncHash(true);
        render();
      }
      return;
    }
    state.selected = view;
    state.tab = tab;
    state.following = false;
    focusSelectedParse();
    closeDetail(true);
    setHoverIndex(-1);
    if (fromHistory && state.hashInitialized) {
      var target = hashForState(state.selected, state.tab, currentHashPlayer());
      if (location.hash !== target) syncHash(true);
    }
    render();
    pump();
  }

  var overviewNode = null;
  var groupNodes = {};

  function ensureOverviewNode() {
    if (overviewNode) return overviewNode;
    var li = document.createElement("li");
    li.className = "pull-overview-item";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "overview-button";
    btn.className = "rail-group rail-overview";
    btn.setAttribute("data-view", "overview");
    var nameEl = el("span", "Run overview", "pull-name");
    var metaEl = el("span", "", "pull-meta");
    var outcomeEl = el("span", "All pulls", "pull-outcome neutral");
    var attemptEl = el("span", "", "pull-attempt");
    var durEl = el("span", "", "pull-dur");
    metaEl.appendChild(outcomeEl);
    metaEl.appendChild(attemptEl);
    metaEl.appendChild(durEl);
    btn.appendChild(nameEl);
    btn.appendChild(metaEl);
    btn.addEventListener("click", function () {
      selectView(null, false, true);
    });
    li.appendChild(btn);
    if (pullsEl.firstChild) pullsEl.insertBefore(li, pullsEl.firstChild);
    else pullsEl.appendChild(li);
    overviewNode = { li: li, btn: btn, nameEl: nameEl, metaEl: metaEl, outcomeEl: outcomeEl, attemptEl: attemptEl, durEl: durEl };
    return overviewNode;
  }

  function ensureGroupNodes() {
    var keys = ["all", "kills", "wipes"];
    var overview = ensureOverviewNode();
    var anchor = overview.li;
    for (var i = 0; i < keys.length; i++) {
      (function (key) {
        if (groupNodes[key]) {
          anchor = groupNodes[key].li;
          return;
        }
        var li = document.createElement("li");
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rail-group";
        btn.setAttribute("data-view", key);
        var nameEl = el("span", GROUPS[key], "pull-name");
        var metaEl = el("span", "", "pull-meta");
        var detailEl = el("span", "", "pull-attempt");
        var durEl = el("span", "", "pull-dur");
        metaEl.appendChild(detailEl);
        metaEl.appendChild(durEl);
        btn.appendChild(nameEl);
        btn.appendChild(metaEl);
        btn.addEventListener("click", function () {
          selectView(key, false, true);
        });
        li.appendChild(btn);
        if (anchor.nextSibling) pullsEl.insertBefore(li, anchor.nextSibling);
        else pullsEl.appendChild(li);
        anchor = li;
        groupNodes[key] = { li: li, btn: btn, nameEl: nameEl, metaEl: metaEl, detailEl: detailEl, durEl: durEl };
      })(keys[i]);
    }
  }

  function makePullNode(n) {
    var isTrash = isTrashId(n);
    var li = document.createElement("li");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = isTrash ? "rail-pull rail-trash" : "rail-pull";
    if (isTrash) btn.setAttribute("data-trash", String(-n));
    else btn.setAttribute("data-pull", String(n));
    var nameEl = el("span", isTrash ? "Loading trash…" : "Loading encounter…", "pull-name");
    var metaEl = el("span", "", "pull-meta");
    var outcomeEl = el("span", "", "pull-outcome neutral");
    var attemptEl = el("span", "", "pull-attempt");
    var durEl = el("span", "", "pull-dur");
    var deathsEl = el("span", "", "pull-deaths");
    metaEl.appendChild(outcomeEl);
    metaEl.appendChild(attemptEl);
    metaEl.appendChild(durEl);
    metaEl.appendChild(deathsEl);
    btn.appendChild(nameEl);
    btn.appendChild(metaEl);
    btn.addEventListener("click", function () {
      var isNewest = !isTrash && state.pulls.length > 0 && n === state.pulls[state.pulls.length - 1];
      selectView(n, isNewest, true);
    });
    li.appendChild(btn);
    pullsEl.appendChild(li);
    return { li: li, btn: btn, nameEl: nameEl, metaEl: metaEl, outcomeEl: outcomeEl, attemptEl: attemptEl, durEl: durEl, deathsEl: deathsEl };
  }

  function pullRailStartMs(n) {
    var meta = state.meta.get(n);
    if (meta && typeof meta.startMs === "number" && Number.isFinite(meta.startMs)) return meta.startMs;
    var data = state.parsed.get(n);
    var dataStart = data && data.encounter && typeof data.encounter === "object" ? Number(data.encounter.start) : NaN;
    if (Number.isFinite(dataStart) && dataStart > 0) return dataStart * 1000;
    return null;
  }

  function mergeBossAndTrashIds(bossIds, trashIds) {
    var out = bossIds.slice();
    var trash = [];
    for (var j = 0; j < trashIds.length; j++) {
      var id = trashIds[j];
      trash.push({ id: id, t: pullRailStartMs(id), n: Math.abs(id) });
    }
    trash.sort(function (a, b) {
      if (a.t !== null && b.t !== null && a.t !== b.t) return a.t - b.t;
      if (a.t === null && b.t !== null) return 1;
      if (a.t !== null && b.t === null) return -1;
      return a.n - b.n;
    });
    for (var ti = 0; ti < trash.length; ti++) {
      var te = trash[ti];
      var pos = out.length;
      if (te.t !== null) {
        for (var i = 0; i < out.length; i++) {
          if (isTrashId(out[i])) continue;
          var bt = pullRailStartMs(out[i]);
          if (bt !== null && bt > te.t) { pos = i; break; }
        }
      }
      out.splice(pos, 0, te.id);
    }
    return out;
  }

  function railTimeOrder() {
    var trashIds = [];
    for (var i = 0; i < state.trash.length; i++) trashIds.push(-state.trash[i]);
    return mergeBossAndTrashIds(state.pulls, trashIds);
  }

  function updatePullNode(node, n) {
    var isTrash = isTrashId(n);
    var data = state.parsed.get(n);
    var fail = state.failed.get(n);
    node.li.className = isTrash ? "rail-trash-item" : "";
    node.outcomeEl.hidden = false;
    node.outcomeEl.className = "pull-outcome neutral";
    node.attemptEl.textContent = "";
    node.durEl.textContent = "";
    node.deathsEl.textContent = "";
    if (isTrash) {
      node.outcomeEl.hidden = true;
      node.outcomeEl.textContent = "";
      var tmeta = state.meta.get(n);
      node.nameEl.textContent = "Trash";
      if (data) {
        node.durEl.textContent = fmtDuration(durationOf(data));
      } else if (fail) {
        node.li.className = "rail-trash-item pull-failed";
        node.attemptEl.textContent = fail.permanent ? "Parse failed" : "Retrying";
      } else if (tmeta && typeof tmeta.startMs === "number" && typeof tmeta.endMs === "number") {
        node.durEl.textContent = fmtDuration(Math.max(0, (tmeta.endMs - tmeta.startMs) / 1000));
      }
      node.btn.setAttribute("aria-current", n === state.selected ? "true" : "false");
      return;
    }
    if (data) {
      var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
      var name = cleanStr(enc.name) || (enc.boss === false ? "Trash" : "Encounter");
      var isBoss = enc.boss !== false;
      var isKill = !!enc.kill;
      var outcome = isKill ? "Kill" : (isBoss ? "Wipe" : "Encounter");
      node.nameEl.textContent = name;
      node.outcomeEl.textContent = outcome;
      node.outcomeEl.className = "pull-outcome " + (isKill ? "kill" : (isBoss ? "wipe" : "neutral"));
      var attempt = attemptForPull(n);
      if (attempt !== null) {
        node.attemptEl.textContent = "Attempt " + fmt(attempt);
      }
      node.durEl.textContent = fmtDuration(Number(enc.duration));
      var deaths = Array.isArray(data.deaths) ? safeDeaths(data).length : 0;
      if (deaths > 0) node.deathsEl.textContent = deaths === 1 ? "1 death" : deaths + " deaths";
    } else if (fail) {
      node.li.className = "pull-failed";
      node.nameEl.textContent = fail.permanent ? "Unavailable (error)" : "Unavailable (retrying)";
      node.outcomeEl.hidden = true;
      node.attemptEl.textContent = fail.permanent ? "Parse failed" : "Retrying";
    } else {
      var meta = state.meta.get(n);
      if (meta && (meta.boss || meta.result || meta.durationMs !== null)) {
        node.li.className = "";
        node.nameEl.textContent = cleanStr(meta.boss) || "Encounter";
        var metaOutcome = meta.result === "kill" ? "Kill" : (meta.result === "wipe" ? "Wipe" : "Unknown");
        node.outcomeEl.hidden = false;
        node.outcomeEl.textContent = metaOutcome;
        node.outcomeEl.className = "pull-outcome " + (meta.result === "kill" ? "kill" : (meta.result === "wipe" ? "wipe" : "neutral"));
        if (meta.durationMs !== null) node.durEl.textContent = fmtDuration(meta.durationMs / 1000);
      } else {
        node.li.className = "pull-loading";
        node.nameEl.textContent = "Loading encounter…";
        node.outcomeEl.hidden = true;
      }
    }
    node.btn.setAttribute("aria-current", n === state.selected ? "true" : "false");
  }

  function railZoneTitle(parsed) {
    var zones = [];
    var seen = new Set();
    var bossTotal = {};
    var bossKilled = {};
    var playerSet = new Set();
    var totalDuration = 0;
    for (var i = 0; i < parsed.length; i++) {
      var data = parsed[i].data;
      var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
      var zone = cleanStr(enc.zone);
      if (zone && !seen.has(zone)) { seen.add(zone); zones.push(displayZoneText(zone)); }
      var boss = cleanStr(enc.name) || "Encounter";
      bossTotal[boss] = true;
      if (enc.kill) bossKilled[boss] = true;
      totalDuration += durationOf(data);
      var players = safePlayers(data);
      for (var p = 0; p < players.length; p++) playerSet.add(players[p].name);
    }
    var zoneText = zones.length > 0 ? zones.join(", ") : "Combat Log";
    var killed = Object.keys(bossKilled).length;
    var totalBosses = Object.keys(bossTotal).length;
    var title = totalBosses > 0 ? zoneText + " (" + killed + "/" + totalBosses + ")" : zoneText;
    var meta = state.pulls.length + (state.pulls.length === 1 ? " pull  " : " pulls  ") +
      playerSet.size + (playerSet.size === 1 ? " player  " : " players  ") + fmtDuration(totalDuration);
    return { title: title, meta: meta };
  }

  function renderPulls() {
    var overview = ensureOverviewNode();
    ensureGroupNodes();
    var loadedCount = 0;
    var failedPerm = 0;
    var kills = 0;
    var wipes = 0;
    var parsed = [];
    for (var oi = 0; oi < state.pulls.length; oi++) {
      var op = state.pulls[oi];
      var od = state.parsed.get(op);
      if (od) {
        loadedCount += 1;
        parsed.push({ n: op, data: od });
        var oenc = od.encounter && typeof od.encounter === "object" ? od.encounter : {};
        if (oenc.kill) kills += 1;
        else wipes += 1;
      } else if (state.failed.has(op) && state.failed.get(op).permanent) {
        failedPerm += 1;
      }
    }
    overview.outcomeEl.hidden = true;
    overview.outcomeEl.textContent = "";
    overview.attemptEl.hidden = true;
    overview.attemptEl.textContent = "";
    overview.durEl.textContent = state.pulls.length === 0 ? "No pulls"
      : (kills + (kills === 1 ? " kill" : " kills") + " · " + wipes + (wipes === 1 ? " wipe" : " wipes"));
    overview.btn.setAttribute("aria-current", state.selected === null ? "true" : "false");
    var loadedDur = 0;
    for (var gi = 0; gi < parsed.length; gi++) loadedDur += durationOf(parsed[gi].data);
    var groupInfo = {
      all: { count: parsed.length, dur: loadedDur },
      kills: { count: kills, dur: 0 },
      wipes: { count: wipes, dur: 0 }
    };
    for (var gj = 0; gj < parsed.length; gj++) {
      var genc = parsed[gj].data.encounter && typeof parsed[gj].data.encounter === "object" ? parsed[gj].data.encounter : {};
      if (genc.kill) groupInfo.kills.dur += durationOf(parsed[gj].data);
      else groupInfo.wipes.dur += durationOf(parsed[gj].data);
    }
    var gkeys = ["all", "kills", "wipes"];
    for (var gk = 0; gk < gkeys.length; gk++) {
      var gn = groupNodes[gkeys[gk]];
      var info = groupInfo[gkeys[gk]];
      var countText = gkeys[gk] === "all" ? String(info.count) : "(" + info.count + ")";
      gn.detailEl.textContent = gkeys[gk] === "all" ? (info.count + (info.count === 1 ? " pull" : " pulls")) : countText + " —";
      gn.durEl.textContent = gkeys[gk] === "all" ? fmtDuration(info.dur) : fmtDuration(info.dur);
      gn.btn.setAttribute("aria-current", state.selected === gkeys[gk] ? "true" : "false");
    }
    var railInfo = railZoneTitle(parsed);
    if (railSessionTitleEl) railSessionTitleEl.textContent = railInfo.title;
    if (railSessionMetaEl) railSessionMetaEl.textContent = railInfo.meta;
    var present = new Set(state.pulls);
    for (var ti = 0; ti < state.trash.length; ti++) present.add(-state.trash[ti]);
    var keys = Array.from(pullNodes.keys());
    for (var k = 0; k < keys.length; k++) {
      var old = keys[k];
      if (!present.has(old)) {
        var oldNode = pullNodes.get(old);
        if (oldNode.li.parentNode) oldNode.li.parentNode.removeChild(oldNode.li);
        pullNodes.delete(old);
      }
    }
    for (var i = 0; i < state.pulls.length; i++) {
      var n = state.pulls[i];
      var node = pullNodes.get(n);
      if (!node) {
        node = makePullNode(n);
        pullNodes.set(n, node);
      }
      updatePullNode(node, n);
    }
    var orderedIds = railTimeOrder();
    for (var ri = 0; ri < orderedIds.length; ri++) {
      var id = orderedIds[ri];
      if (!isTrashId(id)) continue;
      var tNode = pullNodes.get(id);
      if (!tNode) {
        tNode = makePullNode(id);
        pullNodes.set(id, tNode);
      }
      updatePullNode(tNode, id);
    }
    for (var oi = 0; oi < orderedIds.length; oi++) {
      var on = pullNodes.get(orderedIds[oi]);
      if (on && on.li.parentNode === pullsEl) pullsEl.appendChild(on.li);
    }
    if (pullCountEl) pullCountEl.textContent = state.pulls.length > 0 ? String(state.pulls.length) : "";
  }

  // ── Header ──────────────────────────────────────────────────────────────

  function renderStatePanel(title, sub, isError) {
    summaryEl.textContent = "";
    var panel = el("div", "", "panel state-panel" + (isError ? " err" : ""));
    panel.appendChild(el("strong", title));
    if (sub) panel.appendChild(el("span", sub, "sub"));
    summaryEl.appendChild(panel);
  }

  function renderSummary(data, n) {
    var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
    var players = safePlayers(data);
    var duration = durationOf(data);
    var raidDamage = 0;
    var raidEffective = 0;
    var playerDeaths = 0;
    var friendlyDamage = 0;
    for (var i = 0; i < players.length; i++) {
      raidDamage += players[i].damage;
      raidEffective += players[i].effectiveHealing;
      playerDeaths += players[i].deaths;
      friendlyDamage += players[i].friendlyDamage;
    }
    var deathsList = safeDeaths(data);
    var deathCount = Array.isArray(data.deaths) ? deathsList.length : playerDeaths;
    var trashView = isTrashId(n) || enc.boss === false;
    var name = cleanStr(enc.name) || (enc.boss === false ? "Trash" : "Unknown encounter");
    var zone = cleanStr(enc.zone);
    var isKill = !!enc.kill;
    var isBoss = enc.boss !== false;
    var outcome = isKill ? "KILL" : (isBoss ? "WIPE" : "ENCOUNTER");

    summaryEl.textContent = "";
    var hero = el("div", "", "hero panel");
    var top = el("div", "", "fight-head");
    var title = document.createElement("h1");
    title.className = "fight-title";
    title.textContent = trashView ? "Trash" : name;
    top.appendChild(title);
    if (!trashView) top.appendChild(el("span", outcome, "fight-meta " + (isKill ? "kill" : "wipe")));
    top.appendChild(el("span", fmtDuration(duration), "fight-meta"));
    top.appendChild(el("span", deathCount === 1 ? "1 death" : deathCount + " deaths", "fight-meta" + (deathCount > 0 ? " wipe" : "")));
    top.appendChild(el("span", String(players.length) + (players.length === 1 ? " player" : " players"), "fight-meta"));
    top.appendChild(el("span", "", "fight-spacer"));
    if (trashView) {
      var totalTrash = state.trash.length || 1;
      top.appendChild(el("span", "TRASH " + (-n) + " OF " + totalTrash, "fight-pos"));
    } else {
      var totalPulls = state.pulls.length || 1;
      top.appendChild(el("span", "FIGHT " + n + " OF " + totalPulls, "fight-pos"));
    }
    hero.appendChild(top);
    var sub = el("div", "", "hero-sub");
    sub.appendChild(el("span", zone ? displayZoneText(zone) : "Unknown zone", "zone"));
    var selectedAttempt = trashView ? null : attemptForPull(n);
    if (selectedAttempt !== null) {
      sub.appendChild(el("span", "·", "sep"));
      sub.appendChild(el("span", "Attempt " + fmt(selectedAttempt)));
    }
    sub.appendChild(el("span", "·", "sep"));
    sub.appendChild(el("span", trashView ? "Trash " + (-n) : "Pull " + n));
    if (trashView) {
      sub.appendChild(el("span", "·", "sep"));
      sub.appendChild(el("span", "Fighting time excludes gaps over 15s without combat"));
    }
    hero.appendChild(sub);

    var stats = el("div", "", "stat-grid");
    stats.appendChild(statBlock("Raid damage", fmt(raidDamage), fmtPerSecond(raidDamage, duration) + " DPS"));
    stats.appendChild(statBlock("Effective healing", fmt(raidEffective), fmtPerSecond(raidEffective, duration) + " HPS"));
    stats.appendChild(statBlock("Deaths", fmt(deathCount), fmt(players.length) + " players"));
    stats.appendChild(statBlock("Duration", fmtDuration(duration), fmtSecondsValue(duration)));
    if (friendlyDamage > 0) {
      stats.appendChild(statBlock("Friendly damage", fmt(friendlyDamage), "excluded from damage done"));
    }
    hero.appendChild(stats);
    summaryEl.appendChild(hero);
  }

  function renderGroupSummary(parsed, key) {
    var merged = aggregatePulls(parsed);
    var title = (GROUPS[key] || "All Combat").toUpperCase();
    summaryEl.textContent = "";
    var hero = el("div", "", "hero panel");
    var top = el("div", "", "hero-top");
    var titleWrap = el("div", "", "hero-title");
    titleWrap.appendChild(el("h1", title));
    var sub = el("div", "", "hero-sub");
    sub.appendChild(el("span", String(parsed.length) + (parsed.length === 1 ? " fight" : " fights")));
    sub.appendChild(el("span", "·", "sep"));
    sub.appendChild(el("span", fmtDuration(merged.fightTime)));
    sub.appendChild(el("span", "·", "sep"));
    sub.appendChild(el("span", String(merged.players.length) + " players"));
    titleWrap.appendChild(sub);
    var right = el("div", "", "hero-right");
    right.appendChild(el("span", key === "wipes" ? "WIPES" : (key === "kills" ? "KILLS" : "COMBINED"), "outcome-pill " + (key === "wipes" ? "wipe" : "kill")));
    right.appendChild(el("span", fmtDuration(merged.fightTime), "dur-badge"));
    top.appendChild(titleWrap);
    top.appendChild(right);
    hero.appendChild(top);
    var stats = el("div", "", "stat-grid");
    stats.appendChild(statBlock("Raid damage", fmt(merged.damage), fmtPerSecond(merged.damage, merged.fightTime) + " DPS"));
    stats.appendChild(statBlock("Effective healing", fmt(merged.effectiveHealing), fmtPerSecond(merged.effectiveHealing, merged.fightTime) + " HPS"));
    stats.appendChild(statBlock("Deaths", fmt(merged.deaths), String(parsed.length) + " pulls"));
    stats.appendChild(statBlock("Duration", fmtDuration(merged.fightTime), fmtSecondsValue(merged.fightTime)));
    if (merged.friendlyDamage > 0) stats.appendChild(statBlock("Friendly damage", fmt(merged.friendlyDamage), "excluded from damage done"));
    hero.appendChild(stats);
    summaryEl.appendChild(hero);
  }

  // ── Loot ────────────────────────────────────────────────────────────────

  var LOOT_CLASSES = {
    warrior: 1, paladin: 1, hunter: 1, rogue: 1, priest: 1,
    shaman: 1, mage: 1, warlock: 1, druid: 1
  };
  var LOOT_ROLL_STALE_MS = 5 * 60 * 1000;

  function lootItems() {
    return Array.isArray(state.loot) ? state.loot : [];
  }

  function lootHasItems() {
    return lootItems().length > 0;
  }

  function lootClassSlug(cls) {
    if (typeof cls !== "string") return "unknown";
    var l = cls.toLowerCase();
    return LOOT_CLASSES[l] ? l : "unknown";
  }

  function lootQuality(q) {
    var n = Number(q);
    return Number.isInteger(n) && n >= 0 && n <= 6 ? n : 0;
  }

  function lootChoiceLabel(k) {
    if (k === "need") return "Need";
    if (k === "greed") return "Greed";
    if (k === "de") return "Disenchant";
    if (k === "pass") return "Pass";
    return "";
  }

  function lootWinnerClass(item) {
    var ps = Array.isArray(item.players) ? item.players : [];
    for (var i = 0; i < ps.length; i++) {
      if (ps[i] && ps[i].name === item.winner) return lootClassSlug(ps[i].class);
    }
    return "unknown";
  }

  function lootWinnerInfo(item) {
    if (item && typeof item.winner === "string" && item.winner.length > 0) {
      return { text: item.winner, cls: "loot-winner cls-" + lootWinnerClass(item) };
    }
    var ps = item && Array.isArray(item.players) ? item.players : [];
    var allPass = ps.length > 0;
    var complete = ps.length > 0;
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i] && typeof ps[i] === "object" ? ps[i] : {};
      if (p.choice !== "pass") allPass = false;
      if (p.roll === null || p.roll === undefined) complete = false;
    }
    if (allPass) return { text: "All passed", cls: "loot-winner loot-none" };
    if (!complete) {
      var rollAt = item ? Number(item.rollAt) : NaN;
      var age = isFinite(rollAt) && rollAt > 0 ? serverNow() - rollAt : Infinity;
      if (age >= -60000 && age <= LOOT_ROLL_STALE_MS) {
        return { text: "Still rolling", cls: "loot-winner loot-rolling" };
      }
      return { text: "No winner recorded", cls: "loot-winner loot-none" };
    }
    return { text: "No winner", cls: "loot-winner loot-none" };
  }

  function lootSortedPlayers(item) {
    var ps = item && Array.isArray(item.players) ? item.players.slice() : [];
    ps.sort(function (a, b) {
      var ar = a && typeof a.roll === "number" && isFinite(a.roll) ? a.roll : -1;
      var br = b && typeof b.roll === "number" && isFinite(b.roll) ? b.roll : -1;
      if (ar !== br) return br - ar;
      var an = a && typeof a.name === "string" ? a.name : "";
      var bn = b && typeof b.name === "string" ? b.name : "";
      return an < bn ? -1 : an > bn ? 1 : 0;
    });
    return ps;
  }

  function lootItemKey(item) {
    var base = Number(item.id || 0) + ":" + Number(item.rollAt || 0) + ":" +
      (item.rollId === null || item.rollId === undefined ? "n" : String(Number(item.rollId)));
    var arr = lootItems();
    var ordinal = 0;
    for (var i = 0; i < arr.length; i++) {
      var other = arr[i] || {};
      var otherBase = Number(other.id || 0) + ":" + Number(other.rollAt || 0) + ":" +
        (other.rollId === null || other.rollId === undefined ? "n" : String(Number(other.rollId)));
      if (otherBase !== base) continue;
      if (other === item) break;
      ordinal++;
    }
    return base + "#" + ordinal;
  }

  function makeLootItem(item, contextKey) {
    var wrap = el("div", "", "loot-item-wrap");
    var key = lootItemKey(item);
    var open = !!state.lootOpen[key];
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "loot-item";
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    var caret = el("span", open ? "-" : "+", "loot-caret");
    caret.setAttribute("aria-hidden", "true");
    btn.appendChild(caret);
    var name = cleanStr(item.name) || "Unknown item";
    var q = lootQuality(item.quality);
    btn.appendChild(el("span", name, "loot-name loot-q-" + q));
    var info = lootWinnerInfo(item);
    btn.appendChild(el("span", cleanStr(info.text), info.cls));
    btn.addEventListener("click", function () {
      state.lootOpen[key] = !state.lootOpen[key];
      render();
    });
    wrap.appendChild(btn);
    var detail = el("div", "", "loot-detail");
    detail.hidden = !open;
    if (open) {
      var ps = lootSortedPlayers(item);
      if (ps.length === 0) {
        var receivedOnly = typeof item.winner === "string" && item.winner.length > 0;
        detail.appendChild(el("div", receivedOnly ? "Received, no roll" : "No rolls recorded.", "loot-note"));
      } else {
        var list = el("div", "", "loot-players");
        list.setAttribute("role", "list");
        for (var i = 0; i < ps.length; i++) {
          var p = ps[i] && typeof ps[i] === "object" ? ps[i] : {};
          var row = el("div", "", "loot-player-row");
          row.setAttribute("role", "list-item");
          var pcls = lootClassSlug(p.class);
          var isWinner = item.winner && p.name === item.winner;
          row.appendChild(el("span", cleanStr(p.name) || "Unknown", "loot-player-name cls-" + pcls + (isWinner ? " loot-player-winner" : "")));
          var choice = lootChoiceLabel(p.choice);
          row.appendChild(el("span", cleanStr(choice) || "No choice", "loot-player-choice" + (choice ? " choice-" + p.choice : "")));
          var rollVal = typeof p.roll === "number" && isFinite(p.roll) ? String(p.roll) : "";
          row.appendChild(el("span", rollVal || "—", "loot-player-roll"));
          list.appendChild(row);
        }
        detail.appendChild(list);
      }
    }
    wrap.appendChild(detail);
    return wrap;
  }

  function lootBossLabel(pull) {
    var meta = state.meta.get(pull);
    if (meta && meta.boss) return cleanStr(meta.boss);
    var data = state.parsed.get(pull);
    if (data && data.encounter && typeof data.encounter === "object" && data.encounter.name) return cleanStr(data.encounter.name);
    return "Boss pull " + pull;
  }

  function lootIsKillPull(pull) {
    var meta = state.meta.get(pull);
    if (meta && meta.result) return meta.result === "kill";
    var data = state.parsed.get(pull);
    return !!(data && data.encounter && data.encounter.kill);
  }

  function lootPullEndTime(pull) {
    var meta = state.meta.get(pull);
    if (!meta || typeof meta.startMs !== "number" || !isFinite(meta.startMs)) return null;
    var dur = typeof meta.durationMs === "number" && isFinite(meta.durationMs) && meta.durationMs > 0 ? meta.durationMs : 0;
    return meta.startMs + dur;
  }

  function lootGroups() {
    var items = lootItems();
    var groups = [];
    var byPull = {};
    var pulls = state.pulls.slice().sort(function (a, b) { return a - b; });
    for (var i = 0; i < pulls.length; i++) {
      var pn = pulls[i];
      if (!lootIsKillPull(pn)) continue;
      var g = { kind: "boss", pull: pn, boss: lootBossLabel(pn), items: [], sortTime: lootPullEndTime(pn) };
      groups.push(g);
      byPull[String(pn)] = g;
    }
    var trash = { kind: "trash", pull: null, boss: "Trash and other", items: [] };
    var sourceGroups = [];
    var lastSource = {};
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      if (!it || typeof it !== "object") continue;
      if (it.pull === null || it.pull === undefined) {
        var source = cleanStr(it.source);
        if (source) {
          var sg = lastSource[source] || null;
          var rollAt = Number(it.rollAt || 0);
          if (!sg || (rollAt > 0 && sg.lastRollAt > 0 && rollAt - sg.lastRollAt > 60000)) {
            sg = { kind: "source", pull: null, source: source, boss: source, items: [], sortTime: rollAt > 0 ? rollAt : null, lastRollAt: rollAt };
            sourceGroups.push(sg);
            lastSource[source] = sg;
          }
          sg.items.push(it);
          if (rollAt > sg.lastRollAt) sg.lastRollAt = rollAt;
        } else {
          trash.items.push(it);
        }
        continue;
      }
      var key = String(it.pull);
      if (byPull[key]) {
        byPull[key].items.push(it);
      } else if (state.pulls.indexOf(Number(it.pull)) !== -1) {
        var extra = { kind: "boss", pull: Number(it.pull), boss: lootBossLabel(Number(it.pull)), items: [it], sortTime: lootPullEndTime(Number(it.pull)) };
        byPull[key] = extra;
        groups.push(extra);
      } else {
        trash.items.push(it);
      }
    }
    groups = groups.concat(sourceGroups);
    groups.sort(function (a, b) {
      var at = typeof a.sortTime === "number" && isFinite(a.sortTime) ? a.sortTime : null;
      var bt = typeof b.sortTime === "number" && isFinite(b.sortTime) ? b.sortTime : null;
      if (at !== null && bt !== null && at !== bt) return at - bt;
      if (a.kind === "boss" && b.kind === "boss" && a.pull !== b.pull) return a.pull - b.pull;
      if (at !== null && bt === null) return -1;
      if (at === null && bt !== null) return 1;
      return 0;
    });
    if (trash.items.length > 0) groups.push(trash);
    return groups;
  }

  function renderLootGroup(group, contextKey, container) {
    var section = document.createElement("section");
    section.className = "loot-group";
    var head = el("div", "", "loot-group-head");
    head.appendChild(el("h2", group.boss, "loot-boss"));
    if (group.kind === "source") head.appendChild(el("span", "not in combat log", "loot-source-note"));
    head.appendChild(el("span", group.items.length + (group.items.length === 1 ? " item" : " items"), "panel-sub"));
    section.appendChild(head);
    var list = el("div", "", "loot-list");
    for (var i = 0; i < group.items.length; i++) {
      list.appendChild(makeLootItem(group.items[i], contextKey));
    }
    section.appendChild(list);
    container.appendChild(section);
  }

  function renderLootTab() {
    if (!lootBodyEl) return;
    lootBodyEl.textContent = "";
    if (!lootHasItems()) return;
    var filteredPull = selectedPullNumber();
    var groups = lootGroups();
    var root = document.createElement("div");
    root.className = "loot-tab-body";
    var intro = el("div", "", "loot-tab-head");
    var label = filteredPull !== null ? ("Loot from " + lootBossLabel(filteredPull)) : "Loot from this session";
    intro.appendChild(el("span", label, "loot-tab-title"));
    if (filteredPull !== null) {
      var allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "link-btn";
      allBtn.textContent = "ALL LOOT";
      allBtn.addEventListener("click", function () { selectView(null, false, true, "loot"); });
      intro.appendChild(allBtn);
    }
    root.appendChild(intro);
    if (filteredPull !== null) {
      groups = groups.filter(function (g) { return g.pull === filteredPull; });
    }
    if (groups.length === 0) {
      root.appendChild(el("div", "No loot for this fight.", "loot-note"));
    } else {
      for (var i = 0; i < groups.length; i++) {
        if (groups[i].items.length === 0) continue;
        renderLootGroup(groups[i], "tab", root);
      }
    }
    lootBodyEl.appendChild(root);
  }

  function renderPullLoot(n) {
    if (!pullLootEl) return;
    pullLootEl.textContent = "";
    pullLootEl.hidden = true;
    if (n === null || !lootHasItems() || !lootIsKillPull(n)) return;
    var items = [];
    var all = lootItems();
    for (var i = 0; i < all.length; i++) {
      if (all[i] && all[i].pull === n) items.push(all[i]);
    }
    if (items.length === 0) return;
    pullLootEl.hidden = false;
    var panel = el("section", "", "panel loot-drop-panel");
    var head = el("div", "", "panel-head");
    var headText = el("div", "", "panel-head-text");
    headText.appendChild(el("h2", "LOOT", ""));
    headText.appendChild(el("span", "Drops from this kill", "panel-sub"));
    head.appendChild(headText);
    panel.appendChild(head);
    var list = el("div", "", "loot-list");
    for (var j = 0; j < items.length; j++) {
      list.appendChild(makeLootItem(items[j], "pull"));
    }
    panel.appendChild(list);
    pullLootEl.appendChild(panel);
  }

  function applyLootVersion(version) {
    var v = typeof version === "string" && version.length > 0 ? version : null;
    if (v === null) {
      if (state.lootVersion !== null || state.loot !== null || state.lootFetchVersion !== null) {
        state.lootVersion = null;
        state.lootFetchVersion = null;
        state.loot = null;
        return true;
      }
      return false;
    }
    if (v === state.lootVersion) return false;
    state.lootVersion = v;
    state.lootFetchVersion = v;
    fetch(apiBase + "/loot")
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (body) {
        if (state.lootFetchVersion !== v) return;
        var items = body && Array.isArray(body.items) ? body.items : [];
        state.loot = items;
        render();
      })
      .catch(function () {
        if (state.lootFetchVersion === v) {
          state.lootFetchVersion = null;
          state.lootVersion = null;
        }
      });
    return true;
  }

  function statBlock(label, value, sub) {
    var box = el("div", "", "stat");
    box.appendChild(el("span", label, "stat-label"));
    box.appendChild(el("span", value, "stat-value"));
    if (sub) box.appendChild(el("span", sub, "stat-sub"));
    return box;
  }

  // ── Meters ──────────────────────────────────────────────────────────────

  function makeShareBar(pct) {
    var wrap = el("span", "", "share-cell");
    var svg = svgEl("svg");
    svg.setAttribute("class", "mini-bar");
    svg.setAttribute("viewBox", "0 0 100 1");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var rect = svgEl("rect");
    rect.setAttribute("class", "mini-fill");
    rect.setAttribute("x", "0");
    rect.setAttribute("y", "0");
    rect.setAttribute("height", "1");
    rect.setAttribute("width", String(Math.max(0, Math.min(100, pct))));
    svg.appendChild(rect);
    wrap.appendChild(svg);
    wrap.appendChild(el("span", fmtOne(pct) + "%"));
    return wrap;
  }

  function mergeAbilityRows(target, rows, keyIndex) {
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!Array.isArray(r) || typeof r[0] !== "string") continue;
      var name = r[0];
      var found = null;
      for (var j = 0; j < target.length; j++) {
        if (target[j][0] === name) { found = target[j]; break; }
      }
      if (!found) {
        found = [name];
        for (var k = 1; k < r.length; k++) found.push(nonNeg(r[k]));
        if (keyIndex.index === "heal") found.push(false);
        target.push(found);
      } else {
        for (var k2 = 1; k2 < r.length; k2++) {
          if (k2 === 5 && keyIndex.index === "damage") found[k2] = Math.max(found[k2], r[k2] ? 1 : 0);
          else found[k2] += nonNeg(r[k2]);
        }
      }
    }
  }

  function aggregatePulls(parsed) {
    var byName = new Map();
    var fightTime = 0, kills = 0, wipes = 0, damage = 0, healing = 0, effectiveHealing = 0, overhealing = 0, deaths = 0, friendlyDamage = 0, damageTaken = 0;
    var deathsList = [];
    for (var i = 0; i < parsed.length; i++) {
      var n = parsed[i].n;
      var data = parsed[i].data;
      var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
      var dur = durationOf(data);
      fightTime += dur;
      if (enc.kill) kills += 1; else wipes += 1;
      var players = safePlayers(data);
      var pullDeaths = safeDeaths(data);
      for (var dd = 0; dd < pullDeaths.length; dd++) {
        var dec = pullDeaths[dd];
        deathsList.push({ player: dec.player, t: dec.t, killer: dec.killer, ability: dec.ability, amount: dec.amount, recap: dec.recap, pull: n, encounter: n });
      }
      for (var j = 0; j < players.length; j++) {
        var p = players[j];
        var agg = byName.get(p.name);
        if (!agg) {
          agg = {
            name: p.name, cls: p.cls, damage: 0, healing: 0, effectiveHealing: 0,
            overhealing: 0, deaths: 0, damageTaken: 0, friendlyDamage: 0,
            petDamage: 0, healingTaken: 0, effectiveHealingTaken: 0, overhealingTaken: 0,
            mitigation: safeMitigation(null), avoidance: safeAvoidance(null),
            abilities: [], friendlyAbilities: [], healingAbilities: [], damageTakenBy: [],
            pullCount: 0
          };
          byName.set(p.name, agg);
        }
        if (!agg.cls && p.cls) agg.cls = p.cls;
        agg.pullCount += 1;
        agg.damage += p.damage;
        agg.healing += p.healing;
        agg.effectiveHealing += p.effectiveHealing;
        agg.overhealing += p.overhealing;
        agg.deaths += p.deaths;
        agg.damageTaken += p.damageTaken;
        agg.friendlyDamage += p.friendlyDamage;
        agg.petDamage += p.petDamage;
        agg.healingTaken += p.healingTaken;
        agg.effectiveHealingTaken += p.effectiveHealingTaken;
        agg.overhealingTaken += p.overhealingTaken;
        var mk = Object.keys(p.mitigation);
        for (var mi = 0; mi < mk.length; mi++) {
          if (mk[mi] === "defensiveBuffs") continue;
          agg.mitigation[mk[mi]] += nonNeg(p.mitigation[mk[mi]]);
        }
        var ak = Object.keys(p.avoidance);
        for (var ai = 0; ai < ak.length; ai++) agg.avoidance[ak[ai]] += nonNeg(p.avoidance[ak[ai]]);
        mergeAbilityRows(agg.abilities, p.abilities, { index: "damage" });
        mergeAbilityRows(agg.friendlyAbilities, p.friendlyAbilities, { index: "damage" });
        mergeAbilityRows(agg.healingAbilities, p.healingAbilities, { index: "heal" });
        for (var s = 0; s < p.damageTakenBy.length; s++) {
          var src = p.damageTakenBy[s];
          var targetSrc = null;
          for (var t = 0; t < agg.damageTakenBy.length; t++) {
            if (agg.damageTakenBy[t][0] === src[0]) { targetSrc = agg.damageTakenBy[t]; break; }
          }
          if (!targetSrc) { targetSrc = [src[0], []]; agg.damageTakenBy.push(targetSrc); }
          for (var sa = 0; sa < src[1].length; sa++) {
            var row = src[1][sa];
            var found = null;
            for (var e = 0; e < targetSrc[1].length; e++) {
              if (targetSrc[1][e][0] === row[0]) { found = targetSrc[1][e]; break; }
            }
            if (!found) {
              found = [row[0]];
              for (var f = 1; f < row.length; f++) found.push(nonNeg(row[f]));
              targetSrc[1].push(found);
            } else {
              for (var g = 1; g < row.length; g++) found[g] += nonNeg(row[g]);
            }
          }
        }
      }
      for (var pi = 0; pi < players.length; pi++) {
        damage += players[pi].damage;
        healing += players[pi].healing;
        effectiveHealing += players[pi].effectiveHealing;
        overhealing += players[pi].overhealing;
        damageTaken += players[pi].damageTaken;
        friendlyDamage += players[pi].friendlyDamage;
      }
      deaths += pullDeaths.length;
    }
    var aggPlayers = Array.from(byName.values());
    return {
      players: aggPlayers,
      fightTime: fightTime,
      kills: kills,
      wipes: wipes,
      damage: damage,
      healing: healing,
      effectiveHealing: effectiveHealing,
      overhealing: overhealing,
      damageTaken: damageTaken,
      friendlyDamage: friendlyDamage,
      deaths: deaths,
      deathsList: deathsList
    };
  }

  function selectedParsedForMeters() {
    if (isGroupView()) {
      var key = selectedGroupKey();
      var out = [];
      for (var i = 0; i < state.pulls.length; i++) {
        var n = state.pulls[i];
        var d = state.parsed.get(n);
        if (!d) continue;
        var enc = d.encounter && typeof d.encounter === "object" ? d.encounter : {};
        if (key === "kills" && !enc.kill) continue;
        if (key === "wipes" && enc.kill) continue;
        out.push({ n: n, data: d });
      }
      return out;
    }
    if (isOverviewView()) return parsedPullsInOrder();
    var num = selectedPullNumber();
    var cur = num !== null ? state.parsed.get(num) : null;
    return cur ? [{ n: num, data: cur }] : [];
  }

  function currentMeterPlayers(parsed) {
    if (isGroupView() || isOverviewView()) {
      var agg = aggregatePulls(parsed);
      return { players: agg.players, duration: agg.fightTime, prefix: isOverviewView() ? overviewPartialPrefix(overviewProgress()) : "" };
    }
    if (parsed.length === 0) return { players: [], duration: 0, prefix: "" };
    return { players: safePlayers(parsed[0].data), duration: durationOf(parsed[0].data), prefix: "" };
  }

  function renderMeterRow(container, opts) {
    var interactive = opts.interactive !== false;
    var row = document.createElement(interactive ? "button" : "div");
    if (interactive) row.type = "button";
    row.className = "meter-row " + classCss(opts.cls) + (opts.hasOh ? " has-oh" : "") + (interactive ? "" : " meter-row-static");
    row.setAttribute("data-player", opts.name);
    row.setAttribute("data-kind", opts.metric || "damage");
    var ariaParts = [opts.name];
    if (opts.totalText) ariaParts.push(opts.totalText + (opts.modeSuffix || ""));
    if (opts.psText) ariaParts.push(opts.psText);
    if (opts.pctText) ariaParts.push(opts.pctText);
    if (opts.hasOh && opts.ohText) ariaParts.push("overheal " + opts.ohText);
    row.setAttribute("aria-label", ariaParts.join(", "));
    row.appendChild(el("span", String(opts.rank) + ".", "rank"));
    var img = document.createElement("img");
    img.className = "class-icon";
    img.src = iconUrl(opts.cls);
    img.alt = "";
    img.width = 20;
    img.height = 20;
    img.draggable = false;
    row.appendChild(img);
    row.appendChild(el("span", opts.name, "pname"));

    var bar = el("span", "", "meter-bar");
    var svg = svgEl("svg");
    svg.setAttribute("class", "meter-bg");
    svg.setAttribute("viewBox", "0 0 100 1");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var mainPct = Math.max(0, Math.min(100, opts.mainPct));
    if (mainPct > 0) {
      var main = svgEl("rect");
      main.setAttribute("class", "bar-main");
      main.setAttribute("x", "0");
      main.setAttribute("y", "0");
      main.setAttribute("height", "1");
      main.setAttribute("width", String(mainPct));
      svg.appendChild(main);
    }
    var ohPct = Math.max(0, Math.min(100 - mainPct, opts.ohPct || 0));
    if (ohPct > 0) {
      var oh = svgEl("rect");
      oh.setAttribute("class", "bar-oh");
      oh.setAttribute("x", String(mainPct));
      oh.setAttribute("y", "0");
      oh.setAttribute("height", "1");
      oh.setAttribute("width", String(ohPct));
      svg.appendChild(oh);
    }
    bar.appendChild(svg);
    row.appendChild(bar);

    var total = el("span", "", "meter-total");
    total.appendChild(document.createTextNode(opts.totalText || ""));
    if (opts.modeSuffix) total.appendChild(el("span", opts.modeSuffix, "meter-mode-suffix"));
    row.appendChild(total);
    row.appendChild(el("span", opts.psText || "", "meter-ps"));
    row.appendChild(el("span", opts.pctText || "", "meter-pct"));
    if (opts.hasOh) row.appendChild(el("span", opts.ohText || "", "meter-oh"));

    if (interactive) {
      row.addEventListener("click", function () {
        openDetail(opts.name, false, opts.scope || "pull");
      });
      row.addEventListener("mouseenter", function () { showMeterTooltip(row, opts, "hover"); });
      row.addEventListener("focus", function () {
        setTimeout(function () {
          if (document.activeElement === row) showMeterTooltip(row, opts, "focus");
        }, 0);
      });
      row.addEventListener("mouseleave", hideMeterTooltip);
      row.addEventListener("blur", hideMeterTooltip);
      row.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") hideMeterTooltip();
      });
    }
    container.appendChild(row);
  }

  function sortMeter(players, valueOf) {
    return players.filter(function (p) { return valueOf(p) > 0; }).sort(function (a, b) {
      return valueOf(b) - valueOf(a) || a.name.localeCompare(b.name);
    });
  }

  function scaled(value, scale) {
    if (!(scale > 0)) return 0;
    return Math.max(0, Math.min(100, (value / scale) * 100));
  }

  function renderMeterCols(containerId, kind) {
    var elc = document.querySelector('.meter-cols[data-cols="' + containerId + '"]');
    if (!elc) return;
    elc.textContent = "";
    elc.className = "meter-cols cols-" + kind;
    elc.appendChild(el("span", "", "c-mark"));
    elc.appendChild(el("span", "R", "c-rank"));
    elc.appendChild(el("span", "CL", "c-icon"));
    elc.appendChild(el("span", "PLAYER", "c-name"));
    elc.appendChild(el("span", "", "c-bar"));
    elc.appendChild(el("span", "TOTAL", "c-total"));
    elc.appendChild(el("span", "/S", "c-ps"));
    elc.appendChild(el("span", "%", "c-pct"));
    if (kind === "healing") elc.appendChild(el("span", "OH%", "c-oh"));
  }
  function al(parent, tag, text, cls) { parent.appendChild(el(tag, text, cls)); }

  function meterSubText(prefix, total, duration, modeLabel) {
    return (prefix || "") + fmt(total) + " " + modeLabel + " · " + fmtPerSecond(total, duration) + (modeLabel === "DPS" ? " DPS" : modeLabel === "HPS" ? " HPS" : " /s");
  }

  function renderDamageMeter(targetEl, subEl, players, duration, interactive, prefix, scope) {
    targetEl.textContent = "";
    var dtype = state.damageType || "damage";
    if (dtype === "mitigation") {
      return renderMitigationMeter(targetEl, subEl, players, duration, interactive, prefix, scope);
    }
    var valueOf = function (p) {
      if (dtype === "personal") return Math.max(0, p.damage - p.petDamage);
      if (dtype === "taken") return p.damageTaken;
      return p.damage;
    };
    var rows = sortMeter(players, valueOf);
    var total = 0;
    for (var i = 0; i < rows.length; i++) total += valueOf(rows[i]);
    subEl.textContent = (prefix || "") + fmt(total) + " total · " + fmtPerSecond(total, duration) + " DPS";
    renderMeterCols(targetEl.id, "damage");
    if (rows.length === 0) {
      targetEl.appendChild(el("div", "No damage recorded.", "meter-empty"));
      return;
    }
    var scale = rows[0] ? (valueOf(rows[0]) > 0 ? valueOf(rows[0]) / 0.75 : 1) : 1;
    for (var r = 0; r < rows.length; r++) {
      var p = rows[r];
      var value = valueOf(p);
      renderMeterRow(targetEl, {
        rank: r + 1,
        name: p.name,
        cls: classFor(p),
        totalText: fmt(value),
        modeSuffix: "",
        psText: fmtPerSecond(value, duration) + "/s",
        pctText: fmtOne(fmtPct(value, total)) + "%",
        hasOh: false,
        mainPct: scaled(value, scale),
        ohPct: 0,
        interactive: interactive,
        metric: dtype,
        scope: scope || "pull",
        player: p,
        duration: duration,
        total: total
      });
    }
  }

  function renderMitigationMeter(targetEl, subEl, players, duration, interactive, prefix, scope) {
    var valueOf = function (p) { return p.mitigation.totalMitigated; };
    var rows = sortMeter(players, valueOf);
    var total = 0, taken = 0;
    for (var i = 0; i < rows.length; i++) { total += rows[i].mitigation.totalMitigated; taken += rows[i].mitigation.damageTaken; }
    subEl.textContent = (prefix || "") + fmt(total) + " mitigated · " + fmt(taken) + " taken";
    renderMeterCols(targetEl.id, "mitigation");
    if (rows.length === 0) {
      targetEl.appendChild(el("div", "No mitigation recorded.", "meter-empty"));
      return;
    }
    var scale = rows[0] ? (valueOf(rows[0]) > 0 ? valueOf(rows[0]) / 0.75 : 1) : 1;
    for (var r = 0; r < rows.length; r++) {
      var p = rows[r];
      var value = valueOf(p);
      renderMeterRow(targetEl, {
        rank: r + 1,
        name: p.name,
        cls: classFor(p),
        totalText: fmt(value),
        modeSuffix: " mitigated",
        psText: "",
        pctText: fmtOne(p.mitigation.mitigationPct) + "%",
        hasOh: false,
        mainPct: scaled(value, scale),
        ohPct: 0,
        interactive: interactive,
        metric: "mitigation",
        scope: scope || "pull",
        player: p,
        duration: duration,
        total: total
      });
    }
  }

  function renderHealingMeter(targetEl, subEl, players, duration, interactive, prefix, scope) {
    targetEl.textContent = "";
    var mode = state.healingMode;
    var taken = state.healingType === "taken";
    var valueOf = function (p) {
      if (taken) return mode === "raw" ? (p.healingTaken > 0 ? p.healingTaken : p.effectiveHealingTaken + p.overhealingTaken) : p.effectiveHealingTaken;
      return mode === "raw" ? (p.healing > 0 ? p.healing : p.effectiveHealing + p.overhealing) : p.effectiveHealing;
    };
    var effOf = function (p) { return taken ? p.effectiveHealingTaken : p.effectiveHealing; };
    var ohOf = function (p) { return taken ? p.overhealingTaken : p.overhealing; };
    var rawOf = function (p) { return taken ? p.healingTaken : p.healing; };
    var rows = players.filter(function (p) {
      if (mode === "raw") return valueOf(p) > 0;
      return effOf(p) > 0 || ohOf(p) > 0;
    }).sort(function (a, b) {
      var va = valueOf(a), vb = valueOf(b);
      if (vb !== va) return vb - va;
      if (ohOf(b) !== ohOf(a)) return ohOf(b) - ohOf(a);
      return a.name.localeCompare(b.name);
    });
    var totalEffective = 0, totalRaw = 0, totalOverheal = 0;
    for (var i = 0; i < rows.length; i++) {
      totalEffective += effOf(rows[i]);
      totalRaw += rawOf(rows[i]) > 0 ? rawOf(rows[i]) : effOf(rows[i]) + ohOf(rows[i]);
      totalOverheal += ohOf(rows[i]);
    }
    var primaryTotal = mode === "raw" ? totalRaw : totalEffective;
    var ohPctTotal = fmtPct(totalOverheal, totalRaw);
    subEl.textContent = (prefix || "") +
      (mode === "raw" ? fmt(totalRaw) + " raw" : fmt(totalEffective) + " effective") +
      " · " + fmtPerSecond(primaryTotal, duration) + " HPS · " +
      fmt(totalOverheal) + " overheal (" + fmtOne(ohPctTotal) + "%)";
    renderMeterCols(targetEl.id, "healing");
    if (rows.length === 0) {
      targetEl.appendChild(el("div", "No healing recorded.", "meter-empty"));
      return;
    }
    var maxPrimary = 0, maxCombined = 0;
    for (var m = 0; m < rows.length; m++) {
      var p = rows[m];
      var val = valueOf(p);
      if (val > maxPrimary) maxPrimary = val;
      var combined = mode === "effective" ? (effOf(p) + ohOf(p)) : val;
      if (combined > maxCombined) maxCombined = combined;
    }
    var defaultScale = maxPrimary > 0 ? maxPrimary / 0.75 : 1;
    var scale = maxPrimary > 0 ? Math.max(defaultScale, maxCombined) : (maxCombined > 0 ? maxCombined / 0.75 : 1);
    for (var r = 0; r < rows.length; r++) {
      var pl = rows[r];
      var value = valueOf(pl);
      var mainPct = scaled(mode === "effective" ? effOf(pl) : value, scale);
      var ohPct = mode === "effective" ? scaled(ohOf(pl), scale) : 0;
      var rowOhPct = fmtPct(ohOf(pl), effOf(pl) + ohOf(pl));
      renderMeterRow(targetEl, {
        rank: r + 1,
        name: pl.name,
        cls: classFor(pl),
        totalText: fmt(value),
        modeSuffix: "",
        psText: fmtPerSecond(value, duration) + "/s",
        pctText: fmtOne(fmtPct(value, primaryTotal)) + "%",
        hasOh: true,
        ohText: fmtOne(rowOhPct) + "%",
        mainPct: mainPct,
        ohPct: ohPct,
        interactive: interactive,
        metric: taken ? "healingTaken" : "healing",
        scope: scope || "pull",
        player: pl,
        duration: duration,
        total: primaryTotal
      });
    }
  }

  function renderMetersForSelection() {
    if (isOverviewView()) {
      renderOverviewMeters();
      return;
    }
    var parsed = selectedParsedForMeters();
    var cur = currentMeterPlayers(parsed);
    var scope = isGroupView() ? "combined" : "pull";
    if (parsed.length === 0) {
      damageEl.textContent = "";
      healingEl.textContent = "";
      damageSubEl.textContent = "Waiting for pulls to load…";
      healingSubEl.textContent = "Waiting for pulls to load…";
      damageEl.appendChild(el("div", "No pulls loaded yet.", "meter-empty"));
      healingEl.appendChild(el("div", "No pulls loaded yet.", "meter-empty"));
      return;
    }
    renderDamageMeter(damageEl, damageSubEl, cur.players, cur.duration, true, cur.prefix, scope);
    renderHealingMeter(healingEl, healingSubEl, cur.players, cur.duration, true, cur.prefix, scope);
  }

  function renderMeters(data, players, duration) {
    renderMetersForSelection();
  }

  // Tooltips for meter rows
  function hideMeterTooltip() {
    if (tooltipEl) {
      tooltipEl.hidden = true;
      tooltipEl.textContent = "";
    }
  }

  function showMeterTooltip(anchor, opts, reason) {
    if (!tooltipEl) return;
    var p = opts.player;
    if (!p) return;
    tooltipEl.textContent = "";
    tooltipEl.appendChild(el("div", p.name, "tooltip-title"));
    var metric = opts.metric || "damage";
    var subText = "";
    if (metric === "damage" || metric === "personal") {
      var dval = metric === "personal" ? Math.max(0, p.damage - p.petDamage) : p.damage;
      subText = fmt(dval) + " · " + fmtPerSecond(dval, opts.duration) + " DPS · " + fmtPct(dval, opts.total || dval).toFixed(1) + "%";
    } else if (metric === "taken") {
      subText = fmt(p.damageTaken) + " taken · " + fmtPerSecond(p.damageTaken, opts.duration) + " DTPS";
    } else if (metric === "mitigation") {
      subText = fmt(p.mitigation.totalMitigated) + " mitigated · " + fmtOne(p.mitigation.mitigationPct) + "% · " + fmt(p.mitigation.avoided) + " avoided";
    } else {
      var eff = metric === "healingTaken" ? p.effectiveHealingTaken : p.effectiveHealing;
      var raw = metric === "healingTaken" ? p.healingTaken : p.healing;
      subText = fmt(eff) + " effective · " + fmt(raw) + " raw";
    }
    tooltipEl.appendChild(el("div", subText, "tooltip-sub"));
    if (metric === "damage" || metric === "personal") {
      var abilities = p.abilities.slice().sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0]); });
      for (var i = 0; i < abilities.length && i < 8; i++) {
        var a = abilities[i];
        var row = el("div", "", "tooltip-row");
        row.appendChild(el("span", a[0] + (a[5] ? " (pet)" : ""), "t-name"));
        row.appendChild(el("span", fmt(a[1]) + " · " + fmtOne(fmtPct(a[1], p.damage)) + "%", "t-val"));
        tooltipEl.appendChild(row);
      }
      if (p.friendlyDamage > 0) {
        tooltipEl.appendChild(el("div", "Friendly damage: " + fmt(p.friendlyDamage) + " (teammates, kept separate)", "tooltip-muted"));
      }
    } else if (metric === "healing" || metric === "healingTaken") {
      var habs = p.healingAbilities.slice().sort(function (a, b) { return b[2] - a[2] || a[0].localeCompare(b[0]); });
      for (var h = 0; h < habs.length && h < 8; h++) {
        var ha = habs[h];
        var hrow = el("div", "", "tooltip-row");
        hrow.appendChild(el("span", ha[0], "t-name"));
        hrow.appendChild(el("span", fmt(ha[2]) + " eff · " + fmt(ha[3]) + " oh", "t-val"));
        tooltipEl.appendChild(hrow);
      }
      if (metric === "healingTaken") {
        tooltipEl.appendChild(el("div", "Healing received from teammates", "tooltip-muted"));
      }
    } else if (metric === "taken") {
      var sources = p.damageTakenBy.slice().sort(function (a, b) {
        var ta = 0, tb = 0;
        for (var x = 0; x < a[1].length; x++) ta += a[1][x][1];
        for (var y = 0; y < b[1].length; y++) tb += b[1][y][1];
        return tb - ta || a[0].localeCompare(b[0]);
      });
      for (var s = 0; s < sources.length && s < 6; s++) {
        var srcRow = el("div", "", "tooltip-row");
        var sum = 0;
        for (var q = 0; q < sources[s][1].length; q++) sum += sources[s][1][q][1];
        srcRow.appendChild(el("span", sources[s][0], "t-name"));
        srcRow.appendChild(el("span", fmt(sum), "t-val"));
        tooltipEl.appendChild(srcRow);
      }
    } else if (metric === "mitigation") {
      var m = p.mitigation;
      var items = [["Armor", m.armorMitigated], ["Blocked", m.blocked], ["Absorbed", m.absorbed], ["Resisted", m.resisted], ["Dodges", m.dodges], ["Parries", m.parries], ["Misses", m.misses]];
      for (var mi = 0; mi < items.length; mi++) {
        if (!(items[mi][1] > 0)) continue;
        var mrow = el("div", "", "tooltip-row");
        mrow.appendChild(el("span", items[mi][0], "t-name"));
        mrow.appendChild(el("span", fmt(items[mi][1]), "t-val"));
        tooltipEl.appendChild(mrow);
      }
    }
    tooltipEl.appendChild(el("div", "Click for full player detail", "tooltip-muted"));
    var rect = anchor.getBoundingClientRect();
    if (tooltipEl.parentNode !== anchor) anchor.appendChild(tooltipEl);
    tooltipEl.className = "tooltip-card" + (rect.bottom > window.innerHeight * 0.62 ? " above" : "");
    tooltipEl.hidden = false;
  }
  window.addEventListener("scroll", hideMeterTooltip, true);
  window.addEventListener("resize", hideMeterTooltip);

  // ── Timeline chart ──────────────────────────────────────────────────────

  function niceMax(value) {
    if (!(value > 0)) return 1;
    var exp = Math.floor(Math.log(value) / Math.LN10);
    var pow = Math.pow(10, exp);
    var f = value / pow;
    var nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return nf * pow;
  }

  function fmtAxis(value) {
    if (value >= 1000000) return (value / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
    if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(Math.round(value));
  }

  function clearHoverReadout() {
    if (!timelineReadoutEl) return;
    timelineReadoutEl.textContent = "Hover or focus the chart and use the arrow keys to read per-second values.";
    timelineReadoutEl.className = "readout idle";
  }

  function setHoverIndex(index) {
    state.hoverIndex = index;
    updateHover();
  }

  function updateHover() {
    var model = state.chartModel;
    var idx = state.hoverIndex;
    if (!model || !model.svg) {
      clearHoverReadout();
      return;
    }
    if (idx < 0 || idx >= model.points.length) {
      model.hoverLine.setAttribute("visibility", "hidden");
      for (var h = 0; h < model.hoverDots.length; h++) {
        model.hoverDots[h].dot.setAttribute("visibility", "hidden");
      }
      clearHoverReadout();
      return;
    }
    var p = model.points[idx];
    var x = model.xAt(p.t);
    model.hoverLine.setAttribute("x1", x.toFixed(2));
    model.hoverLine.setAttribute("x2", x.toFixed(2));
    model.hoverLine.setAttribute("visibility", "visible");
    var parts = [];
    parts.push("Time " + fmtClock(p.t) + (p.width > 1 ? "–" + fmtClock(p.t + p.width) : ""));
    for (var i = 0; i < model.hoverDots.length; i++) {
      var entry = model.hoverDots[i];
      if (!state.visibility[entry.key]) {
        entry.dot.setAttribute("visibility", "hidden");
        continue;
      }
      var y = model.yAt(p[entry.key], model.yMax);
      entry.dot.setAttribute("cx", x.toFixed(2));
      entry.dot.setAttribute("cy", y.toFixed(2));
      entry.dot.setAttribute("visibility", "visible");
      if (entry.key === "dps") parts.push("DPS " + fmtOne(p.dps));
      else if (entry.key === "hps") parts.push("HPS " + fmtOne(p.hps));
      else if (entry.key === "dtps") parts.push("DTPS " + fmtOne(p.dtps));
    }
    if (state.visibility.deaths && model.deaths.length > 0) {
      var names = [];
      for (var d = 0; d < model.deaths.length; d++) {
        var death = model.deaths[d];
        if (death.t >= p.t && death.t < p.t + p.width) names.push(death.player);
      }
      if (names.length > 0) parts.push("Deaths: " + names.join(", "));
    }
    timelineReadoutEl.textContent = parts.join("  |  ");
    timelineReadoutEl.className = "readout";
  }

  function eventLabel(ev) {
    if (!ev || typeof ev !== "object") return "";
    var type = cleanStr(ev.type);
    if (type === "damage") {
      var t = cleanStr(ev.target);
      var s = cleanStr(ev.source);
      var sp = cleanStr(ev.spell);
      var text = (s ? s + "'s " : "") + (sp || "Attack") + " hits " + (t || "unknown") + " for " + fmt(nonNeg(ev.amount));
      if (ev.crit) text += " (crit)";
      if (nonNeg(ev.overheal) > 0) text += " (" + fmt(ev.overheal) + " overheal)";
      if (!ev.crit && ev.glancing) text += " (glancing)";
      if (ev.crushing) text += " (crushing)";
      if (cleanStr(ev.school)) text += " " + ev.school;
      if (Array.isArray(ev.hp) && ev.hp.length >= 2) text += " [HP " + fmt(ev.hp[0]) + "/" + fmt(ev.hp[1]) + "]";
      if (ev.friendly) text += " (teammate)";
      return text;
    }
    if (type === "healing") {
      var hs = cleanStr(ev.source);
      var ht = cleanStr(ev.target);
      var hsp = cleanStr(ev.spell) || "Heal";
      var htext = (hs ? hs + "'s " : "") + hsp + " heals " + (ht || "unknown") + " for " + fmt(nonNeg(ev.effective !== undefined ? ev.effective : ev.amount));
      if (nonNeg(ev.overheal) > 0) htext += " (" + fmt(ev.overheal) + " overheal)";
      if (ev.crit) htext += " (crit)";
      if (Array.isArray(ev.hp) && ev.hp.length >= 2) htext += " [HP " + fmt(ev.hp[0]) + "/" + fmt(ev.hp[1]) + "]";
      return htext;
    }
    if (type === "death") return (cleanStr(ev.player) || "Unknown") + " died" + (cleanStr(ev.killer) ? " (killed by " + ev.killer + (cleanStr(ev.ability) ? " · " + ev.ability : "") + ")" : "");
    if (type === "dispels" || type === "dispel") return (cleanStr(ev.source) || "Unknown") + " dispels " + (cleanStr(ev.spell) || "an effect") + " on " + (cleanStr(ev.target) || "unknown");
    if (type === "interrupt") return (cleanStr(ev.source) || "Unknown") + " interrupts " + (cleanStr(ev.target) || "unknown") + " with " + (cleanStr(ev.spell) || "an ability");
    if (type === "resurrect") return (cleanStr(ev.source) || "Unknown") + " resurrects " + (cleanStr(ev.target) || "unknown");
    if (type === "aura_gain") return (cleanStr(ev.source) || "Unknown") + " gains " + (cleanStr(ev.spell) || "an aura") + (nonNeg(ev.stacks) > 0 ? " (" + fmt(ev.stacks) + ")" : "");
    if (type === "aura_fade") return (cleanStr(ev.source) || "Unknown") + "'s " + (cleanStr(ev.spell) || "aura") + " fades";
    return cleanStr(ev.label) || cleanStr(ev.spell) || type;
  }

  function legacyTimelinePoints(data) {
    var tl = data && data.timeline && typeof data.timeline === "object" ? data.timeline : null;
    var buckets = tl && Array.isArray(tl.buckets) ? tl.buckets : [];
    var duration = durationOf(data);
    var step = Math.max(1, Math.floor(toNum(tl && tl.step) || 1));
    var rawN = duration > 0 ? Math.floor(duration) + 1 : 1;
    var deaths = safeDeaths(data);
    var players = safePlayers(data);
    var points = [];
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i];
      if (!Array.isArray(b)) continue;
      var t = Math.max(0, toNum(b[0]));
      var width = Math.min(step, rawN - t);
      if (!(width > 0)) width = step;
      var dmg = nonNeg(b[1]);
      var heal = nonNeg(b[2]);
      var taken = nonNeg(b[3]);
      var dead = 0;
      for (var d = 0; d < deaths.length; d++) if (deaths[d].t <= t) dead += 1;
      points.push({
        t: t, width: width, damage: dmg, healing: heal, taken: taken,
        bossHealing: 0, alive: Math.max(0, players.length - dead),
        dps: dmg / width, hps: heal / width, dtps: taken / width, bossHeals: 0
      });
    }
    return { points: points, duration: duration, step: step, deaths: deaths, events: [] };
  }

  function timelineModelFor(data) {
    var n = selectedPullNumber();
    if (n !== null) {
      var entry = state.lazy.get(n);
      var tl = entry && entry.timeline ? entry.timeline : null;
      if (tl && Array.isArray(tl.buckets)) {
        var duration = nonNeg(tl.duration) || durationOf(data);
        var pts = [];
        for (var i = 0; i < tl.buckets.length; i++) {
          var b = tl.buckets[i];
          if (!Array.isArray(b)) continue;
          var t = nonNeg(b[0]);
          var dmg = nonNeg(b[1]);
          var taken = nonNeg(b[2]);
          var heal = nonNeg(b[3]);
          var bossHeal = nonNeg(b[4]);
          pts.push({
            t: t, width: 1, damage: dmg, healing: heal, taken: taken,
            bossHealing: bossHeal, bossHeals: bossHeal, alive: nonNeg(b[5]),
            dps: dmg, hps: heal, dtps: taken
          });
        }
        return { points: pts, duration: duration, step: 1, deaths: safeDeaths(data), events: Array.isArray(tl.events) ? tl.events : [], max: tl.max || null, contract: true };
      }
    }
    if (isGroupView()) {
      var parsed = selectedParsedForMeters();
      var merged = [];
      var offset = 0;
      var allDeaths = [];
      var totalPlayers = {};
      for (var pi = 0; pi < parsed.length; pi++) {
        var one = legacyTimelinePoints(parsed[pi].data);
        for (var pj = 0; pj < one.points.length; pj++) {
          var pp = one.points[pj];
          merged.push({ t: offset + pp.t, width: pp.width, damage: pp.damage, healing: pp.healing, taken: pp.taken, bossHealing: 0, alive: pp.alive, dps: pp.dps, hps: pp.hps, dtps: pp.dtps, bossHeals: 0 });
        }
        var ps = safePlayers(parsed[pi].data);
        for (var pk = 0; pk < ps.length; pk++) totalPlayers[ps[pk].name] = true;
        for (var pd = 0; pd < one.deaths.length; pd++) allDeaths.push({ player: one.deaths[pd].player, t: offset + one.deaths[pd].t });
        offset += durationOf(parsed[pi].data);
      }
      return { points: merged, duration: offset, step: 1, deaths: allDeaths, events: [] };
    }
    return legacyTimelinePoints(data);
  }

  function clearHoverReadout() {
    if (!timelineReadoutEl) return;
    timelineReadoutEl.textContent = "Hover or focus the chart and use the arrow keys to read per-second values.";
    timelineReadoutEl.className = "readout idle";
  }

  function setHoverIndex(index) {
    state.hoverIndex = index;
    updateHover();
  }

  function updateHover() {
    var model = state.chartModel;
    var idx = state.hoverIndex;
    if (!model || !model.svg) {
      clearHoverReadout();
      return;
    }
    if (idx < 0 || idx >= model.points.length) {
      model.hoverLine.setAttribute("visibility", "hidden");
      for (var h = 0; h < model.hoverDots.length; h++) {
        model.hoverDots[h].dot.setAttribute("visibility", "hidden");
      }
      clearHoverReadout();
      return;
    }
    var p = model.points[idx];
    var x = model.xAt(p.t);
    model.hoverLine.setAttribute("x1", x.toFixed(2));
    model.hoverLine.setAttribute("x2", x.toFixed(2));
    model.hoverLine.setAttribute("visibility", "visible");
    var parts = [];
    parts.push("Time " + fmtClock(p.t) + (p.width > 1 ? "–" + fmtClock(p.t + p.width) : ""));
    if (state.visibility.dps) parts.push("DPS " + fmtOne(p.dps));
    if (state.visibility.hps) parts.push("HPS " + fmtOne(p.hps));
    if (state.visibility.dtps) parts.push("DTPS " + fmtOne(p.dtps));
    if (state.visibility.bossHeals && p.bossHeals > 0) parts.push("Boss HPS " + fmtOne(p.bossHeals));
    for (var i = 0; i < model.hoverDots.length; i++) {
      var entry = model.hoverDots[i];
      if (!state.visibility[entry.key]) {
        entry.dot.setAttribute("visibility", "hidden");
        continue;
      }
      var val = entry.key === "bossHeals" ? p.bossHeals : p[entry.key];
      var y = model.yAt(val, model.yMax);
      entry.dot.setAttribute("cx", x.toFixed(2));
      entry.dot.setAttribute("cy", y.toFixed(2));
      entry.dot.setAttribute("visibility", "visible");
    }
    if (state.visibility.deaths && model.deaths.length > 0) {
      var names = [];
      for (var d = 0; d < model.deaths.length; d++) {
        var death = model.deaths[d];
        if (death.t >= p.t && death.t < p.t + p.width) names.push(death.player);
      }
      if (names.length > 0) parts.push("Deaths: " + names.join(", "));
    }
    timelineReadoutEl.textContent = parts.join("  |  ");
    timelineReadoutEl.className = "readout";
  }

  function renderTimeline(data) {
    timelineChartEl.textContent = "";
    state.chartModel = null;
    state.chartData = data || null;
    state.hoverIndex = -1;
    var timelinePull = selectedPullNumber();
    timelineChartEl.setAttribute(
      "data-timeline-loaded",
      timelinePull === null || lazyFor(timelinePull).timelineLoaded ? "1" : "0",
    );
    if (!data && !isGroupView()) {
      if (timelineSubEl) timelineSubEl.textContent = "";
      timelineChartEl.appendChild(el("div", "No timeline data for this pull.", "chart-empty"));
      clearHoverReadout();
      renderTimelineExtras(null);
      return;
    }
    var n = selectedPullNumber();
    if (n !== null) {
      var entry = lazyFor(n);
      if (!entry.timelineLoaded) {
        loadPullTimeline(n).then(function (tl) {
          if (!tl || selectedPullNumber() !== n) return;
          renderTimeline(state.parsed.get(n));
        });
      }
      if (!entry.aurasLoaded) {
        loadPullAuras(n).then(function (a) {
          if (!a || selectedPullNumber() !== n) return;
          renderAuraList();
          renderAuraTrackers();
        });
      }
    }
    var model = timelineModelFor(data);
    var points = model.points;
    var duration = model.duration;
    var deaths = model.deaths;
    if (!data) data = { players: [], deaths: [], tombstone: true };
    if (!model.contract && !(data.timeline && data.timeline.buckets && data.timeline.buckets.length > 0) && !isGroupView()) {
      if (timelineSubEl) timelineSubEl.textContent = fmtDuration(duration);
      timelineChartEl.appendChild(el("div", "No timeline data for this pull.", "chart-empty"));
      clearHoverReadout();
      renderTimelineExtras(data);
      return;
    }
    var step = model.step || 1;
    var sumDamage = 0, sumHealing = 0, sumTaken = 0;
    for (var pi0 = 0; pi0 < points.length; pi0++) {
      sumDamage += points[pi0].damage;
      sumHealing += points[pi0].healing;
      sumTaken += points[pi0].taken;
    }
    var players = safePlayers(data);
    if (isGroupView() && model.points.length > 0) {
      var pset = new Set();
      var gparsed = selectedParsedForMeters();
      for (var gp = 0; gp < gparsed.length; gp++) {
        var gps = safePlayers(gparsed[gp].data);
        for (var gq = 0; gq < gps.length; gq++) pset.add(gps[gq].name);
      }
      players = Array.from(pset).map(function (nm) { return { name: nm }; });
    }
    if (timelineSubEl) {
      timelineSubEl.textContent =
        fmtDuration(duration) + " · " + fmt(players.length) + " players · " +
        fmtPerSecond(sumDamage, duration) + " DPS avg · " +
        fmtPerSecond(sumHealing, duration) + " HPS avg · " +
        fmt(deaths.length) + (deaths.length === 1 ? " death" : " deaths");
    }
    var zoom = state.timelineUi.zoom;
    var lo = zoom ? zoom[0] : 0;
    var hi = zoom ? zoom[1] : duration;
    if (!(hi > lo)) { lo = 0; hi = Math.max(duration, 1); }
    var span = hi - lo;
    var w = timelineChartEl.clientWidth;
    if (!(w > 220)) w = 720;
    var h = timelineChartEl.clientHeight;
    if (!(h > 120)) h = 230;
    var left = w < 520 ? 78 : 112;
    var right = 14;
    var top = 16;
    var bottom = 24;
    var plotW = Math.max(10, w - left - right);
    var plotH = Math.max(10, h - top - bottom);
    var maxRate = 0;
    var seriesList = ["dps", "hps", "dtps", "bossHeals"];
    for (var s = 0; s < seriesList.length; s++) {
      var key = seriesList[s];
      if (!state.visibility[key]) continue;
      for (var p = 0; p < points.length; p++) {
        if (points[p][key] > maxRate) maxRate = points[p][key];
      }
    }
    var yMax = niceMax(maxRate);
    var xAt = function (seconds) {
      var frac = Math.max(0, Math.min(1, (seconds - lo) / span));
      return left + frac * plotW;
    };
    var yAt = function (value, max) {
      return top + plotH - (max > 0 ? Math.min(1, value / max) : 0) * plotH;
    };

    var svg = svgEl("svg");
    svg.setAttribute("class", "chart-svg");
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");
    svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    svg.setAttribute("role", "img");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-label", "Encounter timeline chart. Hover or use the left and right arrow keys to read per-second values, drag to zoom, and toggle series in the legend above.");

    for (var g = 0; g <= 4; g++) {
      var gy = top + plotH - (g / 4) * plotH;
      var line = svgEl("line");
      line.setAttribute("class", "chart-grid");
      line.setAttribute("x1", String(left));
      line.setAttribute("x2", String(w - right));
      line.setAttribute("y1", gy.toFixed(2));
      line.setAttribute("y2", gy.toFixed(2));
      svg.appendChild(line);
      var lab = svgEl("text");
      lab.setAttribute("class", "chart-axis-text");
      lab.setAttribute("x", String(left - 8));
      lab.setAttribute("y", gy.toFixed(2));
      lab.setAttribute("text-anchor", "end");
      lab.setAttribute("dominant-baseline", "middle");
      lab.textContent = fmtAxis((yMax * g) / 4);
      svg.appendChild(lab);
    }

    if (span > 0) {
      var interval = span > 300 ? 60 : span > 120 ? 30 : span > 30 ? 15 : span > 12 ? 5 : 2;
      var firstTick = Math.ceil(lo / interval) * interval;
      for (var tick = firstTick; tick <= hi + 0.001; tick += interval) {
        var tx = xAt(tick);
        var anchor = "middle";
        if (tx - left < 18) anchor = "start";
        else if (w - right - tx < 18) anchor = "end";
        var xlab = svgEl("text");
        xlab.setAttribute("class", "chart-axis-text");
        xlab.setAttribute("x", tx.toFixed(2));
        xlab.setAttribute("y", String(h - 7));
        xlab.setAttribute("text-anchor", anchor);
        xlab.textContent = fmtClock(tick);
        svg.appendChild(xlab);
      }
    }

    var seriesOrder = ["bossHeals", "dtps", "hps", "dps"];
    for (var si = seriesOrder.length - 1; si >= 0; si--) {
      var seriesKey = seriesOrder[si];
      if (!state.visibility[seriesKey] || points.length === 0) continue;
      var group = svgEl("g");
      group.setAttribute("class", "s-" + seriesKey);
      var lineParts = [];
      var hasPoint = false;
      for (var pi = 0; pi < points.length; pi++) {
        var pt = points[pi];
        if (pt.t + pt.width < lo || pt.t > hi) continue;
        var px = xAt(pt.t);
        var val = seriesKey === "bossHeals" ? pt.bossHeals : pt[seriesKey];
        var py = yAt(val, yMax);
        lineParts.push((hasPoint ? "L" : "M") + px.toFixed(2) + " " + py.toFixed(2));
        hasPoint = true;
      }
      if (!hasPoint) {
        lineParts.push("M" + left.toFixed(2) + " " + (top + plotH).toFixed(2) + " L" + (w - right).toFixed(2) + " " + (top + plotH).toFixed(2));
      }
      var linePath = svgEl("path");
      linePath.setAttribute("class", "series-line");
      linePath.setAttribute("d", lineParts.join(" "));
      group.appendChild(linePath);
      svg.appendChild(group);
    }

    if (state.visibility.bigHit && model.events && model.events.length > 0) {
      for (var bi = 0; bi < model.events.length; bi++) {
        var bev = model.events[bi];
        if (!Array.isArray(bev) || bev[1] !== "bigHit") continue;
        var bx = xAt(nonNeg(bev[0]));
        if (bx < left || bx > w - right) continue;
        var tickMark = svgEl("line");
        tickMark.setAttribute("class", "bighit-tick");
        tickMark.setAttribute("x1", bx.toFixed(2));
        tickMark.setAttribute("x2", bx.toFixed(2));
        tickMark.setAttribute("y1", String(top));
        tickMark.setAttribute("y2", String(top + 8));
        tickMark.setAttribute("stroke", "#ff8038");
        tickMark.setAttribute("stroke-width", "1");
        var tickTitle = svgEl("title");
        tickTitle.textContent = String(bev[2] || "Big hit");
        tickMark.appendChild(tickTitle);
        svg.appendChild(tickMark);
      }
    }

    if (state.visibility.deaths) {
      for (var di = 0; di < deaths.length; di++) {
        var death = deaths[di];
        if (death.t < lo || death.t > hi) continue;
        var dx = xAt(death.t);
        var dline = svgEl("line");
        dline.setAttribute("class", "death-line");
        dline.setAttribute("x1", dx.toFixed(2));
        dline.setAttribute("x2", dx.toFixed(2));
        dline.setAttribute("y1", String(top));
        dline.setAttribute("y2", String(top + plotH));
        svg.appendChild(dline);
        var ddot = svgEl("circle");
        ddot.setAttribute("class", "death-dot");
        ddot.setAttribute("cx", dx.toFixed(2));
        ddot.setAttribute("cy", String(top));
        ddot.setAttribute("r", "3");
        svg.appendChild(ddot);
      }
    }

    var hoverLine = svgEl("line");
    hoverLine.setAttribute("class", "hover-line");
    hoverLine.setAttribute("x1", String(left));
    hoverLine.setAttribute("x2", String(left));
    hoverLine.setAttribute("y1", String(top));
    hoverLine.setAttribute("y2", String(top + plotH));
    hoverLine.setAttribute("visibility", "hidden");
    svg.appendChild(hoverLine);
    var hoverDots = [];
    for (var hk = 0; hk < SERIES_KEYS.length; hk++) {
      var dot = svgEl("circle");
      var dotKey = SERIES_KEYS[hk];
      dot.setAttribute("class", "hover-dot");
      dot.setAttribute("r", "3.2");
      dot.setAttribute("cx", "0");
      dot.setAttribute("cy", "0");
      dot.setAttribute("visibility", "hidden");
      svg.appendChild(dot);
      hoverDots.push({ key: dotKey, dot: dot });
    }

    timelineChartEl.appendChild(svg);
    var chartModel = {
      svg: svg,
      points: points,
      xAt: xAt,
      yAt: yAt,
      yMax: yMax,
      left: left,
      plotW: plotW,
      w: w,
      duration: duration,
      step: step,
      lo: lo,
      span: span,
      hoverLine: hoverLine,
      hoverDots: hoverDots,
      deaths: deaths
    };
    state.chartModel = chartModel;

    function secondsAtClientX(clientX) {
      var rect = svg.getBoundingClientRect();
      if (!(rect.width > 0)) return null;
      var localX = ((clientX - rect.left) / rect.width) * w;
      var frac = Math.max(0, Math.min(1, (localX - left) / plotW));
      return lo + frac * span;
    }
    function indexAtSecond(seconds) {
      if (points.length === 0) return 0;
      var idx = 0;
      for (var i = 0; i < points.length; i++) {
        if (points[i].t <= seconds + 0.0001) idx = i;
        else break;
      }
      return Math.max(0, Math.min(points.length - 1, idx));
    }
    function hoverAtClientX(clientX) {
      var seconds = secondsAtClientX(clientX);
      if (seconds === null) return;
      var idx = indexAtSecond(seconds);
      if (idx !== state.hoverIndex) setHoverIndex(idx);
    }

    svg.addEventListener("pointermove", function (ev) {
      if (dragState && dragState.active) {
        var sec = secondsAtClientX(ev.clientX);
        if (sec !== null) { state.timelineUi.dragEnd = sec; updateZoomBar(); }
      }
      hoverAtClientX(ev.clientX);
    });
    var dragState = null;
    svg.addEventListener("pointerdown", function (ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      var sec = secondsAtClientX(ev.clientX);
      if (sec === null) return;
      dragState = { active: true, startX: ev.clientX, start: sec };
      state.timelineUi.dragStart = sec;
      state.timelineUi.dragEnd = sec;
      hoverAtClientX(ev.clientX);
    });
    svg.addEventListener("pointerup", function (ev) {
      if (!dragState || !dragState.active) return;
      var sec = secondsAtClientX(ev.clientX);
      dragState.active = false;
      if (sec !== null) {
        var a = Math.min(dragState.start, sec);
        var b = Math.max(dragState.start, sec);
        if (b - a >= 2 && Math.abs(ev.clientX - dragState.startX) > 8) {
          state.timelineUi.zoom = [a, b];
          state.timelineUi.dragStart = null;
          state.timelineUi.dragEnd = null;
          renderTimeline(state.parsed.get(selectedPullNumber()));
          return;
        }
        state.timelineUi.clickedSecond = Math.floor(sec);
        state.timelineUi.dragStart = null;
        state.timelineUi.dragEnd = null;
        highlightTimelineLogSecond();
      }
      dragState = null;
    });
    svg.addEventListener("pointerleave", function () {
      if (dragState && dragState.active) return;
      setHoverIndex(-1);
    });
    svg.addEventListener("blur", function () {
      setHoverIndex(-1);
    });
    svg.addEventListener("keydown", function (ev) {
      var current = state.hoverIndex;
      var next = current;
      if (ev.key === "ArrowRight") next = current < 0 ? 0 : Math.min(points.length - 1, current + 1);
      else if (ev.key === "ArrowLeft") next = current < 0 ? 0 : Math.max(0, current - 1);
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = points.length - 1;
      else return;
      ev.preventDefault();
      setHoverIndex(next);
    });
    clearHoverReadout();
    renderTimelineExtras(data);
  }

  // ── Timeline extras: zoom bar, auras, alive, log filters and log ─────────

  function updateZoomBar() {
    if (!zoomBarEl) return;
    var zoom = state.timelineUi.zoom;
    if (!zoom) { zoomBarEl.hidden = true; return; }
    zoomBarEl.hidden = false;
    if (zoomTextEl) zoomTextEl.textContent = "Zoomed: " + fmtClock(zoom[0]) + " – " + fmtClock(zoom[1]) + " (" + Math.round(zoom[1] - zoom[0]) + "s)";
  }

  function currentAuraData() {
    var n = selectedPullNumber();
    if (n !== null) {
      var entry = state.lazy.get(n);
      if (entry && entry.auras) return entry.auras;
    }
    return null;
  }

  function availableAuraNames(data) {
    var ad = currentAuraData();
    if (ad && Array.isArray(ad.available)) return ad.available.filter(function (x) { return typeof x === "string"; });
    if (data) {
      var set = [];
      var seen = new Set();
      var rows = safeBuffs(data);
      for (var i = 0; i < rows.length; i++) {
        if (!seen.has(rows[i][1])) { seen.add(rows[i][1]); set.push(rows[i][1]); }
      }
      set.sort(function (a, b) { return a.localeCompare(b); });
      return set;
    }
    return [];
  }

  function renderAuraList() {
    if (!auraListEl) return;
    var data = state.chartData;
    var names = availableAuraNames(data);
    auraListEl.textContent = "";
    var search = String(state.timelineUi.auraSearch || "").toLowerCase();
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      if (search && name.toLowerCase().indexOf(search) === -1) continue;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "aura-row";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", state.timelineUi.tracked.has(name) ? "true" : "false");
      btn.appendChild(el("span", "", "aura-mark"));
      btn.appendChild(el("span", (state.timelineUi.tracked.has(name) ? "[x] " : "[ ] ") + name));
      (function (nm) {
        btn.addEventListener("click", function () {
          if (state.timelineUi.tracked.has(nm)) state.timelineUi.tracked.delete(nm);
          else state.timelineUi.tracked.add(nm);
          renderAuraList();
          renderAuraTrackers();
          syncAuraToggle();
        });
      })(name);
      auraListEl.appendChild(btn);
    }
    if (auraListEl.childNodes.length === 0) auraListEl.appendChild(el("div", "No matching auras.", "empty"));
  }

  function syncAuraToggle() {
    var btn = document.querySelector("button[data-aura-picker]");
    if (!btn) return;
    var count = state.timelineUi.tracked.size;
    btn.textContent = count > 0 ? "Auras (" + count + ")" : "Auras";
    btn.setAttribute("aria-expanded", auraPickerEl && !auraPickerEl.hidden ? "true" : "false");
    btn.setAttribute("aria-pressed", (count > 0 || (auraPickerEl && !auraPickerEl.hidden)) ? "true" : "false");
  }

  function setLaneAxisClass(container, left) {
    if (!container) return;
    if (left > 0 && left <= 78) container.classList.add("lane-narrow");
    else container.classList.remove("lane-narrow");
  }

  function createLaneGroup(parent, opts) {
    var group = el("div", "", "lane-group aura-lane-group" + (opts.className ? " " + opts.className : ""));
    group.setAttribute("data-lane-group", opts.key || "");
    var head = el("div", "", "aura-lane-head lane-head");
    head.appendChild(el("span", opts.title, "curve-label"));
    if (opts.summary) head.appendChild(el("span", opts.summary, "panel-sub"));
    group.appendChild(head);
    var rows = el("div", "", "lane-rows");
    group.appendChild(rows);
    var readout = null;
    if (opts.readout !== false) {
      readout = el("div", "", "lane-readout");
      readout.setAttribute("role", "status");
      readout.setAttribute("aria-live", "polite");
      readout.hidden = true;
      group.appendChild(readout);
    }
    parent.appendChild(group);
    return { group: group, head: head, readout: readout, rows: rows };
  }

  function setLaneReadout(groupObj, text) {
    if (!groupObj || !groupObj.readout) return;
    if (text) {
      groupObj.readout.textContent = text;
      groupObj.readout.hidden = false;
    } else {
      groupObj.readout.textContent = "";
      groupObj.readout.hidden = true;
    }
  }

  function addLaneRow(lanes, opts) {
    var row = el("div", "", "aura-lane lane-row" + (opts.className ? " " + opts.className : ""));
    var labelNode;
    if (opts.onLabelClick) {
      labelNode = document.createElement("button");
      labelNode.type = "button";
      labelNode.className = "lane-label aura-lane-label " + (opts.cls || "");
      labelNode.title = "Open " + opts.label + " details";
      var unitName = opts.countUnit || "use";
      labelNode.setAttribute("aria-label", "Open " + opts.label + " details" + (opts.count !== undefined && opts.count !== null ? ", " + opts.count + " " + unitName + (opts.count === 1 ? "" : "s") : ""));
      labelNode.addEventListener("click", opts.onLabelClick);
    } else {
      labelNode = document.createElement("span");
      labelNode.className = "lane-label aura-lane-label " + (opts.cls || "");
    }
    labelNode.appendChild(el("span", opts.label, "lane-name"));
    if (opts.count !== undefined && opts.count !== null) labelNode.appendChild(el("span", String(opts.count), "lane-count"));
    row.appendChild(labelNode);
    var plot = el("div", "", "lane-plot" + (opts.plotClass ? " " + opts.plotClass : ""));
    row.appendChild(plot);
    row.appendChild(el("span", "", "lane-right"));
    lanes.rows.appendChild(row);
    var svg = svgEl("svg");
    svg.setAttribute("class", "lane-plot-svg aura-lane-svg" + (opts.svgClass ? " " + opts.svgClass : ""));
    svg.setAttribute("viewBox", "0 0 1000 20");
    svg.setAttribute("preserveAspectRatio", "none");
    if (!opts.interactive) svg.setAttribute("aria-hidden", "true");
    plot.appendChild(svg);
    return { row: row, label: labelNode, plot: plot, svg: svg };
  }

  function laneXPercent(seconds, lo, span) {
    if (!(span > 0)) return 0;
    var frac = (seconds - lo) / span;
    if (frac < 0) frac = 0;
    if (frac > 1) frac = 1;
    return frac * 1000;
  }

  function buildDispelData(parsed, fallbackEvents) {
    var events = [];
    var boundaries = [];
    var fights = [];
    var offset = 0;
    for (var pi = 0; pi < parsed.length; pi++) {
      var p = parsed[pi];
      var dur = durationOf(p.data);
      var fight = { pull: p.n, start: offset, end: offset + dur, duration: dur, name: cleanStr(p.data && p.data.encounter ? p.data.encounter.name : "") };
      fights.push(fight);
      if (offset > 0) boundaries.push(offset);
      var evs = safeTimedEvents(p.data, "dispels");
      for (var ei = 0; ei < evs.length; ei++) {
        var ev = evs[ei];
        events.push({
          t: offset + nonNeg(ev[0]),
          localT: nonNeg(ev[0]),
          caster: cleanStr(ev[1]),
          target: cleanStr(ev[2]),
          spell: cleanStr(ev[3]),
          pull: p.n
        });
      }
      offset += dur;
    }
    // Fallback for older mocks that only provide labelled timeline events.
    if (events.length === 0 && parsed.length === 1 && Array.isArray(fallbackEvents)) {
      for (var fi = 0; fi < fallbackEvents.length; fi++) {
        var fe = fallbackEvents[fi];
        if (!Array.isArray(fe) || fe[1] !== "dispel") continue;
        var txt = cleanStr(fe[2]);
        var match = /^(.*?) dispels (.*) on (.*)$/.exec(txt);
        if (!match) continue;
        events.push({
          t: nonNeg(fe[0]), localT: nonNeg(fe[0]),
          caster: match[1], spell: match[2], target: match[3], pull: parsed[0].n
        });
      }
    }
    events.sort(function (a, b) { return a.t - b.t || (a.caster < b.caster ? -1 : a.caster > b.caster ? 1 : 0); });
    var byCaster = new Map();
    for (var e2 = 0; e2 < events.length; e2++) {
      var ce = events[e2];
      if (!ce.caster) continue;
      if (!byCaster.has(ce.caster)) byCaster.set(ce.caster, []);
      byCaster.get(ce.caster).push(ce);
    }
    var lanes = [];
    byCaster.forEach(function (list, caster) {
      lanes.push({ caster: caster, count: list.length, events: list });
    });
    lanes.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      return a.caster < b.caster ? -1 : a.caster > b.caster ? 1 : 0;
    });
    return { events: events, lanes: lanes, total: events.length, duration: offset, boundaries: boundaries, fights: fights, combined: parsed.length > 1 };
  }

  function dispelEventText(ev, combined) {
    var text = fmtClock(ev.t) + " · " + ev.caster + " dispels " + (ev.spell || "an effect") + " on " + ev.target;
    if (combined && ev.pull !== null && ev.pull !== undefined) text = pullRefLabel(ev.pull) + " · " + text;
    return text;
  }

  function renderAuraTrackers() {
    if (!timelineTrackersEl) return;
    timelineTrackersEl.textContent = "";
    var ad = currentAuraData();
    var tracked = Array.from(state.timelineUi.tracked);
    var model = state.chartModel;
    var duration = model ? model.duration : 0;
    var zoom = state.timelineUi.zoom;
    var lo = zoom ? zoom[0] : 0;
    var span = zoom ? zoom[1] - zoom[0] : Math.max(duration, 1);
    setLaneAxisClass(timelineTrackersEl, model ? model.left : 112);
    if (tracked.length > 0) {
      var colors = ["#b58cff", "#ff8c8c", "#8ce6ff", "#ffd159", "#8cffa6", "#ff8cd1"];
      var intervalsByName = new Map();
      if (ad && Array.isArray(ad.intervals)) {
        for (var i = 0; i < ad.intervals.length; i++) {
          var it = ad.intervals[i];
          if (Array.isArray(it) && typeof it[0] === "string" && Array.isArray(it[1])) intervalsByName.set(it[0], it[1]);
        }
      }
      var auraGroup = createLaneGroup(timelineTrackersEl, { key: "auras", title: "AURAS", summary: tracked.length + " tracked", readout: false });
      for (var t = 0; t < tracked.length; t++) {
        var name = tracked[t];
        var color = colors[t % colors.length];
        var intervals = intervalsByName.get(name);
        var lanes = [];
        if (Array.isArray(intervals)) {
          var byPlayer = new Map();
          for (var k = 0; k < intervals.length; k++) {
            var iv = intervals[k];
            if (!Array.isArray(iv) || typeof iv[0] !== "string") continue;
            if (!byPlayer.has(iv[0])) byPlayer.set(iv[0], []);
            byPlayer.get(iv[0]).push([nonNeg(iv[1]), nonNeg(iv[2])]);
          }
          lanes = Array.from(byPlayer.entries()).slice(0, 12);
        }
        var nameHead = el("div", "", "aura-lane-head aura-name-head");
        nameHead.appendChild(el("span", name));
        nameHead.appendChild(el("span", intervals ? "aura" : "partial", "panel-sub"));
        auraGroup.rows.appendChild(nameHead);
        if (lanes.length === 0) {
          var emptyRow = el("div", "", "lane-row aura-lane");
          emptyRow.appendChild(el("span", "No intervals recorded for this aura in the available log window", "aura-lane-label lane-label lane-empty"));
          emptyRow.appendChild(el("span", "", "lane-plot"));
          emptyRow.appendChild(el("span", "", "lane-right"));
          auraGroup.rows.appendChild(emptyRow);
        } else {
          for (var l = 0; l < lanes.length; l++) {
            var laneRow = addLaneRow(auraGroup, { label: lanes[l][0], cls: classCss(state.classes.get(lanes[l][0]) || ""), count: null, plotClass: "aura-plot" });
            for (var iv2 = 0; iv2 < lanes[l][1].length; iv2++) {
              var pair = lanes[l][1][iv2];
              var start = Math.max(lo, pair[0]);
              var end = Math.min(lo + span, pair[1]);
              if (end <= start) continue;
              var arect = svgEl("rect");
              arect.setAttribute("class", "aura-lane-bar");
              arect.setAttribute("x", laneXPercent(start, lo, span).toFixed(2));
              arect.setAttribute("width", Math.max(0.4, ((end - start) / span) * 1000).toFixed(2));
              arect.setAttribute("y", "3");
              arect.setAttribute("height", "14");
              arect.setAttribute("fill", color);
              arect.setAttribute("fill-opacity", "0.85");
              var atitle = svgEl("title");
              atitle.textContent = lanes[l][0] + ": " + fmtClock(pair[0]) + "–" + fmtClock(pair[1]);
              arect.appendChild(atitle);
              laneRow.svg.appendChild(arect);
            }
          }
        }
      }
    }
    if (state.visibility.alive && model && model.points.length > 0) {
      var aliveGroup = createLaneGroup(timelineTrackersEl, { key: "alive", title: "ALIVE", summary: "max", readout: false });
      var maxAlive = 1;
      for (var ai = 0; ai < model.points.length; ai++) if (model.points[ai].alive > maxAlive) maxAlive = model.points[ai].alive;
      aliveGroup.head.lastChild.textContent = maxAlive + " max";
      var aliveRow = el("div", "", "lane-row alive-row");
      aliveRow.appendChild(el("span", "", "lane-label aura-lane-label"));
      var achart = el("div", "", "alive-chart s-alive lane-plot");
      achart.removeAttribute("style");
      aliveRow.appendChild(achart);
      aliveRow.appendChild(el("span", "", "lane-right"));
      aliveGroup.rows.appendChild(aliveRow);
      drawAliveChart(achart, model);
    }
    if (state.visibility.dispels && model) {
      var timelinePull = selectedPullNumber();
      var parsedForTimeline = timelinePull !== null
        ? (state.chartData ? [{ n: timelinePull, data: state.chartData }] : [])
        : selectedParsedForMeters();
      var dispelData = buildDispelData(parsedForTimeline, timelinePull !== null ? model.events : null);
      if (dispelData.total > 0) {
        var dispelSummary = dispelData.total + " total" + (dispelData.combined ? " · " + dispelData.fights.length + " fights" : "");
        var dispelGroup = createLaneGroup(timelineTrackersEl, {
          key: "dispels",
          title: "DISPEL ACTIVITY",
          summary: dispelSummary,
          className: "dispel-lane-group",
          readout: true
        });
        dispelGroup.group.setAttribute("data-dispel-total", String(dispelData.total));
        dispelGroup.group.setAttribute("data-dispel-lanes", String(dispelData.lanes.length));
        var dispelScope = (timelinePull !== null) ? "pull" : "combined";
        for (var dl = 0; dl < dispelData.lanes.length; dl++) {
          var lane = dispelData.lanes[dl];
          var laneCls = classCss(state.classes.get(lane.caster) || "");
          var laneRow = (function (laneItem, cls, scope) {
            return addLaneRow(dispelGroup, {
              label: laneItem.caster,
              count: laneItem.count,
              countUnit: "dispel",
              cls: cls,
              plotClass: "dispel-plot",
              svgClass: "dispel-lane-svg",
              interactive: true,
              className: "dispel-lane-row",
              onLabelClick: function () { openDetail(laneItem.caster, false, scope, "dispels"); }
            });
          })(lane, laneCls, dispelScope);
          laneRow.row.setAttribute("data-caster", lane.caster);
          laneRow.row.setAttribute("data-count", String(lane.count));
          var markClass = "lane-mark dispel-mark " + laneCls;
          for (var b = 0; b < dispelData.boundaries.length; b++) {
            var bsec = dispelData.boundaries[b];
            if (bsec < lo || bsec > lo + span) continue;
            var bline = svgEl("line");
            bline.setAttribute("class", "lane-boundary");
            bline.setAttribute("x1", laneXPercent(bsec, lo, span).toFixed(2));
            bline.setAttribute("x2", laneXPercent(bsec, lo, span).toFixed(2));
            bline.setAttribute("y1", "0");
            bline.setAttribute("y2", "20");
            laneRow.svg.appendChild(bline);
          }
          for (var me = 0; me < lane.events.length; me++) {
            var dev = lane.events[me];
            if (dev.t < lo || dev.t > lo + span) continue;
            var dx = laneXPercent(dev.t, lo, span);
            var mark = svgEl("rect");
            mark.setAttribute("class", markClass);
            mark.setAttribute("x", (dx - 4).toFixed(2));
            mark.setAttribute("y", "4");
            mark.setAttribute("width", "8");
            mark.setAttribute("height", "12");
            mark.setAttribute("rx", "1");
            mark.setAttribute("tabindex", "0");
            mark.setAttribute("role", "img");
            mark.setAttribute("data-time", dev.t.toFixed(3));
            mark.setAttribute("data-caster", dev.caster);
            mark.setAttribute("data-spell", dev.spell);
            mark.setAttribute("data-target", dev.target);
            if (dev.pull !== null && dev.pull !== undefined) mark.setAttribute("data-pull", String(dev.pull));
            var markText = dispelEventText(dev, dispelData.combined);
            mark.setAttribute("aria-label", markText);
            var mtitle = svgEl("title");
            mtitle.textContent = markText;
            mark.appendChild(mtitle);
            (function (text) {
              var hovered = false, focused = false;
              function sync() { setLaneReadout(dispelGroup, hovered || focused ? text : ""); }
              mark.addEventListener("pointerenter", function () { hovered = true; sync(); });
              mark.addEventListener("pointerleave", function () { hovered = false; sync(); });
              mark.addEventListener("focus", function () { focused = true; sync(); });
              mark.addEventListener("blur", function () { focused = false; sync(); });
            })(markText);
            laneRow.svg.appendChild(mark);
          }
        }
      }
    }
  }

  function drawAliveChart(container, model) {
    var pts = model.points;
    var w = container.clientWidth || 720;
    var h = 40;
    var maxAlive = 1;
    for (var i = 0; i < pts.length; i++) if (pts[i].alive > maxAlive) maxAlive = pts[i].alive;
    var svg = svgEl("svg");
    svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Players alive over time, maximum " + maxAlive);
    var base = svgEl("line");
    base.setAttribute("class", "chart-grid");
    base.setAttribute("x1", "0"); base.setAttribute("x2", String(w));
    base.setAttribute("y1", String(h - 1)); base.setAttribute("y2", String(h - 1));
    svg.appendChild(base);
    var d = "";
    var started = false;
    for (var p = 0; p < pts.length; p++) {
      var x = ((pts[p].t - model.lo) / model.span) * w;
      if (x < 0 || x > w) continue;
      var y = 2 + (1 - Math.min(1, pts[p].alive / maxAlive)) * (h - 5);
      d += (started ? " L" : "M") + x.toFixed(1) + " " + y.toFixed(1);
      started = true;
    }
    var path = svgEl("path");
    path.setAttribute("class", "series-line");
    path.setAttribute("d", d || "M0 " + (h - 1));
    svg.appendChild(path);
    container.appendChild(svg);
  }

  function renderTimelineExtras(data) {
    updateZoomBar();
    if (timelinePartialEl) {
      var partialNote = "";
      if (data && data.partial && typeof data.partial.timelineAuras === "string") partialNote = data.partial.timelineAuras;
      var ad = currentAuraData();
      if (!partialNote && ad && typeof ad.partial === "string") partialNote = ad.partial;
      if (partialNote) { timelinePartialEl.textContent = "Partial data: " + partialNote; timelinePartialEl.hidden = false; }
      else { timelinePartialEl.hidden = true; timelinePartialEl.textContent = ""; }
    }
    renderAuraTrackers();
    renderTimelineFilterBar();
    renderTimelineLog();
  }

  function timelinePlayers(data) {
    var names = [];
    var seen = new Set();
    var players = safePlayers(data);
    for (var i = 0; i < players.length; i++) {
      if (!seen.has(players[i].name)) { seen.add(players[i].name); names.push(players[i].name); }
    }
    names.sort(function (a, b) { return a.localeCompare(b); });
    return names;
  }

  function renderTimelineFilterBar() {
    if (!timelineFiltersEl) return;
    timelineFiltersEl.textContent = "";
    var ui = state.timelineUi;
    var modes = [["all", "All Events"], ["key", "Key Events"], ["death", "Death Log"]];
    for (var i = 0; i < modes.length; i++) {
      (function (key, label) {
        var btn = el("button", label, "filter-btn");
        btn.type = "button";
        btn.setAttribute("aria-pressed", ui.logMode === key ? "true" : "false");
        btn.addEventListener("click", function () {
          ui.logMode = key; ui.logOffset = 0; ui.logSignature = ""; renderTimelineFilterBar(); renderTimelineLog();
        });
        timelineFiltersEl.appendChild(btn);
      })(modes[i][0], modes[i][1]);
    }
    if (ui.logMode === "death") {
      var windows = [10, 15, 20, 30];
      for (var w = 0; w < windows.length; w++) {
        (function (sec) {
          var btn = el("button", sec + "s", "filter-btn" + (sec === 10 ? " wipe" : ""));
          btn.type = "button";
          btn.setAttribute("aria-pressed", String(sec === (ui.deathWindow || 10)));
          btn.addEventListener("click", function () { ui.deathWindow = sec; ui.logSignature = ""; renderTimelineFilterBar(); renderTimelineLog(); });
          timelineFiltersEl.appendChild(btn);
        })(windows[w]);
      }
    }
    var types = [["damage", "Dmg"], ["healing", "Heal"], ["death", "Death"], ["dispel", "Dispel"], ["interrupt", "Intr"]];
    for (var t = 0; t < types.length; t++) {
      (function (key, label) {
        if (ui.logMode === "death" && key === "damage") { /* still filterable */ }
        var btn = el("button", label, "filter-btn" + (key === "death" ? " wipe" : ""));
        btn.type = "button";
        btn.setAttribute("aria-pressed", ui.logTypes[key] ? "true" : "false");
        btn.addEventListener("click", function () {
          ui.logTypes[key] = !ui.logTypes[key]; ui.logSignature = ""; renderTimelineFilterBar(); renderTimelineLog();
        });
        timelineFiltersEl.appendChild(btn);
      })(types[t][0], types[t][1]);
    }
    var names = timelinePlayers(state.chartData);
    makePlayerPicker(timelineFiltersEl, names, ui.logPlayer, "Filter event log by player", function (picked) {
      ui.logPlayer = picked || "all"; ui.logSignature = ""; renderTimelineFilterBar(); renderTimelineLog();
    });
    var copyBtn = el("button", "Copy", "filter-btn");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", function () {
      var rows = state.timelineUi.logRows;
      if (!rows.length) { setTimelineCopyFeedback("Nothing to copy"); return; }
      var text = rows.map(function (r) { return r.time + "  " + r.label; }).join("\n");
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { setTimelineCopyFeedback("Copied"); }, function () { setTimelineCopyFeedback("Copy failed"); });
      } else setTimelineCopyFeedback("Copy failed");
    });
    timelineFiltersEl.appendChild(copyBtn);
    if (state.timelineUi.copyFeedback) timelineFiltersEl.appendChild(el("span", state.timelineUi.copyFeedback, "panel-sub"));
  }

  function setTimelineCopyFeedback(text) {
    state.timelineUi.copyFeedback = text;
    setTimeout(function () { state.timelineUi.copyFeedback = ""; if (selectedPullNumber() !== null) renderTimelineFilterBar(); }, 2500);
  }

  function legacyEventRows(data) {
    var out = [];
    if (!data) return out;
    var deaths = safeDeaths(data);
    for (var d = 0; d < deaths.length; d++) {
      out.push({ t: deaths[d].t, type: "death", label: deaths[d].player + " died" + (deaths[d].killer ? " (killed by " + deaths[d].killer + ")" : ""), raw: { type: "death", player: deaths[d].player, killer: deaths[d].killer } });
    }
    var ints = safeTimedEvents(data, "interrupts");
    for (var i = 0; i < ints.length; i++) out.push({ t: nonNeg(ints[i][0]), type: "interrupt", label: ints[i][1] + " interrupts " + ints[i][2] + " with " + ints[i][3], raw: { type: "interrupt", source: ints[i][1], target: ints[i][2], spell: ints[i][3] } });
    var disps = safeTimedEvents(data, "dispels");
    for (var j = 0; j < disps.length; j++) out.push({ t: nonNeg(disps[j][0]), type: "dispel", label: disps[j][1] + " dispels " + disps[j][3] + " on " + disps[j][2], raw: { type: "dispel", source: disps[j][1], target: disps[j][2], spell: disps[j][3] } });
    var res = safeTimedEvents(data, "resurrects");
    for (var k = 0; k < res.length; k++) out.push({ t: nonNeg(res[k][0]), type: "resurrect", label: res[k][1] + " resurrects " + res[k][2], raw: { type: "resurrect", source: res[k][1], target: res[k][2] } });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }

  function eventRowFromContract(ev) {
    return { t: nonNeg(ev.t), type: cleanStr(ev.type), label: eventLabel(ev), raw: ev };
  }

  function filterEventRows(rows, ui, mode) {
    var out = [];
    var typeKeyMap = { damage: "damage", healing: "healing", death: "death", dispel: "dispel", dispels: "dispel", interrupt: "interrupt", resurrect: "resurrect" };
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var tk = typeKeyMap[r.type];
      if (tk && ui.logTypes[tk] === false) continue;
      if (mode === "key" && !(r.type === "death" || r.type === "dispel" || r.type === "interrupt" || r.type === "resurrect")) continue;
      if (ui.logPlayer !== "all") {
        var ev = r.raw || {};
        var names = [ev.source, ev.target, ev.player];
        if (names.indexOf(ui.logPlayer) === -1) continue;
      }
      out.push(r);
    }
    return out;
  }

  function renderTimelineLog() {
    if (!timelineLogEl) return;
    var ui = state.timelineUi;
    timelineLogEl.textContent = "";
    var n = selectedPullNumber();
    if (n === null) {
      timelineLogEl.appendChild(el("div", "Select a single pull to browse its event log.", "log-empty"));
      return;
    }
    var data = state.parsed.get(n);
    if (!data) return;
    var query = buildEventQuery(ui.logMode === "death" ? "all" : ui.logMode, ui.logTypes, ui.logPlayer, 100, 0);
    if (ui.logMode === "death") {
      var dquery = "window=" + (ui.deathWindow || 10) + "&limit=50" + (ui.logPlayer !== "all" ? "&player=" + encodeURIComponent(ui.logPlayer) : "");
      var sigD = n + "|death|" + dquery + "|" + data.etag;
      if (ui.logSignature !== sigD) {
        ui.logSignature = sigD;
        ui.logRows = [];
        loadPullDeaths(n, dquery).then(function (res) {
          if (ui.logSignature !== sigD) return;
          if (!res || !Array.isArray(res.deaths)) { ui.logRows = buildFallbackDeathRows(data, ui); }
          else {
            var rows = [];
            for (var di = 0; di < res.deaths.length; di++) {
              var dd = res.deaths[di];
              rows.push({ t: nonNeg(dd.t), type: "death_header", label: (dd.player || "Unknown") + " died" + (dd.killer ? " (killed by " + dd.killer + ")" : ""), header: true });
              var evs = Array.isArray(dd.events) ? dd.events : [];
              for (var ei = 0; ei < evs.length; ei++) {
                var er = eventRowFromContract(evs[ei]);
                if (er.type === "death") continue;
                rows.push(er);
              }
            }
            ui.logRows = rows;
          }
          renderTimelineLog();
        });
      }
      renderLogRows(timelineLogEl, ui.logRows);
      return;
    }
    var sig = n + "|" + ui.logMode + "|" + query + "|" + (data.etag || "");
    if (ui.logSignature === sig && ui.logRows.length > 0) { renderLogRows(timelineLogEl, ui.logRows); return; }
    if (ui.logSignature !== sig) {
      ui.logSignature = sig;
      ui.logRows = [];
      loadPullEvents(n, query).then(function (res) {
        if (ui.logSignature !== sig) return;
        if (!res || !Array.isArray(res.events)) {
          var legacy = legacyEventRows(data);
          state.timelineUi.logRows = filterEventRows(legacy, state.timelineUi, state.timelineUi.logMode);
        } else {
          state.timelineUi.logRows = res.events.map(eventRowFromContract);
        }
        renderTimelineLog();
      });
    }
    // Immediate fallback rows while the lazy endpoint is loading
    if (ui.logRows.length === 0) {
      var legacyRows = filterEventRows(legacyEventRows(data), ui, ui.logMode);
      renderLogRows(timelineLogEl, legacyRows);
    } else {
      renderLogRows(timelineLogEl, ui.logRows);
    }
  }

  function buildFallbackDeathRows(data, ui) {
    var rows = [];
    var deaths = safeDeaths(data);
    for (var i = 0; i < deaths.length; i++) {
      var d = deaths[i];
      if (ui.logPlayer !== "all" && d.player !== ui.logPlayer) continue;
      rows.push({ t: d.t, type: "death_header", label: d.player + " died" + (d.killer ? " (killed by " + d.killer + ")" : ""), header: true });
      for (var r = 0; r < d.recap.length; r++) {
        var ev = d.recap[r];
        rows.push({ t: nonNeg(ev[0]), type: ev[1] ? "healing" : "damage", label: (ev[1] ? "Heal: " : "Damage: ") + ev[2] + " " + ev[3] + " for " + fmt(ev[4]), raw: { source: ev[2], spell: ev[3], type: ev[1] ? "healing" : "damage" } });
      }
    }
    return rows;
  }

  function buildEventQuery(mode, types, player, limit, offset) {
    var parts = [];
    if (mode && mode !== "all") parts.push("mode=" + encodeURIComponent(mode));
    var typeNames = [];
    var map = [["damage", "damage"], ["healing", "healing"], ["death", "death"], ["dispel", "dispel"], ["interrupt", "interrupt"]];
    for (var i = 0; i < map.length; i++) {
      if (types && types[map[i][0]] === false) continue;
      if (types && types[map[i][0]] === undefined) continue;
      typeNames.push(map[i][1]);
    }
    if (types && typeNames.length > 0 && typeNames.length < 5) parts.push("type=" + encodeURIComponent(typeNames.join(",")));
    if (player && player !== "all") parts.push("player=" + encodeURIComponent(player));
    if (limit) parts.push("limit=" + limit);
    if (offset) parts.push("offset=" + offset);
    return parts.join("&");
  }

  function renderLogRows(container, rows) {
    container.textContent = "";
    if (!rows || rows.length === 0) {
      container.appendChild(el("div", "No events matching filters.", "log-empty"));
      return;
    }
    var head = el("div", "", "log-head-row");
    head.appendChild(el("span", "TIME", "log-time"));
    head.appendChild(el("span", "EVENT"));
    container.appendChild(head);
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var row = el("div", "", "log-row");
      row.setAttribute("data-second", String(Math.floor(r.t)));
      if (state.timelineUi.clickedSecond !== null && Math.floor(r.t) === state.timelineUi.clickedSecond) row.setAttribute("aria-current", "true");
      row.appendChild(el("span", fmtClock(r.t), "log-time"));
      var label = el("span", r.label, "log-label" + (r.type === "death" || r.type === "death_header" ? " death" : r.type === "healing" ? " healing" : r.type === "interrupt" ? " interrupt" : r.type === "dispel" ? " dispel" : r.type === "resurrect" ? " resurrect" : r.type === "aura_gain" ? " aura_gain" : r.type === "aura_fade" ? " aura_fade" : ""));
      if (r.type === "death_header") { row.className += " log-death-row"; label.className = "log-label death"; }
      row.appendChild(label);
      container.appendChild(row);
    }
  }

  function highlightTimelineLogSecond() {
    if (!timelineLogEl) return;
    var sec = state.timelineUi.clickedSecond;
    var rows = timelineLogEl.querySelectorAll(".log-row");
    var firstMatch = null;
    for (var i = 0; i < rows.length; i++) {
      var s = Number(rows[i].getAttribute("data-second"));
      if (s === sec) {
        rows[i].setAttribute("aria-current", "true");
        if (!firstMatch) firstMatch = rows[i];
      } else rows[i].removeAttribute("aria-current");
    }
    if (firstMatch && firstMatch.scrollIntoView) {
      try { firstMatch.scrollIntoView({ block: "nearest" }); } catch (e) { /* ignore */ }
    }
  }

  // ── Overview timeline ───────────────────────────────────────────────────

  var OVERVIEW_DRAW_BUDGET = 1600;
  var OVERVIEW_READOUT_IDLE = "Hover or focus the chart to read rates by fight. Activate a pull band to open that pull.";
  var OVERVIEW_BOSS_MIN_WIDTH = 64;
  var OVERVIEW_TRASH_MIN_WIDTH = 40;

  function overviewTimelineHasTrash() {
    return state.overviewVisibility.trash && state.trash.length > 0;
  }

  function overviewTimelineIds() {
    if (!state.overviewVisibility.trash || state.trash.length === 0) return state.pulls.slice();
    var trashIds = [];
    for (var i = 0; i < state.trash.length; i++) trashIds.push(-state.trash[i]);
    return mergeBossAndTrashIds(state.pulls, trashIds);
  }

  function overviewTimelineCopy() {
    if (overviewTimelineHasTrash()) {
      return {
        note: "Rates are per pull or stretch · hover or use arrow keys",
        caption: "Boss fights and trash stretches, time between them is not shown",
        idle: "Hover or focus the chart to read rates by pull or stretch. Activate a band to open that pull or trash stretch.",
        aria: "Raid timeline chart. Boss fights and trash stretches are laid end to end with time between them removed. Hover or use the left and right arrow keys to read rates by pull or stretch, and activate a band to open that pull or trash stretch."
      };
    }
    return {
      note: "Rates are per pull · hover or use arrow keys",
      caption: "Boss fights only, time between pulls is not shown",
      idle: OVERVIEW_READOUT_IDLE,
      aria: "Raid timeline chart. Boss fights are laid end to end with time between pulls removed. Hover or use the left and right arrow keys to read rates by fight, and activate a pull band to open it."
    };
  }

  function updateOverviewTimelineCopy() {
    var copy = overviewTimelineCopy();
    if (overviewTimelineNoteEl) overviewTimelineNoteEl.textContent = copy.note;
    if (overviewTimelineCaptionEl) overviewTimelineCaptionEl.textContent = copy.caption;
    if (overviewTimelineReadoutEl && overviewTimelineReadoutEl.className.indexOf("idle") !== -1) {
      overviewTimelineReadoutEl.textContent = copy.idle;
    }
    return copy;
  }

  function overviewTruncate(text, maxChars) {
    var chars = Array.from(text);
    if (maxChars < 2) return "";
    if (chars.length <= maxChars) return text;
    if (maxChars === 2) return chars[0] + "…";
    return chars.slice(0, maxChars - 1).join("") + "…";
  }

  function overviewAllocateWidths(segments, plotW) {
    var n = segments.length;
    var widths = new Array(n).fill(0);
    if (n === 0) return widths;
    var minPx = Math.min(44, Math.max(9, plotW / Math.max(1, n * 2.0)));
    if (minPx > plotW / n) minPx = plotW / n;
    var pending = [];
    var used = 0;
    for (var i = 0; i < n; i++) {
      if (segments[i].kind === "fight" && segments[i].duration > 0) {
        pending.push(i);
      } else {
        widths[i] = minPx;
        used += minPx;
      }
    }
    if (pending.length === 0) {
      var eq = plotW / n;
      for (var e = 0; e < n; e++) widths[e] = eq;
      return widths;
    }
    var remaining = plotW - used;
    if (!(remaining > 0)) remaining = 0;
    while (pending.length > 0) {
      var totalDur = 0;
      for (var p = 0; p < pending.length; p++) totalDur += segments[pending[p]].duration;
      if (!(totalDur > 0)) {
        var share0 = remaining / pending.length;
        for (var q = 0; q < pending.length; q++) widths[pending[q]] = share0;
        return widths;
      }
      var small = [];
      for (var r = 0; r < pending.length; r++) {
        var idx = pending[r];
        var raw = (segments[idx].duration / totalDur) * remaining;
        if (raw < minPx) small.push(idx);
      }
      if (small.length === 0) {
        for (var t = 0; t < pending.length; t++) {
          var ti = pending[t];
          widths[ti] = (segments[ti].duration / totalDur) * remaining;
        }
        return widths;
      }
      if (remaining < minPx * small.length) {
        var fallback = remaining / pending.length;
        for (var f = 0; f < pending.length; f++) widths[pending[f]] = fallback;
        return widths;
      }
      for (var si = 0; si < small.length; si++) {
        widths[small[si]] = minPx;
        remaining -= minPx;
      }
      var nextPending = [];
      for (var pi = 0; pi < pending.length; pi++) {
        if (small.indexOf(pending[pi]) === -1) nextPending.push(pending[pi]);
      }
      pending = nextPending;
      if (pending.length === 0) return widths;
    }
    return widths;
  }

  function overviewTimelineMinWidth(segment) {
    return segment.trash ? OVERVIEW_TRASH_MIN_WIDTH : OVERVIEW_BOSS_MIN_WIDTH;
  }

  function overviewAllocateWidthsWithMin(segments, plotW) {
    var n = segments.length;
    var widths = new Array(n).fill(0);
    if (n === 0) return widths;
    var pending = [];
    var used = 0;
    for (var i = 0; i < n; i++) {
      if ((segments[i].layoutDuration || 0) > 0) pending.push(i);
      else { widths[i] = overviewTimelineMinWidth(segments[i]); used += widths[i]; }
    }
    var remaining = Math.max(0, plotW - used);
    while (pending.length > 0) {
      var totalDur = 0;
      for (var p = 0; p < pending.length; p++) totalDur += segments[pending[p]].layoutDuration || 0;
      if (!(totalDur > 0)) break;
      var small = [];
      for (var r = 0; r < pending.length; r++) {
        var idx = pending[r];
        var raw = ((segments[idx].layoutDuration || 0) / totalDur) * remaining;
        if (raw < overviewTimelineMinWidth(segments[idx])) small.push(idx);
      }
      if (small.length === 0) {
        for (var t = 0; t < pending.length; t++) {
          var ti = pending[t];
          widths[ti] = ((segments[ti].layoutDuration || 0) / totalDur) * remaining;
        }
        pending = [];
        break;
      }
      for (var si = 0; si < small.length; si++) {
        var sidx = small[si];
        widths[sidx] = overviewTimelineMinWidth(segments[sidx]);
        remaining -= widths[sidx];
      }
      var next = [];
      for (var pi = 0; pi < pending.length; pi++) {
        if (small.indexOf(pending[pi]) === -1) next.push(pending[pi]);
      }
      pending = next;
      if (remaining <= 0) {
        for (var q = 0; q < pending.length; q++) widths[pending[q]] = overviewTimelineMinWidth(segments[pending[q]]);
        pending = [];
      }
    }
    var total = 0;
    for (var w = 0; w < n; w++) total += widths[w];
    var leftover = plotW - total;
    if (leftover > 0.001) {
      var totalLayout = 0;
      for (var ld = 0; ld < n; ld++) totalLayout += segments[ld].layoutDuration || 0;
      for (var lw = 0; lw < n; lw++) {
        if (totalLayout > 0) widths[lw] += ((segments[lw].layoutDuration || 0) / totalLayout) * leftover;
        else widths[lw] += leftover / n;
      }
    }
    return widths;
  }

  function overviewReduceSeries(points, key, targetN) {
    if (points.length <= targetN) {
      var all = [];
      for (var i = 0; i < points.length; i++) {
        all.push({ t: points[i].t, width: points[i].width, value: points[i][key] });
      }
      return all;
    }
    var out = [];
    var groupSize = Math.ceil(points.length / targetN);
    for (var start = 0; start < points.length; start += groupSize) {
      var end = Math.min(points.length, start + groupSize);
      var best = start;
      for (var j = start + 1; j < end; j++) {
        if (points[j][key] > points[best][key]) best = j;
      }
      out.push({ t: points[best].t, width: points[best].width, value: points[best][key] });
      if (end === points.length && best !== end - 1) {
        out.push({ t: points[end - 1].t, width: points[end - 1].width, value: points[end - 1][key] });
      }
    }
    return out;
  }

  function overviewTimelineCaptionIdle() {
    var copy = overviewTimelineCopy();
    overviewTimelineReadoutEl.textContent = copy.idle;
    overviewTimelineReadoutEl.className = "readout idle";
  }

  function overviewClearHoverVisuals(model) {
    if (!model) return;
    if (model.hoverLine) model.hoverLine.setAttribute("visibility", "hidden");
    if (model.hoverDots) {
      for (var i = 0; i < model.hoverDots.length; i++) model.hoverDots[i].dot.setAttribute("visibility", "hidden");
    }
  }

  function overviewFindSegment(model, pull) {
    if (!model) return -1;
    for (var i = 0; i < model.segments.length; i++) {
      if (model.segments[i].pull === pull) return i;
    }
    return -1;
  }

  function updateOverviewHover() {
    var model = state.overviewChartModel;
    if (!model) {
      overviewTimelineCaptionIdle();
      return;
    }
    var hover = state.overviewHover;
    if (!hover) {
      overviewClearHoverVisuals(model);
      overviewTimelineCaptionIdle();
      return;
    }
    var si = overviewFindSegment(model, hover.pull);
    if (si < 0 || model.segments[si].points.length === 0) {
      state.overviewHover = null;
      overviewClearHoverVisuals(model);
      overviewTimelineCaptionIdle();
      return;
    }
    var seg = model.segments[si];
    var idx = Math.max(0, Math.min(seg.points.length - 1, hover.index));
    state.overviewHover = { pull: hover.pull, index: idx };
    var p = seg.points[idx];
    var x = seg.x0 + Math.max(0, Math.min(1, p.t / seg.timeSpan)) * seg.width;
    model.hoverLine.setAttribute("x1", x.toFixed(2));
    model.hoverLine.setAttribute("x2", x.toFixed(2));
    model.hoverLine.setAttribute("y1", String(model.plotTop));
    model.hoverLine.setAttribute("y2", String(model.plotTop + model.plotH));
    model.hoverLine.setAttribute("visibility", "visible");
    for (var h = 0; h < model.hoverDots.length; h++) {
      var entry = model.hoverDots[h];
      if (!state.overviewVisibility[entry.key]) {
        entry.dot.setAttribute("visibility", "hidden");
        continue;
      }
      var y = model.yAt(p[entry.key], model.yMax);
      entry.dot.setAttribute("cx", x.toFixed(2));
      entry.dot.setAttribute("cy", y.toFixed(2));
      entry.dot.setAttribute("visibility", "visible");
    }
    var parts = [];
    if (seg.trash) parts.push("Trash " + (-seg.pull));
    else parts.push(seg.boss + (seg.attempt !== null ? " · Attempt " + fmt(seg.attempt) : "") + " · " + seg.outcomeText + " · Pull " + seg.pull);
    parts.push((seg.trash ? "Stretch time " : "Fight time ") + fmtClock(p.t) + (p.width > 1 ? "–" + fmtClock(p.t + p.width) : ""));
    if (state.overviewVisibility.dps) parts.push("DPS " + fmtOne(p.dps));
    if (state.overviewVisibility.hps) parts.push("HPS " + fmtOne(p.hps));
    if (state.overviewVisibility.dtps) parts.push("DTPS " + fmtOne(p.dtps));
    if (state.overviewVisibility.deaths && seg.deaths.length > 0) {
      var names = [];
      for (var d = 0; d < seg.deaths.length; d++) {
        var death = seg.deaths[d];
        if (death.t >= p.t && death.t < p.t + p.width) names.push(death.player);
      }
      if (names.length > 0) parts.push("Deaths: " + names.join(", "));
    }
    overviewTimelineReadoutEl.textContent = parts.join("  |  ");
    overviewTimelineReadoutEl.className = "readout";
  }

  function overviewTimelineSignature() {
    var ids = overviewTimelineIds();
    var parts = [overviewTimelineHasTrash() ? "trash" : "bosses", ids.join(",")];
    for (var i = 0; i < ids.length; i++) {
      var n = ids[i];
      if (state.parsed.has(n)) {
        var trimEntry = state.overviewTrim.get(n);
        parts.push(n + ":p:" + (state.etags.get(n) || "") + (trimEntry ? (trimEntry.loading ? ":tw" : ":td") : ""));
      } else if (state.failed.has(n)) {
        var f = state.failed.get(n);
        parts.push(n + ":f:" + f.message + ":" + (f.permanent ? "1" : "0"));
      } else {
        var meta = state.meta.get(n);
        parts.push(n + ":l" + (isTrashId(n) && meta ? ":" + meta.startMs + ":" + meta.endMs : ""));
      }
    }
    var keys = ["dps", "hps", "dtps", "deaths", "trash"];
    for (var k = 0; k < keys.length; k++) parts.push(keys[k] + "=" + (state.overviewVisibility[keys[k]] ? "1" : "0"));
    parts.push("size=" + overviewTimelineChartEl.clientWidth + "x" + overviewTimelineChartEl.clientHeight);
    return parts.join("|");
  }

  function renderOverviewTimeline() {
    if (!overviewTimelineChartEl) return;
    var timelineCopy = updateOverviewTimelineCopy();
    var sig = overviewTimelineSignature();
    if (sig === state.overviewTimelineSig && (overviewTimelineChartEl.firstChild || overviewTimelineIds().length === 0)) {
      updateOverviewHover();
      return;
    }
    state.overviewTimelineSig = sig;
    var startedAt = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    var active = document.activeElement;
    var focusBand = null;
    var focusChart = false;
    if (active && overviewTimelineChartEl.contains(active)) {
      if (active.getAttribute && active.getAttribute("data-band-pull")) focusBand = active.getAttribute("data-band-pull");
      else if (active.getAttribute && active.getAttribute("class") === "chart-svg") focusChart = true;
    }
    var prevHover = state.overviewHover;
    var prevScrollLeft = overviewTimelineChartEl.scrollLeft;
    overviewTimelineChartEl.textContent = "";
    overviewTimelineChartEl.removeAttribute("data-detail-points");
    overviewTimelineChartEl.removeAttribute("data-draw-points");
    overviewTimelineChartEl.removeAttribute("data-render-ms");
    state.overviewChartModel = null;
    var segments = [];
    var ovIds = overviewTimelineIds();
    var hasTrashTimeline = false;
    for (var i = 0; i < ovIds.length; i++) {
      var n = ovIds[i];
      var trash = isTrashId(n);
      if (trash) hasTrashTimeline = true;
      var data = overviewDataFor(n);
      var fail = state.failed.get(n);
      var metaDuration = trash ? trashMetaDuration(n) : null;
      if (data) {
        var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
        var boss = trash ? "Trash" : (cleanStr(enc.name) || (enc.boss === false ? "Trash" : "Unknown encounter"));
        var isBoss = !trash && enc.boss !== false;
        var isKill = !trash && !!enc.kill;
        var outcomeText = trash ? "" : (isKill ? "Kill" : (isBoss ? "Wipe" : "Encounter"));
        var duration = durationOf(data);
        var tl = data.timeline && typeof data.timeline === "object" ? data.timeline : null;
        var buckets = tl && Array.isArray(tl.buckets) ? tl.buckets : [];
        var step = Math.max(1, Math.floor(toNum(tl && tl.step) || 1));
        var rawN = duration > 0 ? Math.floor(duration) + 1 : 1;
        var points = [];
        for (var b = 0; b < buckets.length; b++) {
          var bucket = buckets[b];
          if (!Array.isArray(bucket)) continue;
          var bt = Math.max(0, toNum(bucket[0]));
          var bw = Math.min(step, rawN - bt);
          if (!(bw > 0)) bw = step;
          var dmg = nonNeg(bucket[1]);
          var heal = nonNeg(bucket[2]);
          var taken = nonNeg(bucket[3]);
          points.push({
            t: bt, width: bw, damage: dmg, healing: heal, taken: taken,
            dps: dmg / bw, hps: heal / bw, dtps: taken / bw
          });
        }
        var deaths = safeDeaths(data);
        segments.push({
          pull: n, kind: "fight", boss: boss, trash: trash, isBoss: isBoss, isKill: isKill,
          outcomeText: outcomeText, attempt: trash ? null : attemptForPull(n),
          duration: duration, timeSpan: duration > 0 ? duration : Math.max(step, rawN, 1),
          layoutDuration: trash && metaDuration !== null ? metaDuration : duration,
          step: step, rawN: rawN, points: points, deaths: deaths,
          x0: 0, x1: 0, width: 0
        });
      } else if (fail) {
        segments.push({
          pull: n, kind: "failed", trash: trash, boss: trash ? "Trash " + (-n) + " failed" : "Pull " + n + " failed",
          outcomeText: "", attempt: null, duration: 0, timeSpan: 1,
          layoutDuration: trash && metaDuration !== null ? metaDuration : 0,
          step: 1, rawN: 1,
          points: [], deaths: [], x0: 0, x1: 0, width: 0
        });
      } else {
        segments.push({
          pull: n, kind: "loading", trash: trash, boss: trash ? "Loading trash " + (-n) : "Loading pull " + n,
          outcomeText: "", attempt: null, duration: 0, timeSpan: 1,
          layoutDuration: trash && metaDuration !== null ? metaDuration : 0,
          step: 1, rawN: 1,
          points: [], deaths: [], x0: 0, x1: 0, width: 0
        });
      }
    }
    if (segments.length === 0) {
      overviewTimelineSubEl.textContent = "";
      overviewTimelineChartEl.className = "chart-wrap overview-chart-wrap";
      overviewTimelineChartEl.appendChild(el("div", state.pulls.length === 0 ? "No pulls uploaded yet." : (overviewTimelineHasTrash() ? "No trash stretches uploaded yet." : "No pulls uploaded yet."), "chart-empty"));
      overviewTimelineCaptionIdle();
      state.overviewHover = null;
      overviewTimelineChartEl.setAttribute("data-detail-points", "0");
      overviewTimelineChartEl.setAttribute("data-draw-points", "0");
      overviewTimelineChartEl.setAttribute("data-render-ms", "0");
      return;
    }
    var containerW = overviewTimelineChartEl.clientWidth;
    if (!(containerW > 220)) containerW = 720;
    var w = containerW;
    var h = overviewTimelineChartEl.clientHeight;
    if (!(h > 150)) h = 300;
    var left = containerW < 420 ? 44 : 56;
    var right = 14;
    var bandY = 4;
    var bandH = 36;
    var plotTop = bandY + bandH + 12;
    var bottom = 24;
    var plotH = Math.max(20, h - plotTop - bottom);
    var plotW = Math.max(10, containerW - left - right);
    var widths;
    var scrollChart = false;
    if (hasTrashTimeline) {
      var minSum = 0;
      for (var ms = 0; ms < segments.length; ms++) minSum += overviewTimelineMinWidth(segments[ms]);
      if (minSum > plotW) plotW = Math.max(minSum, Math.min(minSum * 1.5, plotW * 2));
      widths = overviewAllocateWidthsWithMin(segments, plotW);
      w = plotW + left + right;
      scrollChart = w > containerW + 0.5;
    } else {
      widths = overviewAllocateWidths(segments, plotW);
    }
    if (scrollChart) overviewTimelineChartEl.className = "chart-wrap overview-chart-wrap overview-chart-scroll";
    else overviewTimelineChartEl.className = "chart-wrap overview-chart-wrap";
    var xCursor = left;
    var totalFightTime = 0;
    var fightSegments = [];
    for (var si = 0; si < segments.length; si++) {
      var seg = segments[si];
      seg.width = widths[si];
      seg.x0 = xCursor;
      seg.x1 = xCursor + seg.width;
      xCursor = seg.x1;
      if (seg.kind === "fight") {
        fightSegments.push(seg);
        totalFightTime += seg.duration > 0 ? seg.duration : 0;
      }
    }
    var xAtCumulative = function (seconds) {
      if (fightSegments.length === 0) return left;
      var remain = Math.max(0, Math.min(totalFightTime, seconds));
      for (var k = 0; k < fightSegments.length; k++) {
        var fs = fightSegments[k];
        if (!(fs.duration > 0)) continue;
        if (remain <= fs.duration + 0.0001) {
          return fs.x0 + (remain / fs.duration) * fs.width;
        }
        remain -= fs.duration;
      }
      var last = fightSegments[fightSegments.length - 1];
      return last ? last.x1 : left;
    };
    var yAt = function (value, max) {
      return plotTop + plotH - (max > 0 ? Math.min(1, Math.max(0, value) / max) : 0) * plotH;
    };
    var maxRate = 0;
    for (var s = 0; s < SERIES_KEYS.length; s++) {
      var sk = SERIES_KEYS[s];
      if (!state.overviewVisibility[sk]) continue;
      for (var ss = 0; ss < segments.length; ss++) {
        var pts0 = segments[ss].points;
        for (var pp = 0; pp < pts0.length; pp++) {
          if (pts0[pp][sk] > maxRate) maxRate = pts0[pp][sk];
        }
      }
    }
    var yMax = niceMax(maxRate);
    var svg = svgEl("svg");
    svg.setAttribute("class", "chart-svg");
    svg.setAttribute("width", scrollChart ? String(w) : "100%");
    svg.setAttribute("height", "100%");
    svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    svg.setAttribute("role", "group");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-label", timelineCopy.aria);

    for (var g = 0; g <= 4; g++) {
      var gy = plotTop + plotH - (g / 4) * plotH;
      var gridLine = svgEl("line");
      gridLine.setAttribute("class", "chart-grid");
      gridLine.setAttribute("x1", String(left));
      gridLine.setAttribute("x2", String(w - right));
      gridLine.setAttribute("y1", gy.toFixed(2));
      gridLine.setAttribute("y2", gy.toFixed(2));
      svg.appendChild(gridLine);
      var yLab = svgEl("text");
      yLab.setAttribute("class", "chart-axis-text");
      yLab.setAttribute("x", String(left - 8));
      yLab.setAttribute("y", gy.toFixed(2));
      yLab.setAttribute("text-anchor", "end");
      yLab.setAttribute("dominant-baseline", "middle");
      yLab.textContent = fmtAxis((yMax * g) / 4);
      svg.appendChild(yLab);
    }
    if (totalFightTime > 0) {
      var interval = totalFightTime > 3600 ? 900 : totalFightTime > 1200 ? 300 : totalFightTime > 300 ? 60 : totalFightTime > 120 ? 30 : totalFightTime > 30 ? 15 : 5;
      var maxTicks = Math.max(2, Math.floor(plotW / 64));
      while (totalFightTime / interval > maxTicks) interval *= 2;
      for (var tick = 0; tick <= totalFightTime + 0.001; tick += interval) {
        var tx = xAtCumulative(tick);
        var anchor = "middle";
        if (tx - left < 18) anchor = "start";
        else if (w - right - tx < 18) anchor = "end";
        var xLab = svgEl("text");
        xLab.setAttribute("class", "chart-axis-text");
        xLab.setAttribute("x", tx.toFixed(2));
        xLab.setAttribute("y", String(h - 7));
        xLab.setAttribute("text-anchor", anchor);
        xLab.textContent = fmtClock(tick);
        svg.appendChild(xLab);
      }
    }
    for (var bl = 1; bl < segments.length; bl++) {
      var bLine = svgEl("line");
      bLine.setAttribute("class", "overview-boundary");
      bLine.setAttribute("x1", segments[bl].x0.toFixed(2));
      bLine.setAttribute("x2", segments[bl].x0.toFixed(2));
      bLine.setAttribute("y1", String(bandY));
      bLine.setAttribute("y2", String(plotTop + plotH));
      svg.appendChild(bLine);
    }
    var totalExactPoints = 0;
    for (var te = 0; te < segments.length; te++) totalExactPoints += segments[te].points.length;
    var totalDrawPoints = 0;
    var seriesOrder = ["dtps", "hps", "dps"];
    for (var segIdx = 0; segIdx < segments.length; segIdx++) {
      var sseg = segments[segIdx];
      if (sseg.kind !== "fight" || sseg.points.length === 0) continue;
      var targetN = sseg.points.length;
      if (totalExactPoints > OVERVIEW_DRAW_BUDGET) {
        var shareN = Math.floor(OVERVIEW_DRAW_BUDGET * (sseg.duration > 0 ? sseg.duration : sseg.timeSpan) / Math.max(0.0001, totalFightTime || 1));
        targetN = Math.max(2, Math.min(sseg.points.length, shareN));
      }
      sseg.drawMax = { dps: 0, hps: 0, dtps: 0 };
      for (var so = seriesOrder.length - 1; so >= 0; so--) {
        var key = seriesOrder[so];
        if (!state.overviewVisibility[key]) continue;
        var drawPts = overviewReduceSeries(sseg.points, key, targetN);
        totalDrawPoints += drawPts.length;
        var maxVal = 0;
        for (var dm = 0; dm < drawPts.length; dm++) if (drawPts[dm].value > maxVal) maxVal = drawPts[dm].value;
        sseg.drawMax[key] = maxVal;
        var lineParts = [];
        var areaParts = [];
        if (drawPts.length === 1) {
          var x0 = sseg.x0;
          var x1 = sseg.x1;
          var y0 = yAt(drawPts[0].value, yMax);
          lineParts.push("M" + x0.toFixed(2) + " " + y0.toFixed(2));
          lineParts.push("L" + x1.toFixed(2) + " " + y0.toFixed(2));
          areaParts.push("M" + x0.toFixed(2) + " " + y0.toFixed(2));
          areaParts.push("L" + x1.toFixed(2) + " " + y0.toFixed(2));
          areaParts.push("L" + x1.toFixed(2) + " " + (plotTop + plotH).toFixed(2));
          areaParts.push("L" + x0.toFixed(2) + " " + (plotTop + plotH).toFixed(2));
        } else {
          for (var dp = 0; dp < drawPts.length; dp++) {
            var dpt = drawPts[dp];
            var dx = sseg.x0 + Math.max(0, Math.min(1, dpt.t / sseg.timeSpan)) * sseg.width;
            var dy = yAt(dpt.value, yMax);
            lineParts.push((dp === 0 ? "M" : "L") + dx.toFixed(2) + " " + dy.toFixed(2));
            areaParts.push((dp === 0 ? "M" : "L") + dx.toFixed(2) + " " + dy.toFixed(2));
          }
          var firstPx = sseg.x0 + Math.max(0, Math.min(1, drawPts[0].t / sseg.timeSpan)) * sseg.width;
          var lastDp = drawPts[drawPts.length - 1];
          var lastPx = sseg.x0 + Math.max(0, Math.min(1, lastDp.t / sseg.timeSpan)) * sseg.width;
          areaParts.push("L" + lastPx.toFixed(2) + " " + (plotTop + plotH).toFixed(2));
          areaParts.push("L" + firstPx.toFixed(2) + " " + (plotTop + plotH).toFixed(2));
        }
        var gEl = svgEl("g");
        gEl.setAttribute("class", "s-" + key + " overview-segment-series");
        gEl.setAttribute("data-series", key);
        gEl.setAttribute("data-pull", String(sseg.pull));
        var areaPath = svgEl("path");
        areaPath.setAttribute("class", "series-area");
        areaPath.setAttribute("d", areaParts.join(" ") + " Z");
        gEl.appendChild(areaPath);
        var linePath = svgEl("path");
        linePath.setAttribute("class", "series-line");
        linePath.setAttribute("d", lineParts.join(" "));
        gEl.appendChild(linePath);
        svg.appendChild(gEl);
      }
    }
    if (state.overviewVisibility.deaths) {
      for (var ds = 0; ds < segments.length; ds++) {
        var dseg = segments[ds];
        if (dseg.kind !== "fight" || dseg.deaths.length === 0) continue;
        for (var dd = 0; dd < dseg.deaths.length; dd++) {
          var death = dseg.deaths[dd];
          var dt = Math.max(0, toNum(death.t));
          var dx2 = dseg.x0 + Math.max(0, Math.min(1, dt / dseg.timeSpan)) * dseg.width;
          if (dx2 < dseg.x0 || dx2 > dseg.x1) continue;
          var dLine = svgEl("line");
          dLine.setAttribute("class", "death-line");
          dLine.setAttribute("x1", dx2.toFixed(2));
          dLine.setAttribute("x2", dx2.toFixed(2));
          dLine.setAttribute("y1", String(plotTop));
          dLine.setAttribute("y2", String(plotTop + plotH));
          svg.appendChild(dLine);
          var dDot = svgEl("circle");
          dDot.setAttribute("class", "death-dot");
          dDot.setAttribute("cx", dx2.toFixed(2));
          dDot.setAttribute("cy", String(plotTop));
          dDot.setAttribute("r", "3.5");
          svg.appendChild(dDot);
        }
      }
    }
    // Pull bands: labelled, clickable and keyboard accessible.
    for (var bi = 0; bi < segments.length; bi++) {
      (function (bseg) {
        var band = svgEl("g");
        var cls = bseg.kind === "fight" ? (bseg.isKill ? "kill" : (bseg.isBoss ? "wipe" : "neutral"))
          : bseg.kind === "failed" ? "placeholder failed" : "placeholder loading";
        band.setAttribute("class", "overview-band " + cls);
        band.setAttribute("tabindex", "0");
        band.setAttribute("role", "button");
        band.setAttribute("data-band-pull", String(bseg.pull));
        var aria = (bseg.trash ? "Trash " + (-bseg.pull) : "Pull " + bseg.pull) + ": ";
        if (bseg.kind === "fight") {
          aria += bseg.boss + (bseg.attempt !== null ? ", Attempt " + fmt(bseg.attempt) : "") + (bseg.outcomeText ? ", " + bseg.outcomeText : "");
        } else if (bseg.kind === "failed") {
          aria += "unavailable (failed to load)";
        } else {
          aria += "loading";
        }
        band.setAttribute("aria-label", aria);
        var rect = svgEl("rect");
        rect.setAttribute("class", "band-rect");
        var bw2 = bseg.width > 4 ? bseg.width - 1 : bseg.width;
        rect.setAttribute("x", bseg.x0.toFixed(2));
        rect.setAttribute("y", String(bandY));
        rect.setAttribute("width", Math.max(1, bw2).toFixed(2));
        rect.setAttribute("height", String(bandH));
        rect.setAttribute("rx", "3");
        band.appendChild(rect);
        var maxBoss = Math.floor(Math.max(0, bseg.width - 6) / 5.7);
        var maxMeta = Math.floor(Math.max(0, bseg.width - 5) / 4.0);
        var bossText = "";
        var metaText = "";
        if (bseg.kind === "fight") {
          bossText = overviewTruncate(bseg.boss, maxBoss);
          if (maxMeta >= 2) {
            var attemptPrefix = bseg.attempt !== null ? "Attempt " + fmt(bseg.attempt) + " · " : "";
            var metaFull = attemptPrefix + bseg.outcomeText;
            if (Array.from(metaFull).length <= maxMeta) metaText = metaFull;
            else if (Array.from(bseg.outcomeText).length <= maxMeta) metaText = bseg.outcomeText;
            else metaText = overviewTruncate(bseg.outcomeText, maxMeta);
          }
        } else {
          var bandLabel = bseg.trash ? "Trash " + (-bseg.pull) : "Pull " + bseg.pull;
          bossText = overviewTruncate(bandLabel, maxBoss);
          var placeholderMeta = bseg.kind === "failed" ? "failed" : "loading";
          if (maxMeta >= 2) metaText = placeholderMeta;
        }
        if (bossText) {
          var tName = svgEl("text");
          tName.setAttribute("class", "band-name");
          tName.setAttribute("x", (bseg.x0 + 4).toFixed(2));
          tName.setAttribute("y", String(bandY + 14));
          tName.textContent = bossText;
          band.appendChild(tName);
        }
        if (metaText) {
          var tMeta = svgEl("text");
          tMeta.setAttribute("class", "band-meta");
          tMeta.setAttribute("x", (bseg.x0 + 4).toFixed(2));
          tMeta.setAttribute("y", String(bandY + 27));
          tMeta.textContent = metaText;
          band.appendChild(tMeta);
        }
        band.addEventListener("click", function (ev) {
          ev.stopPropagation();
          var isNewest = !isTrashId(bseg.pull) && state.pulls.length > 0 && bseg.pull === state.pulls[state.pulls.length - 1];
          selectView(bseg.pull, isNewest, true);
        });
        band.addEventListener("keydown", function (ev) {
          if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
            ev.preventDefault();
            ev.stopPropagation();
            var isNewest = !isTrashId(bseg.pull) && state.pulls.length > 0 && bseg.pull === state.pulls[state.pulls.length - 1];
            selectView(bseg.pull, isNewest, true);
          }
        });
        svg.appendChild(band);
      })(segments[bi]);
    }
    var hoverLine = svgEl("line");
    hoverLine.setAttribute("class", "hover-line");
    hoverLine.setAttribute("x1", String(left));
    hoverLine.setAttribute("x2", String(left));
    hoverLine.setAttribute("y1", String(plotTop));
    hoverLine.setAttribute("y2", String(plotTop + plotH));
    hoverLine.setAttribute("visibility", "hidden");
    svg.appendChild(hoverLine);
    var hoverDots = [];
    for (var hk = 0; hk < SERIES_KEYS.length; hk++) {
      var dot = svgEl("circle");
      dot.setAttribute("class", "hover-dot");
      dot.setAttribute("r", "3.6");
      dot.setAttribute("cx", "0");
      dot.setAttribute("cy", "0");
      dot.setAttribute("visibility", "hidden");
      svg.appendChild(dot);
      hoverDots.push({ key: SERIES_KEYS[hk], dot: dot });
    }
    overviewTimelineChartEl.appendChild(svg);
    var fitTexts = svg.querySelectorAll(".overview-band text");
    for (var ft = 0; ft < fitTexts.length; ft++) {
      var fitText = fitTexts[ft];
      var bandEl = fitText.parentNode;
      if (bandEl && bandEl.getAttribute && /(placeholder|failed)/.test(bandEl.getAttribute("class") || "") && (fitText.getAttribute("class") || "").indexOf("band-meta") !== -1) continue;
      if (hasTrashTimeline && bandEl && bandEl.getAttribute && /(placeholder|failed)/.test(bandEl.getAttribute("class") || "")) continue;
      var rectEl = bandEl ? bandEl.querySelector(".band-rect") : null;
      if (!rectEl) continue;
      var maxTextW = Math.max(0, Number(rectEl.getAttribute("width")) - 8);
      var chars = Array.from(fitText.textContent || "");
      while (chars.length > 0 && fitText.getComputedTextLength() > maxTextW) {
        if (chars.length <= 2) {
          chars = [];
          break;
        }
        chars = chars.slice(0, chars.length - 2).concat("…");
        fitText.textContent = chars.join("");
      }
      if (chars.length === 0) fitText.textContent = "";
    }
    var loadedSegments = 0;
    var failedSegments = 0;
    var loadingSegments = 0;
    for (var cn = 0; cn < segments.length; cn++) {
      if (segments[cn].kind === "fight") loadedSegments++;
      else if (segments[cn].kind === "failed") failedSegments++;
      else loadingSegments++;
    }
    var subParts = [];
    if (!overviewTimelineHasTrash()) {
      subParts.push(pluralWord(segments.length, "pull", "pulls"));
    } else {
      var bossSegs = 0, trashSegs = 0;
      for (var uci = 0; uci < segments.length; uci++) {
        if (segments[uci].trash) trashSegs++;
        else bossSegs++;
      }
      if (bossSegs > 0) subParts.push(pluralWord(bossSegs, "pull", "pulls"));
      if (trashSegs > 0) subParts.push(pluralWord(trashSegs, "trash stretch", "trash stretches"));
      if (subParts.length === 0) subParts.push(pluralWord(segments.length, "pull or stretch", "pulls and stretches"));
    }
    if (failedSegments > 0) subParts.push(fmt(failedSegments) + " failed");
    if (loadingSegments > 0) subParts.push(fmt(loadingSegments) + " loading");
    overviewTimelineSubEl.textContent = subParts.join(" · ");
    var flat = [];
    for (var fs2 = 0; fs2 < segments.length; fs2++) {
      if (segments[fs2].kind !== "fight") continue;
      for (var fp = 0; fp < segments[fs2].points.length; fp++) {
        flat.push({ pull: segments[fs2].pull, index: fp });
      }
    }
    var model = {
      svg: svg, segments: segments, w: w, h: h, left: left, plotTop: plotTop, plotH: plotH,
      plotW: plotW, yMax: yMax, yAt: yAt, xAtCumulative: xAtCumulative,
      duration: totalFightTime, hoverLine: hoverLine, hoverDots: hoverDots,
      flat: flat, detailPoints: totalExactPoints, drawPoints: totalDrawPoints
    };
    state.overviewChartModel = model;
    overviewTimelineChartEl._model = model;

    function overviewHoverAt(clientX, clientY) {
      var rect = svg.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      var localX = ((clientX - rect.left) / rect.width) * w;
      var localY = ((clientY - rect.top) / rect.height) * h;
      if (localY < plotTop - 4 || localY > plotTop + plotH + 4) return;
      var found = null;
      for (var k = 0; k < segments.length; k++) {
        var seg = segments[k];
        if (seg.kind !== "fight" || seg.points.length === 0) continue;
        if (localX >= seg.x0 && localX <= seg.x1) { found = seg; break; }
      }
      if (!found) {
        state.overviewHover = null;
        updateOverviewHover();
        return;
      }
      var frac = Math.max(0, Math.min(1, (localX - found.x0) / Math.max(0.001, found.width)));
      var seconds = frac * found.timeSpan;
      var idx = 0;
      for (var i = 0; i < found.points.length; i++) {
        var pt = found.points[i];
        if (seconds >= pt.t && seconds <= pt.t + pt.width) { idx = i; break; }
        if (pt.t > seconds) { idx = Math.max(0, i - 1); break; }
        idx = i;
      }
      state.overviewHover = { pull: found.pull, index: idx };
      updateOverviewHover();
    }

    svg.addEventListener("pointermove", function (ev) {
      overviewHoverAt(ev.clientX, ev.clientY);
    });
    svg.addEventListener("pointerleave", function () {
      state.overviewHover = null;
      updateOverviewHover();
    });
    svg.addEventListener("blur", function () {
      if (document.activeElement !== svg) return;
      state.overviewHover = null;
      updateOverviewHover();
    });
    svg.addEventListener("keydown", function (ev) {
      if (!(ev.key === "ArrowRight" || ev.key === "ArrowLeft" || ev.key === "Home" || ev.key === "End")) return;
      if (flat.length === 0) return;
      var current = -1;
      if (state.overviewHover) {
        for (var fi = 0; fi < flat.length; fi++) {
          if (flat[fi].pull === state.overviewHover.pull && flat[fi].index === state.overviewHover.index) {
            current = fi;
            break;
          }
        }
      }
      var next = current;
      if (ev.key === "ArrowRight") next = current < 0 ? 0 : Math.min(flat.length - 1, current + 1);
      else if (ev.key === "ArrowLeft") next = current < 0 ? 0 : Math.max(0, current - 1);
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = flat.length - 1;
      ev.preventDefault();
      state.overviewHover = { pull: flat[next].pull, index: flat[next].index };
      updateOverviewHover();
    });
    if (focusBand !== null) {
      var bandToFocus = null;
      var bands = svg.querySelectorAll(".overview-band");
      for (var bf = 0; bf < bands.length; bf++) {
        if (bands[bf].getAttribute("data-band-pull") === focusBand) { bandToFocus = bands[bf]; break; }
      }
      if (bandToFocus) {
        try { bandToFocus.focus({ preventScroll: true }); } catch (e) { bandToFocus.focus(); }
      }
    } else if (focusChart) {
      try { svg.focus({ preventScroll: true }); } catch (e) { svg.focus(); }
    }
    if (prevHover) {
      state.overviewHover = prevHover;
      updateOverviewHover();
      if (!state.overviewHover) overviewClearHoverVisuals(model);
    } else {
      overviewClearHoverVisuals(model);
      overviewTimelineCaptionIdle();
    }
    overviewTimelineChartEl.scrollLeft = prevScrollLeft;
    var elapsed = (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - startedAt;
    overviewTimelineChartEl.setAttribute("data-detail-points", String(totalExactPoints));
    overviewTimelineChartEl.setAttribute("data-draw-points", String(totalDrawPoints));
    overviewTimelineChartEl.setAttribute("data-render-ms", elapsed.toFixed(2));
  }

  function syncOverviewLegend() {
    var hasTrash = state.trash.length > 0;
    for (var i = 0; i < overviewLegendButtons.length; i++) {
      var key = overviewLegendButtons[i].getAttribute("data-overview-series");
      if (key === "trash") overviewLegendButtons[i].hidden = !hasTrash;
      overviewLegendButtons[i].setAttribute("aria-pressed", state.overviewVisibility[key] ? "true" : "false");
    }
  }

  function bindOverviewLegend() {
    for (var i = 0; i < overviewLegendButtons.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          var key = btn.getAttribute("data-overview-series");
          if (!(key in state.overviewVisibility)) return;
          state.overviewVisibility[key] = !state.overviewVisibility[key];
          syncOverviewLegend();
          renderOverviewTimeline();
          if (key === "trash") pump();
        });
      })(overviewLegendButtons[i]);
    }
  }

  // ── Deaths and pets ─────────────────────────────────────────────────────

  function renderDeaths(data, players) {
    deathsEl.textContent = "";
    var dead = players.filter(function (p) { return p.deaths > 0; }).sort(function (a, b) {
      return b.deaths - a.deaths || a.name.localeCompare(b.name);
    });
    var total = 0;
    for (var i = 0; i < dead.length; i++) total += dead[i].deaths;
    deathsSubEl.textContent = total === 0 ? "0 deaths" : fmt(total) + (total === 1 ? " death" : " deaths");
    if (dead.length === 0) {
      deathsEl.appendChild(el("div", "No deaths.", "empty"));
      return;
    }
    var list = el("ul", "", "plain-list");
    for (var k = 0; k < dead.length; k++) {
      var p = dead[k];
      var li = document.createElement("li");
      var cls = classFor(p);
      var who = el("span", p.name, "who " + classCss(cls));
      li.appendChild(who);
      li.appendChild(el("span", (cls ? cls + " · " : "") + p.deaths + (p.deaths === 1 ? " death" : " deaths"), "muted"));
      list.appendChild(li);
    }
    deathsEl.appendChild(list);
  }

  function renderPets(data) {
    petsEl.textContent = "";
    var owners = data && data.petOwners && typeof data.petOwners === "object" ? data.petOwners : {};
    var names = Object.keys(owners).sort(function (a, b) { return a.localeCompare(b); });
    petsSubEl.textContent = names.length === 0 ? "No pet owners" : fmt(names.length) + (names.length === 1 ? " owner" : " owners");
    if (names.length === 0) {
      petsEl.appendChild(el("div", "No pet owners in this pull.", "empty"));
      return;
    }
    var list = el("ul", "", "plain-list");
    for (var i = 0; i < names.length; i++) {
      var li = document.createElement("li");
      li.appendChild(el("span", names[i], "who"));
      li.appendChild(el("span", "→ " + String(owners[names[i]]), "muted"));
      list.appendChild(li);
    }
    petsEl.appendChild(list);
  }

  // ── Local parser lazy views (cached per pull/etag/parser version) ──────

  function lazyFor(n) {
    var entry = state.lazy.get(n);
    if (!entry) { entry = {}; state.lazy.set(n, entry); }
    return entry;
  }

  function parseLazyRequest(n, view, query) {
    var parser = window.CslParser;
    if (!parser) return Promise.reject(new Error("browser parser unavailable"));
    var lazyUrl = isTrashId(n)
      ? apiBase + "/trash/" + (-n) + "/raw?view=" + encodeURIComponent(view)
      : apiBase + "/pulls/" + n + "/raw?view=" + encodeURIComponent(view);
    return parser.parseLazy({
      raidId: raidId,
      n: n,
      etag: state.etags.get(n) || "",
      url: lazyUrl,
      view: view,
      query: query || "",
      priority: 0
    });
  }

  function parseLazyOrNull(n, view, query) {
    return parseLazyRequest(n, view, query).catch(function () { return null; });
  }

  function loadPullTimeline(n) {
    var entry = lazyFor(n);
    if (entry.timelineLoaded) return Promise.resolve(entry.timeline || null);
    if (entry.timelinePromise) return entry.timelinePromise;
    entry.timelinePromise = parseLazyOrNull(n, "timeline", "").then(function (data) {
      entry.timelineLoaded = true;
      entry.timeline = data;
      return data;
    });
    return entry.timelinePromise;
  }

  function loadPullAuras(n) {
    var entry = lazyFor(n);
    if (entry.aurasLoaded) return Promise.resolve(entry.auras || null);
    if (entry.aurasPromise) return entry.aurasPromise;
    entry.aurasPromise = parseLazyOrNull(n, "auras", "").then(function (data) {
      entry.aurasLoaded = true;
      entry.auras = data;
      return data;
    });
    return entry.aurasPromise;
  }

  function loadPullEvents(n, query) {
    var entry = lazyFor(n);
    if (!entry.eventsCache) entry.eventsCache = new Map();
    var key = query || "";
    if (entry.eventsCache.has(key)) return Promise.resolve(entry.eventsCache.get(key));
    return parseLazyOrNull(n, "events", query || "").then(function (data) {
      entry.eventsCache.set(key, data);
      return data;
    });
  }

  function loadEventsResult(n, query) {
    var entry = lazyFor(n);
    if (!entry.eventsResultCache) entry.eventsResultCache = new Map();
    var key = query || "";
    if (entry.eventsResultCache.has(key)) return Promise.resolve(entry.eventsResultCache.get(key));
    return parseLazyRequest(n, "events", query || "").then(function (data) {
      var out = { data: data, error: "", status: 200 };
      entry.eventsResultCache.set(key, out);
      return out;
    }, function (err) {
      if (err && err.cancelled) return { data: null, error: "parse cancelled", status: 0 };
      var msg = err && err.message ? err.message : "request failed";
      var status = err && typeof err.status === "number" ? err.status : 0;
      var out = { data: null, error: msg, status: status };
      entry.eventsResultCache.set(key, out);
      return out;
    });
  }

  function loadPullDeaths(n, query) {
    var entry = lazyFor(n);
    if (!entry.deathsCache) entry.deathsCache = new Map();
    var key = query || "";
    if (entry.deathsCache.has(key)) return Promise.resolve(entry.deathsCache.get(key));
    return parseLazyOrNull(n, "deaths", query || "").then(function (data) {
      entry.deathsCache.set(key, data);
      return data;
    });
  }

  function loadPullDetail(n, player) {
    var entry = lazyFor(n);
    if (!entry.detailCache) entry.detailCache = new Map();
    if (!entry.detailState) entry.detailState = new Map();
    if (entry.detailCache.has(player)) {
      return Promise.resolve({ data: entry.detailCache.get(player), error: entry.detailState.get(player) || "" });
    }
    if (entry.detailPending && entry.detailPending[player]) return entry.detailPending[player];
    if (!entry.detailPending) entry.detailPending = {};
    var promise = parseLazyRequest(n, "detail", "player=" + encodeURIComponent(player)).then(function (data) {
      entry.detailCache.set(player, data);
      entry.detailState.set(player, "");
      return { data: data, error: "" };
    }, function (err) {
      var msg = err && err.message ? err.message : "request failed";
      entry.detailCache.set(player, null);
      entry.detailState.set(player, msg);
      return { data: null, error: msg };
    }).then(function (result) {
      delete entry.detailPending[player];
      return result;
    });
    entry.detailPending[player] = promise;
    return promise;
  }

  // ── Gear tab: lookup, parser view helpers and rendering ─────────────────
  var GEAR_SLOT_LABELS = [
    "Head", "Neck", "Shoulder", "Shirt", "Chest", "Waist", "Legs", "Feet",
    "Wrist", "Hands", "Ring 1", "Ring 2", "Trinket 1", "Trinket 2", "Back",
    "Main hand", "Off hand", "Ranged", "Tabard"
  ];
  // Keep in step with COUNTED_ENCHANT_SLOTS in src/gear.ts.
  var GEAR_COUNTED_SLOT_INDEX = { 1: true, 4: true, 6: true, 7: true, 8: true, 9: true, 14: true, 15: true, 16: true };
  var GEAR_BUFF_NAMES = {
    22888: "Rallying Cry of the Dragonslayer",
    460939: "Might of Stormwind",
    16609: "Warchief's Blessing",
    15366: "Songflower Serenade",
    22817: "Fengus' Ferocity",
    22818: "Mol'dar's Moxie",
    22820: "Slip'kik's Savvy",
    24426: "Spirit of Zandalar"
  };
  var GEAR_BUFF_SHORT = {
    22888: "Rallying Cry",
    460939: "Might of Stormwind",
    16609: "Warchief's Blessing",
    15366: "Songflower",
    22817: "Fengus' Ferocity",
    22818: "Mol'dar's Moxie",
    22820: "Slip'kik's Savvy",
    24426: "Spirit of Zandalar"
  };

  function gearOpenKey(viewKeyValue, name) {
    return viewKeyValue + "\u0000" + name;
  }

  function setGearOpenFor(view, name, open) {
    var vk = viewKeyFor(view);
    var key = gearOpenKey(vk, name);
    if (open) {
      state.gearOpen[key] = true;
      state.gearPrimary[vk] = name;
    } else {
      delete state.gearOpen[key];
      if (state.gearPrimary[vk] === name) {
        var next = null;
        var keys = Object.keys(state.gearOpen);
        for (var i = 0; i < keys.length; i++) {
          if (keys[i].indexOf(vk + "\u0000") === 0 && state.gearOpen[keys[i]]) {
            next = keys[i].slice(vk.length + 1);
            break;
          }
        }
        if (next) state.gearPrimary[vk] = next;
        else delete state.gearPrimary[vk];
      }
    }
  }

  function clearGearOpenFor(view) {
    var vk = viewKeyFor(view);
    var keys = Object.keys(state.gearOpen);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(vk + "\u0000") === 0) delete state.gearOpen[keys[i]];
    }
    delete state.gearPrimary[vk];
  }

  function gearIsOpen(name) {
    return !!state.gearOpen[gearOpenKey(viewKey(), name)];
  }

  function toggleGearRow(name) {
    var vk = viewKey();
    var key = gearOpenKey(vk, name);
    var open = !state.gearOpen[key];
    setGearOpenFor(state.selected, name, open);
    if (open) ensureLookupNames();
    syncHash(false);
    render();
  }

  var gearRerenderTimer = null;
  function scheduleGearRender() {
    if (gearRerenderTimer !== null) return;
    gearRerenderTimer = setTimeout(function () {
      gearRerenderTimer = null;
      if (state.tab === "gear") render();
    }, 0);
  }

  function lookupPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function lookupNameOk(v) {
    return typeof v === "string" && v.length > 0 && v.length <= 200 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(v);
  }

  function parseLookupItemsPayload(data, expectedBuild) {
    if (!lookupPlainObject(data) || data.v !== 1 || data.build !== expectedBuild || !lookupPlainObject(data.items)) {
      throw new Error("invalid items lookup");
    }
    var keys = Object.keys(data.items);
    if (keys.length > 100000) throw new Error("too many items");
    var map = new Map();
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (!/^[1-9][0-9]*$/.test(key)) throw new Error("invalid item id");
      var row = data.items[key];
      if (!Array.isArray(row) || row.length !== 3) throw new Error("invalid item row");
      if (!lookupNameOk(row[0])) throw new Error("invalid item name");
      if (!Number.isInteger(row[1]) || row[1] < 0 || row[1] > 7) throw new Error("invalid item quality");
      if (row[2] !== 0 && row[2] !== 1) throw new Error("invalid item enchantable flag");
      map.set(key, [row[0], row[1], row[2]]);
    }
    return map;
  }

  function parseLookupEnchantsPayload(data, expectedBuild) {
    if (!lookupPlainObject(data) || data.v !== 1 || data.build !== expectedBuild || !lookupPlainObject(data.enchants)) {
      throw new Error("invalid enchants lookup");
    }
    var keys = Object.keys(data.enchants);
    if (keys.length > 10000) throw new Error("too many enchants");
    var map = new Map();
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (!/^[1-9][0-9]*$/.test(key)) throw new Error("invalid enchant id");
      var row = data.enchants[key];
      if (!Array.isArray(row) || row.length !== 2) throw new Error("invalid enchant row");
      if (!lookupNameOk(row[0])) throw new Error("invalid enchant name");
      if (row[1] !== 0 && row[1] !== 1) throw new Error("invalid enchant temporary flag");
      map.set(key, [row[0], row[1]]);
    }
    return map;
  }

  function parseLookupTalentsPayload(data, expectedBuild) {
    if (!lookupPlainObject(data) || data.v !== 1 || data.build !== expectedBuild || !lookupPlainObject(data.talents)) {
      throw new Error("invalid talents lookup");
    }
    var keys = Object.keys(data.talents);
    if (keys.length > 5000) throw new Error("too many talents");
    var map = new Map();
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (!/^[1-9][0-9]*$/.test(key)) throw new Error("invalid talent entry id");
      var row = data.talents[key];
      if (!Array.isArray(row) || row.length !== 2) throw new Error("invalid talent row");
      if (!lookupNameOk(row[0])) throw new Error("invalid talent name");
      if (!Number.isInteger(row[1]) || row[1] < 0 || row[1] > 100) throw new Error("invalid talent max rank");
      map.set(key, [row[0], row[1]]);
    }
    return map;
  }

  function ensureLookupManifest() {
    var lk = state.gearLookup;
    if (lk.manifest !== undefined) return Promise.resolve(lk.manifest);
    if (lk.manifestPromise) return lk.manifestPromise;
    lk.manifestPromise = fetch("/gear-lookup.json", { credentials: "same-origin", cache: "no-store" })
      .then(function (res) {
        if (!res.ok) return null;
        return res.json().then(function (m) {
          if (!lookupPlainObject(m) || m.v !== 1 || typeof m.build !== "string" || m.build.length < 1 || m.build.length > 40) return null;
          var re = /^\/assets\/gear-(items|enchants|talents)\.[0-9a-f]{16}\.json$/;
          if (typeof m.items !== "string" || !re.test(m.items)) return null;
          if (typeof m.enchants !== "string" || !re.test(m.enchants)) return null;
          if (typeof m.talents !== "string" || !re.test(m.talents)) return null;
          return { build: m.build, items: m.items, enchants: m.enchants, talents: m.talents };
        }, function () { return null; });
      }, function () { return null; })
      .then(function (m) {
        lk.manifest = m;
        lk.manifestPromise = null;
        if (!m) {
          if (lk.itemsState === "idle" || lk.itemsState === "loading") lk.itemsState = "unavailable";
          if (lk.namesState === "idle" || lk.namesState === "loading") lk.namesState = "unavailable";
          scheduleGearRender();
        }
        return m;
      });
    return lk.manifestPromise;
  }

  function fetchLookupJson(url) {
    return fetch(url, { credentials: "same-origin" }).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    });
  }

  function ensureLookupItems() {
    var lk = state.gearLookup;
    if (lk.itemsState === "ready" || lk.itemsState === "unavailable") return Promise.resolve(lk.items);
    if (lk.itemsState === "loading") return lk.itemsPromise;
    lk.itemsState = "loading";
    lk.itemsError = "";
    lk.itemsPromise = ensureLookupManifest().then(function (manifest) {
      if (!manifest) {
        lk.itemsState = "unavailable";
        lk.itemsError = "lookup not built";
        return null;
      }
      return fetchLookupJson(manifest.items).then(function (data) {
        var map = parseLookupItemsPayload(data, manifest.build);
        lk.items = map;
        lk.itemsState = "ready";
        return map;
      });
    }).catch(function (err) {
      lk.itemsState = "unavailable";
      lk.itemsError = err && err.message ? err.message : "lookup failed";
      return null;
    }).then(function (map) {
      lk.itemsPromise = null;
      scheduleGearRender();
      return map;
    });
    return lk.itemsPromise;
  }

  function ensureLookupNames() {
    var lk = state.gearLookup;
    if (lk.namesState === "ready" || lk.namesState === "unavailable") return Promise.resolve(lk.namesState === "ready");
    if (lk.namesState === "loading") return lk.namesPromise;
    lk.namesState = "loading";
    lk.namesError = "";
    lk.namesPromise = ensureLookupManifest().then(function (manifest) {
      if (!manifest) {
        lk.namesState = "unavailable";
        lk.namesError = "lookup not built";
        return null;
      }
      return Promise.all([
        fetchLookupJson(manifest.enchants),
        fetchLookupJson(manifest.talents)
      ]).then(function (pair) {
        var enchants = parseLookupEnchantsPayload(pair[0], manifest.build);
        var talents = parseLookupTalentsPayload(pair[1], manifest.build);
        lk.enchants = enchants;
        lk.talents = talents;
        lk.namesState = "ready";
        return true;
      });
    }).catch(function (err) {
      lk.namesState = "unavailable";
      lk.namesError = err && err.message ? err.message : "lookup failed";
      return null;
    }).then(function (ok) {
      lk.namesPromise = null;
      scheduleGearRender();
      return ok;
    });
    return lk.namesPromise;
  }

  function gearItemInfo(itemId) {
    var map = state.gearLookup.items;
    if (map) {
      var row = map.get(String(itemId));
      if (row) return { name: row[0], quality: row[1], enchantable: row[2] };
    }
    return { name: "Item #" + itemId, quality: null, enchantable: null };
  }

  function gearEnchantInfo(enchantId) {
    var map = state.gearLookup.enchants;
    if (map) {
      var row = map.get(String(enchantId));
      if (row) return { name: row[0], temporary: row[1] };
    }
    return { name: "Enchant #" + enchantId, temporary: null };
  }

  function gearTalentInfo(entryId) {
    var map = state.gearLookup.talents;
    if (map) {
      var row = map.get(String(entryId));
      if (row) return { name: row[0], maxRanks: row[1] };
    }
    return null;
  }

  function gearBuffShort(id) {
    return GEAR_BUFF_SHORT[id] || ("Buff #" + id);
  }

  function gearBuffFull(id) {
    return GEAR_BUFF_NAMES[id] || ("Buff #" + id);
  }

  function gearBuffChip(id) {
    var chip = el("span", gearBuffShort(id), "gear-buff-chip");
    chip.title = gearBuffFull(id);
    return chip;
  }

  function gearLossText(loss) {
    var name = gearBuffShort(loss.id);
    var at = fmtClock(loss.t);
    if (loss.reason === "death") return "lost " + name + " when they died at " + at;
    if (loss.reason === "dispelled") return "lost " + name + " when it was dispelled at " + at;
    if (loss.reason === "expired") return "lost " + name + " when it expired at " + at;
    return "lost " + name + " at " + at + ", cause not recorded";
  }

  function safeGearView(raw) {
    var out = [];
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.players)) return out;
    for (var i = 0; i < raw.players.length; i++) {
      var p = raw.players[i];
      if (!p || typeof p.name !== "string" || p.name.length === 0) continue;
      var cls = typeof p.class === "string" ? p.class : "";
      var known = p.status === "known" && Array.isArray(p.gear) && Array.isArray(p.talents);
      var slots = new Array(19);
      for (var z = 0; z < 19; z++) slots[z] = null;
      var hasGear = false;
      if (known) {
        for (var gi = 0; gi < p.gear.length; gi++) {
          var g = p.gear[gi];
          if (!g || typeof g !== "object") continue;
          var slot = typeof g.slot === "number" && Number.isInteger(g.slot) ? g.slot : gi;
          if (slot < 0 || slot >= 19) continue;
          var itemId = Number(g.itemId);
          if (!Number.isFinite(itemId) || itemId <= 0 || Math.floor(itemId) !== itemId) continue;
          slots[slot] = {
            slot: slot,
            itemId: itemId,
            ilvl: nonNeg(g.ilvl),
            enchant: nonNeg(g.enchant),
            tempEnchant: nonNeg(g.tempEnchant)
          };
          hasGear = true;
        }
      }
      var buffs = [];
      if (known && Array.isArray(p.worldBuffs)) {
        for (var bi = 0; bi < p.worldBuffs.length; bi++) {
          var bid = Number(p.worldBuffs[bi]);
          if (Number.isFinite(bid) && bid > 0 && Math.floor(bid) === bid) buffs.push(bid);
        }
      }
      var losses = [];
      if (known && Array.isArray(p.worldBuffLosses)) {
        for (var li = 0; li < p.worldBuffLosses.length; li++) {
          var loss = p.worldBuffLosses[li];
          if (!loss || typeof loss !== "object") continue;
          var lid = Number(loss.id);
          if (!Number.isFinite(lid) || lid <= 0) continue;
          var reason = loss.reason === "death" || loss.reason === "dispelled" || loss.reason === "expired" ? loss.reason : "unknown";
          losses.push({ id: Math.floor(lid), t: Number(loss.t) || 0, reason: reason });
        }
      }
      var talents = [];
      if (known && Array.isArray(p.talents)) {
        for (var ti = 0; ti < p.talents.length; ti++) {
          var t = p.talents[ti];
          if (!Array.isArray(t) || t.length < 3) continue;
          var entryId = Number(t[1]);
          var rank = Number(t[2]);
          if (!Number.isFinite(entryId) || entryId <= 0) continue;
          talents.push([Number(t[0]) || 0, Math.floor(entryId), Number.isFinite(rank) ? Math.floor(rank) : 0]);
        }
      }
      losses.sort(function (a, b) { return (a.t - b.t) || (a.id - b.id); });
      out.push({
        name: p.name,
        cls: cls,
        known: known,
        hasGear: hasGear,
        gearSlots: slots,
        worldBuffs: buffs,
        losses: losses,
        talents: talents
      });
    }
    return out;
  }

  function gearAverageForPlayer(p) {
    var sum = 0;
    var count = 0;
    for (var i = 0; i < 19; i++) {
      var g = p.gearSlots[i];
      if (!g || !(g.ilvl > 0) || i === 3 || i === 18) continue;
      sum += g.ilvl;
      count += 1;
    }
    return count > 0 ? Math.floor(sum / count) : null;
  }

  function gearMissingSlotsForPlayer(p) {
    var map = state.gearLookup.items;
    if (!map) return null;
    var out = [];
    for (var i = 0; i < 19; i++) {
      var g = p.gearSlots[i];
      if (!g || g.enchant > 0 || !GEAR_COUNTED_SLOT_INDEX[i]) continue;
      var row = map.get(String(g.itemId));
      if (row && row[2] === 1) out.push(i);
    }
    return out;
  }

  function gearMissingSummary(p) {
    if (!p.known || !p.hasGear) return { text: "Missing enchants: not recorded", cls: "gear-missing gear-muted" };
    var lk = state.gearLookup;
    if (lk.itemsState === "ready") {
      var missing = gearMissingSlotsForPlayer(p) || [];
      var n = missing.length;
      return {
        text: n === 0 ? "0 missing enchants" : n + (n === 1 ? " missing enchant" : " missing enchants"),
        cls: "gear-missing " + (n > 0 ? "has-missing" : "none")
      };
    }
    if (lk.itemsState === "idle" || lk.itemsState === "loading") {
      return { text: "Missing enchants: loading...", cls: "gear-missing gear-muted" };
    }
    return { text: "Missing enchants: item lookup unavailable", cls: "gear-missing gear-muted" };
  }

  function gearLoadingBox(title, sub) {
    var box = el("div", "", "panel state-panel gear-loading");
    box.setAttribute("role", "status");
    box.appendChild(el("strong", title));
    if (sub) box.appendChild(el("span", sub, "sub"));
    return box;
  }

  function appendGearCredit(host) {
    var foot = el("div", "", "gear-credit");
    foot.appendChild(document.createTextNode("Item, enchant and spell names from "));
    var a = document.createElement("a");
    a.href = "https://everlookdb.com/data.html";
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "EverlookDB data downloads";
    foot.appendChild(a);
    foot.appendChild(document.createTextNode(". Game content belongs to Blizzard Entertainment."));
    var lk = state.gearLookup;
    if (lk.manifest === null) {
      foot.appendChild(el("div", "Item lookup table not available; showing Item #id.", "gear-credit-note"));
    } else if (lk.itemsState === "unavailable") {
      foot.appendChild(el("div", "Item lookup table could not be loaded; showing Item #id.", "gear-credit-note"));
    }
    host.appendChild(foot);
  }

  function buildGearNote() {
    var note = el("div", "", "gear-note");
    note.appendChild(el("div", "Average item level excludes shirt and tabard; missing enchants counts neck, chest, legs, feet, wrist, hands, back, main hand and off hand.", "gear-note-line"));
    var how = document.createElement("details");
    how.className = "gear-how";
    var summary = document.createElement("summary");
    summary.textContent = "How this is counted";
    how.appendChild(summary);
    var body = el("div", "", "gear-how-body");
    body.appendChild(el("p", "Average item level is the mean item level of equipped slots, excluding shirt and tabard, rounded down."));
    body.appendChild(el("p", "Counted slots: neck, chest, legs, feet, wrist, hands, back, main hand and off hand. A counted slot with an enchantable item and no permanent enchant says Not enchanted in amber. Temporary weapon oils and stones do not count as a permanent enchant."));
    body.appendChild(el("p", "Information only: head, shoulder and ranged show the enchant when there is one and say nothing when empty. Shirt, waist, rings, trinkets, tabard, wands, relics and fishing poles can never carry a counted permanent enchant and show nothing."));
    body.appendChild(el("p", "Items missing from the lookup are never counted as missing enchants. Without the item lookup table, missing enchants are shown as unavailable."));
    how.appendChild(body);
    note.appendChild(how);
    return note;
  }

  function buildGearDetail(p, opts) {
    var detail = el("div", "", "gear-detail");
    var lk = state.gearLookup;
    if (p.hasGear && lk.itemsState === "ready") {
      var missing = gearMissingSlotsForPlayer(p) || [];
      if (missing.length > 0) {
        var names = missing.map(function (idx) { return GEAR_SLOT_LABELS[idx] || ("Slot " + idx); });
        detail.appendChild(el("div", "Missing enchants: " + names.join(", "), "gear-missing-list has-missing"));
      } else {
        detail.appendChild(el("div", "No missing enchants in counted slots.", "gear-missing-list none"));
      }
    } else if (p.hasGear && lk.itemsState === "unavailable") {
      detail.appendChild(el("div", "Item lookup unavailable; cannot check missing enchants.", "gear-missing-list gear-muted"));
    }
    if (opts && opts.showChanges) {
      var cwrap = el("div", "", "gear-changes");
      cwrap.appendChild(el("div", "Slots changed between bosses", "gear-section-label"));
      if (opts.changes && opts.changes.length > 0) {
        for (var ci = 0; ci < opts.changes.length; ci++) {
          var c = opts.changes[ci];
          var line = gearSlotLabel(c.slot) + ": " + (c.fromItemId ? gearItemInfo(c.fromItemId).name : "Empty") +
            " (pull " + c.fromPull + ") to " + (c.toItemId ? gearItemInfo(c.toItemId).name : "Empty") +
            " (pull " + c.toPull + ")";
          cwrap.appendChild(el("div", line, "gear-change-row"));
        }
      } else {
        cwrap.appendChild(el("div", "No slot changes recorded between bosses.", "gear-muted"));
      }
      detail.appendChild(cwrap);
    }
    detail.appendChild(el("div", "Gear", "gear-section-label"));
    var list = el("div", "", "gear-slot-list");
    var shown = 0;
    for (var i = 0; i < 19; i++) {
      var g = p.gearSlots[i];
      if (!g) continue;
      shown += 1;
      var row = el("div", "", "gear-slot-row");
      row.appendChild(el("div", gearSlotLabel(i), "gear-slot-name"));
      var main = el("div", "", "gear-slot-main");
      var info = gearItemInfo(g.itemId);
      var qClass = info.quality === null ? "" : " gear-q-" + info.quality;
      main.appendChild(el("span", info.name, "gear-item-name" + qClass));
      main.appendChild(el("span", "ilvl " + fmt(g.ilvl), "gear-item-ilvl"));
      row.appendChild(main);
      var meta = el("div", "", "gear-slot-meta");
      var metaParts = [];
      if (g.enchant > 0) {
        metaParts.push({ text: "Enchant: " + gearEnchantInfo(g.enchant).name, cls: "gear-enchant" });
      } else if (GEAR_COUNTED_SLOT_INDEX[i] && state.gearLookup.items) {
        var itemRow = state.gearLookup.items.get(String(g.itemId));
        if (itemRow && itemRow[2] === 1) {
          metaParts.push({ text: "Not enchanted", cls: "gear-enchant-missing" });
        }
      }
      if (g.tempEnchant > 0) {
        metaParts.push({ text: "Temp: " + gearEnchantInfo(g.tempEnchant).name, cls: "gear-temp" });
      }
      for (var mp = 0; mp < metaParts.length; mp++) {
        if (mp > 0) meta.appendChild(document.createTextNode(" · "));
        meta.appendChild(el("span", metaParts[mp].text, metaParts[mp].cls));
      }
      row.appendChild(meta);
      list.appendChild(row);
    }
    if (shown === 0) detail.appendChild(el("div", "Gear not recorded.", "gear-muted"));
    else detail.appendChild(list);
    detail.appendChild(el("div", "Talents", "gear-section-label"));
    if (p.talents.length === 0) {
      detail.appendChild(el("div", "Talents not recorded.", "gear-muted"));
    } else {
      var tlist = el("div", "", "gear-talent-list");
      for (var ti = 0; ti < p.talents.length; ti++) {
        var t = p.talents[ti];
        var tinfo = gearTalentInfo(t[1]);
        var name = tinfo ? tinfo.name : "Talent #" + t[1];
        var rankText = tinfo && tinfo.maxRanks > 0 ? t[2] + "/" + tinfo.maxRanks : "rank " + t[2];
        var trow = el("div", "", "gear-talent-row");
        trow.appendChild(el("span", name, "gear-talent-name"));
        trow.appendChild(el("span", rankText, "gear-talent-rank"));
        tlist.appendChild(trow);
      }
      detail.appendChild(tlist);
    }
    return detail;
  }

  function gearSlotLabel(idx) {
    return GEAR_SLOT_LABELS[idx] || ("Slot " + idx);
  }

  function buildGearPlayerRow(host, p, opts) {
    opts = opts || {};
    var open = p.known && gearIsOpen(p.name);
    var wrap = el("div", "", "gear-player" + (open ? " open" : ""));
    if (!p.known) {
      var empty = el("div", "", "gear-row gear-row-empty");
      var etop = el("div", "", "gear-row-top");
      etop.appendChild(el("span", p.name, "who gear-player-name " + classCss(p.cls)));
      etop.appendChild(el("span", "Gear not recorded", "gear-muted"));
      etop.appendChild(el("span", "World buffs not recorded", "gear-muted"));
      empty.appendChild(etop);
      if (opts.summary && opts.summary.length > 0) {
        var erow = el("div", "", "gear-row-buffs");
        for (var si = 0; si < opts.summary.length; si++) erow.appendChild(el("span", opts.summary[si].text, opts.summary[si].cls || "gear-muted"));
        empty.appendChild(erow);
      }
      wrap.appendChild(empty);
      host.appendChild(wrap);
      return;
    }
    var detailId = "gear-detail-" + (opts.idPrefix || "p") + "-" + (opts.idx || 0);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gear-row";
    btn.setAttribute("data-gear-player", p.name);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.setAttribute("aria-controls", detailId);
    var top = el("div", "", "gear-row-top");
    var caret = el("span", open ? "▾" : "▸", "gear-caret");
    caret.setAttribute("aria-hidden", "true");
    top.appendChild(caret);
    top.appendChild(el("span", p.name, "who gear-player-name " + classCss(p.cls)));
    if (p.hasGear) {
      var avg = gearAverageForPlayer(p);
      if (avg !== null) {
        var avgEl = el("span", "Avg item level " + fmt(avg), "gear-avg");
        avgEl.title = "Mean item level of equipped slots, excluding shirt and tabard, rounded down";
        top.appendChild(avgEl);
      } else {
        top.appendChild(el("span", "Avg item level not recorded", "gear-avg gear-muted"));
      }
    } else {
      top.appendChild(el("span", "Gear not recorded", "gear-avg gear-muted"));
    }
    var miss = gearMissingSummary(p);
    top.appendChild(el("span", miss.text, miss.cls));
    if (opts.summary && opts.summary.length > 0) {
      for (var s = 0; s < opts.summary.length; s++) {
        top.appendChild(el("span", opts.summary[s].text, opts.summary[s].cls || "gear-row-extra"));
      }
    }
    btn.appendChild(top);
    var buffsRow = el("div", "", "gear-row-buffs");
    if (p.worldBuffs.length > 0) {
      for (var b = 0; b < p.worldBuffs.length; b++) buffsRow.appendChild(gearBuffChip(p.worldBuffs[b]));
    } else {
      buffsRow.appendChild(el("span", "No world buffs at pull", "gear-muted"));
    }
    for (var l = 0; l < p.losses.length; l++) {
      buffsRow.appendChild(el("span", gearLossText(p.losses[l]), "gear-loss"));
    }
    btn.appendChild(buffsRow);
    btn.addEventListener("click", function () { toggleGearRow(p.name); });
    wrap.appendChild(btn);
    if (open) {
      var detail = buildGearDetail(p, opts);
      detail.id = detailId;
      detail.setAttribute("role", "region");
      detail.setAttribute("aria-label", p.name + " gear and talents");
      wrap.appendChild(detail);
    }
    host.appendChild(wrap);
  }

  function renderGearTab(data) {
    if (!gearBodyEl) return;
    if (isOverviewView() || isGroupView()) {
      renderOverviewGear();
      return;
    }
    var n = selectedPullNumber();
    if (n === null) {
      renderOverviewGear();
      return;
    }
    gearBodyEl.textContent = "";
    ensureLookupItems();
    var panel = el("div", "", "panel gear-panel");
    var head = el("div", "", "panel-head");
    var htext = el("div", "", "panel-head-text");
    htext.appendChild(el("h2", "GEAR & WORLD BUFFS"));
    head.appendChild(htext);
    panel.appendChild(head);
    var lazy = state.lazy.get(n);
    if (!lazy || !lazy.gearLoaded) {
      loadPullGear(n).then(scheduleGearRender);
      panel.appendChild(gearLoadingBox("Loading gear and world buffs...", "Parsing this pull for gear, talents and world buffs."));
      gearBodyEl.appendChild(panel);
      appendGearCredit(gearBodyEl);
      return;
    }
    if (!lazy.gear) {
      panel.appendChild(gearLoadingBox("Gear and world buffs unavailable", "This pull could not be parsed for gear and world buffs."));
      gearBodyEl.appendChild(panel);
      appendGearCredit(gearBodyEl);
      return;
    }
    var players = safeGearView(lazy.gear);
    players.sort(function (a, b) { return compareText(a.name, b.name); });
    htext.appendChild(el("span", players.length + (players.length === 1 ? " player" : " players"), "panel-sub"));
    panel.appendChild(buildGearNote());
    var list = el("div", "", "gear-list");
    var anyOpen = false;
    for (var i = 0; i < players.length; i++) {
      if (players[i].known && gearIsOpen(players[i].name)) anyOpen = true;
      buildGearPlayerRow(list, players[i], { idx: i, idPrefix: isTrashId(n) ? "trash" + (-n) : "pull" + n });
    }
    if (players.length === 0) panel.appendChild(el("div", "Gear not recorded for any player in this pull.", "empty"));
    else panel.appendChild(list);
    gearBodyEl.appendChild(panel);
    if (anyOpen) ensureLookupNames();
    appendGearCredit(gearBodyEl);
  }

  function pullLabelForGear(n) {
    if (isTrashId(n)) return "Trash " + (-n);
    var data = state.parsed.get(n);
    var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : {};
    return cleanStr(enc.name) || pullDisplayLabel(n) || ("Pull " + n);
  }

  function buildGearChanges(snapshots) {
    var changes = [];
    for (var i = 1; i < snapshots.length; i++) {
      var prev = snapshots[i - 1];
      var cur = snapshots[i];
      for (var slot = 0; slot < 19; slot++) {
        var a = prev.player.gearSlots[slot];
        var b = cur.player.gearSlots[slot];
        var aId = a ? a.itemId : 0;
        var bId = b ? b.itemId : 0;
        if (aId !== bId) {
          changes.push({
            slot: slot, fromItemId: aId, toItemId: bId,
            fromPull: prev.n, toPull: cur.n
          });
        }
      }
    }
    return changes;
  }

  function renderOverviewGear() {
    if (!gearBodyEl) return;
    gearBodyEl.textContent = "";
    ensureLookupItems();
    if (state.pulls.length === 0) {
      gearBodyEl.appendChild(gearLoadingBox("No pulls uploaded yet.", "Gear and world buffs will appear once pulls are available."));
      appendGearCredit(gearBodyEl);
      return;
    }
    var prog = overviewProgress("bosses");
    if (!prog.complete && !state.tabShownComplete["overview:gear"]) {
      gearBodyEl.appendChild(gearLoadingBox("Loading gear and world buffs...", prog.text));
      appendGearCredit(gearBodyEl);
      return;
    }
    var entries = [];
    var allReady = true;
    var gearLoadedCount = 0;
    for (var i = 0; i < state.pulls.length; i++) {
      var n = state.pulls[i];
      var label = pullLabelForGear(n);
      var data = state.parsed.get(n);
      var lazy = state.lazy.get(n);
      if (!data) {
        if (state.failed.has(n) && state.failed.get(n).permanent) {
          entries.push({ n: n, label: label, failed: true, loading: false, view: null, main: null });
        } else {
          entries.push({ n: n, label: label, failed: false, loading: true, view: null, main: null });
          allReady = false;
        }
        continue;
      }
      if (!lazy || !lazy.gearLoaded) {
        loadPullGear(n).then(scheduleGearRender);
        entries.push({ n: n, label: label, failed: false, loading: true, view: null, main: data });
        allReady = false;
        continue;
      }
      gearLoadedCount += 1;
      entries.push({ n: n, label: label, failed: !lazy.gear, loading: false, view: lazy.gear ? safeGearView(lazy.gear) : null, main: data });
    }
    if (allReady) state.gearOverviewReady = true;
    if (!allReady && !state.gearOverviewReady) {
      gearBodyEl.appendChild(gearLoadingBox("Loading gear and world buffs...", "Loaded gear for " + gearLoadedCount + " of " + state.pulls.length + " pulls."));
      appendGearCredit(gearBodyEl);
      return;
    }
    var byName = new Map();
    for (var ei = 0; ei < entries.length; ei++) {
      var entry = entries[ei];
      var players = entry.view || [];
      for (var pi = 0; pi < players.length; pi++) {
        var p = players[pi];
        var agg = byName.get(p.name);
        if (!agg) {
          agg = { name: p.name, cls: p.cls || state.classes.get(p.name) || "", snaps: [], byPull: new Map() };
          byName.set(p.name, agg);
        }
        if (!agg.cls && p.cls) agg.cls = p.cls;
        agg.byPull.set(entry.n, p);
        if (p.known && p.hasGear) agg.snaps.push({ n: entry.n, label: entry.label, player: p });
      }
    }
    var aggregates = Array.from(byName.values());
    aggregates.sort(function (a, b) { return compareText(a.name, b.name); });
    var panel = el("div", "", "panel gear-panel");
    var head = el("div", "", "panel-head");
    var htext = el("div", "", "panel-head-text");
    htext.appendChild(el("h2", "GEAR & WORLD BUFFS"));
    htext.appendChild(el("span", aggregates.length + (aggregates.length === 1 ? " player" : " players"), "panel-sub"));
    head.appendChild(htext);
    panel.appendChild(head);
    panel.appendChild(buildGearNote());
    var anyOpen = false;
    var list = el("div", "", "gear-list");
    var profiles = new Map();
    for (var ai = 0; ai < aggregates.length; ai++) {
      var a = aggregates[ai];
      var changes = buildGearChanges(a.snaps);
      var latest = a.snaps.length > 0 ? a.snaps[a.snaps.length - 1] : null;
      var profile;
      if (latest) {
        profile = latest.player;
      } else {
        profile = {
          name: a.name, cls: a.cls, known: false, hasGear: false,
          gearSlots: new Array(19), worldBuffs: [], losses: [], talents: []
        };
      }
      profiles.set(a.name, { profile: profile, changes: changes, snaps: a.snaps, latest: latest });
      var summary = [];
      if (latest) {
        summary.push({ text: "Latest from pull " + latest.n + " (" + latest.label + ")", cls: "gear-row-extra" });
        if (changes.length > 0) {
          var changedNames = [];
          for (var ci = 0; ci < changes.length; ci++) {
            var sname = gearSlotLabel(changes[ci].slot);
            if (changedNames.indexOf(sname) === -1) changedNames.push(sname);
          }
          summary.push({ text: "Changed slots: " + changedNames.join(", "), cls: "gear-row-extra gear-changed" });
        } else if (a.snaps.length > 1) {
          summary.push({ text: "No slot changes between bosses", cls: "gear-row-extra gear-muted" });
        }
      } else {
        summary.push({ text: "Gear not recorded", cls: "gear-row-extra gear-muted" });
      }
      if (profile.known && gearIsOpen(a.name)) anyOpen = true;
      buildGearPlayerRow(list, profile, {
        idx: ai, idPrefix: "overview", summary: summary,
        changes: changes, showChanges: true
      });
    }
    if (aggregates.length === 0) panel.appendChild(el("div", "Gear not recorded for any player in this run.", "empty"));
    else panel.appendChild(list);
    if (anyOpen) ensureLookupNames();
    // Player by boss world buff grid.
    var gridPanel = el("div", "", "panel gear-grid-panel");
    var ghead = el("div", "", "panel-head");
    var ghtext = el("div", "", "panel-head-text");
    ghtext.appendChild(el("h2", "WORLD BUFFS BY BOSS"));
    ghtext.appendChild(el("span", "Buff chips at pull and losses in plain words", "panel-sub"));
    ghead.appendChild(ghtext);
    gridPanel.appendChild(ghead);
    var scroll = el("div", "", "gear-grid-scroll");
    var table = el("table", "", "data gear-grid");
    var thead = document.createElement("thead");
    var hr = document.createElement("tr");
    hr.appendChild(el("th", "Player"));
    for (var ci2 = 0; ci2 < entries.length; ci2++) {
      var th = document.createElement("th");
      th.appendChild(el("span", entries[ci2].label, "gear-grid-boss"));
      th.appendChild(el("span", "Pull " + entries[ci2].n, "gear-grid-pull"));
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    var tbody = document.createElement("tbody");
    for (var ri = 0; ri < aggregates.length; ri++) {
      var ag = aggregates[ri];
      var tr = document.createElement("tr");
      tr.className = "gear-grid-row";
      var pcell = document.createElement("td");
      pcell.className = "gear-grid-player-cell";
      pcell.appendChild(el("span", ag.name, "who " + classCss(ag.cls)));
      tr.appendChild(pcell);
      for (var cj = 0; cj < entries.length; cj++) {
        var e = entries[cj];
        var cell = document.createElement("td");
        cell.className = "gear-grid-cell";
        cell.setAttribute("data-label", "Pull " + e.n + " · " + e.label);
        if (e.loading) {
          cell.appendChild(el("span", "Loading...", "gear-muted"));
        } else if (e.failed || !e.view) {
          cell.appendChild(el("span", "Not recorded", "gear-muted"));
        } else {
          var pl = ag.byPull.get(e.n);
          if (!pl || !pl.known) {
            cell.appendChild(el("span", "Not recorded", "gear-muted"));
          } else if (pl.worldBuffs.length === 0 && pl.losses.length === 0) {
            cell.appendChild(el("span", "No world buffs", "gear-muted"));
          } else {
            var cwrap = el("div", "", "gear-grid-cell-inner");
            for (var bi2 = 0; bi2 < pl.worldBuffs.length; bi2++) cwrap.appendChild(gearBuffChip(pl.worldBuffs[bi2]));
            for (var li2 = 0; li2 < pl.losses.length; li2++) cwrap.appendChild(el("span", gearLossText(pl.losses[li2]), "gear-loss"));
            cell.appendChild(cwrap);
          }
        }
        tr.appendChild(cell);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    gridPanel.appendChild(scroll);
    gearBodyEl.appendChild(panel);
    gearBodyEl.appendChild(gridPanel);
    appendGearCredit(gearBodyEl);
  }

  function loadPullGear(n) {
    var entry = lazyFor(n);
    if (entry.gearLoaded) return Promise.resolve(entry.gear || null);
    if (entry.gearPromise) return entry.gearPromise;
    entry.gearPromise = parseLazyOrNull(n, "gear", "").then(function (data) {
      entry.gearLoaded = true;
      entry.gear = data;
      entry.gearPromise = null;
      return data;
    }, function () {
      entry.gearLoaded = true;
      entry.gear = null;
      entry.gearPromise = null;
      return null;
    });
    return entry.gearPromise;
  }

  function gearPlayerHref(name) {
    var view = (isOverviewView() || isGroupView()) ? null : selectedPullNumber();
    return hashForState(view, "gear", name);
  }

  function navigateToGearPlayer(name) {
    if (!name) return;
    var view = (isOverviewView() || isGroupView()) ? null : selectedPullNumber();
    state.selected = view;
    state.tab = "gear";
    state.following = false;
    setGearOpenFor(view, name, true);
    closeDetail(true);
    setHoverIndex(-1);
    syncHash(false);
    render();
    pump();
  }

  // ── Detail view ─────────────────────────────────────────────────────────

  function findPlayer(players, name) {
    for (var i = 0; i < players.length; i++) {
      if (players[i].name === name) return players[i];
    }
    return null;
  }

  function buildTable(columns, rows, tableClass) {
    var wrap = el("div", "", "table-scroll");
    var table = el("table", "", "data" + (tableClass ? " " + tableClass : ""));
    var thead = document.createElement("thead");
    var headRow = document.createElement("tr");
    for (var c = 0; c < columns.length; c++) {
      headRow.appendChild(el("th", columns[c].label, columns[c].cls || ""));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = document.createElement("tbody");
    for (var r = 0; r < rows.length; r++) {
      var tr = document.createElement("tr");
      for (var k = 0; k < rows[r].length; k++) {
        var cell = rows[r][k];
        var td = el("td", "", (columns[k] && columns[k].cls) || "");
        if (cell && cell.nodeType === 1) td.appendChild(cell);
        else if (cell !== undefined && cell !== null) td.textContent = String(cell);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function abilityCell(spell, isPet) {
    var span = el("span", spell);
    if (isPet) span.appendChild(el("span", "pet", "pet-tag"));
    return span;
  }

  function teammateNames(players) {
    var set = new Set();
    for (var i = 0; i < players.length; i++) set.add(players[i].name);
    return set;
  }

  function appendRelationTag(node, name, playerName, teammateSet) {
    if (!name || !teammateSet.has(name)) return node;
    if (name === playerName) node.appendChild(el("span", "self", "team-tag"));
    else node.appendChild(el("span", "teammate", "team-tag"));
    return node;
  }

  function friendlyNameCell(name, playerName, teammateSet) {
    var span = el("span", name);
    return appendRelationTag(span, name, playerName, teammateSet);
  }

  function detailSection(title, subText, content) {
    var section = el("section", "", "detail-section");
    section.appendChild(el("h3", title));
    if (subText) section.appendChild(el("span", subText, "section-sub"));
    section.appendChild(content);
    return section;
  }

  function buildDamageSection(p, duration) {
    var abilities = p.abilities.slice().sort(function (a, b) {
      return b[1] - a[1] || a[0].localeCompare(b[0]);
    });
    var total = p.damage;
    var sub = fmt(total) + " total · " + fmtPerSecond(total, duration) + " DPS · " + fmt(abilities.length) + " abilities";
    if (abilities.length === 0) return detailSection("Damage by ability", sub, el("div", "No damage recorded.", "detail-empty"));
    var columns = [
      { label: "Ability", cls: "ability" },
      { label: "Total", cls: "num" },
      { label: "Share", cls: "num" },
      { label: "Hits", cls: "num" },
      { label: "Crit %", cls: "num" },
      { label: "Avg", cls: "num" }
    ];
    var rows = [];
    for (var i = 0; i < abilities.length; i++) {
      var a = abilities[i];
      var hits = a[2];
      var crits = a[3];
      var critPct = hits > 0 ? (crits / hits) * 100 : 0;
      var avg = hits > 0 ? Math.round(a[1] / hits) : 0;
      rows.push([
        abilityCell(a[0], a[5] === 1),
        fmt(a[1]),
        makeShareBar(fmtPct(a[1], total)),
        fmt(hits),
        fmtOne(critPct) + "%",
        fmt(avg)
      ]);
    }
    return detailSection("Damage by ability", sub, buildTable(columns, rows));
  }

  function buildFriendlyDamageSection(p, duration) {
    var abilities = p.friendlyAbilities.slice().sort(function (a, b) {
      return b[1] - a[1] || a[0].localeCompare(b[0]);
    });
    var total = p.friendlyDamage;
    var sub = fmt(total) + " to teammates · excluded from damage done";
    if (abilities.length === 0) {
      return detailSection("Friendly damage", sub, el("div", "Friendly player damage recorded.", "detail-empty"));
    }
    var columns = [
      { label: "Ability", cls: "ability" },
      { label: "Total", cls: "num" },
      { label: "Share", cls: "num" },
      { label: "Hits", cls: "num" },
      { label: "Crit %", cls: "num" },
      { label: "Avg", cls: "num" }
    ];
    var rows = [];
    for (var i = 0; i < abilities.length; i++) {
      var a = abilities[i];
      var hits = a[2];
      var crits = a[3];
      rows.push([
        abilityCell(a[0], a[5] === 1),
        fmt(a[1]),
        makeShareBar(fmtPct(a[1], total)),
        fmt(hits),
        fmtOne(hits > 0 ? (crits / hits) * 100 : 0) + "%",
        fmt(hits > 0 ? Math.round(a[1] / hits) : 0)
      ]);
    }
    return detailSection("Friendly damage", sub, buildTable(columns, rows, "friendly-table"));
  }

  function buildHealingSection(p, duration) {
    var abilities = p.healingAbilities.slice().sort(function (a, b) {
      return b[2] - a[2] || b[1] - a[1] || a[0].localeCompare(b[0]);
    });
    var rawTotal = 0;
    var effTotal = 0;
    var ohTotal = 0;
    for (var i = 0; i < abilities.length; i++) {
      rawTotal += abilities[i][1];
      effTotal += abilities[i][2];
      ohTotal += abilities[i][3];
    }
    var totalEffective = p.effectiveHealing > 0 ? p.effectiveHealing : effTotal;
    var sub = fmt(totalEffective) + " effective · " + fmt(rawTotal) + " raw · " +
      fmt(ohTotal) + " overheal · " + fmtPerSecond(totalEffective, duration) + " HPS";
    if (abilities.length === 0) return detailSection("Healing by ability", sub, el("div", "No healing recorded.", "detail-empty"));
    var columns = [
      { label: "Ability", cls: "ability" },
      { label: "Effective", cls: "num" },
      { label: "Raw", cls: "num" },
      { label: "Overheal", cls: "num" },
      { label: "Share", cls: "num" },
      { label: "Hits", cls: "num" },
      { label: "Crit %", cls: "num" },
      { label: "Avg Eff", cls: "num" }
    ];
    var rows = [];
    for (var k = 0; k < abilities.length; k++) {
      var a = abilities[k];
      var effective = a[2];
      var raw = a[1];
      var overheal = a[3];
      var hits = a[4];
      var crits = a[5];
      var critPct = hits > 0 ? (crits / hits) * 100 : 0;
      var avg = hits > 0 ? Math.round(effective / hits) : 0;
      rows.push([
        abilityCell(a[0], false),
        fmt(effective),
        fmt(raw),
        fmt(overheal),
        makeShareBar(fmtPct(effective, totalEffective)),
        fmt(hits),
        fmtOne(critPct) + "%",
        fmt(avg)
      ]);
    }
    return detailSection("Healing by ability", sub, buildTable(columns, rows, "healing-table"));
  }

  function buildDamageTakenSection(p, duration, teammateSet) {
    var groups = p.damageTakenBy.slice().sort(function (a, b) {
      var ta = 0, tb = 0;
      for (var i = 0; i < a[1].length; i++) ta += a[1][i][1];
      for (var j = 0; j < b[1].length; j++) tb += b[1][j][1];
      return tb - ta || a[0].localeCompare(b[0]);
    });
    var sectionSub = fmt(p.damageTaken) + " taken · " + fmtPerSecond(p.damageTaken, duration) + "/s · " +
      fmt(groups.length) + (groups.length === 1 ? " source" : " sources");
    var body = el("div", "");
    if (groups.length === 0) {
      body.appendChild(el("div", "No damage taken recorded.", "detail-empty"));
      return detailSection("Damage taken by attacker", sectionSub, body);
    }
    var columns = [
      { label: "Ability", cls: "ability" },
      { label: "Total", cls: "num" },
      { label: "Hits", cls: "num" },
      { label: "Avg", cls: "num" },
      { label: "Crit %", cls: "num" },
      { label: "Absorb", cls: "num" },
      { label: "Resist", cls: "num" },
      { label: "Block", cls: "num" },
      { label: "Crush", cls: "num" },
      { label: "Glance", cls: "num" }
    ];
    for (var g = 0; g < groups.length; g++) {
      var srcName = groups[g][0];
      var abilities = groups[g][1].slice().sort(function (a, b) {
        return b[1] - a[1] || a[0].localeCompare(b[0]);
      });
      var srcTotal = 0;
      for (var s = 0; s < abilities.length; s++) srcTotal += abilities[s][1];
      var group = el("div", "", "taken-group");
      var head = el("div", "", "taken-source");
      var srcNode = el("span", srcName, "src-name");
      appendRelationTag(srcNode, srcName, p.name, teammateSet);
      head.appendChild(srcNode);
      head.appendChild(el("span", fmt(srcTotal) + " (" + fmtOne(fmtPct(srcTotal, p.damageTaken)) + "%)", "src-total"));
      group.appendChild(head);
      var rows = [];
      for (var r = 0; r < abilities.length; r++) {
        var a = abilities[r];
        var total = a[1];
        var hits = a[2];
        var crits = a[3];
        var avg = hits > 0 ? Math.round(total / hits) : 0;
        var critPct = hits > 0 ? (crits / hits) * 100 : 0;
        rows.push([
          abilityCell(a[0], false),
          fmt(total),
          fmt(hits),
          fmt(avg),
          fmtOne(critPct) + "%",
          a[5] > 0 ? fmt(a[5]) : "-",
          a[6] > 0 ? fmt(a[6]) : "-",
          a[7] > 0 ? fmt(a[7]) : "-",
          a[8] > 0 ? fmt(a[8]) : "-",
          a[9] > 0 ? fmt(a[9]) : "-"
        ]);
      }
      group.appendChild(buildTable(columns, rows));
      body.appendChild(group);
    }
    return detailSection("Damage taken by attacker and ability", sectionSub, body);
  }

  function buildDeathsSection(data, playerName, teammateSet) {
    var deaths = safeDeaths(data).filter(function (d) { return d.player === playerName; });
    var sub = fmt(deaths.length) + (deaths.length === 1 ? " death" : " deaths") + " · last 10 seconds collapsed";
    var section = el("section", "", "detail-section");
    section.appendChild(el("h3", "Deaths"));
    section.appendChild(el("span", sub, "section-sub"));
    if (deaths.length === 0) {
      section.appendChild(el("div", "No deaths recorded.", "detail-empty"));
      return section;
    }
    for (var i = 0; i < deaths.length; i++) {
      var d = deaths[i];
      var details = document.createElement("details");
      details.className = "death-recap";
      var summary = document.createElement("summary");
      summary.appendChild(el("span", fmtClock(d.t), "recap-time"));
      var killerWrap = el("span", "", "recap-kill");
      killerWrap.appendChild(el("span", "Killed by ", "recap-label"));
      if (d.killer !== null) {
        killerWrap.appendChild(el("span", d.killer, "recap-val"));
        appendRelationTag(killerWrap, d.killer, playerName, teammateSet);
      } else {
        killerWrap.appendChild(el("span", "Unknown", "recap-val"));
      }
      summary.appendChild(killerWrap);
      var blowWrap = el("span", "", "recap-blow");
      blowWrap.appendChild(el("span", "Blow ", "recap-label"));
      blowWrap.appendChild(el("span", d.ability !== null ? d.ability : "—", "recap-val"));
      summary.appendChild(blowWrap);
      var dmgWrap = el("span", "", "recap-amount");
      dmgWrap.appendChild(el("span", "Damage ", "recap-label"));
      dmgWrap.appendChild(el("span", d.amount !== null ? fmt(d.amount) : "—", "recap-val"));
      summary.appendChild(dmgWrap);
      details.appendChild(summary);
      if (d.recap.length === 0) {
        details.appendChild(el("div", "No damage or healing on this player in the last 10 seconds.", "detail-empty recap-empty"));
      } else {
        var columns = [
          { label: "Time", cls: "num" },
          { label: "Type", cls: "" },
          { label: "Source", cls: "" },
          { label: "Ability", cls: "ability" },
          { label: "Amount", cls: "num" }
        ];
        var rows = [];
        for (var r = 0; r < d.recap.length && r < 32; r++) {
          var ev = d.recap[r];
          var typeNode = el("span", ev[1] ? "Healing" : "Damage", "recap-type " + (ev[1] ? "heal" : "dmg"));
          var amountNode = el("span", fmt(ev[4]));
          if (ev[5]) amountNode.appendChild(el("span", "crit", "crit-tag"));
          rows.push([
            fmtClockFine(ev[0]),
            typeNode,
            friendlyNameCell(ev[2], playerName, teammateSet),
            ev[3],
            amountNode
          ]);
        }
        details.appendChild(buildTable(columns, rows, "recap-table"));
      }
      section.appendChild(details);
    }
    return section;
  }

  function detailSource() {
    var n = selectedPullNumber();
    if (state.detailScope === "combined" || isGroupView() || isOverviewView()) {
      var parsed = selectedParsedForMeters();
      var merged = aggregatePulls(parsed);
      return {
        scope: "combined",
        players: merged.players,
        duration: merged.fightTime,
        deathsData: { deaths: merged.deathsList },
        pulls: parsed,
        merged: merged,
        data: null,
        n: null
      };
    }
    var data = n !== null ? state.parsed.get(n) : null;
    if (!data) return null;
    return {
      scope: "pull",
      players: safePlayers(data),
      duration: durationOf(data),
      deathsData: data,
      pulls: [{ n: n, data: data }],
      data: data,
      n: n
    };
  }

  function detailLazyData() {
    var src = detailSource();
    if (!src || src.scope !== "pull" || src.n === null || !state.detailName) return null;
    var entry = state.lazy.get(src.n);
    if (!entry || !entry.detailCache) return null;
    return entry.detailCache.get(state.detailName) || null;
  }

  function buildInfoSection(info) {
    var parts = [];
    if (info.itemLevel !== null && info.itemLevel !== undefined) parts.push({ text: "Item level " + fmt(info.itemLevel) });
    if (info.gearText) parts.push({ text: info.gearText, gearLink: true });
    if (info.guild) parts.push({ text: "Guild " + info.guild });
    if (info.race) parts.push({ text: info.race });
    if (info.spec) parts.push({ text: info.spec });
    if (parts.length === 0) return null;
    var row = el("div", "", "section-sub");
    for (var i = 0; i < parts.length; i++) {
      if (i > 0) row.appendChild(document.createTextNode(" · "));
      if (parts[i].gearLink && state.detailName) {
        var playerName = state.detailName;
        var link = document.createElement("a");
        link.href = gearPlayerHref(playerName);
        link.className = "detail-gear-link";
        link.textContent = parts[i].text;
        link.addEventListener("click", function (ev) {
          ev.preventDefault();
          navigateToGearPlayer(playerName);
        });
        row.appendChild(link);
      } else {
        row.appendChild(document.createTextNode(parts[i].text));
      }
    }
    return row;
  }

  function buildOpenerSection(opener) {
    if (!opener || typeof opener !== "object") return null;
    var dmg = safeArray(opener.damage);
    var heal = safeArray(opener.healing);
    if (dmg.length === 0 && heal.length === 0) return null;
    var body = el("div", "", "opener-list");
    for (var i = 0; i < dmg.length; i++) {
      var d = dmg[i];
      var line = el("div", "", "cons-row");
      line.appendChild(el("span", fmtOne(toNum(d.delay)) + "s", "cons-time"));
      line.appendChild(el("span", d.spell + (d.crit ? " (crit)" : ""), "cons-use"));
      line.appendChild(el("span", fmt(d.amount), "cons-player"));
      body.appendChild(line);
    }
    for (var j = 0; j < heal.length; j++) {
      var h = heal[j];
      var hline = el("div", "", "cons-row");
      hline.appendChild(el("span", fmtOne(toNum(h.delay)) + "s", "cons-time"));
      hline.appendChild(el("span", h.spell + (h.crit ? " (crit)" : ""), "cons-use"));
      hline.appendChild(el("span", fmt(h.amount), "cons-player"));
      body.appendChild(hline);
    }
    return detailSection("Opener", "First actions in the opening seconds", body);
  }

  function buildMitigationSection(p) {
    var m = p.mitigation;
    if (!(m.totalIncoming > 0) && m.defensiveBuffs.length === 0) return null;
    var body = el("div", "");
    var stats = el("div", "incoming " + fmt(m.totalIncoming) + " · mitigated " + fmt(m.totalMitigated) + " (" + fmtOne(m.mitigationPct) + "%) · taken " + fmt(m.damageTaken), "section-sub");
    body.appendChild(stats);
    var columns = [
      { label: "Metric", cls: "ability" },
      { label: "Value", cls: "num" }
    ];
    var rows = [
      ["Armor mitigated", fmt(m.armorMitigated)],
      ["Blocked", fmt(m.blocked)],
      ["Absorbed", fmt(m.absorbed)],
      ["Resisted", fmt(m.resisted)],
      ["Landed hits", fmt(m.landedHits) + " (" + fmtOne(m.critPct) + "% crit, " + fmtOne(m.crushPct) + "% crush)"],
      ["Blocks", fmt(m.totalBlocks) + " (" + fmtOne(m.blockPct) + "%)"],
      ["Dodges / Parries / Misses", fmt(m.dodges) + " / " + fmt(m.parries) + " / " + fmt(m.misses)],
      ["Full resists / absorbs / blocks", fmt(m.fullResists) + " / " + fmt(m.fullAbsorbs) + " / " + fmt(m.fullBlocks)],
      ["Avoidance", fmt(m.avoided) + " of " + fmt(m.totalSwings) + " swings (" + fmtOne(m.avoidancePct) + "%)"]
    ];
    body.appendChild(buildTable(columns, rows));
    if (m.defensiveBuffs.length > 0) {
      body.appendChild(el("div", "Defensive buffs", "section-sub"));
      var dcols = [
        { label: "Buff", cls: "ability" },
        { label: "Uptime", cls: "num" },
        { label: "Gains", cls: "num" },
        { label: "Fades", cls: "num" }
      ];
      var drows = m.defensiveBuffs.slice(0, 20).map(function (b) {
        return [b[0], fmtOne(b[1] * 100) + "%", fmt(b[2]), fmt(b[3])];
      });
      body.appendChild(buildTable(dcols, drows));
    }
    return detailSection("Mitigation", "Damage avoided, blocked and absorbed", body);
  }

  function buildHealingTakenSection(p, lazyDetail) {
    var lh = lazyDetail && lazyDetail.healingTaken && typeof lazyDetail.healingTaken === "object" ? lazyDetail.healingTaken : null;
    var raw = lh ? nonNeg(lh.raw) : p.healingTaken;
    var eff = lh ? nonNeg(lh.effective) : p.effectiveHealingTaken;
    var oh = lh ? nonNeg(lh.overheal) : p.overhealingTaken;
    var byHealer = lh && Array.isArray(lh.byHealer) ? lh.byHealer : [];
    if (!(raw > 0) && !(eff > 0) && !(oh > 0) && byHealer.length === 0) return null;
    var body = el("div", "");
    body.appendChild(el("div", fmt(eff) + " effective · " + fmt(raw) + " raw · " + fmt(oh) + " overheal", "section-sub"));
    if (byHealer.length > 0) {
      var columns = [
        { label: "Healer", cls: "ability" },
        { label: "Spell", cls: "ability" },
        { label: "Effective", cls: "num" },
        { label: "Raw", cls: "num" },
        { label: "Overheal", cls: "num" },
        { label: "Hits", cls: "num" }
      ];
      var rows = [];
      for (var i = 0; i < byHealer.length; i++) {
        var healer = byHealer[i];
        if (!Array.isArray(healer)) continue;
        var spells = safeArray(healer[1]);
        for (var j = 0; j < spells.length; j++) {
          var s = spells[j];
          if (!Array.isArray(s)) continue;
          rows.push([String(healer[0]), String(s[0]), fmt(nonNeg(s[2])), fmt(nonNeg(s[1])), fmt(nonNeg(s[3])), fmt(nonNeg(s[4]))]);
        }
      }
      body.appendChild(buildTable(columns, rows));
    }
    return detailSection("Healing taken", "Healing received from teammates", body);
  }

  function collectPlayerSpellEvents(pulls, key, playerName) {
    var out = [];
    var list = Array.isArray(pulls) ? pulls : [];
    for (var pi = 0; pi < list.length; pi++) {
      var pull = list[pi];
      var evs = safeTimedEvents(pull && pull.data, key);
      for (var ei = 0; ei < evs.length; ei++) {
        var e = evs[ei];
        if (cleanStr(e[1]) !== playerName) continue;
        out.push({
          t: nonNeg(e[0]),
          spell: cleanStr(e[3]) || "Unknown",
          target: cleanStr(e[2]) || "Unknown",
          pull: pull.n
        });
      }
    }
    return out;
  }

  function sortedCountRows(map) {
    var rows = [];
    map.forEach(function (count, name) { rows.push([name, count]); });
    rows.sort(function (a, b) {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    return rows;
  }

  function buildSpellTargetBreakdown(playerName, pulls, key, label) {
    var events = collectPlayerSpellEvents(pulls, key, playerName);
    var root = el("div", "", "detail-breakdown detail-" + key);
    root.appendChild(el("div", "Total " + label + ": " + fmt(events.length), "section-sub breakdown-total"));
    if (events.length === 0) {
      root.appendChild(el("div", "No " + label.toLowerCase() + " recorded.", "detail-empty"));
      return detailSection(label + " breakdown", "", root);
    }
    var spellOrder = [];
    var bySpell = new Map();
    var byTarget = new Map();
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!bySpell.has(ev.spell)) { bySpell.set(ev.spell, 0); spellOrder.push(ev.spell); }
      bySpell.set(ev.spell, bySpell.get(ev.spell) + 1);
      byTarget.set(ev.target, (byTarget.get(ev.target) || 0) + 1);
    }
    var cols = el("div", "", "breakdown-cols");
    var spellCol = el("div", "", "breakdown-col");
    spellCol.appendChild(el("h4", "By Spell"));
    for (var si = 0; si < spellOrder.length; si++) {
      var sr = el("div", "", "breakdown-row");
      sr.appendChild(el("span", spellOrder[si], "breakdown-name"));
      sr.appendChild(el("span", String(bySpell.get(spellOrder[si])), "breakdown-count"));
      spellCol.appendChild(sr);
    }
    var targetCol = el("div", "", "breakdown-col");
    targetCol.appendChild(el("h4", "Top Targets"));
    var targets = sortedCountRows(byTarget);
    var take = Math.min(5, targets.length);
    for (var ti = 0; ti < take; ti++) {
      var tr = el("div", "", "breakdown-row");
      tr.appendChild(el("span", targets[ti][0], "breakdown-name"));
      tr.appendChild(el("span", String(targets[ti][1]), "breakdown-count"));
      targetCol.appendChild(tr);
    }
    cols.appendChild(spellCol);
    cols.appendChild(targetCol);
    root.appendChild(cols);
    var pullCol = pulls && pulls.length > 1;
    var columns = [];
    if (pullCol) columns.push({ label: "Pull", cls: "num" });
    columns.push({ label: "Time", cls: "num" }, { label: "Spell", cls: "ability" }, { label: "Target", cls: "ability" });
    var rows = [];
    for (var ei = 0; ei < events.length; ei++) {
      var row = [];
      if (pullCol) row.push(isTrashId(events[ei].pull) ? pullRefLabel(events[ei].pull) : String(events[ei].pull));
      row.push(fmtClock(events[ei].t), events[ei].spell, events[ei].target);
      rows.push(row);
    }
    root.appendChild(buildTable(columns, rows));
    return detailSection(label + " breakdown", "", root);
  }

  function spellTargetSummary(events) {
    var spellOrder = [];
    var bySpell = new Map();
    var byTarget = new Map();
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (!bySpell.has(ev.spell)) { bySpell.set(ev.spell, 0); spellOrder.push(ev.spell); }
      bySpell.set(ev.spell, bySpell.get(ev.spell) + 1);
      byTarget.set(ev.target, (byTarget.get(ev.target) || 0) + 1);
    }
    var spells = spellOrder.slice(0, 6).map(function (s) { return s + " x" + bySpell.get(s); });
    if (spellOrder.length > 6) spells.push("+" + (spellOrder.length - 6) + " more");
    var targets = sortedCountRows(byTarget).slice(0, 6).map(function (r) { return r[0] + " x" + r[1]; });
    if (byTarget.size > 6) targets.push("+" + (byTarget.size - 6) + " more");
    return "Spells: " + spells.join("; ") + " · Targets: " + targets.join("; ");
  }

  function buildUtilityDetailSection(p, data, lazyDetail, pulls) {
    var body = el("div", "");
    var has = false;
    var dispels = lazyDetail && lazyDetail.dispels ? lazyDetail.dispels : null;
    var interrupts = lazyDetail && lazyDetail.interrupts ? lazyDetail.interrupts : null;
    var res = lazyDetail && lazyDetail.resurrects ? lazyDetail.resurrects : null;
    var cols = [
      { label: "Type", cls: "" },
      { label: "Count", cls: "num" },
      { label: "Spell", cls: "ability" }
    ];
    var rows = [];
    function addType(label, obj, legacyKey, idx) {
      var total = 0, spells = [];
      if (obj && typeof obj === "object") {
        total = nonNeg(obj.total);
        var by = safeArray(obj.bySpell);
        for (var i = 0; i < by.length; i++) if (Array.isArray(by[i])) spells.push([String(by[i][0]), nonNeg(by[i][1])]);
      }
      if (total === 0 && data) {
        var legacy = safeArray(data[legacyKey]);
        var map = new Map();
        for (var j = 0; j < legacy.length; j++) {
          var e = legacy[j];
          if (!Array.isArray(e) || e[idx] !== p.name) continue;
          total += 1;
          var spell = idx === 1 ? String(e[3] || "") : String(e[3] || "");
          map.set(spell, (map.get(spell) || 0) + 1);
        }
        map.forEach(function (v, k) { spells.push([k, v]); });
      }
      if (total <= 0) return;
      has = true;
      if (spells.length === 0) rows.push([label, fmt(total), ""]);
      for (var s = 0; s < spells.length; s++) rows.push([s === 0 ? label : "", fmt(s === 0 ? total : ""), spells[s][0] + " ×" + spells[s][1]]);
    }
    var structuredDispels = collectPlayerSpellEvents(pulls, "dispels", p.name);
    if (structuredDispels.length > 0) {
      has = true;
      rows.push(["Dispels", fmt(structuredDispels.length), spellTargetSummary(structuredDispels)]);
    } else {
      addType("Dispels", dispels, "dispels", 1);
    }
    addType("Interrupts", interrupts, "interrupts", 1);
    if (res && nonNeg(res.total) > 0) {
      has = true;
      var evs = safeArray(res.events);
      rows.push(["Resurrections", fmt(res.total), evs.slice(0, 4).map(function (x) { return Array.isArray(x) ? String(x[1]) + " " + String(x[2]) : ""; }).join("; ")]);
    }
    var absorbs = data ? safeAbsorbs(data).filter(function (x) { return x[0] === p.name; }) : [];
    var absorbTotal = 0;
    for (var a = 0; a < absorbs.length; a++) absorbTotal += absorbs[a][1];
    if (absorbTotal > 0) { has = true; rows.push(["Absorbs", fmt(absorbTotal), ""]); }
    if (!has) return null;
    body.appendChild(buildTable(cols, rows));
    return detailSection("Utility", "Dispels, interrupts and other actions", body);
  }

  function buildBuffsDetailSection(p, data, lazyDetail) {
    var rowsSource = [];
    if (lazyDetail && Array.isArray(lazyDetail.buffs) && lazyDetail.buffs.length > 0) rowsSource = safeBuffsFrom(lazyDetail.buffs);
    else if (data) {
      var all = safeBuffs(data);
      for (var i = 0; i < all.length; i++) if (all[i][0] === p.name) rowsSource.push([all[i][1], all[i][2], all[i][3], all[i][4]]);
    }
    if (rowsSource.length === 0) return null;
    if (lazyDetail && Array.isArray(lazyDetail.buffs)) {
      // lazyDetail.buffs rows are [aura, fraction, gains, fades]
      rowsSource = safeBuffsFrom(lazyDetail.buffs);
    }
    var columns = [
      { label: "Buff", cls: "ability" },
      { label: "Uptime", cls: "num" },
      { label: "Gains", cls: "num" },
      { label: "Fades", cls: "num" }
    ];
    var rows = rowsSource.slice(0, 30).map(function (b) {
      return [b[0], fmtOne(b[1] * 100) + "%", fmt(b[2]), fmt(b[3])];
    });
    var body = el("div", "");
    body.appendChild(el("div", "Partial data: only aura events inside this pull are available; pre-pull auras are missing.", "note-banner"));
    body.appendChild(buildTable(columns, rows));
    return detailSection("Buffs", fmt(rowsSource.length) + (rowsSource.length === 1 ? " aura" : " auras"), body);
  }

  function buildConsumablesDetailSection(p, parsedPulls, lazyDetail) {
    var uses = [];
    if (lazyDetail && lazyDetail.consumables && Array.isArray(lazyDetail.consumables.uses)) {
      var lu = lazyDetail.consumables.uses;
      for (var i = 0; i < lu.length; i++) {
        var u = lu[i];
        if (Array.isArray(u)) uses.push([nonNeg(u[0]), String(u[1] || ""), String(u[2] || "")]);
      }
    } else {
      for (var pi = 0; pi < parsedPulls.length; pi++) {
        var list = safeConsumableUses(parsedPulls[pi].data);
        for (var j = 0; j < list.length; j++) {
          if (list[j][1] === p.name) uses.push([list[j][0], list[j][2], list[j][3]]);
        }
      }
    }
    if (uses.length === 0) return null;
    var columns = [
      { label: "Time", cls: "num" },
      { label: "Category", cls: "" },
      { label: "Item", cls: "ability" }
    ];
    var rows = uses.slice(0, 50).map(function (u) {
      return [fmtClock(u[0]), el("span", u[1], consumeCategoryClass(u[1])), u[2]];
    });
    var body = el("div", "");
    body.appendChild(el("div", "Partial data: only uses recorded inside this pull are listed; pre-pull uses are missing.", "note-banner"));
    body.appendChild(buildTable(columns, rows));
    return detailSection("Consumables", fmt(uses.length) + (uses.length === 1 ? " use" : " uses"), body);
  }

  function renderDetail() {
    if (!state.detailName) return;
    var src = detailSource();
    if (!src) return;
    var players = src.players;
    var p = findPlayer(players, state.detailName);
    if (!p) return;
    var cls = classFor(p);
    var duration = src.duration;
    detailDialog.className = "detail-dialog " + classCss(cls);
    var modeTitle = state.detailMode === "dispels" ? " - Dispel Breakdown" : state.detailMode === "interrupts" ? " - Interrupt Breakdown" : state.detailMode === "consumables" ? " - Consumable Usage" : "";
    detailTitle.textContent = p.name + modeTitle;
    detailClass.textContent = (cls ? cls.toUpperCase() : "Unknown class") + (src.scope === "combined" ? " · COMBINED ACROSS " + src.pulls.length + (src.pulls.length === 1 ? " FIGHT" : " FIGHTS") : "");
    detailIcon.src = iconUrl(cls);
    detailIcon.hidden = false;
    detailBody.textContent = "";
    var lazyDetail = detailLazyData();
    if (state.detailMode === "dispels" || state.detailMode === "interrupts" || state.detailMode === "consumables") {
      var breakdownInfo = lazyDetail && lazyDetail.info ? buildInfoSection(lazyDetail.info) : null;
      if (breakdownInfo) detailBody.appendChild(breakdownInfo);
      if (state.detailMode === "consumables") {
        detailBody.appendChild(buildConsumeUsageDetail(p.name, src.pulls));
      } else {
        var breakdownKey = state.detailMode === "dispels" ? "dispels" : "interrupts";
        var breakdownLabel = state.detailMode === "dispels" ? "Dispels" : "Interrupts";
        detailBody.appendChild(buildSpellTargetBreakdown(p.name, src.pulls, breakdownKey, breakdownLabel));
      }
      return;
    }
    if (src.scope === "pull" && src.n !== null) {
      var dEntry = state.lazy.get(src.n);
      var dStateText = "";
      if (!dEntry || !dEntry.detailCache || !dEntry.detailCache.has(p.name)) {
        dStateText = "Loading full player detail…";
      } else if (dEntry.detailState && dEntry.detailState.get(p.name)) {
        dStateText = "Could not load extra detail: " + dEntry.detailState.get(p.name) + ".";
      }
      if (dStateText) {
        var statusBanner = el("div", dStateText, "note-banner detail-load-state");
        statusBanner.setAttribute("role", "status");
        if (dEntry && dEntry.detailState && dEntry.detailState.get(p.name) && src.n !== null) {
          statusBanner.appendChild(document.createTextNode(" "));
          var retryDetail = el("button", "Retry", "link-btn detail-retry");
          retryDetail.type = "button";
          (function (pullNo, playerName) {
            retryDetail.addEventListener("click", function () {
              var ent = lazyFor(pullNo);
              if (ent.detailCache) ent.detailCache.delete(playerName);
              if (ent.detailState) ent.detailState.delete(playerName);
              renderDetail();
              loadPullDetail(pullNo, playerName).then(function () {
                if (state.detailName === playerName && state.detailScope === "pull" && selectedPullNumber() === pullNo && detailDialog.open) renderDetail();
              });
            });
          })(src.n, p.name);
          statusBanner.appendChild(retryDetail);
        }
        detailBody.appendChild(statusBanner);
      }
    }
    var infoRow = lazyDetail && lazyDetail.info ? buildInfoSection(lazyDetail.info) : null;
    if (infoRow) detailBody.appendChild(infoRow);

    var teammateSet = teammateNames(players);
    var stats = el("div", "", "detail-stats");
    stats.appendChild(statBlock("Damage", fmt(p.damage), fmtPerSecond(p.damage, duration) + " DPS"));
    stats.appendChild(statBlock("Healing", fmt(p.effectiveHealing), fmt(p.healing) + " raw · " + fmt(p.overhealing) + " OH"));
    stats.appendChild(statBlock("Damage taken", fmt(p.damageTaken), fmtPerSecond(p.damageTaken, duration) + " DTPS"));
    stats.appendChild(statBlock("Deaths", fmt(p.deaths), p.deaths > 0 ? "in this fight" : "survived"));
    if (p.friendlyDamage > 0) {
      stats.appendChild(statBlock("Friendly damage", fmt(p.friendlyDamage), "excluded from damage done"));
    }
    detailBody.appendChild(stats);
    detailBody.appendChild(buildDamageSection(p, duration));
    if (p.friendlyDamage > 0) detailBody.appendChild(buildFriendlyDamageSection(p, duration));
    detailBody.appendChild(buildHealingSection(p, duration));
    detailBody.appendChild(buildDamageTakenSection(p, duration, teammateSet));
    detailBody.appendChild(buildDeathsSection(src.deathsData, p.name, teammateSet));
    var opener = lazyDetail ? buildOpenerSection(lazyDetail.opener) : null;
    if (opener) detailBody.appendChild(opener);
    var mitigation = buildMitigationSection(p);
    if (mitigation) detailBody.appendChild(mitigation);
    var healingTaken = buildHealingTakenSection(p, lazyDetail);
    if (healingTaken) detailBody.appendChild(healingTaken);
    var util = buildUtilityDetailSection(p, src.data, lazyDetail, src.pulls);
    if (util) detailBody.appendChild(util);
    var buffs = buildBuffsDetailSection(p, src.data, lazyDetail);
    if (buffs) detailBody.appendChild(buffs);
    var cons = buildConsumablesDetailSection(p, src.pulls, lazyDetail);
    if (cons) detailBody.appendChild(cons);
  }

  function openDetail(name, fromHistory, scope, mode) {
    if (scope !== "combined" && scope !== "pull") {
      scope = (isOverviewView() || isGroupView()) ? "combined" : "pull";
    }
    if (mode !== "dispels" && mode !== "interrupts" && mode !== "consumables") mode = "all";
    state.detailScope = scope;
    state.detailMode = mode;
    var src = detailSource();
    if (!src) return;
    if (!findPlayer(src.players, name)) return;
    state.detailName = name;
    state.lastDetailName = name;
    state.lastDetailScope = scope;
    state.lastDetailMode = mode;
    renderDetail();
    if (!detailDialog.open) {
      if (!fromHistory) state.detailReturnFocus = document.activeElement;
      detailDialog.showModal();
      if (!fromHistory) {
        try { history.pushState({ csDetail: true }, "", location.pathname + location.search + location.hash); }
        catch (e) { /* history unavailable */ }
      }
    }
    if (src.scope === "pull" && src.n !== null) {
      var n = src.n;
      var due = state.lazy.get(n);
      if (!due || !due.detailCache || !due.detailCache.has(name)) {
        loadPullDetail(n, name).then(function (result) {
          if (!state.detailName || state.detailName !== name || state.detailScope !== "pull" || selectedPullNumber() !== n) return;
          if (detailDialog.open) renderDetail();
        });
      }
    }
    try { detailCloseBtn.focus(); } catch (e) { /* ignore */ }
  }

  function closeDetail(fromHistory) {
    var wasOpen = detailDialog && detailDialog.open;
    var hadName = state.detailName !== null;
    state.detailName = null;
    if (wasOpen) {
      try { detailDialog.close(); } catch (e) { /* ignore */ }
    }
    if (!wasOpen && !hadName) return;
    detailBody.textContent = "";
    if (!fromHistory) {
      if (history.state && history.state.csDetail) {
        state.pendingDetailBack = true;
        try { history.back(); } catch (e) { state.pendingDetailBack = false; }
      } else {
        try { history.replaceState(null, "", location.pathname + location.search + (location.hash || "#overview")); } catch (e) { /* ignore */ }
      }
    }
    var back = state.detailReturnFocus;
    state.detailReturnFocus = null;
    if (back && back.isConnected && typeof back.focus === "function") {
      try { back.focus(); } catch (e) { /* ignore */ }
    }
  }

  detailCloseBtn.addEventListener("click", function () { closeDetail(false); });
  detailDialog.addEventListener("cancel", function (ev) {
    ev.preventDefault();
    closeDetail(false);
  });
  detailDialog.addEventListener("click", function (ev) {
    if (ev.target !== detailDialog) return;
    var rect = detailDialog.getBoundingClientRect();
    if (ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top || ev.clientY > rect.bottom) {
      closeDetail(false);
    }
  });
  window.addEventListener("popstate", function (ev) {
    if (ev.state && ev.state.csDetail) {
      state.pendingDetailBack = false;
      if (!state.detailName && state.lastDetailName) {
        openDetail(state.lastDetailName, true, state.lastDetailScope || "pull", state.lastDetailMode || "all");
      }
      return;
    }
    if (state.pendingDetailBack) {
      state.pendingDetailBack = false;
      if (state.detailName !== null || detailDialog.open) {
        // A new detail opened before the close's queued history.back fired.
        // Re-mark this history entry as the open detail and keep the dialog.
        try { history.replaceState({ csDetail: true }, "", location.pathname + location.search + location.hash); } catch (e) { /* ignore */ }
        return;
      }
    }
    if (state.detailName !== null || detailDialog.open) closeDetail(true);
    if (!state.hashInitialized) return;
    var hs = parseHashState();
    if (typeof hs.view === "number" && !isKnownView(hs.view)) return;
    applyHashState(hs, true);
  });

  // ── Overview, tabs and extra pull views ────────────────────────────────

  function overviewEntryTime(id) {
    var meta = state.meta.get(id);
    if (meta && typeof meta.startMs === "number" && Number.isFinite(meta.startMs)) return meta.startMs;
    var data = state.parsed.get(id);
    var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : null;
    var encStart = enc ? Number(enc.start) : NaN;
    if (Number.isFinite(encStart) && encStart > 0) return encStart * 1000;
    return null;
  }

  function trashMetaDuration(id) {
    if (!isTrashId(id)) return null;
    var meta = state.meta.get(id);
    if (!meta || typeof meta.startMs !== "number" || typeof meta.endMs !== "number") return null;
    if (!Number.isFinite(meta.startMs) || !Number.isFinite(meta.endMs)) return null;
    var duration = (meta.endMs - meta.startMs) / 1000;
    return duration > 0 ? duration : null;
  }

  function overviewTrimPending() {
    var pending = 0;
    state.overviewTrim.forEach(function (entry) {
      if (entry && entry.loading) pending += 1;
    });
    return pending;
  }

  function overviewDataFor(id) {
    if (!isTrashId(id) && state.overviewTrim.has(id)) {
      var entry = state.overviewTrim.get(id);
      if (entry && entry.data) return entry.data;
    }
    return state.parsed.get(id);
  }

  function overlapWindowsForPulls() {
    var list = [];
    for (var i = 0; i < state.pulls.length; i++) {
      var n = state.pulls[i];
      var data = state.parsed.get(n);
      var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : null;
      if (!enc) continue;
      var start = Number(enc.start);
      var end = Number(enc.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start + 0.001) continue;
      list.push({ n: n, start: start, end: end });
    }
    list.sort(function (a, b) { return a.start - b.start || a.n - b.n; });
    var prior = [];
    var out = new Map();
    for (var li = 0; li < list.length; li++) {
      var item = list[li];
      var overlaps = [];
      for (var pi = 0; pi < prior.length; pi++) {
        var s = Math.max(item.start, prior[pi].start);
        var e = Math.min(item.end, prior[pi].end);
        if (e > s + 0.001) overlaps.push([s, e]);
      }
      if (overlaps.length > 0) {
        overlaps.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
        var merged = [];
        for (var oi = 0; oi < overlaps.length; oi++) {
          var cur = overlaps[oi];
          if (merged.length > 0 && cur[0] <= merged[merged.length - 1][1] + 0.001) {
            if (cur[1] > merged[merged.length - 1][1]) merged[merged.length - 1][1] = cur[1];
          } else {
            merged.push([cur[0], cur[1]]);
          }
        }
        out.set(item.n, merged);
      }
      prior.push({ start: item.start, end: item.end });
    }
    return out;
  }

  function adjustDamageAbilityRows(list, deltas, petDelta) {
    if (!Array.isArray(list)) return;
    for (var spell in deltas) {
      if (!Object.prototype.hasOwnProperty.call(deltas, spell)) continue;
      var d = deltas[spell];
      var idx = -1;
      for (var i = 0; i < list.length; i++) {
        if (Array.isArray(list[i]) && list[i][0] === spell) { idx = i; break; }
      }
      if (idx === -1) continue;
      var row = list[idx];
      row[1] = Math.max(0, nonNeg(row[1]) - nonNeg(d.total));
      row[2] = Math.max(0, nonNeg(row[2]) - nonNeg(d.hits));
      row[3] = Math.max(0, nonNeg(row[3]) - nonNeg(d.crits));
      row[4] = Math.max(0, nonNeg(row[4]) - nonNeg(d.critTotal));
      if (row[5] && petDelta !== null) petDelta.value += nonNeg(d.total);
      if (row[1] <= 0 && row[2] <= 0) list.splice(idx, 1);
    }
  }

  function adjustHealingAbilityRows(list, deltas) {
    if (!Array.isArray(list)) return;
    for (var spell in deltas) {
      if (!Object.prototype.hasOwnProperty.call(deltas, spell)) continue;
      var d = deltas[spell];
      var idx = -1;
      for (var i = 0; i < list.length; i++) {
        if (Array.isArray(list[i]) && list[i][0] === spell) { idx = i; break; }
      }
      if (idx === -1) continue;
      var row = list[idx];
      row[1] = Math.max(0, nonNeg(row[1]) - nonNeg(d.raw));
      row[2] = Math.max(0, nonNeg(row[2]) - nonNeg(d.eff));
      row[3] = Math.max(0, nonNeg(row[3]) - nonNeg(d.over));
      row[4] = Math.max(0, nonNeg(row[4]) - nonNeg(d.hits));
      row[5] = Math.max(0, nonNeg(row[5]) - nonNeg(d.crits));
      row[6] = Math.max(0, nonNeg(row[6]) - nonNeg(d.critTotal));
      if (row[1] <= 0 && row[2] <= 0 && row[3] <= 0 && row[4] <= 0) list.splice(idx, 1);
    }
  }

  function recalcMitigation(p) {
    var m = p && p.mitigation && typeof p.mitigation === "object" ? p.mitigation : null;
    if (!m) return;
    var armor = nonNeg(m.armorMitigated), blocked = nonNeg(m.blocked), absorbed = nonNeg(m.absorbed), resisted = nonNeg(m.resisted);
    var dt = nonNeg(m.damageTaken);
    m.totalMitigated = armor + blocked + absorbed + resisted;
    m.totalIncoming = dt + m.totalMitigated;
    m.mitigationPct = m.totalIncoming > 0 ? (m.totalMitigated / m.totalIncoming) * 100 : 0;
    var fullBlocks = nonNeg(m.fullBlocks), dodges = nonNeg(m.dodges), parries = nonNeg(m.parries), misses = nonNeg(m.misses);
    var fullAbsorbs = nonNeg(m.fullAbsorbs), fullResists = nonNeg(m.fullResists);
    m.totalBlocks = nonNeg(m.partialBlocks) + fullBlocks;
    m.avoided = dodges + parries + misses;
    m.totalSwings = nonNeg(m.landedHits) + m.avoided + fullBlocks + fullAbsorbs + fullResists;
    m.avoidancePct = m.totalSwings > 0 ? (m.avoided / m.totalSwings) * 100 : 0;
    m.blockPct = m.totalSwings > 0 ? (m.totalBlocks / m.totalSwings) * 100 : 0;
    m.critPct = m.totalSwings > 0 ? (nonNeg(m.crits) / m.totalSwings) * 100 : 0;
    m.crushPct = m.totalSwings > 0 ? (nonNeg(m.crushingHits) / m.totalSwings) * 100 : 0;
  }

  function applyOverlapTrim(original, delta, enc) {
    var copy;
    try { copy = JSON.parse(JSON.stringify(original)); } catch (e) { return original; }
    if (!delta || typeof delta !== "object" || !copy) return copy;
    var encStart = Number(enc.start) || 0;
    var windows = Array.isArray(delta.__windows) ? delta.__windows : [];
    var inExcluded = function (ts) {
      for (var i = 0; i < windows.length; i++) {
        if (ts >= windows[i][0] - 0.0006 && ts <= windows[i][1] + 0.0006) return true;
      }
      return false;
    };
    var players = Array.isArray(copy.players) ? copy.players : [];
    var byName = new Map();
    for (var pi = 0; pi < players.length; pi++) byName.set(players[pi].name, players[pi]);
    var dmg = delta.dmg || {};
    for (var src in dmg) {
      if (!Object.prototype.hasOwnProperty.call(dmg, src)) continue;
      var p = byName.get(src);
      if (!p) continue;
      var dd = dmg[src];
      p.damage = Math.max(0, nonNeg(p.damage) - nonNeg(dd.total));
      if (dd.friendly) p.friendlyDamage = Math.max(0, nonNeg(p.friendlyDamage) - nonNeg(dd.friendly));
      var petDelta = { value: 0 };
      adjustDamageAbilityRows(p.abilities, dd.ab || {}, petDelta);
      adjustDamageAbilityRows(p.friendlyAbilities, dd.fab || {}, null);
      if (petDelta.value > 0) p.petDamage = Math.max(0, nonNeg(p.petDamage) - petDelta.value);
    }
    var heal = delta.heal || {};
    for (var hsrc in heal) {
      if (!Object.prototype.hasOwnProperty.call(heal, hsrc)) continue;
      var hp = byName.get(hsrc);
      if (!hp) continue;
      var hd = heal[hsrc];
      hp.healing = Math.max(0, nonNeg(hp.healing) - nonNeg(hd.raw));
      hp.effectiveHealing = Math.max(0, nonNeg(hp.effectiveHealing) - nonNeg(hd.eff));
      hp.overhealing = Math.max(0, nonNeg(hp.overhealing) - nonNeg(hd.over));
      adjustHealingAbilityRows(hp.healingAbilities, hd.ab || {});
    }
    var htk = delta.healTaken || {};
    for (var tgt in htk) {
      if (!Object.prototype.hasOwnProperty.call(htk, tgt)) continue;
      var tp = byName.get(tgt);
      if (!tp) continue;
      var td = htk[tgt];
      tp.healingTaken = Math.max(0, nonNeg(tp.healingTaken) - nonNeg(td.raw));
      tp.effectiveHealingTaken = Math.max(0, nonNeg(tp.effectiveHealingTaken) - nonNeg(td.eff));
      tp.overhealingTaken = Math.max(0, nonNeg(tp.overhealingTaken) - nonNeg(td.over));
    }
    var dtk = delta.dmgTaken || {};
    for (var dtgt in dtk) {
      if (!Object.prototype.hasOwnProperty.call(dtk, dtgt)) continue;
      var dp = byName.get(dtgt);
      if (!dp) continue;
      var dt = dtk[dtgt];
      dp.damageTaken = Math.max(0, nonNeg(dp.damageTaken) - nonNeg(dt.total));
      var bySource = dt.by || {};
      var takenBy = Array.isArray(dp.damageTakenBy) ? dp.damageTakenBy : [];
      for (var sname in bySource) {
        if (!Object.prototype.hasOwnProperty.call(bySource, sname)) continue;
        var srcRows = null;
        for (var si = 0; si < takenBy.length; si++) {
          if (Array.isArray(takenBy[si]) && takenBy[si][0] === sname) { srcRows = takenBy[si]; break; }
        }
        if (!srcRows || !Array.isArray(srcRows[1])) continue;
        var spells = bySource[sname];
        for (var sp in spells) {
          if (!Object.prototype.hasOwnProperty.call(spells, sp)) continue;
          var sd = spells[sp];
          for (var rj = 0; rj < srcRows[1].length; rj++) {
            var row = srcRows[1][rj];
            if (!Array.isArray(row) || row[0] !== sp) continue;
            row[1] = Math.max(0, nonNeg(row[1]) - nonNeg(sd.total));
            row[2] = Math.max(0, nonNeg(row[2]) - nonNeg(sd.hits));
            row[3] = Math.max(0, nonNeg(row[3]) - nonNeg(sd.crits));
            row[4] = Math.max(0, nonNeg(row[4]) - nonNeg(sd.critTotal));
            row[5] = Math.max(0, nonNeg(row[5]) - nonNeg(sd.absorbed));
            row[6] = Math.max(0, nonNeg(row[6]) - nonNeg(sd.resisted));
            row[7] = Math.max(0, nonNeg(row[7]) - nonNeg(sd.blocked));
            row[8] = Math.max(0, nonNeg(row[8]) - nonNeg(sd.crushing));
            row[9] = Math.max(0, nonNeg(row[9]) - nonNeg(sd.glancing));
            if (row[1] <= 0 && row[2] <= 0 && row[5] <= 0 && row[6] <= 0 && row[7] <= 0) srcRows[1].splice(rj, 1);
            break;
          }
        }
        if (srcRows[1].length === 0) {
          takenBy.splice(takenBy.indexOf(srcRows), 1);
        }
      }
      dp.damageTakenBy = takenBy;
      if (dp.mitigation && typeof dp.mitigation === "object") {
        var m = dp.mitigation;
        m.damageTaken = Math.max(0, nonNeg(m.damageTaken) - nonNeg(dt.total));
        m.armorMitigated = Math.max(0, nonNeg(m.armorMitigated) - nonNeg(dt.armor));
        m.blocked = Math.max(0, nonNeg(m.blocked) - nonNeg(dt.blocked));
        m.absorbed = Math.max(0, nonNeg(m.absorbed) - nonNeg(dt.absorbed));
        m.resisted = Math.max(0, nonNeg(m.resisted) - nonNeg(dt.resisted));
        m.landedHits = Math.max(0, nonNeg(m.landedHits) - Math.max(0, nonNeg(dt.hits) - nonNeg(dt.fullMit)));
        m.crits = Math.max(0, nonNeg(m.crits) - nonNeg(dt.crits));
        m.crushingHits = Math.max(0, nonNeg(m.crushingHits) - nonNeg(dt.crushing));
        m.partialBlocks = Math.max(0, nonNeg(m.partialBlocks) - nonNeg(dt.partialBlocks));
        m.fullBlocks = Math.max(0, nonNeg(m.fullBlocks) - nonNeg(dt.fullBlocks));
        m.fullAbsorbs = Math.max(0, nonNeg(m.fullAbsorbs) - nonNeg(dt.fullAbsorbs));
        m.fullResists = Math.max(0, nonNeg(m.fullResists) - nonNeg(dt.fullResists));
        if (dp.avoidance && typeof dp.avoidance === "object") {
          var av = dp.avoidance;
          var avDelta = nonNeg(dt.fullResists) + nonNeg(dt.fullAbsorbs) + nonNeg(dt.fullBlocks);
          av.fullResists = Math.max(0, nonNeg(av.fullResists) - nonNeg(dt.fullResists));
          av.fullAbsorbs = Math.max(0, nonNeg(av.fullAbsorbs) - nonNeg(dt.fullAbsorbs));
          av.fullBlocks = Math.max(0, nonNeg(av.fullBlocks) - nonNeg(dt.fullBlocks));
          av.total = Math.max(0, nonNeg(av.total) - avDelta);
        }
        recalcMitigation(dp);
      }
    }
    // Deaths: remove the shared-second copy and adjust utility/player counts.
    var removedDeaths = delta.deaths || [];
    if (removedDeaths.length > 0 && Array.isArray(copy.deaths)) {
      var removedByPlayer = {};
      copy.deaths = copy.deaths.filter(function (d) {
        if (!d || typeof d.player !== "string") return false;
        var absT = encStart + Number(d.t);
        for (var ri = 0; ri < removedDeaths.length; ri++) {
          var rem = removedDeaths[ri];
          if (rem.player === d.player && Math.abs(Number(rem.ts) - absT) < 0.005) {
            removedByPlayer[d.player] = (removedByPlayer[d.player] || 0) + 1;
            return false;
          }
        }
        return true;
      });
      for (var rp in removedByPlayer) {
        if (!Object.prototype.hasOwnProperty.call(removedByPlayer, rp)) continue;
        var pp = byName.get(rp);
        if (pp) pp.deaths = Math.max(0, nonNeg(pp.deaths) - removedByPlayer[rp]);
        if (copy.utility && Array.isArray(copy.utility.deaths)) {
          for (var ui = 0; ui < copy.utility.deaths.length; ui++) {
            var urow = copy.utility.deaths[ui];
            if (Array.isArray(urow) && urow[0] === rp) {
              urow[1] = Math.max(0, nonNeg(urow[1]) - removedByPlayer[rp]);
              if (urow[1] <= 0) copy.utility.deaths.splice(ui, 1);
              break;
            }
          }
        }
      }
    }
    if (Array.isArray(copy.deaths)) {
      for (var di = 0; di < copy.deaths.length; di++) {
        var death = copy.deaths[di];
        if (death && Array.isArray(death.recap)) {
          death.recap = death.recap.filter(function (ev) {
            if (!Array.isArray(ev)) return false;
            return !inExcluded(encStart + Number(ev[0]));
          });
        }
      }
    }
    // Consumables: drop uses in the shared seconds and rebuild the summary counts.
    if (Array.isArray(copy.consumableUses)) {
      var consCounts = new Map();
      var keptUses = [];
      for (var ci = 0; ci < copy.consumableUses.length; ci++) {
        var use = copy.consumableUses[ci];
        if (!Array.isArray(use)) continue;
        if (inExcluded(encStart + Number(use[0]))) continue;
        keptUses.push(use);
        var ckey = String(use[1]) + "\u0000" + String(use[2]) + "\u0000" + String(use[3]);
        consCounts.set(ckey, (consCounts.get(ckey) || 0) + 1);
      }
      copy.consumableUses = keptUses;
      var consList = [];
      consCounts.forEach(function (count, key) {
        var parts = key.split("\u0000");
        consList.push([parts[0], parts[1], parts[2], count]);
      });
      copy.consumables = consList;
    }
    // Timed utility lists and their count summaries.
    var filterTimed = function (key, utilityKey) {
      if (!Array.isArray(copy[key])) return;
      var removed = {};
      copy[key] = copy[key].filter(function (e) {
        if (!Array.isArray(e)) return false;
        if (inExcluded(encStart + Number(e[0]))) {
          removed[e[1]] = (removed[e[1]] || 0) + 1;
          return false;
        }
        return true;
      });
      if (!copy.utility || !Array.isArray(copy.utility[utilityKey])) return;
      for (var nm in removed) {
        if (!Object.prototype.hasOwnProperty.call(removed, nm)) continue;
        for (var i = 0; i < copy.utility[utilityKey].length; i++) {
          var row = copy.utility[utilityKey][i];
          if (Array.isArray(row) && row[0] === nm) {
            row[1] = Math.max(0, nonNeg(row[1]) - removed[nm]);
            if (row[1] <= 0) copy.utility[utilityKey].splice(i, 1);
            break;
          }
        }
      }
    };
    filterTimed("interrupts", "interrupts");
    filterTimed("dispels", "dispels");
    filterTimed("resurrects", "resurrections");
    // Main timeline buckets (raid damage/healing/taken per second).
    if (copy.timeline && Array.isArray(copy.timeline.buckets) && delta.tl) {
      var step = Math.max(1, Math.floor(toNum(copy.timeline.step) || 1));
      var bucketDelta = function (srcMap) {
        var out = {};
        if (!srcMap || typeof srcMap !== "object") return out;
        for (var sec in srcMap) {
          if (!Object.prototype.hasOwnProperty.call(srcMap, sec)) continue;
          var base = Math.floor((Number(sec) || 0) / step) * step;
          out[base] = (out[base] || 0) + nonNeg(srcMap[sec]);
        }
        return out;
      };
      var bd = bucketDelta(delta.tl.damage);
      var bh = bucketDelta(delta.tl.healing);
      var bt = bucketDelta(delta.tl.taken);
      for (var bi = 0; bi < copy.timeline.buckets.length; bi++) {
        var bucket = copy.timeline.buckets[bi];
        if (!Array.isArray(bucket)) continue;
        var baseT = Number(bucket[0]) || 0;
        if (bd[baseT]) bucket[1] = Math.max(0, nonNeg(bucket[1]) - bd[baseT]);
        if (bh[baseT]) bucket[2] = Math.max(0, nonNeg(bucket[2]) - bh[baseT]);
        if (bt[baseT]) bucket[3] = Math.max(0, nonNeg(bucket[3]) - bt[baseT]);
      }
    }
    return copy;
  }

  function updateOverlapTrims() {
    if (!isOverviewView()) return;
    var desired = overlapWindowsForPulls();
    var stale = [];
    state.overviewTrim.forEach(function (entry, n) {
      if (!desired.has(n)) stale.push(n);
    });
    for (var si = 0; si < stale.length; si++) state.overviewTrim.delete(stale[si]);
    desired.forEach(function (windows, n) {
      var sig = windows.map(function (w) { return w[0].toFixed(3) + "-" + w[1].toFixed(3); }).join(",");
      var existing = state.overviewTrim.get(n);
      if (existing && existing.sig === sig) return;
      var original = state.parsed.get(n);
      if (!original) return;
      var enc = original.encounter && typeof original.encounter === "object" ? original.encounter : {};
      var players = safePlayers(original).map(function (p) { return p.name; });
      var ranges = windows.map(function (w) { return w[0] + ":" + w[1]; }).join(",");
      var query = "ranges=" + encodeURIComponent(ranges) +
        "&start=" + encodeURIComponent(String(enc.start)) +
        "&players=" + encodeURIComponent(JSON.stringify(players));
      var entry = { sig: sig, windows: windows, windowsJson: windows, loading: true, data: null, error: "" };
      state.overviewTrim.set(n, entry);
      (function (id, ent, orig, encObj, q) {
        parseLazyRequest(id, "window", q).then(function (res) {
          if (state.overviewTrim.get(id) !== ent) return;
          var delta = res;
          if (typeof delta === "string") {
            try { delta = JSON.parse(delta); } catch (e) { delta = null; }
          }
          if (delta) delta.__windows = ent.windowsJson;
          try { ent.data = delta ? applyOverlapTrim(orig, delta, encObj) : orig; }
          catch (e) { ent.data = orig; }
          ent.loading = false;
          render();
          pump();
        }, function () {
          if (state.overviewTrim.get(id) !== ent) return;
          ent.data = orig;
          ent.loading = false;
          ent.error = "overlap";
          render();
          pump();
        });
      })(n, entry, original, enc, query);
    });
  }

  function overviewViewIds(scopeOverride) {
    var scope = scopeOverride || state.overviewScope;
    if (scope === "bosses") return state.pulls.slice();
    var trashIds = [];
    for (var j = 0; j < state.trash.length; j++) trashIds.push(-state.trash[j]);
    if (scope === "all") return mergeBossAndTrashIds(state.pulls, trashIds);
    var entries = [];
    for (var k = 0; k < trashIds.length; k++) {
      entries.push({ id: trashIds[k], t: overviewEntryTime(trashIds[k]), n: Math.abs(trashIds[k]) });
    }
    entries.sort(function (a, b) {
      if (a.t !== null && b.t !== null && a.t !== b.t) return a.t - b.t;
      if (a.t === null && b.t !== null) return 1;
      if (a.t !== null && b.t === null) return -1;
      return a.n - b.n;
    });
    var out = [];
    for (var m = 0; m < entries.length; m++) out.push(entries[m].id);
    return out;
  }

  function writeOverviewScopeToUrl() {
    try {
      var url = new URL(location.href);
      if (state.overviewScope === "bosses") url.searchParams.delete("scope");
      else url.searchParams.set("scope", state.overviewScope);
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch (e) { /* history unavailable */ }
  }

  function setOverviewScope(scope) {
    if (scope !== "bosses" && scope !== "trash" && scope !== "all") return;
    if (state.overviewScope === scope) return;
    state.overviewScope = scope;
    state.tabShownComplete = {};
    writeOverviewScopeToUrl();
    render();
    pump();
  }

  function updateOverviewScopeControl() {
    if (!overviewScopeRowEl) return;
    var show = isOverviewView() && state.trash.length > 0 &&
      (state.tab === "summary" || state.tab === "consumes" || state.tab === "deathlog" || state.tab === "utility");
    if (isOverviewView() && show) {
      if (state.tab === "summary") {
        if (overviewPullsPanelEl && overviewScopeRowEl.nextSibling !== overviewPullsPanelEl) {
          overviewViewEl.insertBefore(overviewScopeRowEl, overviewPullsPanelEl);
        }
      } else if (overviewScopeTopEl && overviewScopeRowEl.parentNode !== overviewScopeTopEl) {
        overviewScopeTopEl.appendChild(overviewScopeRowEl);
      }
    }
    overviewScopeRowEl.hidden = !show;
    for (var i = 0; i < overviewScopeButtons.length; i++) {
      var btn = overviewScopeButtons[i];
      btn.setAttribute("aria-pressed", btn.getAttribute("data-overview-scope") === state.overviewScope ? "true" : "false");
    }
  }

  function parsedPullsInOrder() {
    var ids = isOverviewView() ? overviewViewIds() : state.pulls;
    var out = [];
    for (var i = 0; i < ids.length; i++) {
      var d = isOverviewView() ? overviewDataFor(ids[i]) : state.parsed.get(ids[i]);
      if (d) out.push({ n: ids[i], data: d });
    }
    return out;
  }

  function overviewProgress(scopeOverride) {
    var scope = scopeOverride || state.overviewScope;
    var ids = overviewViewIds(scope);
    var total = ids.length;
    var loaded = 0;
    var failedPerm = 0;
    for (var i = 0; i < total; i++) {
      var n = ids[i];
      if (state.parsed.has(n)) loaded += 1;
      else if (state.failed.has(n) && state.failed.get(n).permanent) failedPerm += 1;
    }
    var resolved = loaded + failedPerm;
    var trimPending = scope !== "trash" ? overviewTrimPending() : 0;
    var complete = total > 0 && resolved === total && trimPending === 0;
    var final = complete && failedPerm === 0;
    var text = "Loaded " + loaded + " of " + total;
    if (failedPerm > 0) text += " · " + failedPerm + " unavailable";
    else if (resolved === total && trimPending > 0) text += " · resolving overlap";
    else if (!complete) text += " · loading";
    if (final) {
      if (scope === "bosses") text = "All " + total + (total === 1 ? " pull" : " pulls") + " loaded";
      else if (scope === "trash") text = "All " + total + (total === 1 ? " stretch" : " stretches") + " loaded";
      else text = "All " + total + " loaded";
    }
    return { total: total, loaded: loaded, failedPerm: failedPerm, complete: complete, final: final, text: text };
  }

  function overviewPartialPrefix(prog) {
    if (prog.final) return "";
    return "Partial data — ";
  }

  function dateParts(ts) {
    var total = Math.floor(ts / 86400);
    var month = Math.floor(total / 31);
    var day = total % 31;
    var secs = ts - total * 86400;
    var h = Math.floor(secs / 3600);
    var m = Math.floor((secs % 3600) / 60);
    var s = Math.floor(secs % 60);
    return { month: month, day: day, h: h, m: m, s: s };
  }

  function fmtDate(startTs, year) {
    var p = dateParts(startTs);
    var mm = String(p.month).padStart(2, "0");
    var dd = String(p.day).padStart(2, "0");
    return mm + "/" + dd + (typeof year === "number" ? "/" + year : "");
  }

  function fmtTimeOfDay(ts) {
    var p = dateParts(ts);
    return String(p.h).padStart(2, "0") + ":" + String(p.m).padStart(2, "0") + ":" + String(p.s).padStart(2, "0");
  }

  function overviewTotals(parsed) {
    var byName = new Map();
    var fightTime = 0;
    var kills = 0;
    var wipes = 0;
    var deathsTotal = 0;
    for (var i = 0; i < parsed.length; i++) {
      var data = parsed[i].data;
      var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
      fightTime += durationOf(data);
      if (!isTrashId(parsed[i].n)) {
        if (enc.kill) kills += 1;
        else wipes += 1;
      }
      var players = safePlayers(data);
      deathsTotal += Array.isArray(data.deaths) ? safeDeaths(data).length : 0;
      for (var j = 0; j < players.length; j++) {
        var p = players[j];
        var agg = byName.get(p.name);
        if (!agg) {
          agg = {
            name: p.name, cls: p.cls, damage: 0, healing: 0, effectiveHealing: 0,
            overhealing: 0, deaths: 0, damageTaken: 0, friendlyDamage: 0,
            abilities: [], friendlyAbilities: [], healingAbilities: [], damageTakenBy: []
          };
          byName.set(p.name, agg);
        }
        if (!agg.cls && p.cls) agg.cls = p.cls;
        agg.damage += p.damage;
        agg.healing += p.healing;
        agg.effectiveHealing += p.effectiveHealing;
        agg.overhealing += p.overhealing;
        agg.deaths += p.deaths;
        agg.damageTaken += p.damageTaken;
        agg.friendlyDamage += p.friendlyDamage;
      }
    }
    var players = Array.from(byName.values());
    return { players: players, fightTime: fightTime, kills: kills, wipes: wipes, deathsTotal: deathsTotal };
  }

  function renderOverviewSummary(parsed, prog) {
    var zones = [];
    var seenZones = new Set();
    var earliest = null;
    var latest = null;
    var year = null;
    var kills = 0;
    var wipes = 0;
    var fightTime = 0;
    var bossCount = 0;
    var trashCount = 0;
    var bossNums = [];
    var trashNums = [];
    var playerSet = new Set();
    for (var i = 0; i < parsed.length; i++) {
      var enc = parsed[i].data.encounter && typeof parsed[i].data.encounter === "object" ? parsed[i].data.encounter : {};
      var zone = cleanStr(enc.zone);
      if (zone && !seenZones.has(zone)) { seenZones.add(zone); zones.push(zone); }
      var st = Number(enc.start);
      var en = Number(enc.end);
      if (Number.isFinite(st) && (earliest === null || st < earliest)) earliest = st;
      if (Number.isFinite(en) && (latest === null || en > latest)) latest = en;
      if (year === null && typeof enc.year === "number") year = enc.year;
      if (isTrashId(parsed[i].n)) {
        trashCount += 1;
        trashNums.push(-parsed[i].n);
      } else {
        bossCount += 1;
        bossNums.push(parsed[i].n);
        if (enc.kill) kills += 1; else wipes += 1;
      }
      fightTime += durationOf(parsed[i].data);
      var ps0 = safePlayers(parsed[i].data);
      for (var p0 = 0; p0 < ps0.length; p0++) playerSet.add(ps0[p0].name);
    }
    if (earliest === null || latest === null) {
      earliest = 0; latest = 0;
    }
    var zoneText = zones.length > 0 ? zones.map(displayZoneText).join(", ") : "Unknown zone";
    summaryEl.textContent = "";
    var hero = el("div", "", "hero panel" + (prog.final ? "" : " partial"));
    var top = el("div", "", "hero-top");
    var titleWrap = el("div", "", "hero-title");
    titleWrap.appendChild(el("div", "Raid overview", "hero-eyebrow"));
    titleWrap.appendChild(el("h1", zoneText));
    var sub = el("div", "", "hero-sub");
    if (parsed.length > 0) {
      sub.appendChild(el("span", fmtDate(earliest, year)));
      sub.appendChild(el("span", "·", "sep"));
      sub.appendChild(el("span", fmtTimeOfDay(earliest) + " – " + fmtTimeOfDay(latest)));
      sub.appendChild(el("span", "·", "sep"));
      if (state.overviewScope === "bosses") {
        sub.appendChild(el("span", parsed.length === 1 ? "1 pull" : "Pulls " + parsed[0].n + " – " + parsed[parsed.length - 1].n));
      } else if (state.overviewScope === "trash") {
        sub.appendChild(el("span", trashCount === 1 ? "1 trash stretch" : "Trash " + Math.min.apply(null, trashNums) + " – " + Math.max.apply(null, trashNums)));
      } else {
        sub.appendChild(el("span", "Bosses " + bossCount + (trashCount > 0 ? " · Trash " + trashCount : "")));
      }
      if (state.overviewScope !== "bosses") {
        sub.appendChild(el("span", "·", "sep"));
        sub.appendChild(el("span", state.overviewScope === "trash"
          ? "Fighting time excludes gaps over 15s without combat"
          : "Trash fighting time excludes gaps over 15s without combat"));
      }
    }
    titleWrap.appendChild(sub);
    top.appendChild(titleWrap);
    hero.appendChild(top);
    var stats = el("div", "", "stat-grid");
    var totalDeaths = 0;
    for (var di = 0; di < parsed.length; di++) {
      var dd = safeDeaths(parsed[di].data);
      totalDeaths += Array.isArray(parsed[di].data.deaths) ? dd.length : 0;
    }
    if (state.overviewScope === "bosses") {
      stats.appendChild(statBlock("Kills", fmt(kills), ""));
      stats.appendChild(statBlock("Wipes", fmt(wipes), ""));
      stats.appendChild(statBlock("Pulls", fmt(prog.loaded) + " of " + fmt(prog.total), ""));
      stats.appendChild(statBlock("Total fight time", fmtDuration(fightTime), ""));
    } else if (state.overviewScope === "trash") {
      stats.appendChild(statBlock("Trash stretches", fmt(prog.loaded) + " of " + fmt(prog.total), ""));
      stats.appendChild(statBlock("Deaths", fmt(totalDeaths), ""));
      stats.appendChild(statBlock("Total fight time", fmtDuration(fightTime), ""));
      stats.appendChild(statBlock("Players", fmt(playerSet.size), ""));
    } else {
      stats.appendChild(statBlock("Kills", fmt(kills), ""));
      stats.appendChild(statBlock("Wipes", fmt(wipes), ""));
      stats.appendChild(statBlock("Bosses", fmt(bossCount), ""));
      stats.appendChild(statBlock("Trash", fmt(trashCount), ""));
      stats.appendChild(statBlock("Total fight time", fmtDuration(fightTime), ""));
    }
    hero.appendChild(stats);
    summaryEl.appendChild(hero);
  }

  function renderOverviewPullsTable(parsed, prog) {
    overviewPullsEl.textContent = "";
    overviewProgressEl.textContent = prog.total === 0 ? "" : prog.text;
    overviewProgressEl.hidden = prog.final || prog.total === 0;
    var ids = overviewViewIds();
    if (ids.length === 0) {
      if (state.pulls.length === 0) overviewPullsEl.appendChild(el("div", "No pulls uploaded yet. This page checks for new pulls automatically.", "empty"));
      else overviewPullsEl.appendChild(el("div", "No trash stretches uploaded yet.", "empty"));
      return;
    }
    var byNum = new Map();
    for (var pi = 0; pi < parsed.length; pi++) byNum.set(parsed[pi].n, parsed[pi].data);
    var tableScope = state.overviewScope;
    var columns = [
      { label: tableScope === "bosses" ? "Pull" : "Ref", cls: "num" },
      { label: tableScope === "bosses" ? "Boss" : (tableScope === "trash" ? "Stretch" : "Boss / Trash"), cls: "ability" },
      { label: "Result", cls: "" },
      { label: "Duration", cls: "num" },
      { label: "DPS", cls: "num" },
      { label: "HPS", cls: "num" },
      { label: "Deaths", cls: "num" }
    ];
    var rows = [];
    var rowIds = [];
    var newestPull = state.pulls.length > 0 ? state.pulls[state.pulls.length - 1] : null;
    for (var i = 0; i < ids.length; i++) {
      var n = ids[i];
      var trash = isTrashId(n);
      var data = byNum.get(n);
      rowIds.push(n);
      if (data) {
        var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
        var players = safePlayers(data);
        var duration = durationOf(data);
        var dmg = 0, eff = 0;
        for (var p = 0; p < players.length; p++) { dmg += players[p].damage; eff += players[p].effectiveHealing; }
        var deaths = Array.isArray(data.deaths) ? safeDeaths(data).length : players.reduce(function (a, pl) { return a + pl.deaths; }, 0);
        var name = trash ? "Trash" : (cleanStr(enc.name) || (enc.boss === false ? "Trash" : "Encounter " + n));
        var attempt = trash ? null : attemptForPull(n);
        var nameBtn = document.createElement("button");
        nameBtn.type = "button";
        nameBtn.className = "pull-link" + (trash ? " pull-link-trash" : "");
        if (trash) {
          nameBtn.setAttribute("data-trash", String(-n));
          nameBtn.setAttribute("aria-label", "Open Trash " + (-n));
        }
        nameBtn.appendChild(el("span", name));
        if (attempt !== null) nameBtn.appendChild(el("span", "Attempt " + fmt(attempt), "pull-link-attempt"));
        (function (pullNumber) {
          nameBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            var target = pullNumber;
            var newest = !isTrashId(target) && state.pulls.length > 0 && target === state.pulls[state.pulls.length - 1];
            selectView(target, newest, true);
          });
        })(n);
        var result = trash ? "—" : (enc.kill ? "Kill" : (enc.boss === false ? "Encounter" : "Wipe"));
        var resultNode = el("span", result, "outcome-text " + (trash ? "neutral" : (enc.kill ? "kill" : (enc.boss === false ? "neutral" : "wipe"))));
        rows.push([
          trash ? "T" + (-n) : String(n), nameBtn, resultNode, fmtDuration(duration),
          fmtPerSecond(dmg, duration), fmtPerSecond(eff, duration), fmt(deaths)
        ]);
      } else if (state.failed.has(n)) {
        var fail = state.failed.get(n);
        rows.push([trash ? "T" + (-n) : String(n), fail.permanent ? "Unavailable (error)" : "Unavailable (retrying)", "—", "—", "—", "—", "—"]);
      } else if (state.meta.has(n)) {
        var mmeta = state.meta.get(n);
        if (trash) {
          rows.push([
            "T" + (-n), "Trash", el("span", "—", "outcome-text neutral"),
            typeof mmeta.startMs === "number" && typeof mmeta.endMs === "number" ? fmtDuration(Math.max(0, (mmeta.endMs - mmeta.startMs) / 1000)) : "—",
            "…", "…", "…"
          ]);
        } else if (mmeta.boss || mmeta.result || mmeta.durationMs !== null) {
          var mname = cleanStr(mmeta.boss) || ("Encounter " + n);
          var mresult = mmeta.result === "kill" ? "Kill" : (mmeta.result === "wipe" ? "Wipe" : "Unknown");
          var mresultNode = el("span", mresult, "outcome-text " + (mmeta.result === "kill" ? "kill" : (mmeta.result === "wipe" ? "wipe" : "neutral")));
          rows.push([
            String(n), mname, mresultNode,
            mmeta.durationMs !== null ? fmtDuration(mmeta.durationMs / 1000) : "—",
            "…", "…", "…"
          ]);
        } else {
          rows.push([String(n), "Loading encounter…", "…", "…", "…", "…", "…"]);
        }
      } else {
        rows.push([trash ? "T" + (-n) : String(n), trash ? "Loading trash…" : "Loading encounter…", "…", "…", "…", "…", "…"]);
      }
    }
    overviewPullsEl.appendChild(buildTable(columns, rows, "overview-table"));
    var trs = overviewPullsEl.querySelectorAll("tbody tr");
    for (var dl = 0; dl < trs.length; dl++) {
      var dlCells = trs[dl].children;
      for (var dc = 0; dc < dlCells.length && dc < columns.length; dc++) {
        dlCells[dc].setAttribute("data-label", columns[dc].label);
      }
    }
    for (var ri = 0; ri < trs.length && ri < rowIds.length; ri++) {
      (function (tr, pullNumber) {
        if (!byNum.has(pullNumber) && state.failed.has(pullNumber)) return;
        if (isTrashId(pullNumber) && !byNum.has(pullNumber) && !state.meta.has(pullNumber)) return;
        tr.className = "overview-row-clickable" + (isTrashId(pullNumber) ? " overview-row-trash" : "");
        tr.addEventListener("click", function () {
          var newest = !isTrashId(pullNumber) && newestPull !== null && pullNumber === newestPull;
          selectView(pullNumber, newest, true);
        });
      })(trs[ri], rowIds[ri]);
    }
  }

  function renderOverviewDeaths(players, prog) {
    overviewDeathsEl.textContent = "";
    var dead = players.filter(function (p) { return p.deaths > 0; }).sort(function (a, b) {
      return b.deaths - a.deaths || a.name.localeCompare(b.name);
    });
    var total = 0;
    for (var i = 0; i < dead.length; i++) total += dead[i].deaths;
    overviewDeathsSubEl.textContent = overviewPartialPrefix(prog) + fmt(total) + (total === 1 ? " death" : " deaths");
    if (dead.length === 0) {
      overviewDeathsEl.appendChild(el("div", "No deaths recorded.", "empty"));
      return;
    }
    var list = el("ul", "", "plain-list");
    for (var k = 0; k < dead.length; k++) {
      var p = dead[k];
      var li = document.createElement("li");
      var cls = classFor(p);
      li.appendChild(el("span", p.name, "who " + classCss(cls)));
      li.appendChild(el("span", (cls ? cls + " · " : "") + p.deaths + (p.deaths === 1 ? " death" : " deaths"), "muted"));
      list.appendChild(li);
    }
    overviewDeathsEl.appendChild(list);
  }

  function renderOverview() {
    updateOverlapTrims();
    var parsed = parsedPullsInOrder();
    var prog = overviewProgress();
    if (state.pulls.length === 0) {
      renderStatePanel("No pulls uploaded yet.", "This page checks for new pulls automatically.", false);
    } else {
      renderOverviewSummary(parsed, prog);
      document.title = "Raid overview — CombatScribe";
    }
    renderOverviewTimeline();
    renderOverviewPullsTable(parsed, prog);
    var agg = overviewTotals(parsed);
    var prefix = overviewPartialPrefix(prog);
    if (parsed.length === 0) {
      overviewDamageEl.textContent = "";
      overviewHealingEl.textContent = "";
      overviewDamageSubEl.textContent = prog.total > 0 ? "Waiting for pulls to load…" : "No pulls loaded";
      overviewHealingSubEl.textContent = prog.total > 0 ? "Waiting for pulls to load…" : "No pulls loaded";
      overviewDamageEl.appendChild(el("div", "No pulls loaded yet.", "meter-empty"));
      overviewHealingEl.appendChild(el("div", "No pulls loaded yet.", "meter-empty"));
      renderOverviewDeaths([], prog);
      return;
    }
    renderOverviewMeters();
    renderOverviewDeaths(agg.players, prog);
  }

  function groupEventSummary(events) {
    var byCaster = new Map();
    for (var i = 0; i < events.length; i++) {
      var e = events[i];
      var c = byCaster.get(e[1]);
      if (!c) { c = { count: 0, pairs: new Map() }; byCaster.set(e[1], c); }
      c.count += 1;
      var key = e[3] + " → " + e[2];
      c.pairs.set(key, (c.pairs.get(key) || 0) + 1);
    }
    return Array.from(byCaster.entries()).map(function (entry) {
      var pairs = Array.from(entry[1].pairs.entries()).sort(function (a, b) {
        return b[1] - a[1] || a[0].localeCompare(b[0]);
      });
      var parts = pairs.slice(0, 6).map(function (p) { return p[0] + " ×" + p[1]; });
      if (pairs.length > 6) parts.push("+" + (pairs.length - 6) + " more");
      return { caster: entry[0], count: entry[1].count, detail: parts.join("; ") };
    }).sort(function (a, b) { return b.count - a.count || a.caster.localeCompare(b.caster); });
  }

  function makeTabPanel(title, sub, content) {
    var panel = el("article", "", "panel sub-panel");
    var head = el("div", "", "panel-head");
    var wrap = el("div", "");
    wrap.appendChild(el("h2", title));
    wrap.appendChild(el("span", sub, "panel-sub"));
    head.appendChild(wrap);
    panel.appendChild(head);
    panel.appendChild(content);
    return panel;
  }

  function computeUtility(parsed) {
    var dispels = new Map(), interrupts = new Map(), deaths = new Map(), res = new Map(), absorbs = new Map(), avoidance = new Map(), buffs = new Map();
    var uniqueBuffs = new Set();
    var legacyDetails = { interrupts: [], dispels: [], resurrects: [] };
    var hasUtility = false;
    for (var pi = 0; pi < parsed.length; pi++) {
      var data = parsed[pi].data;
      var u = data && data.utility && typeof data.utility === "object" ? data.utility : null;
      if (u) {
        hasUtility = true;
        addPairRows(u.dispels, dispels);
        addPairRows(u.interrupts, interrupts);
        addPairRows(u.deaths, deaths);
        addPairRows(u.resurrections, res);
        addPairRows(u.absorbs, absorbs);
        addPairRows(u.buffs, buffs);
        var av = Array.isArray(u.avoidance) ? u.avoidance : [];
        for (var ai = 0; ai < av.length; ai++) {
          var a = av[ai];
          if (!Array.isArray(a) || typeof a[0] !== "string") continue;
          var cur = avoidance.get(a[0]) || [a[0], 0, 0, 0, 0, 0, 0, 0, 0, 0];
          for (var k = 1; k <= 9; k++) cur[k] += nonNeg(a[k]);
          avoidance.set(a[0], cur);
        }
      }
      var ps = safePlayers(data);
      for (var p = 0; p < ps.length; p++) {
        var pl = ps[p];
        if (!u && pl.deaths > 0) bump(deaths, pl.name, pl.deaths);
        if (!u) {
          var avo = pl.avoidance;
          if (avo && avo.total > 0) {
            var ex = avoidance.get(pl.name) || [pl.name, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            ex[1] += avo.total; ex[2] += avo.dodges; ex[3] += avo.parries; ex[4] += avo.blocks; ex[5] += avo.missedBy; ex[6] += avo.misses; ex[7] += avo.fullResists; ex[8] += avo.fullAbsorbs; ex[9] += avo.fullBlocks;
            avoidance.set(pl.name, ex);
          }
        }
      }
      var evInts = safeTimedEvents(data, "interrupts");
      for (var ii = 0; ii < evInts.length; ii++) {
        var e = evInts[ii];
        if (!u) { bump(interrupts, String(e[1]), 1); }
        legacyDetails.interrupts.push({ caster: String(e[1]), count: 1, text: String(e[1]) + " interrupts " + String(e[2]) + " with " + String(e[3]) });
      }
      var evDisp = safeTimedEvents(data, "dispels");
      for (var dj = 0; dj < evDisp.length; dj++) {
        var de = evDisp[dj];
        if (!u) bump(dispels, String(de[1]), 1);
        legacyDetails.dispels.push({ caster: String(de[1]), count: 1, text: String(de[1]) + " dispels " + String(de[3]) + " on " + String(de[2]) });
      }
      var evRes = safeTimedEvents(data, "resurrects");
      for (var rk = 0; rk < evRes.length; rk++) {
        var re = evRes[rk];
        if (!u) bump(res, String(re[1]), 1);
        legacyDetails.resurrects.push({ caster: String(re[1]), count: 1, text: String(re[1]) + " resurrects " + String(re[2]) });
      }
      var abs = safeAbsorbs(data);
      for (var ab = 0; ab < abs.length; ab++) if (!u) bump(absorbs, String(abs[ab][0]), nonNeg(abs[ab][1]));
      var buffRows = safeBuffs(data);
      for (var br = 0; br < buffRows.length; br++) {
        uniqueBuffs.add(buffRows[br][1]);
        if (!u) bump(buffs, buffRows[br][0], 1);
      }
    }
    return { dispels: dispels, interrupts: interrupts, deaths: deaths, resurrections: res, absorbs: absorbs, avoidance: avoidance, buffs: buffs, uniqueBuffs: uniqueBuffs.size, legacyDetails: legacyDetails, fromContract: hasUtility };
  }

  function addPairRows(list, map) {
    var arr = Array.isArray(list) ? list : [];
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      if (Array.isArray(r) && typeof r[0] === "string") bump(map, r[0], nonNeg(r[1]));
    }
  }
  function bump(map, key, val) {
    if (!(val > 0)) return;
    map.set(key, (map.get(key) || 0) + val);
  }

  function utilityBarSvg(value, maxVal) {
    var bar = svgEl("svg");
    bar.setAttribute("class", "u-bar");
    bar.setAttribute("viewBox", "0 0 100 10");
    bar.setAttribute("preserveAspectRatio", "none");
    bar.setAttribute("aria-hidden", "true");
    var fill = svgEl("rect");
    fill.setAttribute("class", "u-fill");
    fill.setAttribute("x", "0");
    fill.setAttribute("y", "0");
    fill.setAttribute("height", "10");
    fill.setAttribute("width", (maxVal > 0 ? Math.max(0, Math.min(100, (value / maxVal) * 100)) : 0).toFixed(1));
    bar.appendChild(fill);
    return bar;
  }

  function utilityRowButton(container, row, maxVal, scope, labelForVal, onOpen) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "utility-row " + classCss(state.classes.get(row[0]) || "");
    var clsName = state.classes.get(row[0]) || "";
    btn.appendChild(el("span", row.rank + ".", "u-rank"));
    var img = document.createElement("img");
    img.className = "u-icon class-icon";
    img.src = iconUrl(clsName);
    img.alt = "";
    img.width = 20; img.height = 20; img.draggable = false;
    btn.appendChild(img);
    btn.appendChild(el("span", row[0], "u-name"));
    btn.appendChild(utilityBarSvg(row[1], maxVal));
    btn.appendChild(el("span", labelForVal(row[1]), "u-val"));
    if (onOpen) btn.addEventListener("click", function () { openDetail(row[0], false, scope); });
    container.appendChild(btn);
  }

  function utilityPanel(title, summary, rows, maxVal, scope, labelForVal, details) {
    var panel = el("section", "", "utility-panel panel");
    var head = el("div", "", "utility-head");
    var t = el("button", title + " v", "utility-title");
    t.type = "button";
    head.appendChild(t);
    head.appendChild(el("span", summary, "utility-total"));
    panel.appendChild(head);
    if (!rows || rows.length === 0) {
      panel.appendChild(el("div", "None recorded.", "empty"));
      return panel;
    }
    var list = el("div", "", "utility-list");
    for (var i = 0; i < rows.length; i++) {
      utilityRowButton(list, rows[i], maxVal, scope, labelForVal, true);
    }
    panel.appendChild(list);
    if (details && details.length > 0) {
      var map = new Map();
      for (var d = 0; d < details.length; d++) {
        map.set(details[d].caster, (map.get(details[d].caster) || []).concat(details[d].text));
      }
      map.forEach(function (items, caster) {
        var uniq = items.slice(0, 4);
        var text = caster + ": " + uniq.join("; ") + (items.length > 4 ? " +" + (items.length - 4) + " more" : "");
        panel.appendChild(el("div", text, "utility-detail"));
      });
    }
    return panel;
  }

  function sortedMapRows(map) {
    return Array.from(map.entries()).map(function (e) { return [e[0], e[1]]; }).sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0]); });
  }

  function renderUtilityBody(data) {
    utilityBodyEl.textContent = "";
    var parsed = selectedParsedForMeters();
    if (parsed.length === 0) {
      var noSel = isTrashId(selectedPullNumber()) ? "No stretch selected." :
        (isTrashContextView() ? "No trash stretch selected." : (isAllContextView() ? "No pull or stretch selected." : "No pull selected."));
      utilityBodyEl.appendChild(el("div", noSel, "empty panel"));
      return;
    }
    var scope = isOverviewView() || isGroupView() ? "combined" : "pull";
    var u = computeUtility(parsed);
    var grid = el("div", "", "utility-grid");
    var dispelRows = sortedMapRows(u.dispels).map(function (r, i) { return { rank: i + 1, 0: r[0], 1: r[1] }; });
    var intRows = sortedMapRows(u.interrupts).map(function (r, i) { return { rank: i + 1, 0: r[0], 1: r[1] }; });
    // The row object above uses numeric keys; rebuild normal arrays for clarity.
    function rowsFromMap(map, fmtVal) {
      return sortedMapRows(map).map(function (r, i) { return { rank: i + 1, name: r[0], val: r[1] }; });
    }
    function panelFromMap(title, map, fmtVal, details, detailMode) {
      var rows = rowsFromMap(map);
      var max = rows.length > 0 ? rows[0].val : 1;
      var panel = el("section", "", "utility-panel panel");
      var head = el("div", "", "utility-head");
      var t = el("button", title + " v", "utility-title");
      t.type = "button";
      head.appendChild(t);
      var total = 0;
      for (var i = 0; i < rows.length; i++) total += rows[i].val;
      head.appendChild(el("span", fmtVal(total) + " total", "utility-total"));
      panel.appendChild(head);
      if (rows.length === 0) {
        panel.appendChild(el("div", "None recorded.", "empty"));
        return panel;
      }
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        var btn = document.createElement("button");
        btn.type = "button";
        var clsName = state.classes.get(row.name) || "";
        btn.className = "utility-row " + classCss(clsName);
        btn.appendChild(el("span", row.rank + ".", "u-rank"));
        var img = document.createElement("img");
        img.className = "u-icon class-icon";
        img.src = iconUrl(clsName);
        img.alt = ""; img.width = 20; img.height = 20; img.draggable = false;
        btn.appendChild(img);
        btn.appendChild(el("span", row.name, "u-name"));
        btn.appendChild(utilityBarSvg(row.val, max));
        btn.appendChild(el("span", fmtVal(row.val), "u-val"));
        (function (nm, mode) { btn.addEventListener("click", function () { openDetail(nm, false, scope, mode); }); })(row.name, detailMode);
        panel.appendChild(btn);
      }
      if (details && details.length > 0) {
        var byCaster = new Map();
        for (var d = 0; d < details.length; d++) {
          if (!byCaster.has(details[d].caster)) byCaster.set(details[d].caster, []);
          byCaster.get(details[d].caster).push(details[d].text);
        }
        byCaster.forEach(function (items) {
          var uniq = items.slice(0, 4);
          panel.appendChild(el("div", uniq.join("; ") + (items.length > 4 ? " +" + (items.length - 4) + " more" : ""), "utility-detail"));
        });
      }
      return panel;
    }
    grid.appendChild(panelFromMap("Dispels/Decurses", u.dispels, fmt, u.legacyDetails.dispels, "dispels"));
    grid.appendChild(panelFromMap("Interrupts", u.interrupts, fmt, u.legacyDetails.interrupts, "interrupts"));
    grid.appendChild(panelFromMap("Deaths", u.deaths, fmt, null));
    grid.appendChild(panelFromMap("Resurrections", u.resurrections, fmt, u.legacyDetails.resurrects));
    grid.appendChild(panelFromMap("Damage Absorbed", u.absorbs, fmt, null));
    // Avoidance panel
    var avoidRows = Array.from(u.avoidance.values()).filter(function (r) { return r[1] > 0; }).sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0]); });
    var avoidPanel = el("section", "", "utility-panel panel");
    var ah = el("div", "", "utility-head");
    ah.appendChild(el("button", "Avoidance (Dodge/Parry) v", "utility-title"));
    var avoidTotal = 0;
    for (var ai = 0; ai < avoidRows.length; ai++) avoidTotal += avoidRows[ai][1];
    ah.appendChild(el("span", fmt(avoidTotal) + " total", "utility-total"));
    avoidPanel.appendChild(ah);
    if (avoidRows.length === 0) avoidPanel.appendChild(el("div", "None recorded.", "empty"));
    else {
      var acols = [
        { label: "Player", cls: "ability" }, { label: "Total", cls: "num" }, { label: "Dodge", cls: "num" }, { label: "Parry", cls: "num" },
        { label: "Block", cls: "num" }, { label: "Miss", cls: "num" }, { label: "Full Mit", cls: "num" }
      ];
      var arows = avoidRows.map(function (r) {
        return [r[0], fmt(r[1]), fmt(r[2]), fmt(r[3]), fmt(r[4]), fmt(r[5] + r[6]), fmt(r[7] + r[8] + r[9])];
      });
      avoidPanel.appendChild(buildTable(acols, arows));
    }
    grid.appendChild(avoidPanel);
    utilityBodyEl.appendChild(grid);

    // Buff uptime section (formerly the separate Buffs tab; PR4 keeps it in Utility)
    var buffStack = el("div", "", "tab-stack");
    var buffsWrap = el("div", "", "panel sub-panel");
    buffsWrap.id = "utility-buffs";
    var bh = el("div", "", "panel-head");
    var bht = el("div", "", "panel-head-text");
    bht.appendChild(el("h2", "BUFF UPTIME"));
    var buffRowsAll = [];
    var combinedBuffTime = null;
    if (parsed.length > 1) {
      var mergedBuffs = mergedBuffRows(parsed);
      buffRowsAll = mergedBuffs.rows;
      combinedBuffTime = mergedBuffs.playerDuration;
    } else {
      for (var pp = 0; pp < parsed.length; pp++) {
        var rowsB = safeBuffs(parsed[pp].data);
        for (var x = 0; x < rowsB.length; x++) buffRowsAll.push(rowsB[x]);
      }
    }
    var singleBuffDuration = parsed.length === 1 ? durationOf(parsed[0].data) : 0;
    bht.appendChild(el("span", fmt(u.buffs.size) + (u.buffs.size === 1 ? " player" : " players") + " · " + fmt(u.uniqueBuffs) + (u.uniqueBuffs === 1 ? " unique aura" : " unique auras"), "panel-sub"));
    bh.appendChild(bht);
    buffsWrap.appendChild(bh);
    var trashUtility = isTrashId(selectedPullNumber()) || isTrashContextView();
    var allUtility = isAllContextView();
    var partialBuff;
    if (isTrashId(selectedPullNumber())) {
      partialBuff = "Partial data: only aura events inside the trash stretch are available. Auras applied before the stretch are missing, so uptimes can be lower than the full stretch.";
    } else if (isOverviewView() && state.overviewScope === "trash") {
      partialBuff = "Partial data: only aura events inside each trash stretch are available. Auras applied before the stretch are missing, so uptimes can be lower than the full stretch.";
    } else if (allUtility) {
      partialBuff = "Partial data: only aura events inside each pull or trash stretch are available. Auras applied before them are missing, so uptimes can be lower than the full fight or stretch.";
    } else {
      partialBuff = "Partial data: only aura events inside this pull are available. Auras applied before the pull are missing, so uptimes can be lower than the full fight.";
    }
    for (var pp2 = 0; pp2 < parsed.length; pp2++) {
      var pn = parsed[pp2].n;
      var pd = parsed[pp2].data;
      if (!trashUtility && !allUtility && pd.partial && typeof pd.partial.buffs === "string") partialBuff = "Partial data: " + pd.partial.buffs;
    }
    buffsWrap.appendChild(el("div", partialBuff, "note-banner"));
    if (buffRowsAll.length === 0) {
      buffsWrap.appendChild(el("div", (trashUtility || allUtility) ? "No buffs recorded in this selection." : "No buffs recorded in this pull.", "empty"));
    } else {
      var byPlayerBuff = new Map();
      for (var bi = 0; bi < buffRowsAll.length; bi++) {
        var brow = buffRowsAll[bi];
        if (!byPlayerBuff.has(brow[0])) byPlayerBuff.set(brow[0], []);
        byPlayerBuff.get(brow[0]).push(brow);
      }
      var pnames = Array.from(byPlayerBuff.keys()).sort(function (a, b) { return a.localeCompare(b); });
      for (var pni = 0; pni < pnames.length; pni++) {
        var pname = pnames[pni];
        var list = byPlayerBuff.get(pname);
        list.sort(function (a, b) {
          var pa = buffPriority(a[1]);
          var pb = buffPriority(b[1]);
          if (pa !== pb) return pa - pb;
          if (b[2] !== a[2]) return b[2] - a[2];
          return a[1].localeCompare(b[1]);
        });
        var shown = list.slice(0, 30);
        var bcols = [
          { label: "Buff", cls: "ability" }, { label: "Uptime", cls: "num" }, { label: "Duration", cls: "num" },
          { label: "Gains", cls: "num" }, { label: "Fades", cls: "num" }
        ];
        var brows = shown.map(function (b) {
          var durationText = "—";
          if (b[2] > 0) {
            if (combinedBuffTime) durationText = fmtDuration(b[5]);
            else durationText = fmtDuration(b[2] * singleBuffDuration);
          }
          return [b[1], fmtOne(b[2] * 100) + "%", durationText, fmt(b[3]), fmt(b[4])];
        });
        var details = document.createElement("details");
        details.className = "buff-block";
        details.setAttribute("data-buff-player", pname);
        var buffWasOpen = state.utilityOpen[pname];
        details.open = buffWasOpen === undefined ? pni === 0 : !!buffWasOpen;
        (function (playerName, node) {
          node.addEventListener("toggle", function () {
            state.utilityOpen[playerName] = node.open;
          });
        })(pname, details);
        var summary = document.createElement("summary");
        summary.setAttribute("data-buff-player", pname);
        summary.textContent = pname + " · " + fmt(list.length) + (list.length === 1 ? " aura" : " auras");
        details.appendChild(summary);
        var block = el("div", "", "player-table-block");
        block.appendChild(buildTable(bcols, brows, "buff-table"));
        if (list.length > 30) block.appendChild(el("div", "+" + (list.length - 30) + " more auras not shown.", "table-note"));
        details.appendChild(block);
        buffsWrap.appendChild(details);
      }
    }
    buffStack.appendChild(buffsWrap);
    utilityBodyEl.appendChild(buffStack);
    if (buffsBodyEl) { buffsBodyEl.textContent = ""; }
  }

  function buffPriority(name) {
    var lower = String(name).toLowerCase();
    for (var i = 0; i < MAJOR_BUFFS.length; i++) {
      if (lower === MAJOR_BUFFS[i]) return i;
    }
    for (var j = 0; j < MAJOR_BUFFS.length; j++) {
      if (lower.indexOf(MAJOR_BUFFS[j]) !== -1) return 100 + j;
    }
    return 999;
  }

  function renderBuffsBody(data) {
    // Buffs now live in the Utility tab; keep a legacy hidden renderer.
    if (buffsBodyEl) buffsBodyEl.textContent = "";
  }

  var CONSUME_CATEGORY_ORDER = [
    "Flasks", "Elixirs", "Potions", "Food & Drink", "Weapon Buffs",
    "Jujus", "Blasted Lands", "Zanza", "Scrolls", "Engineering",
    "Bandages", "Utility", "Other"
  ];
  var CONSUME_SHORT_LABELS = {
    "Flasks": "Flask", "Elixirs": "Elixir", "Potions": "Potion",
    "Food & Drink": "Food", "Weapon Buffs": "Weap.", "Jujus": "Juju",
    "Blasted Lands": "BL", "Zanza": "Zanza", "Scrolls": "Scroll",
    "Engineering": "Eng.", "Bandages": "Band.", "Utility": "Util.", "Other": "Other"
  };
  var CONSUME_CATEGORY_COLORS = {
    "Flasks": "#a335ee", "Elixirs": "#1ec81e", "Potions": "#ff5050",
    "Food & Drink": "#d2a55a", "Weapon Buffs": "#b4b4b4", "Jujus": "#00c8c8",
    "Blasted Lands": "#c88c32", "Zanza": "#ffb400", "Scrolls": "#b4c8ff",
    "Engineering": "#ff7800", "Bandages": "#ffc8c8", "Utility": "#c8c8c8",
    "Other": "#8c8c8c"
  };
  var CONSUME_CHART_PALETTE = ["#ffd159", "#8ce6ff", "#ff8c8c", "#8cffa6", "#b58cff", "#ff8cd1"];

  function consumeCategorySlug(category) {
    var slug = String(category).toLowerCase().replace(/[^a-z]+/g, "-");
    return slug || "other";
  }

  function consumeCategoryClass(category) {
    return "cons-tag cons-" + consumeCategorySlug(category);
  }

  function consumeCategoryColor(category) {
    return CONSUME_CATEGORY_COLORS[category] || CONSUME_CATEGORY_COLORS.Other;
  }

  function consumeCategoryShort(category) {
    return CONSUME_SHORT_LABELS[category] || String(category);
  }

  function consumeCategoryRank(category) {
    var idx = CONSUME_CATEGORY_ORDER.indexOf(category);
    return idx < 0 ? 99 : idx;
  }

  function compareText(a, b) {
    var sa = String(a);
    var sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  function collectConsumableData(parsed) {
    var uses = [];
    var fights = [];
    var boundaries = [];
    var offset = 0;
    var list = Array.isArray(parsed) ? parsed : [];
    for (var pi = 0; pi < list.length; pi++) {
      var p = list[pi];
      var dur = durationOf(p.data);
      fights.push({ pull: p.n, start: offset, end: offset + dur, duration: dur });
      if (offset > 0) boundaries.push(offset);
      var rawUses = safeConsumableUses(p.data);
      if (rawUses.length > 0) {
        for (var ui = 0; ui < rawUses.length; ui++) {
          var u = rawUses[ui];
          uses.push({
            t: offset + u[0], localT: u[0], player: u[1], category: u[2], item: u[3],
            pull: p.n, count: 1
          });
        }
      } else {
        var rows = safeConsumables(p.data);
        for (var ri = 0; ri < rows.length; ri++) {
          var count = rows[ri][3] > 0 ? rows[ri][3] : 1;
          for (var ci = 0; ci < count; ci++) {
            uses.push({
              t: null, localT: null, player: rows[ri][0], category: rows[ri][1], item: rows[ri][2],
              pull: p.n, count: 1
            });
          }
        }
      }
      offset += dur;
    }
    return {
      uses: uses,
      fights: fights,
      boundaries: boundaries,
      duration: offset,
      combined: list.length > 1 || isGroupView()
    };
  }

  function consumeUseTimesText(times, combined) {
    if (!times || times.length === 0) return "";
    var sorted = times.slice().sort(function (a, b) {
      var at = a.t !== null && a.t !== undefined && Number.isFinite(Number(a.t)) ? Number(a.t) : nonNeg(a.localT);
      var bt = b.t !== null && b.t !== undefined && Number.isFinite(Number(b.t)) ? Number(b.t) : nonNeg(b.localT);
      return at - bt || nonNeg(a.localT) - nonNeg(b.localT);
    });
    var parts = [];
    var lastLabel = null;
    for (var i = 0; i < sorted.length; i++) {
      var t = sorted[i];
      if (t.localT === null) continue;
      var clock = fmtClock(t.localT);
      var label = combined ? pullCompactLabel(t.pull) + " " + clock : clock;
      if (label !== lastLabel) { parts.push(label); lastLabel = label; }
    }
    return parts.join(", ");
  }

  function buildConsumeOverview(uses) {
    var byPlayer = new Map();
    for (var i = 0; i < uses.length; i++) {
      var u = uses[i];
      var p = byPlayer.get(u.player);
      if (!p) {
        p = { player: u.player, cls: state.classes.get(u.player) || "", total: 0, categories: new Map() };
        byPlayer.set(u.player, p);
      }
      p.total += u.count || 1;
      var c = p.categories.get(u.category);
      if (!c) {
        c = { category: u.category, total: 0, items: new Map() };
        p.categories.set(u.category, c);
      }
      c.total += u.count || 1;
      var it = c.items.get(u.item);
      if (!it) {
        it = { name: u.item, count: 0, times: [] };
        c.items.set(u.item, it);
      }
      it.count += u.count || 1;
      if (u.localT !== null) it.times.push({ pull: u.pull, localT: u.localT, t: u.t });
    }
    var out = [];
    byPlayer.forEach(function (p) {
      var cats = Array.from(p.categories.values());
      cats.sort(function (a, b) { return consumeCategoryRank(a.category) - consumeCategoryRank(b.category) || compareText(a.category, b.category); });
      for (var ci = 0; ci < cats.length; ci++) {
        var items = Array.from(cats[ci].items.values());
        items.sort(function (a, b) { return b.count - a.count || compareText(a.name, b.name); });
        cats[ci].items = items;
      }
      out.push({ player: p.player, cls: p.cls, total: p.total, categories: cats });
    });
    out.sort(function (a, b) { return b.total - a.total || compareText(a.player, b.player); });
    return out;
  }

  function buildConsumeBreakdown(uses) {
    var counts = new Map();
    for (var i = 0; i < uses.length; i++) {
      var u = uses[i];
      counts.set(u.player, (counts.get(u.player) || 0) + (u.count || 1));
    }
    var rows = [];
    counts.forEach(function (value, player) {
      rows.push({ player: player, cls: state.classes.get(player) || "", value: value });
    });
    rows.sort(function (a, b) { return b.value - a.value || compareText(a.player, b.player); });
    var total = 0;
    for (var ti = 0; ti < rows.length; ti++) total += rows[ti].value;
    var top = rows.length > 0 ? rows[0].value : 1;
    for (var j = 0; j < rows.length; j++) {
      rows[j].percent = top > 0 ? (rows[j].value / top) * 100 : 0;
      rows[j].share = total > 0 ? (rows[j].value / total) * 100 : 0;
    }
    return { rows: rows, total: total };
  }

  function buildConsumeMatrix(uses) {
    var used = new Set();
    var builders = new Map();
    for (var i = 0; i < uses.length; i++) {
      var u = uses[i];
      used.add(u.category);
      var b = builders.get(u.player);
      if (!b) {
        b = { player: u.player, cls: state.classes.get(u.player) || "", counts: new Map() };
        builders.set(u.player, b);
      }
      b.counts.set(u.category, (b.counts.get(u.category) || 0) + (u.count || 1));
    }
    var categories = CONSUME_CATEGORY_ORDER.filter(function (cat) { return used.has(cat); });
    var extra = [];
    used.forEach(function (cat) { if (CONSUME_CATEGORY_ORDER.indexOf(cat) === -1) extra.push(cat); });
    extra.sort(compareText);
    categories = categories.concat(extra);
    var rows = [];
    builders.forEach(function (b) {
      var aligned = [];
      var total = 0;
      for (var ci = 0; ci < categories.length; ci++) {
        var count = b.counts.get(categories[ci]) || 0;
        total += count;
        aligned.push(count);
      }
      rows.push({ player: b.player, cls: b.cls, counts: aligned, total: total });
    });
    rows.sort(function (a, b) { return b.total - a.total || compareText(a.player, b.player); });
    return { categories: categories, rows: rows };
  }

  function consumeIntervalsForParsed(parsed) {
    var segments = [];
    var offset = 0;
    var pullList = Array.isArray(parsed) ? parsed : [];
    for (var pi = 0; pi < pullList.length; pi++) {
      var p = pullList[pi];
      var dur = durationOf(p.data);
      segments.push({ pull: p.n, start: offset, end: offset + dur });
      offset += dur;
    }
    var intervalRows = [];
    var auraCategory = new Map();
    var missingAura = false;
    for (var si = 0; si < pullList.length; si++) {
      var entry = lazyFor(pullList[si].n);
      if (!entry.aurasLoaded) { missingAura = true; continue; }
      var ad = entry.auras;
      if (!ad || typeof ad !== "object") continue;
      var seg = segments[si];
      var cats = Array.isArray(ad.consumeCategories) ? ad.consumeCategories : [];
      for (var ci = 0; ci < cats.length; ci++) {
        if (Array.isArray(cats[ci]) && typeof cats[ci][0] === "string" && typeof cats[ci][1] === "string") {
          auraCategory.set(cats[ci][0], cats[ci][1]);
        }
      }
      var ivs = Array.isArray(ad.intervals) ? ad.intervals : [];
      for (var ii = 0; ii < ivs.length; ii++) {
        var row = ivs[ii];
        if (!Array.isArray(row) || typeof row[0] !== "string" || !Array.isArray(row[1])) continue;
        var auraName = row[0];
        var category = auraCategory.get(auraName) || "";
        for (var k = 0; k < row[1].length; k++) {
          var iv = row[1][k];
          if (!Array.isArray(iv) || typeof iv[0] !== "string") continue;
          var start = nonNeg(iv[1]);
          var end = nonNeg(iv[2]);
          if (end <= start) continue;
          intervalRows.push({
            aura: auraName, category: category, player: iv[0],
            start: seg.start + start, end: seg.start + end,
            localStart: start, localEnd: end, pull: pullList[si].n
          });
        }
      }
    }
    return { intervals: intervalRows, auraCategory: auraCategory, missing: missingAura };
  }

  function buildConsumeLayout(data, intervalData, tracked) {
    var categoriesSeen = new Set();
    for (var i = 0; i < data.uses.length; i++) categoriesSeen.add(data.uses[i].category);
    intervalData.auraCategory.forEach(function (cat) { categoriesSeen.add(cat); });
    var available = [];
    for (var ci = 0; ci < CONSUME_CATEGORY_ORDER.length; ci++) {
      if (categoriesSeen.has(CONSUME_CATEGORY_ORDER[ci])) available.push(CONSUME_CATEGORY_ORDER[ci]);
    }
    categoriesSeen.forEach(function (cat) {
      if (CONSUME_CATEGORY_ORDER.indexOf(cat) === -1) available.push(cat);
    });
    var unknown = available.slice(CONSUME_CATEGORY_ORDER.length).sort(compareText);
    available = available.slice(0, CONSUME_CATEGORY_ORDER.length).concat(unknown);
    var groups = [];
    var paletteIndex = 0;
    for (var ai = 0; ai < available.length; ai++) {
      var cat = available[ai];
      var color = CONSUME_CHART_PALETTE[paletteIndex % CONSUME_CHART_PALETTE.length];
      if (!tracked.has(cat)) continue;
      paletteIndex++;
      var auraNames = [];
      intervalData.auraCategory.forEach(function (mapped, aura) { if (mapped === cat) auraNames.push(aura); });
      var hasIntervals = false;
      var intervalPlayers = new Set();
      var barsByPlayer = new Map();
      for (var bi = 0; bi < intervalData.intervals.length; bi++) {
        var iv = intervalData.intervals[bi];
        if (iv.category !== cat) continue;
        hasIntervals = true;
        intervalPlayers.add(iv.player);
        if (!barsByPlayer.has(iv.player)) barsByPlayer.set(iv.player, []);
        barsByPlayer.get(iv.player).push(iv);
      }
      if (state.consumesUi.viewMode === "ticks") {
        hasIntervals = false;
        barsByPlayer = new Map();
        intervalPlayers = new Set();
      }
      var intervalNameSet = new Set();
      for (var ni = 0; ni < intervalData.intervals.length; ni++) intervalNameSet.add(intervalData.intervals[ni].aura);
      var catUses = [];
      for (var ui = 0; ui < data.uses.length; ui++) if (data.uses[ui].category === cat) catUses.push(data.uses[ui]);
      var playerSet = new Set();
      intervalPlayers.forEach(function (pl) { playerSet.add(pl); });
      for (var pu = 0; pu < catUses.length; pu++) playerSet.add(catUses[pu].player);
      var players = Array.from(playerSet).sort(compareText);
      if (players.length === 0) continue;
      var lanes = [];
      for (var pli = 0; pli < players.length; pli++) {
        var player = players[pli];
        var playerUses = catUses.filter(function (u) { return u.player === player; });
        var bars = (barsByPlayer.get(player) || []).slice().sort(function (a, b) { return a.start - b.start || compareText(a.aura, b.aura); });
        var ticks = [];
        for (var ti = 0; ti < playerUses.length; ti++) {
          var use = playerUses[ti];
          if (hasIntervals && intervalNameSet.has(use.item)) continue;
          if (use.t === null) continue;
          ticks.push(use);
        }
        ticks.sort(function (a, b) { return a.t - b.t || compareText(a.item, b.item); });
        lanes.push({ player: player, cls: state.classes.get(player) || "", uses: playerUses.length, bars: bars, ticks: ticks });
      }
      groups.push({
        category: cat, displayName: cat, color: CONSUME_CATEGORY_COLORS[cat] || CONSUME_CATEGORY_COLORS.Other,
        palette: color, hasIntervals: hasIntervals, players: players, lanes: lanes,
        total: catUses.length, intervalNames: intervalNameSet
      });
    }
    return { available: available, groups: groups };
  }

  function renderConsumeOverview(container, collection) {
    var overview = buildConsumeOverview(collection.uses);
    var wrap = el("div", "", "cons-overview");
    for (var i = 0; i < overview.length; i++) {
      var row = overview[i];
      var collapsed = !!state.consumesUi.collapsed[row.player];
      var section = el("section", "", "cons-player-section");
      var header = document.createElement("button");
      header.type = "button";
      header.className = "cons-player-header " + classCss(row.cls);
      header.setAttribute("aria-expanded", collapsed ? "false" : "true");
      header.setAttribute("data-player", row.player);
      header.appendChild(el("span", collapsed ? ">" : "v", "cons-arrow"));
      var img = document.createElement("img");
      img.className = "cons-class-icon class-icon";
      img.src = iconUrl(row.cls);
      img.alt = "";
      img.width = 20; img.height = 20; img.draggable = false;
      header.appendChild(img);
      header.appendChild(el("span", row.player, "cons-player-name"));
      header.appendChild(el("span", row.total + (row.total === 1 ? " use" : " uses"), "cons-player-total"));
      (function (playerName) {
        header.addEventListener("click", function () {
          state.consumesUi.collapsed[playerName] = !state.consumesUi.collapsed[playerName];
          renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
        });
      })(row.player);
      section.appendChild(header);
      if (!collapsed) {
        var body = el("div", "", "cons-player-body");
        for (var ci = 0; ci < row.categories.length; ci++) {
          var cat = row.categories[ci];
          var catRow = el("div", "", "cons-cat-row");
          catRow.setAttribute("data-category", cat.category);
          catRow.appendChild(el("span", "", "cons-dot cons-tag cons-" + consumeCategorySlug(cat.category)));
          catRow.appendChild(el("span", cat.category, "cons-cat-name"));
          catRow.appendChild(el("span", String(cat.total), "cons-cat-total"));
          body.appendChild(catRow);
          for (var ii = 0; ii < cat.items.length; ii++) {
            var item = cat.items[ii];
            var itemRow = el("div", "", "cons-item-row");
            itemRow.setAttribute("data-item", item.name);
            itemRow.appendChild(el("span", item.name, "cons-item-name"));
            var times = consumeUseTimesText(item.times, collection.combined);
            if (times) itemRow.appendChild(el("span", times, "cons-item-times"));
            itemRow.appendChild(el("span", String(item.count), "cons-item-count"));
            body.appendChild(itemRow);
          }
        }
        section.appendChild(body);
      }
      wrap.appendChild(section);
    }
    container.appendChild(wrap);
  }

  function consumeBarSvg(value, max) {
    var svg = svgEl("svg");
    svg.setAttribute("class", "cons-bar-svg u-bar");
    svg.setAttribute("viewBox", "0 0 100 10");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    var fill = svgEl("rect");
    fill.setAttribute("class", "cons-bar-fill u-fill");
    fill.setAttribute("x", "0");
    fill.setAttribute("y", "0");
    fill.setAttribute("height", "10");
    fill.setAttribute("width", (max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0).toFixed(1));
    svg.appendChild(fill);
    return svg;
  }

  function renderConsumeBreakdown(container, collection, scope) {
    var data = buildConsumeBreakdown(collection.uses);
    if (data.rows.length === 0) {
      container.appendChild(el("div", "No consumable usage recorded", "empty"));
      return;
    }
    var head = el("div", "", "meter-cols cons-breakdown-cols");
    var labels = [
      ["", "c-rank"], ["", "c-icon"], ["PLAYER", "c-name"], ["", "c-bar"], ["USES", "c-total"], ["SHARE", "c-pct"]
    ];
    for (var li = 0; li < labels.length; li++) head.appendChild(el("span", labels[li][0], labels[li][1]));
    container.appendChild(head);
    var list = el("div", "", "cons-breakdown-list");
    var max = data.rows.length > 0 ? data.rows[0].value : 1;
    for (var i = 0; i < data.rows.length; i++) {
      var row = data.rows[i];
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "meter-row cons-breakdown-row " + classCss(row.cls);
      btn.setAttribute("data-player", row.player);
      btn.appendChild(el("span", (i + 1) + ".", "c-rank"));
      var img = document.createElement("img");
      img.className = "class-icon c-icon";
      img.src = iconUrl(row.cls);
      img.alt = "";
      img.width = 20; img.height = 20; img.draggable = false;
      btn.appendChild(img);
      btn.appendChild(el("span", row.player, "pname c-name"));
      btn.appendChild(consumeBarSvg(row.value, max));
      btn.appendChild(el("span", fmt(row.value), "c-total"));
      btn.appendChild(el("span", fmtOne(row.share) + "%", "c-pct"));
      (function (playerName) {
        btn.addEventListener("click", function () { openDetail(playerName, false, scope, "consumables"); });
      })(row.player);
      list.appendChild(btn);
    }
    container.appendChild(list);
  }

  function renderConsumeMatrix(container, collection, scope) {
    var matrix = buildConsumeMatrix(collection.uses);
    if (matrix.rows.length === 0) {
      container.appendChild(el("div", "No consumable usage recorded", "empty"));
      return;
    }
    var scroll = el("div", "", "cons-matrix-scroll");
    var table = document.createElement("table");
    table.className = "data cons-matrix-table";
    var thead = document.createElement("thead");
    var htr = document.createElement("tr");
    var thPlayer = document.createElement("th");
    thPlayer.className = "cons-matrix-player";
    thPlayer.textContent = "PLAYER";
    htr.appendChild(thPlayer);
    for (var ci = 0; ci < matrix.categories.length; ci++) {
      var cat = matrix.categories[ci];
      var th = document.createElement("th");
      th.className = "cons-matrix-cat";
      th.textContent = consumeCategoryShort(cat);
      th.title = cat;
      th.setAttribute("data-category", cat);
      htr.appendChild(th);
    }
    var thTotal = document.createElement("th");
    thTotal.className = "cons-matrix-total";
    thTotal.textContent = "TOTAL";
    htr.appendChild(thTotal);
    thead.appendChild(htr);
    table.appendChild(thead);
    var tbody = document.createElement("tbody");
    for (var ri = 0; ri < matrix.rows.length; ri++) {
      var row = matrix.rows[ri];
      var tr = document.createElement("tr");
      tr.setAttribute("data-player", row.player);
      var tdPlayer = document.createElement("th");
      tdPlayer.scope = "row";
      tdPlayer.className = "cons-matrix-player " + classCss(row.cls);
      var pbtn = document.createElement("button");
      pbtn.type = "button";
      pbtn.className = "cons-matrix-player-btn";
      var pimg = document.createElement("img");
      pimg.className = "class-icon";
      pimg.src = iconUrl(row.cls);
      pimg.alt = "";
      pimg.width = 18; pimg.height = 18; pimg.draggable = false;
      pbtn.appendChild(pimg);
      pbtn.appendChild(el("span", row.player, "cons-matrix-player-name"));
      (function (playerName) {
        pbtn.addEventListener("click", function () { openDetail(playerName, false, scope, "consumables"); });
      })(row.player);
      tdPlayer.appendChild(pbtn);
      tr.appendChild(tdPlayer);
      for (var k = 0; k < matrix.categories.length; k++) {
        var td = document.createElement("td");
        var val = row.counts[k] || 0;
        td.className = "cons-matrix-cell num" + (val === 0 ? " zero" : "");
        td.textContent = val === 0 ? "-" : fmt(val);
        tr.appendChild(td);
      }
      var tdT = document.createElement("td");
      tdT.className = "cons-matrix-cell cons-matrix-total num";
      tdT.textContent = fmt(row.total);
      tr.appendChild(tdT);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    container.appendChild(scroll);
  }

  function renderConsumeTimeline(container, parsed, collection, scope) {
    var intervalData = consumeIntervalsForParsed(parsed);
    if (intervalData.missing) {
      var parsedForLoad = Array.isArray(parsed) ? parsed.slice() : [];
      for (var li = 0; li < parsedForLoad.length; li++) {
        (function (pullNo) {
          var ent = lazyFor(pullNo);
          if (ent.aurasLoaded) return;
          loadPullAuras(pullNo).then(function () {
            if (state.consumesUi.mode !== "timeline" || state.tab !== "consumes") return;
            if (!consumablesBodyEl || !consumablesBodyEl.isConnected) return;
            renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
          });
        })(parsedForLoad[li].n);
      }
    }
    var layout = buildConsumeLayout(collection, intervalData, state.consumesUi.tracked);
    var body = el("div", "", "cons-timeline-body");
    var sidebar = el("aside", "", "cons-sidebar");
    sidebar.appendChild(el("div", "VIEW MODE", "cons-sidebar-label"));
    var modeRow = el("div", "", "cons-mode-row");
    var modeButtons = [["bars", "Bars"], ["ticks", "Ticks"]];
    for (var mi = 0; mi < modeButtons.length; mi++) {
      (function (key, label) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "filter-btn cons-mode-btn";
        btn.textContent = label;
        btn.setAttribute("aria-pressed", state.consumesUi.viewMode === key ? "true" : "false");
        btn.addEventListener("click", function () {
          state.consumesUi.viewMode = key;
          renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
        });
        modeRow.appendChild(btn);
      })(modeButtons[mi][0], modeButtons[mi][1]);
    }
    sidebar.appendChild(modeRow);
    sidebar.appendChild(el("div", "", "cons-sidebar-rule"));
    sidebar.appendChild(el("div", "CATEGORIES", "cons-sidebar-label"));
    var catList = el("div", "", "cons-cat-list");
    for (var ai = 0; ai < layout.available.length; ai++) {
      (function (cat) {
        var tracked = state.consumesUi.tracked.has(cat);
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cons-cat-option" + (tracked ? " tracked" : "");
        btn.setAttribute("aria-pressed", tracked ? "true" : "false");
        btn.setAttribute("data-category", cat);
        btn.appendChild(el("span", "", "cons-dot cons-tag cons-" + consumeCategorySlug(cat)));
        btn.appendChild(el("span", (tracked ? "[x] " : "[ ] ") + cat, "cons-cat-option-label"));
        btn.addEventListener("click", function () {
          if (state.consumesUi.tracked.has(cat)) state.consumesUi.tracked.delete(cat);
          else state.consumesUi.tracked.add(cat);
          renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
        });
        catList.appendChild(btn);
      })(layout.available[ai]);
    }
    sidebar.appendChild(catList);
    var actions = el("div", "", "cons-sidebar-actions");
    var allSelected = layout.available.length > 0 && layout.available.every(function (cat) { return state.consumesUi.tracked.has(cat); });
    if (!allSelected && layout.available.length > 0) {
      var selectAllBtn = document.createElement("button");
      selectAllBtn.type = "button";
      selectAllBtn.className = "filter-btn cons-select-all";
      selectAllBtn.textContent = "Select All";
      selectAllBtn.addEventListener("click", function () {
        for (var c = 0; c < layout.available.length; c++) state.consumesUi.tracked.add(layout.available[c]);
        renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
      });
      actions.appendChild(selectAllBtn);
    }
    if (state.consumesUi.tracked.size > 0) {
      var clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "filter-btn cons-clear-all";
      clearBtn.textContent = "Clear All";
      clearBtn.addEventListener("click", function () {
        state.consumesUi.tracked.clear();
        renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
      });
      actions.appendChild(clearBtn);
    }
    sidebar.appendChild(actions);
    body.appendChild(sidebar);

    var chartWrap = el("div", "", "cons-timeline-chart timeline-trackers");
    if (collection.combined) {
      var combinedNote;
      if (isOverviewView() && state.overviewScope === "trash") {
        combinedNote = "Trash stretches are laid end to end on this axis; time outside trash is not shown. Food, flasks and other uses before a stretch are missing.";
      } else if (isOverviewView() && state.overviewScope === "all") {
        combinedNote = "Pulls and trash stretches are laid end to end on this axis; time outside them is not shown. Food, flasks and other uses before a pull or stretch are missing.";
      } else {
        combinedNote = "Fights are laid end to end on this axis; time between fights and trash are not shown. Food, flasks and other uses before a pull are missing.";
      }
      chartWrap.appendChild(el("div", combinedNote, "cons-combined-note"));
    }
    if (layout.groups.length === 0) {
      chartWrap.appendChild(el("div", "Select categories from the sidebar to view consumable usage on the timeline", "empty cons-timeline-empty"));
    } else {
      var axisRows = el("div", "", "lane-rows cons-axis-rows");
      var axisRow = el("div", "", "lane-row cons-axis-row");
      axisRow.appendChild(el("span", "", "lane-label cons-axis-label"));
      var axisPlot = el("div", "", "lane-plot cons-time-axis");
      var ticks = [0, 0.25, 0.5, 0.75, 1];
      for (var ti = 0; ti < ticks.length; ti++) {
        var span = el("span", fmtClock(collection.duration * ticks[ti]), "cons-axis-tick");
        axisPlot.appendChild(span);
      }
      axisRow.appendChild(axisPlot);
      axisRow.appendChild(el("span", "", "lane-right"));
      axisRows.appendChild(axisRow);
      chartWrap.appendChild(axisRows);
      var duration = collection.duration;
      var spanDur = Math.max(duration, 1);
      for (var gi = 0; gi < layout.groups.length; gi++) {
        var group = layout.groups[gi];
        var groupUses = group.total;
        var lg = createLaneGroup(chartWrap, {
          key: "consume-" + consumeCategorySlug(group.category),
          title: group.displayName,
          summary: groupUses + (groupUses === 1 ? " use" : " uses"),
          className: "consume-cat-group",
          readout: true
        });
        lg.group.setAttribute("data-category", group.category);
        var dot = el("span", "", "cons-dot cons-tag cons-" + consumeCategorySlug(group.category));
        lg.head.insertBefore(dot, lg.head.firstChild);
        for (var pli = 0; pli < group.lanes.length; pli++) {
          var lane = group.lanes[pli];
          var laneCls = classCss(lane.cls);
          var laneScope = scope;
          var laneRow = (function (laneItem, cls) {
            return addLaneRow(lg, {
              label: laneItem.player,
              count: laneItem.uses,
              cls: cls,
              plotClass: "cons-plot",
              svgClass: "cons-lane-svg",
              interactive: true,
              className: "consume-lane-row",
              onLabelClick: function () { openDetail(laneItem.player, false, laneScope, "consumables"); }
            });
          })(lane, laneCls);
          laneRow.row.setAttribute("data-player", lane.player);
          laneRow.row.setAttribute("data-category", group.category);
          laneRow.row.setAttribute("data-count", String(lane.uses));
          for (var bi = 0; bi < collection.boundaries.length; bi++) {
            var bsec = collection.boundaries[bi];
            var bline = svgEl("line");
            bline.setAttribute("class", "lane-boundary cons-boundary");
            var bx = duration > 0 ? (bsec / duration) * 1000 : 0;
            bline.setAttribute("x1", bx.toFixed(2));
            bline.setAttribute("x2", bx.toFixed(2));
            bline.setAttribute("y1", "0");
            bline.setAttribute("y2", "20");
            laneRow.svg.appendChild(bline);
          }
          function bindConsumeTip(groupObj, mark, text) {
            var hovered = false, focused = false;
            function sync() { setLaneReadout(groupObj, hovered || focused ? text : ""); }
            mark.addEventListener("pointerenter", function () { hovered = true; sync(); });
            mark.addEventListener("pointerleave", function () { hovered = false; sync(); });
            mark.addEventListener("focus", function () { focused = true; sync(); });
            mark.addEventListener("blur", function () { focused = false; sync(); });
          }
          for (var bai = 0; bai < lane.bars.length; bai++) {
            var bar = lane.bars[bai];
            if (bar.end < 0 || bar.start > duration) continue;
            var bs = Math.max(0, bar.start);
            var be = Math.min(duration, bar.end);
            if (be <= bs) continue;
            var bx0 = (bs / spanDur) * 1000;
            var bw = Math.max(0.4, ((be - bs) / spanDur) * 1000);
            var barRect = svgEl("rect");
            barRect.setAttribute("class", "cons-bar " + laneCls);
            barRect.setAttribute("x", bx0.toFixed(2));
            barRect.setAttribute("y", "4");
            barRect.setAttribute("width", bw.toFixed(2));
            barRect.setAttribute("height", "12");
            barRect.setAttribute("rx", "1");
            barRect.setAttribute("tabindex", "0");
            barRect.setAttribute("role", "img");
            barRect.setAttribute("data-player", bar.player);
            barRect.setAttribute("data-category", group.category);
            barRect.setAttribute("data-item", bar.aura);
            barRect.setAttribute("data-pull", String(bar.pull));
            var barText = (collection.combined ? pullRefLabel(bar.pull) + " · " : "") +
              fmtClock(bar.start) + " to " + fmtClock(bar.end) + " · " + bar.player + " · " + group.displayName + ": " + bar.aura;
            barRect.setAttribute("aria-label", barText);
            var btitle = svgEl("title");
            btitle.textContent = barText;
            barRect.appendChild(btitle);
            bindConsumeTip(lg, barRect, barText);
            laneRow.svg.appendChild(barRect);
          }
          for (var tki = 0; tki < lane.ticks.length; tki++) {
            var tickUse = lane.ticks[tki];
            if (tickUse.t === null || tickUse.t < 0 || tickUse.t > duration) continue;
            var tx = (tickUse.t / spanDur) * 1000;
            var tick = svgEl("rect");
            tick.setAttribute("class", "lane-mark cons-tick " + laneCls);
            tick.setAttribute("x", (tx - 4).toFixed(2));
            tick.setAttribute("y", "6");
            tick.setAttribute("width", "8");
            tick.setAttribute("height", "8");
            tick.setAttribute("rx", "1");
            tick.setAttribute("tabindex", "0");
            tick.setAttribute("role", "img");
            tick.setAttribute("data-time", tickUse.t.toFixed(3));
            tick.setAttribute("data-local-time", tickUse.localT.toFixed(3));
            tick.setAttribute("data-player", tickUse.player);
            tick.setAttribute("data-category", group.category);
            tick.setAttribute("data-item", tickUse.item);
            tick.setAttribute("data-pull", String(tickUse.pull));
            var tickText = (collection.combined ? pullRefLabel(tickUse.pull) + " · " : "") +
              fmtClock(tickUse.t) + " · " + tickUse.player + " · " + group.displayName + ": " + tickUse.item;
            tick.setAttribute("aria-label", tickText);
            var ttitle = svgEl("title");
            ttitle.textContent = tickText;
            tick.appendChild(ttitle);
            bindConsumeTip(lg, tick, tickText);
            laneRow.svg.appendChild(tick);
          }
        }
      }
    }
    body.appendChild(chartWrap);
    container.appendChild(body);
    var cw = chartWrap.clientWidth || (window.innerWidth < 640 ? 360 : 900);
    setLaneAxisClass(chartWrap, cw < 520 ? 78 : 112);
  }

  function buildConsumeUsageDetail(playerName, pulls) {
    var collection = collectConsumableData(pulls);
    var uses = collection.uses.filter(function (u) { return u.player === playerName; });
    var root = el("div", "", "detail-breakdown detail-consumables");
    root.appendChild(el("div", "Total Consumable Uses: " + fmt(uses.length), "section-sub breakdown-total"));
    if (uses.length === 0) {
      root.appendChild(el("div", "No consumables used", "detail-empty"));
      return detailSection("Consumable Usage", "", root);
    }
    var byCat = new Map();
    for (var i = 0; i < uses.length; i++) {
      var u = uses[i];
      if (!byCat.has(u.category)) byCat.set(u.category, new Map());
      var items = byCat.get(u.category);
      if (!items.has(u.item)) items.set(u.item, { name: u.item, count: 0, times: [] });
      var it = items.get(u.item);
      it.count += u.count || 1;
      if (u.localT !== null) it.times.push({ pull: u.pull, localT: u.localT, t: u.t });
    }
    var cats = Array.from(byCat.keys()).sort(function (a, b) { return consumeCategoryRank(a) - consumeCategoryRank(b) || compareText(a, b); });
    for (var ci = 0; ci < cats.length; ci++) {
      var cat = cats[ci];
      var itemMap = byCat.get(cat);
      var itemsArr = Array.from(itemMap.values()).sort(function (a, b) { return b.count - a.count || compareText(a.name, b.name); });
      var catTotal = itemsArr.reduce(function (a, x) { return a + x.count; }, 0);
      var catHead = el("div", "", "cons-detail-cat");
      catHead.appendChild(el("span", "", "cons-dot cons-tag cons-" + consumeCategorySlug(cat)));
      catHead.appendChild(el("span", cat, "cons-detail-cat-name"));
      catHead.appendChild(el("span", "(" + catTotal + ")", "cons-detail-cat-total"));
      root.appendChild(catHead);
      for (var ii = 0; ii < itemsArr.length; ii++) {
        var item = itemsArr[ii];
        var itemRow = el("div", "", "cons-detail-item");
        itemRow.appendChild(el("span", item.name, "cons-detail-item-name"));
        var times = consumeUseTimesText(item.times, collection.combined);
        if (times) itemRow.appendChild(el("span", times, "cons-detail-item-times"));
        itemRow.appendChild(el("span", String(item.count), "cons-detail-item-count"));
        root.appendChild(itemRow);
      }
    }
    return detailSection("Consumable Usage", "", root);
  }

  function renderConsumablesTab(data) {
    consumablesBodyEl.textContent = "";
    var parsed = selectedParsedForMeters();
    var collection = collectConsumableData(parsed);
    var uses = collection.uses;
    var scope = isGroupView() || isOverviewView() ? "combined" : "pull";
    var head = el("div", "", "panel-head");
    var ht = el("div", "", "panel-head-text");
    ht.appendChild(el("h2", "CONSUMES"));
    var subText = fmt(uses.length) + (uses.length === 1 ? " use" : " uses");
    if (collection.combined && collection.fights.length > 0) {
      if (isOverviewView() && state.overviewScope === "trash") {
        var cCountsT = countParsedScopes(parsed);
        subText += " · combined across " + pluralWord(cCountsT.trash, "trash stretch", "trash stretches");
      } else if (isOverviewView() && state.overviewScope === "all") {
        var cCountsA = countParsedScopes(parsed);
        var acrossParts = [];
        if (cCountsA.boss > 0) acrossParts.push(pluralWord(cCountsA.boss, "pull", "pulls"));
        if (cCountsA.trash > 0) acrossParts.push(pluralWord(cCountsA.trash, "trash stretch", "trash stretches"));
        subText += " · combined across " + acrossParts.join(" and ");
      } else {
        subText += " · combined across " + collection.fights.length + (collection.fights.length === 1 ? " fight" : " fights");
      }
    }
    ht.appendChild(el("span", subText, "panel-sub"));
    head.appendChild(ht);
    consumablesBodyEl.appendChild(head);

    var viewTabs = el("div", "", "cons-view-tabs");
    var trashLabels = isTrashId(selectedPullNumber()) || (isOverviewView() && state.overviewScope === "trash");
    var allLabels = isOverviewView() && state.overviewScope === "all";
    var modes = [
      ["overview", "Raid Overview"],
      ["breakdown", "Player Breakdown"],
      ["matrix", trashLabels ? "Stretch Matrix" : (allLabels ? "Pull/Stretch Matrix" : "Encounter Matrix")],
      ["timeline", "Timeline"]
    ];
    for (var m = 0; m < modes.length; m++) {
      (function (key, label) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "filter-btn cons-view-tab";
        btn.textContent = label;
        btn.setAttribute("data-view", key);
        btn.setAttribute("aria-pressed", state.consumesUi.mode === key ? "true" : "false");
        btn.addEventListener("click", function () {
          state.consumesUi.mode = key;
          renderConsumablesTab(selectedPullNumber() !== null ? state.parsed.get(selectedPullNumber()) : null);
        });
        viewTabs.appendChild(btn);
      })(modes[m][0], modes[m][1]);
    }
    consumablesBodyEl.appendChild(viewTabs);

    var consPartialText;
    if (isTrashId(selectedPullNumber())) {
      consPartialText = "Uses before the trash stretch are missing: only consumable uses recorded inside the stretch are listed.";
    } else if (isOverviewView() && state.overviewScope === "trash") {
      consPartialText = "Uses before each trash stretch are missing: only consumable uses recorded inside the stretch are listed.";
    } else if (isOverviewView() && state.overviewScope === "all") {
      consPartialText = "Uses before each pull or trash stretch are missing: only consumable uses recorded inside them are listed.";
    } else {
      consPartialText = "Uses before the pull are missing: only consumable uses recorded inside the encounter are listed.";
    }
    consumablesBodyEl.appendChild(el("div", consPartialText, "note-banner cons-partial"));
    if (uses.length === 0) {
      consumablesBodyEl.appendChild(el("div", "No consumable usage recorded", "empty"));
      return;
    }
    if (state.consumesUi.mode === "breakdown") {
      renderConsumeBreakdown(consumablesBodyEl, collection, scope);
    } else if (state.consumesUi.mode === "matrix") {
      renderConsumeMatrix(consumablesBodyEl, collection, scope);
    } else if (state.consumesUi.mode === "timeline") {
      renderConsumeTimeline(consumablesBodyEl, parsed, collection, scope);
    } else {
      renderConsumeOverview(consumablesBodyEl, collection);
    }
  }

  function deathsForView(parsed) {
    var out = [];
    var hasTrash = false;
    for (var pi = 0; pi < parsed.length; pi++) {
      var n = parsed[pi].n;
      var data = parsed[pi].data;
      var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
      var trashEnc = isTrashId(n) || enc.boss === false;
      if (isTrashId(n)) hasTrash = true;
      var boss = trashEnc ? "Trash" : (cleanStr(enc.name) || "Encounter");
      var attemptLabel = trashEnc ? (isTrashId(n) ? "Trash " + (-n) : "Trash") : boss + " - " + (enc.kill ? "Kill" : "Wipe");
      var deaths = safeDeaths(data);
      for (var i = 0; i < deaths.length; i++) {
        var d = deaths[i];
        out.push({
          pull: n, player: d.player, class: state.classes.get(d.player) || "",
          t: d.t, ts: Number.isFinite(Number(enc.start)) ? Number(enc.start) + d.t : d.t,
          killer: d.killer, ability: d.ability, amount: d.amount,
          encounter: attemptLabel, recap: d.recap, data: data, idx: i, deathIndex: i
        });
      }
    }
    if (hasTrash) out.sort(function (a, b) { return a.ts - b.ts || a.pull - b.pull || a.t - b.t; });
    else out.sort(function (a, b) { return a.pull - b.pull || a.t - b.t; });
    return out;
  }

  function renderDeathLogTab(data) {
    deathlogBodyEl.textContent = "";
    var parsed = selectedParsedForMeters();
    var deaths = deathsForView(parsed);
    var ui = state.deathsUi;
    if (ui.mode === "player") {
      deaths = deaths.filter(function (d) { return state.classes.has(d.player) || parsed.some(function (p) { return findPlayer(safePlayers(p.data), d.player); }); });
    }
    var head = el("div", "", "panel-head");
    var ht = el("div", "", "panel-head-text");
    ht.appendChild(el("h2", "DEATH LOG"));
    var dCounts = countParsedScopes(parsed);
    var acrossText;
    if (isTrashId(selectedPullNumber())) {
      acrossText = pluralWord(1, "trash stretch", "trash stretches");
    } else if (isOverviewView() && state.overviewScope === "trash") {
      acrossText = pluralWord(dCounts.trash, "trash stretch", "trash stretches");
    } else if (isOverviewView() && state.overviewScope === "all") {
      var acrossPartsD = [];
      if (dCounts.boss > 0) acrossPartsD.push(pluralWord(dCounts.boss, "pull", "pulls"));
      if (dCounts.trash > 0) acrossPartsD.push(pluralWord(dCounts.trash, "trash stretch", "trash stretches"));
      acrossText = acrossPartsD.join(" and ");
    } else {
      acrossText = parsed.length + (parsed.length === 1 ? " encounter" : " encounters");
    }
    ht.appendChild(el("span", deaths.length + (deaths.length === 1 ? " death" : " deaths") + " across " + acrossText, "panel-sub"));
    head.appendChild(ht);
    var tools = el("div", "", "meter-head-tools");
    var modes = [["player", "Player Deaths"], ["all", "All Deaths"]];
    for (var m = 0; m < modes.length; m++) {
      (function (key, label) {
        var btn = el("button", label, "filter-btn");
        btn.type = "button";
        btn.setAttribute("aria-pressed", ui.mode === key ? "true" : "false");
        btn.addEventListener("click", function () { ui.mode = key; renderDeathLogTab(data); });
        tools.appendChild(btn);
      })(modes[m][0], modes[m][1]);
    }
    head.appendChild(tools);
    deathlogBodyEl.appendChild(head);
    if (deaths.length === 0) {
      deathlogBodyEl.appendChild(el("div", "No deaths recorded in this selection.", "empty"));
      return;
    }
    var cols = [
      { label: "Time", cls: "num" },
      { label: "Player", cls: "ability" },
      { label: "Killed by", cls: "" },
      { label: "Ability", cls: "ability" },
      { label: "Damage", cls: "num" }
    ];
    var rows = deaths.map(function (d, index) {
      var playerCell = el("span", "", "death-player-wrap");
      playerCell.appendChild(el("span", d.player, "death-player " + classCss(d.class || state.classes.get(d.player) || "")));
      var encLabel = d.encounter;
      if (parsed.length > 1 && d.pull > 0) encLabel += " (pull " + d.pull + ")";
      playerCell.appendChild(el("span", encLabel, "section-sub death-encounter"));
      var time = d.ts > 86400 ? fmtTimeOfDay(d.ts) : fmtClock(d.t);
      var killerCell = el("span", d.killer !== null ? d.killer : "Unknown");
      var abilityCellEl = el("span", d.ability !== null ? d.ability : "—");
      var dmgCell = el("span", d.amount !== null ? fmt(d.amount) : "—");
      return [time, playerCell, killerCell, abilityCellEl, dmgCell];
    });
    var table = buildTable(cols, rows, "deathlog-table");
    deathlogBodyEl.appendChild(table);
    var trs = table.querySelectorAll("tbody tr");
    for (var r = 0; r < trs.length; r++) {
      (function (tr, dIndex) {
        tr.className = "deathlog-row";
        tr.tabIndex = 0;
        function expand() {
          if (state.deathsUi.expanded === dIndex) state.deathsUi.expanded = null;
          else state.deathsUi.expanded = dIndex;
          renderDeathLogTab(data);
        }
        tr.addEventListener("click", expand);
        tr.addEventListener("keydown", function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); expand(); } });
      })(trs[r], r);
      if (state.deathsUi.expanded === r) {
        (function (expandedRow, dIndex) {
          var d = deaths[dIndex];
          var winDiv = el("div", "", "deathlog-window");
          var winBar = el("div", "", "timeline-filters");
          var wins = [10, 15, 20, 30];
          for (var w = 0; w < wins.length; w++) {
            (function (sec) {
              var wb = el("button", "LAST " + sec + "S", "filter-btn" + (sec === ui.window ? " wipe" : ""));
              wb.type = "button";
              wb.setAttribute("aria-pressed", String(sec === ui.window));
              wb.addEventListener("click", function (ev) {
                ev.stopPropagation();
                ui.window = sec;
                ui.signature = "";
                renderDeathLogTab(data);
              });
              winBar.appendChild(wb);
            })(wins[w]);
          }
          winDiv.appendChild(winBar);
          winDiv.appendChild(el("div", "Leading events for " + d.player + " (" + d.encounter + ")", "deathlog-cap"));
          var evBox = el("div", "", "deathlog-events");
          winDiv.appendChild(evBox);
          expandedRow.parentNode.insertBefore(winDiv, expandedRow.nextSibling);
          function renderWindowEvents(events) {
            evBox.textContent = "";
            if (!events || events.length === 0) { evBox.appendChild(el("div", "No damage or healing on this player in the last " + ui.window + " seconds.", "empty")); return; }
            var ecols = [
              { label: "Time", cls: "num" }, { label: "Type", cls: "" }, { label: "Source", cls: "" },
              { label: "Ability", cls: "ability" }, { label: "Amount", cls: "num" }
            ];
            var erows = events.map(function (ev) {
              return [fmtClock(ev.t), ev.type, ev.source, ev.spell, fmt(ev.amount)];
            });
            evBox.appendChild(buildTable(ecols, erows, "recap-table"));
          }
          if (parsed.length === 1) {
            var query = "window=" + ui.window + "&limit=50";
            var sig = d.pull + "|" + query + "|" + ui.signature;
            loadPullDeaths(d.pull, query).then(function (res) {
              var found = null;
              if (res && Array.isArray(res.deaths)) {
                for (var k = 0; k < res.deaths.length; k++) {
                  if (res.deaths[k].player === d.player && Math.abs(nonNeg(res.deaths[k].t) - d.t) < 0.05) { found = res.deaths[k]; break; }
                }
                if (!found && res.deaths[dIndex]) found = res.deaths[dIndex];
              }
              if (found && Array.isArray(found.events)) renderWindowEvents(found.events.map(function (e) { return { t: nonNeg(e.t), type: cleanStr(e.type), source: cleanStr(e.source) || cleanStr(e.player) || "", spell: cleanStr(e.spell) || cleanStr(e.ability) || "", amount: nonNeg(e.amount) }; }));
              else renderWindowEvents(d.recap.map(function (ev) { return { t: nonNeg(ev[0]), type: ev[1] ? "Healing" : "Damage", source: ev[2], spell: ev[3], amount: nonNeg(ev[4]) }; }));
            });
          } else {
            renderWindowEvents(d.recap.map(function (ev) { return { t: nonNeg(ev[0]), type: ev[1] ? "Healing" : "Damage", source: ev[2], spell: ev[3], amount: nonNeg(ev[4]) }; }));
          }
        })(trs[r], r);
      }
    }
  }

  function eventsTypeList(ui) {
    var out = [];
    var keys = ["damage", "healing", "death", "dispel", "interrupt", "resurrect"];
    for (var i = 0; i < keys.length; i++) if (ui.types[keys[i]] !== false) out.push(keys[i]);
    return out.join(",");
  }

  function renderEventsTab(data) {
    eventsBodyEl.textContent = "";
    var ui = state.eventsUi;
    var n = selectedPullNumber();
    var head = el("div", "", "panel-head");
    var ht = el("div", "", "panel-head-text");
    ht.appendChild(el("h2", "EVENT LOG"));
    ht.appendChild(el("span", ui.total > 0 ? (fmt(ui.total) + (ui.total === 1 ? " event" : " events")) : (n === null ? "" : "Recent events"), "panel-sub"));
    head.appendChild(ht);
    eventsBodyEl.appendChild(head);
    if (n === null) {
      eventsBodyEl.appendChild(el("div", "Select a single pull to browse its event log.", "empty"));
      return;
    }
    var pullData = state.parsed.get(n);
    if (!pullData) return;
    var toolbar = el("div", "", "events-toolbar");
    var modes = [["all", "All events"], ["key", "Key events"]];
    for (var m = 0; m < modes.length; m++) {
      (function (key, label) {
        var btn = el("button", label, "filter-btn");
        btn.type = "button";
        btn.setAttribute("aria-pressed", ui.mode === key ? "true" : "false");
        btn.addEventListener("click", function () { ui.mode = key; ui.offset = 0; ui.signature = ""; renderEventsTab(data); });
        toolbar.appendChild(btn);
      })(modes[m][0], modes[m][1]);
    }
    var typeKeys = [["damage", "Dmg"], ["healing", "Heal"], ["death", "Death"], ["dispel", "Dispel"], ["interrupt", "Intr"], ["resurrect", "Resurrect"]];
    for (var t = 0; t < typeKeys.length; t++) {
      (function (key, label) {
        var btn = el("button", label, "filter-btn" + (key === "death" ? " wipe" : ""));
        btn.type = "button";
        btn.setAttribute("aria-pressed", ui.types[key] !== false ? "true" : "false");
        btn.addEventListener("click", function () { ui.types[key] = ui.types[key] === false; ui.offset = 0; ui.signature = ""; renderEventsTab(data); });
        toolbar.appendChild(btn);
      })(typeKeys[t][0], typeKeys[t][1]);
    }
    var names = timelinePlayers(pullData);
    makePlayerPicker(toolbar, names, ui.player, "Filter events by player", function (picked) {
      ui.player = picked || "all"; ui.offset = 0; ui.signature = ""; renderEventsTab(data);
    });
    eventsBodyEl.appendChild(toolbar);
    var listBox = el("div", "", "events-list");
    eventsBodyEl.appendChild(listBox);
    var sig = n + "|" + ui.mode + "|" + eventsTypeList(ui) + "|" + ui.player + "|" + ui.limit + "|" + (pullData.etag || "");
    function paint(rows, total, hasMore) {
      listBox.textContent = "";
      if (!rows || rows.length === 0) {
        listBox.appendChild(el("div", "No events matching filters.", "log-empty"));
        return;
      }
      var headRow = el("div", "", "log-head-row");
      headRow.appendChild(el("span", "TIME", "log-time"));
      headRow.appendChild(el("span", "EVENT"));
      listBox.appendChild(headRow);
      for (var i = 0; i < rows.length; i++) {
        var ev = rows[i];
        var row = el("div", "", "log-row");
        var timeText = ev.ts !== undefined && Number.isFinite(Number(ev.ts)) && Number(ev.ts) > 86400 ? fmtTimeOfDay(Number(ev.ts)) : fmtClock(nonNeg(ev.t));
        row.appendChild(el("span", timeText, "log-time"));
        row.appendChild(el("span", eventLabel(ev), "log-label" + (ev.type === "death" ? " death" : ev.type === "healing" ? " healing" : ev.type === "interrupt" ? " interrupt" : ev.type === "dispel" ? " dispel" : ev.type === "resurrect" ? " resurrect" : ev.type === "aura_gain" ? " aura_gain" : ev.type === "aura_fade" ? " aura_fade" : "")));
        listBox.appendChild(row);
      }
      if (hasMore) {
        var more = el("button", "LOAD MORE", "link-btn events-more");
        more.type = "button";
        more.addEventListener("click", function () {
          ui.limit += 100;
          ui.offset = rows.length;
          loadEventPage(false);
        });
        listBox.appendChild(more);
      }
    }
    var serverEvents = null;
    function showLoading() {
      listBox.textContent = "";
      var loading = el("div", "Loading events…", "log-empty");
      loading.setAttribute("role", "status");
      listBox.appendChild(loading);
    }
    function showError(message) {
      listBox.textContent = "";
      var box = el("div", "", "state-panel err events-error");
      box.appendChild(el("strong", "Could not load events"));
      box.appendChild(el("span", message, "sub"));
      var retry = el("button", "Retry", "btn");
      retry.type = "button";
      retry.addEventListener("click", function () {
        var entry = lazyFor(n);
        if (entry.eventsResultCache) entry.eventsResultCache.delete(pendingQuery);
        loadEventPage(false);
      });
      box.appendChild(retry);
      listBox.appendChild(box);
    }
    var pendingQuery = "";
    function loadEventPage(append) {
      var lim = ui.limit;
      var off = append ? (serverEvents ? serverEvents.events.length : 0) : 0;
      var query = "mode=" + encodeURIComponent(ui.mode) + "&type=" + encodeURIComponent(eventsTypeList(ui)) + "&limit=" + lim + "&offset=" + off;
      if (ui.player !== "all") query += "&player=" + encodeURIComponent(ui.player);
      pendingQuery = query;
      var entry = lazyFor(n);
      var cached = entry.eventsResultCache && entry.eventsResultCache.get(query);
      if (!cached) showLoading();
      loadEventsResult(n, query).then(function (result) {
        if (state.tab !== "events" || selectedPullNumber() !== n) return;
        if (!result || result.error) {
          showError(result && result.error ? result.error : "request failed");
          return;
        }
        var res = result.data;
        if (!res || !Array.isArray(res.events)) {
          showError("invalid response");
          return;
        }
        if (append && serverEvents) serverEvents.events = serverEvents.events.concat(res.events);
        else serverEvents = res;
        ui.total = nonNeg(res.total);
        ui.rows = serverEvents.events;
        paint(serverEvents.events, ui.total, !!res.hasMore || serverEvents.events.length < ui.total);
        var sub = eventsBodyEl.querySelector(".panel-sub");
        if (sub) sub.textContent = fmt(ui.total) + (ui.total === 1 ? " event" : " events");
      });
    }
    loadEventPage(false);
  }

  function renderFightCurve(data) {
    if (!fightCurveEl || !curveChartEl) return;
    if (isOverviewView()) { fightCurveEl.hidden = true; return; }
    fightCurveEl.hidden = false;
    var n = selectedPullNumber();
    if (n !== null) {
      var entry = lazyFor(n);
      if (!entry.timelineLoaded) {
        loadPullTimeline(n).then(function (tl) {
          if (!tl || selectedPullNumber() !== n) return;
          renderFightCurve(state.parsed.get(n));
        });
      }
    }
    var model = timelineModelFor(data);
    var pts = model.points;
    var duration = model.duration;
    curveChartEl.textContent = "";
    var peakDps = 0, peakHps = 0;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].dps > peakDps) peakDps = pts[i].dps;
      if (pts[i].hps > peakHps) peakHps = pts[i].hps;
    }
    if (curvePeaksEl) {
      curvePeaksEl.textContent = "";
      var dp = el("span", "DPS PEAK " + fmt(peakDps) + "/s", "s-dps");
      var hp = el("span", "HPS PEAK " + fmt(peakHps) + "/s", "s-hps");
      curvePeaksEl.appendChild(dp);
      curvePeaksEl.appendChild(hp);
    }
    if (curveDurationEl) curveDurationEl.textContent = duration > 0 ? fmtClock(duration) : "";
    if (pts.length < 2) {
      curveChartEl.appendChild(el("div", "No fight curve data.", "chart-empty"));
      return;
    }
    var w = curveChartEl.clientWidth;
    if (!(w > 120)) w = 720;
    var h = 72;
    var maxV = Math.max(peakDps, peakHps, 1);
    var svg = svgEl("svg");
    svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Fight curve: DPS peak " + fmt(peakDps) + " per second, HPS peak " + fmt(peakHps) + " per second over " + fmtClock(duration));
    var base = svgEl("line");
    base.setAttribute("class", "curve-base");
    base.setAttribute("x1", "0"); base.setAttribute("x2", String(w));
    base.setAttribute("y1", String(h - 1)); base.setAttribute("y2", String(h - 1));
    svg.appendChild(base);
    function pathFor(key) {
      var d = "";
      for (var j = 0; j < pts.length; j++) {
        var x = duration > 0 ? Math.min(w, (pts[j].t / duration) * w) : 0;
        var y = 3 + (1 - Math.min(1, pts[j][key] / maxV)) * (h - 12);
        d += (j === 0 ? "M" : " L") + x.toFixed(1) + " " + y.toFixed(1);
      }
      return d;
    }
    var dpsPath = svgEl("path");
    dpsPath.setAttribute("class", "curve-line dps");
    dpsPath.setAttribute("d", pathFor("dps"));
    svg.appendChild(dpsPath);
    var hpsPath = svgEl("path");
    hpsPath.setAttribute("class", "curve-line hps");
    hpsPath.setAttribute("d", pathFor("hps"));
    svg.appendChild(hpsPath);
    curveChartEl.appendChild(svg);
  }

  function renderOverviewMeters() {
    var parsed = parsedPullsInOrder();
    var prog = overviewProgress();
    var prefix = overviewPartialPrefix(prog);
    if (parsed.length === 0) {
      overviewDamageEl.textContent = "";
      overviewHealingEl.textContent = "";
      overviewDamageSubEl.textContent = prog.total > 0 ? "Waiting for pulls to load…" : "No pulls loaded";
      overviewHealingSubEl.textContent = prog.total > 0 ? "Waiting for pulls to load…" : "No pulls loaded";
      overviewDamageEl.appendChild(el("div", "No pulls loaded yet.", "meter-empty"));
      overviewHealingEl.appendChild(el("div", "No pulls loaded yet.", "meter-empty"));
      return;
    }
    var agg = aggregatePulls(parsed);
    renderDamageMeter(overviewDamageEl, overviewDamageSubEl, agg.players, agg.fightTime, true, prefix, "combined");
    renderHealingMeter(overviewHealingEl, overviewHealingSubEl, agg.players, agg.fightTime, true, prefix, "combined");
  }

  function tabButtonByKey(key) {
    for (var i = 0; i < tabButtons.length; i++) {
      if (tabButtons[i].getAttribute("data-tab") === key) return tabButtons[i];
    }
    return null;
  }

  function reorderTabButtons(keys) {
    var current = Array.from(pullTabsEl.querySelectorAll("button[data-tab]"));
    var desired = [];
    for (var i = 0; i < keys.length; i++) {
      var btn = tabButtonByKey(keys[i]);
      if (btn && desired.indexOf(btn) === -1) desired.push(btn);
    }
    for (var j = 0; j < current.length; j++) {
      if (desired.indexOf(current[j]) === -1) desired.push(current[j]);
    }
    var same = current.length === desired.length;
    for (var k = 0; same && k < current.length; k++) {
      if (current[k] !== desired[k]) same = false;
    }
    if (same) return;
    var focused = document.activeElement;
    var refocus = focused && focused.getAttribute && focused.getAttribute("data-tab") && focused.parentNode === pullTabsEl;
    for (var m = 0; m < desired.length; m++) pullTabsEl.appendChild(desired[m]);
    if (refocus && document.activeElement !== focused) {
      try { focused.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function tabLabel(key, kind) {
    if (key === "deathlog" && kind === "overview") return "Deaths";
    return TAB_LABELS[key] || key;
  }

  function pullDisplayLabel(n) {
    if (isTrashId(n)) return "Trash " + (-n);
    var data = state.parsed.get(n);
    var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : null;
    var name = enc ? cleanStr(enc.name) : "";
    if (!name) {
      var meta = state.meta.get(n);
      if (meta && typeof meta.boss === "string") name = cleanStr(meta.boss);
    }
    return name || ("pull " + n);
  }

  function pullInGroupKind(n, kind) {
    if (!kind || kind === "overview" || kind === "pull" || kind === "all") return true;
    var data = state.parsed.get(n);
    var enc = data && data.encounter && typeof data.encounter === "object" ? data.encounter : null;
    if (enc && typeof enc.kill === "boolean") return kind === "kills" ? enc.kill : !enc.kill;
    var meta = state.meta.get(n);
    if (meta) {
      if (meta.result === "kill") return kind === "kills";
      if (meta.result === "wipe") return kind === "wipes";
    }
    return true;
  }

  function wholeRunStatusText(kind) {
    var adding = [];
    var missing = [];
    for (var i = 0; i < state.pulls.length; i++) {
      var n = state.pulls[i];
      if (!pullInGroupKind(n, kind)) continue;
      if (state.parsed.has(n)) continue;
      var fail = state.failed.get(n);
      var label = pullDisplayLabel(n);
      if (fail) {
        missing.push("pull " + n + " (" + label + ")" + (fail.permanent ? " missing" : " missing, retrying"));
      } else {
        adding.push(label);
      }
    }
    var parts = [];
    if (adding.length > 0) parts.push("adding " + adding.join(", ") + "…");
    if (missing.length > 0) parts.push(missing.join(", "));
    return parts.join(" · ");
  }

  function clearLiveNote() {
    var notes = document.querySelectorAll(".tab-live-note");
    for (var i = 0; i < notes.length; i++) {
      if (notes[i].parentNode) notes[i].parentNode.removeChild(notes[i]);
    }
  }

  function showLiveNote(tab, text) {
    if (!text) return;
    var panel = tabPanels[tab];
    if (!panel) return;
    var note = el("div", text, "note-banner tab-live-note");
    note.id = "tab-live-note";
    note.setAttribute("role", "status");
    note.setAttribute("aria-live", "polite");
    panel.insertBefore(note, panel.firstChild);
  }

  function renderTabs(data) {
    var kind = viewKindFor(state.selected);
    var available = tabsForViewKind(kind);
    if (available.indexOf(state.tab) === -1) state.tab = resolveTab(kind, state.tab);
    reorderTabButtons(available);
    for (var i = 0; i < tabButtons.length; i++) {
      var btn = tabButtons[i];
      var key = btn.getAttribute("data-tab");
      var isAvail = available.indexOf(key) !== -1;
      var selected = isAvail && key === state.tab;
      btn.hidden = !isAvail;
      btn.textContent = tabLabel(key, kind);
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.tabIndex = selected ? 0 : -1;
      if (tabPanels[key]) tabPanels[key].hidden = !selected;
    }
    if (tabPanels.buffs) tabPanels.buffs.hidden = true;
    renderActiveTab(data);
  }

  function renderOverviewTabLoading(tab) {
    var prog = overviewProgress();
    var body = tab === "utility" ? utilityBodyEl : (tab === "deathlog" ? deathlogBodyEl : (tab === "gear" ? gearBodyEl : consumablesBodyEl));
    if (!body) return;
    body.textContent = "";
    var box = el("div", "", "panel state-panel");
    box.appendChild(el("strong", "Loading " + (TAB_LABELS[tab] || tab) + "…"));
    box.appendChild(el("span", prog.total === 0 ? "No pulls uploaded yet." : prog.text, "sub"));
    body.appendChild(box);
  }

  function renderActiveTab(data) {
    var tab = state.tab;
    clearLiveNote();
    if (isOverviewView()) {
      if (tab === "summary") return;
      if (tab === "loot") { renderLootTab(); return; }
      var prog = overviewProgress();
      var completeKey = "overview:" + tab;
      var complete = prog.complete;
      if (complete) state.tabShownComplete[completeKey] = true;
      if (!complete && !state.tabShownComplete[completeKey]) {
        renderOverviewTabLoading(tab);
        return;
      }
      if (tab === "utility") renderUtilityBody(null);
      else if (tab === "deathlog") renderDeathLogTab(null);
      else if (tab === "consumes") renderConsumablesTab(null);
      else if (tab === "gear") renderGearTab(null);
      showLiveNote(tab, wholeRunStatusText("overview"));
      return;
    }
    var groupKind = isGroupView() ? selectedGroupKey() : null;
    if (tab === "meters") {
      renderMetersForSelection();
      renderFightCurve(isGroupView() ? null : data);
      if (lowerPanelsEl) lowerPanelsEl.hidden = isGroupView();
      if (!isGroupView()) {
        renderDeaths(data, safePlayers(data));
        renderPets(data);
      } else {
        if (deathsEl) deathsEl.textContent = "";
        if (deathsSubEl) deathsSubEl.textContent = "";
        if (petsEl) petsEl.textContent = "";
        if (petsSubEl) petsSubEl.textContent = "";
      }
    } else if (tab === "utility") {
      renderUtilityBody(data);
    } else if (tab === "deathlog") {
      renderDeathLogTab(data);
    } else if (tab === "timeline") {
      if (isGroupView()) {
        renderTimelineForGroup();
      } else {
        renderTimeline(data);
      }
    } else if (tab === "consumes") {
      renderConsumablesTab(data);
    } else if (tab === "gear") {
      renderGearTab(data);
    } else if (tab === "loot") {
      renderLootTab();
    } else if (tab === "events") {
      renderEventsTab(data);
    }
    if (groupKind && (tab === "meters" || tab === "utility" || tab === "deathlog" || tab === "timeline" || tab === "consumes" || tab === "gear")) {
      showLiveNote(tab, wholeRunStatusText(groupKind));
    }
  }

  function renderTimelineForGroup() {
    // Combined timeline view uses the concatenated per-pull lecture timelines.
    var data = null;
    timelineChartEl.textContent = "";
    state.chartData = null;
    renderTimeline(data);
    if (timelineSubEl) {
      var parsed = selectedParsedForMeters();
      var players = new Set();
      var dur = 0;
      for (var i = 0; i < parsed.length; i++) {
        dur += durationOf(parsed[i].data);
        var ps = safePlayers(parsed[i].data);
        for (var j = 0; j < ps.length; j++) players.add(ps[j].name);
      }
      timelineSubEl.textContent = fmtDuration(dur) + " · " + players.size + " players · combined";
    }
  }

  // ── Main render ─────────────────────────────────────────────────────────

  function clearPullPanels() {
    damageEl.textContent = "";
    healingEl.textContent = "";
    damageSubEl.textContent = "";
    healingSubEl.textContent = "";
    deathsEl.textContent = "";
    petsEl.textContent = "";
    deathsSubEl.textContent = "";
    petsSubEl.textContent = "";
    timelineChartEl.textContent = "";
    if (timelineSubEl) timelineSubEl.textContent = "";
    if (curveChartEl) curveChartEl.textContent = "";
    if (curvePeaksEl) curvePeaksEl.textContent = "";
    if (timelineTrackersEl) timelineTrackersEl.textContent = "";
    if (timelineFiltersEl) timelineFiltersEl.textContent = "";
    if (timelineLogEl) timelineLogEl.textContent = "";
    if (utilityBodyEl) utilityBodyEl.textContent = "";
    if (deathlogBodyEl) deathlogBodyEl.textContent = "";
    if (consumablesBodyEl) consumablesBodyEl.textContent = "";
    if (gearBodyEl) gearBodyEl.textContent = "";
    if (eventsBodyEl) eventsBodyEl.textContent = "";
    clearHoverReadout();
    state.chartModel = null;
    state.chartData = null;
  }

  function fmtRelativeTime(ms, nowMs) {
    var diff = Math.max(0, nowMs - ms);
    if (diff < 60000) return "just now";
    var mins = Math.floor(diff / 60000);
    if (mins < 60) return mins + " min ago";
    var hours = Math.floor(mins / 60);
    if (hours < 24) return hours === 1 ? "1 hour ago" : hours + " hours ago";
    var days = Math.floor(hours / 24);
    return days === 1 ? "1 day ago" : days + " days ago";
  }

  function sameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
  }

  function fmtViewerClock(d) {
    try {
      return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch (e) {
      return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    }
  }

  function fmtFullViewerDateTime(d) {
    try {
      return d.toLocaleString(undefined, {
        weekday: "long", year: "numeric", month: "long", day: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit"
      });
    } catch (e) {
      return d.toString();
    }
  }

  function updateLastUpdated() {
    if (!lastUpdatedEl) return;
    lastUpdatedEl.textContent = "";
    if (state.lastUploadedMs === null) {
      if (state.pollFailed) {
        lastUpdatedEl.appendChild(el("span", "Can't reach server", "last-updated-err"));
        lastUpdatedEl.hidden = false;
      } else {
        lastUpdatedEl.hidden = true;
      }
      return;
    }
    lastUpdatedEl.hidden = false;
    var d = new Date(state.lastUploadedMs);
    var now = new Date();
    var clock = fmtViewerClock(d);
    lastUpdatedEl.appendChild(document.createTextNode(
      "Last updated " + fmtRelativeTime(state.lastUploadedMs, now.getTime()) + " ("
    ));
    var time = document.createElement("time");
    time.dateTime = d.toISOString();
    time.title = fmtFullViewerDateTime(d);
    if (sameLocalDay(d, now)) {
      time.textContent = clock;
    } else {
      var dateText;
      try {
        dateText = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      } catch (e) {
        dateText = d.getMonth() + 1 + "/" + d.getDate();
      }
      time.textContent = dateText + ", " + clock;
    }
    lastUpdatedEl.appendChild(time);
    lastUpdatedEl.appendChild(document.createTextNode(")"));
    if (state.pollFailed) {
      lastUpdatedEl.appendChild(document.createTextNode(" · "));
      lastUpdatedEl.appendChild(el("span", "Can't reach server", "last-updated-err"));
    }
  }

  function clearOverviewTimelineHidden() {
    if (!overviewTimelineChartEl || !overviewTimelineChartEl.firstChild) return;
    overviewTimelineChartEl.textContent = "";
    overviewTimelineChartEl._model = null;
    state.overviewChartModel = null;
    state.overviewTimelineSig = "";
    state.overviewHover = null;
    overviewTimelineCaptionIdle();
  }

  function renderMain() {
    renderPulls();
    var kind = viewKindFor(state.selected);
    state.tab = resolveTab(kind, state.tab);
    if (state.hashInitialized) {
      var targetHash = hashForState(state.selected, state.tab, currentHashPlayer());
      if (location.hash !== targetHash) syncHash(true);
    }
    var isOverview = isOverviewView();
    updateOverviewScopeControl();
    syncOverviewLegend();
    pullViewEl.hidden = isOverview;
    if (!isOverview) clearOverviewTimelineHidden();
    updateLastUpdated();
    clearMeterTooltipIfHidden();
    if (isOverview) {
      summaryEl.hidden = state.tab !== "summary";
      overviewViewEl.hidden = state.tab !== "summary";
      pullTabsEl.hidden = false;
      if (pullLootEl) { pullLootEl.hidden = true; pullLootEl.textContent = ""; }
      renderOverview();
      if (overviewProgress().complete) {
        state.tabShownComplete["overview:consumes"] = true;
        state.tabShownComplete["overview:deathlog"] = true;
        state.tabShownComplete["overview:utility"] = true;
      }
      if (overviewProgress("bosses").complete) state.tabShownComplete["overview:gear"] = true;
      renderTabs(null);
      updateOverviewScopeControl();
      if (state.detailName !== null && detailDialog.open) {
        var overviewDetail = detailSource();
        if (overviewDetail && findPlayer(overviewDetail.players, state.detailName)) renderDetail();
        else closeDetail(true);
      }
      return;
    }
    summaryEl.hidden = false;
    overviewViewEl.hidden = true;
    pullTabsEl.hidden = false;
    if (isGroupView()) {
      var key = selectedGroupKey();
      document.title = GROUPS[key] + " — CombatScribe";
      renderGroupSummary(selectedParsedForMeters(), key);
      renderPullLoot(null);
      renderTabs(null);
      return;
    }
    var n = selectedPullNumber();
    var trashView = isTrashId(n);
    var viewLabel = trashView ? "Trash " + (-n) : "Pull " + n;
    document.title = viewLabel + " — CombatScribe";
    if (state.failed.has(n)) {
      var fail = state.failed.get(n);
      renderStatePanel(viewLabel + ": " + fail.message + (fail.permanent ? "" : " (retrying)"), "", true);
      pullTabsEl.hidden = true;
      for (var fk in tabPanels) { if (Object.prototype.hasOwnProperty.call(tabPanels, fk)) tabPanels[fk].hidden = true; }
      clearPullPanels();
      if (pullLootEl) { pullLootEl.hidden = true; pullLootEl.textContent = ""; }
      return;
    }
    var data = state.parsed.get(n);
    if (!data) {
      if (state.capabilityError) {
        renderStatePanel("Could not parse pulls", state.capabilityError, true);
      } else if (trashView) {
        renderStatePanel("Parsing trash " + (-n) + "…", "Waiting for the worker to finish parsing this stretch.", false);
      } else {
        renderStatePanel("Parsing pull " + n + "…", "Waiting for the worker to finish parsing this pull.", false);
      }
      pullTabsEl.hidden = true;
      for (var pk in tabPanels) { if (Object.prototype.hasOwnProperty.call(tabPanels, pk)) tabPanels[pk].hidden = true; }
      clearPullPanels();
      if (pullLootEl) { pullLootEl.hidden = true; pullLootEl.textContent = ""; }
      return;
    }
    var enc = data.encounter && typeof data.encounter === "object" ? data.encounter : {};
    var bossName = cleanStr(enc.name) || (enc.boss === false || trashView ? "Trash" : "Encounter");
    var zoneName = cleanStr(enc.zone);
    document.title = bossName + (zoneName ? " — " + zoneName : "") + " · " + viewLabel + " — CombatScribe";
    var players = safePlayers(data);
    renderSummary(data, n);
    if (trashView) {
      if (pullLootEl) { pullLootEl.hidden = true; pullLootEl.textContent = ""; }
    } else {
      renderPullLoot(n);
    }
    renderTabs(data);
    if (state.detailName !== null) {
      if (findPlayer(players, state.detailName)) renderDetail();
      else closeDetail(true);
    }
  }

  function clearMeterTooltipIfHidden() {
    if (tooltipEl && !tooltipEl.hidden) hideMeterTooltip();
  }

  function captureFocusState() {
    var active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return null;
    var attrs = [];
    var names = [
      "data-tab", "data-view", "data-player", "data-category", "data-pull",
      "data-heal-mode", "data-picker", "data-overview-series", "data-series",
      "data-aura-picker", "data-item", "data-key", "data-buff-player", "data-gear-player", "aria-label"
    ];
    for (var i = 0; i < names.length; i++) {
      if (active.hasAttribute && active.hasAttribute(names[i])) {
        attrs.push([names[i], active.getAttribute(names[i])]);
      }
    }
    return {
      node: active,
      id: active.id || "",
      tag: active.tagName,
      attrs: attrs,
      text: (active.textContent || "").trim().slice(0, 160)
    };
  }

  function findFocusReplacement(desc) {
    if (!desc) return null;
    if (desc.id) {
      var byId = document.getElementById(desc.id);
      if (byId && byId.tagName === desc.tag) return byId;
    }
    if (desc.attrs.length === 0 && !desc.text) return null;
    var nodes = document.getElementsByTagName(desc.tag);
    var fallback = null;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var ok = true;
      for (var j = 0; j < desc.attrs.length; j++) {
        if (node.getAttribute(desc.attrs[j][0]) !== desc.attrs[j][1]) { ok = false; break; }
      }
      if (!ok) continue;
      var txt = (node.textContent || "").trim().slice(0, 160);
      if (desc.text && txt !== desc.text) {
        if (!fallback) fallback = node;
        continue;
      }
      return node;
    }
    return fallback;
  }

  function restoreFocusState(desc) {
    if (!desc) return;
    var active = document.activeElement;
    if (desc.node && desc.node.isConnected) {
      if (active === desc.node) return;
      if (!active || active === document.body || active === document.documentElement) {
        try { desc.node.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
      return;
    }
    var target = findFocusReplacement(desc);
    if (target && typeof target.focus === "function") {
      try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function render() {
    var sx = window.scrollX || 0;
    var sy = window.scrollY || 0;
    var focus = captureFocusState();
    renderMain();
    if ((window.scrollX || 0) !== sx || (window.scrollY || 0) !== sy) {
      try { window.scrollTo(sx, sy); } catch (e) { /* ignore */ }
    }
    restoreFocusState(focus);
  }


  // ── Existing data flow: polling, etags, retries, class fill ─────────────

  function rebuildClasses() {
    state.classes.clear();
    state.parsed.forEach(function (data) {
      var players = safePlayers(data);
      for (var i = 0; i < players.length; i++) {
        if (players[i].cls && !state.classes.get(players[i].name)) {
          state.classes.set(players[i].name, players[i].cls);
        }
      }
    });
  }

  function forgetPullData(n) {
    if (window.CslParser) window.CslParser.cancelPull(raidId, n);
    state.overviewTrim.delete(n);
    state.parsed.delete(n);
    state.failed.delete(n);
    state.lazy.delete(n);
    rebuildClasses();
    if (n === state.selected && state.detailName !== null) closeDetail(false);
  }

  function fetchPull(n) {
    if (typeof n !== "number" || !Number.isInteger(n)) return;
    var etag = state.etags.get(n);
    state.loading = n;
    render();
    var parser = window.CslParser;
    var promise;
    if (!parser) {
      promise = Promise.reject(new Error("browser parser unavailable"));
    } else {
      promise = parser.parseMain({
        raidId: raidId,
        n: n,
        etag: etag || "",
        url: isTrashId(n) ? apiBase + "/trash/" + (-n) + "/raw" : apiBase + "/pulls/" + n + "/raw",
        priority: state.selected === n ? 0 : 1
      });
    }
    promise
      .then(function (data) {
        if (state.etags.get(n) !== etag || !isKnownView(n)) return;
        state.parsed.set(n, data);
        state.failed.delete(n);
        rebuildClasses();
      })
      .catch(function (err) {
        if (err && err.cancelled) return;
        if (state.etags.get(n) !== etag || !isKnownView(n)) return;
        var status = err && err.status;
        var prev = state.failed.get(n);
        var attempts = prev && !prev.permanent ? prev.attempts + 1 : 1;
        var message = err && err.message ? err.message : "failed to load";
        if (status >= 400 && status < 500) {
          state.failed.set(n, { message: message, permanent: true, retryAt: 0, attempts: attempts, etag: etag });
        } else {
          state.failed.set(n, {
            message: message,
            permanent: false,
            retryAt: Date.now() + retryDelay(attempts),
            attempts: attempts,
            etag: etag
          });
        }
      })
      .then(function () {
        if (state.loading === n) state.loading = null;
        render();
        pump();
      });
  }

  function schedulePump(delay) {
    var at = Date.now() + Math.max(0, delay);
    if (state.retryTimer !== null) {
      if (state.retryAt <= at) return;
      clearTimeout(state.retryTimer);
    }
    state.retryAt = at;
    state.retryTimer = setTimeout(function () {
      state.retryTimer = null;
      state.retryAt = 0;
      pump();
    }, Math.max(0, delay));
  }

  function shouldLoadOverviewTrash() {
    if (!isOverviewView()) return false;
    if (state.tab === "summary") return state.overviewScope !== "bosses" || state.overviewVisibility.trash;
    if (state.tab === "consumes" || state.tab === "deathlog" || state.tab === "utility") return state.overviewScope !== "bosses";
    return false;
  }

  function pump() {
    if (state.loading !== null) {
      if (typeof state.selected === "number" && state.loading !== state.selected && window.CslParser) {
        window.CslParser.focusPull(state.selected, state.etags.get(state.selected) || "");
      }
      return;
    }
    if (typeof state.selected === "number" && window.CslParser) {
      window.CslParser.focusPull(state.selected, state.etags.get(state.selected) || "");
    }
    var now = Date.now();
    var nextRetry = Infinity;
    var queue = [];
    if (typeof state.selected === "number") queue.push(state.selected);
    for (var i = state.pulls.length - 1; i >= 0; i--) {
      if (state.pulls[i] !== state.selected) queue.push(state.pulls[i]);
    }
    if (shouldLoadOverviewTrash()) {
      for (var ti = 0; ti < state.trash.length; ti++) {
        var tid = -state.trash[ti];
        if (queue.indexOf(tid) === -1) queue.push(tid);
      }
    }
    for (var j = 0; j < queue.length; j++) {
      var n = queue[j];
      if (state.parsed.has(n)) continue;
      var f = state.failed.get(n);
      if (f) {
        if (f.permanent) continue;
        if (f.retryAt > now) {
          if (f.retryAt < nextRetry) nextRetry = f.retryAt;
          continue;
        }
      }
      fetchPull(n);
      return;
    }
    if (nextRetry < Infinity) schedulePump(nextRetry - now);
  }

  function applyInitialHash(newList) {
    state.hashInitialized = true;
    var explicit = location.hash !== "";
    var hs = parseHashState();
    var view = hs.view;
    if (typeof view === "number" && !isKnownView(view)) view = null;
    if (typeof view === "string" && !GROUPS[view]) view = null;
    var valid = typeof view === "number" || typeof view === "string";
    state.selected = view;
    state.tab = resolveTab(viewKindFor(view), hs.tab);
    if (state.tab === "gear" && hs.player) setGearOpenFor(view, hs.player, true);
    state.following = valid ? false : (explicit ? false : true);
    syncHash(true);
  }

  function applyList(body) {
    var entries = [];
    var trashEntries = [];
    var latestUploaded = null;
    if (body && Array.isArray(body.trash)) {
      for (var tri = 0; tri < body.trash.length; tri++) {
        var te = body.trash[tri];
        if (!te || !Number.isInteger(te.n) || te.n < 1 || te.n > 999) continue;
        if (typeof te.startMs !== "number" || !Number.isFinite(te.startMs) || te.startMs < 0) continue;
        if (typeof te.endMs !== "number" || !Number.isFinite(te.endMs) || te.endMs < te.startMs) continue;
        var tsize = typeof te.size === "number" && Number.isFinite(te.size) && te.size >= 0 ? te.size : 0;
        trashEntries.push({
          n: te.n,
          startMs: te.startMs,
          endMs: te.endMs,
          size: tsize,
          etag: "trash:" + te.startMs + ":" + te.endMs + ":" + tsize
        });
      }
    }
    trashEntries.sort(function (a, b) { return a.n - b.n; });
    if (body && Array.isArray(body.pulls)) {
      for (var i = 0; i < body.pulls.length; i++) {
        var p = body.pulls[i];
        if (p && Number.isInteger(p.pull) && p.pull >= 1 && p.pull <= 999) {
          var uploadedMs = null;
          if (typeof p.uploaded === "string") {
            var parsedUploaded = Date.parse(p.uploaded);
            if (Number.isFinite(parsedUploaded)) uploadedMs = parsedUploaded;
          }
          entries.push({
            pull: p.pull,
            etag: typeof p.etag === "string" ? p.etag : "",
            uploadedMs: uploadedMs,
            boss: typeof p.boss === "string" ? p.boss : "",
            result: p.result === "kill" || p.result === "wipe" ? p.result : "",
            startMs: typeof p.startMs === "number" && isFinite(p.startMs) ? p.startMs : null,
            durationMs: typeof p.durationMs === "number" && isFinite(p.durationMs) && p.durationMs >= 0 ? p.durationMs : null,
            zone: typeof p.zone === "string" ? p.zone : ""
          });
          if (uploadedMs !== null && (latestUploaded === null || uploadedMs > latestUploaded)) {
            latestUploaded = uploadedMs;
          }
        }
      }
    }
    entries.sort(function (a, b) { return a.pull - b.pull; });
    var nextMeta = new Map();
    for (var mi = 0; mi < entries.length; mi++) nextMeta.set(entries[mi].pull, entries[mi]);
    var newTrashList = trashEntries.map(function (e) { return e.n; });
    for (var tmi = 0; tmi < trashEntries.length; tmi++) {
      var tme = trashEntries[tmi];
      nextMeta.set(-tme.n, {
        pull: -tme.n,
        etag: tme.etag,
        uploadedMs: null,
        boss: "Trash",
        result: "",
        startMs: tme.startMs,
        endMs: tme.endMs,
        durationMs: Math.max(0, tme.endMs - tme.startMs),
        zone: "",
        isTrash: true,
        size: tme.size
      });
    }
    state.meta = nextMeta;
    var newList = entries.map(function (e) { return e.pull; });
    var prevNewest = state.pulls.length > 0 ? state.pulls[state.pulls.length - 1] : null;
    var newNewest = newList.length > 0 ? newList[newList.length - 1] : null;
    var prevSelected = state.selected;
    var present = new Set(newList);
    var changed = newList.length !== state.pulls.length || newList.some(function (v, i) { return v !== state.pulls[i]; });
    var trashChanged = newTrashList.length !== state.trash.length || newTrashList.some(function (v, i) { return v !== state.trash[i]; });
    if (trashChanged) changed = true;

    for (var r = 0; r < state.pulls.length; r++) {
      var old = state.pulls[r];
      if (!present.has(old)) {
        state.etags.delete(old);
        forgetPullData(old);
        changed = true;
      }
    }
    var presentTrash = new Set(newTrashList);
    for (var tr = 0; tr < state.trash.length; tr++) {
      var oldTrash = state.trash[tr];
      if (!presentTrash.has(oldTrash)) {
        state.etags.delete(-oldTrash);
        forgetPullData(-oldTrash);
        changed = true;
      }
    }
    for (var e = 0; e < entries.length; e++) {
      var n = entries[e].pull;
      var etag = entries[e].etag;
      if (!state.etags.has(n)) {
        state.etags.set(n, etag);
      } else if (state.etags.get(n) !== etag) {
        state.etags.set(n, etag);
        forgetPullData(n);
        changed = true;
      }
    }
    for (var tei = 0; tei < trashEntries.length; tei++) {
      var tEntry = trashEntries[tei];
      var tKey = -tEntry.n;
      if (!state.etags.has(tKey)) {
        state.etags.set(tKey, tEntry.etag);
      } else if (state.etags.get(tKey) !== tEntry.etag) {
        state.etags.set(tKey, tEntry.etag);
        forgetPullData(tKey);
        changed = true;
      }
    }
    state.trash = newTrashList;
    if (state.trash.length === 0 && state.overviewScope !== "bosses") {
      state.overviewScope = "bosses";
      state.tabShownComplete = {};
      writeOverviewScopeToUrl();
      changed = true;
    }
    state.pulls = newList;
    if (newList.length === 0) state.lastUploadedMs = null;
    else if (latestUploaded !== null) state.lastUploadedMs = latestUploaded;

    if (newList.length === 0) {
      state.selected = null;
      state.following = true;
    } else if (!state.hashInitialized) {
      applyInitialHash(newList);
      changed = true;
    } else {
      if (typeof state.selected === "number" && !isKnownView(state.selected)) {
        state.selected = null;
        changed = true;
      }
      if (newNewest !== prevNewest && state.following && state.selected !== newNewest) {
        state.selected = newNewest;
        changed = true;
      }
    }
    if (state.selected !== prevSelected) {
      state.tab = resolveTab(viewKindFor(state.selected), state.tab);
      setHoverIndex(-1);
      if (state.detailName !== null || detailDialog.open) closeDetail(true);
      syncHash(true);
    }
    return changed;
  }

  function applyServerNow(value) {
    var n = Number(value);
    if (isFinite(n) && n > 0) {
      state.serverNowBase = n;
      state.serverNowPerf = performance.now();
    }
  }

  function serverNow() {
    if (state.serverNowBase > 0) return state.serverNowBase + (performance.now() - state.serverNowPerf);
    return Date.now();
  }

  function reportIsLive() {
    if (state.heartbeatEnded) return false;
    if (typeof state.heartbeatAt === "number" && isFinite(state.heartbeatAt) && state.heartbeatAt > 0) {
      var diff = serverNow() - state.heartbeatAt;
      return diff >= -5000 && diff <= 180000;
    }
    return false;
  }

  function updateLiveBadge() {
    if (liveBadgeEl) liveBadgeEl.hidden = !state.live;
  }

  function pollDelayMs() {
    return state.live ? 15000 : 60000;
  }

  function scheduleRefresh() {
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.refreshStopped || document.hidden) return;
    state.pollTimer = setTimeout(function () {
      state.pollTimer = null;
      if (!document.hidden) refresh(false);
    }, pollDelayMs());
  }

  function resumeRefresh() {
    if (document.hidden) return;
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.refreshStopped = false;
    state.lastChangeAt = Date.now();
    refresh(true);
  }

  function applyHeartbeat(body) {
    var wasLive = state.live;
    state.heartbeatAt = body && typeof body.heartbeatAt === "number" && isFinite(body.heartbeatAt) ? body.heartbeatAt : null;
    state.heartbeatEnded = !!(body && body.heartbeatEnded === true);
    if (state.heartbeatAt === null && body && body.live === true) {
      state.live = true;
    } else {
      state.live = reportIsLive();
    }
    updateLiveBadge();
    return wasLive !== state.live;
  }

  function refresh(fresh) {
    if (state.polling) {
      if (fresh) state.refreshQueued = true;
      return;
    }
    state.polling = true;
    var refreshUrl = apiBase + (fresh ? "?fresh=" + Date.now() : "");
    fetch(refreshUrl)
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (body) {
        state.pollFailed = false;
        applyServerNow(body && body.now);
        var lootChanged = applyLootVersion(body && body.lootVersion);
        var changed = applyList(body);
        var liveChanged = applyHeartbeat(body);
        if (changed || liveChanged || lootChanged || state.lastChangeAt === 0) state.lastChangeAt = Date.now();
        if (!state.live && state.lastChangeAt > 0 && Date.now() - state.lastChangeAt >= 30 * 60 * 1000) {
          state.refreshStopped = true;
        } else if (state.live) {
          state.refreshStopped = false;
        }
        updateLiveBadge();
        if (state.pulls.length === 0) {
          setStatus("No pulls yet.", false);
        } else if (state.capabilityError) {
          setStatus(state.capabilityError, true);
        } else if (state.refreshStopped) {
          setStatus("Pulls: " + state.pulls.length + " · paused after 30 min without changes", false);
        } else {
          setStatus("Pulls: " + state.pulls.length + " · " + (state.live ? "live · checking every 15s" : "checking every 60s"), false);
        }
        updateLastUpdated();
        if (changed || lootChanged) render();
        pump();
      })
      .catch(function (err) {
        state.pollFailed = true;
        updateLastUpdated();
        setStatus("Could not load pulls: " + (err && err.message ? err.message : "request failed"), true);
      })
      .then(function () {
        state.polling = false;
        scheduleRefresh();
        if (state.refreshQueued) {
          state.refreshQueued = false;
          refresh(true);
        }
      });
  }

  // ── Meter pickers, aura picker and zoom controls ────────────────────────

  var pickerMenuEl = null;
  var pickerMenuKind = null;

  function damageTypeLabel(dt) {
    if (dt === "personal") return "Personal only";
    if (dt === "taken") return "Damage taken";
    if (dt === "mitigation") return "Mitigation";
    return "Damage done";
  }

  function healingTypeLabel(ht) {
    return ht === "taken" ? "Healing taken" : "Healing";
  }

  function setPickerLabel(btn, label) {
    if (!btn) return;
    btn.textContent = label.toUpperCase() + " ";
    var arrow = el("span", "v", "picker-arrow");
    arrow.setAttribute("aria-hidden", "true");
    btn.appendChild(arrow);
  }

  function updatePickerLabels() {
    var buttons = document.querySelectorAll("button[data-picker]");
    for (var i = 0; i < buttons.length; i++) {
      var kind = buttons[i].getAttribute("data-picker");
      if (kind === "damage" || kind === "overview-damage") setPickerLabel(buttons[i], damageTypeLabel(state.damageType));
      else setPickerLabel(buttons[i], healingTypeLabel(state.healingType));
    }
  }

  function closePickerMenu() {
    if (pickerMenuEl && pickerMenuEl.parentNode) pickerMenuEl.parentNode.removeChild(pickerMenuEl);
    pickerMenuEl = null;
    pickerMenuKind = null;
    var buttons = document.querySelectorAll("button[data-picker], button[data-choice-picker]");
    for (var i = 0; i < buttons.length; i++) buttons[i].setAttribute("aria-expanded", "false");
  }

  function openChoiceMenu(btn, options, current, ariaLabel, onPick) {
    var wasSame = pickerMenuKind === ariaLabel && pickerMenuEl;
    closePickerMenu();
    if (wasSame) return;
    pickerMenuKind = ariaLabel;
    pickerMenuEl = document.createElement("div");
    pickerMenuEl.className = "picker-menu";
    pickerMenuEl.setAttribute("role", "listbox");
    pickerMenuEl.setAttribute("aria-label", ariaLabel);
    for (var i = 0; i < options.length; i++) {
      (function (val, label) {
        var item = document.createElement("button");
        item.type = "button";
        item.className = "picker-item";
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", val === current ? "true" : "false");
        item.setAttribute("data-value", val);
        item.appendChild(el("span", "", "picker-mark"));
        item.appendChild(el("span", label));
        item.addEventListener("click", function () {
          closePickerMenu();
          onPick(val);
        });
        pickerMenuEl.appendChild(item);
      })(options[i][0], options[i][1]);
    }
    var host = btn.parentNode || document.body;
    host.appendChild(pickerMenuEl);
    btn.setAttribute("aria-expanded", "true");
    var sel = pickerMenuEl.querySelector('[aria-selected="true"]') || pickerMenuEl.querySelector(".picker-item");
    if (sel) { try { sel.focus({ preventScroll: true }); } catch (e) { try { sel.focus(); } catch (e2) { /* ignore */ } } }
    pickerMenuEl.addEventListener("keydown", function (ev) {
      var items = Array.from(pickerMenuEl.querySelectorAll(".picker-item"));
      var idx = items.indexOf(document.activeElement);
      if (ev.key === "Escape") { ev.preventDefault(); closePickerMenu(); try { btn.focus(); } catch (e) {} }
      else if (ev.key === "ArrowDown") { ev.preventDefault(); if (items.length) items[(idx + 1 + items.length) % items.length].focus(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); if (items.length) items[(idx - 1 + items.length) % items.length].focus(); }
    });
  }

  function makePlayerPicker(container, names, current, ariaLabel, onPick) {
    var host = el("span", "", "picker-host");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "meter-picker player-picker";
    btn.setAttribute("data-choice-picker", "true");
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", ariaLabel + ": " + (current === "all" ? "All Players" : current));
    btn.appendChild(document.createTextNode((current === "all" ? "All Players" : current) + " "));
    btn.appendChild(el("span", "v", "picker-arrow"));
    var options = [["all", "All Players"]];
    for (var i = 0; i < names.length; i++) options.push([names[i], names[i]]);
    btn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      openChoiceMenu(btn, options, current, ariaLabel, onPick);
    });
    host.appendChild(btn);
    container.appendChild(host);
    return btn;
  }

  function openPickerMenu(btn, kind) {
    var wasSame = pickerMenuKind === kind && pickerMenuEl;
    closePickerMenu();
    if (wasSame) return;
    var isDamage = kind === "damage" || kind === "overview-damage";
    var options = isDamage
      ? [["damage", "Damage done"], ["personal", "Personal only"], ["taken", "Damage taken"], ["mitigation", "Mitigation"]]
      : [["healing", "Healing"], ["taken", "Healing taken"]];
    var current = isDamage ? state.damageType : state.healingType;
    pickerMenuKind = kind;
    pickerMenuEl = document.createElement("div");
    pickerMenuEl.className = "picker-menu";
    pickerMenuEl.setAttribute("role", "listbox");
    pickerMenuEl.setAttribute("aria-label", isDamage ? "Damage meter type" : "Healing meter type");
    for (var i = 0; i < options.length; i++) {
      (function (val, label) {
        var item = document.createElement("button");
        item.type = "button";
        item.className = "picker-item";
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", val === current ? "true" : "false");
        item.setAttribute("data-value", val);
        item.appendChild(el("span", "", "picker-mark"));
        item.appendChild(el("span", label));
        item.addEventListener("click", function () {
          if (isDamage) {
            state.damageType = val;
            updatePickerLabels();
          } else {
            state.healingType = val;
            updatePickerLabels();
          }
          closePickerMenu();
          if (isOverviewView()) renderOverviewMeters();
          else renderMetersForSelection();
        });
        pickerMenuEl.appendChild(item);
      })(options[i][0], options[i][1]);
    }
    var host = btn.parentNode || document.body;
    host.appendChild(pickerMenuEl);
    btn.setAttribute("aria-expanded", "true");
    var rect = btn.getBoundingClientRect();
    pickerMenuEl.className = "picker-menu" + (rect.left > window.innerWidth * 0.6 ? " right" : "");
    var sel = pickerMenuEl.querySelector('[aria-selected="true"]') || pickerMenuEl.querySelector(".picker-item");
    if (sel) { try { sel.focus({ preventScroll: true }); } catch (e) { try { sel.focus(); } catch (e2) { /* ignore */ } } }
    pickerMenuEl.addEventListener("keydown", function (ev) {
      var items = Array.from(pickerMenuEl.querySelectorAll(".picker-item"));
      var idx = items.indexOf(document.activeElement);
      if (ev.key === "Escape") { ev.preventDefault(); closePickerMenu(); try { btn.focus(); } catch (e) {} }
      else if (ev.key === "ArrowDown") { ev.preventDefault(); if (items.length) items[(idx + 1 + items.length) % items.length].focus(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); if (items.length) items[(idx - 1 + items.length) % items.length].focus(); }
    });
  }

  var pickerButtons = document.querySelectorAll("button[data-picker]");
  for (var pb = 0; pb < pickerButtons.length; pb++) {
    (function (btn) {
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        openPickerMenu(btn, btn.getAttribute("data-picker"));
      });
    })(pickerButtons[pb]);
  }
  document.addEventListener("click", function (ev) {
    if (pickerMenuEl && !pickerMenuEl.contains(ev.target)) closePickerMenu();
  });
  window.addEventListener("resize", closePickerMenu);

  function toggleAuraPicker() {
    if (!auraPickerEl) return;
    var open = auraPickerEl.hidden;
    auraPickerEl.hidden = !open;
    if (open) {
      var n = selectedPullNumber();
      if (n !== null) {
        var entry = lazyFor(n);
        if (!entry.aurasLoaded) {
          loadPullAuras(n).then(function () {
            renderAuraList();
            renderAuraTrackers();
          });
        }
      }
      renderAuraList();
      if (auraSearchEl) { try { auraSearchEl.focus(); } catch (e) { /* ignore */ } }
    }
    syncAuraToggle();
  }

  if (auraPresetsEl) {
    var presetBtn = document.createElement("button");
    presetBtn.type = "button";
    presetBtn.textContent = "World Buffs";
    var presets = ["Rallying Cry of the Dragonslayer", "Spirit of Zandalar", "Songflower Serenade", "Warchief's Blessing", "Mol'dar's Moxie", "Fengus' Ferocity", "Slip'kik's Savvy"];
    presetBtn.addEventListener("click", function () {
      for (var i = 0; i < presets.length; i++) state.timelineUi.tracked.add(presets[i]);
      renderAuraList();
      renderAuraTrackers();
      syncAuraToggle();
    });
    auraPresetsEl.appendChild(presetBtn);
  }
  if (auraSearchEl) {
    auraSearchEl.addEventListener("input", function () {
      state.timelineUi.auraSearch = auraSearchEl.value || "";
      renderAuraList();
    });
  }
  var auraCloseBtn = document.getElementById("aura-picker-close");
  if (auraCloseBtn) auraCloseBtn.addEventListener("click", function () { if (auraPickerEl) auraPickerEl.hidden = true; syncAuraToggle(); });
  var auraClearBtn = document.getElementById("aura-clear");
  if (auraClearBtn) auraClearBtn.addEventListener("click", function () {
    state.timelineUi.tracked.clear();
    renderAuraList();
    renderAuraTrackers();
    syncAuraToggle();
  });
  if (zoomResetBtn) zoomResetBtn.addEventListener("click", function () {
    state.timelineUi.zoom = null;
    if (isGroupView()) renderTimelineForGroup();
    else { var td = state.parsed.get(selectedPullNumber()); if (td) renderTimeline(td); }
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape") return;
    if (pickerMenuEl) closePickerMenu();
    hideMeterTooltip();
    if (auraPickerEl && !auraPickerEl.hidden) { auraPickerEl.hidden = true; syncAuraToggle(); }
  });

  // ── Static controls ─────────────────────────────────────────────────────

  function updateHealingButtons() {
    var buttons = document.querySelectorAll("button[data-heal-mode]");
    for (var i = 0; i < buttons.length; i++) {
      var mode = buttons[i].getAttribute("data-heal-mode");
      buttons[i].setAttribute("aria-pressed", mode === state.healingMode ? "true" : "false");
    }
  }

  function applyHealingMode(mode) {
    if (mode !== "raw") mode = "effective";
    if (state.healingMode === mode) return;
    state.healingMode = mode;
    updateHealingButtons();
    if (isOverviewView()) {
      renderOverviewMeters();
    } else if (isGroupView()) {
      renderMetersForSelection();
    } else {
      var data = state.parsed.get(selectedPullNumber());
      if (data) renderMetersForSelection();
    }
  }

  for (var osb = 0; osb < overviewScopeButtons.length; osb++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        setOverviewScope(btn.getAttribute("data-overview-scope"));
      });
    })(overviewScopeButtons[osb]);
  }

  var healButtons = document.querySelectorAll("button[data-heal-mode]");
  for (var hb = 0; hb < healButtons.length; hb++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        applyHealingMode(btn.getAttribute("data-heal-mode"));
      });
    })(healButtons[hb]);
  }

  function selectTab(tab) {
    var kind = viewKindFor(state.selected);
    var resolved = resolveTab(kind, tab);
    if (resolved === state.tab) return;
    state.tab = resolved;
    syncHash(false);
    render();
    pump();
  }

  for (var tb = 0; tb < tabButtons.length; tb++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var tab = btn.getAttribute("data-tab");
        if (tab) selectTab(tab);
      });
    })(tabButtons[tb]);
  }
  pullTabsEl.addEventListener("keydown", function (ev) {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight" && ev.key !== "Home" && ev.key !== "End") return;
    var visible = Array.from(pullTabsEl.querySelectorAll("button[data-tab]")).filter(function (b) { return !b.hidden; });
    var idx = visible.indexOf(document.activeElement);
    if (idx === -1) return;
    var next;
    if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = visible.length - 1;
    else next = ev.key === "ArrowRight" ? (idx + 1) % visible.length : (idx - 1 + visible.length) % visible.length;
    ev.preventDefault();
    visible[next].focus();
    visible[next].click();
  });

  function syncLegend() {
    var buttons = legendEl.querySelectorAll("button[data-series]");
    for (var i = 0; i < buttons.length; i++) {
      var key = buttons[i].getAttribute("data-series");
      buttons[i].setAttribute("aria-pressed", state.visibility[key] ? "true" : "false");
    }
  }
  legendEl.addEventListener("click", function (ev) {
    var auraBtn = ev.target && ev.target.closest ? ev.target.closest("button[data-aura-picker]") : null;
    if (auraBtn) { toggleAuraPicker(); return; }
    var target = ev.target && ev.target.closest ? ev.target.closest("button[data-series]") : null;
    if (!target) return;
    var key = target.getAttribute("data-series");
    if (!(key in state.visibility)) return;
    state.visibility[key] = !state.visibility[key];
    syncLegend();
    if (isGroupView()) { renderTimelineForGroup(); return; }
    var data = state.parsed.get(selectedPullNumber());
    if (data) renderTimeline(data);
  });

  var resizeTimer = null;
  function onResize() {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      if (isOverviewView()) {
        if (state.tab === "summary") renderOverviewTimeline();
        else renderActiveTab(null);
        return;
      }
      if (isGroupView()) {
        renderActiveTab(null);
        return;
      }
      var rdata = state.parsed.get(selectedPullNumber());
      if (rdata) {
        if (state.tab === "meters") { renderFightCurve(rdata); renderAuraTrackers(); }
        else if (state.tab === "timeline") renderTimeline(rdata);
      }
    }, 80);
  }
  window.addEventListener("resize", onResize);
  if (typeof ResizeObserver === "function") {
    var ro = new ResizeObserver(onResize);
    ro.observe(timelineChartEl);
    if (overviewTimelineChartEl) ro.observe(overviewTimelineChartEl);
  }

  if (history.state && history.state.csDetail) {
    try { history.replaceState(null, "", location.pathname + location.search + (location.hash || "#overview")); } catch (e) { /* ignore */ }
  }
  bindOverviewLegend();
  syncOverviewLegend();
  updateHealingButtons();
  updatePickerLabels();
  syncLegend();
  syncAuraToggle();
  updateLastUpdated();
  render();
  refresh(false);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) resumeRefresh();
  });
  window.addEventListener("focus", function () {
    if (!document.hidden) resumeRefresh();
  });
  setInterval(updateLastUpdated, 1000);
})();

