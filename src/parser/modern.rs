//! Modern client (`COMBAT_LOG_VERSION`) CSV log support: line splitting,
//! unit flag helpers, and the fight-window rule shared by session detection
//! and the full parser.

use super::timestamp::parse_timestamp_fast;

// ── Unit flags ──────────────────────────────────────────────────────────────

pub(crate) const MINE: u32 = 0x1;
const AFFILIATED: u32 = 0x1 | 0x2 | 0x4; // mine | party | raid
const HOSTILE_OR_NEUTRAL: u32 = 0x40 | 0x20;
pub(crate) const T_PLAYER: u32 = 0x400;
const T_NPC: u32 = 0x800;
pub(crate) const T_PET_OR_GUARDIAN: u32 = 0x1000 | 0x2000;

pub(crate) const NULL_GUID: &str = "0000000000000000";

/// Seconds without group-vs-NPC combat that end a fight (no `PLAYER_REGEN_*`
/// lines exist in the modern log).
pub(crate) const FIGHT_GAP_SECS: f64 = 5.0;

/// Seconds without combat that close a logged encounter whose
/// `ENCOUNTER_END` never arrives.
pub(crate) const ENCOUNTER_IDLE_SECS: f64 = 30.0;

pub(crate) fn flags(s: &str) -> u32 {
    u32::from_str_radix(s.trim_start_matches("0x"), 16).unwrap_or(0)
}

/// Player, pet or guardian in the logger's party/raid (or the logger).
pub(crate) fn is_affiliated(fl: u32) -> bool {
    fl & AFFILIATED != 0 && fl & (T_PLAYER | T_PET_OR_GUARDIAN) != 0
}

/// Hostile/neutral NPC. Players are never foes, so duels don't open fights.
pub(crate) fn is_foe_npc(fl: u32) -> bool {
    fl & T_NPC != 0 && fl & HOSTILE_OR_NEUTRAL != 0 && fl & AFFILIATED == 0
}

/// `"Brother-Hymns-Normal-US"` → `"Brother Hymns"`: drop the two trailing
/// realm/region parts and join the rest. Non-player names pass through.
pub(crate) fn display_name(guid: &str, name: &str) -> String {
    if !guid.starts_with("Player-") {
        return name.to_string();
    }
    let parts: Vec<&str> = name.split('-').collect();
    match parts.len() {
        0..=2 => name.to_string(),
        3 => parts[0].to_string(),
        n => parts[..n - 2].join(" "),
    }
}

// ── Line splitting ──────────────────────────────────────────────────────────

/// Split a modern line into `(timestamp, fields)`. Fields are unquoted;
/// commas inside quotes, `[...]` or `(...)` don't split.
pub(crate) fn split_line(line: &str) -> Option<(f64, Vec<&str>)> {
    let (ts, end) = parse_timestamp_fast(line.as_bytes())?;
    let payload = line[end..].split_once("  ")?.1;
    Some((ts, split_csv(payload)))
}

pub(crate) fn split_csv(s: &str) -> Vec<&str> {
    let mut out = Vec::with_capacity(32);
    let (mut start, mut depth, mut quoted) = (0, 0_i32, false);
    for (i, b) in s.bytes().enumerate() {
        match b {
            b'"' => quoted = !quoted,
            b'[' | b'(' if !quoted => depth += 1,
            b']' | b')' if !quoted => depth -= 1,
            b',' if !quoted && depth <= 0 => {
                out.push(unquote(&s[start..i]));
                start = i + 1;
            }
            _ => {}
        }
    }
    out.push(unquote(&s[start..]));
    out
}

fn unquote(f: &str) -> &str {
    f.strip_prefix('"')
        .and_then(|f| f.strip_suffix('"'))
        .unwrap_or(f)
}

/// A standard combat event with source and destination unit blocks
/// (`COMBATANT_INFO` and friends have numbers where the flags would be).
pub(crate) fn is_unit_event(f: &[&str]) -> bool {
    f.len() >= 9 && f[3].starts_with("0x") && f[7].starts_with("0x")
}

/// Group-vs-NPC hostile action: what opens or extends a fight.
pub(crate) fn is_combat_event(f: &[&str]) -> bool {
    if !is_unit_event(f) {
        return false;
    }
    let ev = f[0];
    let hostile_kind = ev.ends_with("_DAMAGE")
        || ev.ends_with("_MISSED")
        || ev == "DAMAGE_SHIELD"
        || ev == "SPELL_CAST_SUCCESS";
    if !hostile_kind || ev == "ENVIRONMENTAL_DAMAGE" {
        return false;
    }
    let (sfl, dfl) = (flags(f[3]), flags(f[7]));
    (is_affiliated(sfl) && is_foe_npc(dfl)) || (is_foe_npc(sfl) && is_affiliated(dfl))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_quotes_and_brackets() {
        let line = r#"12/12/2026 08:43:35.648-5  SPELL_CAST_FAILED,Player-1,"A-B-Normal-US",0x511,0x0,0000000000000000,nil,0x80000000,0x80000000,10969,"Blue, Mechanostrider",0x1,"You can't mount here.",[1,2,(3,4)]"#;
        let (ts, f) = split_line(line).expect("parses");
        assert!(ts > 0.0);
        assert_eq!(f[0], "SPELL_CAST_FAILED");
        assert_eq!(f[2], "A-B-Normal-US");
        assert_eq!(f[10], "Blue, Mechanostrider");
        assert_eq!(f[12], "You can't mount here.");
        assert_eq!(f[13], "[1,2,(3,4)]");
        assert_eq!(f.len(), 14);
    }

    #[test]
    fn names_and_flags() {
        assert_eq!(
            display_name("Player-6929-001DF782", "Brother-Hymns-Normal-US"),
            "Brother Hymns"
        );
        assert_eq!(display_name("Player-1-2", "Name-Realm-US"), "Name");
        assert_eq!(
            display_name("Creature-0-1", "Half-Orc Thug"),
            "Half-Orc Thug"
        );
        assert!(is_affiliated(0x511) && is_affiliated(0x512));
        assert!(!is_affiliated(0x518));
        assert!(is_foe_npc(0xa48));
        assert!(!is_foe_npc(0x10548)); // dueling player
    }
}
