//! Meters tab rendering: damage and healing meter bars with the utility sub-panel.

#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;

// ── Meters Tab ──────────────────────────────────────────────────────────────

/// Collected per-player healing data for combined view rendering.
struct HealingPlayer {
    name: String,
    class: String,
    effective: u64,
    overheal: u64,
}

/// Collected per-player mitigation data for the Mitigation meter view.
struct MitigationPlayer {
    name: String,
    class: String,
    summary: log_data::MitigationSummary,
}

impl ViewerState {
    #[allow(clippy::too_many_lines)] // side-by-side panels with data collection
    pub(super) fn view_meters_tab(&self) -> El {
        let (stats, duration) = self.log_data.filtered_stats(&self.encounter_filter);

        // ── Damage panel data ───────────────────────────────────────
        let damage_types_list: &[DamageType] = &[
            DamageType::Damage,
            DamageType::DamagePersonal,
            DamageType::DamageTaken,
            DamageType::Mitigation,
        ];

        let damage_panel = if self.damage_type == DamageType::Mitigation {
            self.build_mitigation_panel(&stats, duration, damage_types_list)
        } else {
            let mut damage_players: Vec<(String, String, u64)> = stats
                .iter()
                .filter_map(|(name, ps)| {
                    if !self.log_data.combatants.contains_key(name) {
                        return None;
                    }
                    let value = match self.damage_type {
                        DamageType::Damage => ps.damage,
                        DamageType::DamagePersonal => ps.damage.saturating_sub(ps.pet_damage),
                        DamageType::DamageTaken => ps.damage_taken,
                        DamageType::Mitigation => 0,
                    };
                    if value == 0 {
                        return None;
                    }
                    Some((
                        name.clone(),
                        self.log_data.player_class(name).to_string(),
                        value,
                    ))
                })
                .collect();
            damage_players.sort_by_key(|p| Reverse(p.2));

            let dmg_total: u64 = damage_players.iter().map(|(_, _, v)| *v).sum();

            // Adaptive 75%-rule scaling for damage
            let dmg_max = damage_players.first().map_or(0, |(_, _, v)| *v);
            let dmg_scale = adaptive_scale(dmg_max, 0); // no stacked values for damage

            let dmg_total_ps = per_second(dmg_total, duration);
            let dmg_total_text = format!(
                "{} ({}/s)",
                theme::format_number(dmg_total),
                theme::format_number_f64(dmg_total_ps)
            );

            let dmg_type_picker = enum_dropdown(
                "damage-type",
                damage_types_list,
                self.damage_type,
                PICKER_W,
                ViewerMessage::SetDamageType,
            );
            let dmg_header = picker_header(dmg_type_picker, dmg_total_text);

            let dmg_detail_type = match self.damage_type {
                DamageType::DamageTaken => DetailType::DamageTaken,
                _ => DetailType::Damage,
            };

            let mut dmg_col = col().w_full().gap(3.0);
            for (rank, (name, class, value)) in damage_players.iter().enumerate() {
                let pps = per_second(*value, duration);
                let percent = percent_of(*value, dmg_total);
                let bar_pct = scaled_percent(*value, dmg_scale);

                let value_text = format!(
                    "{} - {}/s",
                    theme::format_number(*value),
                    theme::format_number_f64(pps)
                );
                let pct_text = format!("{percent:.1}%");

                let meter_row = build_meter_row(
                    rank + 1,
                    name,
                    class,
                    &value_text,
                    &pct_text,
                    bar_pct,
                    theme::class_color(class),
                    Some((name.clone(), dmg_detail_type)),
                );

                // Wrap in tooltip with player stats summary
                let row_with_tooltip = if let Some(ps) = stats.get(name.as_str()) {
                    let taken = self.damage_type == DamageType::DamageTaken;
                    ui::tooltip(&format!("dmg-tip-{name}"), meter_row, || {
                        if taken {
                            build_damage_taken_tooltip(name, class, ps, duration)
                        } else {
                            build_damage_tooltip(name, class, ps, *value, duration)
                        }
                    })
                } else {
                    meter_row
                };

                dmg_col = dmg_col.child(row_with_tooltip);
            }

            meter_panel(dmg_header, dmg_col)
        };

        // ── Healing panel data ──────────────────────────────────────
        let healing_types_list: &[HealingType] = &[
            HealingType::Healing,
            HealingType::Effective,
            HealingType::Raw,
            HealingType::Overhealing,
            HealingType::HealingTaken,
        ];

        let healing_panel = match self.healing_type {
            HealingType::Healing => {
                self.build_combined_healing_panel(&stats, duration, healing_types_list)
            }
            HealingType::HealingTaken => {
                self.build_healing_taken_panel(&stats, duration, healing_types_list)
            }
            _ => self.build_simple_healing_panel(&stats, duration, healing_types_list),
        };

        side_by_side(damage_panel, healing_panel)
    }

