//! Core data types: `LogData`, `LogEntry`, `Encounter`, `PlayerStats`, and supporting structs.

use std::collections::HashMap;

// ── Core Data ───────────────────────────────────────────────────────────────

/// All parsed data for a single session.
#[derive(Debug, Clone, Default)]
pub struct LogData {
    pub entries: Vec<LogEntry>,
    /// Filtered combatants — raid participants only (windowed + combat participants).
    pub combatants: HashMap<String, Combatant>,
    /// All `COMBATANT_INFO` entries, including city bystanders.
    pub all_combatants: HashMap<String, Combatant>,
    pub encounters: Vec<Encounter>,
    pub start_time: Option<f64>,
    pub end_time: Option<f64>,
    pub zone_name: String,
    pub player_stats: HashMap<String, PlayerStats>,
    pub deaths: Vec<DeathEvent>,
    pub resurrects: Vec<ResurrectEvent>,
    pub dispels: Vec<DispelEvent>,
    pub interrupts: Vec<InterruptEvent>,
    pub absorbs: HashMap<String, u64>,
    pub pet_owners: HashMap<String, String>,
    pub avoidance: HashMap<String, AvoidanceStats>,
    pub buffs: HashMap<String, HashMap<String, BuffStats>>,
    pub loot: Vec<LootEvent>,
    pub trades: Vec<TradeEvent>,
    pub consumables: Vec<ConsumableUse>,
    /// Last seen `PLAYERS_IN_COMBAT` snapshot: `(in_combat, total)`.
    pub raid_size: Option<(u32, u32)>,
    /// Modern-client log (WoW Forever): it never records loot.
    pub modern: bool,
}

// LogData derives Default — all fields are Vec/HashMap/Option/String which default correctly.

// ── Log Entries ─────────────────────────────────────────────────────────────

/// Defensive or offensive avoidance outcome recorded as a `LogEntry::Avoidance`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AvoidanceKind {
    Dodge,
    Parry,
    /// Enemy attack missed the player (`missed_by`).
    Miss,
    /// Standalone full block (`Boss attacks. Tank blocks.` or modern `*_MISSED, BLOCK`).
    FullBlock,
    /// Standalone full resist (modern `*_MISSED, RESIST`).
    FullResist,
    /// Standalone full absorb (modern `*_MISSED, ABSORB`).
    FullAbsorb,
    /// Player's own attack missed an enemy (`misses`).
    OffensiveMiss,
}

#[allow(clippy::struct_excessive_bools)] // Damage variant has many boolean combat outcomes
#[derive(Debug, Clone)]
pub enum LogEntry {
    Damage {
        timestamp: f64,
        source: String,
        target: String,
        spell: String,
        amount: u64,
        /// Unmitigated base damage reported by modern CSV logs (`rest[1]`), or `None`
        /// for vanilla text logs which do not include pre-armor values.
        raw_amount: Option<u64>,
        absorbed: u64,
        resisted: u64,
        blocked: u64,
        is_crit: bool,
        is_glancing: bool,
        is_crushing: bool,
        school: Option<String>,
        /// True when the damage came from the player's pet (formatter tagged it
        /// with `(pet)`).  Used by `filtered_stats()` to attribute `pet_damage`.
        is_pet_spell: bool,
        /// True if the attack was fully resisted (0 damage dealt, resist detected).
        is_fully_resisted: bool,
        /// True if the attack was fully absorbed (0 damage dealt, absorb detected).
        is_fully_absorbed: bool,
        /// True if the attack was fully blocked (0 damage dealt, block detected).
        is_fully_blocked: bool,
        /// Target's `(current, max)` HP right after the hit (modern logs with
        /// advanced combat logging). Shown in death recaps.
        target_hp: Option<(u64, u64)>,
    },
    Healing {
        timestamp: f64,
        source: String,
        target: String,
        spell: String,
        amount: u64,
        effective_heal: u64,
        overheal: u64,
        is_crit: bool,
        /// Target's `(current, max)` HP right after the heal (modern logs).
        target_hp: Option<(u64, u64)>,
    },
    Death {
        timestamp: f64,
        player: String,
    },
    Dispel {
        timestamp: f64,
        caster: String,
        target: String,
        spell: String,
    },
    Resurrect {
        timestamp: f64,
        caster: String,
        target: String,
        #[allow(dead_code)] // Data model — stored for future resurrection detail display
        spell: String,
    },
    Interrupt {
        timestamp: f64,
        caster: String,
        target: String,
        spell: String,
    },
    /// Buff or debuff applied to a player ("gains" / "is afflicted by").
    AuraGain {
        timestamp: f64,
        player: String,
        aura: String,
        stacks: u32,
    },
    /// Buff or debuff removed from a player ("fades from").
    AuraFade {
        timestamp: f64,
        player: String,
        aura: String,
    },
    /// Swing-level avoidance outcome (dodge, parry, miss, full block/resist/absorb).
    Avoidance {
        timestamp: f64,
        attacker: String,
        defender: String,
        kind: AvoidanceKind,
    },
}

