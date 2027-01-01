// Browser-side pull cutter. Mirrors helper/src/context.blood and
// helper/src/main.blood line handling exactly; served inline with the home
// page and also evaluated directly by the parity tests in Node.
// Placeholders __MAX_RAW_BYTES__ / __MAX_GZIP_BYTES__ are filled from
// limits.ts at response time.
export const PULLCUT_SOURCE = String.raw`
var CslPullCut = (function () {
  "use strict";
  var MAX_RAW_BYTES = __MAX_RAW_BYTES__;
  var MAX_GZIP_BYTES = __MAX_GZIP_BYTES__;
  var MAX_SUMMONS = 64;
  var MAX_COMBATANTS = 256;
  var MAX_ACTIVE_ENCOUNTERS = 16;
  var ENCOUNTER_STALE_MS = 20 * 60 * 1000;
  var TRASH_OUTSIDE_MS = 10 * 60 * 1000;
  var TRASH_COMBAT_GAP_MS = 15 * 1000;
  var TRASH_MIN_DAMAGE = 20;
  var RUN_SPLIT_MS = 4 * 60 * 60 * 1000;
  var ENC = new TextEncoder();
  var DEC = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

  function isSpaceByte(c) {
    return c === 32 || c === 9 || c === 13 || c === 10;
  }

  function eventName(line) {
    var comma = line.indexOf(",");
    if (comma < 0) return null;
    var end = comma;
    while (end > 0 && isSpaceByte(line.charCodeAt(end - 1))) end--;
    var start = end;
    while (start > 0 && !isSpaceByte(line.charCodeAt(start - 1))) start--;
    if (start >= end) return null;
    return line.slice(start, end);
  }

  function nthField(line, target) {
    var field = 0;
    var start = 0;
    var inQuotes = false;
    for (var i = 0; i < line.length; i++) {
      var c = line.charCodeAt(i);
      if (c === 34) {
        inQuotes = !inQuotes;
      } else if (c === 44 && !inQuotes) {
        if (field === target) return line.slice(start, i);
        field++;
        start = i + 1;
      }
    }
    if (field === target) return line.slice(start);
    return null;
  }

  function unquoteCsv(field) {
    if (field === null) return "";
    if (field.length >= 2 && field.charCodeAt(0) === 34 && field.charCodeAt(field.length - 1) === 34) {
      return field.slice(1, -1).split('""').join('"');
    }
    return field;
  }

  function timestampPrefix(line) {
    var comma = line.indexOf(",");
    if (comma < 0) return "";
    var p = comma;
    while (p > 0 && isSpaceByte(line.charCodeAt(p - 1))) p--;
    while (p > 0 && !isSpaceByte(line.charCodeAt(p - 1))) p--;
    var end = p;
    while (end > 0 && isSpaceByte(line.charCodeAt(end - 1))) end--;
    return line.slice(0, end);
  }

  function createContext() {
    return { header: null, zone: null, summons: [], combatants: [], seq: 0 };
  }

  function pickLatest(entries, cap) {
    var seen = [];
    var picked = [];
    var i = entries.length;
    while (i > 0 && picked.length < cap) {
      i--;
      var e = entries[i];
      if (seen.indexOf(e.key) === -1) {
        seen.push(e.key);
        picked.push(e);
      }
    }
    picked.reverse();
    return picked;
  }

  function observe(ctx, line, ev) {
    if (ev === "COMBAT_LOG_VERSION") {
      ctx.header = line;
      return;
    }
    if (ev === "ZONE_CHANGE") {
      ctx.zone = line;
      return;
    }
    if (ev === "SPELL_SUMMON") {
      var key = nthField(line, 5);
      if (key === null) return;
      ctx.seq++;
      ctx.summons.push({ key: key, line: line, seq: ctx.seq });
      if (ctx.summons.length > MAX_SUMMONS) ctx.summons = pickLatest(ctx.summons, MAX_SUMMONS);
      return;
    }
    if (ev === "COMBATANT_INFO") {
      var ckey = nthField(line, 1);
      if (ckey === null) return;
      ctx.seq++;
      ctx.combatants.push({ key: ckey, line: line, seq: ctx.seq });
      if (ctx.combatants.length > MAX_COMBATANTS) ctx.combatants = pickLatest(ctx.combatants, MAX_COMBATANTS);
    }
  }

  function buildPrefix(ctx, firstLine) {
    var out = "";
    if (ctx.header !== null) {
      out += ctx.header + "\n";
    } else {
      var ts = timestampPrefix(firstLine);
      if (ts.length > 0) out += ts + "  COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1\n";
    }
    if (ctx.zone !== null) out += ctx.zone + "\n";
    var summons = pickLatest(ctx.summons, MAX_SUMMONS);
    var combatants = pickLatest(ctx.combatants, MAX_COMBATANTS);
    var si = 0;
    var ci = 0;
    while (si < summons.length || ci < combatants.length) {
      var takeSummon = si < summons.length && ci < combatants.length
        ? summons[si].seq <= combatants[ci].seq
        : si < summons.length;
      if (takeSummon) {
        out += summons[si].line + "\n";
        si++;
      } else {
        out += combatants[ci].line + "\n";
        ci++;
      }
    }
    return out;
  }

  function timestampMs(line) {
    var m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(line);
    if (!m) return 0;
    var month = Number(m[1]);
    var day = Number(m[2]);
    var year = Number(m[3]);
    var hour = Number(m[4]);
    var min = Number(m[5]);
    var sec = Number(m[6]);
    var frac = (m[7] || "").padEnd(3, "0").slice(0, 3);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return 0;
    return Date.UTC(year, month - 1, day, hour, min, sec, Number(frac || "0"));
  }

  function lastField(line) {
    var i = 0;
    var last = "";
    for (;;) {
      var f = nthField(line, i);
      if (f === null) break;
      last = f;
      i++;
    }
    return last;
  }

  function isDigitCode(c) {
    return c >= 48 && c <= 57;
  }

  function parseGuidParts(line, start) {
    var n = line.length;
    var j = start;
    var s0 = j;
    while (j < n && isDigitCode(line.charCodeAt(j))) j++;
    if (j === s0 || j >= n || line.charAt(j) !== "-") return null;
    var server = line.slice(s0, j);
    j++;
    var m0 = j;
    while (j < n && isDigitCode(line.charCodeAt(j))) j++;
    if (j === m0 || j >= n || line.charAt(j) !== "-") return null;
    var mapId = Number(line.slice(m0, j));
    if (!Number.isSafeInteger(mapId) || mapId < 0) return null;
    j++;
    var u0 = j;
    while (j < n && isDigitCode(line.charCodeAt(j))) j++;
    if (j === u0 || j >= n || line.charAt(j) !== "-") return null;
    var uid = line.slice(u0, j);
    return { end: j + 1, server: server, mapId: mapId, uid: uid };
  }

  function addGuidCount(counts, key) {
    var prev = counts.get(key);
    if (prev === undefined) counts.set(key, 1);
    else counts.set(key, prev + 1);
  }

  function scanGuidLine(line, encounterMapId, counts) {
    if (!encounterMapId) return;
    if (line.indexOf("Creature-0-") === -1 && line.indexOf("Vehicle-0-") === -1) return;
    var n = line.length;
    var pos = 0;
    while (pos < n) {
      var c = line.indexOf("Creature-0-", pos);
      var v = line.indexOf("Vehicle-0-", pos);
      var start = -1;
      var plen = 0;
      if (c !== -1) {
        start = c;
        plen = 11;
      }
      if (v !== -1 && (start === -1 || v < start)) {
        start = v;
        plen = 10;
      }
      if (start === -1) break;
      var parts = parseGuidParts(line, start + plen);
      if (!parts) {
        pos = start + 1;
        continue;
      }
      if (parts.mapId === encounterMapId) {
        addGuidCount(counts, parts.server + "-" + parts.mapId + "-" + parts.uid);
      }
      pos = parts.end;
    }
  }

  function bestGuidCopy(counts) {
    var best = "";
    var bestCount = 0;
    counts.forEach(function (count, key) {
      if (count > bestCount) {
        bestCount = count;
        best = key;
      }
    });
    return best;
  }

  function concatBytes(parts, total) {
    if (parts.length === 1) return parts[0];
    var out = new Uint8Array(total);
    var off = 0;
    for (var i = 0; i < parts.length; i++) {
      out.set(parts[i], off);
      off += parts[i].length;
    }
    return out;
  }

  // Cut pulls from a byte stream. onPull receives the exact helper raw pull
  // bytes and metadata; onOversized receives skipped oversized pull metadata.
  function isUnknownZoneName(zn) {
    return zn === "UNKNOWN AREA";
  }

  function flagsInt(raw) {
    if (raw === null || raw === undefined) return 0;
    var s = String(raw).replace(/^0x/i, "");
    if (s.length === 0) return 0;
    var v = parseInt(s, 16);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  }
  function isAffiliatedFlag(f) {
    return (f & 0x7) !== 0 && (f & (0x400 | 0x1000 | 0x2000)) !== 0;
  }
  function isFoeNpcFlag(f) {
    return (f & 0x800) !== 0 && (f & 0x60) !== 0 && (f & 0x7) === 0;
  }
  function isTrashDamageLine(line, ev) {
    if (ev === "ENVIRONMENTAL_DAMAGE" || ev === "SPELL_DAMAGE_LANDED" || ev === "SWING_DAMAGE_LANDED") return false;
    if (!(ev.endsWith("_DAMAGE") || ev === "DAMAGE_SHIELD")) return false;
    var sf = flagsInt(nthField(line, 3));
    var df = flagsInt(nthField(line, 7));
    return (isAffiliatedFlag(sf) && isFoeNpcFlag(df)) || (isFoeNpcFlag(sf) && isAffiliatedFlag(df));
  }
  function isCombatPulseEvent(ev) {
    return ev.endsWith("_DAMAGE") || ev.endsWith("_HEAL") || ev.endsWith("_MISSED") ||
      ev === "DAMAGE_SHIELD" || ev === "UNIT_DIED" || ev === "SPELL_CAST_SUCCESS";
  }

  function createCutter(handlers) {
    var ctx = createContext();
    var active = [];
    var zoneName = "";
    var fileOffset = 0;
    var pending = new Uint8Array(0);
    var fileHasNonEmpty = false;
    var firstNonEmpty = "";
    var pullCount = 0;
    var trashCount = 0;
    var inside = false;
    var insideMapId = 0;
    var trash = null;
    var ended = false;
    var lastCombatTs = 0;

    function addSkip(p, start, end) {
      if (!p || !p.skipRanges) return;
      p.skipRanges.push({ start: start, end: end });
    }

    function addSkipToOthers(exceptIdx, start, end) {
      for (var i = 0; i < active.length; i++) {
        if (i !== exceptIdx) addSkip(active[i], start, end);
      }
    }

    function finishActive(idx, endOffset) {
      if (idx < 0 || idx >= active.length) return;
      var meta = active[idx];
      active.splice(idx, 1);
      var wasOversized = meta.oversized || meta.totalBytes > MAX_RAW_BYTES;
      var raw = null;
      if (!wasOversized) raw = concatBytes(meta.parts, meta.totalBytes);
      meta.parts = [];
      meta.endOffset = endOffset;
      meta.copy = bestGuidCopy(meta.guidCounts);
      meta.guidCounts = new Map();
      meta.bytes = raw;
      meta.size = raw ? raw.length : 0;
      pullCount++;
      meta.number = pullCount;
      if (wasOversized) {
        if (handlers.onOversized) handlers.onOversized(meta);
        return;
      }
      if (handlers.onPull) handlers.onPull(meta);
    }

    function openTrash(startOffset, startMs, mapId, prefix) {
      var trashPrefix = prefix || buildPrefix(ctx, firstNonEmpty || "");
      trash = {
        number: 0,
        startOffset: startOffset,
        endOffset: startOffset,
        startMs: startMs,
        endMs: startMs,
        mapId: mapId || 0,
        zone: zoneName,
        prefix: trashPrefix,
        prefixBytes: ENC.encode(trashPrefix).length,
        parts: [],
        totalBytes: 0,
        skipRanges: [],
        oversized: false,
        damageCount: 0,
        lastIncludedEnd: startOffset,
        lastIncludedTs: startMs,
        lastLineTs: startMs,
        lastGap: null,
        startedInside: true,
      };
      lastCombatTs = 0;
    }

    function finishTrash(endOffset, endMs) {
      if (!trash) return;
      var t = trash;
      trash = null;
      t.endOffset = endOffset !== undefined ? endOffset : t.lastIncludedEnd;
      t.endMs = endMs !== undefined ? endMs : t.lastIncludedTs;
      if (!(t.endMs >= t.startMs)) t.endMs = t.startMs;
      var wasOversized = t.oversized || t.prefixBytes + t.totalBytes > MAX_RAW_BYTES;
      if (wasOversized) {
        if (handlers.onTrashOversized) handlers.onTrashOversized(t);
        return;
      }
      if (t.damageCount < TRASH_MIN_DAMAGE) return;
      var allParts = [ENC.encode(t.prefix)];
      for (var ppi = 0; ppi < t.parts.length; ppi++) allParts.push(t.parts[ppi]);
      var raw = concatBytes(allParts, t.prefixBytes + t.totalBytes);
      t.parts = [];
      t.bytes = raw;
      t.size = raw.length;
      trashCount++;
      t.number = trashCount;
      if (handlers.onTrash) handlers.onTrash(t);
    }

    function splitTrashAtGap() {
      var gap = trash.lastGap;
      if (!gap || gap.partsLen <= 0 || gap.partsLen >= trash.parts.length) return false;
      var oldParts = [ENC.encode(trash.prefix)].concat(trash.parts.slice(0, gap.partsLen));
      var oldBytes = gap.totalBytes;
      var oldRaw = concatBytes(oldParts, trash.prefixBytes + oldBytes);
      var oldEndMs = gap.prevTs;
      var old = {
        number: 0,
        startOffset: trash.startOffset,
        endOffset: gap.lineStart,
        startMs: trash.startMs,
        endMs: oldEndMs >= trash.startMs ? oldEndMs : trash.startMs,
        mapId: trash.mapId,
        zone: trash.zone,
        prefix: trash.prefix,
        skipRanges: trash.skipRanges.slice(),
        damageCount: gap.damageCount,
        bytes: oldRaw,
        size: oldRaw.length,
      };
      if (old.damageCount >= TRASH_MIN_DAMAGE) {
        trashCount++;
        old.number = trashCount;
        if (handlers.onTrash) handlers.onTrash(old);
      }
      trash.parts = trash.parts.slice(gap.partsLen);
      trash.totalBytes -= oldBytes;
      trash.damageCount -= gap.damageCount;
      trash.startOffset = gap.lineStart;
      trash.startMs = gap.ts;
      trash.lastGap = null;
      return true;
    }

    function appendTrashLine(line, lineStart, lineEnd, ev, tsMs) {
      if (!trash || trash.oversized) return;
      if (!inside) {
        addSkip(trash, lineStart, lineEnd);
        return;
      }
      if (trash.lastLineTs > 0 && tsMs > 0 && tsMs - trash.lastLineTs > RUN_SPLIT_MS) {
        var lastEnd = trash.lastIncludedEnd;
        var lastTs = trash.lastIncludedTs;
        finishTrash(lastEnd, lastTs);
        openTrash(lineStart, tsMs, insideMapId, buildPrefix(ctx, line));
      }
      if (!trash || trash.oversized) return;
      if (trash.lastLineTs > 0 && tsMs > 0 && tsMs - trash.lastLineTs > TRASH_OUTSIDE_MS && !inside) {
        var le = trash.lastIncludedEnd;
        var lt = trash.lastIncludedTs;
        finishTrash(le, lt);
        return;
      }
      var lineBytes = ENC.encode(line + "\n");
      var gapNow = tsMs > 0 && lastCombatTs > 0 && tsMs - lastCombatTs > TRASH_COMBAT_GAP_MS;
      if (gapNow && trash.parts.length > 0) {
        trash.lastGap = {
          partsLen: trash.parts.length,
          totalBytes: trash.totalBytes,
          damageCount: trash.damageCount,
          lineStart: lineStart,
          ts: tsMs,
          prevTs: trash.lastIncludedTs,
        };
      }
      if (trash.prefixBytes + trash.totalBytes + lineBytes.length > MAX_RAW_BYTES) {
        if (!splitTrashAtGap()) {
          trash.oversized = true;
          trash.parts = [];
          trash.totalBytes = 0;
          return;
        }
      }
      if (trash.prefixBytes + trash.totalBytes + lineBytes.length > MAX_RAW_BYTES) {
        trash.oversized = true;
        trash.parts = [];
        trash.totalBytes = 0;
        return;
      }
      trash.parts.push(lineBytes);
      trash.totalBytes += lineBytes.length;
      trash.lastIncludedEnd = lineEnd;
      trash.lastIncludedTs = tsMs > 0 ? tsMs : trash.lastIncludedTs;
      trash.lastLineTs = tsMs > 0 ? tsMs : trash.lastLineTs;
      if (isTrashDamageLine(line, ev)) trash.damageCount++;
      if (isCombatPulseEvent(ev) && tsMs > 0) lastCombatTs = tsMs;
    }

    function findActive(endId, endName) {
      if (endId.length > 0) {
        for (var i = 0; i < active.length; i++) {
          if (active[i].startId === endId) return i;
        }
        return -1;
      }
      if (endName.length > 0) {
        var found = -1;
        var matches = 0;
        for (var j = 0; j < active.length; j++) {
          if (active[j].boss === endName) { found = j; matches++; }
        }
        if (matches === 1) return found;
      }
      return -1;
    }

    function oldestActiveIndex() {
      var best = 0;
      for (var i = 1; i < active.length; i++) {
        if (active[i].startOffset < active[best].startOffset) best = i;
      }
      return best;
    }

    function startActive(line, lineStart, lineEnd) {
      var mapRaw = lastField(line).trim();
      var mapId = /^[0-9]+$/.test(mapRaw) ? Number(mapRaw) : 0;
      if (!Number.isSafeInteger(mapId) || mapId < 0) mapId = 0;
      var groupRaw = nthField(line, 4);
      var groupSize = groupRaw !== null && /^[0-9]+$/.test(groupRaw.trim()) ? Number(groupRaw.trim()) : 0;
      if (!Number.isSafeInteger(groupSize) || groupSize < 0) groupSize = 0;
      var prefix = buildPrefix(ctx, line);
      var encLine = ENC.encode(line + "\n");
      var p = {
        startOffset: lineStart,
        endOffset: lineEnd,
        lastEnd: lineEnd,
        startId: (nthField(line, 1) || "").trim(),
        zone: zoneName,
        boss: unquoteCsv(nthField(line, 2)),
        result: "",
        startMs: timestampMs(line),
        endMs: 0,
        durationMs: 0,
        hasEnd: false,
        complete: false,
        mapId: mapId,
        groupSize: groupSize,
        copy: "",
        prefix: prefix,
        startMsRaw: timestampMs(line),
        parts: [],
        totalBytes: 0,
        oversized: false,
        guidCounts: new Map(),
        skipRanges: [],
        left: false,
        lastGap: null,
        lastLineTs: timestampMs(line),
      };
      var prefixBytes = ENC.encode(prefix).length;
      if (prefixBytes + encLine.length > MAX_RAW_BYTES) {
        p.oversized = true;
      } else {
        p.parts.push(ENC.encode(prefix));
        p.parts.push(encLine);
        p.totalBytes = prefixBytes + encLine.length;
      }
      active.push(p);
    }

    function appendActiveLine(p, line, lineStart, lineEnd) {
      if (!p || p.oversized) return;
      var lb = ENC.encode(line + "\n");
      if (p.totalBytes + lb.length > MAX_RAW_BYTES) {
        p.oversized = true;
        p.parts = [];
        p.totalBytes = 0;
        return;
      }
      p.parts.push(lb);
      p.totalBytes += lb.length;
      p.lastEnd = lineEnd;
    }

    function appendLine(line, lineStart, lineEnd) {
      var ev = eventName(line) || "";
      var tsMs = timestampMs(line);
      var isZone = ev === "ZONE_CHANGE";

      if (ev === "ENCOUNTER_START") {
        finishTrash(lineStart, tsMs > 0 ? tsMs : (trash ? trash.lastIncludedTs : 0));
        var startId = (nthField(line, 1) || "").trim();
        var newStartMs = timestampMs(line);
        var restart = true;
        while (restart) {
          restart = false;
          var bestIdx = -1;
          var bestOff = 0;
          for (var ai = 0; ai < active.length; ai++) {
            var sameId = startId.length > 0 && active[ai].startId === startId;
            var stale = newStartMs > active[ai].startMs && newStartMs - active[ai].startMs > ENCOUNTER_STALE_MS;
            var qualifies = sameId || active[ai].left || stale;
            if (qualifies && (bestIdx < 0 || active[ai].startOffset < bestOff)) {
              bestIdx = ai;
              bestOff = active[ai].startOffset;
            }
          }
          if (bestIdx >= 0) {
            finishActive(bestIdx, lineStart);
            restart = true;
          }
        }
        if (active.length >= MAX_ACTIVE_ENCOUNTERS) {
          finishActive(oldestActiveIndex(), lineStart);
        }
        addSkipToOthers(-1, lineStart, lineEnd);
        startActive(line, lineStart, lineEnd);
        return;
      }

      if (isZone) {
        var mapRawZ = nthField(line, 1);
        var mapIdZ = mapRawZ !== null && /^[0-9]+$/.test(mapRawZ.trim()) ? Number(mapRawZ.trim()) : 0;
        var diffRaw = nthField(line, 3);
        var diffZ = diffRaw !== null && /^-?[0-9]+$/.test(diffRaw.trim()) ? Number(diffRaw.trim()) : 0;
        var zn = unquoteCsv(nthField(line, 2) || "");
        var insideZ = diffZ !== 0 && mapIdZ > 0;
        if (insideZ && active.length > 0) {
          var ai2 = 0;
          while (ai2 < active.length) {
            if (active[ai2].mapId > 0 && active[ai2].mapId !== mapIdZ) {
              finishActive(ai2, lineStart);
            } else {
              ai2++;
            }
          }
          if (active.length === 0) {
            if (!isUnknownZoneName(zn)) {
              observe(ctx, line, ev);
              if (zn.length > 0) zoneName = zn;
            }
            inside = true;
            insideMapId = mapIdZ;
            if (trash && trash.mapId > 0 && trash.mapId !== mapIdZ) finishTrash(trash.lastIncludedEnd, trash.lastIncludedTs);
            if (!trash) openTrash(lineStart, tsMs > 0 ? tsMs : timestampMs(line), mapIdZ, buildPrefix(ctx, line));
            appendTrashLine(line, lineStart, lineEnd, ev, tsMs);
            return;
          }
        }
        if (!insideZ) {
          for (var li = 0; li < active.length; li++) active[li].left = true;
        }
        if (active.length > 0) {
          for (var az = 0; az < active.length; az++) {
            if (!active[az].oversized) scanGuidLine(line, active[az].mapId || 0, active[az].guidCounts);
            appendActiveLine(active[az], line, lineStart, lineEnd);
            active[az].lastLineTs = tsMs;
          }
          if (!isUnknownZoneName(zn)) {
            observe(ctx, line, ev);
            if (zn.length > 0) zoneName = zn;
          }
          inside = insideZ;
          insideMapId = insideZ ? mapIdZ : 0;
          return;
        }
        // No active boss encounters: trash rules.
        if (insideZ) {
          if (!isUnknownZoneName(zn)) {
            observe(ctx, line, ev);
            if (zn.length > 0) zoneName = zn;
          }
          if (trash && trash.lastGap) trash.lastGap = null;
          if (trash && trash.mapId > 0 && trash.mapId !== mapIdZ) {
            var oldEndOff = trash.lastIncludedEnd;
            var oldEndTs = trash.lastIncludedTs;
            finishTrash(oldEndOff, oldEndTs);
          } else if (trash && trash.outsideSinceMs > 0 && tsMs > 0 && tsMs - trash.outsideSinceMs > TRASH_OUTSIDE_MS) {
            var oldEndOff2 = trash.lastIncludedEnd;
            var oldEndTs2 = trash.lastIncludedTs;
            finishTrash(oldEndOff2, oldEndTs2);
          }
          inside = true;
          insideMapId = mapIdZ;
          if (trash) trash.outsideSinceMs = 0;
          if (!trash) openTrash(lineStart, tsMs > 0 ? tsMs : timestampMs(line), mapIdZ, buildPrefix(ctx, line));
          appendTrashLine(line, lineStart, lineEnd, ev, tsMs);
          return;
        }
        // Leaving the instance does not end a stretch; outside lines are skipped.
        if (!isUnknownZoneName(zn)) {
          observe(ctx, line, ev);
          if (zn.length > 0) zoneName = zn;
        }
        inside = false;
        insideMapId = 0;
        if (trash) {
          if (!trash.outsideSinceMs) trash.outsideSinceMs = tsMs > 0 ? tsMs : 0;
          addSkip(trash, lineStart, lineEnd);
          trash.lastLineTs = tsMs > 0 ? tsMs : trash.lastLineTs;
        }
        return;
      }

      if (active.length > 0) {
        if (ev === "ENCOUNTER_END") {
          var endId = (nthField(line, 1) || "").trim();
          var endName = unquoteCsv(nthField(line, 2) || "");
          var idx = findActive(endId, endName);
          if (idx < 0) {
            addSkipToOthers(-1, lineStart, lineEnd);
            return;
          }
          addSkipToOthers(idx, lineStart, lineEnd);
          appendActiveLine(active[idx], line, lineStart, lineEnd);
          var successRaw = nthField(line, 5);
          var success = successRaw === null ? NaN : Number(successRaw.trim());
          if (!active[idx].hasEnd && Number.isFinite(success)) {
            var durRaw = nthField(line, 6);
            var dur = durRaw === null ? NaN : Number(durRaw.trim());
            if (!Number.isFinite(dur) || dur < 0) dur = 0;
            var eMs = timestampMs(line);
            if (dur === 0 && eMs > 0 && eMs >= active[idx].startMs) dur = eMs - active[idx].startMs;
            active[idx].hasEnd = true;
            active[idx].complete = true;
            active[idx].result = success !== 0 ? "kill" : "wipe";
            active[idx].durationMs = Math.floor(dur);
            active[idx].endMs = eMs > 0 ? eMs : active[idx].startMs + active[idx].durationMs;
          }
          var endedMapId = active[idx].mapId || insideMapId;
          var finishEnd = lineEnd;
          finishActive(idx, finishEnd);
          if (active.length === 0) {
            var boundaryTs = tsMs > 0 ? tsMs : timestampMs(line);
            var prefixAfter = buildPrefix(ctx, line);
            if (endedMapId > 0) inside = true;
            insideMapId = endedMapId || insideMapId;
            openTrash(finishEnd, boundaryTs, endedMapId, prefixAfter);
          }
          return;
        }
        for (var k = 0; k < active.length; k++) {
          if (!active[k].oversized) scanGuidLine(line, active[k].mapId || 0, active[k].guidCounts);
          appendActiveLine(active[k], line, lineStart, lineEnd);
          active[k].lastLineTs = tsMs;
        }
        observe(ctx, line, ev);
        return;
      }

      // No active encounters and not a zone line.
      if (trash) {
        if (!inside) {
          var lastEndOff = trash.lastIncludedEnd;
          var lastEndTs = trash.lastIncludedTs;
          if (trash.outsideSinceMs > 0 && tsMs > 0 && tsMs - trash.outsideSinceMs > TRASH_OUTSIDE_MS) {
            finishTrash(lastEndOff, lastEndTs);
          } else {
            addSkip(trash, lineStart, lineEnd);
            trash.lastLineTs = tsMs > 0 ? tsMs : trash.lastLineTs;
          }
        } else {
          appendTrashLine(line, lineStart, lineEnd, ev, tsMs);
        }
      }
      observe(ctx, line, ev);
    }

    function handleRawLine(bytes, lineStart, lineEnd, hasNewline) {
      var len = bytes.length;
      if (len > 0 && bytes[len - 1] === 13) len--;
      var lineBytes = len === bytes.length ? bytes : bytes.subarray(0, len);
      var line = DEC.decode(lineBytes);
      if (!fileHasNonEmpty && line.trim().length > 0) {
        fileHasNonEmpty = true;
        firstNonEmpty = line;
      }
      appendLine(line, lineStart, lineEnd);
      void hasNewline;
    }

    function push(chunk) {
      if (ended) throw new Error("cutter already finished");
      if (!chunk || chunk.length === 0) return;
      var data;
      var base;
      if (pending.length > 0) {
        data = new Uint8Array(pending.length + chunk.length);
        data.set(pending, 0);
        data.set(chunk, pending.length);
        base = fileOffset - pending.length;
      } else {
        data = chunk;
        base = fileOffset;
      }
      fileOffset += chunk.length;
      var start = 0;
      for (var i = 0; i < data.length; i++) {
        if (data[i] === 10) {
          var lineBytes = data.subarray(start, i);
          var lineStart = base + start;
          var lineEnd = base + i + 1;
          handleRawLine(lineBytes, lineStart, lineEnd, true);
          start = i + 1;
        }
      }
      pending = start < data.length ? data.slice(start) : new Uint8Array(0);
    }

    function finish() {
      if (ended) return;
      ended = true;
      if (pending.length > 0) {
        var lineStart = fileOffset - pending.length;
        handleRawLine(pending, lineStart, fileOffset, false);
        pending = new Uint8Array(0);
      }
      while (active.length > 0) {
        var idx = oldestActiveIndex();
        var lastEnd = active[idx].lastEnd || active[idx].lastOffset || fileOffset;
        finishActive(idx, lastEnd);
      }
      if (trash) {
        var tEndOff = trash.lastIncludedEnd > trash.startOffset ? trash.lastIncludedEnd : fileOffset;
        var tEndTs = trash.lastIncludedTs >= trash.startMs ? trash.lastIncludedTs : trash.startMs;
        finishTrash(tEndOff, tEndTs);
      }
    }

    return {
      push: push,
      finish: finish,
      firstNonEmpty: function () { return firstNonEmpty; },
      fileHasNonEmpty: function () { return fileHasNonEmpty; },
    };
  }

  // Rebuild helper-identical pull bytes from a file byte range and prefix.
  function normalizeSlice(sliceBytes) {
    var out = [];
    var total = 0;
    var start = 0;
    for (var i = 0; i < sliceBytes.length; i++) {
      if (sliceBytes[i] === 10) {
        var len = i - start;
        if (len > 0 && sliceBytes[i - 1] === 13) len--;
        var line = DEC.decode(sliceBytes.subarray(start, start + len));
        var enc = ENC.encode(line + "\n");
        out.push(enc);
        total += enc.length;
        start = i + 1;
      }
    }
    if (start < sliceBytes.length) {
      var rem = sliceBytes.subarray(start);
      if (rem.length > 0 && rem[rem.length - 1] === 13) rem = rem.subarray(0, rem.length - 1);
      var last = DEC.decode(rem);
      var lastEnc = ENC.encode(last + "\n");
      out.push(lastEnc);
      total += lastEnc.length;
    }
    return concatBytes(out, total);
  }

  function lineSkipped(ranges, start, end) {
    if (!Array.isArray(ranges)) return false;
    for (var i = 0; i < ranges.length; i++) {
      if (ranges[i].start <= start && ranges[i].end >= end) return true;
    }
    return false;
  }

  function normalizeSliceFiltered(sliceBytes, startOffset, skipRanges) {
    var out = [];
    var total = 0;
    var start = 0;
    for (var i = 0; i < sliceBytes.length; i++) {
      if (sliceBytes[i] === 10) {
        var len = i - start;
        var lineStart = (startOffset || 0) + start;
        var lineEnd = (startOffset || 0) + i + 1;
        if (!lineSkipped(skipRanges, lineStart, lineEnd)) {
          if (len > 0 && sliceBytes[i - 1] === 13) len--;
          var line = DEC.decode(sliceBytes.subarray(start, start + len));
          var enc = ENC.encode(line + "\n");
          out.push(enc);
          total += enc.length;
        }
        start = i + 1;
      }
    }
    if (start < sliceBytes.length) {
      var lineStart2 = (startOffset || 0) + start;
      var lineEnd2 = (startOffset || 0) + sliceBytes.length;
      if (!lineSkipped(skipRanges, lineStart2, lineEnd2)) {
        var rem = sliceBytes.subarray(start);
        if (rem.length > 0 && rem[rem.length - 1] === 13) rem = rem.subarray(0, rem.length - 1);
        var last = DEC.decode(rem);
        var lastEnc = ENC.encode(last + "\n");
        out.push(lastEnc);
        total += lastEnc.length;
      }
    }
    return concatBytes(out, total);
  }

  function buildRawPullBytes(prefix, sliceBytes, startOffset, skipRanges) {
    var pb = ENC.encode(prefix);
    var body = skipRanges && skipRanges.length > 0 ? normalizeSliceFiltered(sliceBytes, startOffset || 0, skipRanges) : normalizeSlice(sliceBytes);
    var out = new Uint8Array(pb.length + body.length);
    out.set(pb, 0);
    out.set(body, pb.length);
    return out;
  }

  function normalizeZone(zone) {
    return zone || "Unknown zone";
  }

  // Shared split rule with helper cutter.blood: map change, gap > maxGapMs,
  // copy change for non-raids, and copy change for raids (group size >= 10)
  // unless the pulled boss was not killed earlier in the current report.
  // Unknown copy never triggers the copy rule.
  function pullStartsNewReport(curMapId, curCopy, curKilled, prevEndMs, pMapId, pIsRaid, pCopy, pBoss, pStartMs, maxGapMs) {
    if (pMapId !== curMapId) return true;
    if (pStartMs > prevEndMs && pStartMs - prevEndMs > maxGapMs) return true;
    if (pCopy && pIsRaid && curKilled.indexOf(pBoss) !== -1) return true;
    if (pCopy && curCopy && pCopy !== curCopy) {
      if (pIsRaid) return false;
      return true;
    }
    return false;
  }

  function groupSessions(pulls, maxGapMs) {
    var sessions = [];
    var current = null;
    var prevEnd = 0;
    var curMapId = 0;
    var curCopy = "";
    var curKilled = [];
    for (var i = 0; i < pulls.length; i++) {
      var p = pulls[i];
      if (!p.complete || !p.result) continue;
      var same = false;
      if (current) {
        same = !pullStartsNewReport(
          curMapId,
          curCopy,
          curKilled,
          prevEnd,
          p.mapId || 0,
          (p.groupSize || 0) >= 10,
          p.copy || "",
          p.boss,
          p.startMs,
          maxGapMs
        );
      }
      if (!same) {
        current = {
          zone: p.zone,
          startMs: p.startMs,
          endMs: p.endMs || p.startMs + (p.durationMs || 0),
          bosses: [],
          kills: 0,
          wipes: 0,
          totalDurationMs: 0,
          totalBytes: 0,
          pulls: [],
          skipped: [],
        };
        sessions.push(current);
        curMapId = 0;
        curCopy = "";
        curKilled = [];
      }
      curMapId = p.mapId || 0;
      if (p.copy) curCopy = p.copy;
      if (p.result === "kill" && curKilled.indexOf(p.boss) === -1) curKilled.push(p.boss);
      if (current.bosses.indexOf(p.boss) === -1) current.bosses.push(p.boss);
      if (p.result === "kill") current.kills++;
      else if (p.result === "wipe") current.wipes++;
      current.totalDurationMs += p.durationMs || 0;
      current.totalBytes += p.size || 0;
      current.pulls.push(p);
      current.endMs = Math.max(current.endMs, p.endMs || p.startMs + (p.durationMs || 0));
      if (p.startMs > 0) current.startMs = current.startMs > 0 ? Math.min(current.startMs, p.startMs) : p.startMs;
      prevEnd = p.endMs || p.startMs + (p.durationMs || 0);
    }
    return sessions;
  }

  function assignTrashToSessions(sessions, trashes) {
    for (var si = 0; si < sessions.length; si++) sessions[si].trashes = [];
    if (!Array.isArray(trashes) || trashes.length === 0) return;
    var bySession = [];
    for (var ti = 0; ti < trashes.length; ti++) {
      var t = trashes[ti];
      var best = null;
      var bestScore = Infinity;
      var bestMapOk = false;
      for (var sj = 0; sj < sessions.length; sj++) {
        var s = sessions[sj];
        var mapOk = false;
        for (var pi = 0; pi < s.pulls.length; pi++) {
          if (t.mapId > 0 && s.pulls[pi].mapId === t.mapId) { mapOk = true; break; }
        }
        if (t.mapId > 0 && !mapOk && bestMapOk) continue;
        var sStart = s.startMs || 0;
        var sEnd = s.endMs || sStart;
        var dist = 0;
        if (t.endMs <= sStart) dist = sStart - t.endMs;
        else if (t.startMs >= sEnd) dist = t.startMs - sEnd;
        var score = dist;
        if (t.mapId > 0 && !mapOk) score += 1e12;
        if (score < bestScore) {
          bestScore = score;
          best = s;
          bestMapOk = mapOk;
        }
      }
      if (best) {
        best.trashes.push(t);
      }
    }
    for (var sk = 0; sk < sessions.length; sk++) {
      var tr = sessions[sk].trashes;
      tr.sort(function (a, b) { return a.startMs - b.startMs || a.number - b.number; });
      if (tr.length > 999) tr = tr.slice(0, 999);
      sessions[sk].trashes = tr;
      for (var n = 0; n < tr.length; n++) tr[n].n = n + 1;
    }
  }

  function isForeverFirstLine(line) {
    var trimmed = (line || "").replace(/^\s+/, "");
    if (!/^\s*\d{1,2}\/\d{1,2}\/\d{4}\s/.test(line || "")) return false;
    return trimmed.length > 0;
  }

  function looksLikeVanilla(line) {
    return /^\s*\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}/.test(line || "");
  }

  return {
    MAX_RAW_BYTES: MAX_RAW_BYTES,
    MAX_GZIP_BYTES: MAX_GZIP_BYTES,
    eventName: eventName,
    nthField: nthField,
    unquoteCsv: unquoteCsv,
    timestampPrefix: timestampPrefix,
    createContext: createContext,
    observe: observe,
    buildPrefix: buildPrefix,
    createCutter: createCutter,
    buildRawPullBytes: buildRawPullBytes,
    normalizeSlice: normalizeSlice,
    normalizeSliceFiltered: normalizeSliceFiltered,
    groupSessions: groupSessions,
    assignTrashToSessions: assignTrashToSessions,
    pullStartsNewReport: pullStartsNewReport,
    timestampMs: timestampMs,
    isForeverFirstLine: isForeverFirstLine,
    looksLikeVanilla: looksLikeVanilla,
  };
})();
`;
