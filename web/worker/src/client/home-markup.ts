// Static home page markup. Every dynamic string is inserted with textContent.
export const HOME_BODY = String.raw`
<div class="home">
  <header class="home-header">
    <div class="home-brand">
      <a class="brand-name" href="/">CombatScribe</a>
      <span class="brand-live">Live sessions</span>
    </div>
    <h1>Guild combat sessions</h1>
    <p class="home-lead">Browse shared World of Warcraft: Forever reports, or upload a combat log to cut boss pulls and share them.</p>
    <div class="upload-compact">
      <div class="upload-compact-text">
        <span class="upload-compact-title">Share a combat log</span>
        <span class="upload-compact-hint">Boss fights and qualifying trash stretches are uploaded.</span>
      </div>
      <button id="open-upload" class="btn primary" type="button" aria-expanded="false" aria-controls="upload-panel">Upload log</button>
    </div>
    <p id="upload-closed" class="notice warn" hidden>Public uploads are currently closed. You can still browse sessions below.</p>
  </header>
  <main class="home-main">
    <section id="upload-panel" class="panel upload-panel" aria-labelledby="upload-title" hidden>
      <div class="panel-head">
        <div>
          <h2 id="upload-title">Upload a combat log</h2>
          <span class="panel-sub">WoW: Forever <code>.txt</code> logs only</span>
        </div>
        <button id="close-upload" class="btn" type="button">Close</button>
      </div>
      <div class="notice consent">
        <strong>Before you upload:</strong> Boss fights and qualifying trash stretches are uploaded.
        Uploaded sessions appear in the public session list, and anyone with a report's link can see it, including character names.
      </div>
      <div id="drop-zone" class="drop-zone" tabindex="0" role="button" aria-labelledby="drop-label drop-hint" aria-describedby="drop-hint">
        <p id="drop-label" class="drop-title">Drop a .txt combat log here</p>
        <p id="drop-hint" class="drop-hint">or choose a file from this device</p>
        <button id="pick-file" class="btn primary" type="button">Choose .txt log</button>
        <input id="file-input" type="file" accept=".txt,text/plain" hidden>
      </div>
      <div id="upload-status" class="upload-status" role="status" aria-live="polite"></div>
      <div id="upload-error" class="notice error" role="alert" hidden></div>
      <div id="skip-notes" class="notice warn" role="status" hidden></div>
      <div id="preview" class="preview" hidden>
        <div class="preview-head">
          <h3>Found in <span id="file-name"></span></h3>
          <span id="preview-summary" class="panel-sub"></span>
        </div>
        <ul id="upload-sessions" class="upload-sessions" aria-label="Sessions found in this log"></ul>
        <div class="upload-actions">
          <button id="start-upload" class="btn primary" type="button">Upload selected</button>
          <button id="cancel-upload" class="btn" type="button" hidden>Cancel</button>
          <button id="resume-upload" class="btn" type="button" hidden>Resume upload</button>
        </div>
        <div id="progress-wrap" class="progress-wrap" hidden>
          <progress id="upload-progress" max="100" value="0"></progress>
          <span id="progress-label"></span>
        </div>
      </div>
      <div id="share-links" class="share-links" hidden>
        <h3>Share links</h3>
        <ul id="share-list" aria-label="Uploaded report links"></ul>
      </div>
    </section>

    <section class="panel sessions-panel" aria-labelledby="sessions-title">
      <div class="panel-head">
        <div>
          <h2 id="sessions-title">Sessions</h2>
          <span id="sessions-sub" class="panel-sub">Newest first</span>
        </div>
      </div>
      <div id="sessions-loading" class="state-panel" role="status">Loading sessions...</div>
      <div id="sessions-error" class="state-panel err" role="alert" hidden>
        <strong>Could not load sessions.</strong>
        <span class="sub">Check your connection and try again.</span>
        <button id="retry-sessions" class="btn" type="button">Retry</button>
      </div>
      <div id="sessions-empty" class="state-panel" hidden>
        <strong>No sessions yet.</strong>
        <span class="sub">Upload a combat log above to share the first report.</span>
      </div>
      <ul id="sessions-list" class="session-cards" aria-label="Uploaded sessions"></ul>
      <div id="sessions-more-wrap" class="sessions-more" hidden>
        <button id="sessions-more" class="btn" type="button">Load more sessions</button>
      </div>
    </section>
  </main>
</div>
`;