impl LogEntry {
    /// Return the timestamp of any entry variant.
    pub fn timestamp(&self) -> f64 {
        match self {
            Self::Damage { timestamp, .. }
            | Self::Healing { timestamp, .. }
            | Self::Death { timestamp, .. }
            | Self::Dispel { timestamp, .. }
            | Self::Resurrect { timestamp, .. }
            | Self::Interrupt { timestamp, .. }
            | Self::AuraGain { timestamp, .. }
            | Self::AuraFade { timestamp, .. }
            | Self::Avoidance { timestamp, .. } => *timestamp,
        }
    }

    /// Return the source/actor name.
    pub fn source(&self) -> &str {
        match self {
            Self::Damage { source, .. } | Self::Healing { source, .. } => source,
            Self::Death { player, .. }
            | Self::AuraGain { player, .. }
            | Self::AuraFade { player, .. } => player,
            Self::Dispel { caster, .. }
            | Self::Resurrect { caster, .. }
            | Self::Interrupt { caster, .. } => caster,
            Self::Avoidance { attacker, .. } => attacker,
        }
    }

    /// Return the target name (if applicable).
    pub fn target(&self) -> Option<&str> {
        match self {
            Self::Death { .. } | Self::AuraGain { .. } | Self::AuraFade { .. } => None,
            Self::Damage { target, .. }
            | Self::Healing { target, .. }
            | Self::Dispel { target, .. }
            | Self::Resurrect { target, .. }
            | Self::Interrupt { target, .. } => Some(target),
            Self::Avoidance { defender, .. } => Some(defender),
        }
    }
}

// ── Supporting Structures ───────────────────────────────────────────────────

/// Equipment slot parsed from `COMBATANT_INFO` gear fields.
///
/// Format in the log: `itemId:enchantId:suffixId:uniqueId`
#[derive(Debug, Clone)]
#[allow(dead_code)] // Data model — fields stored for future gear inspection display
pub struct GearSlot {
    pub item_id: u32,
    pub enchant_id: u32,
    pub suffix_id: i32,
    pub raw: String,
}

/// Classification of consumable items by type.
///
/// Variant order determines sort order in the UI (Flask first, Other last).
/// Backed by `data/consumables.toml` → `build.rs` → `consumable_data.rs`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ConsumableCategory {
    Flask,
    Elixir,
    Potion,
    Food,
    WeaponBuff,
    Juju,
    BlastedLands,
    Zanza,
    Scroll,
    Engineering,
    Bandage,
    Utility,
    Other,
}

impl ConsumableCategory {
    /// Convert a build-time category index back to an enum variant.
    ///
    /// Indices match the order of `[[category]]` sections in `consumables.toml`
    /// which must match the enum variant order above.
    #[must_use]
    pub fn from_index(idx: u8) -> Self {
        match idx {
            0 => Self::Flask,
            1 => Self::Elixir,
            2 => Self::Potion,
            3 => Self::Food,
            4 => Self::WeaponBuff,
            5 => Self::Juju,
            6 => Self::BlastedLands,
            7 => Self::Zanza,
            8 => Self::Scroll,
            9 => Self::Engineering,
            10 => Self::Bandage,
            11 => Self::Utility,
            _ => Self::Other,
        }
    }

    /// All category variants in display order.
    #[allow(dead_code)] // Public API — available for future iteration needs
    pub const ALL: &'static [Self] = &[
        Self::Flask,
        Self::Elixir,
        Self::Potion,
        Self::Food,
        Self::WeaponBuff,
        Self::Juju,
        Self::BlastedLands,
        Self::Zanza,
        Self::Scroll,
        Self::Engineering,
        Self::Bandage,
        Self::Utility,
        Self::Other,
    ];
}

