//! Consumes tab: raid overview, per-player breakdown, encounter matrix, and timeline.

use rune::{Cursor, ScrollSpec, el};

use super::charts::{
    build_consume_layout, consume_chart, consume_chart_height, translate_aura_to_consume,
};
#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;
use crate::theme::{rgb8, rgba8, white};

// ── Row type for the encounter matrix table ─────────────────────────────────

/// Pre-computed row data for the encounter matrix table.
struct MatrixRow {
    player: String,
    class: String,
    /// Per-category counts, indexed by position in `visible_categories`.
    counts: Vec<u64>,
    total: u64,
}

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

/// A matrix cell taking `share` of the row width, content centered.
fn cell(content: El, share: f32) -> El {
    row().grow(share).justify_center().child(content)
}

// ── Consumes Tab ────────────────────────────────────────────────────────────

impl ViewerState {
    pub(super) fn view_consumes_tab(&self) -> El {
        let modes: Vec<String> = [
            ConsumesViewMode::RaidOverview,
            ConsumesViewMode::PlayerBreakdown,
            ConsumesViewMode::EncounterMatrix,
            ConsumesViewMode::Timeline,
        ]
        .iter()
        .map(ToString::to_string)
        .collect();
        let mode_picker = ui::dropdown(
            "consumes-mode",
            &modes,
            Some(&self.consumes_mode.to_string()),
            240.0,
            |s: &mut App, label, tx| {
                let mode = match label.as_str() {
                    "Player Breakdown" => ConsumesViewMode::PlayerBreakdown,
                    "Encounter Matrix" => ConsumesViewMode::EncounterMatrix,
                    "Timeline" => ConsumesViewMode::Timeline,
                    _ => ConsumesViewMode::RaidOverview,
                };
                s.update(Message::Viewer(ViewerMessage::SetConsumesMode(mode)), tx);
            },
        );

        let consumables = self.log_data.filtered_consumables(&self.encounter_filter);
        let header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(mode_picker)
            .child(txt(
                format!("{} uses", consumables.len()),
                12.0,
                theme::TEXT_SECONDARY,
            ));

        // Timeline mode has a different layout (sidebar + chart), not scrollable
        if self.consumes_mode == ConsumesViewMode::Timeline {
            return self.view_consume_timeline(header);
        }

        let content = match self.consumes_mode {
            ConsumesViewMode::RaidOverview => self.view_raid_overview(&consumables),
            ConsumesViewMode::PlayerBreakdown => self.view_player_breakdown(&consumables),
            ConsumesViewMode::EncounterMatrix => self.view_encounter_matrix(&consumables),
            ConsumesViewMode::Timeline => unreachable!(),
        };

        ui::scroll(ui::panel(
            col()
                .w_full()
                .gap(8.0)
                .child(header)
                .child(ui::divider())
                .child(content),
        ))
    }

    // ── Timeline View ────────────────────────────────────────────────────