    /// Build the "Mitigation" panel with stacked mitigated + taken bars.
    #[allow(clippy::too_many_lines)] // mitigation summary with stacked bars and tooltips
    fn build_mitigation_panel(
        &self,
        stats: &HashMap<String, log_data::PlayerStats>,
        duration: f64,
        damage_types_list: &[DamageType],
    ) -> El {
        let mut players: Vec<MitigationPlayer> = stats
            .iter()
            .filter_map(|(name, ps)| {
                if !self.log_data.combatants.contains_key(name) {
                    return None;
                }
                let summary = ps.mitigation_summary();
                if summary.total_incoming == 0 && summary.total_swings == 0 {
                    return None;
                }
                Some(MitigationPlayer {
                    name: name.clone(),
                    class: self.log_data.player_class(name).to_string(),
                    summary,
                })
            })
            .collect();
        players.sort_by(|a, b| {
            (b.summary.total_incoming, b.summary.total_swings)
                .cmp(&(a.summary.total_incoming, a.summary.total_swings))
                .then_with(|| a.name.cmp(&b.name))
        });

        let total_mit: u64 = players.iter().map(|p| p.summary.total_mitigated).sum();
        let total_incoming: u64 = players.iter().map(|p| p.summary.total_incoming).sum();
        let total_avoided: u64 = players.iter().map(|p| p.summary.avoided).sum();
        let overall_mit_pct = if total_incoming > 0 {
            total_mit as f64 / total_incoming as f64 * 100.0
        } else {
            0.0
        };

        let max_incoming = players.first().map_or(0, |p| p.summary.total_incoming);
        let scale = adaptive_scale(max_incoming, max_incoming);

        let header_text = format!(
            "{} mitigated ({overall_mit_pct:.1}%) \u{00B7} {} avoided",
            theme::format_number(total_mit),
            theme::format_number(total_avoided),
        );

        let dmg_type_picker = enum_dropdown(
            "damage-type",
            damage_types_list,
            self.damage_type,
            PICKER_W,
            ViewerMessage::SetDamageType,
        );
        let header = picker_header(dmg_type_picker, header_text);

        let mut mit_col = col().w_full().gap(3.0);
        for (rank, player) in players.iter().enumerate() {
            let summary = &player.summary;
            let main_pct = scaled_percent(summary.total_mitigated, scale);
            let stacked_pct = scaled_percent(summary.damage_taken, scale);

            let value_text = if summary.total_mitigated > 0 {
                format!(
                    "{} mit ({:.1}%) \u{00B7} {:.1}% avoid",
                    theme::format_number(summary.total_mitigated),
                    summary.mitigation_pct,
                    summary.avoidance_pct,
                )
            } else {
                format!(
                    "{} avoided ({:.1}%) \u{00B7} {} taken",
                    theme::format_number(summary.avoided),
                    summary.avoidance_pct,
                    theme::format_number(summary.damage_taken),
                )
            };
            let pct_text = format!("{:.1}%", summary.mitigation_pct);

            let class_str = player.class.clone();
            let class_color = theme::class_color(&class_str);
            let player_name = player.name.clone();

            let inner = meter_text_row(rank + 1, &player_name, class_color, &value_text);

            let full_row = row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(ui::class_icon(&class_str, 22.0))
                .child(make_stacked_bar(inner, main_pct, stacked_pct, class_color))
                .child(pct_label(&pct_text));

            let clickable = ui::ghost(full_row)
                .w_full()
                .on_press(on(ViewerMessage::ShowDetail(
                    player_name.clone(),
                    DetailType::Mitigation,
                )));

            let row_with_tooltip = if let Some(ps) = stats.get(player_name.as_str()) {
                ui::tooltip(&format!("mit-tip-{player_name}"), clickable, || {
                    build_mitigation_tooltip(&player_name, &class_str, ps, duration)
                })
            } else {
                clickable
            };

            mit_col = mit_col.child(row_with_tooltip);
        }

        if players.is_empty() {
            mit_col = mit_col.child(empty_state("No mitigation data recorded"));
        }

        meter_panel(header, mit_col)
    }