impl std::fmt::Display for ConsumableCategory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let name = crate::consumable_data::category_display_name(*self);
        write!(f, "{name}")
    }
}

/// Consumable/item use event parsed from V1 `"uses"` lines.
#[derive(Debug, Clone)]
pub struct ConsumableUse {
    pub timestamp: f64,
    pub player: String,
    pub consumable: String,
    pub category: ConsumableCategory,
}

#[derive(Debug, Clone, Default)]
pub struct Combatant {
    pub class: String,
    pub race: String,
    pub guild: Option<String>,
    pub gear: Vec<Option<GearSlot>>,
    /// Talent summary like `"31/20/0"`.
    pub talent_summary: Option<String>,
    #[allow(dead_code)] // Data model — stored for future gear inspection display
    pub guid: Option<String>,
    /// Pet name from `COMBATANT_INFO` — used by `is_pet_target()` in timeline
    /// to distinguish pet heals from MC'd-mob heals.
    pub pet_name: Option<String>,
    /// Average equipped item level from `COMBATANT_INFO` (modern logs).
    pub item_level: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct Encounter {
    pub name: Option<String>,
    pub start: f64,
    pub end: f64,
    pub duration: f64,
    pub is_boss: bool,
    pub is_kill: bool,
    pub zone: Option<String>,
    pub attempt: Option<usize>,
    /// Number of unique players who died during this encounter.
    pub player_deaths: u32,
    /// Number of unique players active (dealt/took damage) during this encounter.
    pub active_players: u32,
    /// Bounded by the game's own `ENCOUNTER_START`/`END` (modern logs): its
    /// boss identity, window and kill/wipe result are authoritative.
    pub logged: bool,
}

#[derive(Debug, Clone, Default)]
pub struct PlayerStats {
    /// Total damage dealt (personal + pet).  The formatter rewrites pet lines
    /// so the owner is the source; damage from both the player and their pets
    /// flows into this field.
    pub damage: u64,
    pub healing: u64,
    pub effective_healing: u64,
    pub overhealing: u64,
    pub healing_taken: u64,
    pub effective_healing_taken: u64,
    pub overhealing_taken: u64,
    pub damage_taken: u64,
    /// Subset of `damage` that came from the player's pet.  The UI uses this
    /// to offer a "Personal only" mode: `damage - pet_damage`.
    pub pet_damage: u64,
    /// Per-ability stats.  Pet abilities have `is_pet: true`.
    pub abilities: HashMap<String, AbilityStats>,
    pub healing_abilities: HashMap<String, AbilityStats>,
    /// Healing taken broken down by healer -> spell -> stats.
    pub healing_taken_breakdown: HashMap<String, HashMap<String, AbilityStats>>,
    /// Damage taken broken down by source -> ability -> stats.
    ///
    /// Outer key is the source name (e.g. "Patchwerk"), inner key is the ability
    /// name (e.g. "Hateful Strike").  This lets tanks compare exactly which
    /// abilities hit them and how much was mitigated.
    pub damage_taken_breakdown: HashMap<String, HashMap<String, DamageTakenAbilityStats>>,
    /// Encounter-aware avoidance stats for this player.
    pub avoidance: AvoidanceStats,
}

#[derive(Debug, Clone, Default)]
pub struct AbilityStats {
    pub total: u64,
    pub hits: u64,
    pub crits: u64,
    /// Sum of damage/healing amounts from critical strikes only.
    /// Enables computing avg crit vs avg normal hit.
    pub crit_total: u64,
    pub effective: u64,
    pub overheal: u64,
    /// True for abilities that came from the player's pet, not the player
    /// directly.  Used by the detail view to visually group pet abilities.
    pub is_pet: bool,
}

// ── Stat Accumulation Helpers ───────────────────────────────────────────────

impl PlayerStats {
    /// Accumulate a damage event into this player's stats.
    pub fn accumulate_damage(&mut self, spell: &str, amount: u64, is_crit: bool) {
        self.damage += amount;
        let ab = self.abilities.entry(spell.to_string()).or_default();
        ab.total += amount;
        ab.hits += 1;
        if is_crit {
            ab.crits += 1;
            ab.crit_total += amount;
        }
    }

