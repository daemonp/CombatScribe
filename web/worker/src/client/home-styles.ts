// Home page styles on top of REPORT_CSS, following CombatScribe's Blood UI:
// flat dark surfaces, sharp corners, OpenMono type, accent-blue selected and
// linked elements.
export const HOME_CSS = String.raw`
.home {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 16px var(--pad-x) 44px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
}
.home-header {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 0 2px;
  min-width: 0;
}
.home-brand { display: flex; align-items: baseline; gap: 10px; }
.home-brand .brand-name { font-size: 21px; }
.home-header h1 {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 24px;
  line-height: 1.15;
  letter-spacing: 0.02em;
  color: var(--text-strong);
    overflow-wrap: anywhere;
}
.home-lead { margin: 0; color: var(--text-secondary); max-width: 72ch; font-size: 14px; line-height: 1.5; }
.upload-compact {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 10px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 2px;
  background: var(--surface);
  min-width: 0;
}
.upload-compact-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.upload-compact-title { font-size: 14px; color: var(--text-strong); text-transform: uppercase; letter-spacing: 0.01em; }
.upload-compact-hint { font-size: 13px; color: var(--text-dim); }
.home-main { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.upload-panel, .sessions-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--border-soft);
  background: var(--surface);
  border-radius: 2px;
  min-width: 0;
}
.upload-panel[hidden], .sessions-panel [hidden] { display: none; }
.panel-head { margin-bottom: 0; }
.panel-head h2 { font-family: var(--font-cond); font-weight: 500; font-size: 20px; text-transform: uppercase; color: var(--text-strong); }
.panel-head .panel-sub { color: var(--text-secondary); font-size: 13px; }
.notice {
  margin: 0;
  padding: 8px 10px;
  border: 0;
  border-left: 2px solid var(--border);
  border-radius: 0;
  background: rgba(255, 255, 255, 0.03);
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.5;
}
.notice strong { color: var(--text-strong); font-weight: 400; }
.notice.consent { color: var(--text); border-left-color: var(--accent); background: rgba(90, 130, 255, 0.08); }
.notice.warn { color: var(--text); border-left-color: var(--big-hit); background: rgba(255, 128, 56, 0.08); }
.notice.error { color: var(--red); border-left-color: var(--red); background: rgba(255, 90, 100, 0.09); }
.drop-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 22px 14px;
  border: 1px dashed var(--border);
  border-radius: 2px;
  background: var(--surface-sunken);
  text-align: center;
  transition: border-color 0.12s ease, background-color 0.12s ease;
  cursor: pointer;
  min-width: 0;
}
.drop-zone:hover, .drop-zone.dragging { border-color: var(--accent); background: rgba(90, 130, 255, 0.08); }
.drop-zone:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.drop-zone.disabled { opacity: 0.55; cursor: not-allowed; }
.drop-title { margin: 0; font-size: 15px; color: var(--text-strong); text-transform: uppercase; letter-spacing: 0.01em; }
.drop-hint { margin: 0 0 8px; font-size: 13px; color: var(--text-dim); }
.btn {
  font: inherit;
  font-size: 13px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  padding: 6px 10px;
  border-radius: 2px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text);
  cursor: pointer;
  white-space: nowrap;
}
.btn:hover { border-color: var(--accent-text); color: var(--text-strong); background: rgba(90, 130, 255, 0.08); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn.primary { border-color: var(--accent); color: var(--accent-text); }
.btn.primary:hover { background: rgba(90, 130, 255, 0.16); color: var(--text-strong); }
.upload-status { min-height: 1.45em; font-size: 13px; color: var(--text-secondary); overflow-wrap: anywhere; }
.upload-status.busy { color: var(--accent-text); }
.preview { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.preview-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.preview-head h3, .share-links h3 { font-family: var(--font-cond); font-weight: 500; font-size: 16px; letter-spacing: 0.02em; text-transform: uppercase; color: var(--text-strong); }
.upload-sessions { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.upload-session {
  border: 1px solid var(--border-soft);
  border-radius: 2px;
  background: var(--surface-sunken);
  padding: 9px 10px;
  min-width: 0;
}
.upload-session label { display: flex; align-items: flex-start; gap: 9px; cursor: pointer; min-width: 0; }
.upload-session input[type="checkbox"] { width: 16px; height: 16px; margin: 2px 0 0; flex: none; accent-color: var(--accent); }
.upload-session input[type="checkbox"]:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.upload-session-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 auto; }
.upload-session-title { font-size: 14px; color: var(--text-strong); overflow-wrap: anywhere; }
.upload-session-meta { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 12.5px; color: var(--text-secondary); }
.upload-session-meta .kill { color: var(--text-secondary); }
.upload-session-meta .wipe { color: var(--wipe); }
.upload-session-meta .wipe.zero { color: var(--text-dim); }
.upload-session-bosses { font-size: 13px; color: var(--text); overflow-wrap: anywhere; }
.upload-session-warn { margin: 6px 0 0 25px; font-size: 12.5px; color: var(--big-hit); overflow-wrap: anywhere; }
.upload-session-warn a { color: var(--accent-text); }
.upload-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.progress-wrap { display: flex; flex-direction: column; gap: 5px; }
.progress-wrap progress { width: 100%; height: 8px; accent-color: var(--accent); }
.progress-wrap span { font-size: 12.5px; color: var(--text-secondary); }
.share-links { display: flex; flex-direction: column; gap: 7px; border-top: 1px solid var(--rule); padding-top: 12px; min-width: 0; }
.share-links ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; }
.share-links li { font-size: 13px; display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; min-width: 0; }
.share-links a, .session-link { color: var(--accent-text); text-decoration: none; overflow-wrap: anywhere; }
.share-links a:hover, .session-link:hover { color: var(--text-strong); text-decoration: underline; }
.share-links a:focus-visible, .session-link:focus-visible, .session-card a:focus-visible, .session-card:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.state-panel { padding: 14px; display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--border-soft); background: var(--surface-sunken); font-size: 13.5px; color: var(--text-secondary); }
.state-panel strong { font-family: var(--font-cond); font-weight: 500; font-size: 17px; color: var(--text-strong); text-transform: uppercase; letter-spacing: 0.02em; }
.state-panel.err { border-color: rgba(255, 90, 100, 0.5); }
.state-panel.err strong { color: var(--red); }
.sessions-panel .state-panel { align-items: center; text-align: center; }
.sessions-panel .state-panel .btn { margin-top: 4px; align-self: center; }
.session-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0; }
.session-item { list-style: none; min-width: 0; }
.session-card {
  border: 0;
  border-bottom: 1px solid var(--border-soft);
  border-radius: 0;
  background: transparent;
  padding: 10px 4px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  color: inherit;
  text-decoration: none;
  cursor: pointer;
}
.session-card:hover { background: rgba(255, 255, 255, 0.035); }
.session-card:hover .session-open { color: var(--text-strong); text-decoration: underline; }
.session-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 3px 12px; min-width: 0; }
.session-zone { font-family: var(--font-cond); font-weight: 500; font-size: 18px; line-height: 1.2; letter-spacing: 0.01em; color: var(--text-strong); overflow-wrap: anywhere; }
.session-date { font-size: 12.5px; color: var(--text-dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
.session-bosses { font-size: 13.5px; color: var(--text); overflow-wrap: anywhere; }
.session-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: 12.5px; color: var(--text-secondary); }
.session-meta .kill { color: var(--text-secondary); }
.session-meta .wipe { color: var(--wipe); }
.session-meta .wipe.zero { color: var(--text-dim); }
.session-open { margin-left: auto; font-size: 12.5px; color: var(--accent-text); text-transform: uppercase; letter-spacing: 0.02em; }
.sessions-more { display: flex; justify-content: center; padding-top: 2px; }
.sessions-panel code { color: var(--text); }
.home .brand-link { color: var(--accent-text); }
.session-card-wrap {
  border-bottom: 1px solid var(--border-soft);
  padding: 10px 4px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.session-card-wrap:hover { background: rgba(255, 255, 255, 0.035); }
.session-card-wrap:hover .session-open { color: var(--text-strong); text-decoration: underline; }
.session-card-wrap .session-card { border-bottom: 0; padding: 0; background: transparent; }
.session-card-wrap .session-card:hover { background: transparent; }
.session-card-wrap.is-live { border-left: 2px solid var(--red); padding-left: 8px; background: rgba(255, 90, 100, 0.045); }
.session-title-wrap { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.live-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 5px;
  border: 1px solid var(--red);
  border-radius: 2px;
  background: rgba(255, 90, 100, 0.13);
  color: var(--text-strong);
  font-size: 11px;
  line-height: 1.4;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.live-badge[hidden], .live-last[hidden] { display: none; }
.live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--red);
  animation: live-pulse 1.8s ease-in-out infinite;
}
@keyframes live-pulse {
  0%, 100% { opacity: 1; box-shadow: 0 0 0 0 rgba(255, 90, 100, 0.45); }
  50% { opacity: 0.45; box-shadow: 0 0 0 3px rgba(255, 90, 100, 0); }
}
.live-last { color: var(--text); font-variant-numeric: tabular-nums; }
.boss-chip { display: inline-flex; align-items: baseline; flex-wrap: wrap; gap: 4px; margin-right: 8px; }
.boss-result { font-size: 12px; color: var(--text-secondary); }
.boss-result.wipe { color: var(--wipe); }
.boss-result.kill { color: var(--text-secondary); }
.session-roster { display: flex; flex-direction: column; gap: 4px; margin-top: 2px; min-width: 0; }
.session-roster-head { font-size: 11px; color: var(--text-dim); letter-spacing: 0.04em; text-transform: uppercase; }
.roster-list { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; }
.roster-extra { display: inline-flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; }
.sessions-panel .roster-extra[hidden] { display: none; }
.roster-player {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 100%;
  padding: 1px 5px 1px 3px;
  border: 1px solid var(--border-soft);
  border-left: 2px solid var(--class-color, var(--border));
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.025);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
}
.roster-icon { width: 14px; height: 14px; flex: none; border-radius: 2px; object-fit: cover; }
.roster-name { color: var(--class-text); overflow-wrap: anywhere; }
.roster-toggle {
  font: inherit;
  font-size: 11px;
  line-height: 1.45;
  padding: 1px 5px;
  border: 1px solid var(--border-soft);
  border-radius: 2px;
  background: transparent;
  color: var(--accent-text);
  cursor: pointer;
  text-transform: uppercase;
  letter-spacing: 0.02em;
}
.roster-toggle:hover { border-color: var(--accent-text); color: var(--text-strong); }
.roster-toggle:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
@media (max-width: 640px) {
  .home { padding: 12px 10px 32px; gap: 14px; }
  .home-header h1 { font-size: 21px; }
  .upload-panel, .sessions-panel { padding: 11px; }
  .drop-zone { padding: 18px 10px; }
  .upload-compact { align-items: flex-start; }
  .session-open { margin-left: 0; }
  .session-zone { font-size: 17px; }
  .session-card-wrap { padding: 9px 2px; }
  .session-card-wrap.is-live { padding-left: 7px; }
  .roster-player { font-size: 11.5px; }
}
@media (prefers-reduced-motion: reduce) {
  .drop-zone, .btn { transition: none; }
  .live-dot { animation: none; }
}
`;
