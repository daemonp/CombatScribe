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

impl ViewerState { pub(super) fn view_death_log_tab(&self) -> El { txt("stub", 12.0, Color::WHITE) } }