    /// Build the combined "Healing" panel with stacked effective + overheal bars.
    fn build_combined_healing_panel(
        &self,
        stats: &HashMap<String, log_data::PlayerStats>,
        duration: f64,
        healing_types_list: &[HealingType],
    ) -> El {
        self.build_stacked_healing_panel(
            stats,
            duration,
            healing_types_list,
            |ps| (ps.effective_healing, ps.overhealing),
            DetailType::Healing,
            "heal-tip-",
            build_healing_tooltip,
            "No healing recorded",
        )
    }

    /// Build the "Healing taken" panel with stacked effective + overheal taken bars.
    fn build_healing_taken_panel(
        &self,
        stats: &HashMap<String, log_data::PlayerStats>,
        duration: f64,
        healing_types_list: &[HealingType],
    ) -> El {
        self.build_stacked_healing_panel(
            stats,
            duration,
            healing_types_list,
            |ps| (ps.effective_healing_taken, ps.overhealing_taken),
            DetailType::HealingTaken,
            "heal-taken-tip-",
            build_healing_taken_tooltip,
            "No healing taken recorded",
        )
    }

    /// Shared renderer for stacked effective + overheal meter panels.
    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    fn build_stacked_healing_panel(
        &self,
        stats: &HashMap<String, log_data::PlayerStats>,
        duration: f64,
        healing_types_list: &[HealingType],
        extract: impl Fn(&log_data::PlayerStats) -> (u64, u64),
        detail_type: DetailType,
        tooltip_prefix: &str,
        build_tooltip: fn(&str, &str, &log_data::PlayerStats, f64) -> El,
        empty_msg: &str,
    ) -> El {
        // Collect healing data with both effective and overheal values
        let mut players: Vec<HealingPlayer> = stats
            .iter()
            .filter_map(|(name, ps)| {
                if !self.log_data.combatants.contains_key(name) {
                    return None;
                }
                let (effective, overheal) = extract(ps);
                if effective == 0 && overheal == 0 {
                    return None;
                }
                Some(HealingPlayer {
                    name: name.clone(),
                    class: self.log_data.player_class(name).to_string(),
                    effective,
                    overheal,
                })
            })
            .collect();
        // Sort by effective healing (descending)
        players.sort_by(|a, b| {
            b.effective
                .cmp(&a.effective)
                .then_with(|| a.name.cmp(&b.name))
        });

        let total_effective: u64 = players.iter().map(|p| p.effective).sum();
        let total_overheal: u64 = players.iter().map(|p| p.overheal).sum();

        // Adaptive scale: top effective at 75%, safe_scale prevents overflow
        let max_effective = players.first().map_or(0, |p| p.effective);
        let max_combined = players
            .iter()
            .map(|p| p.effective + p.overheal)
            .max()
            .unwrap_or(0);
        let scale = adaptive_scale(max_effective, max_combined);

        let total_eff_ps = per_second(total_effective, duration);
        let oh_pct = if total_effective + total_overheal > 0 {
            total_overheal as f64 / (total_effective + total_overheal) as f64 * 100.0
        } else {
            0.0
        };

        let header_text = format!(
            "{} eff ({} overheal, {oh_pct:.1}%) - {}/s",
            theme::format_number(total_effective),
            theme::format_number(total_overheal),
            theme::format_number_f64(total_eff_ps),
        );

        let heal_type_picker = enum_dropdown(
            "healing-type",
            healing_types_list,
            self.healing_type,
            PICKER_W,
            ViewerMessage::SetHealingType,
        );

        let header = picker_header(heal_type_picker, header_text);

        let mut heal_col = col().w_full().gap(3.0);
        for (rank, player) in players.iter().enumerate() {
            let main_pct = scaled_percent(player.effective, scale);
            let stacked_pct = scaled_percent(player.overheal, scale);

            let player_oh_pct = if player.effective + player.overheal > 0 {
                player.overheal as f64 / (player.effective + player.overheal) as f64 * 100.0
            } else {
                0.0
            };

            let eff_ps = per_second(player.effective, duration);
            let value_text = format!(
                "{} eff ({player_oh_pct:.1}% oh) - {}/s",
                theme::format_number(player.effective),
                theme::format_number_f64(eff_ps),
            );

            let class_str = player.class.clone();
            let class_color = theme::class_color(&class_str);
            let player_name = player.name.clone();

            // Inner bar content: rank + name left, stats right
            let inner = meter_text_row(rank + 1, &player_name, class_color, &value_text);

            // [icon] [stacked bar]
            let full_row = row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(ui::class_icon(&class_str, 22.0))
                .child(make_stacked_bar(inner, main_pct, stacked_pct, class_color));

            let clickable = ui::ghost(full_row)
                .w_full()
                .on_press(on(ViewerMessage::ShowDetail(
                    player_name.clone(),
                    detail_type,
                )));

            // Wrap in tooltip with healing stats summary
            let row_with_tooltip = if let Some(ps) = stats.get(player_name.as_str()) {
                ui::tooltip(&format!("{tooltip_prefix}{player_name}"), clickable, || {
                    build_tooltip(&player_name, &class_str, ps, duration)
                })
            } else {
                clickable
            };

            heal_col = heal_col.child(row_with_tooltip);
        }

        if players.is_empty() {
            heal_col = heal_col.child(empty_state(empty_msg));
        }

        meter_panel(header, heal_col)
    }