    /// Accumulate damage taken into this player's stats, including the
    /// per-source per-ability mitigation breakdown.
    #[allow(clippy::too_many_arguments)] // mirrors the LogEntry::Damage fields
    pub fn accumulate_damage_taken(
        &mut self,
        source: &str,
        spell: &str,
        amount: u64,
        absorbed: u64,
        resisted: u64,
        blocked: u64,
        is_crit: bool,
        is_crushing: bool,
        is_glancing: bool,
        raw_amount: Option<u64>,
        is_fully_resisted: bool,
        is_fully_absorbed: bool,
        is_fully_blocked: bool,
    ) {
        self.damage_taken += amount;
        let dt_ab = self
            .damage_taken_breakdown
            .entry(source.to_string())
            .or_default()
            .entry(spell.to_string())
            .or_default();
        dt_ab.total += amount;
        dt_ab.hits += 1;
        dt_ab.absorbed += absorbed;
        dt_ab.resisted += resisted;
        dt_ab.blocked += blocked;
        let explicit_total = amount
            .saturating_add(absorbed)
            .saturating_add(resisted)
            .saturating_add(blocked);
        let armor_mit = raw_amount.map_or(0, |raw| raw.saturating_sub(explicit_total));
        dt_ab.armor_mitigated += armor_mit;
        if blocked > 0 && amount > 0 {
            dt_ab.blocked_hits += 1;
        }
        if is_crit {
            dt_ab.crits += 1;
            dt_ab.crit_total += amount;
        }
        if is_crushing {
            dt_ab.crushing_hits += 1;
        }
        if is_glancing {
            dt_ab.glancing_hits += 1;
        }
        if is_fully_resisted || is_fully_absorbed || is_fully_blocked {
            dt_ab.full_mit_hits += 1;
        }
        if is_fully_resisted {
            self.avoidance.full_resists += 1;
        }
        if is_fully_absorbed {
            self.avoidance.full_absorbs += 1;
        }
        if is_fully_blocked {
            self.avoidance.full_blocks += 1;
        }
    }

    /// Accumulate a healing event into this player's stats.
    pub fn accumulate_healing(
        &mut self,
        spell: &str,
        amount: u64,
        effective: u64,
        overheal: u64,
        is_crit: bool,
    ) {
        self.healing += amount;
        self.effective_healing += effective;
        self.overhealing += overheal;
        let ab = self.healing_abilities.entry(spell.to_string()).or_default();
        ab.total += amount;
        ab.effective += effective;
        ab.overheal += overheal;
        ab.hits += 1;
        if is_crit {
            ab.crits += 1;
            ab.crit_total += amount;
        }
    }

    /// Accumulate healing received into this player's stats, grouped by healer and spell.
    pub fn accumulate_healing_taken(
        &mut self,
        source: &str,
        spell: &str,
        amount: u64,
        effective: u64,
        overheal: u64,
        is_crit: bool,
    ) {
        self.healing_taken += amount;
        self.effective_healing_taken += effective;
        self.overhealing_taken += overheal;
        let ab = self
            .healing_taken_breakdown
            .entry(source.to_string())
            .or_default()
            .entry(spell.to_string())
            .or_default();
        ab.total += amount;
        ab.effective += effective;
        ab.overheal += overheal;
        ab.hits += 1;
        if is_crit {
            ab.crits += 1;
            ab.crit_total += amount;
        }
    }

    /// Accumulate a single avoidance outcome into this player's stats.
    pub fn accumulate_avoidance(&mut self, kind: AvoidanceKind) {
        self.avoidance.record(kind);
    }

