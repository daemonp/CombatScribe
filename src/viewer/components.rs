//! Shared UI components: meter bars, encounter name badges, event log builders, and styles.

// ── Shared Helpers & Free Functions ──────────────────────────────────────────

use std::collections::HashMap;

use rune::{Color, El, col, el, row};

use crate::log_data::{
    Combatant, Encounter, EncounterFilter, EventLogMode, EventLogTypeFilter, LogData, LogEntry,
    TimelineSeriesKind,
};
use crate::theme::{self, rgb8, rgba8, white};
use crate::ui::{self, txt};

use super::{DetailType, ViewerMessage, on};

// ── Shared Helpers ──────────────────────────────────────────────────────────

/// Shared helper: build meter bars from pre-aggregated players and return total label.
///
/// Converts borrowed `&str` slices to owned data so the result doesn't borrow
/// the caller's local filtered-events vector.
pub(super) fn view_event_meters_owned(
    players: &[(&str, &str, u64)],
    bar_color: Color,
    empty_msg: &str,
    detail_type: Option<DetailType>,
    unit: &str,
) -> (El, String) {
    let total: u64 = players.iter().map(|(_, _, v)| *v).sum();
    (
        build_simple_meters(players, bar_color, empty_msg, detail_type),
        format!("{total} {unit}"),
    )
}

/// Per-second rate, guarding against zero duration.
pub(super) fn per_second(value: u64, duration: f64) -> f64 {
    if duration > 0.0 {
        value as f64 / duration
    } else {
        0.0
    }
}

/// Percentage of total, guarding against zero total.
pub(super) fn percent_of(value: u64, total: u64) -> f64 {
    if total > 0 {
        (value as f64 / total as f64) * 100.0
    } else {
        0.0
    }
}

/// Build a sorted, aggregated meter bar column from `(name, class, value)` tuples.
///
/// Shared by deaths, resurrects, absorbs, consumables, and dispel/interrupt panels.
pub(super) fn build_simple_meters(
    players: &[(&str, &str, u64)],
    bar_color: Color,
    empty_msg: &str,
    detail_type: Option<DetailType>,
) -> El {
    let max_val = players.first().map_or(1, |(_, _, v)| *v);
    let mut col = col().w_full().gap(2.0);
    for (rank, (name, class, value)) in players.iter().enumerate() {
        let percent = percent_of(*value, max_val);
        let on_click = detail_type.map(|dt| ((*name).to_string(), dt));
        col = col.child(build_meter_row(
            rank + 1,
            name,
            class,
            &theme::format_number(*value),
            "",
            percent,
            bar_color,
            on_click,
        ));
    }
    if players.is_empty() {
        col = col.child(empty_state(empty_msg));
    }
    col
}

/// Aggregate events by a player field, filter to known combatants, and sort descending.
///
/// The `class_fn` returns a class name whose lifetime is tied to `'a` (typically
/// backed by the `LogData`'s combatant map).
pub(super) fn aggregate_by_player<'a, T>(
    events: &'a [&T],
    get_player: impl Fn(&'a &T) -> &'a str,
    combatants: &'a HashMap<String, Combatant>,
    class_fn: impl Fn(&str) -> &'a str,
) -> Vec<(&'a str, &'a str, u64)> {
    let mut by_player: HashMap<&'a str, u64> = HashMap::new();
    for e in events {
        *by_player.entry(get_player(e)).or_insert(0) += 1;
    }
    let mut players: Vec<(&'a str, &'a str, u64)> = by_player
        .into_iter()
        .filter(|(name, _)| combatants.contains_key(*name))
        .map(|(name, count)| (name, class_fn(name), count))
        .collect();
    players.sort_by_key(|p| std::cmp::Reverse(p.2));
    players
}

// ── Free Functions ──────────────────────────────────────────────────────────

/// Visual separator in the encounter dropdown between quick filters and bosses.
pub(super) const ENCOUNTER_SEPARATOR: &str = "-------------------";

/// Build the encounter names list for the encounter dropdown.
///
/// Single pass over encounters to collect counts and durations.
pub(super) fn build_encounter_names(data: &LogData) -> Vec<String> {
    let mut names = Vec::new();

    let total_duration = data.end_time.unwrap_or(0.0) - data.start_time.unwrap_or(0.0);
    names.push(format!(
        "All Combat ({})",
        theme::format_duration(total_duration)
    ));

    // Single pass: accumulate counts and durations for all categories
    let mut kill_count: usize = 0;
    let mut kill_duration: f64 = 0.0;
    let mut wipe_count: usize = 0;
    let mut wipe_duration: f64 = 0.0;
    let mut trash_count: usize = 0;
    let mut trash_duration: f64 = 0.0;

    for enc in &data.encounters {
        if enc.is_boss {
            if enc.is_kill {
                kill_count += 1;
                kill_duration += enc.duration;
            } else {
                wipe_count += 1;
                wipe_duration += enc.duration;
            }
        } else {
            trash_count += 1;
            trash_duration += enc.duration;
        }
    }

    if kill_count > 0 {
        names.push(format!(
            "All Kills ({kill_count}) - {}",
            theme::format_duration(kill_duration)
        ));
    }
    if wipe_count > 0 {
        names.push(format!(
            "All Wipes ({wipe_count}) - {}",
            theme::format_duration(wipe_duration)
        ));
    }
    if trash_count > 0 {
        names.push(format!(
            "All Trash ({trash_count}) - {}",
            theme::format_duration(trash_duration)
        ));
    }

    // Separator between quick filters and individual boss encounters
    if kill_count > 0 || wipe_count > 0 {
        names.push(ENCOUNTER_SEPARATOR.to_string());
    }

    // Individual boss encounters only (trash only accessible via "All Trash")
    for (i, enc) in data.encounters.iter().enumerate() {
        if !enc.is_boss {
            continue;
        }
        names.push(build_single_encounter_name(enc, i));
    }

    names
}

