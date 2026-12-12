//! Timeline tab rendering: DPS/DTPS/HPS charts, aura lanes, and event log filters.

use rune::{Cursor, GrowthSpec, ScrollSpec, TextStyle, text_input};

use super::charts::{
    DISPEL_LANE_HEIGHT, alive_chart, aura_chart, aura_chart_height, build_aura_layout,
    dispel_chart, timeline_chart,
};
#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;
use crate::theme::{rgb8, rgba8, white};

/// Purple accent of the aura picker.
const AURA_ACCENT: Color = rgb8(180, 140, 255);
/// Blue accent of the zoom bar.
const ZOOM_ACCENT: Color = rgb8(100, 180, 255);

/// Small padded, rounded, pointer-cursor button around a text label.
fn small_button(label: &str, size: f32, color: Color, px: f32, py: f32, radius: f32) -> El {
    row()
        .px(px)
        .py(py)
        .radius(radius)
        .center_y()
        .cursor(Cursor::Pointer)
        .child(txt(label, size, color))
}

/// Hover info strip under a chart (dark card with a thin border).
fn info_strip(content: String, size: f32, border: Color, px: f32, py: f32) -> El {
    row()
        .px(px)
        .py(py)
        .radius(4.0)
        .fill(rgba8(30, 30, 40, 0.9))
        .border(1.0, border)
        .child(txt(content, size, Color::WHITE))
}

/// A column scrolling past `max_h` points, or plain when shorter.
fn capped(content: El, height: f32, max_h: f32) -> El {
    if height > max_h {
        col()
            .w_full()
            .h(max_h)
            .scroll(ScrollSpec::default())
            .child(content)
    } else {
        content
    }
}

// ── Timeline Tab ────────────────────────────────────────────────────────────