    /// Consumable timeline waterfall chart with a sidebar category picker.
    ///
    /// Sidebar (fixed 260pt) contains: view mode toggle (Bars/Ticks), category
    /// checkboxes with Select All / Clear All. The chart fills the remaining
    /// width with hybrid bar/tick rendering.
    #[allow(clippy::too_many_lines)] // UI layout — sidebar picker + full-width chart + tooltip
    fn view_consume_timeline(&self, header: El) -> El {
        let td = &self.timeline_data;
        let consume_accent = theme::TIMELINE_CONSUME;

        // ── Sidebar: view mode toggle ───────────────────────────────
        let mut mode_toggle = row().gap(4.0);
        for (label, mode) in [
            ("Bars", log_data::ConsumeViewMode::Bars),
            ("Ticks", log_data::ConsumeViewMode::Ticks),
        ] {
            let active = self.consume_view_mode == mode;
            let color = if active {
                Color::WHITE
            } else {
                theme::TEXT_MUTED
            };
            let mut btn = small_button(label, 9.0, color, 8.0, 2.0, 3.0);
            btn = if active {
                btn.fill(consume_accent.alpha(0.3))
                    .border(1.0, consume_accent.alpha(0.4))
            } else {
                btn.hover_fill(white(0.06))
            };
            mode_toggle =
                mode_toggle.child(btn.on_press(on(ViewerMessage::SetConsumeViewMode(mode))));
        }

        // ── Sidebar: category checkboxes ────────────────────────────
        let mut category_list = col().w_full().gap(1.0);
        for &cat in &td.available_consume_categories {
            let is_tracked = self.tracked_consume_categories.contains(&cat);
            let display = crate::consumable_data::category_display_name(cat);
            let cat_color = theme::consumable_category_color(cat);
            let check_label = if is_tracked {
                format!("[x] {display}")
            } else {
                format!("[ ] {display}")
            };
            let text_color = if is_tracked {
                cat_color
            } else {
                theme::TEXT_SECONDARY
            };
            let mut item = small_button(&check_label, 11.0, text_color, 6.0, 3.0, 2.0)
                .w_full()
                .hover_fill(white(0.08));
            if is_tracked {
                item = item.fill(cat_color.alpha(0.08));
            }
            category_list =
                category_list.child(item.on_press(on(ViewerMessage::ToggleConsumeCategory(cat))));
        }

        // ── Sidebar: Select All / Clear All buttons ─────────────────
        let all_selected = !td.available_consume_categories.is_empty()
            && td
                .available_consume_categories
                .iter()
                .all(|cat| self.tracked_consume_categories.contains(cat));
        let mut action_row = row().gap(4.0);
        if !all_selected && !td.available_consume_categories.is_empty() {
            action_row = action_row.child(
                small_button("Select All", 9.0, theme::TEXT_SECONDARY, 6.0, 2.0, 3.0)
                    .hover_fill(white(0.08))
                    .on_press(on(ViewerMessage::SelectAllConsumes)),
            );
        }
        if !self.tracked_consume_categories.is_empty() {
            action_row = action_row.child(
                small_button("Clear All", 9.0, theme::TEXT_MUTED, 6.0, 2.0, 3.0)
                    .hover_fill(rgba8(255, 80, 80, 0.15))
                    .on_press(on(ViewerMessage::ClearConsumes)),
            );
        }

        let sidebar = col()
            .w(260.0)
            .h_full()
            .gap(6.0)
            .padding(8.0)
            .radius(4.0)
            .fill(rgba8(20, 22, 28, 0.6))
            .border(1.0, theme::SURFACE_BORDER)
            .child(
                row()
                    .w_full()
                    .center_y()
                    .child(txt("View Mode", 10.0, theme::TEXT_MUTED))
                    .child(ui::fill())
                    .child(mode_toggle),
            )
            .child(ui::divider())
            .child(txt("Categories", 10.0, theme::TEXT_MUTED))
            .child(ui::scroll(category_list))
            .child(action_row);

        // ── Chart area ──────────────────────────────────────────────
        let consume_layout =
            build_consume_layout(td, &self.tracked_consume_categories, self.consume_view_mode);

        let chart_area = if consume_layout.is_empty() {
            col().grow(1.0).h_full().padding(40.0).center().child(txt(
                "Select categories from the sidebar to view consumable usage on the timeline",
                13.0,
                theme::TEXT_MUTED,
            ))
        } else {
            // Take decent vertical space: at least 300pt or the natural chart height.
            let canvas_height = consume_chart_height(&consume_layout).max(300.0);
            let chart = consume_chart(
                td,
                &consume_layout,
                self.consume_view_mode,
                self.consume_hover_second,
                None, // No zoom in the Consumes tab
                canvas_height,
            );

            // 22pt of bottom padding leaves room for the tooltip pinned over the
            // chart's bottom edge, so hovering never shifts the layout.
            let mut area = el().grow(1.0).h_full().min_h(0.0).child(
                col()
                    .w_full()
                    .h_full()
                    .scroll(ScrollSpec::default())
                    .child(chart.mb(22.0)),
            );
            if let Some(tooltip) = self.build_consume_tooltip(td) {
                area = area.child(tooltip.pin(Some(0.0), None, None, Some(0.0)));
            }
            area
        };

        // ── Assemble: header + horizontal split (sidebar | chart) ───
        let body = row()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .gap(12.0)
            .child(sidebar)
            .child(chart_area);

        col()
            .w_full()
            .h_full()
            .gap(8.0)
            .padding(12.0)
            .radius(6.0)
            .fill(theme::SURFACE)
            .border(1.0, theme::SURFACE_BORDER)
            .child(header)
            .child(ui::divider())
            .child(body)
    }

