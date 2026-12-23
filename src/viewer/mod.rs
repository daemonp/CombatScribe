//! Viewer mode — state management, messages, and all UI rendering.
//!
//! This is the native Rune implementation of the web-based combat log viewer.
//! Renders damage/healing meters, utility panels, loot tables, and event logs.

// DPS meter values are u64 (max ~18 quintillion); precision loss at 2^52 is
// irrelevant for game damage figures.  Truncation/sign-loss in the bar width
// cast is clamped to [1, 100] before the cast.
#![allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]

mod charts;
mod components;
mod consumes;
mod death_log;
mod detail;
mod events;
mod loot;
mod meters;
mod timeline;

use rune::{Color, El, TextEdit, Tx, col, row};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use crate::log_data;
use crate::log_data::{
    AbilityStats, AvoidanceStats, ConsumableCategory, ConsumeViewMode, DeathEvent, DeathLogWindow,
    EncounterFilter, EventLogMode, EventLogTypeFilter, EventLogTypeKind, LogData, LogEntry,
    LootEvent, PlayerEventType, ResurrectEvent, TimelineData, TimelineSeriesKind,
    TimelineVisibility,
};
use crate::theme;
use crate::ui::{self, txt};
use crate::{App, Message};
#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use components::*;

/// Scroll viewport key for the timeline event log panel.
pub(super) const TIMELINE_LOG_KEY: &str = "timeline-events";

/// Key of the timeline event log's `i`th row (rows are virtual: only visible ones are built).
/// `version` is the rows' filter version, so rows never keep a key across a filter change.
pub(super) fn timeline_log_row_key(version: u64, i: usize) -> String {
    format!("tl{:x}-{i}", version as u32)
}

/// `on_press` handler that sends a viewer message through `App::update`.
pub(super) fn on(msg: ViewerMessage) -> impl Fn(&mut App, &mut Tx) + 'static {
    crate::send(Message::Viewer(msg))
}

// ── State ───────────────────────────────────────────────────────────────────

#[allow(clippy::struct_excessive_bools)] // UI state — toggle flags are independent user preferences
#[derive(Debug)]
pub struct ViewerState {
    pub log_data: LogData,
    /// Unique per parsed log, so cached (memoized) views never outlive their data.
    pub log_gen: u64,
    pub current_tab: ViewerTab,
    pub encounter_filter: EncounterFilter,
    pub encounter_names: Vec<String>,
    pub selected_encounter_name: Option<String>,

    // Session switching (populated by App after construction)
    pub session_names: Vec<String>,
    pub selected_session_name: Option<String>,

    // Damage/Healing tab
    pub damage_type: DamageType,
    pub healing_type: HealingType,
    /// True when view preferences differ from last saved config.
    pub view_prefs_dirty: bool,

    // Utility tab
    pub dispel_type: DispelSubType,
    pub death_type: DeathSubType,

    // Consumes tab
    pub consumes_mode: ConsumesViewMode,
    /// Players whose consumable list is collapsed in Raid Overview mode.
    pub collapsed_consume_players: HashSet<String>,

    // Death Log tab
    pub death_log_mode: death_log::DeathLogMode,

    // Loot tab
    pub loot_search: TextEdit,
    pub collapsed_bosses: HashSet<String>,

    // Events tab
    pub event_player_filter: String,
    pub event_player_names: Vec<String>,

    // Timeline tab
    pub timeline_data: TimelineData,
    pub timeline_visibility: TimelineVisibility,
    /// Whether all three chart series share the same Y-axis scale.
    pub timeline_shared_y: bool,
    /// Hovered bucket index (set by mouse position on the canvas).
    pub timeline_hover: Option<usize>,
    /// Clicked second offset — highlights events at this time in the log.
    pub timeline_clicked_second: Option<usize>,
    /// Event log facet mode (All Events, Key Events, Death Log).
    pub event_log_mode: EventLogMode,
    /// Lookback window for Death Log mode.
    pub death_log_window: DeathLogWindow,
    /// Event type toggles for the log panel.
    pub event_log_types: EventLogTypeFilter,
    /// Player filter for the event log (empty string = all players).
    pub event_log_player: String,

    // Aura overlay on the timeline chart
    /// Which aura names the user has checked for display.
    pub tracked_auras: HashSet<String>,
    /// Whether the aura picker dropdown is open.
    pub aura_picker_open: bool,
    /// Search text for filtering the aura picker list.
    pub aura_search: TextEdit,
    /// Hovered second offset on the aura chart (for tooltip).
    pub aura_hover_second: Option<f64>,

