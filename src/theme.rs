//! Visual theme constants for the combat log viewer.
//!
//! `WoW` class colors, item quality colors, meter bar colors,
//! class abbreviations, and number/duration formatting.

use rune::{Color, Pixels};

// ── sRGB → linear ───────────────────────────────────────────────────────────
//
// Rune colours are linear-light; these constants are authored in sRGB (as CSS/iced were),
// so decode at compile time.

/// x^(1/5) by Newton's method, const-evaluable (`powf` is not `const`).
const fn fifth_root(a: f32) -> f32 {
    if a <= 0.0 {
        return 0.0;
    }
    let mut y = if a < 1.0 { 1.0 } else { a };
    let mut i = 0;
    while i < 40 {
        let y4 = y * y * y * y;
        y -= (y4 * y - a) / (5.0 * y4);
        i += 1;
    }
    y
}

/// Decode one sRGB channel (0..=1) to linear.
const fn decode(c: f32) -> f32 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        let x = (c + 0.055) / 1.055;
        // x^2.4 = x^2 · (x^2)^(1/5)
        let x2 = x * x;
        x2 * fifth_root(x2)
    }
}

/// sRGB float channels + straight alpha → rune `Color`.
pub const fn srgba(r: f32, g: f32, b: f32, a: f32) -> Color {
    Color {
        r: decode(r),
        g: decode(g),
        b: decode(b),
        a,
    }
}

/// sRGB float channels, opaque.
pub const fn srgb(r: f32, g: f32, b: f32) -> Color {
    srgba(r, g, b, 1.0)
}

/// 8-bit sRGB channels, opaque (replaces iced `Color::from_rgb8`).
pub const fn rgb8(r: u8, g: u8, b: u8) -> Color {
    rgba8(r, g, b, 1.0)
}

/// 8-bit sRGB channels with float alpha (replaces iced `Color::from_rgba8`).
pub const fn rgba8(r: u8, g: u8, b: u8, a: f32) -> Color {
    srgba(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0, a)
}

/// White at the given alpha.
pub const fn white(a: f32) -> Color {
    Color {
        r: 1.0,
        g: 1.0,
        b: 1.0,
        a,
    }
}

// ── Class Colors ────────────────────────────────────────────────────────────

/// Return the `WoW` class color.
pub fn class_color(class: &str) -> Color {
    match class {
        "WARRIOR" => rgb8(199, 156, 110), // #C79C6E
        "PALADIN" => rgb8(245, 140, 186), // #F58CBA
        "HUNTER" => rgb8(171, 212, 115),  // #ABD473
        "ROGUE" => rgb8(255, 245, 105),   // #FFF569
        "PRIEST" => rgb8(255, 255, 255),  // #FFFFFF
        "SHAMAN" => rgb8(0, 112, 222),    // #0070DE
        "MAGE" => rgb8(105, 204, 240),    // #69CCF0
        "WARLOCK" => rgb8(148, 130, 201), // #9482C9
        "DRUID" => rgb8(255, 125, 10),    // #FF7D0A
        _ => rgb8(128, 128, 128),         // unknown
    }
}

// ── Class Icons (embedded PNGs) ─────────────────────────────────────────────

fn class_icon_bytes(class: &str) -> &'static [u8] {
    match class {
        "PALADIN" => include_bytes!("../assets/class_icons/paladin.png"),
        "HUNTER" => include_bytes!("../assets/class_icons/hunter.png"),
        "ROGUE" => include_bytes!("../assets/class_icons/rogue.png"),
        "PRIEST" => include_bytes!("../assets/class_icons/priest.png"),
        "SHAMAN" => include_bytes!("../assets/class_icons/shaman.png"),
        "MAGE" => include_bytes!("../assets/class_icons/mage.png"),
        "WARLOCK" => include_bytes!("../assets/class_icons/warlock.png"),
        "DRUID" => include_bytes!("../assets/class_icons/druid.png"),
        // WARRIOR + unknown classes
        _ => include_bytes!("../assets/class_icons/warrior.png"),
    }
}