    /// Compute aggregated mitigation and attack-table metrics from
    /// `damage_taken_breakdown` and `avoidance`.
    #[allow(clippy::cast_precision_loss)] // damage/swing counts fit cleanly in f64 for percentage display
    pub fn mitigation_summary(&self) -> MitigationSummary {
        let mut armor_mitigated = 0u64;
        let mut blocked = 0u64;
        let mut absorbed = 0u64;
        let mut resisted = 0u64;
        let mut total_hits = 0u64;
        let mut full_mit_hits = 0u64;
        let mut crits = 0u64;
        let mut crushing_hits = 0u64;
        let mut partial_blocks = 0u64;

        for abilities in self.damage_taken_breakdown.values() {
            for ab in abilities.values() {
                armor_mitigated += ab.armor_mitigated;
                blocked += ab.blocked;
                absorbed += ab.absorbed;
                resisted += ab.resisted;
                total_hits += ab.hits;
                full_mit_hits += ab.full_mit_hits;
                crits += ab.crits;
                crushing_hits += ab.crushing_hits;
                partial_blocks += ab.blocked_hits;
            }
        }

        let damage_taken = self.damage_taken;
        let total_mitigated = armor_mitigated + blocked + absorbed + resisted;
        let total_incoming = damage_taken + total_mitigated;
        let mitigation_pct = if total_incoming == 0 {
            0.0
        } else {
            total_mitigated as f64 / total_incoming as f64 * 100.0
        };

        let landed_hits = total_hits.saturating_sub(full_mit_hits);
        let full_blocks = self.avoidance.full_blocks;
        let total_blocks = partial_blocks + full_blocks;
        let dodges = self.avoidance.dodges;
        let parries = self.avoidance.parries;
        let misses = self.avoidance.missed_by;
        let full_absorbs = self.avoidance.full_absorbs;
        let full_resists = self.avoidance.full_resists;
        let avoided = dodges + parries + misses;
        let total_swings = landed_hits + avoided + full_blocks + full_absorbs + full_resists;

        let pct_of_swings = |count: u64| {
            if total_swings == 0 {
                0.0
            } else {
                count as f64 / total_swings as f64 * 100.0
            }
        };

        MitigationSummary {
            damage_taken,
            armor_mitigated,
            blocked,
            absorbed,
            resisted,
            total_mitigated,
            total_incoming,
            mitigation_pct,
            landed_hits,
            crits,
            crushing_hits,
            partial_blocks,
            full_blocks,
            total_blocks,
            dodges,
            parries,
            misses,
            full_absorbs,
            full_resists,
            avoided,
            total_swings,
            avoidance_pct: pct_of_swings(avoided),
            block_pct: pct_of_swings(total_blocks),
            crit_pct: pct_of_swings(crits),
            crush_pct: pct_of_swings(crushing_hits),
        }
    }
}

/// Aggregated mitigation and attack-table metrics for a player.
#[derive(Debug, Clone, Default)]
pub struct MitigationSummary {
    pub damage_taken: u64,
    pub armor_mitigated: u64,
    pub blocked: u64,
    pub absorbed: u64,
    pub resisted: u64,
    pub total_mitigated: u64,
    pub total_incoming: u64,
    pub mitigation_pct: f64,
    pub landed_hits: u64,
    pub crits: u64,
    pub crushing_hits: u64,
    pub partial_blocks: u64,
    pub full_blocks: u64,
    pub total_blocks: u64,
    pub dodges: u64,
    pub parries: u64,
    pub misses: u64,
    pub full_absorbs: u64,
    pub full_resists: u64,
    pub avoided: u64,
    pub total_swings: u64,
    pub avoidance_pct: f64,
    pub block_pct: f64,
    pub crit_pct: f64,
    pub crush_pct: f64,
}

/// Per-ability breakdown of damage taken, including mitigation details.
///
/// Keyed by `(source, ability)` pairs in `PlayerStats::damage_taken_breakdown`,
/// this lets tanks compare exactly which abilities hit them and how much was
/// mitigated by absorbs, resists, and blocks.
#[derive(Debug, Clone, Default)]
pub struct DamageTakenAbilityStats {
    pub total: u64,
    pub hits: u64,
    pub crits: u64,
    /// Sum of damage amounts from critical strikes only.
    pub crit_total: u64,
    pub absorbed: u64,
    pub resisted: u64,
    pub blocked: u64,
    /// Hits where a partial block occurred (`blocked > 0 && amount > 0`).
    pub blocked_hits: u64,
    /// Pre-armor / percentage damage reduction (`raw_amount - (amount + absorbed + resisted + blocked)`),
    /// populated on modern CSV logs when `raw_amount` exceeds the sum of taken + explicit mitigation.
    pub armor_mitigated: u64,
    /// Damage entries that dealt 0 damage due to full resist/absorb/block.
    /// Subtracted from `hits` when computing total incoming swings so 0-damage
    /// full-mitigation lines are not double-counted with `AvoidanceStats::full_*`.
    pub full_mit_hits: u64,
    pub crushing_hits: u64,
    pub glancing_hits: u64,
}

#[derive(Debug, Clone, Default)]
pub struct AvoidanceStats {
    pub dodges: u64,
    pub parries: u64,
    pub blocks: u64,
    pub missed_by: u64,
    pub misses: u64,
    /// Attacks that dealt 0 damage due to full resist.
    pub full_resists: u64,
    /// Attacks that dealt 0 damage due to full absorb (e.g. Power Word: Shield).
    pub full_absorbs: u64,
    /// Attacks that dealt 0 damage due to full block.
    pub full_blocks: u64,
}

impl AvoidanceStats {
    /// Increment the counter matching an avoidance outcome.
    pub fn record(&mut self, kind: AvoidanceKind) {
        match kind {
            AvoidanceKind::Dodge => self.dodges += 1,
            AvoidanceKind::Parry => self.parries += 1,
            AvoidanceKind::Miss => self.missed_by += 1,
            AvoidanceKind::FullBlock => self.full_blocks += 1,
            AvoidanceKind::FullResist => self.full_resists += 1,
            AvoidanceKind::FullAbsorb => self.full_absorbs += 1,
            AvoidanceKind::OffensiveMiss => self.misses += 1,
        }
    }

