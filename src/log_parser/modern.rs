//! Parser for modern client (`COMBAT_LOG_VERSION`) CSV logs, e.g. `WoW` Forever.
//!
//! Maps each CSV event onto the same recording helpers the vanilla text
//! parser uses, so `LogData` (and the whole viewer) is format-agnostic.
//! Field layout reference: <https://warcraft.wiki.gg/wiki/COMBAT_LOG_EVENT>,
//! plus one Forever quirk: damage and heal suffixes carry an extra
//! base-amount field right after `amount`.

use std::collections::HashMap;

use crate::consumable_data::{classify, classify_buff};
use crate::forever_data::{ItemKind, class_for_spell_id, consumable_kind};
use crate::log_data::{
    AvoidanceKind, Combatant, ConsumableCategory, ConsumableUse, DispelEvent, GearSlot,
    InterruptEvent, LogData, LogEntry, ResurrectEvent,
};
use crate::parser::modern::{
    ENCOUNTER_IDLE_SECS, FIGHT_GAP_SECS, NULL_GUID, T_PET_OR_GUARDIAN, T_PLAYER, display_name,
    flags, is_affiliated, is_combat_event, is_unit_event, split_csv, split_line,
};

use super::ParseState;
use super::combat::{
    detect_boss_from_combat, end_combat, handle_unit_died, has_known_boss, start_combat,
};
use super::damage::{DamageEvent, record_damage};
use super::healing::add_healing;
use super::helpers::ensure_stats;
use super::post_process::post_process;
use super::track_encounter_active;

/// Suffixes that carry the 19-field advanced unit block before their own fields.
const ADVANCED_SUFFIXES: &[&str] = &[
    "DAMAGE",
    "DAMAGE_LANDED",
    "HEAL",
    "CAST_SUCCESS",
    "ENERGIZE",
    "DRAIN",
    "LEECH",
];
const ADVANCED_LEN: usize = 19;
const HOSTILE: u32 = 0x40;
/// Player or player-owned pet/guardian.
const CONTROL_PLAYER: u32 = 0x100;

/// Per-log identity state: GUIDs → display names and pet → owner links.
#[derive(Default)]
struct Units {
    /// Player GUID → display name.
    names: HashMap<String, String>,
    /// Pet/guardian GUID → owner player GUID.
    pet_owner: HashMap<String, String>,
}

impl Units {
    /// Name a unit's actions are credited to, and whether it acted as a pet.
    fn actor(&self, guid: &str, name: &str) -> (String, bool) {
        if let Some(owner) = self.pet_owner.get(guid)
            && let Some(owner_name) = self.names.get(owner)
        {
            return (owner_name.clone(), true);
        }
        (display_name(guid, name), false)
    }
}

fn is_guid(s: &str) -> bool {
    s == NULL_GUID || (s.contains('-') && s.starts_with(|c: char| c.is_ascii_alphabetic()))
}

fn num(s: &str) -> u64 {
    s.parse::<i64>().map_or(0, |v| v.max(0).unsigned_abs())
}

fn school_name(mask: &str) -> Option<&'static str> {
    match mask {
        "1" => Some("Physical"),
        "2" => Some("Holy"),
        "4" => Some("Fire"),
        "8" => Some("Nature"),
        "16" => Some("Frost"),
        "32" => Some("Shadow"),
        "64" => Some("Arcane"),
        _ => None,
    }
}

/// Split an event name into (spell-prefix length, suffix).
fn split_event(ev: &str) -> Option<(usize, &str)> {
    if let Some(s) = ev.strip_prefix("SWING_") {
        return Some((0, s));
    }
    if let Some(s) = ev.strip_prefix("ENVIRONMENTAL_") {
        return Some((0, s)); // its type field comes after the advanced block
    }
    for p in ["SPELL_PERIODIC_", "SPELL_BUILDING_", "SPELL_", "RANGE_"] {
        if let Some(s) = ev.strip_prefix(p) {
            return Some((3, s));
        }
    }
    match ev {
        "DAMAGE_SHIELD" | "DAMAGE_SPLIT" => Some((3, "DAMAGE")),
        "DAMAGE_SHIELD_MISSED" => Some((3, "MISSED")),
        _ => None,
    }
}

/// Gear and average item level from a `COMBATANT_INFO` line.
///
/// After the stat block come `[talents]`, `(pvp)`, `[gear]`, `[auras]`;
/// each gear entry is `(itemID,itemLevel,(enchants),(bonuses),(gems))`.
fn combatant_gear(f: &[&str]) -> Option<(Vec<Option<GearSlot>>, Option<u32>)> {
    let t = (22..f.len().saturating_sub(2)).find(|&k| {
        f[k].starts_with('[') && f[k + 1].starts_with('(') && f[k + 2].starts_with('[')
    })?;
    let list = f[t + 2].strip_prefix('[')?.strip_suffix(']')?;
    let mut gear = Vec::new();
    let mut ilvls = Vec::new();
    for (slot, entry) in split_csv(list).into_iter().enumerate() {
        let inner = entry.strip_prefix('(').and_then(|e| e.strip_suffix(')'));
        let fields = inner.map(split_csv).unwrap_or_default();
        let item_id: u32 = fields.first().and_then(|v| v.parse().ok()).unwrap_or(0);
        if item_id == 0 {
            gear.push(None);
            continue;
        }
        let ilvl: u32 = fields.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        // Shirt (slot 3) and tabard (slot 18) carry no stats; keep them out of the average.
        if ilvl > 0 && slot != 3 && slot != 18 {
            ilvls.push(ilvl);
        }
        let enchant_id = fields
            .get(2)
            .and_then(|e| e.trim_matches(['(', ')']).split(',').next())
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        gear.push(Some(GearSlot {
            item_id,
            enchant_id,
            suffix_id: 0,
            raw: entry.to_string(),
        }));
    }
    #[allow(clippy::cast_possible_truncation)] // at most 19 slots
    let avg = (!ilvls.is_empty()).then(|| ilvls.iter().sum::<u32>() / ilvls.len() as u32);
    Some((gear, avg))
}

