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
  function createCutter(handlers) {
    var ctx = createContext();
    var active = false;
    var oversized = false;
    var parts = [];
    var totalBytes = 0;
    var prefix = "";
    var prefixBytes = 0;
    var pull = null;
    var zoneName = "";
    var fileOffset = 0;
    var pending = new Uint8Array(0);
    var fileHasNonEmpty = false;
    var firstNonEmpty = "";
    var pullCount = 0;
    var ended = false;
    var guidCounts = new Map();

    function finishPull(endOffset) {
      if (!active) return;
      active = false;
      var meta = pull;
      var wasOversized = oversized || totalBytes > MAX_RAW_BYTES;
      oversized = false;
      var raw = wasOversized ? null : concatBytes(parts, totalBytes);
      parts = [];
      totalBytes = 0;
      var p = prefix;
      prefix = "";
      prefixBytes = 0;
      pull = null;
      if (!meta) return;
      meta.endOffset = endOffset;
      meta.prefix = p;
      meta.copy = bestGuidCopy(guidCounts);
      guidCounts = new Map();
      if (wasOversized) {
        if (handlers.onOversized) handlers.onOversized(meta);
        return;
      }
      meta.bytes = raw;
      meta.size = raw.length;
      if (handlers.onPull) handlers.onPull(meta);
    }

    function appendLine(line, lineStart, lineEnd) {
      var ev = eventName(line) || "";
      if (ev === "ENCOUNTER_START") {
        if (active) finishPull(lineStart);
        active = true;
        oversized = false;
        parts = [];
        totalBytes = 0;
        prefix = buildPrefix(ctx, line);
        prefixBytes = ENC.encode(prefix).length;
        var encLine = ENC.encode(line + "\n");
        var mapRaw = lastField(line).trim();
        var mapId = /^[0-9]+$/.test(mapRaw) ? Number(mapRaw) : 0;
        if (!Number.isSafeInteger(mapId) || mapId < 0) mapId = 0;
        var groupRaw = nthField(line, 4);
        var groupSize = groupRaw !== null && /^[0-9]+$/.test(groupRaw.trim()) ? Number(groupRaw.trim()) : 0;
        if (!Number.isSafeInteger(groupSize) || groupSize < 0) groupSize = 0;
        guidCounts = new Map();
        pull = {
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
          prefixBytes: prefixBytes,
        };
        pullCount++;
        pull.number = pullCount;
        if (prefixBytes + encLine.length > MAX_RAW_BYTES) {
          oversized = true;
          parts = [];
          totalBytes = 0;
        } else {
          parts = [ENC.encode(prefix)];
          totalBytes = prefixBytes;
          parts.push(encLine);
          totalBytes += encLine.length;
        }
        return;
      }
      if (active) {
        if (!oversized && pull) scanGuidLine(line, pull.mapId || 0, guidCounts);
        if (ev === "ENCOUNTER_END") {
          if (!oversized) {
            var endLineBytes = ENC.encode(line + "\n");
            if (totalBytes + endLineBytes.length > MAX_RAW_BYTES) {
              oversized = true;
              parts = [];
              totalBytes = 0;
            } else {
              parts.push(endLineBytes);
              totalBytes += endLineBytes.length;
            }
          }
          var endId = (nthField(line, 1) || "").trim();
          var startName = pull ? pull.boss : "";
          var endName = unquoteCsv(nthField(line, 2));
          var successRaw = nthField(line, 5);
          var success = successRaw === null ? NaN : Number(successRaw.trim());
          if (pull && !pull.hasEnd) {
            var startFieldId = pull.startId;
            var matchId = endId.length > 0 && endId === startFieldId;
            var matchName = endId.length === 0 && endName.length > 0 && endName === startName;
            if ((matchId || matchName) && (endName.length > 0 || startName.length > 0) && Number.isFinite(success)) {
              var durRaw = nthField(line, 6);
              var dur = durRaw === null ? NaN : Number(durRaw.trim());
              if (!Number.isFinite(dur) || dur < 0) dur = 0;
              var eMs = timestampMs(line);
              if (dur === 0 && eMs > 0 && eMs >= pull.startMs) dur = eMs - pull.startMs;
              pull.hasEnd = true;
              pull.complete = true;
              pull.result = success !== 0 ? "kill" : "wipe";
              pull.durationMs = Math.floor(dur);
              pull.endMs = eMs > 0 ? eMs : pull.startMs + pull.durationMs;
            }
          }
          finishPull(lineEnd);
          return;
        }
        if (!oversized) {
          var lb = ENC.encode(line + "\n");
          if (totalBytes + lb.length > MAX_RAW_BYTES) {
            oversized = true;
            parts = [];
            totalBytes = 0;
          } else {
            parts.push(lb);
            totalBytes += lb.length;
          }
        }
        observe(ctx, line, ev);
        if (ev === "ZONE_CHANGE") {
          var zf = nthField(line, 2);
          if (zf !== null) {
            var zn = unquoteCsv(zf);
            if (zn.length > 0) {
              zoneName = zn;
              if (pull) pull.zone = zn;
            }
          }
        }
        if (pull) pull.lastEnd = lineEnd;
        return;
      }
      observe(ctx, line, ev);
      if (ev === "ZONE_CHANGE") {
        var zf2 = nthField(line, 2);
        if (zf2 !== null) {
          var zn2 = unquoteCsv(zf2);
          if (zn2.length > 0) zoneName = zn2;
        }
      }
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
      // The last line at EOF is still handled like the helper's flush.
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
      if (active) finishPull(pull ? pull.lastEnd || pull.startOffset : fileOffset);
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

  function buildRawPullBytes(prefix, sliceBytes) {
    var pb = ENC.encode(prefix);
    var body = normalizeSlice(sliceBytes);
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
    groupSessions: groupSessions,
    pullStartsNewReport: pullStartsNewReport,
    timestampMs: timestampMs,
    isForeverFirstLine: isForeverFirstLine,
    looksLikeVanilla: looksLikeVanilla,
  };
})();
`;
