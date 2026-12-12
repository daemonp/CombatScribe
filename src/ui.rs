//! Rune building blocks shared by the app shell and the viewer.
//!
//! Replaces the iced widgets and `*_style` functions: text, buttons, panels, dropdowns,
//! rich tooltips, checkboxes and icons, all styled with `crate::theme` colours.
//!
//! Overlays (dropdown listboxes, tooltips) are collected in a per-frame layer while the view
//! builds and mounted above the body by [`root`], so view functions keep plain `-> El`
//! signatures. Which dropdown is open and which tooltip is hovered live on [`App`]
//! (`open_select`, `hover_tip`); [`root`] snapshots them for the helpers below.

use std::cell::RefCell;

use rune::{Color, Cursor, El, Pixels, ScrollSpec, TextStyle, Tx, col, el, row, text};
use rune_kit_core::{Checkbox, HoverCard, Kit, PaletteSeed, Placement, Select};

use crate::App;
use crate::theme::{self, white};

/// App background (iced's `Theme::Dark` background).
pub const BG: Color = theme::rgb8(32, 34, 37);
/// Accent used for focus and selection (iced dark palette primary).
pub const ACCENT: Color = theme::rgb8(90, 130, 255);

thread_local! {
    static LAYER: RefCell<Vec<El>> = const { RefCell::new(Vec::new()) };
    static OPEN: RefCell<Option<String>> = const { RefCell::new(None) };
    static TIP: RefCell<Option<String>> = const { RefCell::new(None) };
    static KIT: Kit = Kit::from_palette(PaletteSeed { bg: BG, fg: Color::WHITE, accent: ACCENT });
}

fn with_kit<R>(f: impl FnOnce(&Kit) -> R) -> R {
    KIT.with(f)
}

/// Start a view build: snapshot transient overlay state from the app.
pub fn begin(app: &App) {
    OPEN.with_borrow_mut(|o| o.clone_from(&app.open_select));
    TIP.with_borrow_mut(|t| t.clone_from(&app.hover_tip));
    LAYER.with_borrow_mut(Vec::clear);
}

/// Finish a view build: mount the overlays collected while building `body`.
pub fn root(body: El) -> El {
    let layer = LAYER.with_borrow_mut(std::mem::take);
    rune_kit_core::root(body, layer)
}

fn is_open(key: &str) -> bool {
    OPEN.with_borrow(|o| o.as_deref() == Some(key))
}

fn tip_shown(key: &str) -> bool {
    TIP.with_borrow(|t| t.as_deref() == Some(key))
}

// ── Text ────────────────────────────────────────────────────────────────────

/// Text at `size` points in `color` (regular weight).
pub fn txt(content: impl Into<String>, size: f32, color: Color) -> El {
    text(content.into()).font(TextStyle::new(size, 400.0)).color(color)
}

/// Semibold text.
pub fn bold(content: impl Into<String>, size: f32, color: Color) -> El {
    text(content.into()).font(TextStyle::new(size, 600.0)).color(color)
}

/// Monospace text.
pub fn mono(content: impl Into<String>, size: f32, color: Color) -> El {
    text(content.into()).font(TextStyle::new(size, 400.0).mono()).color(color)
}

// ── Layout ──────────────────────────────────────────────────────────────────

/// Flexible spacer that takes the remaining space in a row or column.
pub fn fill() -> El {
    el().grow(1.0)
}

/// Fixed-size gap.
pub fn space(w: f32, h: f32) -> El {
    el().w(w).h(h)
}

/// 1-pt horizontal divider (iced `rule::horizontal`).
pub fn divider() -> El {
    el().w_full().h(1.0).fill(theme::SURFACE_BORDER)
}

/// Bordered card/panel (iced `panel_style`).
pub fn panel(content: El) -> El {
    col()
        .w_full()
        .padding(12.0)
        .radius(6.0)
        .fill(theme::SURFACE)
        .border(1.0, theme::SURFACE_BORDER)
        .child(content)
}

/// A scroll viewport filling the remaining height of its column.
pub fn scroll(content: El) -> El {
    col().w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec::default()).child(content)
}

/// Centered message (iced `center(text(..))`).
pub fn centered(content: El) -> El {
    col().w_full().h_full().center().child(content)
}

/// Class icon at `size` points.
pub fn class_icon(class: &str, size: f32) -> El {
    icon(&theme::class_icon(class), size)
}

/// An image element of `size` × `size` points.
pub fn icon(pixels: &Pixels, size: f32) -> El {
    el().size(size, size).pixels(pixels)
}

// ── Buttons ─────────────────────────────────────────────────────────────────

/// Bare clickable container: pointer cursor, rounded, transparent with a faint hover
/// (iced `transparent_button_style`).
pub fn ghost(content: El) -> El {
    row().center_y().radius(4.0).cursor(Cursor::Pointer).hover_fill(white(0.06)).child(content)
}

