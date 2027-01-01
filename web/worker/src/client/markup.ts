// Static report page markup. All log-derived content is added at runtime with
// textContent; this markup contains only structure and fixed labels.
export const REPORT_BODY = String.raw`
<div class="app">
  <header class="topbar">
    <div class="brand-wrap">
      <a class="brand-name" href="/">COMBATSCRIBE</a>
      <span id="report-live-badge" class="live-badge" hidden><span class="live-dot" aria-hidden="true"></span>LIVE</span>
    </div>
    <div class="topbar-right">
      <a class="top-link" href="/">Sessions</a>
      <span id="last-updated" class="last-updated" aria-live="off" hidden></span>
    </div>
  </header>
  <div class="tabs-row">
    <nav id="pull-tabs" class="tabs" role="tablist" aria-label="Report views" hidden>
      <button id="tab-btn-summary" class="tab-btn" type="button" role="tab" data-tab="summary" aria-selected="false" aria-controls="tab-summary" hidden>Summary</button>
      <button id="tab-btn-meters" class="tab-btn" type="button" role="tab" data-tab="meters" aria-selected="true" aria-controls="tab-meters">Damage &amp; Healing</button>
      <button id="tab-btn-utility" class="tab-btn" type="button" role="tab" data-tab="utility" aria-selected="false" aria-controls="tab-utility">Utility</button>
      <button id="tab-btn-deathlog" class="tab-btn" type="button" role="tab" data-tab="deathlog" aria-selected="false" aria-controls="tab-deathlog">Death Log</button>
      <button id="tab-btn-timeline" class="tab-btn" type="button" role="tab" data-tab="timeline" aria-selected="false" aria-controls="tab-timeline">Timeline</button>
      <button id="tab-btn-consumes" class="tab-btn" type="button" role="tab" data-tab="consumes" aria-selected="false" aria-controls="tab-consumes">Consumes</button>
      <button id="tab-btn-gear" class="tab-btn" type="button" role="tab" data-tab="gear" aria-selected="false" aria-controls="tab-gear" hidden>Gear</button>
      <button id="tab-btn-loot" class="tab-btn" type="button" role="tab" data-tab="loot" aria-selected="false" aria-controls="tab-loot" hidden>Loot</button>
      <button id="tab-btn-events" class="tab-btn" type="button" role="tab" data-tab="events" aria-selected="false" aria-controls="tab-events">Events</button>
    </nav>
    <div class="tabs-rule" aria-hidden="true"></div>
  </div>
  <div class="body-row">
    <aside class="rail" aria-label="Fight navigation">
      <div class="rail-label">SESSION</div>
      <div id="rail-session-title" class="rail-title">Loading session</div>
      <div id="rail-session-meta" class="rail-meta"></div>
      <div class="rail-label">FIGHTS</div>
      <div class="rail-fights">
        <ul id="pulls" aria-label="Fights"></ul>
      </div>
      <div id="status" class="rail-status" role="status" aria-live="polite">Loading...</div>
    </aside>
    <main class="main">
      <div id="summary" aria-label="Encounter summary"></div>
      <div id="overview-scope-top" class="overview-scope-host"></div>
      <div id="pull-loot" class="pull-loot" hidden></div>

      <div id="tab-summary" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-summary" hidden>
        <section class="panel timeline-panel overview-timeline" aria-labelledby="overview-timeline-title">
          <div class="panel-head">
            <div class="panel-head-text">
              <h2 id="overview-timeline-title">RAID TIMELINE</h2>
              <span id="overview-timeline-sub" class="panel-sub"></span>
            </div>
            <span id="overview-timeline-note" class="panel-note">Rates are per pull · hover or use arrow keys</span>
          </div>
          <p id="overview-timeline-caption" class="timeline-caption">Boss fights only, time between pulls is not shown</p>
          <div id="overview-timeline-legend" class="legend" role="group" aria-label="Raid timeline series">
            <button class="legend-btn s-dps" type="button" data-overview-series="dps" aria-pressed="true"><span class="dot"></span>Raid DPS</button>
            <button class="legend-btn s-hps" type="button" data-overview-series="hps" aria-pressed="true"><span class="dot"></span>Raid HPS</button>
            <button class="legend-btn s-dtps" type="button" data-overview-series="dtps" aria-pressed="true"><span class="dot"></span>Raid DTPS</button>
            <button class="legend-btn s-deaths" type="button" data-overview-series="deaths" aria-pressed="true"><span class="dot"></span>Deaths</button>
            <button class="legend-btn s-trash" type="button" data-overview-series="trash" aria-pressed="true" hidden><span class="dot"></span>Trash</button>
          </div>
          <div id="overview-timeline-chart" class="chart-wrap overview-chart-wrap"></div>
          <div id="overview-timeline-readout" class="readout idle">Hover or focus the chart to read rates by fight. Activate a pull band to open that pull.</div>
        </section>
        <div id="overview-scope-row" class="overview-scope-row" hidden>
          <span class="rail-label">SHOW</span>
          <div id="overview-scope" class="seg" role="group" aria-label="Overview fights">
            <button type="button" data-overview-scope="bosses" aria-pressed="true">Bosses</button>
            <button type="button" data-overview-scope="trash" aria-pressed="false">Trash</button>
            <button type="button" data-overview-scope="all" aria-pressed="false">All</button>
          </div>
        </div>
        <section id="overview-pulls-panel" class="panel" aria-labelledby="overview-pulls-title">
          <div class="panel-head">
            <div class="panel-head-text">
              <h2 id="overview-pulls-title">PULLS</h2>
              <span id="overview-progress" class="panel-sub"></span>
            </div>
          </div>
          <div id="overview-pulls"></div>
        </section>
        <section class="meters" aria-label="Combined damage and healing meters">
          <article class="panel meter-panel" aria-labelledby="overview-damage-title">
            <div class="panel-head meter-panel-head">
              <div class="meter-head-top">
                <div class="panel-head-text">
                  <h2 id="overview-damage-title" class="sr-only">Combined damage</h2>
                  <button id="overview-damage-picker" class="meter-picker" type="button" data-picker="overview-damage" aria-haspopup="listbox" aria-expanded="false">DAMAGE DONE <span class="picker-arrow" aria-hidden="true">v</span></button>
                </div>
              </div>
              <span id="overview-damage-sub" class="panel-sub meter-summary"></span>
            </div>
            <div class="meter-cols" data-cols="overview-damage" aria-hidden="true"></div>
            <div id="overview-damage" class="meter-list"></div>
          </article>
          <article class="panel meter-panel" aria-labelledby="overview-healing-title">
            <div class="panel-head meter-panel-head">
              <div class="meter-head-top">
                <div class="panel-head-text">
                  <h2 id="overview-healing-title" class="sr-only">Combined healing</h2>
                  <button id="overview-healing-picker" class="meter-picker" type="button" data-picker="overview-healing" aria-haspopup="listbox" aria-expanded="false">HEALING <span class="picker-arrow" aria-hidden="true">v</span></button>
                </div>
                <div class="seg" role="group" aria-label="Healing value">
                  <button id="overview-heal-effective" type="button" data-heal-mode="effective" aria-pressed="true">Effective</button>
                  <button id="overview-heal-raw" type="button" data-heal-mode="raw" aria-pressed="false">Raw</button>
                </div>
              </div>
              <span id="overview-healing-sub" class="panel-sub meter-summary"></span>
            </div>
            <div class="meter-cols" data-cols="overview-healing" aria-hidden="true"></div>
            <div id="overview-healing" class="meter-list"></div>
          </article>
        </section>
        <section class="panel" aria-labelledby="overview-deaths-title">
          <div class="panel-head">
            <div class="panel-head-text">
              <h2 id="overview-deaths-title">DEATHS BY PLAYER</h2>
              <span id="overview-deaths-sub" class="panel-sub"></span>
            </div>
          </div>
          <div id="overview-deaths"></div>
        </section>
      </div>

      <div id="pull-view" hidden>
        <section id="tab-meters" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-meters">
          <section id="fight-curve" class="fight-curve" aria-label="Fight curve">
            <div class="curve-head">
              <span class="curve-label">FIGHT CURVE</span>
              <span class="curve-legend s-dps">DPS</span>
              <span class="curve-legend s-hps">HPS</span>
              <span class="curve-spacer"></span>
              <span id="curve-peaks" class="curve-peaks"></span>
            </div>
            <div id="fight-curve-chart" class="curve-chart"></div>
            <div class="curve-axis"><span>0:00</span><span id="curve-duration"></span></div>
          </section>
          <div class="meters" aria-label="Damage and healing meters">
            <article class="panel meter-panel" aria-labelledby="damage-title">
              <div class="panel-head meter-panel-head">
                <div class="meter-head-top">
                  <div class="panel-head-text">
                    <h2 id="damage-title" class="sr-only">Damage</h2>
                    <button id="damage-picker" class="meter-picker" type="button" data-picker="damage" aria-haspopup="listbox" aria-expanded="false">DAMAGE DONE <span class="picker-arrow" aria-hidden="true">v</span></button>
                  </div>
                </div>
                <span id="damage-sub" class="panel-sub meter-summary"></span>
              </div>
              <div class="meter-cols" data-cols="damage" aria-hidden="true"></div>
              <div id="damage" class="meter-list"></div>
            </article>
            <article class="panel meter-panel" aria-labelledby="healing-title">
              <div class="panel-head meter-panel-head">
                <div class="meter-head-top">
                  <div class="panel-head-text">
                    <h2 id="healing-title" class="sr-only">Healing</h2>
                    <button id="healing-picker" class="meter-picker" type="button" data-picker="healing" aria-haspopup="listbox" aria-expanded="false">HEALING <span class="picker-arrow" aria-hidden="true">v</span></button>
                  </div>
                  <div class="seg" role="group" aria-label="Healing value">
                    <button id="heal-effective" type="button" data-heal-mode="effective" aria-pressed="true">Effective</button>
                    <button id="heal-raw" type="button" data-heal-mode="raw" aria-pressed="false">Raw</button>
                  </div>
                </div>
                <span id="healing-sub" class="panel-sub meter-summary"></span>
              </div>
              <div class="meter-cols" data-cols="healing" aria-hidden="true"></div>
              <div id="healing" class="meter-list"></div>
            </article>
          </div>
          <section id="lower-panels" class="lower" aria-label="Deaths and pets">
            <article class="panel" aria-labelledby="deaths-title">
              <div class="panel-head"><div class="panel-head-text"><h2 id="deaths-title">DEATHS</h2><span id="deaths-sub" class="panel-sub"></span></div></div>
              <div id="deaths"></div>
            </article>
            <article class="panel" aria-labelledby="pets-title">
              <div class="panel-head"><div class="panel-head-text"><h2 id="pets-title">PETS</h2><span id="pets-sub" class="panel-sub"></span></div></div>
              <div id="pets"></div>
            </article>
          </section>
        </section>


        <section id="tab-timeline" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-timeline" hidden>
          <div class="timeline-shell">
            <div class="timeline-head-row">
              <span class="curve-label">TIMELINE</span>
              <span id="timeline-sub" class="panel-sub"></span>
              <div id="timeline-legend" class="legend timeline-legend" role="group" aria-label="Timeline series">
                <button class="legend-btn s-dps" type="button" data-series="dps" aria-pressed="true"><span class="dot"></span>Raid DPS</button>
                <button class="legend-btn s-dtps" type="button" data-series="dtps" aria-pressed="true"><span class="dot"></span>Raid DTPS</button>
                <button class="legend-btn s-hps" type="button" data-series="hps" aria-pressed="true"><span class="dot"></span>Raid HPS</button>
                <button class="legend-btn s-bossHeals" type="button" data-series="bossHeals" aria-pressed="true"><span class="dot"></span>Boss heals</button>
                <button class="legend-btn s-deaths" type="button" data-series="deaths" aria-pressed="true"><span class="dot"></span>Death</button>
                <button class="legend-btn s-bigHit" type="button" data-series="bigHit" aria-pressed="true"><span class="dot"></span>Big hit</button>
                <button class="legend-btn s-alive" type="button" data-series="alive" aria-pressed="true"><span class="dot"></span>Alive</button>
                <button class="legend-btn s-dispels" type="button" data-series="dispels" aria-pressed="true"><span class="dot"></span>Dispels</button>
                <button class="legend-btn aura-toggle" type="button" data-aura-picker="true" aria-pressed="false" aria-controls="aura-picker" aria-expanded="false">Auras</button>
              </div>
            </div>
            <div id="timeline-zoom-bar" class="zoom-bar" hidden>
              <span id="timeline-zoom-text" class="zoom-text"></span>
              <span class="curve-spacer"></span>
              <button id="timeline-zoom-reset" class="link-btn" type="button">RESET ZOOM</button>
            </div>
            <div id="aura-picker" class="aura-picker panel" hidden>
              <div class="aura-picker-head">
                <span class="rail-label">AURAS</span>
                <span class="curve-spacer"></span>
                <button id="aura-picker-close" class="link-btn" type="button">CLOSE</button>
              </div>
              <div class="aura-presets" id="aura-presets"></div>
              <input id="aura-search" class="field" type="search" placeholder="Search auras" aria-label="Search auras" autocomplete="off">
              <div id="aura-list" class="aura-list" role="listbox" aria-label="Available auras" aria-multiselectable="true"></div>
              <button id="aura-clear" class="link-btn" type="button">CLEAR ALL</button>
            </div>
            <div id="timeline-chart" class="chart-wrap timeline-chart"></div>
            <div id="timeline-readout" class="readout idle">Hover or focus the chart and use the arrow keys to read per-second values.</div>
            <div id="timeline-partial" class="note-banner" hidden></div>
            <div id="timeline-trackers" class="timeline-trackers"></div>
            <div id="timeline-log-filters" class="timeline-filters"></div>
            <div id="timeline-log" class="timeline-log"></div>
          </div>
        </section>


        <section id="tab-events" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-events" hidden>
          <div id="events-body"></div>
        </section>
      </div>


      <section id="tab-utility" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-utility" hidden>
        <div id="utility-body"></div>
      </section>

      <section id="tab-deathlog" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-deathlog" hidden>
        <div id="deathlog-body"></div>
      </section>

      <section id="tab-consumes" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-consumes" hidden>
        <div id="consumables-body"></div>
      </section>

      <section id="tab-gear" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-gear" hidden>
        <div id="gear-body"></div>
      </section>

      <section id="tab-loot" class="tab-panel" role="tabpanel" aria-labelledby="tab-btn-loot" hidden>
        <div id="loot-body"></div>
      </section>

      <div id="tab-buffs" hidden><div id="buffs-body"></div></div>
    </main>
  </div>
</div>
<div id="meter-tooltip" class="tooltip-card" role="tooltip" hidden></div>
<dialog id="detail-dialog" class="detail-dialog" aria-labelledby="detail-title">
  <div class="detail-shell">
    <div class="detail-top">
      <div class="detail-heading">
        <img id="detail-icon" alt="" width="24" height="24" hidden>
        <h2 id="detail-title"></h2>
        <span id="detail-class" class="detail-class"></span>
      </div>
      <button id="detail-close" class="link-btn" type="button" aria-label="Close player details">CLOSE</button>
    </div>
    <div id="detail-body" class="detail-body"></div>
  </div>
</dialog>
`;
