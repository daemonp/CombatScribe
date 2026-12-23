//! Detail overlay rendering: per-player ability breakdowns, damage taken, and opener display.

#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;
use crate::theme::white;
use rune::el;

/// Format a spell name for display: appends the pet name in Skada style
/// (e.g. `"Bite"` → `"Bite (Wolf)"`) when the ability came from a pet.
fn pet_display_spell(spell: &str, is_pet: bool, pet_name: Option<&str>) -> String {
    if is_pet {
        pet_name.map_or_else(|| spell.to_string(), |pn| format!("{spell} ({pn})"))
    } else {
        spell.to_string()
    }
}

/// Curated defensive buffs, cooldowns, externals, and consumables shown in
/// the Tank Mitigation breakdown view.
const DEFENSIVE_BUFFS: &[&str] = &[
    // Warrior
    "Shield Block",
    "Shield Wall",
    "Last Stand",
    "Defensive Stance",
    "Retaliation",
    "Diamond Flask",
    // Druid
    "Dire Bear Form",
    "Bear Form",
    "Barkskin",
    "Frenzied Regeneration",
    "Survival Instincts",
    "Savage Defense",
    // Paladin
    "Holy Shield",
    "Redoubt",
    "Righteous Fury",
    "Devotion Aura",
    "Divine Shield",
    "Divine Protection",
    "Blessing of Sanctuary",
    "Blessing of Protection",
    "Ardent Defender",
    "Bulwark of the Righteous",
    // Shaman
    "Water Shield",
    "Lightning Shield",
    "Stoneskin",
    // External & Consumables/Trinkets
    "Inspiration",
    "Ancestral Fortitude",
    "Power Word: Shield",
    "Greater Stoneshield",
    "Stoneshield",
    "Gift of Arthas",
    "Lifegiving Gem",
    "Styleen's Impeding Scarab",
    "Aegis of Preservation",
    "Elixir of Superior Defense",
    "Elixir of Fortitude",
    "Flask of the Titans",
];

// ── Row Types for Tables ────────────────────────────────────────────────────

/// Pre-computed row data for the ability breakdown table.
struct AbilityRow {
    spell: String,
    display_total: u64,
    hits: u64,
    crits: u64,
    crit_pct: f64,
    /// Average non-crit hit value (None when no normal hits exist).
    avg_hit: Option<u64>,
    /// Average crit value (None when no crits exist).
    avg_crit: Option<u64>,
    percent: f64,
    /// Overheal percentage — present only for healing breakdowns.
    oh_pct: Option<f64>,
}

/// Pre-computed row data for the damage-taken-per-ability table.
struct DamageTakenRow {
    spell: String,
    total: u64,
    hits: u64,
    avg_hit: Option<u64>,
    avg_crit: Option<u64>,
    crits: u64,
    absorbed: u64,
    resisted: u64,
    blocked: u64,
    crushing_hits: u64,
    glancing_hits: u64,
    percent: f64,
}

// ── Table Helper ─────────────────────────────────────────────────────────

/// A table: header row, then rows separated by 1-pt rules. Each column is
/// `(header label, flex share)`; every row supplies one cell per column.
fn table(
    columns: &[(&str, f32)],
    header_size: f32,
    header_color: Color,
    rows: Vec<Vec<El>>,
    pad_y: f32,
) -> El {
    let cell = |content: El, share: f32| {
        row()
            .grow(share)
            .min_w(0.0)
            .px(2.0)
            .py(pad_y)
            .child(content.shrink())
    };
    let mut header = row().w_full();
    for &(label, share) in columns {
        header = header.child(cell(txt(label, header_size, header_color), share));
    }
    let mut table = col().w_full().child(header);
    for cells in rows {
        let mut r = row().w_full();
        for (content, &(_, share)) in cells.into_iter().zip(columns) {
            r = r.child(cell(content, share));
        }
        table = table.child(ui::divider()).child(r);
    }
    table
}

/// Two-column "label  count" row (3 : 1 width split).
fn label_count_row(label: &str, count: u64, color: Color) -> El {
    row()
        .w_full()
        .gap(4.0)
        .child(txt(label, 13.0, color).grow(3.0).min_w(0.0))
        .child(
            txt(count.to_string(), 13.0, Color::WHITE)
                .grow(1.0)
                .min_w(0.0),
        )
}

/// Plain 14-pt message.
fn note(msg: &str) -> El {
    txt(msg, 14.0, Color::WHITE)
}

// ── Detail Overlay ──────────────────────────────────────────────────────────

impl ViewerState {
    pub(super) fn view_detail_overlay(&self, detail: &DetailView) -> El {
        let close_btn = ui::primary_button("X", 14.0)
            .px(10.0)
            .py(4.0)
            .label("Close")
            .on_press(on(ViewerMessage::CloseDetail));

        let title = match &detail.detail_type {
            DetailType::Damage => format!("{} - Damage Breakdown", detail.player_name),
            DetailType::DamageTaken => {
                format!("{} - Damage Taken Breakdown", detail.player_name)
            }
            DetailType::Healing => {
                format!("{} - {} Breakdown", detail.player_name, self.healing_type)
            }
            DetailType::HealingTaken => {
                format!("{} - Healing Taken Breakdown", detail.player_name)
            }
            DetailType::Mitigation => {
                format!("{} - Tank Mitigation Breakdown", detail.player_name)
            }
            DetailType::Dispels => format!("{} - Dispel Breakdown", detail.player_name),
            DetailType::Interrupts => format!("{} - Interrupt Breakdown", detail.player_name),
            DetailType::Resurrects => format!("{} - Resurrection Breakdown", detail.player_name),
            DetailType::Avoidance => format!("{} - Avoidance Breakdown", detail.player_name),
            DetailType::Buffs => format!("{} - Buff Breakdown", detail.player_name),
            DetailType::Consumables => format!("{} - Consumable Usage", detail.player_name),
            DetailType::Deaths => format!("{} - Death Recap", detail.player_name),
        };

        // Player info bar (spec/race/guild) — shown for all detail types
        let player_info = self.view_player_info_bar(&detail.player_name);

        let header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(txt(title, 18.0, Color::WHITE))
            .child(ui::fill())
            .child(close_btn);

        let content = match &detail.detail_type {
            DetailType::Damage | DetailType::Healing => {
                self.view_ability_breakdown(&detail.player_name, detail.detail_type)
            }
            DetailType::DamageTaken => self.view_damage_taken_breakdown(&detail.player_name),
            DetailType::HealingTaken => self.view_healing_taken_breakdown(&detail.player_name),
            DetailType::Mitigation => self.view_mitigation_breakdown(&detail.player_name),
            DetailType::Dispels => self.view_dispel_detail(&detail.player_name),
            DetailType::Interrupts => self.view_interrupt_detail(&detail.player_name),
            DetailType::Resurrects => self.view_resurrect_detail(&detail.player_name),
            DetailType::Avoidance => self.view_avoidance_detail(&detail.player_name),
            DetailType::Buffs => self.view_buff_detail(&detail.player_name),
            DetailType::Consumables => self.view_consumable_detail(&detail.player_name),
            DetailType::Deaths => self.view_death_detail(&detail.player_name),
        };

        ui::scroll(
            ui::panel(
                col()
                    .w_full()
                    .gap(10.0)
                    .child(header)
                    .child(player_info)
                    .child(ui::divider())
                    .child(content),
            )
            .padding(14.0)
            .radius(8.0),
        )
        .key("detail-scroll")
    }