    /// Total attacks avoided (dodges + parries + blocks + missed by attacker).
    ///
    /// Note: `misses` (player's own missed attacks) is excluded since it
    /// represents offensive misses, not defensive avoidance.
    pub fn total(&self) -> u64 {
        self.dodges + self.parries + self.blocks + self.missed_by
    }

    /// Total attacks fully mitigated (full resists + full absorbs + full blocks).
    pub fn total_full_mitigation(&self) -> u64 {
        self.full_resists + self.full_absorbs + self.full_blocks
    }
}

#[derive(Debug, Clone, Default)]
pub struct BuffStats {
    pub gains: u64,
    pub fades: u64,
    pub first_gain: Option<f64>,
    pub last_fade: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct LootEvent {
    pub timestamp: f64,
    pub player: String,
    pub item_name: String,
    #[allow(dead_code)] // Data model — stored for future item tooltip/link display
    pub item_id: u64,
    pub quality: ItemQuality,
    pub quantity: u64,
    pub boss: String,
    pub traded_to: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TradeEvent {
    pub timestamp: f64,
    pub from_player: String,
    pub item_name: String,
    pub to_player: String,
}

#[derive(Debug, Clone)]
pub struct DeathEvent {
    pub timestamp: f64,
    pub player: String,
    /// The killer's name (if known). None for environmental deaths or unknown.
    pub killer: Option<String>,
    /// The ability that dealt the killing blow (if known).
    pub killing_blow: Option<String>,
    /// Damage amount of the killing blow (for overkill analysis).
    pub damage_amount: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ResurrectEvent {
    pub timestamp: f64,
    pub caster: String,
    pub target: String,
    pub spell: String,
}

#[derive(Debug, Clone)]
pub struct DispelEvent {
    pub timestamp: f64,
    pub caster: String,
    pub target: String,
    pub spell: String,
}

#[derive(Debug, Clone)]
pub struct InterruptEvent {
    pub timestamp: f64,
    pub caster: String,
    pub target: String,
    pub spell: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayerEventType {
    Damage,
    Healing,
}

/// Item quality tier from `WoW` color codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ItemQuality {
    Poor,
    Common,
    Uncommon,
    Rare,
    Epic,
    Legendary,
}

impl ItemQuality {
    /// Parse from the 6-char hex color code in `LOOT:` lines.
    pub fn from_color_code(code: &str) -> Self {
        match code {
            "9d9d9d" => Self::Poor,
            "1eff00" => Self::Uncommon,
            "0070dd" => Self::Rare,
            "a335ee" => Self::Epic,
            "ff8000" => Self::Legendary,
            _ => Self::Common,
        }
    }

    /// Whether this quality is notable (green or above).
    pub fn is_notable(self) -> bool {
        self >= Self::Uncommon
    }
}

// ── Encounter Filter ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EncounterFilter {
    All,
    AllKills,
    AllWipes,
    AllTrash,
    Single(usize),
}

// ── Opener ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct OpenerSpell {
    pub spell: String,
    pub delay: f64,
    pub amount: u64,
    pub is_crit: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_approx(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-6,
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn test_log_entry_avoidance_accessors() {
        let entry = LogEntry::Avoidance {
            timestamp: 42.5,
            attacker: "Patchwerk".to_string(),
            defender: "Tank".to_string(),
            kind: AvoidanceKind::Parry,
        };
        assert_approx(entry.timestamp(), 42.5);
        assert_eq!(entry.source(), "Patchwerk");
        assert_eq!(entry.target(), Some("Tank"));
    }

    #[test]
    fn test_mitigation_summary_zero_input() {
        let stats = PlayerStats::default();
        let s = stats.mitigation_summary();
        assert_eq!(s.damage_taken, 0);
        assert_eq!(s.armor_mitigated, 0);
        assert_eq!(s.blocked, 0);
        assert_eq!(s.absorbed, 0);
        assert_eq!(s.resisted, 0);
        assert_eq!(s.total_mitigated, 0);
        assert_eq!(s.total_incoming, 0);
        assert_approx(s.mitigation_pct, 0.0);
        assert_eq!(s.landed_hits, 0);
        assert_eq!(s.crits, 0);
        assert_eq!(s.crushing_hits, 0);
        assert_eq!(s.partial_blocks, 0);
        assert_eq!(s.full_blocks, 0);
        assert_eq!(s.total_blocks, 0);
        assert_eq!(s.dodges, 0);
        assert_eq!(s.parries, 0);
        assert_eq!(s.misses, 0);
        assert_eq!(s.full_absorbs, 0);
        assert_eq!(s.full_resists, 0);
        assert_eq!(s.avoided, 0);
        assert_eq!(s.total_swings, 0);
        assert_approx(s.avoidance_pct, 0.0);
        assert_approx(s.block_pct, 0.0);
        assert_approx(s.crit_pct, 0.0);
        assert_approx(s.crush_pct, 0.0);
    }

    #[test]
    fn test_mitigation_summary_full_attack_table() {
        let mut stats = PlayerStats::default();

        // 1 normal hit
        stats.accumulate_damage_taken(
            "Boss", "Melee", 1000, 0, 0, 0, false, false, false, None, false, false, false,
        );
        // 1 partial block hit (amount > 0 && blocked > 0)
        stats.accumulate_damage_taken(
            "Boss", "Melee", 700, 100, 50, 150, false, false, false, None, false, false, false,
        );
        // 1 crit hit
        stats.accumulate_damage_taken(
            "Boss", "Melee", 1500, 0, 0, 0, true, false, false, None, false, false, false,
        );
        // 1 crushing hit
        stats.accumulate_damage_taken(
            "Boss", "Melee", 1500, 0, 0, 0, false, true, false, None, false, false, false,
        );
        // 1 standalone full block, 1 dodge, 1 parry, 1 enemy miss, 1 offensive miss
        stats.accumulate_avoidance(AvoidanceKind::FullBlock);
        stats.accumulate_avoidance(AvoidanceKind::Dodge);
        stats.accumulate_avoidance(AvoidanceKind::Parry);
        stats.accumulate_avoidance(AvoidanceKind::Miss);
        stats.accumulate_avoidance(AvoidanceKind::OffensiveMiss);
        // 1 standalone full resist + 1 vanilla 0-damage full absorb
        stats.accumulate_avoidance(AvoidanceKind::FullResist);
        stats.accumulate_damage_taken(
            "Boss", "Fireball", 0, 500, 0, 0, false, false, false, None, false, true, false,
        );

        let s = stats.mitigation_summary();
        assert_eq!(s.damage_taken, 4700);
        assert_eq!(s.blocked, 150);
        assert_eq!(s.absorbed, 600);
        assert_eq!(s.resisted, 50);
        assert_eq!(s.armor_mitigated, 0);
        assert_eq!(s.total_mitigated, 800);
        assert_eq!(s.total_incoming, 5500);
        assert_approx(s.mitigation_pct, 800.0 / 5500.0 * 100.0);

        // 5 damage entries - 1 full_mit_hit = 4 landed hits
        assert_eq!(s.landed_hits, 4);
        assert_eq!(s.crits, 1);
        assert_eq!(s.crushing_hits, 1);
        assert_eq!(s.partial_blocks, 1);
        assert_eq!(s.full_blocks, 1);
        assert_eq!(s.total_blocks, 2);
        assert_eq!(s.dodges, 1);
        assert_eq!(s.parries, 1);
        assert_eq!(s.misses, 1); // offensive miss excluded
        assert_eq!(s.avoided, 3);
        assert_eq!(s.full_absorbs, 1);
        assert_eq!(s.full_resists, 1);
        // 4 landed + 3 avoided + 1 full_block + 1 full_absorb + 1 full_resist = 10
        assert_eq!(s.total_swings, 10);
        assert_approx(s.avoidance_pct, 30.0);
        assert_approx(s.block_pct, 20.0);
        assert_approx(s.crit_pct, 10.0);
        assert_approx(s.crush_pct, 10.0);
    }

    #[test]
    fn test_mitigation_summary_no_double_count_full_mit_damage_entries() {
        let mut stats = PlayerStats::default();
        // Vanilla 0-damage full absorb
        stats.accumulate_damage_taken(
            "Boss", "Shadow", 0, 500, 0, 0, false, false, false, None, false, true, false,
        );
        // Vanilla 0-damage full resist
        stats.accumulate_damage_taken(
            "Boss", "Fire", 0, 0, 400, 0, false, false, false, None, true, false, false,
        );
        // Vanilla 0-damage full block (blocked > 0 && amount == 0 => NOT partial block)
        stats.accumulate_damage_taken(
            "Boss", "Melee", 0, 0, 0, 300, false, false, false, None, false, false, true,
        );
        // Modern standalone full absorb
        stats.accumulate_avoidance(AvoidanceKind::FullAbsorb);

        let s = stats.mitigation_summary();
        assert_eq!(s.landed_hits, 0);
        assert_eq!(s.partial_blocks, 0);
        assert_eq!(s.full_blocks, 1);
        assert_eq!(s.total_blocks, 1);
        assert_eq!(s.full_absorbs, 2);
        assert_eq!(s.full_resists, 1);
        assert_eq!(s.total_swings, 4);
        assert_eq!(s.total_mitigated, 1200);
        assert_eq!(s.total_incoming, 1200);
        assert_approx(s.mitigation_pct, 100.0);
    }

    #[test]
    fn test_armor_mitigated_and_underflow_guard() {
        let mut stats = PlayerStats::default();
        // raw 1000 - (500 + 100 + 50 + 50) = 300 armor mitigation
        stats.accumulate_damage_taken(
            "Boss",
            "Melee",
            500,
            100,
            50,
            50,
            false,
            false,
            false,
            Some(1000),
            false,
            false,
            false,
        );
        // raw < sum must saturate to 0 without underflowing
        stats.accumulate_damage_taken(
            "Boss",
            "Melee",
            500,
            100,
            50,
            50,
            false,
            false,
            false,
            Some(600),
            false,
            false,
            false,
        );
        // explicit sum overflow guard (use fresh PlayerStats so damage_taken doesn't overflow)
        let mut overflow_stats = PlayerStats::default();
        overflow_stats.accumulate_damage_taken(
            "Boss",
            "Overflow",
            u64::MAX,
            10,
            0,
            0,
            false,
            false,
            false,
            Some(100),
            false,
            false,
            false,
        );

        let melee = &stats.damage_taken_breakdown["Boss"]["Melee"];
        assert_eq!(melee.armor_mitigated, 300);
        let overflow = &overflow_stats.damage_taken_breakdown["Boss"]["Overflow"];
        assert_eq!(overflow.armor_mitigated, 0);
    }

    #[test]
    fn test_accumulate_healing_taken() {
        let mut stats = PlayerStats::default();
        stats.accumulate_healing_taken("Priest", "Flash Heal", 800, 600, 200, false);
        stats.accumulate_healing_taken("Priest", "Flash Heal", 1200, 900, 300, true);
        assert_eq!(stats.healing_taken, 2000);
        assert_eq!(stats.effective_healing_taken, 1500);
        assert_eq!(stats.overhealing_taken, 500);
        let fh = &stats.healing_taken_breakdown["Priest"]["Flash Heal"];
        assert_eq!(fh.total, 2000);
        assert_eq!(fh.effective, 1500);
        assert_eq!(fh.overheal, 500);
        assert_eq!(fh.hits, 2);
        assert_eq!(fh.crits, 1);
        assert_eq!(fh.crit_total, 1200);
    }
}