    // Consumable timeline in the Consumes tab
    /// Which consumable categories the user has checked for display.
    pub tracked_consume_categories: HashSet<ConsumableCategory>,
    /// Display mode for the consumable waterfall (Bars vs Ticks).
    pub consume_view_mode: ConsumeViewMode,
    /// Hovered second offset on the consumable chart (for tooltip).
    pub consume_hover_second: Option<f64>,

    // Timeline zoom (click-drag to select a time range)
    /// Drag start second (set on mouse-down, cleared on release).
    pub zoom_drag_start: Option<f64>,
    /// Current drag end second (updated on mouse-move while dragging).
    pub zoom_drag_end: Option<f64>,
    /// Committed zoom range — `Some((start, end))` when zoomed in.
    pub zoom_range: Option<(f64, f64)>,

    // Detail overlay
    pub detail: Option<DetailView>,

    /// The timeline event log's rows for the filters they were built with (see `log_rows`).
    log_rows_cache: std::cell::RefCell<Option<(u64, std::rc::Rc<[LogRow]>)>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTab {
    Meters,
    Utility,
    DeathLog,
    Timeline,
    Loot,
    Consumes,
    Events,
}

impl ViewerTab {
    /// Serialize to a config-safe string key.
    pub fn to_config_key(self) -> &'static str {
        match self {
            Self::Meters => "Meters",
            Self::Utility => "Utility",
            Self::DeathLog => "DeathLog",
            Self::Timeline => "Timeline",
            Self::Loot => "Loot",
            Self::Consumes => "Consumes",
            Self::Events => "Events",
        }
    }

    /// Parse from a config string, falling back to Meters on unrecognized input.
    pub fn from_config_key(s: &str) -> Self {
        match s {
            "Utility" => Self::Utility,
            "DeathLog" => Self::DeathLog,
            "Timeline" => Self::Timeline,
            "Loot" => Self::Loot,
            "Consumes" => Self::Consumes,
            "Events" => Self::Events,
            _ => Self::Meters,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DamageType {
    /// Total damage (personal + pet) — the default, matching Skada/WCL.
    Damage,
    /// Personal damage only (total minus pet damage).
    DamagePersonal,
    DamageTaken,
    Mitigation,
}

impl std::fmt::Display for DamageType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Damage => write!(f, "Damage done"),
            Self::DamagePersonal => write!(f, "Personal only"),
            Self::DamageTaken => write!(f, "Damage taken"),
            Self::Mitigation => write!(f, "Mitigation"),
        }
    }
}

impl DamageType {
    /// Serialize to a config-safe string key.
    pub fn to_config_key(self) -> &'static str {
        match self {
            Self::Damage => "Damage",
            Self::DamagePersonal => "DamagePersonal",
            Self::DamageTaken => "DamageTaken",
            Self::Mitigation => "Mitigation",
        }
    }

    /// Parse from a config string, falling back to default on unrecognized input.
    pub fn from_config_key(s: &str) -> Self {
        match s {
            // Backwards compat: old "DamageWithPets" maps to "Damage" (total)
            "DamageWithPets" | "DamagePersonal" => Self::DamagePersonal,
            "DamageTaken" => Self::DamageTaken,
            "Mitigation" => Self::Mitigation,
            _ => Self::Damage,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealingType {
    Healing,
    Effective,
    Raw,
    Overhealing,
    HealingTaken,
}

impl std::fmt::Display for HealingType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Healing => write!(f, "Healing"),
            Self::Effective => write!(f, "Effective healing"),
            Self::Raw => write!(f, "Raw healing"),
            Self::Overhealing => write!(f, "Overhealing"),
            Self::HealingTaken => write!(f, "Healing taken"),
        }
    }
}

