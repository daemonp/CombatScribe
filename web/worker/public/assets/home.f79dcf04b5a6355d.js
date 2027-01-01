
var CslPullCut = (function () {
  "use strict";
  var MAX_RAW_BYTES = 33554432;
  var MAX_GZIP_BYTES = 8388608;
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


(function () {
  "use strict";
  var LIMITS = {"maxSessionGapMs":14400000,"maxRawMib":32,"maxGzipMib":8,"parserWorkerUrl":"/assets/parse_worker.dfaba9aac2ea032a.js","parserWasmUrl":"/assets/scribe_parser.327ab412c7fcef9a.wasm"};
  var MAX_GZIP = CslPullCut.MAX_GZIP_BYTES;
  var MAX_RAW = CslPullCut.MAX_RAW_BYTES;
  var RETRY_BASE_MS = 500;
  var RETRY_CAP_MS = 5000;
  var MAX_RETRIES = 5;

  var openUploadBtn = document.getElementById("open-upload");
  var closeUploadBtn = document.getElementById("close-upload");
  var uploadPanel = document.getElementById("upload-panel");
  var dropZone = document.getElementById("drop-zone");
  var pickFileBtn = document.getElementById("pick-file");
  var fileInput = document.getElementById("file-input");
  var closedEl = document.getElementById("upload-closed");
  var uploadStatusEl = document.getElementById("upload-status");
  var uploadErrorEl = document.getElementById("upload-error");
  var skipNotesEl = document.getElementById("skip-notes");
  var previewEl = document.getElementById("preview");
  var fileNameEl = document.getElementById("file-name");
  var previewSummaryEl = document.getElementById("preview-summary");
  var uploadSessionsEl = document.getElementById("upload-sessions");
  var startBtn = document.getElementById("start-upload");
  var cancelBtn = document.getElementById("cancel-upload");
  var resumeBtn = document.getElementById("resume-upload");
  var progressWrap = document.getElementById("progress-wrap");
  var progressEl = document.getElementById("upload-progress");
  var progressLabel = document.getElementById("progress-label");
  var shareLinksEl = document.getElementById("share-links");
  var shareListEl = document.getElementById("share-list");
  var sessionsLoading = document.getElementById("sessions-loading");
  var sessionsError = document.getElementById("sessions-error");
  var sessionsEmpty = document.getElementById("sessions-empty");
  var sessionsList = document.getElementById("sessions-list");
  var sessionsMoreWrap = document.getElementById("sessions-more-wrap");
  var sessionsMoreBtn = document.getElementById("sessions-more");
  var retrySessionsBtn = document.getElementById("retry-sessions");
  var sessionsSub = document.getElementById("sessions-sub");

  var state = {
    uploadsOpen: true,
    file: null,
    sessions: [],
    pulls: [],
    trashes: [],
    selected: {},
    busy: false,
    cancelled: false,
    upload: null,
    analyzing: false,
    uploadPanelOpen: false,
    cursor: null,
    loadingSessions: false,
    firstPageLoaded: false,
    totalShown: 0,
    serverNowBase: 0,
    serverNowPerf: 0,
    sessionById: {},
    sessionEls: {},
    placeholders: [],
    placeholderById: {},
    placeholderEls: {},
    rosterExpanded: {},
    quietInFlight: false,
    refreshTimer: null,
    refreshStopped: false,
    lastListChangeAt: 0
  };

  // ---------------------------------------------------------------------
  // Roster helpers (same validation as the Worker and helper)
  // ---------------------------------------------------------------------

  var ROSTER_CLASSES = {
    warrior: 1, paladin: 1, hunter: 1, rogue: 1, priest: 1,
    shaman: 1, mage: 1, warlock: 1, druid: 1
  };
  var ROSTER_NAME_RE = /^[\p{L}][\p{L}\p{M}\p{N}' -]*$/u;

  function validRosterName(name) {
    if (typeof name !== "string" || name.length === 0) return false;
    if (name !== name.trim()) return false;
    var count = 0;
    for (var ch of name) {
      count++;
      if (count > 32) return false;
    }
    try {
      if (new TextEncoder().encode(name).length > 64) return false;
    } catch (e) {
      return false;
    }
    return ROSTER_NAME_RE.test(name);
  }

  function normalizeRosterPairs(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length && out.length < 40; i++) {
      var e = raw[i];
      if (!Array.isArray(e) || e.length !== 2) continue;
      var name = e[0];
      var cls = typeof e[1] === "string" ? e[1].toLowerCase() : "";
      if (!validRosterName(name) || !ROSTER_CLASSES[cls] || seen[name]) continue;
      seen[name] = true;
      out.push([name, cls]);
    }
    out.sort(function (a, b) {
      if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      return 0;
    });
    return out;
  }

  function encodeRosterHeader(pairs) {
    if (!pairs || pairs.length === 0) return "";
    var text;
    try {
      text = encodeURIComponent(JSON.stringify(pairs));
    } catch (e) {
      return "";
    }
    return text.length > 8192 ? "" : text;
  }

  var rosterWorker = null;
  var rosterSeq = 0;
  var rosterJobs = {};

  function resetRosterWorker() {
    if (rosterWorker) {
      try { rosterWorker.terminate(); } catch (e) { /* ignore */ }
      rosterWorker = null;
    }
    for (var id in rosterJobs) {
      if (Object.prototype.hasOwnProperty.call(rosterJobs, id)) {
        var job = rosterJobs[id];
        delete rosterJobs[id];
        clearTimeout(job.timer);
        job.resolve([]);
      }
    }
  }

  function getRosterWorker() {
    if (rosterWorker) return rosterWorker;
    if (typeof Worker !== "function" || !LIMITS.parserWorkerUrl) return null;
    try {
      rosterWorker = new Worker(LIMITS.parserWorkerUrl);
    } catch (e) {
      rosterWorker = null;
      return null;
    }
    rosterWorker.onmessage = function (ev) {
      var msg = ev.data || {};
      if (msg.type !== "roster-result") return;
      var job = rosterJobs[msg.id];
      if (!job) return;
      delete rosterJobs[msg.id];
      clearTimeout(job.timer);
      if (msg.ok && Array.isArray(msg.data)) job.resolve(normalizeRosterPairs(msg.data));
      else job.resolve([]);
    };
    rosterWorker.onerror = function () {
      resetRosterWorker();
    };
    return rosterWorker;
  }

  function rosterFromRaw(raw) {
    return new Promise(function (resolve) {
      var w = getRosterWorker();
      if (!w) { resolve([]); return; }
      var id = ++rosterSeq;
      var timer = setTimeout(function () {
        if (rosterJobs[id]) {
          delete rosterJobs[id];
          resolve([]);
        }
      }, 15000);
      rosterJobs[id] = { resolve: resolve, timer: timer };
      var copy;
      try { copy = raw.slice(); } catch (e) { copy = raw; }
      try {
        w.postMessage({
          type: "roster",
          id: id,
          wasmUrl: LIMITS.parserWasmUrl,
          maxRawBytes: LIMITS.maxRawMib * 1024 * 1024,
          raw: copy
        });
      } catch (e) {
        delete rosterJobs[id];
        clearTimeout(timer);
        resolve([]);
      }
    });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function show(node, visible) {
    node.hidden = !visible;
  }

  function setUploadStatus(text, busy) {
    uploadStatusEl.textContent = text || "";
    uploadStatusEl.className = busy ? "upload-status busy" : "upload-status";
  }

  function setUploadError(text) {
    if (!text) {
      uploadErrorEl.textContent = "";
      show(uploadErrorEl, false);
      return;
    }
    uploadErrorEl.textContent = text;
    show(uploadErrorEl, true);
  }

  function setSkipNotes(notes) {
    clear(skipNotesEl);
    if (!notes || notes.length === 0) {
      show(skipNotesEl, false);
      return;
    }
    var title = el("strong", "", "Skipped pulls: ");
    skipNotesEl.appendChild(title);
    for (var i = 0; i < notes.length; i++) {
      if (i > 0) skipNotesEl.appendChild(document.createTextNode(" "));
      var span = el("span", "", notes[i]);
      skipNotesEl.appendChild(span);
      if (i < notes.length - 1) skipNotesEl.appendChild(document.createTextNode(" "));
    }
    show(skipNotesEl, true);
  }

  function fmtDuration(ms) {
    var total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + "h " + String(m).padStart(2, "0") + "m";
    return m + ":" + String(s).padStart(2, "0");
  }

  function fmtSize(bytes) {
    var n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
  }

  // Log timestamps are wall-clock components with no timezone. The server
  // encodes them as UTC components; format with timeZone UTC so every viewer
  // sees the exact time written in the log.
  function fmtDate(ms) {
    var d = new Date(Number(ms) || 0);
    if (!isFinite(d.getTime())) return "Unknown date";
    try {
      return d.toLocaleString(undefined, {
        timeZone: "UTC",
        year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
      });
    } catch (e) {
      return d.toISOString().slice(0, 16).replace("T", " ");
    }
  }

  function randomHex(byteCount) {
    var bytes = new Uint8Array(byteCount);
    crypto.getRandomValues(bytes);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  }

  function bytesToHex(buf) {
    var bytes = new Uint8Array(buf);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  }

  async function sha256HexBytes(bytes) {
    var digest = await crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(digest);
  }

  function saveEditKey(raidId, key) {
    try {
      localStorage.setItem("csl-edit-key:" + raidId, key);
    } catch (e) {
      // localStorage may be unavailable; upload still works while page is open
    }
  }

  // ---------------------------------------------------------------------
  // Session list
  // ---------------------------------------------------------------------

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

  function sessionIsLive(s) {
    if (!s) return false;
    if (s.liveBlocked) return false;
    if (s.presence) return true;
    if (typeof s.heartbeatAt !== "number" || !isFinite(s.heartbeatAt) || s.heartbeatAt <= 0) return false;
    if (s.heartbeatEnded) return false;
    var diff = serverNow() - s.heartbeatAt;
    return diff >= -5000 && diff <= 180000;
  }

  function fmtAgo(ms) {
    var sec = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
    if (sec < 60) return "just now";
    var min = Math.floor(sec / 60);
    if (min < 60) return min + " min ago";
    var hours = Math.floor(min / 60);
    var rem = min % 60;
    if (hours < 24) return hours + "h" + (rem > 0 ? " " + rem + "m" : "") + " ago";
    return Math.floor(hours / 24) + "d ago";
  }

  function cardStableKey(s) {
    var rosterKey = [];
    if (Array.isArray(s.roster)) {
      for (var i = 0; i < s.roster.length; i++) {
        var p = s.roster[i];
        rosterKey.push([p && p.name, p && p.class]);
      }
    }
    var presenceKey = s.presence
      ? [s.presence.state, s.presence.boss, s.presence.startedAt, s.presence.encounterId]
      : null;
    return JSON.stringify([
      s.raidId, s.zone, s.startMs, s.lastBossEndMs, s.bosses, s.bossResults,
      s.kills, s.wipes, s.totalFightMs, s.fingerprint, rosterKey, presenceKey
    ]);
  }

  function bossLine(s) {
    var wrap = el("div", "session-bosses");
    var items = Array.isArray(s.bossResults) && s.bossResults.length > 0 ? s.bossResults : null;
    if (!items) {
      wrap.textContent = s.bosses && s.bosses.length > 0 ? s.bosses.join(", ") : "Unknown boss";
      return wrap;
    }
    for (var i = 0; i < items.length; i++) {
      var b = items[i] || {};
      if (i > 0) wrap.appendChild(document.createTextNode(" "));
      var chip = el("span", "boss-chip");
      chip.appendChild(el("span", "boss-name", b.name || "Unknown boss"));
      var kills = Number(b.kills) || 0;
      var wipes = Number(b.wipes) || 0;
      if (kills > 0 || wipes > 0) {
        var res = el("span", "boss-result");
        var parts = [];
        if (kills > 0) parts.push(kills + (kills === 1 ? " kill" : " kills"));
        if (wipes > 0) parts.push(wipes + (wipes === 1 ? " wipe" : " wipes"));
        res.textContent = parts.join(", ");
        if (wipes > 0 && kills === 0) res.className += " wipe";
        else if (kills > 0 && wipes === 0) res.className += " kill";
        chip.appendChild(document.createTextNode(" "));
        chip.appendChild(res);
      }
      wrap.appendChild(chip);
    }
    return wrap;
  }

  function addRosterChip(parent, p) {
    if (!p || typeof p.name !== "string" || !ROSTER_CLASSES[p.class] || !validRosterName(p.name)) return;
    var chip = el("span", "roster-player cls-" + p.class);
    var img = document.createElement("img");
    img.className = "class-icon roster-icon";
    img.alt = "";
    img.src = "/assets/class-icons/" + p.class + ".png";
    img.width = 14;
    img.height = 14;
    chip.appendChild(img);
    chip.appendChild(el("span", "roster-name", p.name));
    parent.appendChild(chip);
  }

  function buildRoster(s, rosterKey) {
    if (!Array.isArray(s.roster) || s.roster.length === 0) return null;
    var key = rosterKey || s.raidId;
    var valid = [];
    for (var i = 0; i < s.roster.length; i++) {
      var p = s.roster[i];
      if (p && typeof p.name === "string" && ROSTER_CLASSES[p.class] && validRosterName(p.name)) valid.push(p);
    }
    if (valid.length === 0) return null;
    var box = el("div", "session-roster");
    box.appendChild(el("div", "session-roster-head", valid.length + (valid.length === 1 ? " player" : " players")));
    var list = el("div", "roster-list");
    var firstCount = Math.min(10, valid.length);
    for (var fi = 0; fi < firstCount; fi++) addRosterChip(list, valid[fi]);
    if (valid.length > firstCount) {
      var extra = valid.slice(firstCount);
      var expanded = !!state.rosterExpanded[key];
      var extraWrap = el("span", "roster-extra");
      extraWrap.id = "roster-extra-" + key;
      extraWrap.hidden = !expanded;
      for (var ei = 0; ei < extra.length; ei++) addRosterChip(extraWrap, extra[ei]);
      list.appendChild(extraWrap);
      var moreCount = extra.length;
      var btn = el("button", "roster-toggle", expanded ? "Show fewer" : "+" + moreCount + " more");
      btn.type = "button";
      btn.setAttribute("aria-expanded", expanded ? "true" : "false");
      btn.setAttribute("aria-controls", extraWrap.id);
      btn.setAttribute("aria-label", expanded ? "Show fewer players" : "Show " + moreCount + " more players");
      btn.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        var now = !state.rosterExpanded[key];
        state.rosterExpanded[key] = now;
        extraWrap.hidden = !now;
        btn.setAttribute("aria-expanded", now ? "true" : "false");
        btn.textContent = now ? "Show fewer" : "+" + moreCount + " more";
        btn.setAttribute("aria-label", now ? "Show fewer players" : "Show " + moreCount + " more players");
      });
      list.appendChild(btn);
    }
    box.appendChild(list);
    return box;
  }

  function fmtFightTimer(ms) {
    var total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
    return m + ":" + String(s).padStart(2, "0");
  }

  function buildLiveStatus(p, hasZone, attached) {
    if (!p || !p.state) return null;
    var wrap = el("div", "session-live-status");
    if (p.state === "fighting") {
      var boss = typeof p.boss === "string" && p.boss.length > 0 ? p.boss : "boss";
      wrap.appendChild(document.createTextNode((hasZone ? "" : "live, ") + "fighting "));
      wrap.appendChild(el("span", "live-fight-name", boss));
      wrap.appendChild(document.createTextNode(" "));
      var started = Number(p.startedAt);
      if (isFinite(started) && started > 0) {
        var timer = el("span", "live-fight-timer", fmtFightTimer(serverNow() - started));
        timer.setAttribute("aria-hidden", "true");
        timer.dataset.startedAt = String(started);
        wrap.appendChild(timer);
      }
      return wrap;
    }
    if (p.state === "waiting_next" || (attached && p.state === "waiting")) {
      wrap.textContent = hasZone ? "waiting for next boss" : "live, waiting for next boss";
      return wrap;
    }
    wrap.textContent = hasZone ? "waiting for first boss" : "live, waiting for first boss";
    return wrap;
  }

  function tickTimers() {
    var timers = document.querySelectorAll(".live-fight-timer");
    for (var i = 0; i < timers.length; i++) {
      var node = timers[i];
      var started = Number(node.dataset.startedAt);
      if (!isFinite(started) || started <= 0) continue;
      var text = fmtFightTimer(serverNow() - started);
      if (node.textContent !== text) node.textContent = text;
    }
  }

  function presencePlaceholderKey(p) {
    var rosterKey = [];
    if (Array.isArray(p.roster)) {
      for (var i = 0; i < p.roster.length; i++) {
        var e = p.roster[i];
        rosterKey.push([e && e.name, e && e.class]);
      }
    }
    return JSON.stringify([
      p.zone, p.mapId, p.state, p.boss, p.startedAt, rosterKey
    ]);
  }

  function buildPlaceholderCard(li, p) {
    clear(li);
    li.className = "session-item session-placeholder-item";
    li.dataset.presenceId = p.presenceId;
    var wrap = el("div", "session-card-wrap is-live session-placeholder-wrap");
    var card = el("div", "session-card session-placeholder-card");
    var top = el("div", "session-top");
    var titleWrap = el("div", "session-title-wrap");
    var liveBadge = el("span", "live-badge");
    liveBadge.appendChild(el("span", "live-dot"));
    liveBadge.appendChild(document.createTextNode("LIVE"));
    titleWrap.appendChild(liveBadge);
    var hasZone = typeof p.zone === "string" && p.zone.length > 0;
    if (hasZone) titleWrap.appendChild(el("span", "session-zone", p.zone));
    top.appendChild(titleWrap);
    card.appendChild(top);
    var status = buildLiveStatus(p, hasZone);
    if (status) card.appendChild(status);
    wrap.appendChild(card);
    var rosterEl = buildRoster({ raidId: p.presenceId, roster: p.roster }, p.presenceId);
    if (rosterEl) wrap.appendChild(rosterEl);
    li.appendChild(wrap);
    li._stableKey = presencePlaceholderKey(p);
  }

  function updateLiveUi(li, s, live) {
    var refs = li._refs;
    if (!refs) return;
    refs.liveBadge.hidden = !live;
    refs.liveLast.hidden = !live;
    if (live) {
      refs.wrap.className = "session-card-wrap is-live";
      refs.liveLast.textContent = "last boss " + fmtAgo(serverNow() - Number(s.lastBossEndMs || s.startMs));
    } else {
      refs.wrap.className = "session-card-wrap";
    }
  }

  function buildSessionCard(s, li) {
    clear(li);
    var live = sessionIsLive(s);
    var wrap = el("div", "session-card-wrap" + (live ? " is-live" : ""));
    var card = el("a", "session-card");
    card.href = "/r/" + s.raidId;
    var top = el("div", "session-top");
    var titleWrap = el("div", "session-title-wrap");
    var liveBadge = el("span", "live-badge");
    liveBadge.hidden = !live;
    liveBadge.appendChild(el("span", "live-dot"));
    liveBadge.appendChild(document.createTextNode("LIVE"));
    titleWrap.appendChild(liveBadge);
    titleWrap.appendChild(el("span", "session-zone", s.zone || "Unknown zone"));
    var date = el("span", "session-date", fmtDate(s.startMs));
    top.appendChild(titleWrap);
    top.appendChild(date);
    card.appendChild(top);
    if (s.presence) {
      var presenceStatus = buildLiveStatus(s.presence, true, true);
      if (presenceStatus) card.appendChild(presenceStatus);
    }
    card.appendChild(bossLine(s));

    var meta = el("div", "session-meta");
    meta.appendChild(el("span", s.kills > 0 ? "kill" : "kill zero", (s.kills || 0) + (s.kills === 1 ? " kill" : " kills")));
    meta.appendChild(el("span", s.wipes > 0 ? "wipe" : "wipe zero", (s.wipes || 0) + (s.wipes === 1 ? " wipe" : " wipes")));
    meta.appendChild(el("span", "", "Fight time " + fmtDuration(s.totalFightMs)));
    var liveLast = el("span", "live-last");
    liveLast.hidden = !live;
    meta.appendChild(liveLast);
    meta.appendChild(el("span", "session-open", "Open report"));
    card.appendChild(meta);
    wrap.appendChild(card);
    var rosterEl = buildRoster(s);
    if (rosterEl) wrap.appendChild(rosterEl);
    li.appendChild(wrap);
    li._refs = { wrap: wrap, liveBadge: liveBadge, liveLast: liveLast };
    li._stableKey = cardStableKey(s);
    updateLiveUi(li, s, live);
  }

  function renderSessionIntoLi(s, li) {
    var key = cardStableKey(s);
    if (li._stableKey === key && li._refs) {
      updateLiveUi(li, s, sessionIsLive(s));
      return;
    }
    var active = document.activeElement;
    var focusKind = "";
    if (active && li.contains(active)) {
      if (active.classList && active.classList.contains("roster-toggle")) focusKind = "toggle";
      else if (active.classList && active.classList.contains("session-card")) focusKind = "link";
    }
    buildSessionCard(s, li);
    if (focusKind) {
      var target = focusKind === "toggle" ? li.querySelector(".roster-toggle") : li.querySelector("a.session-card");
      if (target) {
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      }
    }
  }

  function setSessionsError(on) {
    show(sessionsError, on);
    if (on) {
      show(sessionsLoading, false);
      show(sessionsEmpty, false);
    }
  }

  function sortSessionList() {
    state.sessions.sort(function (a, b) {
      var la = sessionIsLive(a) ? 0 : 1;
      var lb = sessionIsLive(b) ? 0 : 1;
      if (la !== lb) return la - lb;
      var sa = Number(a.startMs) || 0;
      var sb = Number(b.startMs) || 0;
      if (sa !== sb) return sb - sa;
      return String(a.raidId).localeCompare(String(b.raidId));
    });
  }

  function captureSessionFocus() {
    var active = document.activeElement;
    if (!active || !active.closest) return null;
    var li = active.closest("#sessions-list .session-item");
    if (!li || !li.dataset.raidId) return null;
    var kind = "";
    if (active.classList && active.classList.contains("roster-toggle")) kind = "toggle";
    else if (active.classList && active.classList.contains("session-card")) kind = "link";
    if (!kind) return null;
    return { raidId: li.dataset.raidId, kind: kind };
  }

  function restoreSessionFocus(info) {
    if (!info) return;
    var li = state.sessionEls[info.raidId];
    if (!li) return;
    var target = info.kind === "toggle" ? li.querySelector(".roster-toggle") : li.querySelector("a.session-card");
    if (target) {
      try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
    }
  }

  function anySessionLive() {
    if (state.placeholders.length > 0) return true;
    for (var i = 0; i < state.sessions.length; i++) {
      if (sessionIsLive(state.sessions[i])) return true;
    }
    return false;
  }

  function sessionChangeKey(s) {
    return JSON.stringify([
      s.raidId, s.zone, s.startMs, s.lastBossEndMs, s.bosses, s.bossResults,
      s.kills, s.wipes, s.totalFightMs, s.fingerprint, s.roster,
      s.heartbeatEnded, sessionIsLive(s), !!s.liveBlocked,
      s.presence ? [s.presence.state, s.presence.boss, s.presence.startedAt, s.presence.encounterId] : null
    ]);
  }

  function updateSessionsSub() {
    var liveCount = state.placeholders.length;
    for (var i = 0; i < state.sessions.length; i++) {
      if (sessionIsLive(state.sessions[i])) liveCount++;
    }
    var sub;
    if (state.refreshStopped) sub = "Paused after 30 min without changes";
    else sub = liveCount > 0 ? "Live first" : "Newest first";
    if (state.totalShown > 0) sub += " · " + state.totalShown + " shown";
    sessionsSub.textContent = sub;
  }

  function mergeSessions(sessions, placeholders, reset) {
    var focusInfo = reset ? null : captureSessionFocus();
    var changed = false;
    if (reset) {
      clear(sessionsList);
      state.sessions = [];
      state.sessionById = {};
      state.sessionEls = {};
      state.placeholders = [];
      state.placeholderById = {};
      state.placeholderEls = {};
      state.totalShown = 0;
      changed = true;
    }
    for (var i = 0; i < sessions.length; i++) {
      var incoming = sessions[i];
      if (!incoming || typeof incoming.raidId !== "string") continue;
      var existing = state.sessionById[incoming.raidId];
      if (existing) {
        var before = sessionChangeKey(existing);
        for (var k in incoming) {
          if (Object.prototype.hasOwnProperty.call(incoming, k)) existing[k] = incoming[k];
        }
        if (before !== sessionChangeKey(existing)) changed = true;
      } else {
        state.sessions.push(incoming);
        state.sessionById[incoming.raidId] = incoming;
        state.totalShown++;
        changed = true;
      }
    }
    var incomingPlaceholders = Array.isArray(placeholders) ? placeholders : [];
    var nextPlaceholders = [];
    var nextPlaceholderById = {};
    var seenIds = {};
    for (var pi = 0; pi < incomingPlaceholders.length; pi++) {
      var ph = incomingPlaceholders[pi];
      if (!ph || typeof ph.presenceId !== "string" || ph.presenceId.length === 0) continue;
      if (seenIds[ph.presenceId]) continue;
      seenIds[ph.presenceId] = true;
      nextPlaceholders.push(ph);
      nextPlaceholderById[ph.presenceId] = ph;
      var oldPh = state.placeholderById[ph.presenceId];
      if (!oldPh || presencePlaceholderKey(oldPh) !== presencePlaceholderKey(ph)) changed = true;
    }
    var oldIds = Object.keys(state.placeholderEls);
    for (var oi = 0; oi < oldIds.length; oi++) {
      if (!seenIds[oldIds[oi]] && state.placeholderEls[oldIds[oi]]) {
        var oldEl = state.placeholderEls[oldIds[oi]];
        if (oldEl.parentNode) oldEl.parentNode.removeChild(oldEl);
        delete state.placeholderEls[oldIds[oi]];
        changed = true;
      }
    }
    state.placeholders = nextPlaceholders;
    state.placeholderById = nextPlaceholderById;

    for (var phIndex = 0; phIndex < state.placeholders.length; phIndex++) {
      var pdata = state.placeholders[phIndex];
      var pli = state.placeholderEls[pdata.presenceId];
      if (!pli) {
        pli = el("li", "session-item session-placeholder-item");
        state.placeholderEls[pdata.presenceId] = pli;
      }
      var pkey = presencePlaceholderKey(pdata);
      if (pli._stableKey !== pkey) buildPlaceholderCard(pli, pdata);
    }

    if (changed) state.lastListChangeAt = Date.now();
    sortSessionList();
    for (var si = 0; si < state.sessions.length; si++) {
      var s = state.sessions[si];
      var li = state.sessionEls[s.raidId];
      if (!li) {
        li = el("li", "session-item");
        li.dataset.raidId = s.raidId;
        state.sessionEls[s.raidId] = li;
      }
      renderSessionIntoLi(s, li);
    }
    var order = [];
    for (var pj = 0; pj < state.placeholders.length; pj++) {
      order.push(state.placeholderEls[state.placeholders[pj].presenceId]);
    }
    for (var sk = 0; sk < state.sessions.length; sk++) {
      order.push(state.sessionEls[state.sessions[sk].raidId]);
    }
    for (var di = 0; di < order.length; di++) {
      var desired = order[di];
      var current = sessionsList.children[di] || null;
      if (current !== desired) sessionsList.insertBefore(desired, current);
    }
    restoreSessionFocus(focusInfo);
    updateSessionsSub();
    tickTimers();
    return changed;
  }

  function scheduleQuietRefresh() {
    if (state.refreshTimer !== null) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (state.refreshStopped || document.hidden) return;
    var delay = anySessionLive() ? 30000 : 60000;
    state.refreshTimer = setTimeout(function () {
      state.refreshTimer = null;
      if (!document.hidden) quietRefresh(false);
    }, delay);
  }

  async function quietRefresh(fresh) {
    if (state.quietInFlight || !state.firstPageLoaded || state.loadingSessions) return;
    if (document.hidden) return;
    state.quietInFlight = true;
    try {
      var url = "/api/sessions";
      if (fresh) url += "?fresh=" + Date.now();
      var res = await fetch(url);
      if (!res.ok) return;
      var body = await res.json();
      applyServerNow(body.now);
      var sessions = Array.isArray(body.sessions) ? body.sessions : [];
      var placeholders = Array.isArray(body.placeholders) ? body.placeholders : [];
      mergeSessions(sessions, placeholders, false);
      if (!anySessionLive() && Date.now() - state.lastListChangeAt >= 30 * 60 * 1000) {
        state.refreshStopped = true;
      }
      updateSessionsSub();
      show(sessionsLoading, false);
      show(sessionsError, false);
    } catch (e) {
      // quiet background refresh failures leave the current list alone
    } finally {
      state.quietInFlight = false;
      scheduleQuietRefresh();
    }
  }

  function resumeQuietRefresh() {
    if (document.hidden) return;
    if (state.refreshTimer !== null) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.refreshStopped = false;
    state.lastListChangeAt = Date.now();
    updateSessionsSub();
    if (!state.firstPageLoaded || state.loadingSessions) return;
    if (!state.quietInFlight) quietRefresh(true);
  }

  async function loadSessions(reset, fresh) {
    if (state.loadingSessions) return;
    state.loadingSessions = true;
    if (reset) {
      state.cursor = null;
      clear(sessionsList);
      state.sessions = [];
      state.sessionById = {};
      state.sessionEls = {};
      state.placeholders = [];
      state.placeholderById = {};
      state.placeholderEls = {};
      state.totalShown = 0;
      state.refreshStopped = false;
      if (state.refreshTimer !== null) {
        clearTimeout(state.refreshTimer);
        state.refreshTimer = null;
      }
      show(sessionsEmpty, false);
      show(sessionsMoreWrap, false);
      show(sessionsLoading, true);
      sessionsLoading.textContent = "Loading sessions...";
    }
    setSessionsError(false);
    try {
      var url = "/api/sessions";
      var params = [];
      if (!reset && state.cursor) params.push("cursor=" + encodeURIComponent(state.cursor));
      if (fresh) params.push("fresh=" + Date.now());
      if (params.length > 0) url += "?" + params.join("&");
      var res = await fetch(url);
      if (!res.ok) throw new Error("HTTP " + res.status);
      var body = await res.json();
      applyServerNow(body.now);
      var sessions = Array.isArray(body.sessions) ? body.sessions : [];
      var placeholders = Array.isArray(body.placeholders) ? body.placeholders : [];
      mergeSessions(sessions, placeholders, reset);
      if (reset) {
        state.lastListChangeAt = Date.now();
        updateSessionsSub();
      }
      state.cursor = typeof body.nextCursor === "string" && body.nextCursor.length > 0 ? body.nextCursor : null;
      show(sessionsLoading, false);
      show(sessionsEmpty, reset && state.totalShown === 0 && state.placeholders.length === 0);
      show(sessionsMoreWrap, !!state.cursor);
      sessionsMoreBtn.disabled = false;
      sessionsMoreBtn.textContent = "Load more sessions";
      state.firstPageLoaded = true;
      scheduleQuietRefresh();
    } catch (err) {
      show(sessionsLoading, false);
      setSessionsError(true);
    } finally {
      state.loadingSessions = false;
    }
  }

  // ---------------------------------------------------------------------
  // File analysis
  // ---------------------------------------------------------------------

  function resetUploadState() {
    state.file = null;
    state.sessions = [];
    state.pulls = [];
    state.trashes = [];
    state.selected = {};
    state.upload = null;
    state.cancelled = false;
    state.busy = false;
    clear(uploadSessionsEl);
    clear(shareListEl);
    clear(skipNotesEl);
    show(skipNotesEl, false);
    show(previewEl, false);
    show(shareLinksEl, false);
    show(progressWrap, false);
    show(cancelBtn, false);
    show(resumeBtn, false);
    startBtn.disabled = false;
    setUploadStatus("", false);
    setUploadError("");
  }

  function expandUploadPanel(open) {
    state.uploadPanelOpen = !!open;
    show(uploadPanel, !!open);
    openUploadBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function setDropDisabled(disabled) {
    if (disabled) dropZone.className = "drop-zone disabled";
    else dropZone.className = "drop-zone";
    dropZone.setAttribute("aria-disabled", disabled ? "true" : "false");
    pickFileBtn.disabled = disabled;
    fileInput.disabled = disabled;
  }

  async function readPullBytes(file, p) {
    var ab = await file.slice(p.startOffset, p.endOffset).arrayBuffer();
    return CslPullCut.buildRawPullBytes(p.prefix, new Uint8Array(ab), p.startOffset || 0, p.skipRanges || []);
  }

  async function readTrashBytes(file, t) {
    var ab = await file.slice(t.startOffset, t.endOffset).arrayBuffer();
    return CslPullCut.buildRawPullBytes(t.prefix, new Uint8Array(ab), t.startOffset || 0, t.skipRanges || []);
  }

  async function gzipBytes(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
    var ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  function addSkipNote(notes, p, message) {
    var boss = p && p.boss ? " (" + p.boss + ")" : "";
    notes.push("pull " + (p && p.number ? p.number : "?") + boss + ": " + message);
  }

  async function analyzeFile(file) {
    resetUploadState();
    if (!state.uploadsOpen) {
      setUploadError("Public uploads are currently closed.");
      return;
    }
    expandUploadPanel(true);
    if (!file.name.toLowerCase().endsWith(".txt")) {
      setUploadError("Only .txt combat log files are accepted.");
      return;
    }
    state.file = file;
    state.analyzing = true;
    fileNameEl.textContent = file.name;
    setUploadStatus("Reading " + file.name + " (" + fmtSize(file.size) + ") as a stream...", true);
    var pulls = [];
    var trashes = [];
    var oversizedNotes = [];
    var cutter = CslPullCut.createCutter({
      onPull: function (p) {
        var meta = {
          number: p.number,
          boss: p.boss,
          result: p.result,
          startMs: p.startMs,
          endMs: p.endMs,
          durationMs: p.durationMs,
          zone: p.zone,
          complete: p.complete,
          mapId: p.mapId,
          groupSize: p.groupSize,
          copy: p.copy,
          prefix: p.prefix,
          startOffset: p.startOffset,
          endOffset: p.endOffset,
          skipRanges: p.skipRanges || [],
          size: p.size
        };
        pulls.push(meta);
        p.bytes = null;
      },
      onOversized: function (p) {
        addSkipNote(oversizedNotes, p, "larger than the " + LIMITS.maxRawMib + " MiB raw limit, skipped");
      },
      onTrash: function (t) {
        trashes.push({
          number: t.number,
          startMs: t.startMs,
          endMs: t.endMs,
          mapId: t.mapId,
          zone: t.zone,
          prefix: t.prefix,
          startOffset: t.startOffset,
          endOffset: t.endOffset,
          skipRanges: t.skipRanges || [],
          size: t.size
        });
        t.bytes = null;
      },
      onTrashOversized: function (t) {
        oversizedNotes.push("trash stretch " + (t && t.number ? "after " + t.number : "") + ": larger than the " + LIMITS.maxRawMib + " MiB raw limit, skipped");
      }
    });
    try {
      var reader = file.stream().getReader();
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        cutter.push(chunk.value);
      }
      cutter.finish();
    } catch (err) {
      state.analyzing = false;
      setUploadStatus("", false);
      setUploadError("Could not read this file.");
      return;
    }
    state.analyzing = false;
    var firstLine = cutter.firstNonEmpty();
    if (!CslPullCut.isForeverFirstLine(firstLine)) {
      if (CslPullCut.looksLikeVanilla(firstLine)) {
        setUploadError("This looks like a Turtle WoW / vanilla combat log. Only WoW: Forever logs are supported.");
      } else {
        setUploadError("This is not a WoW: Forever combat log.");
      }
      setUploadStatus("", false);
      return;
    }
    var sessions = CslPullCut.groupSessions(pulls, LIMITS.maxSessionGapMs);
    CslPullCut.assignTrashToSessions(sessions, trashes);
    setSkipNotes(oversizedNotes);
    state.pulls = pulls;
    state.trashes = trashes;
    if (sessions.length === 0) {
      setUploadStatus("", false);
      setUploadError("No boss pulls found. Only pulls with ENCOUNTER_START and ENCOUNTER_END are uploaded.");
      return;
    }
    state.sessions = sessions;
    state.selected = {};
    var totalPulls = 0;
    var totalBytes = 0;
    for (var i = 0; i < sessions.length; i++) {
      state.selected[i] = true;
      totalPulls += sessions[i].pulls.length;
      totalBytes += sessions[i].totalBytes;
    }
    previewSummaryEl.textContent = sessions.length + (sessions.length === 1 ? " session" : " sessions") +
      ", " + totalPulls + (totalPulls === 1 ? " pull" : " pulls") + ", " + fmtSize(totalBytes);
    renderUploadPreview();
    show(previewEl, true);
    setUploadStatus("Found " + sessions.length + (sessions.length === 1 ? " session" : " sessions") + ". Review and upload.", false);
    await checkDuplicates();
  }

  function renderUploadPreview() {
    clear(uploadSessionsEl);
    for (var i = 0; i < state.sessions.length; i++) {
      (function (index) {
        var s = state.sessions[index];
        var li = el("li", "upload-session");
        var label = el("label");
        var cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !!state.selected[index];
        cb.setAttribute("aria-label", "Upload " + (s.zone || "Unknown zone") + " session");
        cb.addEventListener("change", function () {
          state.selected[index] = cb.checked;
          updateStartButton();
        });
        s._checkbox = cb;
        label.appendChild(cb);
        var main = el("span", "upload-session-main");
        var title = el("span", "upload-session-title", (s.zone || "Unknown zone") + " · " + fmtDate(s.startMs));
        main.appendChild(title);
        var meta = el("span", "upload-session-meta");
        meta.appendChild(el("span", s.kills > 0 ? "kill" : "kill zero", s.kills + (s.kills === 1 ? " kill" : " kills")));
        meta.appendChild(el("span", s.wipes > 0 ? "wipe" : "wipe zero", s.wipes + (s.wipes === 1 ? " wipe" : " wipes")));
        meta.appendChild(el("span", "", fmtDuration(s.totalDurationMs) + " fight time"));
        meta.appendChild(el("span", "", s.pulls.length + (s.pulls.length === 1 ? " pull" : " pulls")));
        if (s.trashes && s.trashes.length > 0) {
          meta.appendChild(el("span", "", s.trashes.length + (s.trashes.length === 1 ? " trash stretch" : " trash stretches")));
        }
        meta.appendChild(el("span", "", fmtSize(s.totalBytes)));
        main.appendChild(meta);
        main.appendChild(el("span", "upload-session-bosses", s.bosses.join(", ")));
        label.appendChild(main);
        li.appendChild(label);
        var warn = el("div", "upload-session-warn");
        warn.hidden = true;
        s._warnEl = warn;
        li.appendChild(warn);
        uploadSessionsEl.appendChild(li);
      })(i);
    }
    updateStartButton();
  }

  function updateStartButton() {
    var any = false;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.selected[i]) any = true;
    }
    startBtn.disabled = state.busy || !any || !!state.upload;
  }

  async function checkDuplicates() {
    for (var i = 0; i < state.sessions.length; i++) {
      var s = state.sessions[i];
      var p = s.pulls[0];
      if (!p) continue;
      try {
        var bytes = await readPullBytes(state.file, p);
        var fp = await sha256HexBytes(bytes);
        s.fingerprint = fp;
        var res = await fetch("/api/sessions/check?fp=" + encodeURIComponent(fp), { cache: "no-store" });
        if (!res.ok) continue;
        var body = await res.json();
        if (body && body.duplicate && typeof body.raidId === "string" && /^[0-9a-f]{32}$/.test(body.raidId)) {
          s.duplicateRaidId = body.raidId;
          if (s._warnEl) {
            clear(s._warnEl);
            s._warnEl.appendChild(document.createTextNode("This session was already uploaded. "));
            var a = el("a", "", "Open the existing report");
            a.href = "/r/" + body.raidId;
            s._warnEl.appendChild(a);
            show(s._warnEl, true);
          }
        }
      } catch (e) {
        // duplicate check is best effort; upload still proceeds
      }
    }
  }

  // ---------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------

  function updateProgress(completed, total) {
    var pct = total > 0 ? Math.round((completed / total) * 100) : 0;
    progressEl.max = 100;
    progressEl.value = pct;
    progressLabel.textContent = completed + " of " + total + " pulls done (" + pct + "%)";
  }

  function retryDelay(attempt, retryAfter) {
    if (retryAfter) {
      var sec = Number(retryAfter);
      if (isFinite(sec) && sec >= 0) return Math.min(60000, Math.max(500, Math.floor(sec * 1000)));
    }
    return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * Math.pow(2, attempt));
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function uploadOne(u, n, gz, pull, fingerprint, rosterHeader) {
    var attempt = 0;
    var durationMs = Math.max(0, Math.floor(Number(pull && pull.durationMs) || 0));
    var headers = {
      "Content-Type": "application/gzip",
      "X-Edit-Key": u.editKey,
      "X-Pull-Result": pull && pull.result === "kill" ? "kill" : "wipe",
      "X-Pull-Duration-Ms": String(durationMs),
      "X-Pull-End": "1",
      "X-Pull-Fingerprint": fingerprint
    };
    if (rosterHeader) headers["X-Pull-Roster"] = rosterHeader;
    for (;;) {
      if (state.cancelled) throw { cancelled: true };
      var controller = new AbortController();
      state.abort = controller;
      var res = null;
      var netErr = null;
      try {
        res = await fetch("/api/raids/" + u.raidId + "/pulls/" + n, {
          method: "PUT",
          headers: headers,
          body: gz,
          signal: controller.signal
        });
      } catch (err) {
        if (state.cancelled) throw { cancelled: true };
        netErr = err;
      }
      state.abort = null;
      if (res) {
        if (res.status === 201) {
          await res.text();
          return;
        }
        var body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        var msg = body && typeof body.error === "string" ? body.error : "Upload failed (HTTP " + res.status + ")";
        if (res.status === 429 || res.status >= 500) {
          if (attempt >= MAX_RETRIES) throw new Error(msg);
          var wait = retryDelay(attempt, res.headers.get("Retry-After"));
          attempt++;
          setUploadStatus("Server busy (" + res.status + "), retrying in " + Math.ceil(wait / 1000) + "s...", true);
          await sleep(wait);
          continue;
        }
        throw new Error(msg);
      }
      if (netErr) {
        if (attempt >= MAX_RETRIES) {
          throw new Error("Network error while uploading. Check your connection and resume.");
        }
        var waitNet = retryDelay(attempt, null);
        attempt++;
        setUploadStatus("Network error, retrying in " + Math.ceil(waitNet / 1000) + "s...", true);
        await sleep(waitNet);
        continue;
      }
    }
  }

  async function uploadTrashOne(u, n, gz, trash, fingerprint, rosterHeader) {
    var attempt = 0;
    var headers = {
      "Content-Type": "application/gzip",
      "X-Edit-Key": u.editKey,
      "X-Trash-Start-Ms": String(Math.max(0, Math.floor(Number(trash && trash.startMs) || 0))),
      "X-Trash-End-Ms": String(Math.max(0, Math.floor(Number(trash && trash.endMs) || 0))),
      "X-Trash-Map": String(Math.max(0, Math.floor(Number(trash && trash.mapId) || 0))),
      "X-Trash-Fingerprint": fingerprint
    };
    if (rosterHeader) headers["X-Pull-Roster"] = rosterHeader;
    for (;;) {
      if (state.cancelled) throw { cancelled: true };
      var controller = new AbortController();
      state.abort = controller;
      var res = null;
      var netErr = null;
      try {
        res = await fetch("/api/raids/" + u.raidId + "/trash/" + n, {
          method: "PUT",
          headers: headers,
          body: gz,
          signal: controller.signal
        });
      } catch (err) {
        if (state.cancelled) throw { cancelled: true };
        netErr = err;
      }
      state.abort = null;
      if (res) {
        if (res.status === 200 || res.status === 201) {
          await res.text();
          return;
        }
        var body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        var msg = body && typeof body.error === "string" ? body.error : "Upload failed (HTTP " + res.status + ")";
        if (res.status === 429 || res.status >= 500) {
          if (attempt >= MAX_RETRIES) throw new Error(msg);
          var wait = retryDelay(attempt, res.headers.get("Retry-After"));
          attempt++;
          setUploadStatus("Server busy (" + res.status + "), retrying in " + Math.ceil(wait / 1000) + "s...", true);
          await sleep(wait);
          continue;
        }
        throw new Error(msg);
      }
      if (netErr) {
        if (attempt >= MAX_RETRIES) {
          throw new Error("Network error while uploading. Check your connection and resume.");
        }
        var waitNet = retryDelay(attempt, null);
        attempt++;
        setUploadStatus("Network error, retrying in " + Math.ceil(waitNet / 1000) + "s...", true);
        await sleep(waitNet);
        continue;
      }
    }
  }

  function addShareLink(s, raidId) {
    var li = el("li");
    li.appendChild(el("span", "", (s.zone || "Unknown zone") + ": "));
    var a = el("a");
    a.href = "/r/" + raidId;
    a.appendChild(document.createTextNode(location.origin));
    a.appendChild(document.createElement("wbr"));
    a.appendChild(document.createTextNode("/r/" + raidId));
    li.appendChild(a);
    shareListEl.appendChild(li);
    show(shareLinksEl, true);
  }

  function setUploadControlsBusy(busy) {
    state.busy = busy;
    dropZone.setAttribute("aria-disabled", busy ? "true" : "false");
    pickFileBtn.disabled = busy || !state.uploadsOpen;
    fileInput.disabled = busy || !state.uploadsOpen;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i]._checkbox) state.sessions[i]._checkbox.disabled = busy || !!state.upload;
    }
    startBtn.disabled = busy || !!state.upload;
    closeUploadBtn.disabled = busy;
    show(cancelBtn, busy);
    if (busy) show(resumeBtn, false);
  }

  async function runUpload() {
    if (state.busy) return;
    if (!state.upload) {
      var selected = [];
      for (var i = 0; i < state.sessions.length; i++) {
        if (state.selected[i]) {
          var s = state.sessions[i];
          s._upload = { raidId: null, editKey: null, nextPull: 0, nextTrash: 0, uploaded: 0, done: false };
          selected.push(s);
        }
      }
      if (selected.length === 0) {
        setUploadError("Select at least one session to upload.");
        return;
      }
      var total = 0;
      for (var j = 0; j < selected.length; j++) total += selected[j].pulls.length;
      state.upload = { sessions: selected, completed: 0, total: total };
    }
    setUploadError("");
    state.cancelled = false;
    setUploadControlsBusy(true);
    show(progressWrap, true);
    updateProgress(state.upload.completed, state.upload.total);
    var uState = state.upload;
    var pendingShareLinks = [];
    try {
      for (var si = 0; si < uState.sessions.length; si++) {
        var sess = uState.sessions[si];
        var u = sess._upload;
        if (u.done) continue;
        if (state.cancelled) throw { cancelled: true };
        if (!u.raidId) {
          u.raidId = randomHex(16);
          u.editKey = randomHex(16);
          saveEditKey(u.raidId, u.editKey);
        }
        for (var pi = u.nextPull; pi < sess.pulls.length; pi++) {
          if (state.cancelled) throw { cancelled: true };
          var pull = sess.pulls[pi];
          var n = pi + 1;
          var overall = uState.completed + 1;
          setUploadStatus("Uploading " + (sess.zone || "session") + " · pull " + (pi + 1) + " of " + sess.pulls.length + " (overall " + overall + "/" + uState.total + ")", true);
          var raw = await readPullBytes(state.file, pull);
          if (state.cancelled) throw { cancelled: true };
          if (raw.length > MAX_RAW) {
            addSkipNoteToList(pull, "larger than the " + LIMITS.maxRawMib + " MiB raw limit, skipped");
            u.nextPull = pi + 1;
            uState.completed++;
            updateProgress(uState.completed, uState.total);
            continue;
          }
          var gz = await gzipBytes(raw);
          if (state.cancelled) throw { cancelled: true };
          if (gz.length > MAX_GZIP) {
            addSkipNoteToList(pull, "compressed size exceeds the " + LIMITS.maxGzipMib + " MiB limit, skipped");
            u.nextPull = pi + 1;
            uState.completed++;
            updateProgress(uState.completed, uState.total);
            continue;
          }
          var fingerprint = await sha256HexBytes(raw);
          if (state.cancelled) throw { cancelled: true };
          var rosterPairs = [];
          try {
            rosterPairs = await rosterFromRaw(raw);
          } catch (e) {
            rosterPairs = [];
          }
          if (state.cancelled) throw { cancelled: true };
          await uploadOne(u, n, gz, pull, fingerprint, encodeRosterHeader(rosterPairs));
          u.uploaded++;
          u.nextPull = pi + 1;
          uState.completed++;
          updateProgress(uState.completed, uState.total);
        }
        // Trash is sent only after the report has at least its first boss.
        var sessTrashes = Array.isArray(sess.trashes) ? sess.trashes : [];
        for (var ti = u.nextTrash || 0; ti < sessTrashes.length; ti++) {
          if (state.cancelled) throw { cancelled: true };
          var trash = sessTrashes[ti];
          setUploadStatus("Uploading " + (sess.zone || "session") + " · trash " + (ti + 1) + " of " + sessTrashes.length + " (overall " + (uState.completed + 1) + "/" + uState.total + ")", true);
          var trashRaw = await readTrashBytes(state.file, trash);
          if (state.cancelled) throw { cancelled: true };
          if (trashRaw.length > MAX_RAW) {
            addTrashSkipNoteToList(ti + 1, "larger than the " + LIMITS.maxRawMib + " MiB raw limit, skipped");
            u.nextTrash = ti + 1;
            continue;
          }
          var trashGz = await gzipBytes(trashRaw);
          if (state.cancelled) throw { cancelled: true };
          if (trashGz.length > MAX_GZIP) {
            addTrashSkipNoteToList(ti + 1, "compressed size exceeds the " + LIMITS.maxGzipMib + " MiB limit, skipped");
            u.nextTrash = ti + 1;
            continue;
          }
          var trashFingerprint = await sha256HexBytes(trashRaw);
          if (state.cancelled) throw { cancelled: true };
          var trashRoster = [];
          try {
            trashRoster = await rosterFromRaw(trashRaw);
          } catch (e) {
            trashRoster = [];
          }
          if (state.cancelled) throw { cancelled: true };
          await uploadTrashOne(u, ti + 1, trashGz, trash, trashFingerprint, encodeRosterHeader(trashRoster));
          u.nextTrash = ti + 1;
        }
        u.done = true;
        if (u.uploaded > 0) pendingShareLinks.push({ sess: sess, raidId: u.raidId });
      }
      setUploadStatus("Upload complete. The sessions are now in the public list.", false);
      setUploadControlsBusy(false);
      show(cancelBtn, false);
      show(resumeBtn, false);
      startBtn.disabled = true;
      await loadSessions(true, true);
      for (var pl = 0; pl < pendingShareLinks.length; pl++) {
        addShareLink(pendingShareLinks[pl].sess, pendingShareLinks[pl].raidId);
      }
    } catch (err) {
      if (err && err.cancelled) {
        setUploadControlsBusy(false);
        show(cancelBtn, false);
        show(resumeBtn, true);
        startBtn.disabled = true;
        setUploadStatus("Upload cancelled. You can resume while this page stays open.", false);
        return;
      }
      setUploadControlsBusy(false);
      show(cancelBtn, false);
      show(resumeBtn, true);
      startBtn.disabled = true;
      var message = err && err.message ? err.message : "Upload failed.";
      if (/closed/i.test(message)) message = "Public uploads are currently closed.";
      setUploadError(message);
      setUploadStatus("Upload paused. Fix the problem and resume.", false);
    }
  }

  function addSkipNoteToList(pull, message) {
    var notes = [];
    var existing = skipNotesEl.hidden ? [] : null;
    if (!existing) {
      var spans = skipNotesEl.querySelectorAll("span");
      for (var i = 0; i < spans.length; i++) notes.push(spans[i].textContent);
    }
    var boss = pull && pull.boss ? " (" + pull.boss + ")" : "";
    notes.push("pull " + (pull && pull.number ? pull.number : "?") + boss + ": " + message);
    setSkipNotes(notes);
  }

  function addTrashSkipNoteToList(n, message) {
    var notes = [];
    var spans = skipNotesEl.querySelectorAll("span");
    for (var i = 0; i < spans.length; i++) notes.push(spans[i].textContent);
    notes.push("trash " + n + ": " + message);
    setSkipNotes(notes);
  }

  // ---------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------

  async function onFileChosen(file) {
    if (!file || state.busy || state.analyzing) return;
    fileInput.value = "";
    await analyzeFile(file);
  }

  openUploadBtn.addEventListener("click", function () {
    if (!state.uploadsOpen || state.busy) return;
    expandUploadPanel(true);
    pickFileBtn.focus();
  });
  closeUploadBtn.addEventListener("click", function () {
    if (state.busy) return;
    expandUploadPanel(false);
    openUploadBtn.focus();
  });
  function dragHasFiles(ev) {
    var dt = ev.dataTransfer;
    if (!dt) return false;
    if (dt.types) {
      for (var i = 0; i < dt.types.length; i++) {
        if (dt.types[i] === "Files") return true;
      }
      return false;
    }
    return !!(dt.files && dt.files.length > 0);
  }
  window.addEventListener("dragenter", function (ev) {
    if (!dragHasFiles(ev)) return;
    ev.preventDefault();
    if (!state.uploadsOpen || state.busy) return;
    if (!state.uploadPanelOpen) expandUploadPanel(true);
    dropZone.className = "drop-zone dragging";
  });
  window.addEventListener("dragover", function (ev) {
    if (!dragHasFiles(ev)) return;
    ev.preventDefault();
    if (!state.uploadsOpen || state.busy) return;
    if (!state.uploadPanelOpen) expandUploadPanel(true);
  });
  window.addEventListener("drop", function (ev) {
    if (!dragHasFiles(ev)) return;
    ev.preventDefault();
    dropZone.className = "drop-zone";
    if (state.busy || !state.uploadsOpen) return;
    if (!state.uploadPanelOpen) expandUploadPanel(true);
    var files = ev.dataTransfer && ev.dataTransfer.files;
    if (files && files[0]) onFileChosen(files[0]);
  });
  dropZone.addEventListener("click", function (ev) {
    if (state.busy || !state.uploadsOpen) return;
    if (ev.target === pickFileBtn) return;
    fileInput.click();
  });
  dropZone.addEventListener("keydown", function (ev) {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    if (ev.target === pickFileBtn) return;
    ev.preventDefault();
    if (!state.busy && state.uploadsOpen) fileInput.click();
  });
  pickFileBtn.addEventListener("click", function (ev) {
    ev.stopPropagation();
    if (!state.busy && state.uploadsOpen) fileInput.click();
  });
  fileInput.addEventListener("change", function () {
    if (fileInput.files && fileInput.files[0]) onFileChosen(fileInput.files[0]);
  });
  ["dragenter", "dragover"].forEach(function (name) {
    dropZone.addEventListener(name, function (ev) {
      ev.preventDefault();
      if (state.busy || !state.uploadsOpen) return;
      dropZone.className = "drop-zone dragging";
    });
  });
  dropZone.addEventListener("dragleave", function (ev) {
    ev.preventDefault();
    if (state.busy || !state.uploadsOpen) return;
    dropZone.className = "drop-zone";
  });
  dropZone.addEventListener("drop", function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    dropZone.className = "drop-zone";
    if (state.busy || !state.uploadsOpen) return;
    var files = ev.dataTransfer && ev.dataTransfer.files;
    if (files && files[0]) onFileChosen(files[0]);
  });
  startBtn.addEventListener("click", function () { runUpload(); });
  cancelBtn.addEventListener("click", function () {
    if (!state.busy) return;
    state.cancelled = true;
    if (state.abort) {
      try { state.abort.abort(); } catch (e) { /* ignore */ }
    }
    setUploadStatus("Cancelling...", true);
  });
  resumeBtn.addEventListener("click", function () { runUpload(); });
  sessionsMoreBtn.addEventListener("click", function () {
    if (state.loadingSessions) return;
    sessionsMoreBtn.disabled = true;
    sessionsMoreBtn.textContent = "Loading...";
    loadSessions(false);
  });
  retrySessionsBtn.addEventListener("click", function () { loadSessions(true); });

  async function init() {
    try {
      var res = await fetch("/api/config", { cache: "no-store" });
      if (res.ok) {
        var cfg = await res.json();
        state.uploadsOpen = cfg && cfg.uploadsOpen !== false;
      }
    } catch (e) {
      state.uploadsOpen = true;
    }
    show(closedEl, !state.uploadsOpen);
    setDropDisabled(!state.uploadsOpen);
    openUploadBtn.disabled = !state.uploadsOpen;
    if (!state.uploadsOpen) setUploadStatus("Public uploads are currently closed.", false);
    loadSessions(true, false);
    setInterval(function () {
      if (!document.hidden) tickTimers();
    }, 1000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) resumeQuietRefresh();
    });
    window.addEventListener("focus", function () {
      if (!document.hidden) resumeQuietRefresh();
    });
  }

  init();
})();