/// Parse an encounter name back into an `EncounterFilter`.
pub(super) fn parse_encounter_filter(name: &str, data: &LogData) -> EncounterFilter {
    // Ignore separator lines
    if name == ENCOUNTER_SEPARATOR {
        return EncounterFilter::All;
    }
    if name.starts_with("All Combat") {
        return EncounterFilter::All;
    }
    if name.starts_with("All Kills") {
        return EncounterFilter::AllKills;
    }
    if name.starts_with("All Wipes") {
        return EncounterFilter::AllWipes;
    }
    if name.starts_with("All Trash") {
        return EncounterFilter::AllTrash;
    }

    // Try to find matching encounter by name
    for (i, enc) in data.encounters.iter().enumerate() {
        let enc_name = build_single_encounter_name(enc, i);
        if enc_name == name {
            return EncounterFilter::Single(i);
        }
    }

    EncounterFilter::All
}

fn build_single_encounter_name(enc: &Encounter, index: usize) -> String {
    if let Some(boss_name) = &enc.name {
        let result = if enc.is_kill { "Kill" } else { "Wipe" };
        let attempt = enc.attempt.map_or(String::new(), |a| format!(" {a}"));
        format!(
            "{boss_name} - {result}{attempt} - {}",
            theme::format_duration(enc.duration)
        )
    } else {
        format!(
            "Encounter {} - {}",
            index + 1,
            theme::format_duration(enc.duration)
        )
    }
}

/// Format a timestamp (f64 in our internal format) to HH:MM:SS.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub(super) fn format_timestamp(ts: f64) -> String {
    // Our timestamps are encoded as (month*31+day)*86400 + hour*3600 + min*60 + sec + ms/1000
    let day_secs = ts % 86400.0;
    let hour = (day_secs / 3600.0) as u64;
    let min = ((day_secs % 3600.0) / 60.0) as u64;
    let sec = (day_secs % 60.0) as u64;
    format!("{hour:02}:{min:02}:{sec:02}")
}

/// Build a complete meter row: [icon] [bar with rank+name+stats] [percent]
///
/// Layout matches turtlogs: class icon on the left, a colored proportion bar
/// in the middle containing rank/name/stats, and percentage pinned to the right.
#[allow(clippy::too_many_arguments)]
pub(super) fn build_meter_row(
    rank: usize,
    name: &str,
    class: &str,
    value_text: &str,
    pct_text: &str,
    percent: f64,
    bar_color: Color,
    on_click: Option<(String, DetailType)>,
) -> El {
    let class_color = theme::class_color(class);

    // Inner bar content: rank + name left, stats right
    let inner = meter_text_row(rank, name, class_color, value_text);

    // Assemble: [icon] [bar] [percent]
    let mut full_row = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(ui::class_icon(class, 22.0))
        .child(make_bar(inner, percent, bar_color));
    if !pct_text.is_empty() {
        full_row = full_row.child(pct_label(pct_text));
    }

    // Make the row clickable if it opens a detail view
    if let Some((player, dtype)) = on_click {
        ui::ghost(full_row)
            .w_full()
            .on_press(on(ViewerMessage::ShowDetail(player, dtype)))
    } else {
        full_row
    }
}

/// "rank. name ........ value" row drawn over a meter bar.
pub(super) fn meter_text_row(rank: usize, name: &str, name_color: Color, value_text: &str) -> El {
    row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(on_bar(txt(format!("{rank}."), 12.0, theme::TEXT_SECONDARY)))
        .child(on_bar(txt(name, 12.0, name_color)).shrink().truncate())
        .child(ui::fill())
        .child(on_bar(txt(value_text, 12.0, rgb8(220, 225, 230))))
}

/// Dark glyph shadow so text stays legible over any class-colored bar.
pub(super) fn on_bar(text: El) -> El {
    text.text_shadow(0.0, 1.0, 2.0, Color::BLACK.alpha(0.9))
}

/// Right-aligned percentage label beside a meter bar.
pub(super) fn pct_label(pct_text: &str) -> El {
    row()
        .w(50.0)
        .justify_end()
        .child(txt(pct_text, 12.0, theme::TEXT_MUTED))
}

/// Brightness multiplier for meter bar class colors (Chronicle-style pop).
/// 0.80 in sRGB terms, expressed in linear light: 0.8^2.2.
const BAR_BRIGHTNESS: f32 = 0.61;

/// Alpha for the main meter bar segment: translucent enough that a name drawn in the same
/// class color on top stays readable.
const BAR_ALPHA: f32 = 0.45;

/// Alpha for the stacked (translucent) overheal bar segment.
const STACKED_ALPHA: f32 = 0.18;

