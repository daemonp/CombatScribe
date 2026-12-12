//! Chart elements: timeline sparklines, alive count, dispel/aura waterfalls and
//! the consumable waterfall.
//!
//! Each chart is a `canvas_with` element (shapes built from the laid-out size) with
//! its text labels layered on top as absolutely positioned elements, and pointer
//! handlers that map x back to seconds and send the same `ViewerMessage`s as before.

use std::collections::{HashMap, HashSet};

use rune::{Color, Drag, El, LineCap, Phase, PointerEvent, Shape, Tx, canvas_with, el};

use crate::log_data::{
    AuraInterval, Combatant, ConsumableCategory, ConsumeMark, ConsumeViewMode, TimelineBucket,
    TimelineData, TimelineEventKind, TimelineVisibility,
};
use crate::theme::{self, rgb8, rgba8, white};
use crate::ui::txt;
use crate::{App, Message};

use super::components::format_encounter_time;
use super::{ViewerMessage, ViewerState};

/// Left margin reserved for labels across all timeline charts.
const CHART_LEFT_MARGIN: f32 = 80.0;
/// Right margin reserved for count labels across all timeline charts.
const CHART_RIGHT_MARGIN: f32 = 30.0;

// ── Shared geometry & element helpers ───────────────────────────────────────

/// Plot width for a chart `w` points wide.
fn plot_w(w: f32) -> f32 {
    (w - CHART_LEFT_MARGIN - CHART_RIGHT_MARGIN).max(1.0)
}

/// X position of `t` seconds in a view starting at `lo` and spanning `span` seconds.
fn x_at(w: f32, lo: f32, span: f32, t: f32) -> f32 {
    CHART_LEFT_MARGIN + ((t - lo) / span) * plot_w(w)
}

/// The plot area's left and right x. Data outside it is culled or clipped (zoomed views),
/// so it never paints over the axis labels in the margins.
fn plot_span(w: f32) -> (f32, f32) {
    (CHART_LEFT_MARGIN, CHART_LEFT_MARGIN + plot_w(w))
}

fn in_plot(w: f32, x: f32) -> bool {
    let (a, b) = plot_span(w);
    (a..=b).contains(&x)
}

/// Cut a left-to-right polyline to `a..=b`, interpolating where it crosses either edge.
fn clip_x(pts: &[[f32; 2]], a: f32, b: f32) -> Vec<[f32; 2]> {
    let at =
        |p: [f32; 2], q: [f32; 2], x: f32| [x, p[1] + (q[1] - p[1]) * (x - p[0]) / (q[0] - p[0])];
    let mut out = Vec::with_capacity(pts.len());
    for (i, &p) in pts.iter().enumerate() {
        if (a..=b).contains(&p[0]) {
            out.push(p);
        }
        if let Some(&q) = pts.get(i + 1) {
            for edge in [a, b] {
                if p[0] < edge && edge < q[0] {
                    out.push(at(p, q, edge));
                }
            }
        }
    }
    out
}

/// The second under local x `px`, clamped to the view.
fn second_at(px: f32, w: f32, lo: f64, span: f64) -> f64 {
    lo + f64::from((px - CHART_LEFT_MARGIN) / plot_w(w)).clamp(0.0, 1.0) * span
}

/// Visible range `(lo, span)` given an optional zoom and the full duration.
fn view_range(zoom: Option<(f64, f64)>, full: f64) -> (f64, f64) {
    let (lo, hi) = zoom.unwrap_or((0.0, full));
    (lo, (hi - lo).max(0.001))
}

/// Send a viewer message from a pointer handler.
fn send(s: &mut App, tx: &mut Tx, msg: ViewerMessage) {
    s.update(Message::Viewer(msg), tx);
}

/// A vertical 1-pt line across the full height.
fn vline(s: Shape, x: f32, h: f32, color: Color) -> Shape {
    s.line([x, 0.0], [x, h], 1.0, LineCap::Butt, color)
}