    #[allow(clippy::too_many_lines)] // UI layout — ability table with opener sequence
    fn view_ability_breakdown(&self, player: &str, dtype: DetailType) -> El {
        let (stats, duration) = self.log_data.filtered_stats(&self.encounter_filter);
        let Some(ps) = stats.get(player) else {
            return note("No data");
        };

        let is_healing = dtype == DetailType::Healing;

        let (abilities, total) = match dtype {
            DetailType::Damage => (&ps.abilities, ps.damage),
            DetailType::Healing => {
                let heal_total = match self.healing_type {
                    HealingType::Healing | HealingType::Effective | HealingType::HealingTaken => {
                        ps.effective_healing
                    }
                    HealingType::Raw => ps.healing,
                    HealingType::Overhealing => ps.overhealing,
                };
                (&ps.healing_abilities, heal_total)
            }
            _ => return note("Invalid detail type"),
        };

        // Sort personal abilities first (by total desc), then pet abilities.
        let mut sorted: Vec<(&String, &AbilityStats)> = abilities.iter().collect();
        sorted.sort_by(|a, b| {
            a.1.is_pet
                .cmp(&b.1.is_pet)
                .then_with(|| b.1.total.cmp(&a.1.total))
        });

        let total_hits: u64 = sorted.iter().map(|(_, a)| a.hits).sum();
        let total_crits: u64 = sorted.iter().map(|(_, a)| a.crits).sum();
        let total_crit_amount: u64 = sorted.iter().map(|(_, a)| a.crit_total).sum();
        let crit_rate = if total_hits > 0 {
            (total_crits as f64 / total_hits as f64) * 100.0
        } else {
            0.0
        };
        let pps = if duration > 0.0 {
            total as f64 / duration
        } else {
            0.0
        };

        // Compute aggregate avg hit / avg crit for summary line
        let normal_hits = total_hits.saturating_sub(total_crits);
        let noncrit_amount = total.saturating_sub(total_crit_amount);
        let avg_hit_str = noncrit_amount
            .checked_div(normal_hits)
            .map_or("-".to_string(), theme::format_number);
        let avg_crit_str = total_crit_amount
            .checked_div(total_crits)
            .map_or("-".to_string(), theme::format_number);

        let heal_value_label = match self.healing_type {
            HealingType::Healing | HealingType::Effective | HealingType::HealingTaken => {
                "Effective"
            }
            HealingType::Raw => "Raw",
            HealingType::Overhealing => "Overheal",
        };

        let summary_str = if is_healing {
            let overheal_pct = if ps.healing > 0 {
                #[allow(clippy::cast_precision_loss)] // healing values never approach 2^52
                let pct = ps.overhealing as f64 / ps.healing as f64 * 100.0;
                pct
            } else {
                0.0
            };
            format!(
                "{}: {} | Per Second: {}/s | Duration: {} | Overheal: {:.1}% | Hits: {} | Crits: {} | Crit Rate: {:.1}% | Avg Hit: {} | Avg Crit: {}",
                heal_value_label,
                theme::format_number(total),
                theme::format_number_f64(pps),
                theme::format_duration(duration),
                overheal_pct,
                total_hits,
                total_crits,
                crit_rate,
                avg_hit_str,
                avg_crit_str,
            )
        } else {
            format!(
                "Total: {} | Per Second: {}/s | Duration: {} | Hits: {} | Crits: {} | Crit Rate: {:.1}% | Avg Hit: {} | Avg Crit: {}",
                theme::format_number(total),
                theme::format_number_f64(pps),
                theme::format_duration(duration),
                total_hits,
                total_crits,
                crit_rate,
                avg_hit_str,
                avg_crit_str,
            )
        };
        let summary = txt(summary_str, 12.0, theme::TEXT_SECONDARY);

        // Opener
        let event_type = match dtype {
            DetailType::Damage => PlayerEventType::Damage,
            _ => PlayerEventType::Healing,
        };
        let opener = self
            .log_data
            .opener_sequence(player, event_type, &self.encounter_filter);

        let mut opener_section = col();
        if !opener.is_empty() {
            opener_section =
                opener_section.child(txt("Opener (first 10s)", 13.0, theme::TEXT_MUTED));
            let mut opener_row = row().gap(4.0).center_y();
            for (i, o) in opener.iter().enumerate() {
                if i > 0 {
                    opener_row = opener_row.child(txt("->", 11.0, theme::TEXT_MUTED));
                }
                let crit_marker = if o.is_crit { "!" } else { "" };
                let delay_str = if o.delay > 0.0 {
                    format!(" +{:.1}s", o.delay)
                } else {
                    String::new()
                };
                opener_row = opener_row.child(
                    col()
                        .gap(2.0)
                        .padding(4.0)
                        .radius(3.0)
                        .fill(white(0.05))
                        .child(txt(format!("{}. {}", i + 1, o.spell), 11.0, Color::WHITE))
                        .child(txt(
                            format!(
                                "{}{}{}",
                                theme::format_number(o.amount),
                                crit_marker,
                                delay_str
                            ),
                            10.0,
                            theme::TEXT_SECONDARY,
                        )),
                );
            }
            opener_section = opener_section.child(opener_row);
        }

        // ── Ability Breakdown Bars ───────────────────────────────────
        //
        // Visual meter bars showing each ability's contribution to total,
        // placed above the detailed stats table.
        let class_str = self.log_data.player_class(player);
        let class_color = theme::class_color(class_str);
        let max_ability = sorted.iter().map(|(_, a)| a.total).max().unwrap_or(0);
        let bar_scale = adaptive_scale(max_ability, max_ability);

        // Pet name for Skada-style display (e.g. "Bite" → "Bite (Wolf)")
        let pet_name = self
            .log_data
            .combatants
            .get(player)
            .and_then(|c| c.pet_name.as_deref());
        // Muted bar color for pet abilities: half the sRGB value, which is ~0.2176× in linear light.
        let pet_bar_color = Color {
            r: class_color.r * 0.2176,
            g: class_color.g * 0.2176,
            b: class_color.b * 0.2176,
            a: 1.0,
        };

        // Value shown for an ability under the current healing type.
        let display_value = |ab: &AbilityStats| {
            if is_healing {
                match self.healing_type {
                    HealingType::Healing | HealingType::Effective | HealingType::HealingTaken => {
                        ab.effective
                    }
                    HealingType::Raw => ab.total,
                    HealingType::Overhealing => ab.overheal,
                }
            } else {
                ab.total
            }
        };

        let mut ability_bars = col().w_full().gap(2.0);
        let mut seen_pet_separator = false;
        for (rank, (spell, ab)) in sorted.iter().enumerate() {
            // Insert a separator before the first pet ability
            if ab.is_pet && !seen_pet_separator && !is_healing {
                seen_pet_separator = true;
                ability_bars = ability_bars.child(txt("Pet", 11.0, theme::TEXT_MUTED));
            }

            let display_val = display_value(ab);
            let aps = per_second(display_val, duration);
            let pct = percent_of(display_val, total);
            let bar_pct = scaled_percent(display_val, bar_scale);

            let value_text = format!(
                "{} - {}/s",
                theme::format_number(display_val),
                theme::format_number_f64(aps)
            );
            let display_spell = pet_display_spell(spell, ab.is_pet, pet_name);
            let bar_color = if ab.is_pet {
                pet_bar_color
            } else {
                class_color
            };

            // Inner bar content: rank + spell left, value right
            let inner = row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(
                    on_bar(txt(
                        format!("{}. {display_spell}", rank + 1),
                        11.0,
                        Color::WHITE,
                    ))
                    .shrink()
                    .truncate(),
                )
                .child(ui::fill())
                .child(on_bar(txt(value_text, 11.0, theme::rgb8(220, 225, 230))));

            // Percentage label (outside bar, right side)
            let pct_label = row().w(45.0).justify_end().child(txt(
                format!("{pct:.1}%"),
                11.0,
                theme::TEXT_MUTED,
            ));

            ability_bars = ability_bars.child(
                row()
                    .w_full()
                    .gap(4.0)
                    .center_y()
                    .child(make_bar(inner, bar_pct, bar_color))
                    .child(pct_label),
            );
        }

        let bars_section = col()
            .w_full()
            .gap(4.0)
            .child(txt("Ability Breakdown", 13.0, theme::TEXT_MUTED))
            .child(ability_bars);

        // Pre-compute row data for the table — healing gets an extra "OH%" column
        #[allow(clippy::cast_precision_loss)] // ability totals never approach 2^52
        let rows: Vec<AbilityRow> = sorted
            .iter()
            .map(|(spell, ab)| {
                let display_total = display_value(ab);
                let percent = if total > 0 {
                    display_total as f64 / total as f64 * 100.0
                } else {
                    0.0
                };
                let crit_pct = if ab.hits > 0 {
                    ab.crits as f64 / ab.hits as f64 * 100.0
                } else {
                    0.0
                };
                let normal_hits = ab.hits.saturating_sub(ab.crits);
                let noncrit_total = display_total.saturating_sub(ab.crit_total);
                let oh_pct = if is_healing && ab.total > 0 {
                    Some(ab.overheal as f64 / ab.total as f64 * 100.0)
                } else {
                    None
                };
                AbilityRow {
                    spell: pet_display_spell(spell, ab.is_pet, pet_name),
                    display_total,
                    hits: ab.hits,
                    crits: ab.crits,
                    crit_pct,
                    avg_hit: noncrit_total.checked_div(normal_hits),
                    avg_crit: ab.crit_total.checked_div(ab.crits),
                    percent,
                    oh_pct,
                }
            })
            .collect();

        let value_label = if is_healing {
            heal_value_label
        } else {
            "Total"
        };
        let fmt_avg = |val: Option<u64>| val.map_or("-".to_string(), theme::format_number);
        let cell = |s: String| txt(s, 12.0, Color::WHITE);

        let mut columns = vec![("Ability", 3.0), (value_label, 1.0)];
        if is_healing {
            columns.push(("OH%", 1.0));
        }
        columns.extend([
            ("Hits", 1.0),
            ("Crits", 1.0),
            ("Crit%", 1.0),
            ("Avg Hit", 1.0),
            ("Avg Crit", 1.0),
            ("%", 1.0),
        ]);
        let table_rows = rows
            .into_iter()
            .map(|r| {
                let mut cells = vec![cell(r.spell), cell(theme::format_number(r.display_total))];
                if is_healing {
                    cells.push(txt(
                        format!("{:.1}%", r.oh_pct.unwrap_or(0.0)),
                        12.0,
                        theme::TEXT_SECONDARY,
                    ));
                }
                cells.extend([
                    cell(r.hits.to_string()),
                    cell(r.crits.to_string()),
                    cell(format!("{:.1}%", r.crit_pct)),
                    cell(fmt_avg(r.avg_hit)),
                    cell(fmt_avg(r.avg_crit)),
                    cell(format!("{:.1}%", r.percent)),
                ]);
                cells
            })
            .collect();

        let table_section = col()
            .w_full()
            .gap(4.0)
            .child(txt("Detailed Stats", 13.0, theme::TEXT_MUTED))
            .child(table(&columns, 12.0, Color::WHITE, table_rows, 2.0));

        col()
            .w_full()
            .gap(10.0)
            .child(summary)
            .child(opener_section)
            .child(bars_section)
            .child(ui::divider())
            .child(table_section)
    }