impl ViewerState {
    #[allow(clippy::too_many_lines)] // UI layout — timeline chart with multiple data lanes
    pub(super) fn view_timeline_tab(&self) -> El {
        let td = &self.timeline_data;
        let vis = &self.timeline_visibility;

        if td.buckets.is_empty() {
            return row().w_full().padding(40.0).justify_center().child(txt(
                "Select a boss encounter to view its timeline",
                14.0,
                theme::TEXT_MUTED,
            ));
        }

        let header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(txt("Encounter Timeline", 16.0, Color::WHITE))
            .child(ui::fill())
            .child(txt(
                format!(
                    "Duration: {} | Raid: {} players",
                    theme::format_duration(td.duration),
                    td.raid_count,
                ),
                12.0,
                theme::TEXT_SECONDARY,
            ));

        // ── Legend toggles ──────────────────────────────────────────────
        let y_axis_label = if self.timeline_shared_y {
            "Y: Shared"
        } else {
            "Y: Independent"
        };

        let aura_count = self.tracked_auras.len();
        let aura_label = if aura_count > 0 {
            format!("Auras ({aura_count})")
        } else {
            "Auras".to_string()
        };
        let aura_label_color = if self.aura_picker_open || aura_count > 0 {
            AURA_ACCENT
        } else {
            theme::TEXT_MUTED
        };
        let mut aura_btn = small_button(&aura_label, 10.0, aura_label_color, 8.0, 3.0, 4.0);
        aura_btn = if aura_count > 0 {
            aura_btn
                .fill(AURA_ACCENT.alpha(0.1))
                .border(1.0, AURA_ACCENT.alpha(0.4))
        } else {
            aura_btn.hover_fill(white(0.06))
        };

        let dtps_toggle = legend_toggle(
            theme::TIMELINE_DTPS,
            "Raid DTPS",
            vis.show_dtps,
            TimelineSeriesKind::Dtps,
        );
        let legend = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(legend_toggle(
                theme::TIMELINE_DPS,
                "Raid DPS",
                vis.show_dps,
                TimelineSeriesKind::Dps,
            ))
            .child(ui::tooltip_text(
                "legend-dtps",
                dtps_toggle,
                "Damage Taken Per Second — total raid incoming damage each second",
            ))
            .child(legend_toggle(
                theme::TIMELINE_HPS,
                "Raid HPS",
                vis.show_hps,
                TimelineSeriesKind::Hps,
            ))
            .child(legend_toggle(
                theme::TIMELINE_BOSS_HEAL,
                "Boss Heals",
                vis.show_boss_heals,
                TimelineSeriesKind::BossHeal,
            ))
            .child(legend_toggle(
                theme::TIMELINE_DEATH,
                "Death",
                vis.show_deaths,
                TimelineSeriesKind::Death,
            ))
            .child(legend_toggle(
                theme::TIMELINE_BIG_HIT,
                "Big Hit",
                vis.show_big_hits,
                TimelineSeriesKind::BigHit,
            ))
            .child(legend_toggle(
                theme::TIMELINE_ALIVE,
                "Alive",
                vis.show_alive,
                TimelineSeriesKind::Alive,
            ))
            .child(legend_toggle(
                theme::TIMELINE_DISPEL,
                "Dispels",
                vis.show_dispels,
                TimelineSeriesKind::Dispel,
            ))
            .child(
                aura_btn
                    .key("aura-picker-toggle")
                    .on_press(on(ViewerMessage::ToggleAuraPicker)),
            )
            .child(ui::fill())
            .child(
                ui::ghost(
                    txt(y_axis_label, 10.0, theme::TEXT_SECONDARY)
                        .px(8.0)
                        .py(3.0),
                )
                .on_press(on(ViewerMessage::ToggleTimelineYAxis)),
            );

        // ── Canvas sparkline chart ─────────────────────────────────────
        // Active drag tuple for the highlight overlay
        let active_drag = self
            .zoom_drag_start
            .zip(self.zoom_drag_end)
            .map(|(s, e)| (s.min(e), s.max(e)));

        let chart = timeline_chart(
            td,
            (self.log_gen, self.encounter_filter),
            vis,
            self.timeline_shared_y,
            self.timeline_hover,
            active_drag,
            self.zoom_range,
        );

        let mut charts_col = col().w_full().gap(6.0).child(header).child(legend);

        // ── Zoom info bar (shown when zoomed in) ────────────────────────
        if let Some((lo, hi)) = self.zoom_range {
            let range_text = format!(
                "Zoomed: {} – {} ({:.0}s)",
                format_encounter_time(lo),
                format_encounter_time(hi),
                hi - lo,
            );
            charts_col = charts_col.child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(txt(range_text, 11.0, ZOOM_ACCENT))
                    .child(ui::fill())
                    .child(
                        small_button("Reset Zoom", 10.0, ZOOM_ACCENT, 8.0, 3.0, 4.0)
                            .fill(ZOOM_ACCENT.alpha(0.08))
                            .hover_fill(ZOOM_ACCENT.alpha(0.2))
                            .border(1.0, ZOOM_ACCENT.alpha(0.4))
                            .on_press(on(ViewerMessage::ZoomReset)),
                    ),
            );
        }

        charts_col = charts_col.child(ui::divider()).child(chart);

        // ── Hover tooltip ──────────────────────────────────────────────
        if let Some(bucket) = self.timeline_hover.and_then(|idx| td.buckets.get(idx)) {
            let mut parts = vec![format_encounter_time(bucket.offset)];
            if vis.show_dps {
                parts.push(format!("DPS: {}", theme::format_number(bucket.damage)));
            }
            if vis.show_dtps {
                parts.push(format!(
                    "DTPS: {}",
                    theme::format_number(bucket.damage_taken)
                ));
            }
            if vis.show_hps {
                parts.push(format!("HPS: {}", theme::format_number(bucket.healing)));
            }
            if vis.show_boss_heals && bucket.boss_healing > 0 {
                parts.push(format!(
                    "Boss HPS: {}",
                    theme::format_number(bucket.boss_healing)
                ));
            }
            if vis.show_alive {
                parts.push(format!("Alive: {}", bucket.alive_count));
            }
            charts_col = charts_col.child(info_strip(
                parts.join("  |  "),
                12.0,
                theme::SURFACE_BORDER,
                8.0,
                4.0,
            ));
        }

        // ── Tracker sections (aura / dispel / alive) ───────────────────
        let mut tracker_content = col().w_full().gap(6.0);