impl HealingType {
    /// Serialize to a config-safe string key.
    pub fn to_config_key(self) -> &'static str {
        match self {
            Self::Healing => "Healing",
            Self::Effective => "Effective",
            Self::Raw => "Raw",
            Self::Overhealing => "Overhealing",
            Self::HealingTaken => "HealingTaken",
        }
    }

    /// Parse from a config string, falling back to combined "Healing" on unrecognized input.
    pub fn from_config_key(s: &str) -> Self {
        match s {
            "Effective" => Self::Effective,
            "Raw" => Self::Raw,
            "Overhealing" => Self::Overhealing,
            "HealingTaken" => Self::HealingTaken,
            _ => Self::Healing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispelSubType {
    Dispels,
    Interrupts,
}

impl std::fmt::Display for DispelSubType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Dispels => write!(f, "Dispels/Decurses"),
            Self::Interrupts => write!(f, "Interrupts"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeathSubType {
    Deaths,
    Resurrects,
    Absorbs,
    Avoidance,
    Buffs,
}

impl std::fmt::Display for DeathSubType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Deaths => write!(f, "Deaths"),
            Self::Resurrects => write!(f, "Resurrections"),
            Self::Absorbs => write!(f, "Damage Absorbed"),
            Self::Avoidance => write!(f, "Avoidance (Dodge/Parry)"),
            Self::Buffs => write!(f, "Buff Uptime"),
        }
    }
}

/// View mode for the Consumes tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsumesViewMode {
    /// Raid-wide per-player expandable list with category grouping (default).
    RaidOverview,
    /// Per-player ranked bar chart by total uses.
    PlayerBreakdown,
    /// Players x categories per encounter.
    EncounterMatrix,
    /// Consumable timeline waterfall chart with sidebar category picker.
    Timeline,
}