/// A rectangle outline.
fn rect_outline(s: Shape, [x, y, w, h]: [f32; 4], color: Color) -> Shape {
    s.stroke_with(
        vec![[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
        true,
        1.0,
        LineCap::Butt,
        color,
    )
}

/// A small diamond marker (dispel and consumable ticks).
fn diamond(s: Shape, cx: f32, cy: f32, r: f32, color: Color) -> Shape {
    let pts = vec![[cx, cy - r], [cx + r, cy], [cx, cy + r], [cx - r, cy]];
    s.fill(pts.clone(), color.alpha(0.6))
        .stroke_with(pts, true, 1.0, LineCap::Butt, color)
}

/// A filled circle approximated by a polygon.
fn dot(s: Shape, cx: f32, cy: f32, r: f32, color: Color) -> Shape {
    let pts: Vec<[f32; 2]> = (0..12)
        .map(|i| {
            let a = i as f32 * std::f32::consts::TAU / 12.0;
            [cx + a.cos() * r, cy + a.sin() * r]
        })
        .collect();
    s.fill(pts, color)
}

/// Label at a fixed position inside the chart.
fn label_at(x: f32, y: f32, content: impl Into<String>, size: f32, color: Color) -> El {
    txt(content, size, color).absolute(x, y)
}

/// Label at `frac` (0..=1) across the plot area, `y` from the top, nudged right by `dx`.
fn plot_label(
    frac: f32,
    y: f32,
    dx: f32,
    content: impl Into<String>,
    size: f32,
    color: Color,
) -> El {
    txt(content, size, color)
        .pl(dx)
        .pin(None, Some(y), None, None)
        .left_frac(frac)
}

/// The plot-area layer (between the left and right margins), for `plot_label`s.
fn plot_layer() -> El {
    el().pin(
        Some(CHART_LEFT_MARGIN),
        Some(0.0),
        Some(CHART_RIGHT_MARGIN),
        Some(0.0),
    )
}

/// A full-height 1-pt line at `frac` of the plot width, inside a `plot_layer`.
fn plot_vline(frac: f32, color: Color) -> El {
    el().w(1.0)
        .pin(None, Some(0.0), None, Some(0.0))
        .left_frac(frac)
        .fill(color)
}

/// Count label in the right margin.
fn right_label(y: f32, content: impl Into<String>, color: Color) -> El {
    txt(content, 9.0, color)
        .pin(None, Some(y), Some(0.0), None)
        .w(CHART_RIGHT_MARGIN - 6.0)
}

/// Chart frame: a `height`-pt element painting `shape` with `labels` on top.
fn chart_frame(
    key: &str,
    height: f32,
    shape: impl Fn([f32; 2], f32) -> Shape + 'static,
    labels: Vec<El>,
) -> El {
    let mut frame = el()
        .key(key)
        .w_full()
        .h(height)
        .child(canvas_with(shape).w_full().h_full());
    for l in labels {
        frame = frame.child(l);
    }
    frame
}

/// Hover reports the whole second under the pointer through `msg` (`current` reads the
/// stored one); leaving reports `None`. Moves within the same second change nothing, so they
/// don't rebuild the view.
fn hover_seconds(
    chart: El,
    lo: f64,
    span: f64,
    active: bool,
    msg: fn(Option<f64>) -> ViewerMessage,
    current: fn(&ViewerState) -> Option<f64>,
) -> El {
    chart
        .on_pointer_move_local(move |s: &mut App, p: PointerEvent, tx: &mut Tx| {
            if !active {
                return;
            }
            let second = second_at(p.x, p.w, lo, span).floor();
            if s.viewer_mut().is_some_and(|v| current(v) == Some(second)) {
                tx.live_only();
                return;
            }
            send(s, tx, msg(Some(second)));
        })
        .on_hover_change(move |s: &mut App, inside: bool, tx: &mut Tx| {
            if !inside {
                send(s, tx, msg(None));
            }
        })
}

/// A press jumps the event log to the second under the pointer.
fn click_to_jump(chart: El, lo: f64, span: f64, active: bool) -> El {
    chart.on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
        if active && d.phase == Phase::Down {
            let second = second_at(d.x, d.w, lo, span) as usize;
            send(s, tx, ViewerMessage::TimelineClick(second));
        }
    })
}

// ── Main timeline chart ─────────────────────────────────────────────────────

/// A series toggle: (visible, value getter, y max, color).
type Series = (bool, fn(&TimelineBucket) -> u64, f32, Color);
/// One waterfall lane: interval bars `(start, end)` and tick offsets.
type Lane = (Vec<(f32, f32)>, Vec<f32>);

/// Height of the main DPS/DTPS/HPS chart.
const TIMELINE_HEIGHT: f32 = 220.0;

