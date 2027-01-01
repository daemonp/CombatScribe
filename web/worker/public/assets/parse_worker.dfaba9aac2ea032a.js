// Dedicated browser parser worker. Streams one gzipped pull at a time through
// the same wasm exports the server used before, enforces the decompressed cap,
// and answers main/lazy views without holding more than the active pull state.
"use strict";

let wasmPromise = null;
let wasmUrlLoaded = "";
let active = null;
let cancelled = false;
let currentAbort = null;

function parserError(message, status, code) {
  const err = new Error(message);
  err.status = status || 0;
  err.code = code || "";
  return err;
}

function cancelledError() {
  return parserError("parse cancelled", 0, "cancelled");
}

async function loadWasm(url) {
  if (wasmPromise && wasmUrlLoaded === url) return wasmPromise;
  wasmUrlLoaded = url;
  wasmPromise = (async function () {
    let res;
    try {
      res = await fetch(url, { cache: "force-cache", credentials: "same-origin" });
    } catch (e) {
      throw parserError("Could not load the parser", 500);
    }
    if (!res.ok) throw parserError("Could not load the parser", 500);
    let instance = null;
    try {
      const cloned = res.clone();
      const result = await WebAssembly.instantiateStreaming(cloned, {});
      instance = result.instance || result;
    } catch (e) {
      let buf;
      try {
        buf = await res.arrayBuffer();
      } catch (e2) {
        throw parserError("Could not load the parser", 500);
      }
      try {
        const result = await WebAssembly.instantiate(buf, {});
        instance = result.instance || result;
      } catch (e2) {
        throw parserError(
          "WebAssembly could not start (it may be unavailable or blocked by this page's security policy)",
          500,
        );
      }
    }
    const ex = instance.exports;
    if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();
    return ex;
  })();
  wasmPromise.catch(function () {
    wasmPromise = null;
  });
  return wasmPromise;
}

function mapWasmError(rc) {
  if (rc === -1) throw parserError("pull is not valid UTF-8", 400);
  if (rc === -2) throw parserError("no encounter found in pull", 422);
  if (rc === -5) throw parserError("player not found", 404);
  throw parserError("pull could not be parsed", 422);
}

function alloc(wasm, size) {
  const ptr = wasm.blood_alloc(size, 16) >>> 0;
  if (ptr === 0) throw parserError("pull too large to parse", 413);
  return ptr;
}

function callJson(wasm, invoke) {
  const initial = 256 * 1024;
  let cap = initial;
  let ptr = alloc(wasm, cap);
  try {
    let rc = invoke(ptr, cap);
    if (rc === -3) {
      const need = Number(new DataView(wasm.memory.buffer).getBigUint64(ptr, true));
      wasm.blood_free(ptr, cap);
      ptr = 0;
      if (!Number.isSafeInteger(need) || need <= 0 || need > 32 * 1024 * 1024) {
        throw parserError("pull could not be parsed", 422);
      }
      cap = need + 1024;
      ptr = alloc(wasm, cap);
      rc = invoke(ptr, cap);
    }
    if (rc < 0) mapWasmError(rc);
    const bytes = new Uint8Array(wasm.memory.buffer, ptr, rc).slice();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    if (ptr !== 0) {
      try {
        wasm.blood_free(ptr, cap);
      } catch (e) {
        // ignore
      }
    }
  }
}

function freeActive() {
  if (active && active.handle !== null) {
    try {
      active.wasm.scribe_stream_free(active.handle);
    } catch (e) {
      // ignore
    }
  }
  active = null;
}

function sameActive(key) {
  return !!(active && active.key === key && active.handle !== null);
}

