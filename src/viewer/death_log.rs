//! Death Log tab: chronological table of all deaths with encounter association.

#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;

// ── Death Log Mode ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeathLogMode {
    PlayerDeaths,
    AllDeaths,
}

impl std::fmt::Display for DeathLogMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PlayerDeaths => write!(f, "Player Deaths"),
            Self::AllDeaths => write!(f, "All Deaths"),
        }
    }
}

// ── Death Log Tab ───────────────────────────────────────────────────────────

/// A table cell taking `portion` shares of the row width (iced `FillPortion`).
fn cell(content: impl Into<String>, size: f32, color: Color, portion: f32) -> El {
    txt(content, size, color).grow(portion).truncate()
}

impl ViewerState {
    #[allow(clippy::too_many_lines)] // death log table with encounter lookup
    pub(super) fn view_death_log_tab(&self) -> El {
        let mode_list: &[DeathLogMode] = &[DeathLogMode::PlayerDeaths, DeathLogMode::AllDeaths];
        let mode_picker = enum_dropdown(
            "death-log-mode",
            mode_list,
            self.death_log_mode,
            180.0,
            ViewerMessage::SetDeathTabFilter,
        );

        // Collect deaths matching filter
        let deaths = self.log_data.filtered_deaths(&self.encounter_filter);
        let encounters = self.log_data.selected_encounters(&self.encounter_filter);

        // Filter based on mode
        let filtered_deaths: Vec<&DeathEvent> = if self.death_log_mode == DeathLogMode::AllDeaths {
            deaths
        } else {
            deaths
                .into_iter()
                .filter(|d| self.log_data.combatants.contains_key(d.player.as_str()))
                .collect()
        };

        let death_count = filtered_deaths.len();
        let enc_count = encounters.len();
        let summary = format!("{death_count} deaths across {enc_count} encounters");

        let header = picker_header(mode_picker, summary);

        // Column headers
        let col_headers = row()
            .w_full()
            .gap(4.0)
            .px(6.0)
            .child(cell("Time", 11.0, theme::TEXT_MUTED, 2.0))
            .child(cell("Encounter", 11.0, theme::TEXT_MUTED, 3.0))
            .child(cell("Player", 11.0, theme::TEXT_MUTED, 2.0))
            .child(cell("Killed By", 11.0, theme::TEXT_MUTED, 2.0))
            .child(cell("Ability", 11.0, theme::TEXT_MUTED, 2.0))
            .child(cell("Damage", 11.0, theme::TEXT_MUTED, 1.0));

        // Build rows
        let mut rows_col = col().w_full().gap(1.0);

        let killer_color = theme::srgb(0.9, 0.3, 0.3);

        for death in &filtered_deaths {
            let time_str = format_timestamp(death.timestamp);

            // Find encounter for this death
            let enc_name = encounter_for_death(death, &encounters)
                .map_or_else(|| "Unknown".to_string(), format_encounter_label);

            let player_class = self.log_data.player_class(&death.player);
            let player_color = theme::class_color(player_class);

            let killer_text = death.killer.as_deref().unwrap_or("Unknown").to_string();
            let ability_text = death.killing_blow.as_deref().unwrap_or("").to_string();
            let damage_text = death
                .damage_amount
                .map_or(String::new(), theme::format_number);

            let cells = row()
                .w_full()
                .gap(4.0)
                .center_y()
                .px(6.0)
                .py(3.0)
                .child(cell(time_str, 12.0, theme::TEXT_MUTED, 2.0))
                .child(cell(enc_name, 12.0, theme::TEXT_SECONDARY, 3.0))
                .child(cell(death.player.as_str(), 12.0, player_color, 2.0))
                .child(cell(killer_text, 12.0, killer_color, 2.0))
                .child(cell(ability_text, 12.0, theme::rgb8(220, 225, 230), 2.0))
                .child(cell(damage_text, 12.0, theme::rgb8(200, 200, 200), 1.0));

            rows_col = rows_col.child(ui::ghost(cells).w_full().on_press(on(
                ViewerMessage::ShowDetail(death.player.clone(), DetailType::Deaths),
            )));
        }

        if filtered_deaths.is_empty() {
            rows_col = rows_col.child(empty_state("No deaths recorded"));
        }

        ui::scroll(ui::panel(
            col()
                .w_full()
                .gap(6.0)
                .child(header)
                .child(ui::divider())
                .child(col_headers)
                .child(ui::divider())
                .child(rows_col),
        ))
    }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/// Find which encounter a death belongs to by timestamp range.
fn encounter_for_death<'a>(
    death: &DeathEvent,
    encounters: &[&'a log_data::Encounter],
) -> Option<&'a log_data::Encounter> {
    encounters
        .iter()
        .find(|e| death.timestamp >= e.start && death.timestamp <= e.end)
        .copied()
}

/// Format an encounter as a short label for the death log table.
fn format_encounter_label(enc: &log_data::Encounter) -> String {
    let name = enc.name.as_deref().unwrap_or("Trash");
    let result = if enc.is_kill { "Kill" } else { "Wipe" };
    let attempt = enc.attempt.map_or(String::new(), |a| format!(" {a}"));
    format!("{name} - {result}{attempt}")
}
