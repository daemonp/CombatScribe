// Stylesheet for the report page, served as a hashed static asset.
// Follows CombatScribe's Blood UI (PR #4): flat near-black surfaces, sharp
// corners, OpenMono type, blue selection bars, gold/green raid curves and
// class-coloured meter fills over a hatched track. No style attributes are
// used, so the strict CSP needs no unsafe-inline.
export const REPORT_CSS = String.raw`
@font-face {
  font-family: "OpenMono";
  src: url("/assets/fonts/openmono-regular.woff2") format("woff2");
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: "OpenMono";
  src: url("/assets/fonts/openmono-bold.woff2") format("woff2");
  font-weight: 700;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: "OpenMono Cond";
  src: url("/assets/fonts/openmono-cond.woff2") format("woff2");
  font-weight: 500;
  font-style: normal;
  font-display: swap;
}
:root {
  color-scheme: dark;
  --bg: #202225;
  --surface: #25282e;
  --surface-raised: #2b2f36;
  --surface-sunken: #1d1f23;
  --border: #48505e;
  --border-soft: #343a44;
  --rule: #424955;
  --track: #1d1f23;
  --hatch: #30343c;
  --text: #e6e8ec;
  --text-strong: #ffffff;
  --text-secondary: #99a1ab;
  --text-dim: #8a929d;
  --accent: #5a82ff;
  --accent-text: #7ea0ff;
  --accent-soft: #2c3d66;
  --kill: #99a1ab;
  --wipe: #ff5a64;
  --red: #ff5a64;
  --dps: #f2bf33;
  --hps: #40d959;
  --dtps: #e64040;
  --boss-heal: #bf4dd9;
  --death: #ff2626;
  --big-hit: #ff8038;
  --alive: #6699e6;
  --dispel: #40e0d0;
  --resurrect: #44ff44;
  --interrupt: #ff9933;
  --font-reg: "OpenMono", "DejaVu Sans", "Noto Sans", "Noto Sans CJK SC", "Noto Sans Arabic", "Segoe UI Symbol", sans-serif;
  --font-cond: "OpenMono Cond", "OpenMono", "DejaVu Sans", "Noto Sans", "Noto Sans CJK SC", "Noto Sans Arabic", "Segoe UI Symbol", sans-serif;
  --pad-x: 22px;
  --rail-w: 220px;
  --rail-gap: 20px;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { background: var(--bg); }
body {
  margin: 0;
  min-height: 100vh;
  font: 400 15px/1.4 var(--font-reg);
  background: var(--bg);
  color: var(--text);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  overflow-x: hidden;
}
::selection { background: rgba(90, 130, 255, 0.45); color: #fff; }
button, input, select { font: inherit; }
button { color: inherit; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, svg:focus-visible, summary:focus-visible, [tabindex]:focus-visible {
  outline: 2px solid var(--accent-text);
  outline-offset: 2px;
}
img { display: block; }
h1, h2, h3 { margin: 0; font-weight: 400; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Class colours: raw WoW/timeline sRGB values. --class-text is lightened for
   at least 4.5:1 contrast against the dark rows and blended bar fills. */
.cls-warrior { --class-color: #c79c6e; --class-text: #ffe0be; color: #ffe0be; }
.cls-paladin { --class-color: #f58cba; --class-text: #ffd6eb; color: #ffd6eb; }
.cls-hunter { --class-color: #abd473; --class-text: #dcffb2; color: #dcffb2; }
.cls-rogue { --class-color: #fff569; --class-text: #fffabe; color: #fffabe; }
.cls-priest { --class-color: #ffffff; --class-text: #ffffff; color: #ffffff; }
.cls-shaman { --class-color: #0070de; --class-text: #a6dcff; color: #a6dcff; }
.cls-mage { --class-color: #69ccf0; --class-text: #beeeff; color: #beeeff; }
.cls-warlock { --class-color: #9482c9; --class-text: #d8caff; color: #d8caff; }
.cls-druid { --class-color: #ff7d0a; --class-text: #ffc896; color: #ffc896; }
.cls-unknown { --class-color: #808080; --class-text: #e6ebf1; color: #e6ebf1; }

/* ── Shell ─────────────────────────────────────────────────────────────── */
.app {
  width: 100%;
  max-width: 1920px;
  margin: 0 auto;
  padding: 16px var(--pad-x) 28px;
  min-width: 0;
}
.topbar {
  display: flex;
  align-items: center;
  gap: 16px;
  min-height: 34px;
  flex-wrap: wrap;
}
.brand-wrap { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.brand-name {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 21px;
  line-height: 1;
  letter-spacing: 0.02em;
  color: var(--text-strong);
  text-decoration: none;
  text-transform: uppercase;
}
.brand-name:hover { color: var(--accent-text); }
.brand-live {
  font-size: 11px;
  letter-spacing: 0.12em;
  color: var(--text-dim);
  text-transform: uppercase;
}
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
.topbar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  justify-content: flex-end;
  min-width: 0;
}
.top-link, .link-btn {
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  font-size: 13px;
  letter-spacing: 0.02em;
  color: var(--accent-text);
  text-decoration: none;
  text-transform: uppercase;
  cursor: pointer;
}
.top-link:hover, .link-btn:hover { color: var(--text-strong); }
.last-updated {
  font-size: 12.5px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  white-space: normal;
  overflow-wrap: anywhere;
}
.last-updated time { color: var(--text); }
.last-updated-err { color: var(--red); }
.tabs-row { margin-top: 8px; }
.tabs {
  display: flex;
  align-items: flex-end;
  gap: 22px;
  overflow-x: auto;
  scrollbar-width: thin;
  min-width: 0;
  padding-top: 4px;
}
.tab-btn {
  flex: none;
  position: relative;
  transition: color 0.12s ease;
  background: none;
  border: 0;
  padding: 6px 0 7px;
  font-family: var(--font-reg);
  font-size: 14px;
  line-height: 1.2;
  letter-spacing: 0.01em;
  text-transform: uppercase;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
}
.tab-btn:hover { color: var(--text-strong); }
.tab-btn[aria-selected="true"] { color: var(--text-strong); }
.tab-btn[aria-selected="true"]::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: var(--accent);
}
.tabs-rule { height: 1px; background: var(--rule); margin-top: 0; }
.body-row {
  display: grid;
  grid-template-columns: var(--rail-w) minmax(0, 1fr);
  gap: var(--rail-gap);
  align-items: start;
  padding-top: 12px;
  min-width: 0;
}

/* ── Rail ──────────────────────────────────────────────────────────────── */
.rail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  position: sticky;
  top: 12px;
  max-height: calc(100vh - 24px);
}
.rail-label {
  font-size: 12px;
  line-height: 1.2;
  color: var(--text-dim);
  letter-spacing: 0.02em;
  text-transform: uppercase;
}
.rail-title {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 19px;
  line-height: 1.2;
  color: var(--text-strong);
  overflow-wrap: anywhere;
}
.rail-meta {
  font-size: 13px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
  line-height: 1.35;
}
.rail-session-link {
  align-self: flex-start;
  font-size: 12.5px;
}
.rail-fights {
  min-height: 0;
  margin-top: 2px;
  min-width: 0;
}
#pulls {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
  max-height: calc(100vh - 260px);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: #4a525e transparent;
}
#pulls li { flex: none; min-width: 0; }
#pulls button {
  position: relative;
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 1px;
  padding: 6px 4px 6px 10px;
  text-align: left;
  color: var(--text);
  background: transparent;
  border: 0;
  border-radius: 0;
  cursor: pointer;
}
#pulls button:hover { background: rgba(255, 255, 255, 0.035); }
#pulls button[aria-current="true"] { background: transparent; }
#pulls button[aria-current="true"]::before {
  content: "";
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 2px;
  background: var(--accent);
}
#pulls button.rail-group {
  padding: 7px 4px 4px;
  min-height: 36px;
  justify-content: flex-start;
}
#pulls button.rail-group .pull-name { color: var(--text-secondary); font-size: 14px; }
#pulls button.rail-group[aria-current="true"] .pull-name { color: var(--text-strong); }
#pulls button.rail-group[aria-current="true"]::before { top: 8px; bottom: 4px; height: auto; }
#pulls button.rail-pull { min-height: 52px; }
.pull-name {
  display: block;
  font-size: 15px;
  line-height: 1.25;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#pulls button[aria-current="true"] .pull-name { color: var(--text-strong); }
.pull-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 1px 8px;
  font-size: 12px;
  line-height: 1.3;
  color: var(--text-secondary);
  min-width: 0;
  white-space: nowrap;
}
.pull-meta > span { flex: none; max-width: 100%; }
.pull-outcome { color: var(--text-secondary); text-transform: uppercase; }
.pull-outcome.kill { color: var(--text-secondary); }
.pull-outcome.wipe { color: var(--red); }
.pull-outcome.neutral { color: var(--text-dim); }
.pull-attempt { color: var(--text-secondary); }
.pull-dur { color: var(--text-secondary); }
#pulls li.pull-failed .pull-name { color: var(--red); }
#pulls li.pull-loading .pull-name { color: var(--text-dim); }
.rail-status {
  font-size: 12px;
  color: var(--text-dim);
  overflow-wrap: anywhere;
  line-height: 1.35;
  padding-top: 4px;
}
.rail-status.err { color: var(--red); }

/* ── Main headings ─────────────────────────────────────────────────────── */
.main { min-width: 0; }
#summary:empty { display: none; }
.hero {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 0 10px;
  min-width: 0;
}
.hero.partial { border-bottom: 1px solid var(--border-soft); }
.hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  flex-wrap: wrap;
}
.hero-title { min-width: 0; }
.eyebrow, .hero-eyebrow {
  font-size: 12px;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.03em;
  margin-bottom: 2px;
}
.hero h1 {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 24px;
  line-height: 1.15;
  letter-spacing: 0.02em;
  color: var(--text-strong);
  text-transform: uppercase;
  overflow-wrap: anywhere;
}
.hero-title .card-title {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 24px;
  line-height: 1.15;
  color: var(--text-strong);
  text-transform: uppercase;
  margin: 0;
}
.hero-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  margin-top: 4px;
  font-size: 13.5px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.hero-sub .sep { color: var(--text-dim); }
.hero-sub .zone { color: var(--text); }
.hero-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.outcome-pill {
  font-size: 13px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--text-secondary);
}
.outcome-pill.wipe { color: var(--red); }
.outcome-pill.warn { color: var(--text-secondary); }
.outcome-pill.kill { color: var(--text-secondary); }
.dur-badge { font-size: 13px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.stat-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 24px;
  align-items: baseline;
  padding-top: 6px;
  border-top: 1px solid var(--border-soft);
}
.stat { display: flex; align-items: baseline; gap: 6px; min-width: 0; flex-wrap: wrap; }
.stat-label { font-size: 12px; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.02em; }
.stat-value { font-size: 14px; color: var(--text-strong); font-variant-numeric: tabular-nums; }
.stat-sub { font-size: 12px; color: var(--text-secondary); }

/* PR4 fight heading line */
.fight-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 12px;
  min-width: 0;
}
.fight-head .fight-title {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 24px;
  line-height: 1.15;
  color: var(--text-strong);
  text-transform: uppercase;
  overflow-wrap: anywhere;
  min-width: 0;
  flex: 0 1 auto;
}
.fight-head .fight-meta { font-size: 13px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.fight-head .fight-meta.wipe { color: var(--red); }
.fight-head .fight-spacer { flex: 1 1 auto; }
.fight-head .fight-pos { font-size: 12.5px; color: var(--text-secondary); }
.panel state-panel, .state-panel {
  border: 1px solid var(--border-soft);
  background: var(--surface);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.state-panel strong { font-family: var(--font-cond); font-weight: 500; font-size: 18px; color: var(--text-strong); }
.state-panel .sub { color: var(--text-secondary); font-size: 13px; }
.state-panel.err strong { color: var(--red); }

/* ── Panels ────────────────────────────────────────────────────────────── */
.panel { min-width: 0; }
.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
  flex-wrap: wrap;
  min-width: 0;
  margin-bottom: 8px;
}
.panel-head-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.panel-head h2 {
  font-family: var(--font-cond);
  font-weight: 500;
  font-size: 22px;
  line-height: 1.15;
  letter-spacing: 0.02em;
  color: var(--text-strong);
  text-transform: uppercase;
}
.panel-sub { font-size: 13px; color: var(--text-secondary); overflow-wrap: anywhere; }
.panel-note { font-size: 12px; color: var(--text-dim); }
.timeline-caption { margin: 0 0 8px; font-size: 12px; color: var(--text-dim); }
.readout {
  min-height: 1.5em;
  font-size: 13px;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.readout.idle { color: var(--text-dim); }
.note-banner {
  border-left: 2px solid var(--accent);
  background: rgba(90, 130, 255, 0.08);
  color: var(--text-secondary);
  padding: 8px 10px;
  font-size: 13px;
  line-height: 1.45;
  margin: 8px 0;
}
.empty, .meter-empty, .detail-empty, .chart-empty {
  color: var(--text-dim);
  font-size: 13.5px;
  padding: 16px 4px;
}
.table-note { font-size: 12px; color: var(--text-dim); padding: 4px 0; }

/* ── Overview ──────────────────────────────────────────────────────────── */
#tab-summary { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
.overview-timeline { padding-bottom: 4px; }
.chart-wrap { width: 100%; min-width: 0; }
.overview-chart-wrap { height: 250px; }
.chart-svg { display: block; width: 100%; height: 100%; overflow: visible; }
.chart-grid { stroke: rgba(66, 73, 85, 0.35); stroke-width: 1; }
.chart-axis-text { fill: var(--text-dim); font-family: var(--font-reg); font-size: 11px; }
.series-area { fill: currentColor; opacity: 0.1; }
.series-line { fill: none; stroke: var(--series-line, currentColor); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.s-dps { --series-line: var(--dps); --series-color: #f2bf33; color: #f2bf33; }
.s-hps { --series-line: var(--hps); --series-color: #40d959; color: #40d959; }
.s-dtps { --series-line: var(--dtps); --series-color: #ff6b6b; color: #ff6b6b; }
.s-bossHeals { --series-line: var(--boss-heal); --series-color: #d896ea; color: #d896ea; }
.s-deaths { --series-line: var(--death); --series-color: #ff6666; color: #ff6666; }
.s-bigHit { --series-line: var(--big-hit); --series-color: #ff8038; color: #ff8038; }
.s-alive { --series-line: var(--alive); --series-color: #7fabf0; color: #7fabf0; }
.s-dispels { --series-line: var(--dispel); --series-color: #40e0d0; color: #40e0d0; }
.death-line { stroke: rgba(255, 38, 38, 0.55); stroke-width: 1; }
.death-dot { fill: var(--death); }
.hover-line { stroke: rgba(255, 255, 255, 0.45); stroke-width: 1; }
.hover-dot { fill: var(--text-strong); }
.overview-band { cursor: pointer; outline: none; }
.overview-band .band-rect { stroke-width: 1; }
.overview-band.kill .band-rect { fill: rgba(153, 161, 171, 0.08); stroke: rgba(153, 161, 171, 0.5); }
.overview-band.wipe .band-rect { fill: rgba(255, 90, 100, 0.1); stroke: rgba(255, 90, 100, 0.55); }
.overview-band.neutral .band-rect { fill: rgba(90, 130, 255, 0.06); stroke: rgba(90, 130, 255, 0.42); }
.overview-band.neutral .band-name { fill: #e6e8ec; }
.overview-band.neutral .band-meta { fill: var(--text-dim); }
.overview-band.placeholder .band-rect { fill: rgba(255, 255, 255, 0.03); stroke: #48505e; stroke-dasharray: 3 3; }
.overview-band.failed .band-rect { fill: rgba(255, 128, 56, 0.08); stroke: rgba(255, 128, 56, 0.6); stroke-dasharray: 3 3; }
.overview-band:hover .band-rect, .overview-band:focus-visible .band-rect { stroke: #7ea0ff; stroke-width: 2; }
.overview-band .band-name { fill: #f2f5f8; font-family: var(--font-reg); font-size: 11px; pointer-events: none; }
.overview-band .band-meta { fill: #99a1ab; font-family: var(--font-reg); font-size: 10px; pointer-events: none; }
.overview-band.placeholder .band-name { fill: var(--text-dim); }
.overview-band.failed .band-name { fill: var(--big-hit); }
.overview-boundary { stroke: rgba(255, 255, 255, 0.1); stroke-width: 1; }
.legend { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; margin: 4px 0 8px; min-width: 0; }
.legend-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: none;
  border: 0;
  border-bottom: 2px solid transparent;
  padding: 2px 0 1px;
  font-size: 12.5px;
  color: var(--series-color, var(--text-dim));
  text-transform: uppercase;
  cursor: pointer;
  white-space: nowrap;
}
.legend-btn .dot { display: none; }
.legend-btn[aria-pressed="true"] {
  color: var(--series-color, var(--text));
  border-bottom-color: currentColor;
}
.legend-btn[aria-pressed="false"] { color: var(--text-dim); opacity: 0.6; border-bottom-color: transparent; }
.legend-btn[data-aura-picker] { --series-color: var(--accent-text); }
.legend-btn[data-aura-picker][aria-pressed="false"] { color: var(--text-dim); opacity: 0.75; }
.legend-btn.s-trash { --series-color: var(--accent-text); }
.legend-btn:hover { color: var(--text-strong); }
.overview-chart-wrap.overview-chart-scroll { overflow-x: auto; overflow-y: hidden; scrollbar-width: thin; }
.overview-chart-wrap.overview-chart-scroll .chart-svg { width: auto; max-width: none; }
.overview-band-overlay { background: transparent; border: 0; }
.meters {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  align-items: start;
  min-width: 0;
}
.lower {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  margin-top: 20px;
}
.sub-panel { border-top: 1px solid var(--border-soft); padding-top: 12px; }
.tab-stack { display: flex; flex-direction: column; gap: 16px; }

/* ── Tables ────────────────────────────────────────────────────────────── */
.table-scroll { width: 100%; overflow-x: auto; min-width: 0; }
table.data {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  font-variant-numeric: tabular-nums;
}
table.data th {
  text-align: left;
  font-weight: 400;
  font-size: 12px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--text-dim);
  padding: 5px 8px 5px 0;
  border-bottom: 1px solid var(--rule);
  white-space: nowrap;
}
table.data td {
  padding: 5px 8px 5px 0;
  border-bottom: 1px solid rgba(66, 73, 85, 0.35);
  color: var(--text);
  vertical-align: baseline;
}
table.data th.num, table.data td.num { text-align: right; padding-right: 10px; }
table.data tr:last-child td { border-bottom: 0; }
table.data td.ability { color: var(--text); overflow-wrap: anywhere; }
.overview-row-clickable { cursor: pointer; }
.overview-row-clickable:hover td { background: rgba(255, 255, 255, 0.035); }
.pull-link {
  background: none;
  border: 0;
  padding: 0;
  color: var(--accent-text);
  text-align: left;
  cursor: pointer;
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: baseline;
}
.pull-link:hover { color: var(--text-strong); text-decoration: underline; }
.pull-link-attempt { font-size: 12px; color: var(--text-secondary); }
.outcome-text.kill { color: var(--text-secondary); }
.outcome-text.wipe { color: var(--red); }
.outcome-text.neutral { color: var(--text-dim); }

/* ── Meters (PR4 panel style) ──────────────────────────────────────────── */
.meter-panel { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.meter-panel-head {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  flex-wrap: nowrap;
  gap: 2px;
  margin-bottom: 2px;
  min-height: 0;
}
.meter-head-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 30px;
  min-width: 0;
}
.meter-picker {
  background: none;
  border: 0;
  padding: 4px 0;
  font-size: 13px;
  letter-spacing: 0.01em;
  text-transform: uppercase;
  color: var(--accent-text);
  cursor: pointer;
  white-space: nowrap;
}
.meter-picker:hover, .meter-picker[aria-expanded="true"] { color: var(--text-strong); }
.picker-arrow { font-size: 11px; }
.meter-summary { display: block; text-align: right; font-size: 13px; line-height: 1.35; min-height: 2.7em; max-height: 2.7em; overflow: hidden; overflow-wrap: anywhere; }
.seg { display: inline-flex; align-items: center; gap: 2px; }
.seg button {
  background: none;
  border: 0;
  padding: 2px 4px;
  font-size: 12px;
  color: var(--text-dim);
  text-transform: uppercase;
  cursor: pointer;
}
.seg button:hover { color: var(--text-strong); }
.seg button[aria-pressed="true"] { color: var(--accent-text); }
.overview-scope-row { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; }
#tab-summary > .overview-scope-row { margin: 0; }
.overview-scope-row .seg button { font-size: 12.5px; padding: 3px 6px; }
#pulls button.rail-trash { min-height: 40px; opacity: 0.78; }
#pulls button.rail-trash .pull-name { font-size: 13px; color: var(--text-secondary); }
#pulls button.rail-trash[aria-current="true"] .pull-name { color: var(--text); }
#pulls li.rail-trash-item { list-style: none; }
.pull-link-trash { color: var(--accent-text); opacity: 0.78; }
.pull-link-trash:hover, .pull-link-trash:focus-visible { color: var(--text-strong); opacity: 1; text-decoration: underline; }
tr.overview-row-trash { opacity: 0.86; }
.meter-cols {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 0 4px;
  border-bottom: 1px solid var(--rule);
  font-size: 11px;
  color: var(--text-dim);
  text-transform: uppercase;
  min-width: 0;
}
.meter-cols > span { flex: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.meter-cols .c-mark { width: 2px; }
.meter-cols .c-rank { width: 16px; text-align: right; }
.meter-cols .c-icon { width: 16px; }
.meter-cols .c-name { width: 160px; }
.meter-cols .c-bar { flex: 1 1 auto; min-width: 8px; }
.meter-cols .c-total { width: 100px; text-align: right; }
.meter-cols .c-ps { width: 102px; text-align: right; }
.meter-cols .c-pct { width: 46px; text-align: right; }
.meter-cols .c-oh { width: 48px; text-align: right; }
.meter-list { display: flex; flex-direction: column; min-width: 0; }
.meter-row {
  position: relative;
  transition: background-color 0.12s ease;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 3px;
  height: 29px;
  padding: 0;
  background: transparent;
  border: 0;
  border-radius: 0;
  text-align: left;
  cursor: pointer;
  color: var(--text);
  min-width: 0;
}
.meter-row-static { cursor: default; }
.meter-row:hover { background: rgba(255, 255, 255, 0.035); }
.meter-row::before {
  content: "";
  width: 2px;
  height: 24px;
  flex: none;
  background: transparent;
}
.meter-row:hover::before, .meter-row:focus-visible::before { background: var(--accent); }
.meter-row .class-icon { width: 16px; height: 16px; flex: none; border-radius: 2px; object-fit: cover; }
.meter-row .rank {
  width: 16px;
  flex: none;
  text-align: right;
  font-size: 11.5px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.meter-row .meter-bar {
  flex: 1 1 auto;
  min-width: 8px;
  display: flex;
  align-items: center;
}
.meter-row .meter-bg {
  width: 100%;
  height: 10px;
  flex: 1 1 auto;
  min-width: 8px;
  background: repeating-linear-gradient(135deg, var(--track) 0 5px, var(--hatch) 5px 6px);
  overflow: hidden;
  display: block;
}
.meter-row .meter-bg .bar-main { fill: var(--class-color); fill-opacity: 1; }
.meter-row .meter-bg .bar-oh { fill: var(--class-color); fill-opacity: 0.42; }
.meter-row .pname {
  width: 160px;
  flex: none;
  font-size: 13px;
  color: var(--class-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meter-row .meter-total,
.meter-row .meter-ps,
.meter-row .meter-pct,
.meter-row .meter-oh {
  flex: none;
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: clip;
  font-variant-numeric: tabular-nums;
}
.meter-row .meter-total { width: 100px; font-size: 12.5px; color: var(--text-strong); }
.meter-row .meter-mode-suffix { color: var(--text-secondary); font-size: 11.5px; }
.meter-row .meter-ps { width: 102px; font-size: 12px; color: var(--text-secondary); }
.meter-row .meter-pct { width: 46px; font-size: 12px; color: var(--text); }
.meter-row .meter-oh { width: 48px; font-size: 12px; color: var(--text-secondary); }

/* Picker menu + tooltip overlay */
.meter-panel-head .panel-head-text { position: relative; }
.picker-host { position: relative; display: inline-block; max-width: 100%; }
.picker-menu {
  position: absolute;
  left: 0;
  top: calc(100% + 4px);
  z-index: 60;
  min-width: 200px;
  max-width: min(320px, calc(100vw - 16px));
  max-height: 280px;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 2px;
  padding: 4px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
  text-transform: none;
}
.picker-menu.right { left: auto; right: 0; }
.picker-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 5px 8px;
  background: transparent;
  border: 0;
  border-radius: 0;
  text-align: left;
  font-size: 14px;
  color: var(--text);
  cursor: pointer;
}
.picker-item:hover, .picker-item:focus-visible { background: rgba(255, 255, 255, 0.05); color: var(--text-strong); }
.picker-item[aria-selected="true"] { box-shadow: inset 2px 0 0 var(--accent); color: var(--text-strong); }
.picker-item .picker-mark { width: 2px; height: 22px; background: transparent; flex: none; }
.picker-item[aria-selected="true"] .picker-mark { background: var(--accent); }
.tooltip-card {
  position: absolute;
  left: 0;
  top: calc(100% + 4px);
  z-index: 70;
  width: min(420px, calc(100vw - 24px));
  max-height: min(70vh, 520px);
  overflow-y: auto;
  pointer-events: none;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 2px;
  padding: 12px 14px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.6);
  font-size: 13px;
  line-height: 1.45;
  color: var(--text);
  text-transform: none;
  white-space: normal;
  text-align: left;
}
.tooltip-card.above { top: auto; bottom: calc(100% + 4px); }
.tooltip-title { font-size: 14.5px; font-weight: 700; color: var(--text-strong); margin-bottom: 4px; }
.tooltip-sub { color: var(--text-secondary); font-size: 12.5px; margin-bottom: 6px; }
.tooltip-row { display: flex; justify-content: space-between; gap: 12px; padding: 2px 0; border-bottom: 1px solid rgba(66, 73, 85, 0.35); }
.tooltip-row:last-child { border-bottom: 0; }
.tooltip-row .t-name { color: var(--text); overflow-wrap: anywhere; }
.tooltip-row .t-val { color: var(--text-strong); white-space: nowrap; font-variant-numeric: tabular-nums; }
.tooltip-muted { color: var(--text-secondary); }

/* ── Fight curve (PR4) ─────────────────────────────────────────────────── */
.fight-curve { display: flex; flex-direction: column; gap: 3px; margin-bottom: 8px; min-width: 0; }
.curve-head { display: flex; align-items: center; gap: 14px; min-height: 20px; font-size: 12.5px; }
.curve-label { color: var(--text-dim); font-size: 12px; letter-spacing: 0.02em; text-transform: uppercase; }
.curve-legend { font-size: 12.5px; }
.curve-spacer { flex: 1 1 auto; }
.curve-peaks { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.curve-chart { height: 72px; width: 100%; min-width: 0; }
.curve-chart svg { width: 100%; height: 100%; display: block; }
.curve-axis { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
.curve-base { stroke: var(--rule); stroke-width: 1; }
.curve-line { fill: none; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.curve-line.dps { stroke: var(--dps); }
.curve-line.hps { stroke: var(--hps); }

/* ── Timeline tab ──────────────────────────────────────────────────────── */
.timeline-shell { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.timeline-head-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; }
.timeline-legend { margin: 0; }
.timeline-chart { height: 230px; }
.zoom-bar { display: flex; align-items: center; gap: 10px; font-size: 13px; color: var(--accent-text); }
.curve-chart svg:focus-visible, .timeline-chart svg:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.aura-picker {
  border: 1px solid var(--border);
  background: var(--surface);
  border-radius: 2px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 420px;
  min-width: 0;
}
.aura-picker-head { display: flex; align-items: center; gap: 8px; }
.aura-presets { display: flex; flex-wrap: wrap; gap: 8px; }
.aura-presets button { background: none; border: 0; padding: 0; color: var(--text-secondary); font-size: 12px; cursor: pointer; text-transform: uppercase; }
.aura-presets button:hover { color: var(--text-strong); }
.field {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 2px;
  padding: 6px 8px;
  color: var(--text);
  font-size: 14px;
  min-width: 0;
  width: 100%;
}
.aura-list { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; }
.aura-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 3px 4px;
  background: none;
  border: 0;
  text-align: left;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
}
.aura-row:hover { color: var(--text-strong); background: rgba(255, 255, 255, 0.035); }
.aura-row[aria-selected="true"] { color: var(--text-strong); }
.aura-row .aura-mark { width: 2px; height: 18px; background: transparent; flex: none; }
.aura-row[aria-selected="true"] .aura-mark { background: var(--accent); }
.timeline-trackers { --lane-label-w: 112px; --lane-right-w: 14px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.timeline-trackers.lane-narrow, .lane-narrow { --lane-label-w: 78px; }
.lane-group { min-width: 0; }
.auras-lane-group, .aura-lane-group { min-width: 0; }
.aura-lane-head, .lane-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 12px; color: var(--text); border-top: 1px solid var(--rule); padding-top: 4px; }
.aura-name-head { border-top: 0; padding-top: 2px; margin-top: 2px; font-size: 12px; color: var(--text-secondary); }
.lane-rows { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.lane-row {
  display: grid;
  grid-template-columns: var(--lane-label-w) minmax(0, 1fr) var(--lane-right-w);
  align-items: center;
  gap: 0;
  min-width: 0;
  height: 22px;
}
.lane-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
  height: 100%;
  padding: 0 8px 0 0;
  background: none;
  border: 0;
  font: inherit;
  font-size: 11.5px;
  color: var(--text-secondary);
  text-align: left;
  overflow: hidden;
}
.lane-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--class-text, var(--text-secondary)); }
.lane-count { flex: none; color: var(--text-dim); font-size: 11px; }
button.lane-label { cursor: pointer; }
button.lane-label:hover .lane-name, button.lane-label:focus-visible .lane-name { color: var(--text-strong); }
button.lane-label:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.lane-empty { color: var(--text-dim); white-space: normal; overflow: visible; text-overflow: clip; }
.lane-plot {
  position: relative;
  min-width: 0;
  height: 20px;
  overflow: hidden;
  background: repeating-linear-gradient(135deg, rgba(29, 31, 35, 0.7) 0 5px, rgba(48, 52, 60, 0.7) 5px 6px);
}
.lane-plot-svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.aura-lane { min-width: 0; }
.aura-lane-label { z-index: 1; }
.aura-lane-svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.aura-lane-bar { fill-opacity: 0.85; }
.lane-mark { fill: var(--class-color, #40e0d0); cursor: pointer; outline: none; }
.lane-mark:hover, .lane-mark:focus { fill: var(--class-text, var(--class-color, #40e0d0)); }
.lane-mark:focus-visible { stroke: var(--text-strong); stroke-width: 0.8; }
.lane-boundary { stroke: var(--rule); stroke-width: 0.35; stroke-dasharray: 3 3; pointer-events: none; }
.lane-readout {
  margin: 3px 0 2px 0;
  padding: 3px 0 2px var(--lane-label-w);
  font-size: 11.5px;
  color: var(--text);
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.alive-chart { height: 40px; }
.alive-row { height: 40px; }
.alive-row .lane-plot.alive-chart { height: 40px; background: none; }
.alive-chart svg { width: 100%; height: 100%; display: block; }
.detail-breakdown { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.breakdown-total { font-size: 13px; }
.breakdown-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 24px; align-items: start; }
.breakdown-col { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.breakdown-col h4 { margin: 0 0 2px 0; font-size: 13px; color: var(--dispel, #40e0d0); }
.breakdown-row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 3px 0; border-bottom: 1px solid rgba(66, 73, 85, 0.28); font-size: 13px; }
.breakdown-name { min-width: 0; overflow-wrap: anywhere; }
.breakdown-count { flex: none; color: var(--text-secondary); }
.timeline-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  margin-top: 6px;
  min-width: 0;
}
.filter-btn {
  background: none;
  border: 0;
  padding: 3px 0;
  font-size: 12.5px;
  text-transform: uppercase;
  color: var(--text-dim);
  cursor: pointer;
}
.filter-btn:hover { color: var(--text-strong); }
.filter-btn[aria-pressed="true"] { color: var(--text); box-shadow: inset 0 -1px 0 currentColor; }
.filter-btn.wipe[aria-pressed="true"] { color: var(--red); }
.timeline-filters select {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 2px;
  color: var(--text);
  padding: 4px 6px;
  font-size: 13px;
  max-width: 180px;
}
.timeline-log { margin-top: 6px; min-width: 0; max-height: 420px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: #4a525e transparent; }
.events-list { max-height: min(72vh, 760px); overflow-y: auto; scrollbar-width: thin; scrollbar-color: #4a525e transparent; }
.log-head-row { position: sticky; top: 0; background: var(--bg); z-index: 2; }
.log-head-row {
  display: flex;
  gap: 10px;
  padding: 4px 4px;
  border-bottom: 1px solid var(--rule);
  font-size: 11.5px;
  color: var(--text-dim);
  text-transform: uppercase;
}
.log-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 28px;
  padding: 2px 4px;
  font-size: 13.5px;
  border-bottom: 1px solid rgba(66, 73, 85, 0.25);
  cursor: pointer;
}
.log-row:hover { background: rgba(255, 255, 255, 0.035); }
.log-row[aria-current="true"] { background: rgba(90, 130, 255, 0.12); box-shadow: inset 2px 0 0 var(--accent); }
.log-time { width: 58px; flex: none; color: var(--text-dim); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.log-label { min-width: 0; overflow-wrap: anywhere; }
.log-label.death { color: var(--red); }
.log-label.healing { color: var(--hps); }
.log-label.interrupt { color: var(--interrupt); }
.log-label.dispel { color: var(--dispel); }
.log-label.resurrect { color: var(--resurrect); }
.log-label.aura_gain { color: var(--boss-heal); }
.log-label.aura_fade { color: var(--text-secondary); }
.log-empty { padding: 18px 4px; font-size: 13.5px; color: var(--text-dim); }

/* ── Utility / consumes / events / death log ───────────────────────────── */
.utility-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 24px; align-items: start; }
.utility-panel { min-width: 0; }
.utility-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 4px; }
.utility-title { display: inline-flex; align-items: baseline; gap: 6px; background: none; border: 0; padding: 2px 0; font-size: 13px; text-transform: uppercase; color: var(--accent-text); cursor: pointer; }
.utility-title:hover { color: var(--text-strong); }
.utility-total { font-size: 13px; color: var(--text-secondary); }
.utility-row {
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 29px;
  padding: 0 2px 0 0;
  background: none;
  border: 0;
  text-align: left;
  cursor: pointer;
  color: var(--text);
}
.utility-row:hover { background: rgba(255, 255, 255, 0.035); }
.utility-row .u-rank { width: 22px; flex: none; text-align: right; font-size: 12.5px; color: var(--text-dim); }
.utility-row .u-icon { width: 20px; height: 20px; flex: none; border-radius: 2px; }
.utility-row .u-name { width: 120px; flex: none; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.utility-row .u-bar { flex: 1 1 auto; height: 10px; background: repeating-linear-gradient(135deg, var(--track) 0 5px, var(--hatch) 5px 6px); overflow: hidden; min-width: 8px; display: block; }
.utility-row .u-fill { fill: var(--class-color, var(--accent)); fill-opacity: 0.78; }
.utility-row .u-val { width: 72px; flex: none; text-align: right; font-size: 13.5px; font-variant-numeric: tabular-nums; }
.utility-detail { font-size: 12.5px; color: var(--text-secondary); padding: 0 0 4px 28px; overflow-wrap: anywhere; }
.cons-tabs { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-bottom: 8px; }
.cons-tag { font-size: 12px; color: var(--text-secondary); border: 1px solid var(--border-soft); border-radius: 2px; padding: 0 5px; }
.cons-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.cons-row { display: grid; grid-template-columns: 60px minmax(0, 1fr) auto; gap: 10px; align-items: baseline; font-size: 13.5px; padding: 3px 0; border-bottom: 1px solid rgba(66, 73, 85, 0.25); }
.cons-time { color: var(--text-dim); font-variant-numeric: tabular-nums; }
.cons-use { color: var(--text); overflow-wrap: anywhere; }
.cons-player { color: var(--class-text, var(--text-secondary)); }
.cons-view-tabs { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 4px 0 8px 0; align-items: center; }
.cons-partial { margin: 0 0 10px 0; }
.cons-overview { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cons-player-section { border-bottom: 1px solid rgba(66, 73, 85, 0.28); padding-bottom: 4px; min-width: 0; }
.cons-player-header {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 0 4px 0 2px;
  background: none;
  border: 0;
  color: var(--class-text, var(--text));
  text-align: left;
  cursor: pointer;
  font: inherit;
  font-size: 13px;
}
.cons-player-header:hover { background: rgba(255, 255, 255, 0.035); }
.cons-arrow { width: 10px; flex: none; color: var(--text-dim); font-size: 10px; }
.cons-class-icon { width: 20px; height: 20px; flex: none; border-radius: 2px; }
.cons-player-name { color: var(--class-text, var(--text)); font-size: 13.5px; min-width: 0; overflow-wrap: anywhere; }
.cons-player-total { margin-left: auto; flex: none; color: var(--text-secondary); font-size: 12.5px; }
.cons-player-body { display: flex; flex-direction: column; gap: 0; padding: 0 4px 4px 0; }
.cons-cat-row { display: flex; align-items: center; gap: 6px; min-height: 28px; padding-left: 28px; font-size: 12.5px; }
.cons-cat-name { color: var(--text); }
.cons-cat-total { margin-left: auto; color: var(--text-dim); font-size: 12px; }
.cons-item-row { display: flex; align-items: baseline; gap: 8px; min-height: 24px; padding-left: 42px; font-size: 12.5px; }
.cons-item-name { color: var(--text-secondary); }
.cons-item-times { color: var(--text-dim); font-size: 11.5px; overflow-wrap: anywhere; flex: 1 1 auto; }
.cons-item-count { margin-left: auto; flex: none; color: var(--text); font-size: 12.5px; }
.cons-dot { display: inline-block; width: 7px; height: 7px; flex: none; padding: 0; border: 0; border-radius: 1px; font-size: 0; background: var(--cons-color, #8c8c8c); }
.cons-tag.cons-flasks { --cons-color: #a335ee; }
.cons-tag.cons-elixirs { --cons-color: #1ec81e; }
.cons-tag.cons-potions { --cons-color: #ff5050; }
.cons-tag.cons-food-drink { --cons-color: #d2a55a; }
.cons-tag.cons-weapon-buffs { --cons-color: #b4b4b4; }
.cons-tag.cons-jujus { --cons-color: #00c8c8; }
.cons-tag.cons-blasted-lands { --cons-color: #c88c32; }
.cons-tag.cons-zanza { --cons-color: #ffb400; }
.cons-tag.cons-scrolls { --cons-color: #b4c8ff; }
.cons-tag.cons-engineering { --cons-color: #ff7800; }
.cons-tag.cons-bandages { --cons-color: #ffc8c8; }
.cons-tag.cons-utility { --cons-color: #c8c8c8; }
.cons-tag.cons-other { --cons-color: #8c8c8c; }
.cons-breakdown-cols { display: grid; grid-template-columns: 24px 20px minmax(120px, 1fr) minmax(90px, 220px) 70px 60px; gap: 6px; align-items: center; }
.cons-breakdown-cols span { font-size: 11px; color: var(--text-dim); text-transform: uppercase; }
.cons-breakdown-row { display: grid; grid-template-columns: 24px 20px minmax(120px, 1fr) minmax(90px, 220px) 70px 60px; gap: 6px; align-items: center; width: 100%; min-height: 36px; padding: 0; }
.cons-breakdown-row .c-name { width: auto; max-width: none; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cons-breakdown-row .c-total, .cons-breakdown-row .c-pct { text-align: right; justify-self: end; font-variant-numeric: tabular-nums; }
.cons-bar-svg { width: 100%; height: 10px; display: block; background: repeating-linear-gradient(135deg, var(--track) 0 5px, var(--hatch) 5px 6px); overflow: hidden; }
.cons-bar-svg .cons-bar-fill { fill: var(--class-color, var(--accent)); fill-opacity: 0.78; }
.cons-matrix-scroll { max-width: 100%; max-height: min(70vh, 640px); overflow: auto; border: 1px solid var(--border-soft); scrollbar-width: thin; background: var(--bg); }
.cons-matrix-table { border-collapse: separate; border-spacing: 0; min-width: max-content; width: max-content; margin: 0; }
.cons-matrix-table th, .cons-matrix-table td { min-width: 64px; padding: 6px 10px; border-bottom: 1px solid rgba(66, 73, 85, 0.3); white-space: nowrap; font-size: 12.5px; }
.cons-matrix-table thead th { position: sticky; top: 0; z-index: 3; background: var(--surface); color: var(--text-dim); font-size: 11px; text-transform: uppercase; text-align: center; }
.cons-matrix-table .cons-matrix-player { position: sticky; left: 0; z-index: 2; background: var(--bg); text-align: left; min-width: 180px; }
.cons-matrix-table thead .cons-matrix-player { z-index: 4; background: var(--surface); }
.cons-matrix-player-btn { display: inline-flex; align-items: center; gap: 6px; background: none; border: 0; padding: 0; color: var(--class-text, var(--text)); font: inherit; font-size: 12.5px; cursor: pointer; text-align: left; }
.cons-matrix-player-btn:hover .cons-matrix-player-name { text-decoration: underline; }
.cons-matrix-player-name { color: var(--class-text, var(--text)); }
.cons-matrix-cell { text-align: right; font-variant-numeric: tabular-nums; }
.cons-matrix-cell.zero { color: var(--text-dim); }
.cons-matrix-total { color: var(--text-strong); font-weight: 700; }
.cons-timeline-body { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 16px; align-items: start; min-width: 0; }
.cons-sidebar { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px; background: var(--surface); border: 1px solid var(--border-soft); border-radius: 2px; }
.cons-sidebar-label { font-size: 10px; letter-spacing: 0.08em; color: var(--text-dim); text-transform: uppercase; }
.cons-mode-row { display: flex; gap: 12px; flex-wrap: wrap; }
.cons-sidebar-rule { height: 1px; background: var(--rule); margin: 2px 0; }
.cons-cat-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cons-cat-option { display: flex; align-items: center; gap: 6px; width: 100%; min-height: 28px; padding: 2px 4px; background: none; border: 0; color: var(--text-secondary); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.cons-cat-option:hover { background: rgba(255, 255, 255, 0.05); color: var(--text-strong); }
.cons-cat-option.tracked { color: var(--text-strong); }
.cons-sidebar-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.cons-timeline-chart { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.cons-combined-note { font-size: 11.5px; color: var(--text-secondary); line-height: 1.35; margin-bottom: 4px; }
.cons-axis-row { height: 22px; }
.cons-time-axis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); align-items: center; height: 20px; background: none; overflow: visible; font-size: 11px; color: var(--text-dim); }
.cons-axis-tick { white-space: nowrap; text-align: left; }
.cons-axis-tick:nth-child(2), .cons-axis-tick:nth-child(3), .cons-axis-tick:nth-child(4) { text-align: center; }
.cons-axis-tick:nth-child(5) { text-align: right; }
.consume-cat-group .lane-head { align-items: center; }
.consume-cat-group .cons-dot { margin-right: 2px; }
.cons-plot { height: 20px; }
.cons-bar { fill: var(--class-color, #ffd159); fill-opacity: 0.82; cursor: pointer; outline: none; }
.cons-bar:hover, .cons-bar:focus { fill-opacity: 1; }
.cons-bar:focus-visible { stroke: var(--text-strong); stroke-width: 0.8; }
.cons-tick { fill: var(--class-color, #ffd159); }
.cons-tick:hover, .cons-tick:focus { fill: var(--class-text, var(--class-color, #ffd159)); }
.cons-detail-cat { display: flex; align-items: center; gap: 6px; margin-top: 6px; font-size: 13px; color: var(--text); }
.cons-detail-cat-total { color: var(--text-dim); font-size: 12px; }
.cons-detail-item { display: flex; align-items: baseline; gap: 8px; padding-left: 16px; font-size: 12.5px; }
.cons-detail-item-name { color: var(--text-secondary); }
.cons-detail-item-times { color: var(--text-dim); font-size: 11.5px; overflow-wrap: anywhere; flex: 1 1 auto; }
.cons-detail-item-count { margin-left: auto; flex: none; color: var(--text); }
.events-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-bottom: 8px; }
.events-more { margin-top: 8px; }
.deathlog-row { cursor: pointer; }
.deathlog-table th:first-child, .deathlog-table td:first-child { width: 92px; white-space: nowrap; }
.deathlog-table td:nth-child(2) { min-width: 200px; }
.death-player-wrap { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.death-player { font-size: 14px; }
.death-encounter { font-size: 12px; color: var(--text-dim); }
.deathlog-row .death-player { color: var(--class-text, var(--text)); }
.deathlog-window { margin: 6px 0 10px; padding: 8px 0 2px; border-top: 1px solid var(--border-soft); }
.deathlog-cap { font-size: 12.5px; color: var(--text-secondary); margin: 4px 0; }
.death-dead { color: var(--red); }
.partial-note { font-size: 12.5px; color: var(--text-dim); margin-top: 4px; }

/* ── Detail dialog (PR4 detail panel) ──────────────────────────────────── */
.detail-dialog {
  width: min(1040px, calc(100vw - 24px));
  max-height: min(92vh, 980px);
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 2px;
  background: var(--bg);
  color: var(--text);
}
.detail-dialog::backdrop { background: rgba(0, 0, 0, 0.62); }
.detail-dialog.cls-warrior { --class-color: #c79c6e; --class-text: #ffe0be; }
.detail-dialog.cls-paladin { --class-color: #f58cba; --class-text: #ffd6eb; }
.detail-dialog.cls-hunter { --class-color: #abd473; --class-text: #dcffb2; }
.detail-dialog.cls-rogue { --class-color: #fff569; --class-text: #fffabe; }
.detail-dialog.cls-priest { --class-color: #ffffff; --class-text: #ffffff; }
.detail-dialog.cls-shaman { --class-color: #0070de; --class-text: #a6dcff; }
.detail-dialog.cls-mage { --class-color: #69ccf0; --class-text: #beeeff; }
.detail-dialog.cls-warlock { --class-color: #9482c9; --class-text: #d8caff; }
.detail-dialog.cls-druid { --class-color: #ff7d0a; --class-text: #ffc896; }
.detail-shell { display: flex; flex-direction: column; max-height: inherit; min-width: 0; }
.detail-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--rule);
  background: var(--surface);
}
.detail-heading { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
#detail-icon { width: 24px; height: 24px; border-radius: 2px; }
#detail-title { font-family: var(--font-cond); font-weight: 500; font-size: 21px; color: var(--class-text); overflow-wrap: anywhere; }
.detail-class { font-size: 12.5px; color: var(--text-secondary); }
.detail-body { padding: 14px 16px 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.detail-stats { display: flex; flex-wrap: wrap; gap: 6px 24px; padding-bottom: 10px; border-bottom: 1px solid var(--border-soft); }
.detail-section { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.detail-section h3 { font-family: var(--font-cond); font-weight: 500; font-size: 17px; color: var(--text-strong); text-transform: uppercase; letter-spacing: 0.02em; }
.section-sub { font-size: 12.5px; color: var(--text-secondary); }
.taken-source { display: flex; justify-content: space-between; gap: 10px; padding: 6px 0 2px; font-size: 13.5px; color: var(--text); }
.taken-source .src-total { color: var(--text-secondary); white-space: nowrap; }
.taken-group { margin-bottom: 8px; }
.death-recap { border: 1px solid var(--border-soft); border-radius: 2px; background: var(--surface); padding: 6px 10px; }
.death-recap summary { cursor: pointer; display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; font-size: 13px; }
.recap-time { color: var(--text-dim); font-variant-numeric: tabular-nums; }
.recap-label { color: var(--text-dim); }
.recap-val { color: var(--text); }
.team-tag { display: inline-block; margin-left: 5px; font-size: 11px; color: var(--text-dim); border: 1px solid var(--border-soft); padding: 0 3px; border-radius: 2px; text-transform: uppercase; }
.pet-tag { margin-left: 5px; font-size: 10.5px; color: var(--text-dim); border: 1px solid var(--border-soft); padding: 0 3px; }
.crit-tag::after { content: " crit"; color: var(--big-hit); font-size: 11px; }
.recap-type.heal { color: var(--hps); }
.recap-type.dmg { color: var(--text); }
.share-cell { display: inline-flex; align-items: center; gap: 6px; justify-content: flex-end; }
.mini-bar { width: 46px; height: 4px; background: var(--track); overflow: hidden; }
.mini-fill { fill: var(--class-color, var(--accent)); }
.detail-empty { padding: 8px 0; }

/* ── Deaths / pets simple lists ────────────────────────────────────────── */
.buff-block { border-top: 1px solid var(--border-soft); padding: 6px 0; }
.buff-block:first-of-type { border-top: 0; }
.buff-block > summary { cursor: pointer; list-style-position: inside; font-size: 13px; color: var(--text); padding: 2px 0; }
.buff-block > summary:hover { color: var(--text-strong); }
.buff-block[open] > summary { margin-bottom: 4px; }
.plain-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.plain-list li { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 4px 0; border-bottom: 1px solid rgba(66, 73, 85, 0.25); font-size: 13.5px; }
.plain-list .muted { color: var(--text-secondary); font-size: 12.5px; }
.plain-list .who { color: var(--class-text, var(--text)); }

/* ── Upload/home shared bits that live in this sheet ───────────────────── */
code { font-family: var(--font-reg); font-size: 0.92em; color: var(--text); }

/* ── Responsive ────────────────────────────────────────────────────────── */
@media (min-width: 1600px) {
  :root { --pad-x: 28px; --rail-w: 276px; --rail-gap: 28px; }
  .meters, .lower { gap: 32px; }
}
@media (max-width: 1100px) {
  :root { --rail-w: 200px; --rail-gap: 16px; }
  .meters { gap: 16px; }
  .meter-cols, .meter-row { gap: 3px; }
  .meter-cols { font-size: 9.5px; }
  .meter-cols .c-mark, .meter-cols .c-rank, .meter-cols .c-icon,
  .meter-row::before, .meter-row .rank, .meter-row .class-icon { display: none; }
  .meter-cols .c-name, .meter-row .pname { width: 96px; }
  .meter-row .pname { font-size: 12px; }
  .meter-cols .c-total, .meter-row .meter-total { width: 80px; }
  .meter-cols .c-ps, .meter-row .meter-ps { width: 86px; }
  .meter-cols .c-pct, .meter-row .meter-pct { width: 38px; }
  .meter-cols .c-oh, .meter-row .meter-oh { width: 40px; }
  .meter-row .meter-total, .meter-row .meter-ps, .meter-row .meter-pct, .meter-row .meter-oh { font-size: 10px; }
  .meter-row .meter-mode-suffix { display: none; }
  .utility-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 860px) {
  .app { padding: 12px 12px 24px; }
  .tabs { flex-wrap: wrap; overflow-x: visible; gap: 2px 16px; }
  .body-row { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .rail { position: static; max-height: none; gap: 4px; }
  .rail-title { font-size: 17px; }
  .rail-fights { max-height: none; overflow: visible; }
  #pulls { flex-direction: row; gap: 6px; overflow-x: auto; overflow-y: hidden; max-height: none; padding-bottom: 4px; scrollbar-width: thin; }
  #pulls li { flex: 0 0 auto; max-width: 210px; }
  #pulls button { padding: 5px 8px 5px 10px; border-left: 0; min-height: 0; }
  #pulls button.rail-group { min-height: 0; padding: 5px 8px 5px 10px; }
  #pulls button[aria-current="true"]::before { top: 4px; bottom: 4px; }
  #pulls button.rail-group[aria-current="true"]::before { top: 4px; bottom: 4px; }
  .pull-name { font-size: 14px; }
  .pull-meta { font-size: 11.5px; }
  .rail-status { padding-top: 0; }
  .meters, .lower { grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .overview-chart-wrap { height: 220px; }
  .fight-curve .curve-chart, .fight-curve .curve-chart { height: 60px; }
  .timeline-chart { height: 200px; }
  .utility-grid { grid-template-columns: minmax(0, 1fr); }
  .breakdown-cols { grid-template-columns: minmax(0, 1fr); }
  .cons-timeline-body { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .cons-breakdown-cols, .cons-breakdown-row { grid-template-columns: 20px 18px minmax(0, 1fr) 50px 38px 38px; gap: 4px; }
  .hero h1, .hero-title .card-title, .fight-head .fight-title { font-size: 21px; }
}
@media (min-width: 481px) and (max-width: 860px) {
  .meter-cols .c-name, .meter-row .pname { width: 160px; }
}

@media (max-width: 640px) {
  table.data.overview-table { display: block; width: 100%; border-collapse: collapse; }
  table.data.overview-table thead { display: none; }
  table.data.overview-table tbody { display: block; width: 100%; }
  table.data.overview-table tr {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr) minmax(0, 1fr) auto;
    grid-template-areas: "pull boss boss result" ". dur dps deaths";
    gap: 4px 8px;
    padding: 9px 2px;
    border-bottom: 1px solid var(--border-soft);
    width: 100%;
    min-width: 0;
  }
  table.data.overview-table td {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: flex-start;
    gap: 1px;
    padding: 0;
    border: 0;
    white-space: nowrap;
    overflow-wrap: normal;
    font-size: 12px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  table.data.overview-table td::before {
    content: attr(data-label);
    font-size: 10px;
    letter-spacing: 0;
    color: var(--text-dim);
    text-transform: uppercase;
    white-space: nowrap;
  }
  table.data.overview-table td:nth-child(1) { grid-area: pull; align-items: flex-start; padding-top: 2px; color: var(--text-dim); font-size: 12px; }
  table.data.overview-table td:nth-child(1)::before { display: none; }
  table.data.overview-table td:nth-child(2) { grid-area: boss; white-space: normal; overflow: visible; overflow-wrap: anywhere; }
  table.data.overview-table td:nth-child(2)::before { display: none; }
  table.data.overview-table td:nth-child(3) { grid-area: result; align-items: flex-end; font-size: 12.5px; }
  table.data.overview-table td:nth-child(3)::before { display: none; }
  table.data.overview-table td:nth-child(4) { grid-area: dur; font-size: 11.5px; }
  table.data.overview-table td:nth-child(5) { grid-area: dps; font-size: 11px; }
  table.data.overview-table td:nth-child(6) { display: none; }
  table.data.overview-table td:nth-child(7) { grid-area: deaths; font-size: 11.5px; align-items: flex-end; }
  table.data.overview-table .pull-link { font-size: 14px; padding: 0; margin: 0; white-space: normal; overflow-wrap: anywhere; }
  table.data.overview-table .pull-link-attempt { display: block; font-size: 11px; white-space: nowrap; }
  #overview-pulls .table-scroll { overflow-x: hidden; }
}

@media (max-width: 480px) {
  .app { padding: 10px 10px 20px; }
  .tabs { gap: 16px; }
  .tab-btn { font-size: 13px; }
  .topbar { gap: 6px 10px; }
  .brand-name { font-size: 19px; }
  .meter-cols {
    display: grid;
    grid-template-columns: 14px minmax(0, 1fr) 86px 38px 44px;
    grid-template-areas: "hname hname hname htotal htotal" ". . hps hpct hoh";
    gap: 1px 3px;
    font-size: 9.5px;
  }
  .meter-cols .c-mark, .meter-cols .c-rank, .meter-cols .c-icon, .meter-cols .c-bar { display: none; }
  .meter-cols .c-name { grid-area: hname; width: auto; }
  .meter-cols .c-total { grid-area: htotal; width: auto; }
  .meter-cols .c-ps { grid-area: hps; width: auto; }
  .meter-cols .c-pct { grid-area: hpct; width: auto; }
  .meter-cols .c-oh { grid-area: hoh; width: auto; }
  .meter-row {
    display: grid;
    height: auto;
    min-height: 48px;
    padding: 4px 0;
    row-gap: 2px;
    column-gap: 3px;
    align-items: center;
    grid-template-columns: 14px minmax(0, 1fr) 86px 38px 44px;
    grid-template-areas:
      "icon name name total total"
      ". bar ps pct oh";
  }
  .meter-row::before { display: none; }
  .meter-row .rank { display: none; }
  .meter-row .class-icon { display: block; grid-area: icon; width: 14px; height: 14px; }
  .meter-row .pname { grid-area: name; width: auto; font-size: 13px; }
  .meter-row .meter-bar { grid-area: bar; width: auto; }
  .meter-row .meter-total { grid-area: total; width: auto; font-size: 10.5px; }
  .meter-row .meter-ps { grid-area: ps; width: auto; font-size: 10px; }
  .meter-row .meter-pct { grid-area: pct; width: auto; font-size: 10px; }
  .meter-row .meter-oh { grid-area: oh; width: auto; font-size: 10px; }
  .meter-row .meter-mode-suffix { display: none; }
  table.data { font-size: 12.5px; }
  table.data th, table.data td { padding-right: 5px; }
  .utility-row .u-name { width: 86px; font-size: 13px; }
  .utility-row .u-val { width: 58px; }
  .topic-desc { font-size: 13px; }
  .panel-head h2 { font-size: 19px; }

}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
  .live-dot { animation: none; }
}

/* ── Loot ──────────────────────────────────────────────────────────────── */
.pull-loot { margin-top: 14px; }
.loot-drop-panel { padding: 14px 18px 16px; }
.loot-tab-body { display: flex; flex-direction: column; gap: 16px; }
.loot-tab-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.loot-tab-title { font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-secondary); }
.loot-group { border: 1px solid var(--border-soft); background: var(--surface); }
.loot-group-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 10px 14px 8px; border-bottom: 1px solid var(--border-soft); flex-wrap: wrap; }
.loot-boss { font-size: 15px; color: var(--text-strong); overflow-wrap: anywhere; }
.loot-source-note { flex: none; font-size: 10.5px; letter-spacing: 0.05em; text-transform: uppercase; color: var(--text-dim); border: 1px solid var(--border-soft); padding: 1px 4px; }
.loot-list { display: flex; flex-direction: column; }
.loot-item-wrap { border-bottom: 1px solid var(--border-soft); }
.loot-item-wrap:last-child { border-bottom: 0; }
.loot-item { width: 100%; display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; align-items: baseline; gap: 8px; padding: 8px 14px; background: transparent; border: 0; text-align: left; cursor: pointer; color: var(--text); }
.loot-item:hover { background: var(--surface-raised); }
.loot-item[aria-expanded="true"] { background: var(--surface-raised); }
.loot-caret { color: var(--text-secondary); font-size: 12px; text-align: center; }
.loot-name { min-width: 0; overflow-wrap: anywhere; }
.loot-q-0 { color: #9d9d9d; }
.loot-q-1 { color: #ffffff; }
.loot-q-2 { color: #1eff00; }
.loot-q-3 { color: #4f9cff; }
.loot-q-4 { color: #c77dff; }
.loot-q-5 { color: #ff8000; }
.loot-q-6 { color: #e6cc80; }
.loot-winner { text-align: right; overflow-wrap: anywhere; font-size: 13px; }
.loot-none { color: var(--text-secondary); }
.loot-rolling { color: var(--accent-text); }
.loot-detail { padding: 6px 14px 10px 40px; background: var(--surface-sunken); border-top: 1px solid var(--border-soft); }
.loot-players { display: flex; flex-direction: column; }
.loot-player-row { display: grid; grid-template-columns: minmax(0, 1fr) 108px 44px; gap: 10px; align-items: baseline; padding: 3px 0; font-size: 13px; border-bottom: 1px solid rgba(72, 80, 94, 0.35); }
.loot-player-row:last-child { border-bottom: 0; }
.loot-player-name { overflow-wrap: anywhere; }
.loot-player-winner { font-weight: 700; }
.loot-player-choice { color: var(--text-secondary); white-space: nowrap; }
.choice-need { color: #4cd964; }
.choice-greed { color: #f2bf33; }
.choice-de { color: #b38bff; }
.choice-pass { color: var(--text-dim); }
.loot-player-roll { text-align: right; font-variant-numeric: tabular-nums; color: var(--text); }
.loot-note { padding: 10px 14px; color: var(--text-secondary); font-size: 13px; }
@media (max-width: 640px) {
  .loot-drop-panel { padding: 12px 13px 14px; }
  .loot-item { grid-template-columns: 16px minmax(0, 1fr); padding: 8px 10px; }
  .loot-winner { grid-column: 2; text-align: left; }
  .loot-detail { padding: 6px 10px 10px 24px; }
  .loot-player-row { grid-template-columns: minmax(0, 1fr) auto auto; gap: 8px; }
}

/* ── Gear tab ───────────────────────────────────────────────────────────── */
.gear-panel, .gear-grid-panel { padding: 14px 18px 16px; }
.gear-panel .panel-head, .gear-grid-panel .panel-head { margin-bottom: 4px; }
.gear-note { font-size: 12px; line-height: 1.45; color: var(--text-secondary); margin: 2px 0 10px; overflow-wrap: anywhere; }
.gear-note-line { margin-bottom: 3px; }
.gear-how { font-size: 11.5px; color: var(--text-dim); }
.gear-how summary {
  display: inline-block;
  cursor: pointer;
  color: var(--accent-text);
  user-select: none;
}
.gear-how[open] summary { margin-bottom: 3px; }
.gear-how-body { color: var(--text-secondary); max-width: 78ch; }
.gear-how-body p { margin: 3px 0; }
.gear-list { display: flex; flex-direction: column; border-top: 1px solid var(--border-soft); }
.gear-player { border-bottom: 1px solid var(--border-soft); min-width: 0; }
.gear-row {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 6px;
  background: transparent;
  border: 0;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.gear-row:hover { background: var(--surface-raised); }
.gear-row[aria-expanded="true"] { background: var(--surface-raised); }
.gear-row-empty { cursor: default; }
.gear-row-empty:hover { background: transparent; }
.gear-row-top { position: relative; display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 12px; min-width: 0; padding-left: 22px; }
.gear-row-empty .gear-row-top { padding-left: 0; }
.gear-caret { position: absolute; left: 0; top: 0; color: var(--text-secondary); font-size: 12px; width: 10px; }
.gear-player-name { font-size: 14px; overflow-wrap: anywhere; min-width: 0; }
.gear-avg, .gear-missing, .gear-row-extra { font-size: 12px; color: var(--text-secondary); overflow-wrap: anywhere; }
.gear-missing.has-missing { color: #ffb86c; }
.gear-missing.none { color: var(--text-dim); }
.gear-changed { color: var(--accent-text); }
.gear-row-buffs { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 6px; padding-left: 22px; min-width: 0; }
.gear-muted { color: var(--text-dim); font-size: 12px; }
.gear-buff-chip {
  display: inline-block;
  font-size: 11px;
  line-height: 1.35;
  padding: 1px 6px;
  border: 1px solid var(--border-soft);
  background: var(--surface-sunken);
  color: var(--text);
  overflow-wrap: anywhere;
  max-width: 100%;
}
.gear-loss { font-size: 12px; color: #ff9a9f; overflow-wrap: anywhere; }
.gear-detail {
  padding: 8px 10px 14px 28px;
  background: var(--surface-sunken);
  border-top: 1px solid var(--border-soft);
  min-width: 0;
}
.gear-section-label {
  font-size: 10.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
  margin: 10px 0 4px;
}
.gear-missing-list { font-size: 12px; margin-bottom: 4px; overflow-wrap: anywhere; }
.gear-missing-list.has-missing { color: #ffb86c; }
.gear-slot-list { display: flex; flex-direction: column; }
.gear-slot-row {
  display: grid;
  grid-template-columns: 84px minmax(0, 1fr) minmax(0, 1.1fr);
  gap: 2px 10px;
  padding: 4px 0;
  border-bottom: 1px solid rgba(72, 80, 94, 0.35);
  font-size: 12.5px;
  align-items: baseline;
  min-width: 0;
}
.gear-slot-row:last-child { border-bottom: 0; }
.gear-slot-name { color: var(--text-secondary); white-space: nowrap; }
.gear-slot-main { min-width: 0; overflow-wrap: anywhere; }
.gear-item-name { overflow-wrap: anywhere; }
.gear-item-ilvl { color: var(--text-dim); font-size: 11.5px; white-space: nowrap; margin-left: 6px; }
.gear-slot-meta { color: var(--text-secondary); font-size: 11.5px; overflow-wrap: anywhere; min-width: 0; }
.gear-q-0 { color: #9d9d9d; }
.gear-q-1 { color: #ffffff; }
.gear-q-2 { color: #1eff00; }
.gear-q-3 { color: #4f9cff; }
.gear-q-4 { color: #c77dff; }
.gear-q-5 { color: #ff8000; }
.gear-q-6 { color: #e6cc80; }
.gear-q-7 { color: #e6cc80; }
.gear-talent-list { display: flex; flex-direction: column; }
.gear-talent-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 3px 0;
  border-bottom: 1px solid rgba(72, 80, 94, 0.35);
  font-size: 12.5px;
  min-width: 0;
}
.gear-talent-row:last-child { border-bottom: 0; }
.gear-talent-name { overflow-wrap: anywhere; min-width: 0; }
.gear-talent-rank { color: var(--text-secondary); white-space: nowrap; }
.gear-enchant-missing { color: #ffb86c; }
.gear-changes { margin-bottom: 4px; }
.gear-change-row { font-size: 12px; color: var(--text); overflow-wrap: anywhere; padding: 2px 0; }
.gear-credit {
  margin-top: 10px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-dim);
  overflow-wrap: anywhere;
}
.gear-credit a, .detail-gear-link { color: var(--accent-text); text-decoration: underline; }
.gear-credit-note { margin-top: 2px; }
.gear-loading { margin-bottom: 12px; }
.gear-grid-panel { margin-top: 18px; }
.gear-grid-scroll { width: 100%; overflow-x: auto; min-width: 0; }
table.gear-grid { width: 100%; border-collapse: collapse; font-size: 12px; }
table.gear-grid th {
  text-align: left;
  vertical-align: bottom;
  font-weight: 400;
  font-size: 11px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--text-dim);
  padding: 5px 8px 5px 0;
  border-bottom: 1px solid var(--rule);
  min-width: 150px;
}
table.gear-grid th:first-child { min-width: 110px; }
table.gear-grid td {
  padding: 7px 8px 7px 0;
  border-bottom: 1px solid rgba(66, 73, 85, 0.35);
  vertical-align: top;
  min-width: 150px;
}
table.gear-grid td.gear-grid-player-cell { min-width: 110px; font-size: 13px; overflow-wrap: anywhere; }
table.gear-grid tr:last-child td { border-bottom: 0; }
.gear-grid-boss { display: block; color: var(--text); text-transform: none; font-size: 12px; overflow-wrap: anywhere; }
.gear-grid-pull { display: block; color: var(--text-dim); font-size: 10.5px; white-space: nowrap; }
.gear-grid-cell-inner { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 6px; }
.gear-grid-cell-inner .gear-loss { flex-basis: 100%; }
@media (max-width: 760px) {
  .gear-panel, .gear-grid-panel { padding: 12px 12px 14px; }
  .gear-detail { padding: 8px 10px 12px 16px; }
  .gear-slot-row { grid-template-columns: 74px minmax(0, 1fr); gap: 2px 8px; }
  .gear-slot-meta { grid-column: 2; }
  .gear-grid-scroll { overflow-x: visible; }
  table.gear-grid { display: block; width: 100%; }
  table.gear-grid thead { display: none; }
  table.gear-grid tbody { display: block; width: 100%; }
  table.gear-grid tr.gear-grid-row {
    display: block;
    width: 100%;
    border: 1px solid var(--border-soft);
    background: var(--surface);
    margin-bottom: 10px;
    padding: 8px 10px;
  }
  table.gear-grid td { display: block; min-width: 0; width: auto; border: 0; padding: 5px 0; }
  table.gear-grid td.gear-grid-player-cell {
    border-bottom: 1px solid var(--border-soft);
    padding: 0 0 5px;
    margin-bottom: 2px;
    min-width: 0;
  }
  table.gear-grid td.gear-grid-cell { border-top: 1px solid rgba(72, 80, 94, 0.35); }
  table.gear-grid td.gear-grid-cell::before {
    content: attr(data-label);
    display: block;
    font-size: 10.5px;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--text-dim);
    margin-bottom: 2px;
  }
}
@media (max-width: 480px) {
  .gear-row { padding: 8px 2px; }
  .gear-row-top { padding-left: 16px; }
  .gear-row-empty .gear-row-top { padding-left: 0; }
  .gear-row-buffs { padding-left: 16px; }
  .gear-player-name { font-size: 13.5px; }
  .gear-slot-row { grid-template-columns: 74px minmax(0, 1fr); }
}
`;