        // Aura waterfall chart
        let aura_layout = build_aura_layout(td, &self.tracked_auras);
        if !aura_layout.is_empty() {
            let chart_height = aura_chart_height(&aura_layout);
            let aura_canvas = aura_chart(td, &aura_layout, self.aura_hover_second, self.zoom_range);
            let mut aura_section =
                col()
                    .w_full()
                    .gap(2.0)
                    .child(capped(aura_canvas, chart_height, 200.0));

            // Hover tooltip: which players have each aura at the hovered time
            if let Some(second) = self.aura_hover_second {
                let mut parts: Vec<String> = Vec::new();
                for group in &aura_layout {
                    if let Some(intervals) = td.aura_intervals.get(group.aura_name) {
                        let mut active: Vec<&str> = intervals
                            .iter()
                            .filter(|iv| iv.start <= second && second <= iv.end)
                            .map(|iv| iv.player.as_str())
                            .collect();
                        active.sort_unstable();
                        active.dedup();
                        if !active.is_empty() {
                            parts.push(format!("{}: {}", group.aura_name, active.join(", ")));
                        }
                    }
                }
                if !parts.is_empty() {
                    aura_section = aura_section.child(info_strip(
                        parts.join("  |  "),
                        11.0,
                        AURA_ACCENT.alpha(0.3),
                        8.0,
                        3.0,
                    ));
                }
            }
            tracker_content = tracker_content.child(aura_section);
        }

        // Dispel waterfall chart
        if vis.show_dispels && !td.dispel_casters.is_empty() {
            let chart_height = td.dispel_casters.len() as f32 * DISPEL_LANE_HEIGHT;
            let dispel_header = row()
                .w_full()
                .child(txt("Dispel Activity", 11.0, theme::TIMELINE_DISPEL))
                .child(ui::fill())
                .child(txt(
                    format!("{} total", td.dispel_marks.len()),
                    10.0,
                    theme::TEXT_MUTED,
                ));
            let dispel_canvas = dispel_chart(
                td,
                &self.log_data.combatants,
                self.aura_hover_second,
                self.zoom_range,
            );
            tracker_content =
                tracker_content.child(col().w_full().gap(4.0).child(dispel_header).child(capped(
                    dispel_canvas,
                    chart_height,
                    200.0,
                )));
        }

        // Alive count sparkline
        if vis.show_alive {
            let alive_label = row()
                .w_full()
                .child(txt("Alive", 11.0, theme::TIMELINE_ALIVE))
                .child(ui::fill())
                .child(txt(
                    format!("{} max", td.raid_count),
                    10.0,
                    theme::TEXT_MUTED,
                ));
            tracker_content =
                tracker_content.child(col().w_full().gap(4.0).child(alive_label).child(
                    alive_chart(td, (self.log_gen, self.encounter_filter), self.zoom_range),
                ));
        }

        // Capped at 300pt and scrollable so all three stay reachable without
        // pushing the event log off-screen.
        charts_col = charts_col.child(ui::divider()).child(
            col()
                .w_full()
                .max_h(300.0)
                .scroll(ScrollSpec::default())
                .child(tracker_content),
        );

        let charts_panel = ui::panel(charts_col);

        // ── Event log ───────────────────────────────────────────────────
        // Rows are computed once per filter change (`log_rows`) and only the visible ones are
        // built, so chart hover and drag don't lay out thousands of lines on every move.
        let (version, rows) = self.log_rows();
        let log_body = if self
            .log_data
            .selected_encounters(&self.encounter_filter)
            .is_empty()
        {
            empty_state("No encounter selected")
        } else if rows.is_empty() {
            empty_state("No events matching filters")
        } else {
            col()
                .key("timeline-log-rows")
                .w_full()
                .growth(GrowthSpec::default())
                .virtual_rows_version(version)
                .virtual_rows(
                    rows.len(),
                    16.0,
                    move |_: &App, i| timeline_log_row_key(version, i).into(),
                    |s: &App, i| {
                        s.viewer()
                            .and_then(|v| {
                                v.log_rows()
                                    .1
                                    .get(i)
                                    .map(|r| timeline_log_row(r, v.timeline_clicked_second))
                            })
                            .unwrap_or_else(rune::el)
                    },
                )
        };
        let event_scroll = ui::scroll(log_body.px(12.0)).key(TIMELINE_LOG_KEY);

