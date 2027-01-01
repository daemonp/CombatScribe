// Client-side parser service: capability checks, IndexedDB cache, a single
// dedicated worker, priority/cancellation, and deduplication of lazy views.
export const PARSER_RUNTIME_SCRIPT = String.raw`
(function () {
  "use strict";
  var CONFIG = {
    wasmUrl: __PARSER_WASM_URL__,
    workerUrl: __PARSER_WORKER_URL__,
    version: __PARSER_VERSION__,
    maxRawBytes: __MAX_RAW_BYTES__,
    maxGzipBytes: __MAX_GZIP_BYTES__,
    cacheLimitBytes: __PARSER_CACHE_LIMIT_BYTES__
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
`;