/// The `WoW` class icon (64x64 PNG), decoded once per class and shared.
pub fn class_icon(class: &str) -> Pixels {
    thread_local! {
        // Keyed by the embedded PNG's address: one entry per distinct icon.
        static CACHE: std::cell::RefCell<std::collections::HashMap<usize, Pixels>> =
            std::cell::RefCell::default();
    }
    let bytes = class_icon_bytes(class);
    CACHE.with_borrow_mut(|cache| {
        cache
            .entry(bytes.as_ptr() as usize)
            .or_insert_with(|| {
                rune::image::png_rgba_bytes(bytes)
                    .map_or_else(Pixels::new, |(w, h, rgba)| Pixels::from_rgba(w, h, rgba))
            })
            .clone()
    })
}

// ── Item Quality Colors ─────────────────────────────────────────────────────

/// Return the item quality color.
pub fn quality_color(quality: crate::log_data::ItemQuality) -> Color {
    use crate::log_data::ItemQuality;
    match quality {
        ItemQuality::Poor => rgb8(157, 157, 157),    // #9D9D9D
        ItemQuality::Common => rgb8(255, 255, 255),  // #FFFFFF
        ItemQuality::Uncommon => rgb8(30, 255, 0),   // #1EFF00
        ItemQuality::Rare => rgb8(0, 112, 221),      // #0070DD
        ItemQuality::Epic => rgb8(163, 53, 238),     // #A335EE
        ItemQuality::Legendary => rgb8(255, 128, 0), // #FF8000
    }
}

// ── Meter Bar Colors ────────────────────────────────────────────────────────

pub const BAR_DISPEL: Color = srgba(0.251, 0.878, 0.816, 1.0); // #40E0D0 teal
pub const BAR_INTERRUPT: Color = srgba(1.0, 0.6, 0.2, 1.0); // #FF9933 orange
pub const BAR_DEATH: Color = srgba(1.0, 0.267, 0.267, 1.0); // #FF4444 red
pub const BAR_RESURRECT: Color = srgba(0.267, 1.0, 0.267, 1.0); // #44FF44 green
pub const BAR_ABSORB: Color = srgba(0.667, 0.533, 1.0, 1.0); // #AA88FF purple
pub const BAR_CONSUMABLE: Color = srgba(1.0, 0.84, 0.0, 1.0); // #FFD700 gold

// ── Consumable Category Colors ──────────────────────────────────────────────

/// Color for a consumable category in the Consumes tab and detail panel.
pub fn consumable_category_color(cat: crate::log_data::ConsumableCategory) -> Color {
    use crate::log_data::ConsumableCategory;
    match cat {
        ConsumableCategory::Flask => rgb8(163, 53, 238), // purple (epic)
        ConsumableCategory::Elixir => rgb8(30, 200, 30), // green
        ConsumableCategory::Potion => rgb8(255, 80, 80), // red
        ConsumableCategory::Food => rgb8(210, 165, 90),  // warm tan
        ConsumableCategory::WeaponBuff => rgb8(180, 180, 180), // silver
        ConsumableCategory::Juju => rgb8(0, 200, 200),   // cyan
        ConsumableCategory::BlastedLands => rgb8(200, 140, 50), // bronze
        ConsumableCategory::Zanza => rgb8(255, 180, 0),  // amber
        ConsumableCategory::Scroll => rgb8(180, 200, 255), // light blue
        ConsumableCategory::Engineering => rgb8(255, 120, 0), // orange
        ConsumableCategory::Bandage => rgb8(255, 200, 200), // pink
        ConsumableCategory::Utility => rgb8(200, 200, 200), // gray
        ConsumableCategory::Other => rgb8(140, 140, 140), // dim gray
    }
}

// ── Timeline Colors ─────────────────────────────────────────────────────────

/// Raid DPS line/area color (amber-gold).
pub const TIMELINE_DPS: Color = srgba(0.95, 0.75, 0.2, 1.0);

/// Raid DTPS line/area color (red).
pub const TIMELINE_DTPS: Color = srgba(0.9, 0.25, 0.25, 1.0);

/// Raid HPS line/area color (green).
pub const TIMELINE_HPS: Color = srgba(0.25, 0.85, 0.35, 1.0);

/// Boss/enemy heal line/area color (purple/magenta).
pub const TIMELINE_BOSS_HEAL: Color = srgba(0.75, 0.3, 0.85, 1.0);