/// The main DPS/DTPS/HPS sparkline chart.
///
/// Each enabled series is drawn as a filled area with a solid stroke on top.
/// Death and big-hit markers are drawn as vertical lines at their X positions.
/// Hover reports the bucket, click-drag selects a zoom range.
#[allow(clippy::too_many_lines)] // single chart: series, markers, axes, drag overlay, handlers
pub(super) fn timeline_chart(
    td: &TimelineData,
    data_version: impl std::hash::Hash,
    vis: &TimelineVisibility,
    shared_y: bool,
    hover_idx: Option<usize>,
    drag: Option<(f64, f64)>,
    zoom: Option<(f64, f64)>,
) -> El {
    let h = TIMELINE_HEIGHT;
    if td.buckets.is_empty() {
        return el().w_full().h(h);
    }
    let (lo, span) = view_range(zoom, td.duration);
    let (view_lo, view_span) = (lo as f32, span as f32);

    // The series, markers and axis labels only change with the data, the visible series, the
    // Y-axis mode or the zoom: build them once, not on every hover or drag move (re-tessellating
    // ~1,500-point paths each time). Hover and drag draw on top as plain elements.
    let zoom_bits = zoom.map(|(a, b)| (a.to_bits(), b.to_bits()));
    let base = rune::memo(
        "timeline-chart-base",
        (data_version, vis, shared_y, zoom_bits),
        || {
            // Compute Y-axis maximums
            let shared_max = td
                .max_dps
                .max(td.max_dtps)
                .max(td.max_hps)
                .max(td.max_boss_hps)
                .max(1) as f32;
            let y_max = |m: u64| {
                if shared_y {
                    shared_max
                } else {
                    m.max(1) as f32
                }
            };

            // Series in back-to-front order: DPS, Boss Heals, HPS, DTPS (front).
            let get: [Series; 4] = [
                (
                    vis.show_dps,
                    |b| b.damage,
                    y_max(td.max_dps),
                    theme::TIMELINE_DPS,
                ),
                (
                    vis.show_boss_heals,
                    |b| b.boss_healing,
                    y_max(td.max_boss_hps),
                    theme::TIMELINE_BOSS_HEAL,
                ),
                (
                    vis.show_hps,
                    |b| b.healing,
                    y_max(td.max_hps),
                    theme::TIMELINE_HPS,
                ),
                (
                    vis.show_dtps,
                    |b| b.damage_taken,
                    y_max(td.max_dtps),
                    theme::TIMELINE_DTPS,
                ),
            ];
            let series: Vec<(Vec<f32>, Color)> = get
                .iter()
                .filter(|(on, ..)| *on)
                .map(|&(_, f, max, color)| {
                    (
                        td.buckets.iter().map(|b| f(b) as f32 / max).collect(),
                        color,
                    )
                })
                .collect();

            // Event markers (deaths, resurrects, big hits); dispels/interrupts show in the log only.
            let markers: Vec<(f32, Color)> = td
                .events
                .iter()
                .filter_map(|e| {
                    let color = match e.kind {
                        TimelineEventKind::Death if vis.show_deaths => theme::TIMELINE_DEATH,
                        TimelineEventKind::Resurrect if vis.show_deaths => {
                            theme::TIMELINE_RESURRECT
                        }
                        TimelineEventKind::BigHit if vis.show_big_hits => theme::TIMELINE_BIG_HIT,
                        _ => return None,
                    };
                    Some((e.offset as f32, color))
                })
                .collect();

            let shape = move |[w, h]: [f32; 2], _: f32| {
                let mut s = Shape::new();
                if w < 2.0 || h < 2.0 {
                    return s;
                }
                s = s.rect([0.0, 0.0, w, h], rgba8(0, 0, 0, 0.3));
                let x = |t: f32| x_at(w, view_lo, view_span, t);

                for (vals, color) in &series {
                    s = area_series(s, vals, &x, plot_span(w), h, 0.2, *color);
                }

                for &(t, color) in &markers {
                    if in_plot(w, x(t)) {
                        s = vline(s, x(t), h, color.alpha(0.5));
                        s = dot(s, x(t), 4.0, 3.0, color);
                    }
                }

                s
            };

            // Y-axis scale labels
            let y_max_display = if shared_y {
                shared_max as u64
            } else {
                // Show the largest visible series max
                [
                    (vis.show_dps, td.max_dps),
                    (vis.show_dtps, td.max_dtps),
                    (vis.show_hps, td.max_hps),
                    (vis.show_boss_heals, td.max_boss_hps),
                ]
                .iter()
                .filter(|(on, _)| *on)
                .map(|(_, m)| *m)
                .max()
                .unwrap_or(0)
                .max(1)
            };
            let mut labels = vec![
                label_at(
                    4.0,
                    0.0,
                    theme::format_number(y_max_display),
                    10.0,
                    theme::TEXT_MUTED,
                ),
                label_at(
                    4.0,
                    h / 2.0,
                    theme::format_number(y_max_display / 2),
                    10.0,
                    theme::TEXT_MUTED,
                ),
                label_at(4.0, h - 10.0, "0", 10.0, theme::TEXT_MUTED),
            ];

            // X-axis time labels, from the first whole interval at or after the view start
            let label_interval = if span > 300.0 {
                60.0
            } else if span > 120.0 {
                30.0
            } else if span > 30.0 {
                15.0
            } else {
                5.0
            };
            let mut plot = plot_layer();
            let mut t = (lo / label_interval).ceil() * label_interval;
            while t < lo + span {
                let frac = ((t - lo) / span) as f32;
                plot = plot.child(plot_label(
                    frac,
                    h - 12.0,
                    2.0,
                    format_encounter_time(t),
                    9.0,
                    white(0.3),
                ));
                t += label_interval;
            }
            labels.push(plot);
            chart_frame("timeline-chart-base", h, shape, labels)
        },
    );

    // Hover line and drag selection, as fractions of the plot width.
    let frac = |t: f64| ((t - lo) / span) as f32;
    let on_plot = |f: f32| (0.0..=1.0).contains(&f);
    let mut overlay = plot_layer();
    if let Some(f) = hover_idx
        .map(|idx| frac(idx as f64))
        .filter(|&f| on_plot(f))
    {
        overlay = overlay.child(plot_vline(f, white(0.6)));
    }
    if let Some((d_lo, d_hi)) = drag {
        let (a, b) = (frac(d_lo).clamp(0.0, 1.0), frac(d_hi).clamp(0.0, 1.0));
        if b > a {
            overlay = overlay.child(
                el().pin(None, Some(0.0), None, Some(0.0))
                    .left_frac(a)
                    .w_frac(b - a)
                    .fill(rgba8(100, 180, 255, 0.15)),
            );
        }
        for f in [frac(d_lo), frac(d_hi)].into_iter().filter(|&f| on_plot(f)) {
            overlay = overlay.child(plot_vline(f, rgba8(100, 180, 255, 0.7)));
        }
    }

    let n = td.buckets.len();
    el().key("timeline-chart")
        .w_full()
        .h(h)
        .child(base)
        .child(overlay)
        .on_pointer_move_local(move |s: &mut App, p: PointerEvent, tx: &mut Tx| {
            let second = second_at(p.x, p.w, lo, span);
            let idx = (second.floor() as usize).min(n.saturating_sub(1));
            if s.viewer_mut()
                .is_some_and(|v| v.timeline_hover == Some(idx))
            {
                tx.live_only(); // same bucket: nothing to redraw
                return;
            }
            send(s, tx, ViewerMessage::TimelineHover(Some(idx)));
        })
        .on_hover_change(|s: &mut App, inside: bool, tx: &mut Tx| {
            if !inside {
                send(s, tx, ViewerMessage::TimelineHover(None));
            }
        })
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            let second = second_at(d.x, d.w, lo, span);
            match d.phase {
                Phase::Down => send(s, tx, ViewerMessage::ZoomDragStart(second)),
                Phase::Move => {
                    let idx = (second.floor() as usize).min(n.saturating_sub(1));
                    send(s, tx, ViewerMessage::TimelineHover(Some(idx)));
                    send(s, tx, ViewerMessage::ZoomDragUpdate(second));
                }
                // A cancelled drag ends where it started, which commits nothing.
                Phase::Up if d.cancelled() => {
                    let start = second_at(d.start_x, d.w, lo, span);
                    send(s, tx, ViewerMessage::ZoomDragEnd(start));
                }
                Phase::Up => send(s, tx, ViewerMessage::ZoomDragEnd(second)),
            }
        })
}

