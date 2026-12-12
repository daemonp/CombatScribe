//! Loot tab rendering: boss-grouped item tables with search and quality filtering.

#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;
use rune::{TextStyle, text_input};

// ── Loot Tab ────────────────────────────────────────────────────────────────

impl ViewerState {
    #[allow(clippy::too_many_lines)] // grouped loot with boss sections
    pub(super) fn view_loot_tab(&self) -> El {
        let search_input = text_input(&self.loot_search, TextStyle::new(13.0, 400.0))
            .key("loot-search")
            .label("Search loot")
            .single_line()
            .placeholder("Search items or players...", theme::TEXT_MUTED)
            .color(Color::WHITE)
            .grow(2.0)
            .min_w(0.0)
            .padding(6.0)
            .radius(4.0)
            .fill(theme::SURFACE)
            .border(1.0, theme::SURFACE_BORDER)
            .on_edit_opt(|s: &mut App| s.viewer_mut().map(|v| &mut v.loot_search));

        let expand_btn = ui::primary_button("Expand All", 12.0)
            .px(12.0)
            .py(4.0)
            .on_press(on(ViewerMessage::ExpandAllLoot));
        let collapse_btn = ui::primary_button("Collapse All", 12.0)
            .px(12.0)
            .py(4.0)
            .on_press(on(ViewerMessage::CollapseAllLoot));

        let header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(txt("Loot", 16.0, Color::WHITE))
            .child(ui::fill())
            .child(search_input)
            .child(expand_btn)
            .child(collapse_btn);

        // Filter loot
        let search = self.loot_search.text.as_str();
        let loot = self.get_filtered_loot();
        let filtered_loot: Vec<&LootEvent> = if search.is_empty() {
            loot.iter()
                .copied()
                .filter(|l| l.quality.is_notable())
                .collect()
        } else {
            let term = search.to_lowercase();
            loot.iter()
                .copied()
                .filter(|l| {
                    l.item_name.to_lowercase().contains(&term)
                        || l.player.to_lowercase().contains(&term)
                        || l.boss.to_lowercase().contains(&term)
                })
                .collect()
        };

        let mut content_col = col().w_full().gap(4.0);

        if filtered_loot.is_empty() {
            let msg = if loot.is_empty() {
                "No loot recorded"
            } else {
                "No notable loot (green+ quality) recorded"
            };
            content_col = content_col.child(empty_state(msg));
        } else {
            // Group by boss
            let mut by_boss: Vec<(String, Vec<&LootEvent>)> = Vec::new();
            let mut boss_order: Vec<String> = Vec::new();
            let mut boss_map: HashMap<String, Vec<&LootEvent>> = HashMap::new();

            for item in &filtered_loot {
                boss_map.entry(item.boss.clone()).or_default().push(item);
                if !boss_order.contains(&item.boss) {
                    boss_order.push(item.boss.clone());
                }
            }

            for boss in boss_order {
                if let Some(items) = boss_map.remove(&boss) {
                    by_boss.push((boss, items));
                }
            }

            for (boss, mut items) in by_boss {
                let is_collapsed = self.collapsed_bosses.contains(&boss);

                // Sort by quality
                items.sort_by(|a, b| {
                    b.quality
                        .cmp(&a.quality)
                        .then_with(|| a.item_name.cmp(&b.item_name))
                });

                let arrow = if is_collapsed { ">" } else { "v" };
                let boss_header = row()
                    .key(format!("loot-boss-{boss}"))
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .px(8.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(theme::srgb(0.25, 0.40, 0.85))
                    .hover_fill(theme::srgb(0.30, 0.45, 0.90))
                    .cursor(rune::Cursor::Pointer)
                    .child(txt(arrow, 12.0, Color::WHITE))
                    .child(txt(boss.clone(), 14.0, Color::WHITE))
                    .child(txt(
                        format!("({} items)", items.len()),
                        12.0,
                        theme::srgb(0.5, 0.5, 0.5),
                    ))
                    .on_press(on(ViewerMessage::ToggleBossCollapse(boss.clone())));

                content_col = content_col.child(boss_header);

                if !is_collapsed {
                    for item in &items {
                        let item_color = theme::quality_color(item.quality);
                        let player_color =
                            theme::class_color(self.log_data.player_class(&item.player));

                        let item_name = if item.quantity > 1 {
                            format!("{} x{}", item.item_name, item.quantity)
                        } else {
                            item.item_name.clone()
                        };

                        let mut item_row = row()
                            .w_full()
                            .gap(8.0)
                            .center_y()
                            .px(8.0)
                            .py(2.0)
                            .child(ui::space(12.0, 0.0)) // indent
                            .child(txt(item_name, 13.0, item_color).shrink())
                            .child(ui::fill())
                            .child(txt(item.player.as_str(), 13.0, player_color));

                        if let Some(traded_to) = &item.traded_to {
                            let traded_color =
                                theme::class_color(self.log_data.player_class(traded_to));
                            item_row = item_row
                                .child(txt("Traded to", 11.0, theme::TEXT_MUTED))
                                .child(txt(traded_to.as_str(), 13.0, traded_color));
                        }

                        content_col = content_col.child(item_row);
                    }
                }
            }
        }

        ui::scroll(ui::panel(
            col()
                .w_full()
                .gap(8.0)
                .child(header)
                .child(ui::divider())
                .child(content_col),
        ))
    }

    fn get_filtered_loot(&self) -> Vec<&LootEvent> {
        match &self.encounter_filter {
            EncounterFilter::All => self.log_data.loot.iter().collect(),
            EncounterFilter::AllKills | EncounterFilter::AllWipes => {
                let selected = self.log_data.selected_encounters(&self.encounter_filter);
                let boss_names: HashSet<&str> =
                    selected.iter().filter_map(|e| e.name.as_deref()).collect();
                self.log_data
                    .loot
                    .iter()
                    .filter(|l| boss_names.contains(l.boss.as_str()))
                    .collect()
            }
            EncounterFilter::AllTrash => self
                .log_data
                .loot
                .iter()
                .filter(|l| l.boss == "Trash/Other")
                .collect(),
            EncounterFilter::Single(idx) => {
                if let Some(enc) = self.log_data.encounters.get(*idx)
                    && let Some(name) = &enc.name
                {
                    return self
                        .log_data
                        .loot
                        .iter()
                        .filter(|l| l.boss == *name)
                        .collect();
                }
                Vec::new()
            }
        }
    }
}