/// Death marker color (bright red).
pub const TIMELINE_DEATH: Color = srgba(1.0, 0.15, 0.15, 1.0);

/// Big hit marker color (orange-red).
pub const TIMELINE_BIG_HIT: Color = srgba(1.0, 0.5, 0.15, 1.0);

/// Timeline dispel marker color (same as meter bar).
pub const TIMELINE_DISPEL: Color = BAR_DISPEL;

/// Timeline resurrect marker color (same as meter bar).
pub const TIMELINE_RESURRECT: Color = BAR_RESURRECT;

/// Timeline interrupt marker color (same as meter bar).
pub const TIMELINE_INTERRUPT: Color = BAR_INTERRUPT;

/// Alive count line color (muted blue).
pub const TIMELINE_ALIVE: Color = srgba(0.4, 0.6, 0.9, 1.0);

/// Color palette for aura overlay bars on the timeline.
/// Cycles through these for different tracked auras.
pub const AURA_COLORS: [Color; 6] = [
    srgba(0.71, 0.55, 1.0, 1.0), // lavender
    srgba(1.0, 0.55, 0.55, 1.0), // soft red
    srgba(0.55, 0.9, 1.0, 1.0),  // cyan
    srgba(1.0, 0.82, 0.35, 1.0), // gold
    srgba(0.55, 1.0, 0.65, 1.0), // mint green
    srgba(1.0, 0.55, 0.82, 1.0), // pink
];

/// Consumable timeline accent color (warm amber/orange).
pub const TIMELINE_CONSUME: Color = srgba(0.863, 0.706, 0.314, 1.0);

/// Color palette for consumable category groups on the timeline.
/// Cycles through these for different tracked categories.
pub const CONSUME_COLORS: [Color; 6] = [
    srgba(1.0, 0.82, 0.35, 1.0), // gold
    srgba(0.55, 0.9, 1.0, 1.0),  // cyan
    srgba(1.0, 0.55, 0.55, 1.0), // soft red
    srgba(0.55, 1.0, 0.65, 1.0), // mint green
    srgba(0.71, 0.55, 1.0, 1.0), // lavender
    srgba(1.0, 0.55, 0.82, 1.0), // pink
];

// ── Surface & Text Colors ───────────────────────────────────────────────────

/// Slightly elevated card/panel background.
pub const SURFACE: Color = srgba(0.145, 0.155, 0.18, 1.0);

/// Subtle border for card/panel containers.
pub const SURFACE_BORDER: Color = srgba(0.22, 0.24, 0.28, 1.0);

/// Muted text for rank numbers, labels.
pub const TEXT_MUTED: Color = srgba(0.40, 0.43, 0.47, 1.0);

/// Secondary text for per-second values, totals.
pub const TEXT_SECONDARY: Color = srgba(0.60, 0.63, 0.67, 1.0);

// ── Formatting Helpers ──────────────────────────────────────────────────────

/// Format a number with comma separators (e.g. `1,234,567`).
pub fn format_number(num: u64) -> String {
    if num < 1_000 {
        return num.to_string();
    }
    let s = num.to_string();
    let mut result = String::with_capacity(s.len() + s.len() / 3);
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            result.push(',');
        }
        result.push(ch);
    }
    result
}

/// Format a floating-point per-second value with commas (rounds to nearest integer).
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // display values are always non-negative and < 2^52
pub fn format_number_f64(num: f64) -> String {
    format_number(num.round() as u64)
}

/// Format a duration in seconds as `M:SS` or `Xs`.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // duration values are always non-negative and small
pub fn format_duration(seconds: f64) -> String {
    let total = seconds as u64;
    let mins = total / 60;
    let secs = total % 60;
    if mins > 0 {
        format!("{mins}:{secs:02}")
    } else {
        format!("{secs}s")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn const_srgb_decode_matches_rune() {
        for v in [0u8, 1, 10, 37, 90, 128, 200, 254, 255] {
            let ours = rgb8(v, v, v);
            let rune = Color::srgb_u8(v, v, v);
            assert!(
                (ours.r - rune.r).abs() < 1e-4,
                "{v}: {} vs {}",
                ours.r,
                rune.r
            );
        }
    }
}