// ── Alive count chart ───────────────────────────────────────────────────────

/// The alive-count sparkline below the main chart.
/// Static per data and zoom, so memoized: hover and drag elsewhere don't rebuild it.
pub(super) fn alive_chart(
    td: &TimelineData,
    data_version: impl std::hash::Hash,
    zoom: Option<(f64, f64)>,
) -> El {
    let zoom_bits = zoom.map(|(a, b)| (a.to_bits(), b.to_bits()));
    rune::memo("alive-chart-base", (data_version, zoom_bits), || {
        // Same x scale as `timeline_chart` (the fight's duration), so the two line up.
        let (lo, span) = view_range(zoom, td.duration);
        let (view_lo, view_span) = (lo as f32, span as f32);
        let y_max = td.raid_count.max(1) as f32;
        let vals: Vec<f32> = td
            .buckets
            .iter()
            .map(|b| b.alive_count as f32 / y_max)
            .collect();

        let shape = move |[w, h]: [f32; 2], _: f32| {
            let mut s = Shape::new();
            if vals.is_empty() || w < 2.0 || h < 2.0 {
                return s;
            }
            s = s.rect([0.0, 0.0, w, h], rgba8(0, 0, 0, 0.2));
            let x = |t: f32| x_at(w, view_lo, view_span, t);
            area_series(s, &vals, &x, plot_span(w), h, 0.25, theme::TIMELINE_ALIVE)
        };
        chart_frame("alive-chart", 40.0, shape, Vec::new())
    })
}

/// A filled area under a line through per-second values (0..=1 of `h`), bucket `i` at
/// second `i`. A lone bucket spans its second, so a 1-second fight still draws a line.
fn area_series(
    s: Shape,
    vals: &[f32],
    x: &impl Fn(f32) -> f32,
    (a, b): (f32, f32),
    h: f32,
    fill: f32,
    color: Color,
) -> Shape {
    let mut line: Vec<[f32; 2]> = vals
        .iter()
        .enumerate()
        .map(|(i, v)| [x(i as f32), h - v * h])
        .collect();
    if let Some(&[_, y]) = line.last()
        && line.len() == 1
    {
        line.push([x(1.0), y]);
    }
    let line = clip_x(&line, a, b);
    let (Some(first), Some(last)) = (line.first(), line.last()) else {
        return s;
    };
    let mut area = Vec::with_capacity(line.len() + 2);
    area.push([first[0], h]);
    area.extend_from_slice(&line);
    area.push([last[0], h]);
    s.fill(area, color.alpha(fill)).stroke(line, 1.5, color)
}

// ── Dispel Waterfall Chart ──────────────────────────────────────────────────

/// Height of each caster lane in the dispel waterfall.
pub(super) const DISPEL_LANE_HEIGHT: f32 = 18.0;