    /// Build the hover tooltip for the consumable chart.
    ///
    /// Shows both active buff intervals (for bar categories) and nearby
    /// consumable use events (for tick categories / instant-use items).
    fn build_consume_tooltip(&self, td: &TimelineData) -> Option<El> {
        let second = self.consume_hover_second?;

        let mut parts: Vec<String> = Vec::new();

        // Active aura intervals (bar data). Aura intervals use encounter-relative
        // offsets; translate to consume-timeline coordinates before comparing.
        let segments = &td.consume_aura_offset_segments;
        for (aura_name, &cat) in &td.consume_aura_categories {
            if !self.tracked_consume_categories.contains(&cat) {
                continue;
            }
            if let Some(intervals) = td.aura_intervals.get(aura_name.as_str()) {
                let mut active: Vec<&str> = intervals
                    .iter()
                    .filter(|iv| {
                        let start = translate_aura_to_consume(iv.start, segments);
                        let end = translate_aura_to_consume(iv.end, segments);
                        start <= second && second <= end
                    })
                    .map(|iv| iv.player.as_str())
                    .collect();
                active.sort_unstable();
                active.dedup();
                if !active.is_empty() {
                    parts.push(format!("{aura_name}: {}", active.join(", ")));
                }
            }
        }

        // Nearby consumable use events (tick data). The hover window scales to
        // ~0.5% of the visible duration, clamped to [5s, 30s], so ticks are easy to hit.
        let hover_radius = (td.consume_duration * 0.005).clamp(5.0, 30.0);
        let mut tick_items: HashMap<String, Vec<&str>> = HashMap::new();
        for mark in &td.consume_marks {
            if !self.tracked_consume_categories.contains(&mark.category) {
                continue;
            }
            // Skip items that have aura intervals (already shown as bars above)
            if td.aura_intervals.contains_key(mark.consumable.as_str())
                && self.consume_view_mode == log_data::ConsumeViewMode::Bars
            {
                continue;
            }
            if (mark.offset - second).abs() <= hover_radius {
                tick_items
                    .entry(mark.consumable.clone())
                    .or_default()
                    .push(&mark.player);
            }
        }
        // Sort and deduplicate tick items for display
        let mut tick_sorted: Vec<(&str, Vec<&str>)> = tick_items
            .iter()
            .map(|(name, players)| {
                let mut p = players.clone();
                p.sort_unstable();
                p.dedup();
                (name.as_str(), p)
            })
            .collect();
        tick_sorted.sort_by_key(|(name, _)| *name);
        for (name, players) in &tick_sorted {
            parts.push(format!("{name}: {}", players.join(", ")));
        }

        if parts.is_empty() {
            return None;
        }

        Some(
            row()
                .px(8.0)
                .py(3.0)
                .radius(4.0)
                .fill(rgba8(30, 30, 40, 0.9))
                .border(1.0, theme::TIMELINE_CONSUME.alpha(0.3))
                .child(txt(parts.join("  |  "), 11.0, Color::WHITE)),
        )
    }

    // ── Raid Overview View ──────────────────────────────────────────────