    /// Build a simple (non-combined) healing panel for Effective/Raw/Overhealing modes.
    fn build_simple_healing_panel(
        &self,
        stats: &HashMap<String, log_data::PlayerStats>,
        duration: f64,
        healing_types_list: &[HealingType],
    ) -> El {
        let mut healing_players: Vec<(String, String, u64)> = stats
            .iter()
            .filter_map(|(name, ps)| {
                if !self.log_data.combatants.contains_key(name) {
                    return None;
                }
                let value = match self.healing_type {
                    HealingType::Healing | HealingType::Effective => ps.effective_healing,
                    HealingType::Raw => ps.healing,
                    HealingType::Overhealing => ps.overhealing,
                    HealingType::HealingTaken => ps.effective_healing_taken,
                };
                if value == 0 {
                    return None;
                }
                Some((
                    name.clone(),
                    self.log_data.player_class(name).to_string(),
                    value,
                ))
            })
            .collect();
        healing_players.sort_by_key(|p| Reverse(p.2));

        let heal_total: u64 = healing_players.iter().map(|(_, _, v)| *v).sum();
        let heal_max = healing_players.first().map_or(0, |(_, _, v)| *v);
        let heal_scale = adaptive_scale(heal_max, 0);

        let hps_total = per_second(heal_total, duration);
        let heal_total_text = format!(
            "{} ({}/s)",
            theme::format_number(heal_total),
            theme::format_number_f64(hps_total)
        );

        let heal_type_picker = enum_dropdown(
            "healing-type",
            healing_types_list,
            self.healing_type,
            PICKER_W,
            ViewerMessage::SetHealingType,
        );

        let heal_header = picker_header(heal_type_picker, heal_total_text);

        let mut heal_col = col().w_full().gap(3.0);
        for (rank, (name, class, value)) in healing_players.iter().enumerate() {
            let pps = per_second(*value, duration);
            let percent = percent_of(*value, heal_total);
            let bar_pct = scaled_percent(*value, heal_scale);

            let value_text = format!(
                "{} - {}/s",
                theme::format_number(*value),
                theme::format_number_f64(pps)
            );
            let pct_text = format!("{percent:.1}%");

            let meter_row = build_meter_row(
                rank + 1,
                name,
                class,
                &value_text,
                &pct_text,
                bar_pct,
                theme::class_color(class),
                Some((name.clone(), DetailType::Healing)),
            );

            // Wrap in tooltip with healing stats summary
            let row_with_tooltip = if let Some(ps) = stats.get(name.as_str()) {
                ui::tooltip(&format!("heal-tip-{name}"), meter_row, || {
                    build_healing_tooltip(name, class, ps, duration)
                })
            } else {
                meter_row
            };

            heal_col = heal_col.child(row_with_tooltip);
        }

        if healing_players.is_empty() {
            heal_col = heal_col.child(empty_state("No healing recorded"));
        }

        meter_panel(heal_header, heal_col)
    }