        // Fixed charts on top, filter bar, scrollable log fills remaining space
        let mut tab = col()
            .w_full()
            .h_full()
            .gap(4.0)
            .child(charts_panel)
            .child(self.view_event_log_filter_bar())
            .child(
                timeline_log_header(self.event_log_mode, self.death_log_window.as_secs())
                    .px(12.0)
                    .pt(4.0),
            )
            .child(event_scroll);

        // The aura picker floats ~55pt below the top of the charts (inside the panel's 12pt
        // padding). Mounted last so it paints over the filter bar and log, not under them.
        if self.aura_picker_open {
            tab = tab.child(self.view_aura_picker().absolute(12.0, 67.0));
        }
        tab
    }

    /// Aura picker dropdown: presets, search, checklist, clear.
    fn view_aura_picker(&self) -> El {
        let td = &self.timeline_data;
        let search_input = text_input(&self.aura_search, TextStyle::new(11.0, 400.0))
            .key("aura-search")
            .single_line()
            .label("Search auras")
            .placeholder("Search auras...", theme::TEXT_MUTED)
            .color(Color::WHITE)
            .w_full()
            .padding(4.0)
            .radius(3.0)
            .fill(white(0.05))
            .border(1.0, theme::SURFACE_BORDER)
            .on_edit_opt(|s: &mut App| s.viewer_mut().map(|v| &mut v.aura_search));

        let search_lower = self.aura_search.text.to_lowercase();
        let mut aura_list = col().w_full().gap(1.0);
        for aura_name in td
            .available_auras
            .iter()
            .filter(|name| search_lower.is_empty() || name.to_lowercase().contains(&search_lower))
        {
            let is_tracked = self.tracked_auras.contains(aura_name);
            let check_label = if is_tracked {
                format!("[x] {aura_name}")
            } else {
                format!("[ ] {aura_name}")
            };
            let text_color = if is_tracked {
                Color::WHITE
            } else {
                theme::TEXT_SECONDARY
            };
            let mut item = small_button(&check_label, 10.0, text_color, 6.0, 2.0, 2.0)
                .w_full()
                .hover_fill(white(0.08));
            if is_tracked {
                item = item.fill(AURA_ACCENT.alpha(0.08));
            }
            aura_list =
                aura_list.child(item.on_press(on(ViewerMessage::ToggleAura(aura_name.clone()))));
        }

        // Preset buttons
        let mut preset_row = row().w_full().gap(4.0).flex_wrap();
        for (idx, preset) in log_data::AURA_PRESETS.iter().enumerate() {
            preset_row = preset_row.child(
                small_button(preset.label, 9.0, theme::TEXT_SECONDARY, 6.0, 2.0, 3.0)
                    .fill(white(0.04))
                    .hover_fill(AURA_ACCENT.alpha(0.15))
                    .border(1.0, AURA_ACCENT.alpha(0.2))
                    .on_press(on(ViewerMessage::ApplyAuraPreset(idx))),
            );
        }

        let mut content = col()
            .w(300.0)
            .gap(4.0)
            .padding(8.0)
            .radius(6.0)
            .fill(rgba8(25, 27, 35, 1.0))
            .border(1.0, AURA_ACCENT.alpha(0.3))
            .shadow(4.0, 12.0, rgba8(0, 0, 0, 0.5))
            .child(txt("Presets", 10.0, theme::TEXT_MUTED))
            .child(preset_row)
            .child(ui::divider())
            .child(search_input)
            .child(
                col()
                    .w_full()
                    .h(200.0)
                    .scroll(ScrollSpec::default())
                    .child(aura_list),
            );

        // Clear button (only shown if auras are selected)
        if !self.tracked_auras.is_empty() {
            content = content.child(
                small_button("Clear All", 9.0, theme::TEXT_MUTED, 6.0, 2.0, 3.0)
                    .hover_fill(rgba8(255, 80, 80, 0.15))
                    .on_press(on(ViewerMessage::ClearAuras)),
            );
        }
        content.key("aura-picker")
    }

    /// Event log filter bar: mode, death window, type toggles, player, copy.
    fn view_event_log_filter_bar(&self) -> El {
        let mut mode_buttons = row().gap(4.0).center_y();
        for mode in [
            EventLogMode::AllEvents,
            EventLogMode::KeyEvents,
            EventLogMode::DeathLog,
        ] {
            let active = self.event_log_mode == mode;
            let color = if active {
                Color::WHITE
            } else {
                theme::TEXT_MUTED
            };
            let mut btn = small_button(&mode.to_string(), 10.0, color, 8.0, 3.0, 4.0);
            btn = if active {
                btn.fill(rgba8(80, 140, 220, 0.4))
                    .border(1.0, rgba8(80, 140, 220, 0.6))
            } else {
                btn.hover_fill(white(0.06))
            };
            mode_buttons =
                mode_buttons.child(btn.on_press(on(ViewerMessage::SetEventLogMode(mode))));
        }

        let mut bar = row().w_full().gap(12.0).center_y().child(mode_buttons);

        // Death Log window-size picker — only visible in Death Log mode
        if self.event_log_mode == EventLogMode::DeathLog {
            let options: Vec<String> = DeathLogWindow::ALL
                .iter()
                .map(ToString::to_string)
                .collect();
            bar = bar.child(ui::dropdown(
                "death-log-window",
                &options,
                Some(&self.death_log_window.to_string()),
                90.0,
                |s: &mut App, label, tx| {
                    if let Some(w) = DeathLogWindow::ALL.iter().find(|w| w.to_string() == label) {
                        s.update(Message::Viewer(ViewerMessage::SetDeathLogWindow(*w)), tx);
                    }
                },
            ));
        }

        let types = [
            (
                "Dmg",
                self.event_log_types.show_damage,
                EventLogTypeKind::Damage,
                rgb8(200, 200, 200),
            ),
            (
                "Heal",
                self.event_log_types.show_healing,
                EventLogTypeKind::Healing,
                theme::TIMELINE_HPS,
            ),
            (
                "Death",
                self.event_log_types.show_deaths,
                EventLogTypeKind::Deaths,
                theme::TIMELINE_DEATH,
            ),
            (
                "Dispel",
                self.event_log_types.show_dispels,
                EventLogTypeKind::Dispels,
                theme::TIMELINE_DISPEL,
            ),
            (
                "Intr",
                self.event_log_types.show_interrupts,
                EventLogTypeKind::Interrupts,
                theme::TIMELINE_INTERRUPT,
            ),
        ];
        let mut type_toggles = row().gap(4.0).center_y();
        for (label, active, kind, color) in types {
            let text_color = if active { color } else { theme::TEXT_MUTED };
            let mut btn =
                small_button(label, 10.0, text_color, 6.0, 2.0, 3.0).hover_fill(white(0.06));
            if active {
                btn = btn.fill(color.alpha(0.08));
            }
            type_toggles =
                type_toggles.child(btn.on_press(on(ViewerMessage::ToggleEventLogType(kind))));
        }

        // Player filter — all combatants, sorted
        let mut player_names: Vec<String> = vec!["All Players".to_string()];
        player_names.extend(
            self.log_data
                .combatants
                .keys()
                .cloned()
                .collect::<std::collections::BTreeSet<_>>(),
        );
        let selected_player = if self.event_log_player.is_empty() {
            "All Players"
        } else {
            self.event_log_player.as_str()
        };
        let player_picker = ui::dropdown(
            "event-log-player",
            &player_names,
            Some(selected_player),
            180.0,
            |s: &mut App, name, tx| {
                let name = if name == "All Players" {
                    String::new()
                } else {
                    name
                };
                s.update(Message::Viewer(ViewerMessage::SetEventLogPlayer(name)), tx);
            },
        );

        let copy_btn = ui::ghost(txt("Copy", 10.0, theme::TEXT_SECONDARY).px(10.0).py(3.0))
            .on_press(on(ViewerMessage::CopyEventLog));

        bar.child(type_toggles)
            .child(ui::fill())
            .child(player_picker)
            .child(copy_btn)
            .px(12.0)
            .py(6.0)
            .radius(4.0)
            .fill(rgba8(20, 22, 28, 0.8))
            .border(1.0, theme::SURFACE_BORDER)
    }
}