async function streamPullInto(wasm, handle, job) {
  let res;
  try {
    res = await fetch(job.url, {
      cache: "no-store",
      credentials: "same-origin",
      signal: currentAbort ? currentAbort.signal : undefined,
    });
  } catch (e) {
    if (cancelled) throw cancelledError();
    throw parserError("Could not reach server", 0);
  }
  if (!res.ok) {
    let message = "HTTP " + res.status;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") message = body.error;
    } catch (e) {
      // keep status text
    }
    throw parserError(message, res.status);
  }
  const declared = res.headers.get("Content-Length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > job.maxGzipBytes) {
    throw parserError("compressed pull exceeds 8 MiB limit", 413);
  }
  if (!res.body) throw parserError("pull is empty", 422);
  let stream;
  try {
    stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  } catch (e) {
    throw parserError("pull is not valid gzip", 422);
  }
  const reader = stream.getReader();
  let total = 0;
  try {
    for (;;) {
      if (cancelled) throw cancelledError();
      let step;
      try {
        step = await reader.read();
      } catch (e) {
        if (cancelled) throw cancelledError();
        throw parserError("pull is not valid gzip", 422);
      }
      if (step.done) break;
      const chunk = step.value;
      if (!chunk || chunk.byteLength === 0) continue;
      total += chunk.byteLength;
      if (total > job.maxRawBytes) {
        try {
          await reader.cancel();
        } catch (e) {
          // ignore
        }
        throw parserError("decompressed pull exceeds 32 MiB limit", 413);
      }
      const ptr = alloc(wasm, chunk.byteLength);
      try {
        new Uint8Array(wasm.memory.buffer, ptr, chunk.byteLength).set(chunk);
        const rc = wasm.scribe_stream_feed(handle, ptr, chunk.byteLength);
        if (rc === -1) throw parserError("pull is not valid UTF-8", 400);
        if (rc !== 0) throw parserError("pull could not be parsed", 422);
      } finally {
        wasm.blood_free(ptr, chunk.byteLength);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (e) {
      // ignore
    }
  }
  if (total === 0) throw parserError("pull is empty", 422);
  return total;
}

function iterateEvents(wasm, handle, onLine) {
  let rc = wasm.scribe_stream_prepare_events(handle);
  if (rc < 0) mapWasmError(rc);
  let cap = 256 * 1024;
  let ptr = alloc(wasm, cap);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      if (cancelled) throw cancelledError();
      rc = wasm.scribe_events_next(handle, ptr, cap, 512);
      if (rc === -3) {
        const need = Number(new DataView(wasm.memory.buffer).getBigUint64(ptr, true));
        wasm.blood_free(ptr, cap);
        ptr = 0;
        if (!Number.isSafeInteger(need) || need <= 0 || need > 32 * 1024 * 1024) {
          throw parserError("pull could not be parsed", 422);
        }
        cap = need + 1024;
        ptr = alloc(wasm, cap);
        continue;
      }
      if (rc < 0) mapWasmError(rc);
      if (rc === 0) break;
      const text = decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, rc).slice());
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        if (cancelled) throw cancelledError();
        if (onLine(line) === false) return;
      }
    }
  } finally {
    if (ptr !== 0) {
      try {
        wasm.blood_free(ptr, cap);
      } catch (e) {
        // ignore
      }
    }
  }
}

const EVENT_LINE_TYPES = [
  "damage", "healing", "death", "resurrect", "dispel", "interrupt", "aura_gain", "aura_fade",
];
const DEATH_LINE_TYPES = [
  "damage", "healing", "death", "resurrect", "dispel", "interrupt",
];
const TYPE_ALIASES = {
  damage: ["damage"],
  healing: ["healing"],
  death: ["death"],
  deaths: ["death"],
  resurrect: ["resurrect"],
  resurrects: ["resurrect"],
  dispel: ["dispel"],
  dispels: ["dispel"],
  interrupt: ["interrupt"],
  interrupts: ["interrupt"],
  aura: ["aura_gain", "aura_fade"],
  auras: ["aura_gain", "aura_fade"],
  aura_gain: ["aura_gain"],
  aura_fade: ["aura_fade"],
};

function queryPlayer(params, required) {
  const raw = params.get("player");
  if (raw === null) {
    if (required) throw parserError("player is required", 400);
    return null;
  }
  const bytes = new TextEncoder().encode(raw).byteLength;
  if (raw.length === 0 || bytes > 200) throw parserError("player must be 1-200 bytes", 400);
  return raw;
}