    /// Raid-wide per-player expandable list: each player's consumables grouped
    /// by category, sorted by total usage descending. Click a player header to
    /// expand/collapse their consumable list.
    fn view_raid_overview(&self, consumables: &[&log_data::ConsumableUse]) -> El {
        // Aggregate: player → category → item → count
        let mut player_data: HashMap<&str, HashMap<ConsumableCategory, HashMap<&str, u64>>> =
            HashMap::new();
        for c in consumables {
            if self.log_data.combatants.contains_key(c.player.as_str()) {
                *player_data
                    .entry(&c.player)
                    .or_default()
                    .entry(c.category)
                    .or_default()
                    .entry(&c.consumable)
                    .or_insert(0) += 1;
            }
        }

        if player_data.is_empty() {
            return empty_state("No consumable usage recorded");
        }

        // Sort players by total consumable count descending
        let mut player_totals: Vec<(&str, u64)> = player_data
            .iter()
            .map(|(&player, cats)| {
                let total: u64 = cats.values().flat_map(HashMap::values).sum();
                (player, total)
            })
            .collect();
        player_totals.sort_by_key(|p| std::cmp::Reverse(p.1));

        let mut content = col().w_full().gap(4.0);

        for &(player, total) in &player_totals {
            let class = self.log_data.player_class(player);
            let is_collapsed = self.collapsed_consume_players.contains(player);
            let arrow = if is_collapsed { "\u{25B6}" } else { "\u{25BC}" }; // ▶ or ▼

            // Player header row: icon + name + total + expand/collapse indicator
            content = content.child(
                row()
                    .w_full()
                    .gap(6.0)
                    .center_y()
                    .px(8.0)
                    .py(6.0)
                    .radius(4.0)
                    .fill(white(0.03))
                    .hover_fill(white(0.08))
                    .border(1.0, white(0.05))
                    .cursor(Cursor::Pointer)
                    .child(ui::class_icon(class, 20.0))
                    .child(txt(player, 13.0, theme::class_color(class)))
                    .child(ui::fill())
                    .child(txt(format!("{total} uses"), 12.0, theme::TEXT_SECONDARY))
                    .child(txt(arrow, 10.0, theme::TEXT_MUTED))
                    .on_press(on(ViewerMessage::ToggleConsumePlayer(player.to_string()))),
            );

            // If expanded, show consumables grouped by category
            if !is_collapsed && let Some(cats) = player_data.get(player) {
                let mut sorted_cats: Vec<ConsumableCategory> = cats.keys().copied().collect();
                sorted_cats.sort();

                let mut items_col = col().w_full().gap(1.0);

                for cat in &sorted_cats {
                    let cat_color = theme::consumable_category_color(*cat);

                    // Sort items by count descending
                    let mut sorted_items: Vec<(&str, u64)> = cats[cat]
                        .iter()
                        .map(|(&name, &count)| (name, count))
                        .collect();
                    sorted_items.sort_by_key(|i| std::cmp::Reverse(i.1));
                    let cat_total: u64 = sorted_items.iter().map(|(_, c)| *c).sum();

                    // Category sub-header, indented past the icon
                    items_col = items_col.child(
                        row()
                            .gap(4.0)
                            .center_y()
                            .child(ui::space(28.0, 0.0))
                            .child(el().size(6.0, 6.0).radius(3.0).fill(cat_color))
                            .child(txt(cat.to_string(), 11.0, cat_color))
                            .child(txt(format!("({cat_total})"), 10.0, theme::TEXT_MUTED)),
                    );

                    // Item rows, indented past icon + dot
                    for (name, count) in &sorted_items {
                        items_col = items_col.child(
                            row()
                                .w_full()
                                .gap(4.0)
                                .child(ui::space(44.0, 0.0))
                                .child(txt(*name, 11.0, rgb8(200, 205, 210)).grow(4.0))
                                .child(
                                    txt(count.to_string(), 11.0, theme::TEXT_SECONDARY).grow(1.0),
                                ),
                        );
                    }
                }

                content = content.child(items_col).child(ui::space(0.0, 4.0));
            }
        }

        content
    }

    // ── Player Breakdown View ───────────────────────────────────────────

    fn view_player_breakdown(&self, consumables: &[&log_data::ConsumableUse]) -> El {
        let players = aggregate_by_player(
            consumables,
            |c| &c.player,
            &self.log_data.combatants,
            |n| self.log_data.player_class(n),
        );

        let (content, _total_text) = view_event_meters_owned(
            &players,
            theme::BAR_CONSUMABLE,
            "No consumable usage recorded",
            Some(DetailType::Consumables),
            "uses",
        );
        content
    }

    // ── Encounter Matrix View ───────────────────────────────────────────