/// Header action button (iced `header_action_button_style`).
pub fn header_button(label: &str) -> El {
    row()
        .center_y()
        .px(16.0)
        .py(6.0)
        .radius(4.0)
        .fill(white(0.05))
        .hover_fill(white(0.10))
        .border(1.0, white(0.08))
        .cursor(Cursor::Pointer)
        .child(txt(label, 12.0, Color::WHITE))
}

/// Filled accent button, centered label (iced `primary_button_style`).
pub fn primary_button(label: &str, size: f32) -> El {
    row()
        .center()
        .px(24.0)
        .py(8.0)
        .radius(6.0)
        .fill(theme::srgb(0.25, 0.40, 0.85))
        .hover_fill(theme::srgb(0.30, 0.45, 0.90))
        .border(1.0, theme::srgba(0.35, 0.50, 1.0, 0.3))
        .cursor(Cursor::Pointer)
        .child(txt(label, size, Color::WHITE))
}

/// Neutral button, centered label (iced default button).
pub fn secondary_button(label: &str, size: f32) -> El {
    row()
        .center()
        .px(24.0)
        .py(8.0)
        .radius(6.0)
        .fill(white(0.08))
        .hover_fill(white(0.14))
        .cursor(Cursor::Pointer)
        .child(txt(label, size, Color::WHITE))
}

/// Indeterminate activity spinner.
pub fn spinner(size: f32) -> El {
    with_kit(|k| rune_kit_core::Spinner::new().size(size).build(k))
}

/// Toggle-style chip: highlighted when `active` (tab bar, mode switches).
pub fn chip(label: &str, size: f32, active: bool, accent: Color) -> El {
    let ink = if active { Color::WHITE } else { theme::TEXT_SECONDARY };
    let base = row().center_y().px(12.0).py(5.0).radius(6.0).cursor(Cursor::Pointer);
    let base = if active {
        base.fill(accent.alpha(0.18)).border(1.0, accent.alpha(0.4))
    } else {
        base.hover_fill(white(0.04))
    };
    base.child(txt(label, size, ink))
}

// ── Dropdown (iced `pick_list`) ─────────────────────────────────────────────

/// A dropdown of `options`, showing `current`; `on_pick` runs with the chosen label.
/// `key` must be unique in the window.
pub fn dropdown(
    key: &str,
    options: &[String],
    current: Option<&str>,
    width: f32,
    on_pick: impl Fn(&mut App, String, &mut Tx) + 'static,
) -> El {
    let owned = key.to_owned();
    let open = is_open(key);
    let on_pick = std::rc::Rc::new(on_pick);
    let select = Select::new(key, options)
        .current(current)
        .open(open)
        .width(width)
        .appearance(rune_kit_core::SelectAppearance::Field)
        .on_toggle(move |s: &mut App| {
            s.open_select = if s.open_select.as_deref() == Some(owned.as_str()) {
                None
            } else {
                Some(owned.clone())
            };
        })
        .on_close(|s: &mut App| s.open_select = None)
        .on_choose(move |s: &mut App, v: &str, tx: &mut Tx| {
            s.open_select = None;
            on_pick(s, v.to_owned(), tx);
        });
    with_kit(|k| LAYER.with_borrow_mut(|layer| select.build(k, layer)))
}

// ── Tooltip (iced `tooltip`) ────────────────────────────────────────────────

/// Show `content` in a floating card while the pointer is over `trigger`.
/// `key` must be unique in the window.
pub fn tooltip(key: &str, trigger: El, content: impl FnOnce() -> El) -> El {
    let owned = key.to_owned();
    let shown = tip_shown(key);
    let mut card = HoverCard::new(key)
        .trigger(trigger)
        .open(shown)
        .placement(Placement::Bottom)
        .max_width(480.0)
        .on_hover(move |s: &mut App, inside: bool| {
            if inside {
                s.hover_tip = Some(owned.clone());
            } else if s.hover_tip.as_deref() == Some(owned.as_str()) {
                s.hover_tip = None;
            }
        });
    if shown {
        card = card.child(content());
    }
    with_kit(|k| LAYER.with_borrow_mut(|layer| card.build(k, layer)))
}

/// Plain-text tooltip on a content-sized trigger (`tooltip` fills its parent's width, as
/// meter rows want; the hugging row makes that 100% resolve to the trigger's own width).
pub fn tooltip_text(key: &str, trigger: El, tip: &str) -> El {
    let tip = tip.to_owned();
    row().child(tooltip(key, trigger, move || txt(tip, 12.0, Color::WHITE)))
}

// ── Checkbox ────────────────────────────────────────────────────────────────

/// Labelled checkbox; `on_toggle` runs on each click.
pub fn checkbox(label: &str, checked: bool, on_toggle: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let cb = Checkbox::new(checked).label(label).on_toggle_tx(on_toggle);
    with_kit(|k| cb.build(k))
}