function parseTypes(params, allowed, defaultAll) {
  const raw = params.get("type");
  if (raw === null) return defaultAll === null ? null : new Set(defaultAll);
  if (raw.length === 0) throw parserError("type must not be empty", 400);
  const out = new Set();
  const parts = raw.split(",");
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i].trim();
    if (!token) throw parserError("type must not be empty", 400);
    const mapped = TYPE_ALIASES[token];
    if (!mapped) throw parserError("unknown event type: " + token, 400);
    for (let j = 0; j < mapped.length; j++) {
      const t = mapped[j];
      if (!allowed.has(t)) throw parserError("unknown event type: " + token, 400);
      out.add(t);
    }
  }
  return out;
}

function parseIntParam(params, name, def, min, max) {
  const raw = params.get(name);
  if (raw === null) return def;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw parserError(name + " must be an integer", 400);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw parserError(name + " out of range", 400);
  }
  return value;
}

function parseOrder(params) {
  const raw = params.get("order");
  if (raw === null) return "asc";
  if (raw !== "asc" && raw !== "desc") throw parserError("order must be asc or desc", 400);
  return raw;
}

function parseMode(params) {
  const raw = params.get("mode");
  if (raw === null) return "all";
  if (raw !== "all" && raw !== "key") throw parserError("mode must be all or key", 400);
  return raw;
}

function eventInvolves(ev, name) {
  if (ev.type === "death") return ev.player === name;
  if (ev.type === "aura_gain" || ev.type === "aura_fade") return ev.source === name;
  return ev.source === name || ev.target === name;
}

function eventMatches(ev, player, types, mode) {
  if (types !== null && !types.has(ev.type)) return false;
  if (player !== null && !eventInvolves(ev, player)) return false;
  if (mode === "key") {
    if (ev.type === "death" || ev.type === "dispel" || ev.type === "interrupt" || ev.type === "resurrect") {
      return true;
    }
    return ev.type === "damage" && ev.amount >= 2000 && ev.targetPlayer === true;
  }
  return true;
}

function buildEventsResponse(wasm, handle, query) {
  const params = new URLSearchParams(query || "");
  const player = queryPlayer(params, false);
  const types = parseTypes(params, new Set(EVENT_LINE_TYPES), null);
  const mode = parseMode(params);
  const order = parseOrder(params);
  const offset = parseIntParam(params, "offset", 0, 0, 1000000000);
  const limit = parseIntParam(params, "limit", 100, 1, 500);
  const page = [];
  let total = 0;
  const matches = [];
  iterateEvents(wasm, handle, function (line) {
    const ev = JSON.parse(line);
    if (!eventMatches(ev, player, types, mode)) return;
    total += 1;
    if (order === "desc") matches.push(line);
    else if (total > offset && page.length < limit) page.push(line);
  });
  if (order === "desc") {
    for (let i = matches.length - 1; i >= 0; i--) {
      const index = matches.length - 1 - i;
      if (index >= offset && page.length < limit) page.push(matches[i]);
    }
  }
  const hasMore = offset + page.length < total;
  return '{"total":' + total + ',"offset":' + offset + ',"limit":' + limit +
    ',"hasMore":' + (hasMore ? "true" : "false") + ',"events":[' + page.join(",") + "]}";
}

