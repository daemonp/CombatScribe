// Home page client. Reads logs as a stream, cuts pulls with the helper's
// rules, uploads gzipped pulls in order and renders the public session list.
// All untrusted strings are written with textContent.
export const HOME_SCRIPT = String.raw`
(function () {
  "use strict";
  var LIMITS = __LIMITS_JSON__;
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
    selected: {},
    busy: false,
    cancelled: false,
    upload: null,
    analyzing: false,
    uploadPanelOpen: false,
    cursor: null,
    loadingSessions: false,
    firstPageLoaded: false,
    totalShown: 0
  };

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

  function renderSessionCard(s) {
    var item = el("li", "session-item");
    var card = el("a", "session-card");
    card.href = "/r/" + s.raidId;
    var top = el("div", "session-top");
    var zone = el("span", "session-zone", s.zone || "Unknown zone");
    var date = el("span", "session-date", fmtDate(s.startMs));
    top.appendChild(zone);
    top.appendChild(date);
    card.appendChild(top);

    var bosses = el("div", "session-bosses", (s.bosses && s.bosses.length > 0 ? s.bosses.join(", ") : "Unknown boss"));
    card.appendChild(bosses);

    var meta = el("div", "session-meta");
    meta.appendChild(el("span", s.kills > 0 ? "kill" : "kill zero", (s.kills || 0) + (s.kills === 1 ? " kill" : " kills")));
    meta.appendChild(el("span", s.wipes > 0 ? "wipe" : "wipe zero", (s.wipes || 0) + (s.wipes === 1 ? " wipe" : " wipes")));
    meta.appendChild(el("span", "", "Fight time " + fmtDuration(s.totalFightMs)));
    meta.appendChild(el("span", "session-open", "Open report"));
    card.appendChild(meta);
    item.appendChild(card);
    return item;
  }

  function setSessionsError(on) {
    show(sessionsError, on);
    if (on) {
      show(sessionsLoading, false);
      show(sessionsEmpty, false);
    }
  }

  async function loadSessions(reset) {
    if (state.loadingSessions) return;
    state.loadingSessions = true;
    if (reset) {
      state.cursor = null;
      state.totalShown = 0;
      clear(sessionsList);
      show(sessionsEmpty, false);
      show(sessionsMoreWrap, false);
      show(sessionsLoading, true);
      sessionsLoading.textContent = "Loading sessions...";
    }
    setSessionsError(false);
    try {
      var url = "/api/sessions";
      if (!reset && state.cursor) url += "?cursor=" + encodeURIComponent(state.cursor);
      var res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      var body = await res.json();
      var sessions = Array.isArray(body.sessions) ? body.sessions : [];
      for (var i = 0; i < sessions.length; i++) {
        sessionsList.appendChild(renderSessionCard(sessions[i]));
      }
      state.totalShown += sessions.length;
      state.cursor = typeof body.nextCursor === "string" && body.nextCursor.length > 0 ? body.nextCursor : null;
      show(sessionsLoading, false);
      show(sessionsEmpty, reset && state.totalShown === 0);
      show(sessionsMoreWrap, !!state.cursor);
      sessionsMoreBtn.disabled = false;
      sessionsMoreBtn.textContent = "Load more sessions";
      sessionsSub.textContent = state.totalShown === 0 ? "Newest first" : "Newest first · " + state.totalShown + " shown";
      state.firstPageLoaded = true;
    } catch (err) {
      show(sessionsLoading, false);
      state.firstPageLoaded = true;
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
    return CslPullCut.buildRawPullBytes(p.prefix, new Uint8Array(ab));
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
          prefix: p.prefix,
          startOffset: p.startOffset,
          endOffset: p.endOffset,
          size: p.size
        };
        pulls.push(meta);
        p.bytes = null;
      },
      onOversized: function (p) {
        addSkipNote(oversizedNotes, p, "larger than the " + LIMITS.maxRawMib + " MiB raw limit, skipped");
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
    setSkipNotes(oversizedNotes);
    state.pulls = pulls;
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

  async function uploadOne(u, n, gz, pull, fingerprint) {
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
          s._upload = { raidId: null, editKey: null, nextPull: 0, uploaded: 0, done: false };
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
          await uploadOne(u, n, gz, pull, fingerprint);
          u.uploaded++;
          u.nextPull = pi + 1;
          uState.completed++;
          updateProgress(uState.completed, uState.total);
        }
        u.done = true;
        if (u.uploaded > 0) pendingShareLinks.push({ sess: sess, raidId: u.raidId });
      }
      setUploadStatus("Upload complete. The sessions are now in the public list.", false);
      setUploadControlsBusy(false);
      show(cancelBtn, false);
      show(resumeBtn, false);
      startBtn.disabled = true;
      await loadSessions(true);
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
    loadSessions(true);
  }

  init();
})();
`;