/// Dispel waterfall chart — one lane per caster with class-colored diamond marks
/// at each dispel timestamp. Casters are pre-sorted by count descending so the
/// most active dispeller appears on top.
pub(super) fn dispel_chart(
    td: &TimelineData,
    combatants: &HashMap<String, Combatant>,
    hover_second: Option<f64>,
    zoom: Option<(f64, f64)>,
) -> El {
    let (lo, span) = view_range(zoom, td.duration);
    let (view_lo, view_span) = (lo as f32, span as f32);
    let active = td.duration > 0.0;
    let height = td.dispel_casters.len() as f32 * DISPEL_LANE_HEIGHT;

    // Per lane: class color and the mark offsets.
    let lanes: Vec<(Color, Vec<f32>)> = td
        .dispel_casters
        .iter()
        .map(|caster| {
            let color = combatants
                .get(caster.as_str())
                .map_or(rgb8(128, 128, 128), |c| theme::class_color(&c.class));
            let marks = td
                .dispel_marks
                .iter()
                .filter(|m| m.caster == *caster)
                .map(|m| m.offset as f32)
                .collect();
            (color, marks)
        })
        .collect();

    let mut labels = Vec::new();
    for (lane_idx, (caster, (color, marks))) in td.dispel_casters.iter().zip(&lanes).enumerate() {
        let lane_y = lane_idx as f32 * DISPEL_LANE_HEIGHT;
        labels.push(label_at(
            4.0,
            lane_y + 2.0,
            caster.clone(),
            9.0,
            color.alpha(0.8),
        ));
        labels.push(right_label(
            lane_y + 2.0,
            marks.len().to_string(),
            color.alpha(0.6),
        ));
    }

    let shape = move |[w, h]: [f32; 2], _: f32| {
        let mut s = Shape::new();
        if !active || w < 2.0 || h < 2.0 || lanes.is_empty() {
            return s;
        }
        s = s.rect([0.0, 0.0, w, h], rgba8(0, 0, 0, 0.2));
        for (lane_idx, (color, marks)) in lanes.iter().enumerate() {
            let lane_y = lane_idx as f32 * DISPEL_LANE_HEIGHT;
            // Alternating row background for readability
            if lane_idx % 2 == 0 {
                s = s.rect([0.0, lane_y, w, DISPEL_LANE_HEIGHT], white(0.02));
            }
            let cy = lane_y + DISPEL_LANE_HEIGHT / 2.0;
            for &t in marks {
                let x = x_at(w, view_lo, view_span, t);
                if in_plot(w, x) {
                    s = diamond(s, x, cy, 3.0, *color);
                }
            }
        }
        // Hover line (shared time cursor with aura chart)
        if let Some(second) = hover_second {
            let x = x_at(w, view_lo, view_span, second as f32);
            if (CHART_LEFT_MARGIN..=CHART_LEFT_MARGIN + plot_w(w)).contains(&x) {
                s = vline(s, x, h, white(0.6));
            }
        }
        s
    };

    hover_seconds(
        chart_frame("dispel-chart", height, shape, labels),
        lo,
        span,
        active,
        ViewerMessage::AuraHover,
        |v| v.aura_hover_second,
    )
}

// ── Aura Waterfall Chart ───────────────────────────────────────────────────

/// A group of player lanes for one aura.
pub(super) struct AuraLaneGroup<'a> {
    pub aura_name: &'a str,
    pub color: Color,
    /// Unique players (sorted) who have intervals for this aura.
    pub players: Vec<&'a str>,
}

/// Height of the aura name header row.
const AURA_HEADER_HEIGHT: f32 = 16.0;
/// Height of each player lane within an aura group.
const AURA_LANE_HEIGHT: f32 = 18.0;

/// Compute the waterfall layout for the currently tracked auras.
///
/// Shared by `view_timeline_tab` (for height and tooltip) and `aura_chart`.
pub(super) fn build_aura_layout<'a>(
    td: &'a TimelineData,
    tracked: &'a HashSet<String>,
) -> Vec<AuraLaneGroup<'a>> {
    let mut aura_names: Vec<&String> = tracked
        .iter()
        .filter(|name| td.aura_intervals.contains_key(name.as_str()))
        .collect();
    aura_names.sort_by_key(|n| n.to_lowercase());

    aura_names
        .iter()
        .enumerate()
        .map(|(idx, aura_name)| {
            let color = theme::AURA_COLORS[idx % theme::AURA_COLORS.len()];
            let mut players: Vec<&str> = td.aura_intervals[aura_name.as_str()]
                .iter()
                .map(|iv| iv.player.as_str())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            players.sort_unstable();
            AuraLaneGroup {
                aura_name: aura_name.as_str(),
                color,
                players,
            }
        })
        .collect()
}

/// Compute the total chart height for the waterfall layout.
pub(super) fn aura_chart_height(layout: &[AuraLaneGroup<'_>]) -> f32 {
    layout
        .iter()
        .map(|g| AURA_HEADER_HEIGHT + g.players.len() as f32 * AURA_LANE_HEIGHT)
        .sum::<f32>()
        .max(AURA_LANE_HEIGHT)
}

/// One group of a waterfall: header color plus, per player lane, its bars `(start, end)`
/// and tick offsets.
struct WaterfallGroup {
    color: Color,
    /// Radius of tick diamonds in this group.
    tick_r: f32,
    lanes: Vec<Lane>,
}

/// Paint waterfall groups (header separators, lane stripes, bars, ticks) into `s`.
fn paint_waterfall(
    mut s: Shape,
    groups: &[WaterfallGroup],
    w: f32,
    view_lo: f32,
    view_span: f32,
) -> Shape {
    let mut y = 0.0;
    for g in groups {
        // Thin separator line under the header
        let sep_y = y + AURA_HEADER_HEIGHT - 1.0;
        s = s.line(
            [0.0, sep_y],
            [w, sep_y],
            1.0,
            LineCap::Butt,
            g.color.alpha(0.15),
        );
        y += AURA_HEADER_HEIGHT;
        for (i, (bars, ticks)) in g.lanes.iter().enumerate() {
            let lane_y = y + i as f32 * AURA_LANE_HEIGHT;
            if i % 2 == 0 {
                s = s.rect([0.0, lane_y, w, AURA_LANE_HEIGHT], white(0.02));
            }
            let (a, b) = plot_span(w);
            for &(start, end) in bars {
                let x0 = x_at(w, view_lo, view_span, start).max(a);
                let x1 = x_at(w, view_lo, view_span, end).min(b);
                if x1 < a || x0 > b {
                    continue;
                }
                let r = [x0, lane_y + 2.0, (x1 - x0).max(2.0), AURA_LANE_HEIGHT - 4.0];
                s = s.rect(r, g.color.alpha(0.55));
                s = rect_outline(s, r, g.color.alpha(0.8));
            }
            let cy = lane_y + AURA_LANE_HEIGHT / 2.0;
            for &t in ticks {
                let x = x_at(w, view_lo, view_span, t);
                if in_plot(w, x) {
                    s = diamond(s, x, cy, g.tick_r, g.color);
                }
            }
        }
        y += g.lanes.len() as f32 * AURA_LANE_HEIGHT;
    }
    s
}

/// Header and player-name labels for a waterfall, plus right-edge counts where given.
fn waterfall_labels<'a>(
    groups: impl Iterator<Item = (&'a str, Color, Vec<(&'a str, Option<usize>)>)>,
) -> Vec<El> {
    let mut labels = Vec::new();
    let mut y = 0.0;
    for (name, color, players) in groups {
        labels.push(label_at(2.0, y + 1.0, name, 11.0, color.alpha(0.7)));
        y += AURA_HEADER_HEIGHT;
        for (i, (player, count)) in players.iter().enumerate() {
            let lane_y = y + i as f32 * AURA_LANE_HEIGHT;
            labels.push(label_at(4.0, lane_y + 2.0, *player, 9.0, theme::TEXT_MUTED));
            if let Some(c) = count {
                labels.push(right_label(lane_y + 2.0, c.to_string(), color.alpha(0.6)));
            }
        }
        y += players.len() as f32 * AURA_LANE_HEIGHT;
    }
    labels
}

