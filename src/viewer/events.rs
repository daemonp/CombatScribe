//! Events tab rendering: raw combat log entry display with filtering controls.

use std::fmt::Write;

#[allow(clippy::wildcard_imports)]
// viewer UI — many shared component functions used throughout
use super::components::*;
#[allow(clippy::wildcard_imports)] // viewer UI — many shared types/widgets used throughout
use super::*;
use theme::rgb8;

// ── Events Tab ──────────────────────────────────────────────────────────────

impl ViewerState {
    pub(super) fn view_events_tab(&self) -> El {
        let player_picker = ui::dropdown(
            "event-player",
            &self.event_player_names,
            Some(&self.event_player_filter),
            240.0,
            |s: &mut App, name, tx| {
                s.update(
                    Message::Viewer(ViewerMessage::SetEventPlayerFilter(name)),
                    tx,
                );
            },
        );

        let header = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(txt("Events", 14.0, Color::WHITE))
            .child(ui::fill())
            .child(player_picker);

        // Filter entries
        let filtered: Vec<&LogEntry> = self
            .log_data
            .entries
            .iter()
            .filter(|e| {
                self.log_data
                    .is_in_selection(e.timestamp(), &self.encounter_filter)
            })
            .filter(|e| !matches!(e, LogEntry::Avoidance { .. }))
            .filter(|e| {
                if self.event_player_filter == "All Players" {
                    true
                } else {
                    e.source() == self.event_player_filter
                        || e.target().is_some_and(|t| t == self.event_player_filter)
                }
            })
            .collect();

        // Show last 500
        let display: Vec<&&LogEntry> = filtered.iter().rev().take(500).collect::<Vec<_>>();

        let mut entries_col = col().w_full().gap(1.0);
        for entry in display.iter().rev() {
            entries_col = entries_col.child(Self::view_log_entry(entry));
        }

        ui::scroll(ui::panel(
            col()
                .w_full()
                .gap(4.0)
                .child(header)
                .child(ui::divider())
                .child(entries_col),
        ))
    }

    fn view_log_entry(entry: &LogEntry) -> El {
        let ts = format_timestamp(entry.timestamp());
        let (text_str, color) = match entry {
            LogEntry::Damage {
                source,
                target,
                spell,
                amount,
                absorbed,
                resisted,
                blocked,
                is_glancing,
                is_crushing,
                school,
                ..
            } => {
                let school_str = school.as_deref().unwrap_or("");
                let mut s = if school_str.is_empty() {
                    format!("{source}'s {spell} hits {target} for {amount}")
                } else {
                    format!("{source}'s {spell} hits {target} for {amount} {school_str}")
                };
                if *resisted > 0 {
                    let _ = write!(s, " ({resisted} resisted)");
                }
                if *blocked > 0 {
                    let _ = write!(s, " ({blocked} blocked)");
                }
                if *absorbed > 0 {
                    let _ = write!(s, " ({absorbed} absorbed)");
                }
                if *is_glancing {
                    s.push_str(" (glancing)");
                }
                if *is_crushing {
                    s.push_str(" (crushing)");
                }
                (s, rgb8(200, 200, 200))
            }
            LogEntry::Healing {
                source,
                target,
                spell,
                effective_heal,
                overheal,
                ..
            } => {
                let mut s = format!("{source}'s {spell} heals {target} for {effective_heal}");
                if *overheal > 0 {
                    let _ = write!(s, " ({overheal} overheal)");
                }
                (s, rgb8(100, 255, 100))
            }
            LogEntry::Death { player, .. } => (format!("{player} has died"), rgb8(255, 68, 68)),
            LogEntry::Dispel {
                caster,
                target,
                spell,
                ..
            } => (
                format!("{caster} casts {spell} on {target}"),
                rgb8(64, 224, 208),
            ),
            LogEntry::Resurrect { caster, target, .. } => {
                (format!("{caster} resurrects {target}"), rgb8(68, 255, 68))
            }
            LogEntry::Interrupt {
                caster,
                target,
                spell,
                ..
            } => (
                format!("{caster} interrupts {target} with {spell}"),
                rgb8(255, 153, 51),
            ),
            LogEntry::AuraGain {
                player,
                aura,
                stacks,
                ..
            } => (
                format!("{player} gains {aura} ({stacks})"),
                rgb8(180, 140, 255),
            ),
            LogEntry::AuraFade { player, aura, .. } => {
                (format!("{aura} fades from {player}"), rgb8(140, 100, 200))
            }
            // Filtered out upstream in view_events_tab.
            LogEntry::Avoidance { .. } => (String::new(), theme::TEXT_MUTED),
        };

        row()
            .w_full()
            .gap(8.0)
            .child(txt(ts, 11.0, theme::srgb(0.4, 0.4, 0.4)))
            .child(txt(text_str, 12.0, color).shrink())
    }
}