/// Bar segment color: the class/bar color dimmed, at `alpha`.
fn bar_segment_color(bar_color: Color, alpha: f32) -> Color {
    Color {
        r: bar_color.r * BAR_BRIGHTNESS,
        g: bar_color.g * BAR_BRIGHTNESS,
        b: bar_color.b * BAR_BRIGHTNESS,
        a: alpha,
    }
}

/// A 28-pt bar: `segments` (fraction 0..=1, color) laid left to right behind `content`.
fn bar_with_segments(content: El, segments: &[(f32, Color)]) -> El {
    let mut layer = row().absolute(0.0, 0.0).w_full().h_full();
    for &(frac, color) in segments {
        if frac > 0.0 {
            layer = layer.child(el().w_frac(frac).h_full().radius(2.0).fill(color));
        }
    }
    el().grow(1.0)
        .shrink()
        .h(28.0)
        .child(layer)
        .child(content.px(8.0).py(4.0).h_full())
}

/// Create the colored meter bar element: a partial-width colored bar behind
/// the full-width text content, producing the classic DPS-meter look.
pub(super) fn make_bar(content: El, percent: f64, bar_color: Color) -> El {
    let frac = percent.clamp(1.0, 100.0) as f32 / 100.0;
    bar_with_segments(content, &[(frac, bar_segment_color(bar_color, BAR_ALPHA))])
}

/// Compute the adaptive 75%-rule scale factor for meter bars.
///
/// The top player's bar fills 75% of the width. When stacked values (e.g. overheal)
/// would push any bar past 100%, the scale widens to prevent overflow.
///
/// Returns the scale denominator such that `(value / scale) * 100` gives the bar %.
pub(super) fn adaptive_scale(max_primary: u64, max_combined: u64) -> f64 {
    if max_primary == 0 {
        return if max_combined > 0 {
            max_combined as f64 / 0.75
        } else {
            1.0
        };
    }
    let default_scale = max_primary as f64 / 0.75;
    if max_combined > 0 {
        default_scale.max(max_combined as f64)
    } else {
        default_scale
    }
}

/// Compute bar percentage using the adaptive scale.
///
/// Returns a value in 0..=100 representing the bar fill width.
pub(super) fn scaled_percent(value: u64, scale: f64) -> f64 {
    if scale <= 0.0 {
        return 0.0;
    }
    (value as f64 / scale * 100.0).clamp(0.0, 100.0)
}

/// Create a stacked meter bar: solid main segment + translucent stacked segment.
///
/// Used by the combined healing view to show effective healing (solid) with an
/// overheal extension (translucent) in the same row.
pub(super) fn make_stacked_bar(
    content: El,
    main_percent: f64,
    stacked_percent: f64,
    bar_color: Color,
) -> El {
    let main = if main_percent > 0.0 {
        main_percent.clamp(1.0, 100.0) as f32 / 100.0
    } else {
        0.0
    };
    let stacked = (stacked_percent.clamp(0.0, 100.0) as f32 / 100.0).min(1.0 - main);
    bar_with_segments(
        content,
        &[
            (main, bar_segment_color(bar_color, BAR_ALPHA)),
            (stacked, bar_segment_color(bar_color, STACKED_ALPHA)),
        ],
    )
}

/// Tooltip card body: padded, width-capped column (the card chrome comes from `ui::tooltip`).
pub(super) fn tooltip_body(content: El) -> El {
    col().max_w(280.0).child(content)
}

// ── Meter Tooltip Builders ───────────────────────────────────────────────────

/// Aggregate stats across all abilities for tooltip display.
struct AggregateStats {
    hits: u64,
    crits: u64,
    crit_amount: u64,
    noncrit_amount: u64,
}

impl AggregateStats {
    fn from_abilities(
        abilities: &std::collections::HashMap<String, crate::log_data::AbilityStats>,
    ) -> Self {
        let mut hits = 0_u64;
        let mut crits = 0_u64;
        let mut crit_amount = 0_u64;
        let mut amount = 0_u64;
        for ab in abilities.values() {
            hits += ab.hits;
            crits += ab.crits;
            crit_amount += ab.crit_total;
            amount += ab.total;
        }
        Self {
            hits,
            crits,
            crit_amount,
            noncrit_amount: amount.saturating_sub(crit_amount),
        }
    }

    fn crit_pct(&self) -> f64 {
        if self.hits > 0 {
            self.crits as f64 / self.hits as f64 * 100.0
        } else {
            0.0
        }
    }

    fn avg_hit(&self) -> Option<u64> {
        let normal_hits = self.hits.saturating_sub(self.crits);
        self.noncrit_amount.checked_div(normal_hits)
    }

    fn avg_crit(&self) -> Option<u64> {
        self.crit_amount.checked_div(self.crits)
    }
}