/// Aura waterfall: one lane per player per tracked aura, grouped under aura name
/// headers, with a bar for every gain→fade interval. Hover reports the second;
/// a press jumps the event log there.
pub(super) fn aura_chart(
    td: &TimelineData,
    layout: &[AuraLaneGroup<'_>],
    hover_second: Option<f64>,
    zoom: Option<(f64, f64)>,
) -> El {
    let (lo, span) = view_range(zoom, td.duration);
    let (view_lo, view_span) = (lo as f32, span as f32);
    let active = td.duration > 0.0;
    let height = aura_chart_height(layout);

    let groups: Vec<WaterfallGroup> = layout
        .iter()
        .map(|g| {
            let intervals = td
                .aura_intervals
                .get(g.aura_name)
                .map_or(&[][..], Vec::as_slice);
            WaterfallGroup {
                color: g.color,
                tick_r: 3.0,
                lanes: g
                    .players
                    .iter()
                    .map(|&p| (player_bars(intervals, p, |t| t), Vec::new()))
                    .collect(),
            }
        })
        .collect();
    let labels = waterfall_labels(layout.iter().map(|g| {
        (
            g.aura_name,
            g.color,
            g.players.iter().map(|&p| (p, None)).collect(),
        )
    }));

    let shape = move |[w, h]: [f32; 2], _: f32| {
        let mut s = Shape::new();
        if !active || w < 2.0 || h < 2.0 {
            return s;
        }
        s = s.rect([0.0, 0.0, w, h], rgba8(0, 0, 0, 0.2));
        s = paint_waterfall(s, &groups, w, view_lo, view_span);
        // Hover line (shared time cursor with main chart)
        if let Some(second) = hover_second {
            s = vline(s, x_at(w, view_lo, view_span, second as f32), h, white(0.6));
        }
        s
    };

    let chart = chart_frame("aura-chart", height, shape, labels);
    let chart = hover_seconds(chart, lo, span, active, ViewerMessage::AuraHover, |v| {
        v.aura_hover_second
    });
    click_to_jump(chart, lo, span, active)
}

/// `player`'s intervals as `(start, end)` bars, offsets mapped through `map`.
fn player_bars(
    intervals: &[AuraInterval],
    player: &str,
    map: impl Fn(f64) -> f64,
) -> Vec<(f32, f32)> {
    intervals
        .iter()
        .filter(|iv| iv.player == player)
        .map(|iv| (map(iv.start) as f32, map(iv.end) as f32))
        .collect()
}

// ── Consumable Waterfall Chart ─────────────────────────────────────────────

/// Height of each category header row in the consumable waterfall.
const CONSUME_HEADER_HEIGHT: f32 = AURA_HEADER_HEIGHT;
/// Height of each player lane within a consumable category group.
pub(super) const CONSUME_LANE_HEIGHT: f32 = AURA_LANE_HEIGHT;

/// A group of player lanes for one consumable category.
pub(super) struct ConsumeLaneGroup {
    pub category: ConsumableCategory,
    pub display_name: String,
    pub color: Color,
    /// Unique players (sorted) who have data for this category.
    pub players: Vec<String>,
    /// Whether this category has aura interval data (determines bar vs tick rendering in hybrid mode).
    pub has_intervals: bool,
}

/// Build the layout for the consumable waterfall chart.
///
/// In **Bars** mode (hybrid): categories whose items have aura intervals are
/// rendered as bars; categories with only instant-use items are rendered as
/// ticks.  In **Ticks** mode: all categories are rendered as tick marks.
pub(super) fn build_consume_layout(
    td: &TimelineData,
    tracked: &HashSet<ConsumableCategory>,
    mode: ConsumeViewMode,
) -> Vec<ConsumeLaneGroup> {
    let mut groups: Vec<ConsumeLaneGroup> = Vec::new();

    let mut sorted_categories: Vec<ConsumableCategory> = tracked
        .iter()
        .filter(|cat| td.available_consume_categories.contains(cat))
        .copied()
        .collect();
    sorted_categories.sort();

    for (idx, &category) in sorted_categories.iter().enumerate() {
        let color = theme::CONSUME_COLORS[idx % theme::CONSUME_COLORS.len()];
        let display_name = crate::consumable_data::category_display_name(category).to_string();

        // Determine if this category has aura intervals (for hybrid bar rendering).
        // An aura is "in this category" if its name appears in consume_aura_categories.
        let category_aura_names: Vec<&String> = td
            .consume_aura_categories
            .iter()
            .filter(|(_, cat)| **cat == category)
            .map(|(name, _)| name)
            .collect();

        let has_intervals = mode == ConsumeViewMode::Bars
            && category_aura_names
                .iter()
                .any(|name| td.aura_intervals.contains_key(name.as_str()));

        // Collect unique players for this category
        let mut players: HashSet<String> = HashSet::new();

        if has_intervals {
            // In bars mode with intervals: players from aura intervals
            for aura_name in &category_aura_names {
                if let Some(intervals) = td.aura_intervals.get(aura_name.as_str()) {
                    for iv in intervals {
                        players.insert(iv.player.clone());
                    }
                }
            }
        }

        // Always include players from consume marks for this category
        for mark in &td.consume_marks {
            if mark.category == category {
                players.insert(mark.player.clone());
            }
        }

        if players.is_empty() {
            continue;
        }

        let mut sorted_players: Vec<String> = players.into_iter().collect();
        sorted_players.sort_unstable();

        groups.push(ConsumeLaneGroup {
            category,
            display_name,
            color,
            players: sorted_players,
            has_intervals,
        });
    }

    groups
}

/// Compute the total chart height for the consumable waterfall layout.
pub(super) fn consume_chart_height(layout: &[ConsumeLaneGroup]) -> f32 {
    layout
        .iter()
        .map(|g| CONSUME_HEADER_HEIGHT + g.players.len() as f32 * CONSUME_LANE_HEIGHT)
        .sum::<f32>()
        .max(CONSUME_LANE_HEIGHT)
}

/// Bars and ticks for one player lane of a consumable category.
///
/// Bars mode: aura interval bars for the category's buffs (translated from
/// encounter-relative to consume-timeline offsets), plus ticks for instant-use
/// items without intervals. Ticks mode: a tick for every use.
fn consume_lane(td: &TimelineData, group: &ConsumeLaneGroup, player: &str, use_bars: bool) -> Lane {
    let marks = td
        .consume_marks
        .iter()
        .filter(|m: &&ConsumeMark| m.category == group.category && m.player == player);
    if !use_bars {
        return (Vec::new(), marks.map(|m| m.offset as f32).collect());
    }
    let segments = &td.consume_aura_offset_segments;
    let mut bars = Vec::new();
    for (aura_name, &cat) in &td.consume_aura_categories {
        if cat == group.category
            && let Some(intervals) = td.aura_intervals.get(aura_name.as_str())
        {
            bars.extend(player_bars(intervals, player, |t| {
                translate_aura_to_consume(t, segments)
            }));
        }
    }
    // Skip items that have aura intervals (already rendered as bars)
    let ticks = marks
        .filter(|m| !td.aura_intervals.contains_key(m.consumable.as_str()))
        .map(|m| m.offset as f32)
        .collect();
    (bars, ticks)
}

/// Consumable waterfall: interval bars for persistent buffs and diamond ticks
/// for instant-use items, with encounter boundaries in the background.
/// `height` is the element height (at least the layout's natural height).
#[allow(clippy::too_many_lines)] // single chart: encounter bounds, lanes, labels, handlers
pub(super) fn consume_chart(
    td: &TimelineData,
    layout: &[ConsumeLaneGroup],
    mode: ConsumeViewMode,
    hover_second: Option<f64>,
    zoom: Option<(f64, f64)>,
    height: f32,
) -> El {
    // Consume marks use session-relative time, not encounter-relative
    let duration = td.consume_duration;
    let (lo, span) = view_range(zoom, duration);
    let (view_lo, view_span) = (lo as f32, span as f32);
    let active = duration > 0.0;

    let groups: Vec<WaterfallGroup> = layout
        .iter()
        .map(|g| {
            let use_bars = g.has_intervals && mode == ConsumeViewMode::Bars;
            WaterfallGroup {
                color: g.color,
                // Instant-use ticks inside a bar group are drawn a touch smaller.
                tick_r: if use_bars { 3.5 } else { 4.0 },
                lanes: g
                    .players
                    .iter()
                    .map(|p| consume_lane(td, g, p, use_bars))
                    .collect(),
            }
        })
        .collect();

    let bounds: Vec<(f32, f32, bool)> = td
        .consume_encounter_bounds
        .iter()
        .map(|&(s, e, _, kill)| (s as f32, e as f32, kill))
        .collect();

    // Labels: group headers, player names, and tick counts (ticks-only lanes).
    let mut labels = waterfall_labels(layout.iter().zip(&groups).map(|(g, wg)| {
        let use_bars = g.has_intervals && mode == ConsumeViewMode::Bars;
        let players = g
            .players
            .iter()
            .zip(&wg.lanes)
            .map(|(p, (_, ticks))| {
                let count = (!use_bars && !ticks.is_empty()).then_some(ticks.len());
                (p.as_str(), count)
            })
            .collect();
        (g.display_name.as_str(), g.color, players)
    }));
    // Boss name labels at the top of each encounter start line
    let mut plot = plot_layer();
    for (enc_start, _, name, is_kill) in &td.consume_encounter_bounds {
        let frac = ((enc_start - lo) / span) as f32;
        if (0.0..=1.0).contains(&frac) {
            let color = if *is_kill {
                rgba8(100, 200, 100, 0.4)
            } else {
                rgba8(200, 100, 100, 0.4)
            };
            plot = plot.child(plot_label(frac, 1.0, 2.0, name.clone(), 8.0, color));
        }
    }
    labels.insert(0, plot);

    let shape = move |[w, h]: [f32; 2], _: f32| {
        let mut s = Shape::new();
        if !active || w < 2.0 || h < 2.0 {
            return s;
        }
        s = s.rect([0.0, 0.0, w, h], rgba8(0, 0, 0, 0.2));
        let (plot_lo, plot_hi) = (CHART_LEFT_MARGIN, CHART_LEFT_MARGIN + plot_w(w));
        let in_plot = |x: f32| (plot_lo..=plot_hi).contains(&x);

        // Encounter boundary lines (background): where fights are relative to usage.
        for &(start, end, is_kill) in &bounds {
            let x0 = x_at(w, view_lo, view_span, start);
            let x1 = x_at(w, view_lo, view_span, end);
            if x1 > plot_lo && x0 < plot_hi {
                let (a, b) = (x0.max(plot_lo), x1.min(plot_hi));
                s = s.rect([a, 0.0, b - a, h], white(0.03));
            }
            if in_plot(x0) {
                s = vline(s, x0, h, rgba8(100, 200, 100, 0.25));
            }
            if in_plot(x1) {
                let end_color = if is_kill {
                    rgba8(100, 200, 100, 0.25)
                } else {
                    rgba8(200, 100, 100, 0.25)
                };
                s = vline(s, x1, h, end_color);
            }
        }

        s = paint_waterfall(s, &groups, w, view_lo, view_span);

        // Hover line (shared time cursor)
        if let Some(second) = hover_second {
            let x = x_at(w, view_lo, view_span, second as f32);
            if in_plot(x) {
                s = vline(s, x, h, white(0.6));
            }
        }
        s
    };

    // No click-to-jump here: the Consumes tab has no event log, and this chart's seconds are
    // in its own (consume) time space, not the timeline log's.
    let chart = chart_frame("consume-chart", height, shape, labels);
    hover_seconds(chart, lo, span, active, ViewerMessage::ConsumeHover, |v| {
        v.consume_hover_second
    })
}

/// Translate an encounter-relative aura interval offset to a
/// consume-timeline-relative offset using the precomputed segments.
///
/// Each segment is `(aura_start, aura_end, consume_start)`. The translation
/// is: `consume_x = aura_x - seg.aura_start + seg.consume_start`.
///
/// Falls back to the raw offset if no matching segment is found (shouldn't
/// happen with well-formed data).
pub(super) fn translate_aura_to_consume(offset: f64, segments: &[(f64, f64, f64)]) -> f64 {
    for &(seg_start, seg_end, consume_start) in segments {
        if offset >= seg_start && offset <= seg_end {
            return offset - seg_start + consume_start;
        }
    }
    // Fallback: no matching segment (empty segments or out-of-range offset)
    offset
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn x_and_second_round_trip() {
        let (w, lo, span) = (510.0, 10.0, 100.0);
        // Plot is 400 wide starting at x=80; t=60 is halfway.
        assert!((x_at(w, lo, span, 60.0) - 280.0).abs() < 1e-3);
        assert!((second_at(280.0, w, f64::from(lo), f64::from(span)) - 60.0).abs() < 1e-3);
        // Clamped outside the plot.
        assert!((second_at(0.0, w, 10.0, 100.0) - 10.0).abs() < 1e-9);
        assert!((second_at(999.0, w, 10.0, 100.0) - 110.0).abs() < 1e-9);
    }

    #[test]
    fn area_series_draws_nothing_for_no_buckets_and_a_line_for_one() {
        let x = |t: f32| t * 10.0;
        let all = (0.0, 100.0);
        assert!(area_series(Shape::new(), &[], &x, all, 40.0, 0.2, Color::WHITE).is_empty());
        assert!(!area_series(Shape::new(), &[0.5], &x, all, 40.0, 0.2, Color::WHITE).is_empty());
    }

    #[test]
    fn clip_x_cuts_a_line_at_both_edges() {
        let pts = [[0.0, 0.0], [10.0, 10.0], [20.0, 0.0], [30.0, 10.0]];
        assert_eq!(
            clip_x(&pts, 5.0, 25.0),
            vec![[5.0, 5.0], [10.0, 10.0], [20.0, 0.0], [25.0, 5.0]]
        );
        // One segment spanning the whole range.
        assert_eq!(
            clip_x(&[[0.0, 0.0], [10.0, 10.0]], 2.0, 4.0),
            vec![[2.0, 2.0], [4.0, 4.0]]
        );
        assert!(clip_x(&pts, 40.0, 50.0).is_empty());
    }
}