    // ── Damage Taken Breakdown ──────────────────────────────────────────

    /// Render the damage taken detail view: grouped by source, showing each
    /// ability with mitigation columns (absorbed, resisted, blocked, crush,
    /// glancing).  This lets tanks compare incoming damage and their mitigation
    /// against other tanks on the same encounter.
    fn view_damage_taken_breakdown(&self, player: &str) -> El {
        let (stats, duration) = self.log_data.filtered_stats(&self.encounter_filter);
        let Some(ps) = stats.get(player) else {
            return note("No data");
        };

        let total = ps.damage_taken;
        if total == 0 {
            return note("No damage taken");
        }

        let dtps = per_second(total, duration);
        let summary = txt(
            format!(
                "Total Taken: {} | Per Second: {}/s | Duration: {}",
                theme::format_number(total),
                theme::format_number_f64(dtps),
                theme::format_duration(duration),
            ),
            12.0,
            theme::TEXT_SECONDARY,
        );

        col()
            .w_full()
            .gap(12.0)
            .child(summary)
            .child(render_damage_taken_sources(ps))
    }

    // ── Healing Taken Breakdown ─────────────────────────────────────────

    /// Render the healing taken detail view: summary line, per-healer overview
    /// bars, and per-healer spell breakdown tables.
    #[allow(clippy::too_many_lines)] // UI layout — summary, healer bars, and grouped spell tables
    fn view_healing_taken_breakdown(&self, player: &str) -> El {
        let (stats, duration) = self.log_data.filtered_stats(&self.encounter_filter);
        let Some(ps) = stats.get(player) else {
            return note("No healing taken");
        };

        let eff_total = ps.effective_healing_taken;
        let oh_total = ps.overhealing_taken;
        if eff_total == 0 && oh_total == 0 {
            return note("No healing taken");
        }

        let raw_total = ps.healing_taken;
        let oh_pct = percent_of(oh_total, raw_total);
        let hps = per_second(eff_total, duration);

        let summary = txt(
            format!(
                "Effective Taken: {} | Overheal: {} ({:.1}%) | Per Second: {}/s | Duration: {}",
                theme::format_number(eff_total),
                theme::format_number(oh_total),
                oh_pct,
                theme::format_number_f64(hps),
                theme::format_duration(duration),
            ),
            12.0,
            theme::TEXT_SECONDARY,
        );

        // Aggregate per-healer totals: (healer, effective, overheal, raw)
        let mut healers: Vec<(&String, u64, u64, u64)> = ps
            .healing_taken_breakdown
            .iter()
            .map(|(healer, abilities)| {
                let eff: u64 = abilities.values().map(|a| a.effective).sum();
                let oh: u64 = abilities.values().map(|a| a.overheal).sum();
                let raw: u64 = abilities.values().map(|a| a.total).sum();
                (healer, eff, oh, raw)
            })
            .collect();
        healers.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| b.3.cmp(&a.3))
                .then_with(|| a.0.cmp(b.0))
        });

        let max_healer = healers.iter().map(|h| h.1).max().unwrap_or(0);
        let bar_scale = adaptive_scale(max_healer, max_healer);

        let mut healer_bars = col().w_full().gap(2.0);
        for (rank, (healer, h_eff, h_oh, h_raw)) in healers.iter().enumerate() {
            let h_oh_pct = percent_of(*h_oh, *h_raw);
            let h_hps = per_second(*h_eff, duration);
            let share = percent_of(*h_eff, eff_total);
            let bar_pct = scaled_percent(*h_eff, bar_scale);
            let bar_color = theme::class_color(self.log_data.player_class(healer));

            let value_text = format!(
                "{} eff ({:.1}% oh) - {}/s",
                theme::format_number(*h_eff),
                h_oh_pct,
                theme::format_number_f64(h_hps),
            );
            let inner = row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(
                    on_bar(txt(format!("{}. {healer}", rank + 1), 11.0, Color::WHITE))
                        .shrink()
                        .truncate(),
                )
                .child(ui::fill())
                .child(on_bar(txt(value_text, 11.0, theme::rgb8(220, 225, 230))));

            let pct_label = row().w(45.0).justify_end().child(txt(
                format!("{share:.1}%"),
                11.0,
                theme::TEXT_MUTED,
            ));

            healer_bars = healer_bars.child(
                row()
                    .w_full()
                    .gap(4.0)
                    .center_y()
                    .child(make_bar(inner, bar_pct, bar_color))
                    .child(pct_label),
            );
        }

        let bars_section = col()
            .w_full()
            .gap(4.0)
            .child(txt("Healers", 13.0, theme::TEXT_MUTED))
            .child(healer_bars);

        let columns = [
            ("Ability", 3.0),
            ("Effective", 1.5),
            ("Overheal", 1.5),
            ("OH%", 1.0),
            ("Hits", 1.0),
            ("Crits", 1.0),
            ("Crit%", 1.0),
            ("Avg Hit", 1.5),
            ("Avg Crit", 1.5),
            ("%", 1.0),
        ];
        let fmt_avg = |val: Option<u64>| val.map_or("-".to_string(), theme::format_number);
        let cell = |s: String| txt(s, 12.0, Color::WHITE);
        let muted = |s: String| txt(s, 12.0, theme::TEXT_SECONDARY);

        let mut content = col()
            .w_full()
            .gap(12.0)
            .child(summary)
            .child(bars_section)
            .child(ui::divider());

        for (healer_name, h_eff, h_oh, h_raw) in &healers {
            let Some(abilities) = ps.healing_taken_breakdown.get(*healer_name) else {
                continue;
            };

            let healer_color = theme::class_color(self.log_data.player_class(healer_name));
            let h_oh_pct = percent_of(*h_oh, *h_raw);
            let share = percent_of(*h_eff, eff_total);
            let healer_header = row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(txt(healer_name.as_str(), 14.0, healer_color))
                .child(ui::fill())
                .child(txt(
                    format!(
                        "{} eff ({:.1}% oh, {:.1}%)",
                        theme::format_number(*h_eff),
                        h_oh_pct,
                        share,
                    ),
                    12.0,
                    theme::TEXT_SECONDARY,
                ));

            let mut sorted_abilities: Vec<(&String, &AbilityStats)> = abilities.iter().collect();
            sorted_abilities.sort_by(|a, b| {
                b.1.effective
                    .cmp(&a.1.effective)
                    .then_with(|| b.1.total.cmp(&a.1.total))
            });

            let table_rows = sorted_abilities
                .iter()
                .map(|(spell_name, ab)| {
                    let ab_oh_pct = percent_of(ab.overheal, ab.total);
                    let crit_pct = percent_of(ab.crits, ab.hits);
                    let normal_hits = ab.hits.saturating_sub(ab.crits);
                    let noncrit_total = ab.total.saturating_sub(ab.crit_total);
                    let avg_hit = noncrit_total.checked_div(normal_hits);
                    let avg_crit = ab.crit_total.checked_div(ab.crits);
                    let ab_share = percent_of(ab.effective, eff_total);

                    vec![
                        cell((*spell_name).clone()),
                        cell(theme::format_number(ab.effective)),
                        muted(theme::format_number(ab.overheal)),
                        muted(format!("{ab_oh_pct:.1}%")),
                        cell(ab.hits.to_string()),
                        cell(ab.crits.to_string()),
                        cell(format!("{crit_pct:.1}%")),
                        cell(fmt_avg(avg_hit)),
                        cell(fmt_avg(avg_crit)),
                        cell(format!("{ab_share:.1}%")),
                    ]
                })
                .collect();

            content = content.child(col().w_full().gap(4.0).child(healer_header).child(table(
                &columns,
                11.0,
                Color::WHITE,
                table_rows,
                2.0,
            )));
        }

        content
    }

    // ── Tank Mitigation Breakdown ───────────────────────────────────────

    /// Render the tank mitigation detail view: summary line, side-by-side
    /// attack table and damage mitigation breakdown, defensive buff/cooldown
    /// uptimes, and incoming damage grouped by source & ability.
    #[allow(clippy::too_many_lines)] // UI layout — summary, dual tables, buff uptimes, and damage taken
    fn view_mitigation_breakdown(&self, player: &str) -> El {
        let (stats, duration) = self.log_data.filtered_stats(&self.encounter_filter);
        let Some(ps) = stats.get(player) else {
            return note("No mitigation data");
        };

        let summary = ps.mitigation_summary();
        if summary.total_incoming == 0 && summary.total_swings == 0 {
            return note("No mitigation data");
        }

        let dtps = per_second(summary.damage_taken, duration);
        let summary_line = txt(
            format!(
                "Incoming: {} | Mitigated: {} ({:.1}%) | Taken: {} ({}/s) | Avoidance: {:.1}% | Block: {:.1}% | Duration: {}",
                theme::format_number(summary.total_incoming),
                theme::format_number(summary.total_mitigated),
                summary.mitigation_pct,
                theme::format_number(summary.damage_taken),
                theme::format_number_f64(dtps),
                summary.avoidance_pct,
                summary.block_pct,
                theme::format_duration(duration),
            ),
            12.0,
            theme::TEXT_SECONDARY,
        );

        // ── Left: Attack Table ───────────────────────────────────────
        let attack_row = |label: String, count: u64, pct: f64, color: Color| {
            vec![
                txt(label, 12.0, color),
                txt(count.to_string(), 12.0, color),
                txt(format!("{pct:.1}%"), 12.0, color),
            ]
        };

        let blocked_label = if summary.blocked > 0 && summary.partial_blocks > 0 {
            if summary.full_blocks > 0 {
                format!(
                    "Blocked (avg {} partial)",
                    theme::format_number(summary.blocked / summary.partial_blocks),
                )
            } else {
                format!(
                    "Blocked (avg {})",
                    theme::format_number(summary.blocked / summary.partial_blocks),
                )
            }
        } else if summary.blocked > 0 && summary.total_blocks > 0 {
            format!(
                "Blocked (avg {})",
                theme::format_number(summary.blocked / summary.total_blocks),
            )
        } else {
            "Blocked".to_string()
        };

        let mut attack_rows = vec![
            attack_row(
                "Avoided (Dodge + Parry + Miss)".to_string(),
                summary.avoided,
                summary.avoidance_pct,
                Color::WHITE,
            ),
            attack_row(
                "  Dodge".to_string(),
                summary.dodges,
                percent_of(summary.dodges, summary.total_swings),
                theme::TEXT_SECONDARY,
            ),
            attack_row(
                "  Parry".to_string(),
                summary.parries,
                percent_of(summary.parries, summary.total_swings),
                theme::TEXT_SECONDARY,
            ),
            attack_row(
                "  Miss".to_string(),
                summary.misses,
                percent_of(summary.misses, summary.total_swings),
                theme::TEXT_SECONDARY,
            ),
            attack_row(
                blocked_label,
                summary.total_blocks,
                summary.block_pct,
                Color::WHITE,
            ),
        ];

        if summary.full_absorbs > 0 {
            attack_rows.push(attack_row(
                "Full Absorb".to_string(),
                summary.full_absorbs,
                percent_of(summary.full_absorbs, summary.total_swings),
                Color::WHITE,
            ));
        }
        if summary.full_resists > 0 {
            attack_rows.push(attack_row(
                "Full Resist".to_string(),
                summary.full_resists,
                percent_of(summary.full_resists, summary.total_swings),
                Color::WHITE,
            ));
        }

        let crit_color = if summary.crits > 0 {
            theme::rgb8(230, 180, 70)
        } else {
            Color::WHITE
        };
        let crush_color = if summary.crushing_hits > 0 {
            theme::rgb8(220, 90, 90)
        } else {
            Color::WHITE
        };

        attack_rows.push(attack_row(
            "Hits (Landed)".to_string(),
            summary.landed_hits,
            percent_of(summary.landed_hits, summary.total_swings),
            Color::WHITE,
        ));
        attack_rows.push(attack_row(
            "Crits".to_string(),
            summary.crits,
            summary.crit_pct,
            crit_color,
        ));
        attack_rows.push(attack_row(
            "Crushing Blows".to_string(),
            summary.crushing_hits,
            summary.crush_pct,
            crush_color,
        ));

        let attack_columns = [("Outcome", 3.0), ("Count", 1.0), ("%", 1.0)];
        let attack_table = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(4.0)
            .child(txt(
                format!("Attack Table ({} swings)", summary.total_swings),
                13.0,
                theme::TEXT_MUTED,
            ))
            .child(table(&attack_columns, 11.0, Color::WHITE, attack_rows, 2.0));

        // ── Right: Damage Mitigation ─────────────────────────────────
        let mit_row = |label: &str, amount: u64, pct: f64, color: Color| {
            vec![
                txt(label, 12.0, color),
                txt(theme::format_number(amount), 12.0, color),
                txt(format!("{pct:.1}%"), 12.0, color),
            ]
        };

        let mut mit_rows = Vec::new();
        if summary.armor_mitigated > 0 {
            mit_rows.push(mit_row(
                "Armor / DR",
                summary.armor_mitigated,
                percent_of(summary.armor_mitigated, summary.total_incoming),
                theme::TEXT_SECONDARY,
            ));
        }
        if summary.blocked > 0 {
            mit_rows.push(mit_row(
                "Blocked",
                summary.blocked,
                percent_of(summary.blocked, summary.total_incoming),
                theme::TEXT_SECONDARY,
            ));
        }
        if summary.absorbed > 0 {
            mit_rows.push(mit_row(
                "Absorbed",
                summary.absorbed,
                percent_of(summary.absorbed, summary.total_incoming),
                theme::TEXT_SECONDARY,
            ));
        }
        if summary.resisted > 0 {
            mit_rows.push(mit_row(
                "Resisted",
                summary.resisted,
                percent_of(summary.resisted, summary.total_incoming),
                theme::TEXT_SECONDARY,
            ));
        }
        mit_rows.push(mit_row(
            "Total Mitigated",
            summary.total_mitigated,
            summary.mitigation_pct,
            Color::WHITE,
        ));
        mit_rows.push(mit_row(
            "Damage Taken",
            summary.damage_taken,
            percent_of(summary.damage_taken, summary.total_incoming),
            Color::WHITE,
        ));

        let mit_columns = [("Source", 3.0), ("Amount", 1.5), ("%", 1.0)];
        let mit_table = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(4.0)
            .child(txt("Damage Mitigation", 13.0, theme::TEXT_MUTED))
            .child(table(&mit_columns, 11.0, Color::WHITE, mit_rows, 2.0));

        let dual_tables = row()
            .w_full()
            .gap(12.0)
            .items_start()
            .child(attack_table)
            .child(mit_table);

        // ── Defensive Buff & Cooldown Uptimes ────────────────────────
        let (uptimes, buff_duration) = self.log_data.compute_buff_uptimes(&self.encounter_filter);
        let mut def_buffs: Vec<(&String, &log_data::BuffUptime)> = uptimes
            .get(player)
            .map(|player_buffs| {
                player_buffs
                    .iter()
                    .filter(|(name, _)| DEFENSIVE_BUFFS.contains(&name.as_str()))
                    .collect()
            })
            .unwrap_or_default();
        def_buffs.sort_by(|a, b| {
            b.1.fraction
                .total_cmp(&a.1.fraction)
                .then_with(|| b.1.gains.cmp(&a.1.gains))
                .then_with(|| a.0.cmp(b.0))
        });

        let buff_section = if def_buffs.is_empty() {
            col()
                .w_full()
                .gap(4.0)
                .child(txt(
                    "Defensive Buff & Cooldown Uptimes",
                    13.0,
                    theme::TEXT_MUTED,
                ))
                .child(txt("No defensive buffs logged", 12.0, theme::TEXT_MUTED))
        } else {
            let buff_columns = [
                ("Buff", 3.0),
                ("Uptime", 1.0),
                ("Duration", 1.5),
                ("Gains", 1.0),
            ];
            let buff_rows = def_buffs
                .into_iter()
                .map(|(name, bu)| {
                    let dur_str = if bu.fraction > 0.0 && buff_duration > 0.0 {
                        theme::format_duration(bu.fraction * buff_duration)
                    } else {
                        "-".to_string()
                    };
                    vec![
                        txt(name.as_str(), 12.0, Color::WHITE),
                        txt(format!("{:.1}%", bu.fraction * 100.0), 12.0, Color::WHITE),
                        txt(dur_str, 12.0, theme::TEXT_SECONDARY),
                        txt(bu.gains.to_string(), 12.0, Color::WHITE),
                    ]
                })
                .collect();
            col()
                .w_full()
                .gap(4.0)
                .child(txt(
                    "Defensive Buff & Cooldown Uptimes",
                    13.0,
                    theme::TEXT_MUTED,
                ))
                .child(table(&buff_columns, 11.0, Color::WHITE, buff_rows, 2.0))
        };

        let mut content = col()
            .w_full()
            .gap(12.0)
            .child(summary_line)
            .child(dual_tables)
            .child(ui::divider())
            .child(buff_section);

        if !ps.damage_taken_breakdown.is_empty() {
            content = content
                .child(ui::divider())
                .child(txt("Incoming Damage by Source", 13.0, theme::TEXT_MUTED))
                .child(render_damage_taken_sources(ps));
        }

        content
    }

    fn view_dispel_detail(&self, player: &str) -> El {
        let dispels = self.log_data.filtered_dispels(&self.encounter_filter);
        let events: Vec<(&str, &str)> = dispels
            .iter()
            .filter(|d| d.caster == player)
            .map(|d| (d.spell.as_str(), d.target.as_str()))
            .collect();
        view_spell_target_detail(&events, "Dispels", theme::BAR_DISPEL)
    }

    fn view_interrupt_detail(&self, player: &str) -> El {
        let interrupts = self.log_data.filtered_interrupts(&self.encounter_filter);
        let events: Vec<(&str, &str)> = interrupts
            .iter()
            .filter(|i| i.caster == player)
            .map(|i| (i.spell.as_str(), i.target.as_str()))
            .collect();
        view_spell_target_detail(&events, "Interrupts", theme::BAR_INTERRUPT)
    }

    fn view_resurrect_detail(&self, player: &str) -> El {
        let resurrects: Vec<&ResurrectEvent> = self
            .log_data
            .filtered_resurrects(&self.encounter_filter)
            .into_iter()
            .filter(|r| r.caster == player)
            .collect();

        let content = col().w_full().gap(8.0).child(txt(
            format!("Total Resurrections: {}", resurrects.len()),
            12.0,
            theme::TEXT_SECONDARY,
        ));
        if resurrects.is_empty() {
            return content;
        }

        let rows = resurrects
            .iter()
            .map(|r| {
                vec![
                    txt(r.target.as_str(), 13.0, Color::WHITE),
                    txt(r.spell.as_str(), 13.0, Color::WHITE),
                    txt(format_timestamp(r.timestamp), 12.0, theme::TEXT_SECONDARY),
                ]
            })
            .collect();
        let columns = [("Target", 2.0), ("Spell", 2.0), ("Time", 1.0)];
        content.child(table(&columns, 12.0, Color::WHITE, rows, 2.0))
    }

    fn view_avoidance_detail(&self, player: &str) -> El {
        let (stats, _) = self.log_data.filtered_stats(&self.encounter_filter);
        let Some(av) = stats.get(player).map(|ps| &ps.avoidance) else {
            return note("No avoidance data");
        };
        if av.total() == 0 && av.misses == 0 && av.total_full_mitigation() == 0 {
            return note("No avoidance data");
        }

        let summary = txt(
            format!("Total Attacks Avoided: {}", av.total()),
            12.0,
            theme::TEXT_SECONDARY,
        );

        let avoidance_rows = [
            ("Dodges", av.dodges),
            ("Parries", av.parries),
            ("Blocks", av.blocks),
            ("Attacks Missed You", av.missed_by),
            ("Your Attacks Missed", av.misses),
        ];

        let mut avoidance_col = col().w_full().gap(4.0);
        for (label, count) in avoidance_rows {
            avoidance_col = avoidance_col.child(label_count_row(label, count, Color::WHITE));
        }

        // Full mitigation section (attacks that dealt 0 damage)
        let full_mit = av.total_full_mitigation();
        let mut content = col().w_full().gap(8.0).child(summary).child(avoidance_col);

        if full_mit > 0 {
            let mit_rows = [
                ("Full Resists", av.full_resists),
                ("Full Absorbs", av.full_absorbs),
                ("Full Blocks", av.full_blocks),
            ];

            let mut mit_col = col().w_full().gap(4.0);
            for (label, count) in mit_rows {
                if count > 0 {
                    mit_col = mit_col.child(label_count_row(label, count, Color::WHITE));
                }
            }

            content = content
                .child(ui::divider())
                .child(txt(
                    format!("Full Mitigation: {full_mit}"),
                    12.0,
                    theme::TEXT_SECONDARY,
                ))
                .child(mit_col);
        }

        content
    }

    #[allow(clippy::cast_possible_truncation)] // duration seconds safely fit in u64
    fn view_buff_detail(&self, player: &str) -> El {
        // Compute encounter-filtered uptimes and gains/fades
        let (uptimes, duration) = self.log_data.compute_buff_uptimes(&self.encounter_filter);

        let empty = HashMap::new();
        let player_data = uptimes.get(player).unwrap_or(&empty);

        if player_data.is_empty() {
            // Fall back to session-wide buffs if no encounter-filtered data
            let has_buffs = self
                .log_data
                .buffs
                .get(player)
                .is_some_and(|b| !b.is_empty());
            if !has_buffs {
                return note("No buff data");
            }
        }

        // Build rows: (name, gains, fades, fraction, duration_secs)
        let mut sorted: Vec<(&String, u64, u64, f64, f64)> = player_data
            .iter()
            .map(|(name, bu)| {
                (
                    name,
                    bu.gains,
                    bu.fades,
                    bu.fraction,
                    bu.fraction * duration,
                )
            })
            .collect();

        // Sort by uptime descending (primary), then gains descending (secondary)
        sorted.sort_by(|a, b| b.3.total_cmp(&a.3).then_with(|| b.1.cmp(&a.1)));

        let summary = if duration > 0.0 {
            format!(
                "Buffs: {} (encounter: {})",
                sorted.len(),
                theme::format_duration(duration),
            )
        } else {
            format!("Buffs: {}", sorted.len())
        };

        let rows = sorted
            .into_iter()
            .map(|(name, gains, fades, fraction, secs)| {
                let uptime = if fraction > 0.0 {
                    let mins = (secs as u64) / 60;
                    let secs = (secs as u64) % 60;
                    txt(
                        format!("{:.1}% ({mins}:{secs:02})", fraction * 100.0),
                        12.0,
                        Color::WHITE,
                    )
                } else {
                    txt("-", 12.0, theme::srgb(0.4, 0.4, 0.4))
                };
                vec![
                    txt(name.as_str(), 12.0, Color::WHITE),
                    txt(gains.to_string(), 12.0, Color::WHITE),
                    txt(fades.to_string(), 12.0, Color::WHITE),
                    uptime,
                ]
            })
            .collect();
        let columns = [
            ("Buff", 3.0),
            ("Gains", 1.0),
            ("Fades", 1.0),
            ("Uptime", 2.0),
        ];

        col()
            .w_full()
            .gap(8.0)
            .child(txt(summary, 12.0, theme::TEXT_SECONDARY))
            .child(table(&columns, 12.0, Color::WHITE, rows, 2.0))
    }

    fn view_consumable_detail(&self, player: &str) -> El {
        use crate::log_data::ConsumableCategory;

        let consumables = self.log_data.filtered_consumables(&self.encounter_filter);
        let player_cons: Vec<_> = consumables
            .into_iter()
            .filter(|c| c.player == player)
            .collect();

        let mut content = col().w_full().gap(8.0).child(txt(
            format!("Total Consumable Uses: {}", player_cons.len()),
            12.0,
            theme::TEXT_SECONDARY,
        ));
        if player_cons.is_empty() {
            return content.child(empty_state("No consumables used"));
        }

        // Aggregate by category → item name → count
        let mut by_category: HashMap<ConsumableCategory, HashMap<&str, u64>> = HashMap::new();
        for c in &player_cons {
            *by_category
                .entry(c.category)
                .or_default()
                .entry(&c.consumable)
                .or_insert(0) += 1;
        }

        // Sort categories by enum order
        let mut categories: Vec<ConsumableCategory> = by_category.keys().copied().collect();
        categories.sort();

        for cat in &categories {
            let cat_color = theme::consumable_category_color(*cat);

            // Sort items by count descending
            let mut sorted_items: Vec<(&str, u64)> =
                by_category[cat].iter().map(|(n, c)| (*n, *c)).collect();
            sorted_items.sort_by_key(|b| Reverse(b.1));

            let cat_total: u64 = sorted_items.iter().map(|(_, c)| *c).sum();

            // Category header with colored dot
            let cat_header = row()
                .gap(6.0)
                .center_y()
                .child(el().size(8.0, 8.0).radius(4.0).fill(cat_color))
                .child(txt(cat.to_string(), 13.0, cat_color))
                .child(txt(format!("({cat_total})"), 11.0, theme::TEXT_MUTED));

            // Item rows (indented)
            let mut item_col = col().w_full().gap(2.0).pl(16.0);
            for (name, count) in sorted_items {
                item_col = item_col.child(
                    row()
                        .w_full()
                        .gap(4.0)
                        .child(txt(name, 12.0, cat_color).grow(3.0).min_w(0.0))
                        .child(
                            txt(count.to_string(), 12.0, Color::WHITE)
                                .grow(1.0)
                                .min_w(0.0),
                        ),
                );
            }

            content = content
                .child(ui::divider())
                .child(cat_header)
                .child(item_col);
        }

        content
    }

    /// Player info bar showing spec, race, guild, and gear count.
    fn view_player_info_bar(&self, player: &str) -> El {
        let Some(combatant) = self.log_data.combatants.get(player) else {
            return row();
        };

        // Class icon + name
        let mut info_parts = row()
            .w_full()
            .gap(12.0)
            .center_y()
            .child(ui::class_icon(&combatant.class, 18.0))
            .child(txt(player, 13.0, theme::class_color(&combatant.class)));

        // Talent spec
        if let Some(ref spec) = combatant.talent_summary {
            info_parts = info_parts.child(txt(spec.as_str(), 12.0, theme::rgb8(200, 200, 200)));
        }

        // Race
        if !combatant.race.is_empty() && combatant.race != "nil" {
            info_parts =
                info_parts.child(txt(combatant.race.as_str(), 12.0, theme::TEXT_SECONDARY));
        }

        // Guild
        if let Some(ref guild) = combatant.guild {
            info_parts = info_parts.child(txt(format!("<{guild}>"), 12.0, theme::TEXT_SECONDARY));
        }

        // Average item level (modern logs)
        if let Some(ilvl) = combatant.item_level {
            info_parts = info_parts.child(txt(format!("ilvl {ilvl}"), 12.0, theme::TEXT_SECONDARY));
        }

        // Gear count
        let filled_slots = combatant.gear.iter().filter(|g| g.is_some()).count();
        if filled_slots > 0 {
            info_parts = info_parts.child(txt(
                format!("{filled_slots}/19 gear"),
                11.0,
                theme::TEXT_MUTED,
            ));
        }

        info_parts
    }

    fn view_death_detail(&self, player: &str) -> El {
        let deaths: Vec<&DeathEvent> = self
            .log_data
            .filtered_deaths(&self.encounter_filter)
            .into_iter()
            .filter(|d| d.player == player)
            .collect();

        if deaths.is_empty() {
            return note("No deaths recorded");
        }

        let rows = deaths
            .iter()
            .map(|death| {
                vec![
                    txt(
                        format_timestamp(death.timestamp),
                        12.0,
                        theme::TEXT_SECONDARY,
                    ),
                    txt(
                        death.killer.as_deref().unwrap_or("Unknown"),
                        13.0,
                        theme::srgb(0.9, 0.3, 0.3),
                    ),
                    txt(
                        death.killing_blow.as_deref().unwrap_or(""),
                        13.0,
                        Color::WHITE,
                    ),
                    txt(
                        death
                            .damage_amount
                            .map_or(String::new(), theme::format_number),
                        13.0,
                        Color::WHITE,
                    ),
                ]
            })
            .collect();
        let columns = [
            ("Time", 2.0),
            ("Killed By", 3.0),
            ("Ability", 3.0),
            ("Damage", 2.0),
        ];

        col()
            .w_full()
            .gap(8.0)
            .child(txt(
                format!("Total Deaths: {}", deaths.len()),
                12.0,
                theme::TEXT_SECONDARY,
            ))
            .child(table(&columns, 12.0, theme::TEXT_MUTED, rows, 3.0))
    }
}