/// Build damage meter tooltip content.
///
/// Shows total, DPS, hit/crit counts, crit rate, and avg hit/crit values.
pub(super) fn build_damage_tooltip(
    name: &str,
    class: &str,
    ps: &crate::log_data::PlayerStats,
    value: u64,
    duration: f64,
) -> El {
    let class_color = theme::class_color(class);
    let agg = AggregateStats::from_abilities(&ps.abilities);
    let pps = per_second(value, duration);

    let mut col = col().gap(3.0);

    // Player name header
    col = col.child(txt(name, 12.0, class_color));
    col = col.child(ui::divider());

    // Total + DPS
    col = col.child(
        row()
            .gap(4.0)
            .child(txt(
                format!("{} total", theme::format_number(value)),
                11.0,
                Color::WHITE,
            ))
            .child(txt(
                format!("- {}/s", theme::format_number_f64(pps)),
                11.0,
                theme::TEXT_SECONDARY,
            )),
    );

    // Hits / Crits / Crit%
    col = col.child(txt(
        format!(
            "{} hits | {} crits ({:.1}%)",
            agg.hits,
            agg.crits,
            agg.crit_pct()
        ),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Avg Hit / Avg Crit
    let avg_hit_str = agg.avg_hit().map_or("-".to_string(), theme::format_number);
    let avg_crit_str = agg.avg_crit().map_or("-".to_string(), theme::format_number);
    col = col.child(txt(
        format!("Avg Hit: {avg_hit_str} | Avg Crit: {avg_crit_str}"),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    tooltip_body(col)
}

/// Build damage-taken meter tooltip content.
pub(super) fn build_damage_taken_tooltip(
    name: &str,
    class: &str,
    ps: &crate::log_data::PlayerStats,
    duration: f64,
) -> El {
    let class_color = theme::class_color(class);
    let total = ps.damage_taken;
    let dtps = per_second(total, duration);

    // Aggregate hits/crits across all damage-taken sources
    let mut total_hits = 0_u64;
    let mut total_crits = 0_u64;
    for source_abilities in ps.damage_taken_breakdown.values() {
        for ab in source_abilities.values() {
            total_hits += ab.hits;
            total_crits += ab.crits;
        }
    }
    let crit_pct = if total_hits > 0 {
        total_crits as f64 / total_hits as f64 * 100.0
    } else {
        0.0
    };

    let mut col = col().gap(3.0);

    col = col.child(txt(name, 12.0, class_color));
    col = col.child(ui::divider());

    col = col.child(
        row()
            .gap(4.0)
            .child(txt(
                format!("{} total taken", theme::format_number(total)),
                11.0,
                Color::WHITE,
            ))
            .child(txt(
                format!("- {}/s", theme::format_number_f64(dtps)),
                11.0,
                theme::TEXT_SECONDARY,
            )),
    );

    col = col.child(txt(
        format!("{total_hits} hits | {total_crits} crits ({crit_pct:.1}%)"),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    tooltip_body(col)
}

/// Build healing meter tooltip content.
///
/// Shows effective healing, HPS, overheal details, hit/crit counts, and averages.
pub(super) fn build_healing_tooltip(
    name: &str,
    class: &str,
    ps: &crate::log_data::PlayerStats,
    duration: f64,
) -> El {
    let class_color = theme::class_color(class);
    let agg = AggregateStats::from_abilities(&ps.healing_abilities);
    let eff = ps.effective_healing;
    let oh = ps.overhealing;
    let eff_ps = per_second(eff, duration);

    let oh_pct = if eff + oh > 0 {
        oh as f64 / (eff + oh) as f64 * 100.0
    } else {
        0.0
    };

    let mut col = col().gap(3.0);

    col = col.child(txt(name, 12.0, class_color));
    col = col.child(ui::divider());

    // Effective + HPS
    col = col.child(
        row()
            .gap(4.0)
            .child(txt(
                format!("{} effective", theme::format_number(eff)),
                11.0,
                Color::WHITE,
            ))
            .child(txt(
                format!("- {}/s", theme::format_number_f64(eff_ps)),
                11.0,
                theme::TEXT_SECONDARY,
            )),
    );

    // Overheal
    col = col.child(txt(
        format!("{} overheal ({oh_pct:.1}%)", theme::format_number(oh)),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Hits / Crits / Crit%
    col = col.child(txt(
        format!(
            "{} hits | {} crits ({:.1}%)",
            agg.hits,
            agg.crits,
            agg.crit_pct()
        ),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Avg Hit / Avg Crit (based on effective healing)
    // Recompute using effective values for healing
    let mut eff_crit_total = 0_u64;
    let mut eff_noncrit_total = 0_u64;
    let mut total_crits = 0_u64;
    let mut total_normals = 0_u64;
    for ab in ps.healing_abilities.values() {
        let normal_hits = ab.hits.saturating_sub(ab.crits);
        let noncrit_amount = ab.effective.saturating_sub(if ab.hits > 0 && ab.crits > 0 {
            // Approximate effective crit proportionally
            (ab.effective as f64 * ab.crit_total as f64 / ab.total.max(1) as f64) as u64
        } else {
            0
        });
        let crit_amount = ab.effective.saturating_sub(noncrit_amount);
        eff_crit_total += crit_amount;
        eff_noncrit_total += noncrit_amount;
        total_crits += ab.crits;
        total_normals += normal_hits;
    }
    let avg_hit_str = eff_noncrit_total
        .checked_div(total_normals)
        .map_or("-".to_string(), theme::format_number);
    let avg_crit_str = eff_crit_total
        .checked_div(total_crits)
        .map_or("-".to_string(), theme::format_number);
    col = col.child(txt(
        format!("Avg Hit: {avg_hit_str} | Avg Crit: {avg_crit_str}"),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    tooltip_body(col)
}

/// Build healing-taken meter tooltip content.
///
/// Shows effective taken + HPS, overheal taken + OH%, raw taken, hit/crit stats,
/// and the top 3 healers by effective healing.
pub(super) fn build_healing_taken_tooltip(
    name: &str,
    class: &str,
    ps: &crate::log_data::PlayerStats,
    duration: f64,
) -> El {
    let class_color = theme::class_color(class);
    let eff = ps.effective_healing_taken;
    let oh = ps.overhealing_taken;
    let raw = ps.healing_taken;
    let eff_ps = per_second(eff, duration);
    let oh_pct = if eff + oh > 0 {
        oh as f64 / (eff + oh) as f64 * 100.0
    } else {
        0.0
    };

    let mut total_hits = 0_u64;
    let mut total_crits = 0_u64;
    let mut healer_totals: Vec<(&str, u64)> = Vec::new();
    for (healer, spells) in &ps.healing_taken_breakdown {
        let mut healer_eff = 0_u64;
        for ab in spells.values() {
            total_hits += ab.hits;
            total_crits += ab.crits;
            healer_eff += ab.effective;
        }
        if healer_eff > 0 {
            healer_totals.push((healer.as_str(), healer_eff));
        }
    }
    let crit_pct = if total_hits > 0 {
        total_crits as f64 / total_hits as f64 * 100.0
    } else {
        0.0
    };
    healer_totals.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));

    let mut col = col().gap(3.0);

    col = col.child(txt(name, 12.0, class_color));
    col = col.child(ui::divider());

    // Effective taken + HPS
    col = col.child(
        row()
            .gap(4.0)
            .child(txt(
                format!("{} effective taken", theme::format_number(eff)),
                11.0,
                Color::WHITE,
            ))
            .child(txt(
                format!("- {}/s", theme::format_number_f64(eff_ps)),
                11.0,
                theme::TEXT_SECONDARY,
            )),
    );

    // Overheal taken + OH%
    col = col.child(txt(
        format!("{} overheal ({oh_pct:.1}%)", theme::format_number(oh)),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Raw taken
    col = col.child(txt(
        format!("{} raw taken", theme::format_number(raw)),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Hits / Crits / Crit%
    col = col.child(txt(
        format!("{total_hits} hits | {total_crits} crits ({crit_pct:.1}%)"),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Top 3 healers by effective healing
    if !healer_totals.is_empty() {
        let top: Vec<String> = healer_totals
            .into_iter()
            .take(3)
            .map(|(healer, healer_eff)| format!("{healer} ({:.1}%)", percent_of(healer_eff, eff)))
            .collect();
        col = col.child(txt(
            format!("Top: {}", top.join(", ")),
            11.0,
            theme::TEXT_SECONDARY,
        ));
    }

    tooltip_body(col)
}

/// Build mitigation meter tooltip content.
///
/// Shows incoming/mitigated/taken damage, non-zero mitigation components,
/// avoidance breakdown, and block/crit/crush rates.
pub(super) fn build_mitigation_tooltip(
    name: &str,
    class: &str,
    ps: &crate::log_data::PlayerStats,
    duration: f64,
) -> El {
    let class_color = theme::class_color(class);
    let summary = ps.mitigation_summary();
    let dtps = per_second(summary.damage_taken, duration);

    let mut col = col().gap(3.0);

    col = col.child(txt(name, 12.0, class_color));
    col = col.child(ui::divider());

    // Incoming / Mitigated / Taken summary
    col = col.child(txt(
        format!(
            "Incoming: {} | Mitigated: {} ({:.1}%) | Taken: {} ({}/s)",
            theme::format_number(summary.total_incoming),
            theme::format_number(summary.total_mitigated),
            summary.mitigation_pct,
            theme::format_number(summary.damage_taken),
            theme::format_number_f64(dtps),
        ),
        11.0,
        Color::WHITE,
    ));

    // Non-zero mitigation components (omit line if all 0)
    let mut parts = Vec::new();
    if summary.armor_mitigated > 0 {
        parts.push(format!(
            "Armor/DR: {}",
            theme::format_number(summary.armor_mitigated)
        ));
    }
    if summary.blocked > 0 {
        parts.push(format!("Block: {}", theme::format_number(summary.blocked)));
    }
    if summary.absorbed > 0 {
        parts.push(format!(
            "Absorb: {}",
            theme::format_number(summary.absorbed)
        ));
    }
    if summary.resisted > 0 {
        parts.push(format!(
            "Resist: {}",
            theme::format_number(summary.resisted)
        ));
    }
    if !parts.is_empty() {
        col = col.child(txt(parts.join(" | "), 11.0, theme::TEXT_SECONDARY));
    }

    // Attack table line
    let (dodge_pct, parry_pct, miss_pct) = if summary.total_swings > 0 {
        let total = summary.total_swings as f64;
        (
            summary.dodges as f64 / total * 100.0,
            summary.parries as f64 / total * 100.0,
            summary.misses as f64 / total * 100.0,
        )
    } else {
        (0.0, 0.0, 0.0)
    };
    col = col.child(txt(
        format!(
            "Avoid: {:.1}% (Dodge {dodge_pct:.1}% \u{00B7} Parry {parry_pct:.1}% \u{00B7} Miss {miss_pct:.1}%)",
            summary.avoidance_pct,
        ),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    // Block & spike line
    col = col.child(txt(
        format!(
            "Block: {:.1}% | Crit: {:.1}% | Crush: {:.1}%",
            summary.block_pct, summary.crit_pct, summary.crush_pct,
        ),
        11.0,
        theme::TEXT_SECONDARY,
    ));

    tooltip_body(col)
}

/// Big hit threshold: damage-taken events above this value are marked on the timeline.
pub(super) const BIG_HIT_THRESHOLD: u64 = 2000;

/// Format seconds offset as encounter time (M:SS).
pub(super) fn format_encounter_time(seconds: f64) -> String {
    let total = seconds as u64;
    let mins = total / 60;
    let secs = total % 60;
    format!("{mins}:{secs:02}")
}

/// Build a clickable legend toggle button.
///
/// Active: full-color dot + white text. Inactive: dimmed dot + muted text.
pub(super) fn legend_toggle(
    color: Color,
    label: &str,
    active: bool,
    kind: TimelineSeriesKind,
) -> El {
    let dot_color = if active { color } else { color.alpha(0.25) };
    let text_color = if active {
        Color::WHITE
    } else {
        theme::TEXT_MUTED
    };

    let mut btn = row()
        .gap(4.0)
        .center_y()
        .px(6.0)
        .py(2.0)
        .radius(4.0)
        .cursor(rune::Cursor::Pointer)
        .child(el().size(8.0, 8.0).radius(4.0).fill(dot_color))
        .child(txt(label, 11.0, text_color));
    btn = if active {
        btn.fill(white(0.04)).hover_fill(white(0.08))
    } else {
        btn.hover_fill(white(0.04))
    };
    btn.on_press(on(ViewerMessage::ToggleTimelineSeries(kind)))
}

// ── Event Log Functions ─────────────────────────────────────────────────────

/// One line of the timeline event log, computed once per filter change (see
/// `ViewerState::log_rows`) and rendered only while scrolled into view.
#[derive(Debug)]
pub(super) enum LogRow {
    /// Death Log mode: "Player — died at M:SS" above that death's window.
    DeathHeader(String),
    /// Gap between two death windows.
    Spacer,
    Event {
        /// Seconds into the selection, for highlighting and chart click-to-jump.
        second: usize,
        time: String,
        label: String,
        color: Color,
    },
    Truncated(usize),
}

impl LogRow {
    pub(super) fn second(&self) -> Option<usize> {
        match self {
            Self::Event { second, .. } => Some(*second),
            _ => None,
        }
    }
}

/// The encounter event log's rows for the timeline tab and its Copy button.
///
/// Supports three modes:
/// - `AllEvents`: every entry matching type filters
/// - `KeyEvents`: deaths, big hits, dispels, interrupts, resurrects only
/// - `DeathLog`: for each player death, all events involving that player
///   in the configurable window before death
pub(super) fn timeline_log_rows(
    log_data: &LogData,
    filter: &EncounterFilter,
    type_filter: &EventLogTypeFilter,
    mode: EventLogMode,
    player_filter: Option<&str>,
    death_window_secs: f64,
) -> Vec<LogRow> {
    let encounters = log_data.selected_encounters(filter);

    // For Death Log mode, pre-compute death windows
    let death_windows: Vec<(f64, f64, &str)> = if mode == EventLogMode::DeathLog {
        build_death_windows(log_data, &encounters, death_window_secs)
    } else {
        Vec::new()
    };

    let mut rows = Vec::new();
    let mut offset_base: f64 = 0.0;
    let mut event_count: usize = 0;
    let max_rows = 5000;
    let mut last_death_label: Option<String> = None;

    for enc in &encounters {
        let enc_start = enc.start;

        for entry in &log_data.entries {
            let ts = entry.timestamp();
            if ts < enc_start || ts > enc.end {
                continue;
            }

            let relative = ts - enc_start + offset_base;

            // ── Type filter ────────────────────────────────────────────
            if !type_filter.accepts(entry) {
                continue;
            }

            // ── Player filter ──────────────────────────────────────────
            if let Some(player) = player_filter {
                let involves_player =
                    entry.source() == player || entry.target().is_some_and(|t| t == player);
                if !involves_player {
                    continue;
                }
            }

            // ── Mode-specific filter ───────────────────────────────────
            // In DeathLog mode, track the death timestamp for time-to-death display
            let mut current_death_ts: Option<f64> = None;
            match mode {
                EventLogMode::AllEvents => {}
                EventLogMode::KeyEvents => {
                    if !is_key_event(entry, &log_data.combatants) {
                        continue;
                    }
                }
                EventLogMode::DeathLog => {
                    // Check if this event falls in any death window and involves
                    // the player who is about to die
                    let in_window = death_windows.iter().find(|(start, end, player)| {
                        ts >= *start
                            && ts <= *end
                            && (entry.source() == *player
                                || entry.target().is_some_and(|t| t == *player))
                    });
                    let Some((_, end_ts, dead_player)) = in_window else {
                        continue;
                    };
                    current_death_ts = Some(*end_ts);
                    // Insert a death header when entering a new window
                    let death_label = format!(
                        "{} — died at {}",
                        dead_player,
                        format_encounter_time(*end_ts - enc_start + offset_base)
                    );
                    if last_death_label.as_deref() != Some(&death_label) {
                        if last_death_label.is_some() {
                            rows.push(LogRow::Spacer);
                        }
                        rows.push(LogRow::DeathHeader(death_label.clone()));
                        last_death_label = Some(death_label);
                    }
                }
            }

            // In Death Log mode, show time relative to death (e.g. "-8.2s", "0.0s")
            let time = if let Some(death_ts) = current_death_ts {
                let delta = ts - death_ts;
                if delta.abs() < 0.05 {
                    " 0.0s".to_string()
                } else {
                    format!("{delta:+.1}s")
                }
            } else {
                format_encounter_time(relative)
            };
            let (color, label) = format_log_entry(entry);
            rows.push(LogRow::Event {
                second: relative.floor() as usize,
                time,
                label,
                color,
            });
            event_count += 1;
            if event_count >= max_rows {
                rows.push(LogRow::Truncated(max_rows));
                return rows;
            }
        }

        offset_base += enc.duration;
    }
    rows
}

/// Column header above the event log.
pub(super) fn timeline_log_header(mode: EventLogMode, death_window_secs: f64) -> El {
    #[allow(clippy::cast_possible_truncation)] // window seconds always ≤ 30
    let header_text = match mode {
        EventLogMode::AllEvents => "Event Log — click chart to jump".to_string(),
        EventLogMode::KeyEvents => "Key Events — deaths, big hits, dispels, interrupts".to_string(),
        EventLogMode::DeathLog => {
            format!(
                "Death Log — {}s before each death",
                death_window_secs as u32
            )
        }
    };
    col()
        .w_full()
        .gap(1.0)
        .child(
            row()
                .gap(8.0)
                .child(txt("Time", 10.0, theme::TEXT_MUTED).w(50.0))
                .child(txt(header_text, 11.0, theme::TEXT_SECONDARY)),
        )
        .child(ui::divider())
}

/// One rendered event-log row; the row at `clicked_second` is highlighted.
pub(super) fn timeline_log_row(row_data: &LogRow, clicked_second: Option<usize>) -> El {
    match row_data {
        LogRow::DeathHeader(label) => row()
            .w_full()
            .px(8.0)
            .py(4.0)
            .mb(1.0)
            .radius(3.0)
            .fill(rgba8(255, 50, 50, 0.08))
            .child(txt(label.clone(), 11.0, theme::TIMELINE_DEATH)),
        LogRow::Spacer => ui::space(0.0, 7.0),
        LogRow::Event {
            second,
            time,
            label,
            color,
        } => {
            let mut event_row = row()
                .w_full()
                .gap(6.0)
                .px(4.0)
                .py(1.0)
                .mb(1.0)
                .child(txt(time.clone(), 10.0, theme::TEXT_MUTED).w(50.0))
                .child(txt(label.clone(), 10.0, *color).shrink());
            if clicked_second == Some(*second) {
                event_row = event_row.fill(rgba8(100, 180, 255, 0.15));
            }
            event_row
        }
        LogRow::Truncated(max) => txt(
            format!("... truncated at {max} events"),
            10.0,
            theme::TEXT_MUTED,
        ),
    }
}

/// The event log as plain text for the Copy button: the same rows the tab shows.
pub(super) fn timeline_log_text(rows: &[LogRow]) -> String {
    let lines: Vec<String> = rows
        .iter()
        .map(|r| match r {
            LogRow::DeathHeader(label) => format!("--- {label} ---"),
            LogRow::Spacer => String::new(),
            LogRow::Event { time, label, .. } => format!("{time}  {label}"),
            LogRow::Truncated(max) => format!("... truncated at {max} events"),
        })
        .collect();
    lines.join("\n")
}

/// `" [HP 1,234/5,000]"` when the log recorded the target's health (modern logs).
fn hp_suffix(hp: Option<(u64, u64)>) -> String {
    hp.map_or(String::new(), |(cur, max)| {
        format!(
            " [HP {}/{}]",
            theme::format_number(cur),
            theme::format_number(max)
        )
    })
}

/// Format a `LogEntry` into a color + label string for display.
fn format_log_entry(entry: &LogEntry) -> (Color, String) {
    match entry {
        LogEntry::Damage {
            source,
            target,
            spell,
            amount,
            is_crit,
            target_hp,
            ..
        } => {
            let crit = if *is_crit { " (crit)" } else { "" };
            (
                rgb8(200, 200, 200),
                format!(
                    "{source}'s {spell} hits {target} for {}{crit}{}",
                    theme::format_number(*amount),
                    hp_suffix(*target_hp)
                ),
            )
        }
        LogEntry::Healing {
            source,
            target,
            spell,
            effective_heal,
            overheal,
            is_crit,
            target_hp,
            ..
        } => {
            let crit = if *is_crit { " (crit)" } else { "" };
            let oh = if *overheal > 0 {
                format!(" ({} OH)", theme::format_number(*overheal))
            } else {
                String::new()
            };
            (
                theme::TIMELINE_HPS,
                format!(
                    "{source}'s {spell} heals {target} for {}{crit}{oh}{}",
                    theme::format_number(*effective_heal),
                    hp_suffix(*target_hp)
                ),
            )
        }
        LogEntry::Death { player, .. } => (theme::TIMELINE_DEATH, format!("{player} died")),
        LogEntry::Dispel {
            caster,
            target,
            spell,
            ..
        } => (
            theme::TIMELINE_DISPEL,
            format!("{caster} dispels {spell} on {target}"),
        ),
        LogEntry::Resurrect { caster, target, .. } => (
            theme::TIMELINE_RESURRECT,
            format!("{caster} resurrects {target}"),
        ),
        LogEntry::Interrupt {
            caster,
            target,
            spell,
            ..
        } => (
            theme::TIMELINE_INTERRUPT,
            format!("{caster} interrupts {target} with {spell}"),
        ),
        LogEntry::AuraGain {
            player,
            aura,
            stacks,
            ..
        } => (
            rgb8(180, 140, 255),
            format!("{player} gains {aura} ({stacks})"),
        ),
        LogEntry::AuraFade { player, aura, .. } => {
            (rgb8(140, 100, 200), format!("{aura} fades from {player}"))
        }
        // Filtered out upstream by EventLogTypeFilter::accepts.
        LogEntry::Avoidance { .. } => (theme::TEXT_MUTED, String::new()),
    }
}

/// Check if a `LogEntry` qualifies as a "key event" for the Key Events filter.
fn is_key_event(entry: &LogEntry, combatants: &HashMap<String, Combatant>) -> bool {
    match entry {
        LogEntry::Death { .. }
        | LogEntry::Dispel { .. }
        | LogEntry::Resurrect { .. }
        | LogEntry::Interrupt { .. } => true,
        LogEntry::Damage { target, amount, .. } => {
            // Big hits on raid members
            *amount >= BIG_HIT_THRESHOLD && combatants.contains_key(target.as_str())
        }
        LogEntry::Healing { .. }
        | LogEntry::AuraGain { .. }
        | LogEntry::AuraFade { .. }
        | LogEntry::Avoidance { .. } => false,
    }
}

/// Build death windows for Death Log mode.
///
/// For each player death within the selected encounters, creates a window
/// of `(start_ts, death_ts, player_name)` covering `window_secs` before death.
fn build_death_windows<'a>(
    log_data: &'a LogData,
    encounters: &[&Encounter],
    window_secs: f64,
) -> Vec<(f64, f64, &'a str)> {
    let mut windows = Vec::new();
    for enc in encounters {
        for entry in &log_data.entries {
            if let LogEntry::Death { timestamp, player } = entry
                && *timestamp >= enc.start
                && *timestamp <= enc.end
                && log_data.combatants.contains_key(player.as_str())
            {
                let window_start = (timestamp - window_secs).max(enc.start);
                windows.push((window_start, *timestamp, player.as_str()));
            }
        }
    }
    windows
}

/// Create an empty-state text element.
pub(super) fn empty_state(msg: &str) -> El {
    row()
        .w_full()
        .padding(30.0)
        .justify_center()
        .child(txt(msg, 13.0, theme::TEXT_MUTED))
}

/// Dropdown over a small enum: shows `Display` labels, sends `msg(choice)` when one is picked.
pub(super) fn enum_dropdown<T: std::fmt::Display + Copy + 'static>(
    key: &str,
    choices: &[T],
    current: T,
    width: f32,
    msg: fn(T) -> ViewerMessage,
) -> El {
    let labels: Vec<String> = choices.iter().map(ToString::to_string).collect();
    let choices = choices.to_vec();
    ui::dropdown(
        key,
        &labels,
        Some(&current.to_string()),
        width,
        move |s, v, tx| {
            if let Some(&c) = choices.iter().find(|c| c.to_string() == v) {
                s.update(crate::Message::Viewer(msg(c)), tx);
            }
        },
    )
}

/// Small padded, rounded, pointer-cursor button around a text label.
pub(super) fn small_button(
    label: &str,
    size: f32,
    color: Color,
    px: f32,
    py: f32,
    radius: f32,
) -> El {
    row()
        .px(px)
        .py(py)
        .radius(radius)
        .center_y()
        .cursor(rune::Cursor::Pointer)
        .child(txt(label, size, color))
}

/// Panel header: picker on the left, summary text beside it.
pub(super) fn picker_header(picker: El, summary: impl Into<String>) -> El {
    row().w_full().gap(8.0).center_y().child(picker).child(txt(
        summary,
        12.0,
        theme::TEXT_SECONDARY,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adaptive_scale_handles_equal_and_zero_primary_cases() {
        // Equal primary & combined (used by Mitigation meter): top bar fills 75%.
        let s = adaptive_scale(10_000, 10_000);
        assert!((scaled_percent(10_000, s) - 75.0).abs() < 1e-6);

        // Zero primary with positive combined (100% overheal): scales proportionally at 75%.
        let s_oh = adaptive_scale(0, 5_000);
        assert!((scaled_percent(5_000, s_oh) - 75.0).abs() < 1e-6);
        assert!((scaled_percent(2_500, s_oh) - 37.5).abs() < 1e-6);

        // All zeros: safe denominator, 0% width, no NaN.
        let s_zero = adaptive_scale(0, 0);
        assert!((scaled_percent(0, s_zero) - 0.0).abs() < 1e-6);
    }
}