/// Consumable category for a spell a player cast, or `None` for class
/// spells. A cast counts when the client marks it as an item spell, or when
/// its name is a listed consumable (`classify` answers `Other` for any
/// unknown name, so that alone is not enough).
fn consumable_category(spell_id: u32, spell: &str) -> Option<ConsumableCategory> {
    let by_name = classify(spell).filter(|c| *c != ConsumableCategory::Other);
    let kind = consumable_kind(spell_id);
    if by_name.is_some() {
        return by_name;
    }
    let kind = kind?;
    classify_buff(spell).or(Some(match kind {
        ItemKind::Potion => ConsumableCategory::Potion,
        ItemKind::FlaskOrElixir if spell.starts_with("Flask") => ConsumableCategory::Flask,
        ItemKind::FlaskOrElixir => ConsumableCategory::Elixir,
        ItemKind::Food => ConsumableCategory::Food,
    }))
}

/// Record a consumable use, once: an item can log both a cast and the
/// self-buff it grants.
fn push_consumable(
    data: &mut LogData,
    ts: f64,
    player: &str,
    spell: &str,
    category: ConsumableCategory,
) {
    let duplicate = data
        .consumables
        .iter()
        .rev()
        .take(8)
        .any(|c| c.player == player && c.consumable == spell && ts - c.timestamp < 2.0);
    if !duplicate {
        data.consumables.push(ConsumableUse {
            timestamp: ts,
            player: player.to_string(),
            consumable: spell.to_string(),
            category,
        });
    }
}