// ── Shared Helpers ─────────────────────────────────────────────────────────

/// Render damage taken grouped by source and ability with mitigation columns.
fn render_damage_taken_sources(ps: &log_data::PlayerStats) -> El {
    let total = ps.damage_taken;

    // Aggregate source-level totals for sorting
    let mut source_totals: Vec<(&String, u64)> = ps
        .damage_taken_breakdown
        .iter()
        .map(|(source, abilities)| (source, abilities.values().map(|a| a.total).sum()))
        .collect();
    source_totals.sort_by_key(|s| Reverse(s.1));

    let mut content = col().w_full().gap(12.0);

    let columns = [
        ("Ability", 3.0),
        ("Total", 2.0),
        ("Hits", 1.0),
        ("Avg Hit", 2.0),
        ("Crit", 1.0),
        ("Avg Crit", 2.0),
        ("Absorb", 2.0),
        ("Resist", 2.0),
        ("Block", 2.0),
        ("Crush", 1.0),
        ("Glance", 1.0),
        ("%", 1.0),
    ];
    let fmt_or_dash = |val: u64| {
        if val > 0 {
            theme::format_number(val)
        } else {
            "-".to_string()
        }
    };
    let count_or_dash = |val: u64| {
        if val > 0 {
            val.to_string()
        } else {
            "-".to_string()
        }
    };
    let fmt_avg = |val: Option<u64>| val.map_or("-".to_string(), theme::format_number);
    let cell = |s: String| txt(s, 12.0, Color::WHITE);
    let muted = |s: String| txt(s, 12.0, theme::TEXT_SECONDARY);

    for (source_name, source_total) in &source_totals {
        let Some(abilities) = ps.damage_taken_breakdown.get(*source_name) else {
            continue;
        };

        // Source header with total and percentage
        let src_pct = percent_of(*source_total, total);
        let source_header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(txt(source_name.as_str(), 14.0, theme::rgb8(200, 160, 100)))
            .child(ui::fill())
            .child(txt(
                format!("{} ({:.1}%)", theme::format_number(*source_total), src_pct),
                12.0,
                theme::TEXT_SECONDARY,
            ));

        // Sort abilities within this source by total descending, pre-compute rows
        let mut sorted_abilities: Vec<(&String, &log_data::DamageTakenAbilityStats)> =
            abilities.iter().collect();
        sorted_abilities.sort_by_key(|(_, a)| Reverse(a.total));

        let rows = sorted_abilities.iter().map(|(spell_name, ab)| {
            let normal_hits = ab.hits.saturating_sub(ab.crits);
            let noncrit_amount = ab.total.saturating_sub(ab.crit_total);
            DamageTakenRow {
                spell: (*spell_name).clone(),
                total: ab.total,
                hits: ab.hits,
                avg_hit: noncrit_amount.checked_div(normal_hits),
                avg_crit: ab.crit_total.checked_div(ab.crits),
                crits: ab.crits,
                absorbed: ab.absorbed,
                resisted: ab.resisted,
                blocked: ab.blocked,
                crushing_hits: ab.crushing_hits,
                glancing_hits: ab.glancing_hits,
                percent: percent_of(ab.total, total),
            }
        });

        let table_rows = rows
            .map(|r| {
                vec![
                    cell(r.spell),
                    cell(theme::format_number(r.total)),
                    cell(r.hits.to_string()),
                    cell(fmt_avg(r.avg_hit)),
                    cell(r.crits.to_string()),
                    cell(fmt_avg(r.avg_crit)),
                    muted(fmt_or_dash(r.absorbed)),
                    muted(fmt_or_dash(r.resisted)),
                    muted(fmt_or_dash(r.blocked)),
                    txt(
                        count_or_dash(r.crushing_hits),
                        12.0,
                        theme::rgb8(200, 100, 100),
                    ),
                    muted(count_or_dash(r.glancing_hits)),
                    cell(format!("{:.1}%", r.percent)),
                ]
            })
            .collect();

        content = content.child(col().w_full().gap(4.0).child(source_header).child(table(
            &columns,
            11.0,
            Color::WHITE,
            table_rows,
            2.0,
        )));
    }

    content
}