function buildDeathsResponse(wasm, handle, query) {
  const params = new URLSearchParams(query || "");
  const windowRaw = params.get("window");
  let windowSecs = 10;
  if (windowRaw !== null) {
    if (windowRaw !== "10" && windowRaw !== "15" && windowRaw !== "20" && windowRaw !== "30") {
      throw parserError("window must be 10, 15, 20 or 30", 400);
    }
    windowSecs = Number(windowRaw);
  }
  const player = queryPlayer(params, false);
  const types = parseTypes(params, new Set(DEATH_LINE_TYPES), DEATH_LINE_TYPES);
  const offset = parseIntParam(params, "offset", 0, 0, 1000000000);
  const limit = parseIntParam(params, "limit", 50, 1, 200);
  const deaths = [];
  iterateEvents(wasm, handle, function (line) {
    const ev = JSON.parse(line);
    if (ev.type !== "death") return;
    if (player !== null && ev.player !== player) return;
    deaths.push({
      player: ev.player,
      class: ev.class !== undefined ? ev.class : "",
      t: ev.t,
      ts: ev.ts,
      killer: ev.killer !== undefined ? ev.killer : null,
      ability: ev.ability !== undefined ? ev.ability : null,
      amount: ev.amount !== undefined ? ev.amount : null,
    });
  });
  const total = deaths.length;
  const selected = deaths.slice(offset, offset + limit);
  const selectedEvents = selected.map(function () { return []; });
  if (selected.length > 0) {
    const windows = selected.map(function (d) {
      return {
        start: Math.max(0, d.t - windowSecs),
        end: d.t,
        player: d.player,
      };
    });
    iterateEvents(wasm, handle, function (line) {
      const ev = JSON.parse(line);
      if (!types.has(ev.type)) return;
      for (let i = 0; i < windows.length; i++) {
        const w = windows[i];
        if (ev.t < w.start || ev.t > w.end) continue;
        const involves = ev.type === "death"
          ? ev.player === w.player
          : ev.source === w.player || ev.target === w.player;
        if (involves) selectedEvents[i].push(line);
      }
    });
  }
  const parts = [];
  for (let i = 0; i < selected.length; i++) {
    const d = selected[i];
    const meta = JSON.stringify({
      player: d.player,
      class: d.class,
      t: d.t,
      ts: d.ts,
      killer: d.killer,
      ability: d.ability,
      amount: d.amount,
    });
    parts.push(meta.slice(0, -1) + ',"events":[' + selectedEvents[i].join(",") + "]}");
  }
  const hasMore = offset + selected.length < total;
  return '{"window":' + windowSecs + ',"total":' + total + ',"offset":' + offset +
    ',"limit":' + limit + ',"hasMore":' + (hasMore ? "true" : "false") +
    ',"deaths":[' + parts.join(",") + "]}";
}