    fn view_encounter_matrix(&self, consumables: &[&log_data::ConsumableUse]) -> El {
        // Aggregate: player → category → count
        let mut player_cat_counts: HashMap<&str, HashMap<ConsumableCategory, u64>> = HashMap::new();
        for c in consumables {
            if self.log_data.combatants.contains_key(c.player.as_str()) {
                *player_cat_counts
                    .entry(&c.player)
                    .or_default()
                    .entry(c.category)
                    .or_insert(0) += 1;
            }
        }

        if player_cat_counts.is_empty() {
            return empty_state("No consumable usage recorded");
        }

        // Only categories with any usage get a column, in enum order (Flask → ... → Other)
        let mut visible_categories: Vec<ConsumableCategory> = player_cat_counts
            .values()
            .flat_map(HashMap::keys)
            .copied()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        visible_categories.sort();

        // Build rows sorted by total descending
        let mut rows: Vec<MatrixRow> = player_cat_counts
            .iter()
            .map(|(&player, cats)| {
                let counts: Vec<u64> = visible_categories
                    .iter()
                    .map(|cat| cats.get(cat).copied().unwrap_or(0))
                    .collect();
                MatrixRow {
                    player: player.to_string(),
                    class: self.log_data.player_class(player).to_string(),
                    total: counts.iter().sum(),
                    counts,
                }
            })
            .collect();
        rows.sort_by_key(|r| std::cmp::Reverse(r.total));

        let mut content = col().w_full().gap(1.0);

        // Header row (short labels for the category columns)
        let mut header_row = row()
            .w_full()
            .gap(2.0)
            .px(4.0)
            .child(txt("Player", 11.0, theme::TEXT_SECONDARY).grow(3.0));
        for cat in &visible_categories {
            header_row = header_row.child(cell(
                txt(
                    category_short_label(*cat),
                    10.0,
                    theme::consumable_category_color(*cat),
                ),
                1.0,
            ));
        }
        header_row = header_row.child(cell(txt("Total", 11.0, theme::TEXT_SECONDARY), 1.0));
        content = content.child(header_row).child(ui::divider());

        // Data rows, each clickable to open the player's detail
        for row_data in &rows {
            let mut data_row = row().w_full().gap(2.0).center_y().child(
                row()
                    .grow(3.0)
                    .gap(4.0)
                    .center_y()
                    .child(ui::class_icon(&row_data.class, 18.0))
                    .child(txt(
                        row_data.player.clone(),
                        12.0,
                        theme::class_color(&row_data.class),
                    )),
            );
            for (count, cat) in row_data.counts.iter().zip(&visible_categories) {
                let cell_text = if *count == 0 {
                    txt("\u{2013}", 11.0, theme::TEXT_MUTED) // en-dash for zero
                } else {
                    txt(
                        count.to_string(),
                        11.0,
                        theme::consumable_category_color(*cat),
                    )
                };
                data_row = data_row.child(cell(cell_text, 1.0));
            }
            data_row = data_row.child(cell(
                txt(row_data.total.to_string(), 12.0, rgb8(220, 225, 230)),
                1.0,
            ));

            content = content.child(ui::ghost(data_row.px(4.0).py(4.0)).w_full().on_press(on(
                ViewerMessage::ShowDetail(row_data.player.clone(), DetailType::Consumables),
            )));
        }

        content
    }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/// Short label for a consumable category (used as column header in the matrix).
fn category_short_label(cat: ConsumableCategory) -> &'static str {
    match cat {
        ConsumableCategory::Flask => "Flask",
        ConsumableCategory::Elixir => "Elixir",
        ConsumableCategory::Potion => "Potion",
        ConsumableCategory::Food => "Food",
        ConsumableCategory::WeaponBuff => "Weap.",
        ConsumableCategory::Juju => "Juju",
        ConsumableCategory::BlastedLands => "BL",
        ConsumableCategory::Zanza => "Zanza",
        ConsumableCategory::Scroll => "Scroll",
        ConsumableCategory::Engineering => "Eng.",
        ConsumableCategory::Bandage => "Band.",
        ConsumableCategory::Utility => "Util.",
        ConsumableCategory::Other => "Other",
    }
}