impl std::fmt::Display for ConsumesViewMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RaidOverview => write!(f, "Raid Overview"),
            Self::PlayerBreakdown => write!(f, "Player Breakdown"),
            Self::EncounterMatrix => write!(f, "Encounter Matrix"),
            Self::Timeline => write!(f, "Timeline"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct DetailView {
    pub player_name: String,
    pub detail_type: DetailType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetailType {
    Damage,
    DamageTaken,
    Mitigation,
    Healing,
    HealingTaken,
    Dispels,
    Interrupts,
    Resurrects,
    Avoidance,
    Buffs,
    Consumables,
    Deaths,
}

// ── Messages ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub enum ViewerMessage {
    SwitchTab(ViewerTab),
    SelectEncounter(String),
    SetDamageType(DamageType),
    SetHealingType(HealingType),
    SetDispelType(DispelSubType),
    SetDeathType(DeathSubType),
    SetConsumesMode(ConsumesViewMode),
    /// Toggle expand/collapse for a player in the Consumes raid overview.
    ToggleConsumePlayer(String),
    ShowDetail(String, DetailType),
    CloseDetail,
    /// Navigate to the next player in the detail overlay (Down arrow).
    DetailNext,
    /// Navigate to the previous player in the detail overlay (Up arrow).
    DetailPrev,
    ToggleBossCollapse(String),
    ExpandAllLoot,
    CollapseAllLoot,
    SetEventPlayerFilter(String),
    ToggleTimelineSeries(TimelineSeriesKind),
    ToggleTimelineYAxis,
    TimelineHover(Option<usize>),
    /// Click on the chart canvas jumps the event log to that second.
    TimelineClick(usize),
    SetEventLogMode(EventLogMode),
    SetDeathLogWindow(DeathLogWindow),
    ToggleEventLogType(EventLogTypeKind),
    SetEventLogPlayer(String),
    /// Copy the current event log contents to the system clipboard.
    CopyEventLog,
    /// Toggle an aura name on/off for display on the `AuraChart`.
    ToggleAura(String),
    /// Open/close the aura picker dropdown.
    ToggleAuraPicker,
    /// Hover on the aura chart — stores the hovered second offset.
    AuraHover(Option<f64>),
    /// Apply an aura preset (adds all auras from the preset to tracked set).
    ApplyAuraPreset(usize),
    /// Clear all tracked auras.
    ClearAuras,
    /// Toggle a consumable category on/off for display on the `ConsumeChart`.
    ToggleConsumeCategory(ConsumableCategory),
    /// Select all available consumable categories for display.
    SelectAllConsumes,
    /// Switch between Bars and Ticks mode in the consumable chart.
    SetConsumeViewMode(ConsumeViewMode),
    /// Hover on the consumable chart — stores the hovered second offset.
    ConsumeHover(Option<f64>),
    /// Clear all tracked consumable categories.
    ClearConsumes,
    /// Begin a click-drag zoom selection at the given second.
    ZoomDragStart(f64),
    /// Update the drag endpoint as the cursor moves.
    ZoomDragUpdate(f64),
    /// Commit the zoom range on mouse release.
    ZoomDragEnd(f64),
    /// Reset zoom back to the full encounter.
    ZoomReset,
    /// Set the death log tab filter (player deaths vs all deaths).
    SetDeathTabFilter(death_log::DeathLogMode),
    /// Save current view preferences to config.
    SaveViewPrefs,
    /// Request to load a new file (handled by App).
    LoadFile,
    /// Request to open the export modal (handled by App).
    ShowExport,
    /// Request to switch to a different session (handled by App).
    SwitchSession(String),
    Quit,
}

// ── Construction ────────────────────────────────────────────────────────────

impl ViewerState {
    pub fn new(log_data: LogData, view_prefs: Option<&crate::config::ViewPrefs>) -> Self {
        let encounter_names = build_encounter_names(&log_data);
        let selected = encounter_names.first().cloned();

        let mut event_player_names = vec!["All Players".to_string()];
        let mut player_names: Vec<String> = log_data.combatants.keys().cloned().collect();
        player_names.sort_by_key(|a| a.to_lowercase());
        event_player_names.extend(player_names);

        let timeline_data = log_data.build_timeline(&EncounterFilter::All, BIG_HIT_THRESHOLD);

        // Apply saved view preferences (or fall back to defaults)
        let (current_tab, damage_type, healing_type) = if let Some(prefs) = view_prefs {
            (
                ViewerTab::from_config_key(&prefs.default_tab),
                DamageType::from_config_key(&prefs.damage_type),
                HealingType::from_config_key(&prefs.healing_type),
            )
        } else {
            (ViewerTab::Meters, DamageType::Damage, HealingType::Healing)
        };
        // Modern logs have no Loot tab.
        let current_tab = if log_data.modern && current_tab == ViewerTab::Loot {
            ViewerTab::Meters
        } else {
            current_tab
        };

        static NEXT_LOG_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        Self {
            log_data,
            log_gen: NEXT_LOG_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            current_tab,
            encounter_filter: EncounterFilter::All,
            encounter_names,
            selected_encounter_name: selected,
            session_names: Vec::new(),
            selected_session_name: None,
            damage_type,
            healing_type,
            view_prefs_dirty: false,
            dispel_type: DispelSubType::Dispels,
            death_type: DeathSubType::Deaths,
            consumes_mode: ConsumesViewMode::RaidOverview,
            collapsed_consume_players: HashSet::new(),
            death_log_mode: death_log::DeathLogMode::PlayerDeaths,
            loot_search: TextEdit::default(),
            collapsed_bosses: HashSet::new(),
            detail: None,
            event_player_filter: "All Players".to_string(),
            event_player_names,
            timeline_data,
            timeline_visibility: TimelineVisibility::default(),
            timeline_shared_y: true,
            timeline_hover: None,
            timeline_clicked_second: None,
            event_log_mode: EventLogMode::default(),
            death_log_window: DeathLogWindow::default(),
            event_log_types: EventLogTypeFilter::default(),
            event_log_player: String::new(),
            tracked_auras: HashSet::new(),
            aura_picker_open: false,
            aura_search: TextEdit::default(),
            aura_hover_second: None,
            tracked_consume_categories: HashSet::new(),
            consume_view_mode: ConsumeViewMode::default(),
            consume_hover_second: None,
            zoom_drag_start: None,
            zoom_drag_end: None,
            zoom_range: None,
            log_rows_cache: std::cell::RefCell::default(),
        }
    }

    /// Get the sorted player name list for a given detail type.
    ///
    /// Used by `DetailNext`/`DetailPrev` to navigate between players in rank
    /// order matching the current meter view.
    fn sorted_player_names(&self, dtype: DetailType) -> Vec<String> {
        let (stats, _) = self.log_data.filtered_stats(&self.encounter_filter);
        let mut players: Vec<(String, (u64, u64))> = stats
            .iter()
            .filter_map(|(name, ps)| {
                // Only include players who are known combatants
                if !self.log_data.combatants.contains_key(name) {
                    return None;
                }
                let key = match dtype {
                    DetailType::DamageTaken => {
                        (ps.damage_taken > 0).then_some((ps.damage_taken, 0))
                    }
                    DetailType::Healing => {
                        let value = match self.healing_type {
                            HealingType::Healing
                            | HealingType::Effective
                            | HealingType::HealingTaken => ps.effective_healing,
                            HealingType::Raw => ps.healing,
                            HealingType::Overhealing => ps.overhealing,
                        };
                        (value > 0).then_some((value, 0))
                    }
                    DetailType::HealingTaken => (ps.effective_healing_taken > 0
                        || ps.overhealing_taken > 0)
                        .then_some((ps.effective_healing_taken, 0)),
                    DetailType::Mitigation => {
                        let summary = ps.mitigation_summary();
                        (summary.total_incoming > 0 || summary.total_swings > 0)
                            .then_some((summary.total_incoming, summary.total_swings))
                    }
                    // Damage and all utility types sort by damage
                    _ => (ps.damage > 0).then_some((ps.damage, 0)),
                };
                key.map(|k| (name.clone(), k))
            })
            .collect();
        players.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        players.into_iter().map(|(name, _)| name).collect()
    }

    /// The timeline event log's rows: rebuilt only when the log or a filter changes, since
    /// scanning every entry is far too slow to repeat on each hover or scroll frame.
    fn log_rows(&self) -> (u64, std::rc::Rc<[LogRow]>) {
        let player = (!self.event_log_player.is_empty()).then_some(self.event_log_player.as_str());
        let version = {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            (
                self.log_gen,
                self.encounter_filter,
                &self.event_log_types,
                self.event_log_mode,
                player,
                self.death_log_window,
            )
                .hash(&mut h);
            h.finish()
        };
        let mut cache = self.log_rows_cache.borrow_mut();
        if let Some((v, rows)) = cache.as_ref()
            && *v == version
        {
            return (version, rows.clone());
        }
        let rows: std::rc::Rc<[LogRow]> = timeline_log_rows(
            &self.log_data,
            &self.encounter_filter,
            &self.event_log_types,
            self.event_log_mode,
            player,
            self.death_log_window.as_secs(),
        )
        .into();
        *cache = Some((version, rows.clone()));
        (version, rows)
    }

    /// Highlight `second` in the timeline event log and scroll to its first event at or after
    /// that second (the last row if the click is past the end).
    fn jump_log_to(&mut self, second: usize, tx: &mut Tx) {
        self.timeline_clicked_second = Some(second);
        let (version, rows) = self.log_rows();
        let target = rows
            .iter()
            .position(|r| r.second().is_some_and(|s| s >= second))
            .or(rows.len().checked_sub(1));
        if let Some(i) = target {
            tx.scroll_center_in(TIMELINE_LOG_KEY, timeline_log_row_key(version, i));
        }
    }

    // ── Update ──────────────────────────────────────────────────────────

    #[allow(clippy::too_many_lines)] // message dispatch — one arm per variant
    pub fn update(&mut self, message: ViewerMessage, tx: &mut Tx) {
        match message {
            ViewerMessage::SwitchTab(ViewerTab::Loot) if self.log_data.modern => {}
            ViewerMessage::SwitchTab(tab) => {
                self.current_tab = tab;
                self.detail = None;
                self.view_prefs_dirty = true;
            }
            ViewerMessage::SelectEncounter(name) => {
                // Ignore separator lines — keep current selection
                if name == ENCOUNTER_SEPARATOR {
                    return;
                }
                self.encounter_filter = parse_encounter_filter(&name, &self.log_data);
                self.selected_encounter_name = Some(name);
                self.detail = None;
                // Rebuild timeline for new encounter selection
                self.timeline_data = self
                    .log_data
                    .build_timeline(&self.encounter_filter, BIG_HIT_THRESHOLD);
                self.timeline_hover = None;
                self.timeline_clicked_second = None;
                self.zoom_range = None;
                self.zoom_drag_start = None;
                self.zoom_drag_end = None;
            }
            ViewerMessage::SetDamageType(dt) => {
                self.damage_type = dt;
                self.view_prefs_dirty = true;
            }
            ViewerMessage::SetHealingType(ht) => {
                self.healing_type = ht;
                self.view_prefs_dirty = true;
            }
            ViewerMessage::SetDispelType(dt) => self.dispel_type = dt,
            ViewerMessage::SetDeathType(dt) => self.death_type = dt,
            ViewerMessage::SetConsumesMode(mode) => self.consumes_mode = mode,
            ViewerMessage::ToggleConsumePlayer(name) => {
                if self.collapsed_consume_players.contains(&name) {
                    self.collapsed_consume_players.remove(&name);
                } else {
                    self.collapsed_consume_players.insert(name);
                }
            }
            ViewerMessage::SetDeathTabFilter(m) => self.death_log_mode = m,
            ViewerMessage::ShowDetail(name, dtype) => {
                self.detail = Some(DetailView {
                    player_name: name,
                    detail_type: dtype,
                });
            }
            ViewerMessage::CloseDetail => self.detail = None,
            ViewerMessage::DetailNext | ViewerMessage::DetailPrev => {
                if let Some(ref detail) = self.detail {
                    let players = self.sorted_player_names(detail.detail_type);
                    if let Some(idx) = players.iter().position(|n| n == &detail.player_name) {
                        let new_idx = if matches!(message, ViewerMessage::DetailNext) {
                            if idx + 1 < players.len() { idx + 1 } else { 0 }
                        } else if idx > 0 {
                            idx - 1
                        } else {
                            players.len() - 1
                        };
                        if let Some(name) = players.get(new_idx) {
                            self.detail = Some(DetailView {
                                player_name: name.clone(),
                                detail_type: detail.detail_type,
                            });
                        }
                    }
                }
            }
            ViewerMessage::ToggleBossCollapse(boss) => {
                if self.collapsed_bosses.contains(&boss) {
                    self.collapsed_bosses.remove(&boss);
                } else {
                    self.collapsed_bosses.insert(boss);
                }
            }
            ViewerMessage::ExpandAllLoot => self.collapsed_bosses.clear(),
            ViewerMessage::CollapseAllLoot => {
                for loot in &self.log_data.loot {
                    self.collapsed_bosses.insert(loot.boss.clone());
                }
            }
            ViewerMessage::SetEventPlayerFilter(name) => self.event_player_filter = name,
            ViewerMessage::ToggleTimelineSeries(kind) => {
                self.timeline_visibility.toggle(kind);
            }
            ViewerMessage::ToggleTimelineYAxis => {
                self.timeline_shared_y = !self.timeline_shared_y;
            }
            ViewerMessage::TimelineHover(idx) => self.timeline_hover = idx,
            ViewerMessage::SetEventLogMode(mode) => self.event_log_mode = mode,
            ViewerMessage::SetDeathLogWindow(w) => self.death_log_window = w,
            ViewerMessage::ToggleEventLogType(kind) => {
                let t = &mut self.event_log_types;
                match kind {
                    EventLogTypeKind::Damage => t.show_damage = !t.show_damage,
                    EventLogTypeKind::Healing => t.show_healing = !t.show_healing,
                    EventLogTypeKind::Deaths => t.show_deaths = !t.show_deaths,
                    EventLogTypeKind::Dispels => t.show_dispels = !t.show_dispels,
                    EventLogTypeKind::Interrupts => t.show_interrupts = !t.show_interrupts,
                }
            }
            ViewerMessage::SetEventLogPlayer(name) => self.event_log_player = name,
            ViewerMessage::CopyEventLog => tx.copy(timeline_log_text(&self.log_rows().1)),
            ViewerMessage::TimelineClick(second) => self.jump_log_to(second, tx),
            ViewerMessage::ToggleAura(name) => {
                if self.tracked_auras.contains(&name) {
                    self.tracked_auras.remove(&name);
                } else {
                    self.tracked_auras.insert(name);
                }
            }
            ViewerMessage::ToggleAuraPicker => {
                self.aura_picker_open = !self.aura_picker_open;
                if !self.aura_picker_open {
                    self.aura_search = TextEdit::default();
                }
            }
            ViewerMessage::AuraHover(second) => self.aura_hover_second = second,
            ViewerMessage::ApplyAuraPreset(idx) => {
                if let Some(preset) = log_data::AURA_PRESETS.get(idx) {
                    for &aura_name in preset.auras {
                        self.tracked_auras.insert(aura_name.to_string());
                    }
                }
            }
            ViewerMessage::ClearAuras => {
                self.tracked_auras.clear();
            }
            ViewerMessage::ToggleConsumeCategory(cat) => {
                if self.tracked_consume_categories.contains(&cat) {
                    self.tracked_consume_categories.remove(&cat);
                } else {
                    self.tracked_consume_categories.insert(cat);
                }
            }
            ViewerMessage::SelectAllConsumes => {
                for &cat in &self.timeline_data.available_consume_categories {
                    self.tracked_consume_categories.insert(cat);
                }
            }
            ViewerMessage::SetConsumeViewMode(mode) => {
                self.consume_view_mode = mode;
            }
            ViewerMessage::ConsumeHover(second) => self.consume_hover_second = second,
            ViewerMessage::ClearConsumes => {
                self.tracked_consume_categories.clear();
            }
            ViewerMessage::ZoomDragStart(second) => {
                self.zoom_drag_start = Some(second);
                self.zoom_drag_end = Some(second);
            }
            ViewerMessage::ZoomDragUpdate(second) => {
                if self.zoom_drag_start.is_some() {
                    self.zoom_drag_end = Some(second);
                }
            }
            ViewerMessage::ZoomDragEnd(second) => {
                if let Some(start) = self.zoom_drag_start {
                    let end = second;
                    let lo = start.min(end);
                    let hi = start.max(end);
                    // Only commit if the selection is at least 2 seconds wide;
                    // anything narrower is a click, which jumps the event log.
                    if hi - lo >= 2.0 {
                        self.zoom_range = Some((lo, hi));
                    } else {
                        self.jump_log_to(end as usize, tx);
                    }
                }
                self.zoom_drag_start = None;
                self.zoom_drag_end = None;
            }
            ViewerMessage::ZoomReset => {
                self.zoom_range = None;
                self.zoom_drag_start = None;
                self.zoom_drag_end = None;
            }
            // SaveViewPrefs is intercepted by App — viewer just clears dirty flag
            ViewerMessage::SaveViewPrefs => {
                self.view_prefs_dirty = false;
            }
            // These are intercepted and handled by App::update() in main.rs
            ViewerMessage::LoadFile
            | ViewerMessage::ShowExport
            | ViewerMessage::SwitchSession(_)
            | ViewerMessage::Quit => {}
        }
    }

    // ── View ────────────────────────────────────────────────────────────

    pub fn view(&self) -> El {
        let content = if let Some(detail) = &self.detail {
            self.view_detail_overlay(detail)
        } else {
            match self.current_tab {
                ViewerTab::Meters => self.view_meters_tab(),
                ViewerTab::Utility => self.view_utility_tab(),
                ViewerTab::DeathLog => self.view_death_log_tab(),
                ViewerTab::Timeline => self.view_timeline_tab(),
                ViewerTab::Loot => self.view_loot_tab(),
                ViewerTab::Consumes => self.view_consumes_tab(),
                ViewerTab::Events => self.view_events_tab(),
            }
        };

        col()
            .w_full()
            .h_full()
            .gap(10.0)
            .padding(20.0)
            .child(self.view_header())
            .child(self.view_controls())
            .child(self.view_tab_bar())
            .child(
                col()
                    .w_full()
                    .grow(1.0)
                    .min_h(0.0)
                    .child(content.grow(1.0).min_h(0.0)),
            )
    }

    // ── Header ──────────────────────────────────────────────────────────

    fn view_header(&self) -> El {
        // ── Left side: action buttons + session dropdown ────────────
        let mut left_row = row()
            .gap(6.0)
            .center_y()
            .child(ui::header_button("Load File").on_press(on(ViewerMessage::LoadFile)))
            .child(ui::header_button("Export").on_press(on(ViewerMessage::ShowExport)));

        // Session dropdown (only if multiple sessions)
        if self.session_names.len() > 1 {
            left_row = left_row.child(ui::dropdown(
                "session",
                &self.session_names,
                self.selected_session_name.as_deref(),
                320.0,
                |s: &mut App, name, tx| {
                    s.update(Message::Viewer(ViewerMessage::SwitchSession(name)), tx);
                },
            ));
        }

        // ── Right side: zone info + quit ────────────────────────────
        let instance_zone = self
            .log_data
            .encounters
            .iter()
            .filter(|e| e.is_boss)
            .find_map(|e| e.zone.as_deref());
        let zone_raw = instance_zone
            .or_else(|| {
                let z = self.log_data.zone_name.as_str();
                if z.is_empty() { None } else { Some(z) }
            })
            .unwrap_or("Combat Log");
        let zone = crate::parser::format_zone_name(zone_raw);

        let mut right_row = row()
            .gap(8.0)
            .center_y()
            .child(txt(zone, 20.0, Color::WHITE));

        // Raid size badge
        let player_count = self.log_data.combatants.len();
        if let Some((_, total)) = self.log_data.raid_size {
            right_row = right_row.child(txt(
                format!("{player_count}/{total} players"),
                12.0,
                theme::TEXT_MUTED,
            ));
        } else if player_count > 0 {
            right_row = right_row.child(txt(
                format!("{player_count} players"),
                12.0,
                theme::TEXT_MUTED,
            ));
        }

        // Boss kill count (unique bosses, not total encounters)
        let bosses = self.log_data.encounters.iter().filter(|e| e.is_boss);
        let unique_boss_count = bosses
            .clone()
            .filter(|e| e.is_kill)
            .map(|e| &e.name)
            .collect::<HashSet<_>>()
            .len();
        let total_unique_count = bosses
            .clone()
            .map(|e| &e.name)
            .collect::<HashSet<_>>()
            .len();
        // Count wipe attempts separately
        let wipe_count = bosses.filter(|e| !e.is_kill).count();

        if total_unique_count > 0 {
            let boss_text = if wipe_count > 0 {
                format!("{unique_boss_count}/{total_unique_count} bosses ({wipe_count})")
            } else {
                format!("{unique_boss_count}/{total_unique_count} bosses")
            };
            right_row = right_row.child(txt(boss_text, 12.0, theme::TEXT_MUTED));
        }

        // Save View button (eye icon with dirty indicator)
        let eye_opacity = if self.view_prefs_dirty { 1.0 } else { 0.5 };
        let save_tooltip = if self.view_prefs_dirty {
            "Unsaved changes \u{2014} click to save\n\nYour damage, healing, and tab preferences\nwill be restored when opening future logs."
        } else {
            "Save current view as default\n\nYour damage, healing, and tab preferences\nwill be restored when opening future logs."
        };
        let eye_btn = ui::ghost(
            txt("\u{1F441}", 14.0, theme::white(eye_opacity))
                .px(10.0)
                .py(5.0),
        )
        .label("Save view")
        .on_press(on(ViewerMessage::SaveViewPrefs));
        right_row = right_row.child(ui::tooltip_text("save-view", eye_btn, save_tooltip));

        right_row = right_row.child(crate::quit_button());

        // ── Assemble header row ─────────────────────────────────────
        row()
            .w_full()
            .gap(12.0)
            .center_y()
            .child(left_row)
            .child(ui::fill())
            .child(right_row)
    }

    // ── Controls ────────────────────────────────────────────────────────

    fn view_controls(&self) -> El {
        row().w_full().gap(8.0).child(ui::dropdown(
            "encounter",
            &self.encounter_names,
            self.selected_encounter_name.as_deref(),
            520.0,
            |s: &mut App, name, tx| {
                s.update(Message::Viewer(ViewerMessage::SelectEncounter(name)), tx);
            },
        ))
    }

    // ── Tab Bar ─────────────────────────────────────────────────────────

    fn view_tab_bar(&self) -> El {
        let tabs = [
            ("Damage/Healing", ViewerTab::Meters),
            ("Utility", ViewerTab::Utility),
            ("Death Log", ViewerTab::DeathLog),
            ("Timeline", ViewerTab::Timeline),
            ("Loot", ViewerTab::Loot),
            ("Consumes", ViewerTab::Consumes),
            ("Events", ViewerTab::Events),
        ];

        let mut tab_row = row().w_full().gap(4.0).role("tablist");
        for (label, tab) in tabs {
            if tab == ViewerTab::Loot && self.log_data.modern {
                continue;
            }
            let active = self.current_tab == tab;
            tab_row = tab_row.child(
                ui::chip(label, 13.0, active, ui::ACCENT)
                    .key(format!("tab-{}", tab.to_config_key()))
                    .px(18.0)
                    .py(8.0)
                    .role("tab")
                    .on_press(on(ViewerMessage::SwitchTab(tab))),
            );
        }
        tab_row
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damage_type_mitigation_config_round_trip() {
        let key = DamageType::Mitigation.to_config_key();
        assert_eq!(key, "Mitigation");
        assert_eq!(DamageType::from_config_key(key), DamageType::Mitigation);
        assert_eq!(DamageType::Mitigation.to_string(), "Mitigation");
    }

    #[test]
    fn healing_type_healing_taken_config_round_trip() {
        let key = HealingType::HealingTaken.to_config_key();
        assert_eq!(key, "HealingTaken");
        assert_eq!(HealingType::from_config_key(key), HealingType::HealingTaken);
        assert_eq!(HealingType::HealingTaken.to_string(), "Healing taken");
    }
}