function parseWindowRanges(raw) {
  const ranges = [];
  if (typeof raw !== "string" || raw.length === 0) return ranges;
  const parts = raw.split(",");
  for (let i = 0; i < parts.length; i++) {
    const pair = parts[i].split(":");
    if (pair.length !== 2) continue;
    const a = Number(pair[0]);
    const b = Number(pair[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) continue;
    ranges.push([a, b]);
  }
  return ranges;
}

// Aggregates the events inside excluded overlap windows so the page can
// subtract the shared seconds from a later overlapping pull's overview data.
function buildWindowDelta(wasm, handle, query) {
  const params = new URLSearchParams(query || "");
  const ranges = parseWindowRanges(params.get("ranges") || "");
  let start = Number(params.get("start") || "0");
  if (!Number.isFinite(start)) start = 0;
  let players = [];
  try {
    const rawPlayers = params.get("players");
    if (rawPlayers) players = JSON.parse(rawPlayers);
  } catch (e) {
    players = [];
  }
  const playerSet = new Set(Array.isArray(players) ? players : []);
  const out = {
    dmg: Object.create(null),
    heal: Object.create(null),
    healTaken: Object.create(null),
    dmgTaken: Object.create(null),
    deaths: [],
    dispels: Object.create(null),
    interrupts: Object.create(null),
    resurrects: Object.create(null),
    tl: { damage: Object.create(null), healing: Object.create(null), taken: Object.create(null) },
  };
  if (ranges.length === 0) return JSON.stringify(out);
  const inRange = (ts) => {
    for (let i = 0; i < ranges.length; i++) {
      if (ts >= ranges[i][0] - 0.0006 && ts <= ranges[i][1] + 0.0006) return true;
    }
    return false;
  };
  const obj = (parent, key) => {
    let v = parent[key];
    if (!v) {
      v = Object.create(null);
      parent[key] = v;
    }
    return v;
  };
  const secOf = (ts) => {
    const s = Math.floor(ts - start);
    return s >= 0 ? s : 0;
  };
  const bumpTl = (bucket, sec, value) => {
    const prev = bucket[sec] || 0;
    bucket[sec] = prev + value;
  };
  iterateEvents(wasm, handle, function (line) {
    let ev;
    try { ev = JSON.parse(line); } catch (e) { return; }
    const ts = Number(ev.ts);
    if (!Number.isFinite(ts) || !inRange(ts)) return;
    const type = ev.type;
    if (type === "damage") {
      const amount = Math.max(0, Number(ev.amount) || 0);
      const source = typeof ev.source === "string" ? ev.source : "";
      const target = typeof ev.target === "string" ? ev.target : "";
      const spell = typeof ev.spell === "string" ? ev.spell : "";
      const targetPlayer = playerSet.has(target) || (ev.targetPlayer === true && playerSet.size === 0);
      const friendly = ev.friendly === true || (playerSet.has(source) && playerSet.has(target));
      if (source) {
        const p = obj(out.dmg, source);
        const abMap = obj(p, friendly ? "fab" : "ab");
        const ab = obj(abMap, spell);
        ab.total = (ab.total || 0) + amount;
        ab.hits = (ab.hits || 0) + 1;
        if (ev.crit) {
          ab.crits = (ab.crits || 0) + 1;
          ab.critTotal = (ab.critTotal || 0) + amount;
        }
        p[friendly ? "friendly" : "total"] = (p[friendly ? "friendly" : "total"] || 0) + amount;
      }
      if (targetPlayer && target) {
        const absorbed = Math.max(0, Number(ev.absorbed) || 0);
        const resisted = Math.max(0, Number(ev.resisted) || 0);
        const blocked = Math.max(0, Number(ev.blocked) || 0);
        const rawAmount = Number(ev.rawAmount);
        const explicit = amount + absorbed + resisted + blocked;
        const armor = Number.isFinite(rawAmount) && rawAmount > explicit ? rawAmount - explicit : 0;
        const p = obj(out.dmgTaken, target);
        p.total = (p.total || 0) + amount;
        p.armor = (p.armor || 0) + armor;
        p.absorbed = (p.absorbed || 0) + absorbed;
        p.resisted = (p.resisted || 0) + resisted;
        p.blocked = (p.blocked || 0) + blocked;
        p.hits = (p.hits || 0) + 1;
        if (ev.crit) p.crits = (p.crits || 0) + 1;
        if (ev.crushing) p.crushing = (p.crushing || 0) + 1;
        if (blocked > 0 && amount > 0) p.partialBlocks = (p.partialBlocks || 0) + 1;
        if (ev.fullyResisted || ev.fullyAbsorbed || ev.fullyBlocked) p.fullMit = (p.fullMit || 0) + 1;
        if (ev.fullyResisted) p.fullResists = (p.fullResists || 0) + 1;
        if (ev.fullyAbsorbed) p.fullAbsorbs = (p.fullAbsorbs || 0) + 1;
        if (ev.fullyBlocked) p.fullBlocks = (p.fullBlocks || 0) + 1;
        const by = obj(p, "by");
        const bySrc = obj(by, source);
        const row = obj(bySrc, spell);
        row.total = (row.total || 0) + amount;
        row.hits = (row.hits || 0) + 1;
        if (ev.crit) { row.crits = (row.crits || 0) + 1; row.critTotal = (row.critTotal || 0) + amount; }
        row.absorbed = (row.absorbed || 0) + absorbed;
        row.resisted = (row.resisted || 0) + resisted;
        row.blocked = (row.blocked || 0) + blocked;
        row.armor = (row.armor || 0) + armor;
        if (ev.crushing) row.crushing = (row.crushing || 0) + 1;
        if (ev.glancing) row.glancing = (row.glancing || 0) + 1;
      }
      if (!friendly && source && playerSet.has(source) && !targetPlayer) {
        bumpTl(out.tl.damage, secOf(ts), amount);
      }
      if (targetPlayer) bumpTl(out.tl.taken, secOf(ts), amount);
      return;
    }
    if (type === "healing") {
      const amount = Math.max(0, Number(ev.amount) || 0);
      const effective = Math.max(0, Number(ev.effective) || 0);
      const overheal = Math.max(0, Number(ev.overheal) || 0);
      const source = typeof ev.source === "string" ? ev.source : "";
      const target = typeof ev.target === "string" ? ev.target : "";
      const spell = typeof ev.spell === "string" ? ev.spell : "";
      if (!playerSet.has(target) && !(ev.targetPlayer === true && playerSet.size === 0)) return;
      if (source) {
        const p = obj(out.heal, source);
        p.raw = (p.raw || 0) + amount;
        p.eff = (p.eff || 0) + effective;
        p.over = (p.over || 0) + overheal;
        const abMap = obj(p, "ab");
        const ab = obj(abMap, spell);
        ab.raw = (ab.raw || 0) + amount;
        ab.eff = (ab.eff || 0) + effective;
        ab.over = (ab.over || 0) + overheal;
        ab.hits = (ab.hits || 0) + 1;
        if (ev.crit) { ab.crits = (ab.crits || 0) + 1; ab.critTotal = (ab.critTotal || 0) + amount; }
      }
      if (target) {
        const p = obj(out.healTaken, target);
        p.raw = (p.raw || 0) + amount;
        p.eff = (p.eff || 0) + effective;
        p.over = (p.over || 0) + overheal;
      }
      if (playerSet.has(source) && playerSet.has(target)) bumpTl(out.tl.healing, secOf(ts), effective);
      return;
    }
    if (type === "death") {
      if (typeof ev.player === "string") out.deaths.push({ player: ev.player, ts: ts });
      return;
    }
    if (type === "dispel") {
      if (typeof ev.source === "string") out.dispels[ev.source] = (out.dispels[ev.source] || 0) + 1;
      return;
    }
    if (type === "interrupt") {
      if (typeof ev.source === "string") out.interrupts[ev.source] = (out.interrupts[ev.source] || 0) + 1;
      return;
    }
    if (type === "resurrect") {
      if (typeof ev.source === "string") out.resurrects[ev.source] = (out.resurrects[ev.source] || 0) + 1;
      return;
    }
  });
  return JSON.stringify(out);
}

async function runJob(job) {
  const wasm = await loadWasm(job.wasmUrl);
  if (cancelled) throw cancelledError();
  const key = job.raidId + ":" + job.n + ":" + job.etag;
  let rawBytes = active && active.key === key ? active.rawBytes : 0;
  if (!sameActive(key)) {
    freeActive();
    const handle = wasm.scribe_stream_begin();
    active = { key: key, wasm: wasm, handle: handle, rawBytes: 0 };
    try {
      rawBytes = await streamPullInto(wasm, handle, job);
      active.rawBytes = rawBytes;
    } catch (err) {
      freeActive();
      throw err;
    }
  }
  if (cancelled) throw cancelledError();
  const view = job.view || "main";
  if (view === "main") {
    const data = callJson(wasm, function (ptr, cap) {
      return wasm.scribe_stream_finish(active.handle, ptr, cap);
    });
    return { data: data, rawBytes: rawBytes };
  }
  if (view === "timeline") {
    const data = callJson(wasm, function (ptr, cap) {
      return wasm.scribe_stream_finish_timeline(active.handle, ptr, cap);
    });
    return { data: data, rawBytes: rawBytes };
  }
  if (view === "auras") {
    const data = callJson(wasm, function (ptr, cap) {
      return wasm.scribe_stream_finish_auras(active.handle, ptr, cap);
    });
    return { data: data, rawBytes: rawBytes };
  }
  if (view === "gear") {
    const data = callJson(wasm, function (ptr, cap) {
      return wasm.scribe_stream_finish_gear_buffs(active.handle, ptr, cap);
    });
    return { data: data, rawBytes: rawBytes };
  }
  if (view === "detail") {
    const params = new URLSearchParams(job.query || "");
    const player = queryPlayer(params, true);
    const playerBytes = new TextEncoder().encode(player);
    const playerPtr = alloc(wasm, playerBytes.byteLength);
    try {
      new Uint8Array(wasm.memory.buffer, playerPtr, playerBytes.byteLength).set(playerBytes);
      const data = callJson(wasm, function (ptr, cap) {
        return wasm.scribe_stream_finish_detail(active.handle, playerPtr, playerBytes.byteLength, ptr, cap);
      });
      return { data: data, rawBytes: rawBytes };
    } finally {
      try {
        wasm.blood_free(playerPtr, playerBytes.byteLength);
      } catch (e) {
        // ignore
      }
    }
  }
  if (view === "events") {
    const data = buildEventsResponse(wasm, active.handle, job.query || "");
    return { data: data, rawBytes: rawBytes };
  }
  if (view === "window") {
    const data = buildWindowDelta(wasm, active.handle, job.query || "");
    return { data: data, rawBytes: rawBytes };
  }
  if (view === "deaths") {
    const data = buildDeathsResponse(wasm, active.handle, job.query || "");
    return { data: data, rawBytes: rawBytes };
  }
  throw parserError("unknown parser view", 400);
}

async function runRosterJob(job) {
  const wasm = await loadWasm(job.wasmUrl);
  const bytes = job.raw instanceof Uint8Array ? job.raw : new Uint8Array(job.raw || []);
  if (bytes.byteLength === 0) throw parserError("pull is empty", 422);
  if (bytes.byteLength > job.maxRawBytes) throw parserError("decompressed pull exceeds 32 MiB limit", 413);
  const inPtr = alloc(wasm, bytes.byteLength);
  try {
    new Uint8Array(wasm.memory.buffer, inPtr, bytes.byteLength).set(bytes);
    const text = callJson(wasm, function (ptr, cap) {
      return wasm.scribe_parse_json(inPtr, bytes.byteLength, ptr, cap);
    });
    const parsed = JSON.parse(text);
    const players = [];
    if (parsed && Array.isArray(parsed.players)) {
      for (let i = 0; i < parsed.players.length; i++) {
        const p = parsed.players[i] || {};
        players.push([
          typeof p.name === "string" ? p.name : "",
          typeof p.class === "string" ? p.class : ""
        ]);
      }
    }
    return { data: players, rawBytes: bytes.byteLength };
  } finally {
    try { wasm.blood_free(inPtr, bytes.byteLength); } catch (e) { /* ignore */ }
  }
}

self.onmessage = async function (ev) {
  const msg = ev.data || {};
  if (msg.type === "cancel") {
    cancelled = true;
    if (currentAbort) currentAbort.abort();
    return;
  }
  if (msg.type === "roster") {
    cancelled = false;
    try {
      const out = await runRosterJob(msg);
      self.postMessage({ type: "roster-result", id: msg.id, ok: true, data: out.data });
    } catch (err) {
      const message = err && err.message ? err.message : "pull could not be parsed";
      self.postMessage({ type: "roster-result", id: msg.id, ok: false, error: { message: message } });
    }
    return;
  }
  if (msg.type !== "parse") return;
  cancelled = false;
  currentAbort = new AbortController();
  try {
    const out = await runJob(msg);
    if (cancelled) throw cancelledError();
    self.postMessage({
      type: "result",
      id: msg.id,
      ok: true,
      data: out.data,
      rawBytes: out.rawBytes,
    });
  } catch (err) {
    const status = err && typeof err.status === "number" ? err.status : 0;
    const code = err && typeof err.code === "string" ? err.code : "";
    const message = err && err.message ? err.message : "pull could not be parsed";
    self.postMessage({
      type: "result",
      id: msg.id,
      ok: false,
      error: { message: message, status: status, code: code },
    });
  } finally {
    currentAbort = null;
  }
};