    // ── Utility Tab ─────────────────────────────────────────────────────

    pub(super) fn view_utility_tab(&self) -> El {
        let left_panel = self.view_dispel_panel();
        let right_panel = self.view_death_panel();

        side_by_side(left_panel, right_panel)
    }

    fn view_dispel_panel(&self) -> El {
        let dispel_types: &[DispelSubType] = &[DispelSubType::Dispels, DispelSubType::Interrupts];
        let type_picker = enum_dropdown(
            "dispel-type",
            dispel_types,
            self.dispel_type,
            PICKER_W,
            ViewerMessage::SetDispelType,
        );

        let (counts, bar_color, detail_type) = match self.dispel_type {
            DispelSubType::Dispels => {
                let dispels = self.log_data.filtered_dispels(&self.encounter_filter);
                let mut by_caster: HashMap<&str, u64> = HashMap::new();
                for d in &dispels {
                    *by_caster.entry(&d.caster).or_insert(0) += 1;
                }
                (by_caster, theme::BAR_DISPEL, DetailType::Dispels)
            }
            DispelSubType::Interrupts => {
                let interrupts = self.log_data.filtered_interrupts(&self.encounter_filter);
                let mut by_caster: HashMap<&str, u64> = HashMap::new();
                for i in &interrupts {
                    *by_caster.entry(&i.caster).or_insert(0) += 1;
                }
                (by_caster, theme::BAR_INTERRUPT, DetailType::Interrupts)
            }
        };

        let mut players: Vec<(&str, &str, u64)> = counts
            .into_iter()
            .filter(|(name, _)| self.log_data.combatants.contains_key(*name))
            .map(|(name, count)| (name, self.log_data.player_class(name), count))
            .collect();
        players.sort_by_key(|p| Reverse(p.2));
        let total: u64 = players.iter().map(|(_, _, v)| *v).sum();
        let total_text = format!("{total} total");

        let header = picker_header(type_picker, total_text);

        let meter_col = build_simple_meters(
            &players,
            bar_color,
            match self.dispel_type {
                DispelSubType::Dispels => "No dispels recorded",
                DispelSubType::Interrupts => "No interrupts recorded",
            },
            Some(detail_type),
        );

        meter_panel(header, meter_col)
    }

    fn view_death_panel(&self) -> El {
        let death_types: &[DeathSubType] = &[
            DeathSubType::Deaths,
            DeathSubType::Resurrects,
            DeathSubType::Absorbs,
            DeathSubType::Avoidance,
            DeathSubType::Buffs,
        ];
        let type_picker = enum_dropdown(
            "death-type",
            death_types,
            self.death_type,
            PICKER_W,
            ViewerMessage::SetDeathType,
        );

        let (content, total_text) = match self.death_type {
            DeathSubType::Deaths => self.view_deaths_content(),
            DeathSubType::Resurrects => self.view_resurrects_content(),
            DeathSubType::Absorbs => self.view_absorbs_content(),
            DeathSubType::Avoidance => self.view_avoidance_content(),
            DeathSubType::Buffs => self.view_buffs_content(),
        };

        let header = picker_header(type_picker, total_text);

        meter_panel(header, content)
    }

    fn view_deaths_content(&self) -> (El, String) {
        let deaths = self.log_data.filtered_deaths(&self.encounter_filter);
        let players = aggregate_by_player(
            &deaths,
            |d| &d.player,
            &self.log_data.combatants,
            |n| self.log_data.player_class(n),
        );
        view_event_meters_owned(
            &players,
            theme::BAR_DEATH,
            "No deaths recorded",
            Some(DetailType::Deaths),
            "deaths",
        )
    }

    fn view_resurrects_content(&self) -> (El, String) {
        let resurrects = self.log_data.filtered_resurrects(&self.encounter_filter);
        let players = aggregate_by_player(
            &resurrects,
            |r| &r.caster,
            &self.log_data.combatants,
            |n| self.log_data.player_class(n),
        );
        view_event_meters_owned(
            &players,
            theme::BAR_RESURRECT,
            "No resurrections recorded",
            Some(DetailType::Resurrects),
            "resurrects",
        )
    }