/// Parse a modern CSV session into `LogData`.
#[allow(clippy::too_many_lines)] // one linear event dispatch
pub(super) fn parse_log(lines: &[String]) -> LogData {
    let mut data = LogData {
        modern: true,
        ..LogData::default()
    };
    let mut state = ParseState::default();
    let mut units = Units::default();
    let mut last_combat: Option<f64> = None;
    // Open ENCOUNTER_STARTs; ZF's Nekrum + Sezz'ziz overlap (START, START, END, END).
    let mut open_encounters = 0u32;
    // Player GUID → gear from COMBATANT_INFO (the line has no name; resolved at the end).
    let mut gear_by_guid: HashMap<String, (Vec<Option<GearSlot>>, Option<u32>)> = HashMap::new();

    for line in lines {
        let Some((ts, f)) = split_line(line.trim()) else {
            continue;
        };
        if data.start_time.is_none() {
            data.start_time = Some(ts);
        }
        data.end_time = Some(ts);

        // Close a fight once group-vs-NPC combat has been quiet long enough.
        // Logged encounters get longer (phase lulls), and still close when
        // ENCOUNTER_END never arrives (seen on Forever Onyxia wipes).
        let idle_limit = if open_encounters > 0 {
            ENCOUNTER_IDLE_SECS
        } else {
            FIGHT_GAP_SECS
        };
        if state.in_combat
            && f[0] != "ENCOUNTER_END"
            && let Some(last) = last_combat
            && ts - last > idle_limit
        {
            end_combat(last, &mut data, &mut state);
            open_encounters = 0;
        }

        match f[0] {
            "ZONE_CHANGE" if f.len() >= 3 => {
                // Raw names: the vanilla zone aliases are Turtle WoW specific.
                let zone = f[2].to_lowercase();
                data.zone_name.clone_from(&zone);
                state.current_zone = Some(zone);
                continue;
            }
            "ENCOUNTER_START" if f.len() >= 3 => {
                // Overlapping encounter: one fight, named for the first boss.
                if open_encounters > 0 && state.in_combat {
                    open_encounters += 1;
                    last_combat = Some(ts);
                    continue;
                }
                if state.in_combat {
                    end_combat(last_combat.unwrap_or(ts), &mut data, &mut state);
                }
                start_combat(ts, &mut state);
                state.current_boss = Some(f[2].to_string());
                state.log_encounter = true;
                open_encounters = 1;
                last_combat = Some(ts);
                continue;
            }
            "COMBATANT_INFO" if f.len() > 2 => {
                if let Some(gear) = combatant_gear(&f) {
                    gear_by_guid.insert(f[1].to_string(), gear);
                }
                continue;
            }
            "ENCOUNTER_END" if f.len() >= 6 => {
                open_encounters = open_encounters.saturating_sub(1);
                last_combat = Some(ts);
                if open_encounters > 0 {
                    continue;
                }
                state.current_boss_killed = f[5] == "1";
                end_combat(ts, &mut data, &mut state);
                continue;
            }
            _ => {}
        }
        if !is_unit_event(&f) {
            continue;
        }

        let (src, sname, sfl) = (f[1], f[2], flags(f[3]));
        let (dst, dname, dfl) = (f[5], f[6], flags(f[7]));
        for (guid, name, fl) in [(src, sname, sfl), (dst, dname, dfl)] {
            if fl & T_PLAYER != 0 && !units.names.contains_key(guid) {
                units
                    .names
                    .insert(guid.to_string(), display_name(guid, name));
            }
            if fl & T_PLAYER != 0 && is_affiliated(fl) {
                let display = &units.names[guid];
                if !data.all_combatants.contains_key(display) {
                    data.all_combatants.insert(
                        display.clone(),
                        Combatant {
                            guid: Some(guid.to_string()),
                            ..Combatant::default()
                        },
                    );
                }
            }
        }

        if is_combat_event(&f) {
            if !state.in_combat {
                start_combat(ts, &mut state);
            }
            last_combat = Some(ts);
        }

        let ev = f[0];
        if ev == "UNIT_DIED" {
            // Pets don't count; strangers' deaths in the open world don't either.
            let is_player = dfl & T_PLAYER != 0;
            if dfl & T_PET_OR_GUARDIAN == 0 && (!is_player || is_affiliated(dfl)) {
                handle_unit_died(
                    &display_name(dst, dname),
                    is_player,
                    ts,
                    &mut data,
                    &mut state,
                );
            }
            continue;
        }
        if ev == "SPELL_SUMMON" {
            let owner = units
                .pet_owner
                .get(src)
                .map_or(src, String::as_str)
                .to_string();
            if let Some(owner_name) = units.names.get(&owner) {
                data.pet_owners
                    .insert(dname.to_string(), owner_name.clone());
            }
            units.pet_owner.insert(dst.to_string(), owner);
            continue;
        }

        let Some((plen, suffix)) = split_event(ev) else {
            continue;
        };
        let spell_name = if plen == 3 && f.len() >= 12 {
            f[10]
        } else {
            "Auto Attack"
        };
        let mut i = 9 + plen;
        // HP of the unit the advanced block describes, when that unit is the target.
        let mut target_hp = None;
        if ADVANCED_SUFFIXES.contains(&suffix) && f.len() >= i + ADVANCED_LEN && is_guid(f[i]) {
            if f[i] == dst {
                target_hp = Some((num(f[i + 2]), num(f[i + 3])));
            }
            // A pet's advanced block names its owner.
            if sfl & T_PET_OR_GUARDIAN != 0 && f[i] == src && f[i + 1] != NULL_GUID {
                units
                    .pet_owner
                    .entry(src.to_string())
                    .or_insert_with(|| f[i + 1].to_string());
            }
            i += ADVANCED_LEN;
        }
        let env_spell;
        let spell_name = if ev.starts_with("ENVIRONMENTAL_") && f.len() > i {
            env_spell = crate::raid_data::format_zone_name(&f[i].to_lowercase());
            i += 1;
            env_spell.as_str()
        } else {
            spell_name
        };
        let rest = &f[i..];
        // Duels and other player-vs-player hostility aren't PvE meter data.
        let pvp =
            sfl & CONTROL_PLAYER != 0 && dfl & CONTROL_PLAYER != 0 && (sfl | dfl) & HOSTILE != 0;

        match suffix {
            "DAMAGE" if rest.len() >= 10 && !pvp => {
                let (source, is_pet) = if ev.starts_with("ENVIRONMENTAL_") {
                    ("Environment".to_string(), false)
                } else {
                    units.actor(src, sname)
                };
                let target = units.actor(dst, dname).0;
                let spell = if ev.starts_with("SPELL_PERIODIC_") {
                    format!("{spell_name} (dot)")
                } else {
                    spell_name.to_string()
                };
                let amount = num(rest[0]);
                let raw_amount = Some(num(rest[1]));
                let (resisted, blocked, absorbed) = (num(rest[4]), num(rest[5]), num(rest[6]));
                record_damage(
                    &mut data,
                    &mut state.health_deficit,
                    &mut state.last_damage,
                    DamageEvent {
                        timestamp: ts,
                        source: &source,
                        target: &target,
                        spell: &spell,
                        amount,
                        raw_amount,
                        absorbed,
                        resisted,
                        blocked,
                        is_crit: rest[7] == "1",
                        is_glancing: rest[8] == "1",
                        is_crushing: rest[9] == "1",
                        school: school_name(rest[3]),
                        is_pet_spell: is_pet,
                        is_fully_resisted: amount == 0 && resisted > 0,
                        is_fully_absorbed: amount == 0 && absorbed > 0,
                        is_fully_blocked: amount == 0 && blocked > 0,
                        target_hp,
                    },
                );
                if state.in_combat
                    && !state.log_encounter
                    && !has_known_boss(state.current_boss.as_deref())
                {
                    detect_boss_from_combat("", &data, &mut state);
                }
                track_encounter_active(&data, &mut state);
            }
            "HEAL" if rest.len() >= 5 => {
                let source = units.actor(src, sname).0;
                let target = units.actor(dst, dname).0;
                let spell = if ev.starts_with("SPELL_PERIODIC_") {
                    format!("{spell_name} (hot)")
                } else {
                    spell_name.to_string()
                };
                let amount = num(rest[0]);
                let overheal = num(rest[2]).min(amount);
                let effective_heal = amount - overheal;
                let is_crit = rest[4] == "1";
                if data.all_combatants.contains_key(&target) {
                    add_healing(
                        &mut data,
                        &source,
                        &spell,
                        amount,
                        effective_heal,
                        overheal,
                        is_crit,
                    );
                    ensure_stats(&mut data, &target).accumulate_healing_taken(
                        &source,
                        &spell,
                        amount,
                        effective_heal,
                        overheal,
                        is_crit,
                    );
                }
                data.entries.push(LogEntry::Healing {
                    timestamp: ts,
                    source,
                    target,
                    spell,
                    amount,
                    effective_heal,
                    overheal,
                    is_crit,
                    target_hp,
                });
                track_encounter_active(&data, &mut state);
            }
            "MISSED" if !rest.is_empty() && !pvp => {
                let attacker = units.actor(src, sname).0;
                let defender = units.actor(dst, dname).0;
                let def_known = data.all_combatants.contains_key(&defender);
                let att_known = data.all_combatants.contains_key(&attacker);
                let outcome = if def_known {
                    let kind = match rest[0] {
                        "DODGE" => Some(AvoidanceKind::Dodge),
                        "PARRY" => Some(AvoidanceKind::Parry),
                        "BLOCK" => Some(AvoidanceKind::FullBlock),
                        "RESIST" => Some(AvoidanceKind::FullResist),
                        "ABSORB" => Some(AvoidanceKind::FullAbsorb),
                        "MISS" if !att_known => Some(AvoidanceKind::Miss),
                        _ => None,
                    };
                    kind.map(|k| (defender.clone(), k))
                } else if att_known && rest[0] == "MISS" {
                    Some((attacker.clone(), AvoidanceKind::OffensiveMiss))
                } else {
                    None
                };
                if let Some((player, kind)) = outcome {
                    data.avoidance
                        .entry(player.clone())
                        .or_default()
                        .record(kind);
                    ensure_stats(&mut data, &player).accumulate_avoidance(kind);
                    data.entries.push(LogEntry::Avoidance {
                        timestamp: ts,
                        attacker,
                        defender,
                        kind,
                    });
                }
            }
            "AURA_APPLIED" | "AURA_APPLIED_DOSE" | "AURA_REMOVED" => {
                let player = units.actor(dst, dname).0;
                if dfl & T_PLAYER == 0 || !data.all_combatants.contains_key(&player) {
                    continue;
                }
                // Elixirs, flasks and food only show up as the self-buff they grant.
                if suffix == "AURA_APPLIED"
                    && src == dst
                    && let Some(category) = f[9]
                        .parse()
                        .ok()
                        .and_then(|id| consumable_category(id, spell_name))
                {
                    push_consumable(&mut data, ts, &player, spell_name, category);
                }
                let stats = data
                    .buffs
                    .entry(player.clone())
                    .or_default()
                    .entry(spell_name.to_string())
                    .or_default();
                if suffix == "AURA_REMOVED" {
                    stats.fades += 1;
                    stats.last_fade = Some(ts);
                    data.entries.push(LogEntry::AuraFade {
                        timestamp: ts,
                        player,
                        aura: spell_name.to_string(),
                    });
                } else {
                    stats.gains += 1;
                    stats.first_gain.get_or_insert(ts);
                    let stacks = rest.get(1).and_then(|s| s.parse().ok()).unwrap_or(1);
                    data.entries.push(LogEntry::AuraGain {
                        timestamp: ts,
                        player,
                        aura: spell_name.to_string(),
                        stacks,
                    });
                }
            }
            "CAST_SUCCESS" | "CAST_START" => {
                let spell_id: u32 = f[9].parse().unwrap_or(0);
                // Instant items (potions) only show up as a cast.
                if suffix == "CAST_SUCCESS"
                    && sfl & T_PLAYER != 0
                    && let Some(player) = units.names.get(src)
                    && data.all_combatants.contains_key(player)
                    && let Some(category) = consumable_category(spell_id, spell_name)
                {
                    let player = player.clone();
                    push_consumable(&mut data, ts, &player, spell_name, category);
                }
                if let Some(class) = class_for_spell_id(spell_id)
                    && let Some(c) = units
                        .names
                        .get(src)
                        .and_then(|n| data.all_combatants.get_mut(n))
                    && c.class.is_empty()
                {
                    c.class = class.to_string();
                }
            }
            // Shield absorbs credited to the shield's caster as healing. The
            // absorber block sits 10 fields from the end in both layouts
            // (19 fields for melee, 22 when the absorbed hit was a spell).
            "ABSORBED" if f.len() >= 19 && !pvp => {
                let a = f.len() - 10;
                let caster = units.actor(f[a], f[a + 1]).0;
                let target = units.actor(dst, dname).0;
                let spell = f[a + 5].to_string();
                let amount = num(f[a + 7]);
                if amount == 0 {
                    continue;
                }
                if data.all_combatants.contains_key(&target) {
                    add_healing(&mut data, &caster, &spell, amount, amount, 0, false);
                    ensure_stats(&mut data, &target)
                        .accumulate_healing_taken(&caster, &spell, amount, amount, 0, false);
                }
                data.entries.push(LogEntry::Healing {
                    timestamp: ts,
                    source: caster,
                    target,
                    spell,
                    amount,
                    effective_heal: amount,
                    overheal: 0,
                    is_crit: false,
                    target_hp: None,
                });
            }
            "DISPEL" | "STOLEN" | "INTERRUPT" if rest.len() >= 2 => {
                let caster = units.actor(src, sname).0;
                let target = units.actor(dst, dname).0;
                // The removed aura / interrupted spell, like the vanilla parser's `spell`.
                let spell = rest[1].to_string();
                if suffix == "INTERRUPT" {
                    if !data.all_combatants.contains_key(&caster) {
                        continue;
                    }
                    data.interrupts.push(InterruptEvent {
                        timestamp: ts,
                        caster: caster.clone(),
                        target: target.clone(),
                        spell: spell.clone(),
                    });
                    data.entries.push(LogEntry::Interrupt {
                        timestamp: ts,
                        caster,
                        target,
                        spell,
                    });
                } else {
                    data.dispels.push(DispelEvent {
                        timestamp: ts,
                        caster: caster.clone(),
                        target: target.clone(),
                        spell: spell.clone(),
                    });
                    data.entries.push(LogEntry::Dispel {
                        timestamp: ts,
                        caster,
                        target,
                        spell,
                    });
                }
            }
            "RESURRECT" => {
                let caster = units.actor(src, sname).0;
                let target = units.actor(dst, dname).0;
                data.resurrects.push(ResurrectEvent {
                    timestamp: ts,
                    caster: caster.clone(),
                    target: target.clone(),
                    spell: spell_name.to_string(),
                });
                data.entries.push(LogEntry::Resurrect {
                    timestamp: ts,
                    caster,
                    target,
                    spell: spell_name.to_string(),
                });
            }
            // DAMAGE_LANDED repeats SWING_DAMAGE from the target's side: not new
            // damage, but its advanced block has the target's HP the melee line lacks.
            "DAMAGE_LANDED" => {
                if let Some(hp) = target_hp
                    && let Some(LogEntry::Damage {
                        timestamp,
                        target,
                        target_hp: slot @ None,
                        ..
                    }) = data.entries.last_mut()
                    && (*timestamp - ts).abs() < 0.001
                    && *target == units.actor(dst, dname).0
                {
                    *slot = Some(hp);
                }
            }
            _ => {}
        }
    }

    if state.in_combat {
        end_combat(last_combat.unwrap_or(0.0), &mut data, &mut state);
    }
    for (guid, (gear, item_level)) in gear_by_guid {
        if let Some(c) = units
            .names
            .get(&guid)
            .and_then(|n| data.all_combatants.get_mut(n))
        {
            c.gear = gear;
            c.item_level = item_level;
        }
    }
    post_process(&mut data);
    data
}