/// Unified detail view for spell+target event types (dispels, interrupts).
///
/// Shows total count, "By Spell" breakdown, and "Top Targets" (top 5).
pub(super) fn view_spell_target_detail(
    events: &[(&str, &str)],
    label: &str,
    accent_color: Color,
) -> El {
    let mut by_spell: HashMap<&str, u64> = HashMap::new();
    let mut by_target: HashMap<&str, u64> = HashMap::new();
    for (spell, target) in events {
        *by_spell.entry(spell).or_insert(0) += 1;
        *by_target.entry(target).or_insert(0) += 1;
    }

    let mut spell_col = col()
        .w_full()
        .gap(4.0)
        .child(txt("By Spell", 13.0, accent_color));
    for (spell, count) in &by_spell {
        spell_col = spell_col.child(label_count_row(spell, *count, Color::WHITE));
    }

    let mut sorted_targets: Vec<(&&str, &u64)> = by_target.iter().collect();
    sorted_targets.sort_by(|a, b| b.1.cmp(a.1));

    let mut target_col = col()
        .w_full()
        .gap(4.0)
        .child(txt("Top Targets", 13.0, accent_color));
    for (target, count) in sorted_targets.iter().take(5) {
        target_col = target_col.child(label_count_row(target, **count, Color::WHITE));
    }

    col()
        .w_full()
        .gap(10.0)
        .child(txt(
            format!("Total {label}: {}", events.len()),
            12.0,
            theme::TEXT_SECONDARY,
        ))
        .child(spell_col)
        .child(target_col)
}