    fn view_absorbs_content(&self) -> (El, String) {
        let mut players: Vec<(&str, &str, u64)> = self
            .log_data
            .absorbs
            .iter()
            .filter(|(name, amount)| {
                **amount > 0 && self.log_data.combatants.contains_key(name.as_str())
            })
            .map(|(name, amount)| (name.as_str(), self.log_data.player_class(name), *amount))
            .collect();
        players.sort_by_key(|p| Reverse(p.2));

        let total: u64 = players.iter().map(|(_, _, v)| *v).sum();
        let col = build_simple_meters(&players, theme::BAR_ABSORB, "No absorbs recorded", None);
        (col, format!("{} absorbed", theme::format_number(total)))
    }

    fn view_avoidance_content(&self) -> (El, String) {
        let (stats, _) = self.log_data.filtered_stats(&self.encounter_filter);
        let mut players: Vec<(&str, &str, u64, &AvoidanceStats)> = stats
            .iter()
            .filter(|(name, _)| self.log_data.combatants.contains_key(name.as_str()))
            .map(|(name, ps)| {
                (
                    name.as_str(),
                    self.log_data.player_class(name),
                    ps.avoidance.total(),
                    &ps.avoidance,
                )
            })
            .filter(|(_, _, total, _)| *total > 0)
            .collect();
        players.sort_by_key(|p| Reverse(p.2));

        let total: u64 = players.iter().map(|(_, _, v, _)| *v).sum();
        let max_val = players.first().map_or(1, |(_, _, v, _)| *v);

        let mut col = col().w_full().gap(2.0);
        for (rank, (name, class, value, av)) in players.iter().enumerate() {
            let percent = percent_of(*value, max_val);

            let mut breakdown = Vec::new();
            if av.dodges > 0 {
                breakdown.push(format!("{} dodge", av.dodges));
            }
            if av.parries > 0 {
                breakdown.push(format!("{} parry", av.parries));
            }
            if av.blocks > 0 {
                breakdown.push(format!("{} block", av.blocks));
            }
            if av.missed_by > 0 {
                breakdown.push(format!("{} miss", av.missed_by));
            }
            if av.full_resists > 0 {
                breakdown.push(format!("{} full resist", av.full_resists));
            }
            if av.full_absorbs > 0 {
                breakdown.push(format!("{} full absorb", av.full_absorbs));
            }
            if av.full_blocks > 0 {
                breakdown.push(format!("{} full block", av.full_blocks));
            }
            let detail_str = format!("{} ({})", value, breakdown.join(", "));

            col = col.child(build_meter_row(
                rank + 1,
                name,
                class,
                &detail_str,
                "",
                percent,
                theme::class_color("WARRIOR"),
                Some(((*name).to_string(), DetailType::Avoidance)),
            ));
        }

        if players.is_empty() {
            col = col.child(empty_state("No avoidance recorded"));
        }

        (col, format!("{total} avoided"))
    }

    fn view_buffs_content(&self) -> (El, String) {
        let mut players: Vec<(&str, &str, u64)> = self
            .log_data
            .buffs
            .iter()
            .filter(|(name, _)| self.log_data.combatants.contains_key(name.as_str()))
            .map(|(name, buffs)| {
                (
                    name.as_str(),
                    self.log_data.player_class(name),
                    buffs.len() as u64,
                )
            })
            .filter(|(_, _, count)| *count > 0)
            .collect();
        players.sort_by_key(|p| Reverse(p.2));

        let total_unique: HashSet<&String> = self
            .log_data
            .buffs
            .values()
            .flat_map(HashMap::keys)
            .collect();

        let col = build_simple_meters(
            &players,
            Color::WHITE,
            "No buff data recorded",
            Some(DetailType::Buffs),
        );
        (col, format!("{} unique buffs", total_unique.len()))
    }
}

/// Width of the type pickers in panel headers.
const PICKER_W: f32 = 200.0;

/// One half of a side-by-side tab: header, divider, then the meter rows.
fn meter_panel(header: El, rows: El) -> El {
    ui::panel(
        col()
            .w_full()
            .gap(8.0)
            .child(header)
            .child(ui::divider())
            .child(rows),
    )
    .grow(1.0)
    .min_w(0.0)
}

/// Two equal-width panels in one scroll view.
fn side_by_side(left: El, right: El) -> El {
    ui::scroll(
        row()
            .w_full()
            .gap(12.0)
            .items_start()
            .child(left)
            .child(right),
    )
}