#[cfg(test)]
mod tests {
    use crate::log_data::{AvoidanceKind, ConsumableCategory, LogEntry};
    use crate::log_parser::parse_log;

    const ME: &str = r#"Player-1-0000000A,"Brother-Hymns-Normal-US",0x511,0x80000000"#;
    const MATE: &str = r#"Player-1-0000000B,"Tank-Guy-Normal-US",0x512,0x80000000"#;
    const MOB: &str = r#"Creature-0-1-1-1-100-000000000C,"Black Broodling",0xa48,0x80000000"#;
    const PET: &str = r#"Pet-0-1-1-1-200-000000000D,"Ember",0x1112,0x80000000"#;
    const ADV: &str = "Creature-0-1-1-1-100-000000000C,0000000000000000,100,200,0,0,0,0,0,0,1,0,0,0,1.0,2.0,1444,0.0,40";
    const ADV_ME: &str =
        "Player-1-0000000A,0000000000000000,1000,2000,0,0,0,0,0,0,0,100,100,0,1.0,2.0,1444,0.0,40";

    fn line(t: &str, body: &str) -> String {
        format!("12/12/2026 08:{t}.000-5  {body}")
    }

    fn sample() -> Vec<String> {
        vec![
            line(
                "20:00",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,0,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            line("20:00", r#"ZONE_CHANGE,1,"Feralas",0"#),
            line(
                "20:01",
                &format!(r#"SPELL_CAST_SUCCESS,{ME},{MOB},589,"Shadow Word: Pain",0x20,{ADV_ME}"#),
            ),
            line(
                "20:01",
                &format!(r#"SPELL_SUMMON,{MATE},{PET},883,"Call Pet",0x1"#),
            ),
            // melee + its target-side duplicate: must count once
            line(
                "20:02",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},100,120,-1,1,0,0,0,1,nil,nil"),
            ),
            line(
                "20:02",
                &format!("SWING_DAMAGE_LANDED,{MATE},{MOB},{ADV},100,120,-1,1,0,0,0,1,nil,nil"),
            ),
            line(
                "20:03",
                &format!("SWING_DAMAGE,{PET},{MOB},{ADV},50,50,-1,1,0,0,0,nil,nil,nil"),
            ),
            line(
                "20:04",
                &format!(
                    r#"SPELL_PERIODIC_DAMAGE,{ME},{MOB},589,"Shadow Word: Pain",0x20,{ADV},30,30,-1,32,0,0,5,nil,nil,nil"#
                ),
            ),
            line(
                "20:05",
                &format!("SWING_DAMAGE,{MOB},{MATE},{ADV},400,400,-1,1,0,0,0,nil,nil,nil"),
            ),
            // heal with 150 overheal straight from the log
            line(
                "20:06",
                &format!(
                    r#"SPELL_HEAL,{ME},{MATE},2060,"Greater Heal",0x2,{ADV_ME},500,500,150,0,1"#
                ),
            ),
            line("20:07", &format!("SWING_MISSED,{MOB},{MATE},DODGE,nil")),
            line(
                "20:08",
                &format!(
                    r#"SPELL_DISPEL,{ME},{MATE},988,"Dispel Magic",0x2,6131,"Frost Nova",16,DEBUFF"#
                ),
            ),
            line(
                "20:09",
                &format!(r#"SPELL_AURA_APPLIED,{ME},{MATE},1243,"Power Word: Fortitude",0x2,BUFF"#),
            ),
            line(
                "20:12",
                r#"UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,Creature-0-1-1-1-100-000000000C,"Black Broodling",0xa48,0x80000000,0"#,
            ),
            // duel: hostile player damage is not PvE data
            line(
                "20:30",
                r#"SPELL_DAMAGE,Player-1-0000000E,"Duel-Er-Normal-US",0x10548,0x80000000,Player-1-0000000A,"Brother-Hymns-Normal-US",0x511,0x80000000,116,"Frostbolt",0x10,Player-1-0000000A,0000000000000000,1,2,0,0,0,0,0,0,0,1,1,0,1.0,2.0,1444,0.0,40,999,999,-1,16,0,0,0,nil,nil,nil"#,
            ),
            // logged boss encounter, kill
            line(
                "40:00",
                r#"ENCOUNTER_START,610,"Razorgore the Untamed",9,40"#,
            ),
            line(
                "40:10",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil"),
            ),
            line(
                "40:20",
                r#"UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,Player-1-0000000A,"Brother-Hymns-Normal-US",0x511,0x80000000,0"#,
            ),
            line(
                "41:00",
                r#"ENCOUNTER_END,610,"Razorgore the Untamed",9,40,1"#,
            ),
        ]
    }

    #[test]
    fn parses_modern_log_into_log_data() {
        let data = parse_log(&sample());

        let me = &data.player_stats["Brother Hymns"];
        let mate = &data.player_stats["Tank Guy"];
        assert_eq!(
            mate.damage,
            100 + 50 + 10,
            "LANDED skipped, pet credited to owner"
        );
        assert_eq!(mate.pet_damage, 50);
        assert!(mate.abilities["Auto Attack"].crits >= 1);
        assert_eq!(me.damage, 30);
        assert!(me.abilities.contains_key("Shadow Word: Pain (dot)"));
        assert_eq!(me.damage_taken, 0, "duel damage ignored");
        assert_eq!(
            (me.healing, me.effective_healing, me.overhealing),
            (500, 350, 150)
        );
        assert_eq!(mate.damage_taken, 400);

        assert_eq!(data.combatants["Brother Hymns"].class, "PRIEST");
        assert_eq!(data.all_combatants.len(), 2, "duelist is not a combatant");
        assert_eq!(data.avoidance["Tank Guy"].dodges, 1);
        assert_eq!(data.dispels[0].spell, "Frost Nova");
        assert_eq!(data.buffs["Tank Guy"]["Power Word: Fortitude"].gains, 1);
        assert_eq!(data.pet_owners["Ember"], "Tank Guy");
        assert_eq!(data.zone_name, "feralas");

        assert_eq!(data.encounters.len(), 2);
        assert_eq!(data.encounters[0].name.as_deref(), Some("Black Broodling"));
        assert!(!data.encounters[0].is_boss);
        let boss = &data.encounters[1];
        assert_eq!(boss.name.as_deref(), Some("Razorgore the Untamed"));
        assert!(boss.is_boss && boss.is_kill);
        assert_eq!(data.deaths.len(), 1);
        assert_eq!(data.deaths[0].player, "Brother Hymns");
    }

    #[test]
    fn detects_modern_sessions() {
        let lines = sample();
        let sessions = crate::parser::detect_sessions(&lines);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].you_players, vec!["Brother Hymns".to_string()]);
        assert_eq!(sessions[0].start_year, Some(2026));
        assert!(sessions[0].combat_count >= 2);
        let (formatted, _) = crate::formatter::format_log(lines.clone());
        assert_eq!(formatted, lines, "formatter leaves modern lines untouched");
    }

    #[test]
    fn instance_zone_in_starts_one_dungeon_session() {
        let mut lines = sample();
        // Real zone-in order: two names for map 34, with the first pull in between.
        lines.extend([
            line("50:00", r#"ZONE_CHANGE,34,"Stormwind Stockade",1"#),
            line("50:01", &format!(r#"SPELL_CAST_SUCCESS,{ME},{MOB},589,"Shadow Word: Pain",0x20,{ADV_ME}"#)),
            line("50:02", r#"ZONE_CHANGE,34,"The Stockade",1"#),
            line("50:04", &format!(r#"SPELL_PERIODIC_DAMAGE,{ME},{MOB},589,"Shadow Word: Pain",0x20,{ADV},30,30,-1,32,0,0,0,nil,nil,nil"#)),
        ]);
        let sessions = crate::parser::detect_sessions(&lines);
        let dungeon = sessions.last().expect("dungeon session");
        assert_eq!(
            dungeon.name, "The Stockade",
            "no Turtle alias, merged zone-in"
        );
        assert!(dungeon.is_raid, "difficulty > 0 marks an instance");
        assert_eq!(dungeon.combat_count, 1);
        assert!(
            dungeon.duration_secs >= 3.0,
            "ends at the fight's last action"
        );
    }

    #[test]
    fn shield_absorbs_count_as_healing_in_both_layouts() {
        let mut lines = sample();
        lines.extend([
            // melee absorbed: 19 fields
            line("20:10", &format!(r#"SPELL_ABSORBED,{MOB},{MATE},{ME},17,"Power Word: Shield",0x2,120,400,nil"#)),
            // spell absorbed: 22 fields
            line("20:11", &format!(r#"SPELL_ABSORBED,{MOB},{MATE},13375,"Fireball",0x4,{ME},17,"Power Word: Shield",0x2,80,300,nil"#)),
        ]);
        let data = parse_log(&lines);
        let pws = &data.player_stats["Brother Hymns"].healing_abilities["Power Word: Shield"];
        assert_eq!((pws.total, pws.effective, pws.overheal), (200, 200, 0));
    }

    #[test]
    fn onyxia_zone_and_missing_encounter_end() {
        // UTC+1 log: timezone suffix without a sign.
        let l = |t: &str, body: &str| format!("12/10/2026 01:{t}.4222  {body}");
        let lines = vec![
            l(
                "00:00",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            l("00:00", r#"ZONE_CHANGE,249,"Onyxia's Lair",0"#),
            l("10:00", r#"ENCOUNTER_START,1084,"Onyxia",9,40,249"#),
            l(
                "10:01",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil"),
            ),
            l(
                "10:20",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil"),
            ),
            // wipe, no ENCOUNTER_END; later trash
            l(
                "15:00",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil"),
            ),
            l(
                "15:03",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil"),
            ),
        ];
        let data = parse_log(&lines);
        let boss = &data.encounters[0];
        assert_eq!(boss.name.as_deref(), Some("Onyxia"));
        assert!(boss.is_boss && !boss.is_kill);
        assert!(
            (boss.duration - 20.0).abs() < 0.01,
            "closed at the last action, not at EOF"
        );

        let sessions = crate::parser::detect_sessions(&lines);
        assert_eq!(sessions.len(), 1);
        assert!(sessions[0].is_raid, "difficulty 0 but a known instance map");
        assert_eq!(
            sessions[0].combat_count, 2,
            "boss pull, then trash after the lull"
        );
    }

    #[test]
    fn combatant_info_gear_hp_consumables_and_logged_names() {
        let stats = "1,10,20,30,40,50,0,0,0,5,5,5,0,0,0,0,0,0,0,0,0,0,900,950";
        let mut lines = sample();
        lines.extend([
            // gear: two real items, an empty slot, a shirt (excluded from the average)
            line("20:00", &format!("COMBATANT_INFO,Player-1-0000000A,{stats},[(105722,130451,5)],(0,0,0,0),[(16866,66,(),(),()),(16867,70,(1503,0,0),(),()),(0,0,(),(),()),(4334,1,(),(),())],[]")),
            // melee: the swing describes the attacker; LANDED has the target's HP
            line("20:13", &format!("SWING_DAMAGE,{ME},{MOB},{ADV_ME},25,25,-1,1,0,0,0,nil,nil,nil")),
            line("20:13", &format!("SWING_DAMAGE_LANDED,{ME},{MOB},{ADV},25,25,-1,1,0,0,0,nil,nil,nil")),
            // consumables: by item name, and by client item kind (potion spell 441)
            line("20:14", &format!(r#"SPELL_CAST_SUCCESS,{ME},{ME},17534,"Major Healing Potion",0x1,{ADV_ME}"#)),
            line("20:15", &format!(r#"SPELL_CAST_SUCCESS,{ME},{ME},441,"Healing Potion",0x1,{ADV_ME}"#)),
            // elixir: only its self-buff is logged (673 = Lesser Armor, an item spell)
            line(
                "20:16",
                &format!(r#"SPELL_AURA_APPLIED,{ME},{ME},673,"Lesser Armor",0x1,BUFF"#),
            ),
            // a class buff on yourself is not a consumable
            line(
                "20:17",
                &format!(r#"SPELL_AURA_APPLIED,{ME},{ME},588,"Inner Fire",0x2,BUFF"#),
            ),
            // an add with a longer name dies inside a logged encounter
            line("40:15", r#"UNIT_DIED,0000000000000000,nil,0x80000000,0x80000000,Creature-0-1-1-1-300-000000000F,"Grethok the Controller",0xa48,0x80000000,0"#),
        ]);
        lines.sort_by(|a, b| a[..23].cmp(&b[..23]));
        let data = parse_log(&lines);

        let me = &data.combatants["Brother Hymns"];
        assert_eq!(me.item_level, Some(68));
        assert_eq!(me.gear.iter().flatten().count(), 3);
        assert_eq!(me.gear[1].as_ref().map(|g| g.enchant_id), Some(1503));

        let swing = data.entries.iter().find_map(|e| match e {
            LogEntry::Damage {
                source,
                amount: 25,
                target_hp,
                ..
            } if source == "Brother Hymns" => Some(*target_hp),
            _ => None,
        });
        assert_eq!(
            swing,
            Some(Some((100, 200))),
            "HP taken from the LANDED line"
        );
        assert_eq!(
            data.player_stats["Brother Hymns"].damage,
            30 + 25,
            "LANDED not counted"
        );

        let used: Vec<_> = data
            .consumables
            .iter()
            .map(|c| (c.consumable.as_str(), c.category))
            .collect();
        assert!(used.contains(&("Major Healing Potion", ConsumableCategory::Potion)));
        assert!(used.contains(&("Healing Potion", ConsumableCategory::Potion)));
        assert!(used.contains(&("Lesser Armor", ConsumableCategory::Elixir)));
        assert_eq!(used.len(), 3, "class spells and buffs are not consumables");

        let boss = data
            .encounters
            .iter()
            .find(|e| e.logged)
            .expect("logged encounter");
        assert_eq!(boss.name.as_deref(), Some("Razorgore the Untamed"));
    }

    #[test]
    fn forever_raid_session_counts_kills() {
        let l = |t: &str, body: &str| format!("12/10/2026 18:{t}.7991  {body}");
        let lines = vec![
            l(
                "16:17",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            l("16:18", r#"ZONE_CHANGE,2981,"Hyjal Summit",242"#),
            l(
                "42:44",
                r#"ENCOUNTER_START,3337,"Bandalar, Summit Guardian",242,20,2981"#,
            ),
            l(
                "42:45",
                &format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil"),
            ),
            l(
                "48:41",
                r#"ENCOUNTER_END,3337,"Bandalar, Summit Guardian",242,20,1,356862"#,
            ),
        ];
        let sessions = crate::parser::detect_sessions(&lines);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].name, "Hyjal Summit (1/13)");
        assert!(sessions[0].is_raid);
    }

    #[test]
    fn overlapping_encounters_are_one_fight() {
        let l = |t: &str, body: &str| format!("12/12/2026 20:{t}.0000-5  {body}");
        let hit = format!("SWING_DAMAGE,{MATE},{MOB},{ADV},10,10,-1,1,0,0,0,nil,nil,nil");
        let lines = vec![
            l(
                "00:00",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            l("00:00", r#"ZONE_CHANGE,209,"Zul'Farrak",1"#),
            l("01:23", r#"ENCOUNTER_START,598,"Nekrum Gutchewer",1,5,209"#),
            l("01:24", r#"ENCOUNTER_START,599,"Shadowpriest Sezz'ziz",1,5,209"#),
            l("01:30", &hit),
            l("02:08", r#"ENCOUNTER_END,598,"Nekrum Gutchewer",1,5,1,45650"#),
            l("02:15", &hit),
            l("02:21", r#"ENCOUNTER_END,599,"Shadowpriest Sezz'ziz",1,5,1,56573"#),
        ];
        let data = parse_log(&lines);
        let bosses: Vec<_> = data.encounters.iter().filter(|e| e.logged).collect();
        assert_eq!(bosses.len(), 1);
        assert_eq!(bosses[0].name.as_deref(), Some("Nekrum Gutchewer"));
        assert!(bosses[0].is_kill);
        assert!((bosses[0].duration - 58.0).abs() < 0.01, "{}", bosses[0].duration);
    }

    #[test]
    fn raw_amount_sets_armor_mitigated_without_underflow() {
        let lines = vec![
            line(
                "20:00",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            // raw 500 > amount 300 + resisted 20 + blocked 40 + absorbed 10 (370) => 130 armor mitigated
            line(
                "20:01",
                &format!("SWING_DAMAGE,{MOB},{MATE},{ADV},300,500,-1,1,20,40,10,nil,nil,nil"),
            ),
            // raw == 0 => no underflow
            line(
                "20:02",
                &format!("SWING_DAMAGE,{MOB},{MATE},{ADV},100,0,-1,1,0,0,0,nil,nil,nil"),
            ),
            // raw == -1 => num("-1") == 0, no underflow
            line(
                "20:03",
                &format!("SWING_DAMAGE,{MOB},{MATE},{ADV},100,-1,-1,1,0,0,0,nil,nil,nil"),
            ),
            // raw 200 <= amount 100 + resisted 50 + blocked 40 + absorbed 30 (220) => no underflow
            line(
                "20:04",
                &format!("SWING_DAMAGE,{MOB},{MATE},{ADV},100,200,-1,1,50,40,30,nil,nil,nil"),
            ),
        ];
        let data = parse_log(&lines);
        let mate = &data.player_stats["Tank Guy"];
        let ab = &mate.damage_taken_breakdown["Black Broodling"]["Auto Attack"];
        assert_eq!(ab.armor_mitigated, 130);
        assert_eq!(ab.blocked_hits, 2);

        let raws: Vec<Option<u64>> = data
            .entries
            .iter()
            .filter_map(|e| match e {
                LogEntry::Damage { raw_amount, .. } => Some(*raw_amount),
                _ => None,
            })
            .collect();
        assert_eq!(raws, vec![Some(500), Some(0), Some(0), Some(200)]);
    }

    #[test]
    fn heal_and_absorbed_populate_healing_taken() {
        let lines = vec![
            line(
                "20:00",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            // Direct crit heal with overheal on Tank Guy
            line(
                "20:01",
                &format!(
                    r#"SPELL_HEAL,{ME},{MATE},2060,"Greater Heal",0x2,{ADV_ME},500,500,150,0,1"#
                ),
            ),
            // Melee shield absorb (19 fields) on Tank Guy
            line(
                "20:02",
                &format!(
                    r#"SPELL_ABSORBED,{MOB},{MATE},{ME},17,"Power Word: Shield",0x2,120,400,nil"#
                ),
            ),
            // Spell shield absorb (22 fields) on Tank Guy
            line(
                "20:03",
                &format!(
                    r#"SPELL_ABSORBED,{MOB},{MATE},13375,"Fireball",0x4,{ME},17,"Power Word: Shield",0x2,80,300,nil"#
                ),
            ),
            // Heal on an unknown NPC target must not populate healing_taken
            line(
                "20:04",
                &format!(r#"SPELL_HEAL,{ME},{MOB},2060,"Greater Heal",0x2,{ADV_ME},100,100,0,0,0"#),
            ),
        ];
        let data = parse_log(&lines);
        let mate = &data.player_stats["Tank Guy"];
        assert_eq!(mate.healing_taken, 700);
        assert_eq!(mate.effective_healing_taken, 550);
        assert_eq!(mate.overhealing_taken, 150);

        let gh = &mate.healing_taken_breakdown["Brother Hymns"]["Greater Heal"];
        assert_eq!(
            (gh.total, gh.effective, gh.overheal, gh.hits, gh.crits),
            (500, 350, 150, 1, 1)
        );

        let pws = &mate.healing_taken_breakdown["Brother Hymns"]["Power Word: Shield"];
        assert_eq!(
            (pws.total, pws.effective, pws.overheal, pws.hits, pws.crits),
            (200, 200, 0, 2, 0)
        );

        assert!(!data.player_stats.contains_key("Black Broodling"));
    }

    #[test]
    fn missed_outcomes_emit_avoidance_without_double_counting() {
        let lines = vec![
            line(
                "20:00",
                "COMBAT_LOG_VERSION,22,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.60.1,PROJECT_ID,18",
            ),
            line("20:01", &format!("SWING_MISSED,{MOB},{MATE},DODGE,nil")),
            line("20:02", &format!("SWING_MISSED,{MOB},{MATE},PARRY,nil")),
            line("20:03", &format!("SWING_MISSED,{MOB},{MATE},BLOCK,nil")),
            line("20:04", &format!("SWING_MISSED,{MOB},{MATE},RESIST,nil")),
            line("20:05", &format!("SWING_MISSED,{MOB},{MATE},ABSORB,nil")),
            line("20:06", &format!("SWING_MISSED,{MOB},{MATE},MISS,nil")),
            line("20:07", &format!("SWING_MISSED,{MATE},{MOB},MISS,nil")),
        ];
        let data = parse_log(&lines);

        let events: Vec<_> = data
            .entries
            .iter()
            .filter_map(|e| match e {
                LogEntry::Avoidance {
                    attacker,
                    defender,
                    kind,
                    ..
                } => Some((attacker.as_str(), defender.as_str(), *kind)),
                _ => None,
            })
            .collect();
        assert_eq!(
            events,
            vec![
                ("Black Broodling", "Tank Guy", AvoidanceKind::Dodge),
                ("Black Broodling", "Tank Guy", AvoidanceKind::Parry),
                ("Black Broodling", "Tank Guy", AvoidanceKind::FullBlock),
                ("Black Broodling", "Tank Guy", AvoidanceKind::FullResist),
                ("Black Broodling", "Tank Guy", AvoidanceKind::FullAbsorb),
                ("Black Broodling", "Tank Guy", AvoidanceKind::Miss),
                ("Tank Guy", "Black Broodling", AvoidanceKind::OffensiveMiss),
            ]
        );

        let av = &data.avoidance["Tank Guy"];
        assert_eq!(
            (
                av.dodges,
                av.parries,
                av.full_blocks,
                av.full_resists,
                av.full_absorbs,
                av.missed_by,
                av.misses,
            ),
            (1, 1, 1, 1, 1, 1, 1)
        );

        let pav = &data.player_stats["Tank Guy"].avoidance;
        assert_eq!(
            (
                pav.dodges,
                pav.parries,
                pav.full_blocks,
                pav.full_resists,
                pav.full_absorbs,
                pav.missed_by,
                pav.misses,
            ),
            (1, 1, 1, 1, 1, 1, 1)
        );

        let summary = data.player_stats["Tank Guy"].mitigation_summary();
        assert_eq!(summary.landed_hits, 0);
        assert_eq!(summary.avoided, 3);
        assert_eq!(summary.full_blocks, 1);
        assert_eq!(summary.partial_blocks, 0);
        assert_eq!(summary.total_blocks, 1);
        assert_eq!(summary.full_resists, 1);
        assert_eq!(summary.full_absorbs, 1);
        assert_eq!(summary.total_swings, 6);
    }
}
