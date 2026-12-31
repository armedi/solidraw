//! Infinite canvas camera: an unbounded zoom/pan transform backed by Rune live bindings.

use std::cell::Cell;

use rune::{MagnifyEvent, Tx, WheelEvent};
use solidraw_core::{Point, Rect};

/// Smallest allowed zoom factor.
pub const MIN_SCALE: f32 = 0.25;
/// Largest allowed zoom factor.
pub const MAX_SCALE: f32 = 8.0;
/// Default room kept around fitted content, in viewport points.
pub const FIT_PADDING: f32 = 32.0;

fn finite_or(value: f32, fallback: f32) -> f32 {
    if value.is_finite() { value } else { fallback }
}

fn notch_factor(ticks: Option<f32>) -> Option<f32> {
    let ticks = ticks?;
    if !ticks.is_finite() || ticks == 0.0 {
        return None;
    }
    let factor = 1.2_f32.powf(ticks);
    (factor.is_finite() && factor > 0.0).then_some(factor)
}

/// A world-to-screen transform:
/// `screen = pan + world * scale`.
///
/// The matching Rune world layer is an unscaled-origin element bound to
/// [`ViewerCamera::live_offset`] and [`ViewerCamera::live_scale`], so panning changes only the
/// scalar live binding and resting text re-rasterizes crisply after the zoom settles.
pub struct ViewerCamera {
    scale: f32,
    pan: [f32; 2],
    viewport: Cell<[f32; 2]>,
    /// Screen-point spacing of the fine and coarse dot-grid layers.
    grid_spacing: Cell<[f32; 2]>,
    /// Live uniform scale bound to the world layer.
    pub live_scale: rune::Live<f32>,
    /// Live screen offset bound to the world layer.
    pub live_offset: rune::Live<[f32; 2]>,
    /// Live screen offset of the fine dot-grid tile.
    pub live_grid_fine_offset: rune::Live<[f32; 2]>,
    /// Live screen offset of the coarse dot-grid tile.
    pub live_grid_coarse_offset: rune::Live<[f32; 2]>,
}

fn grid_offset(pan: f32, spacing: f32) -> f32 {
    if pan.is_finite() && spacing.is_finite() && spacing > 0.0 {
        (pan + spacing * 0.5).rem_euclid(spacing)
    } else {
        0.0
    }
}

impl ViewerCamera {
    pub fn new(viewport: [f32; 2]) -> Self {
        Self {
            scale: 1.0,
            pan: [0.0, 0.0],
            viewport: Cell::new(viewport),
            grid_spacing: Cell::new([24.0, 48.0]),
            live_scale: rune::Live::new(1.0),
            live_offset: rune::Live::new([0.0, 0.0]),
            live_grid_fine_offset: rune::Live::new([
                grid_offset(0.0, 24.0),
                grid_offset(0.0, 24.0),
            ]),
            live_grid_coarse_offset: rune::Live::new([
                grid_offset(0.0, 48.0),
                grid_offset(0.0, 48.0),
            ]),
        }
    }

    /// Updates the screen-point spacing of the two dot-grid tile layers for the current zoom.
    pub fn set_grid_spacing(&self, fine: f32, coarse: f32) {
        let spacing = [fine, coarse];
        if spacing
            .iter()
            .all(|value| value.is_finite() && *value > 0.0)
            && self.grid_spacing.get() != spacing
        {
            self.grid_spacing.set(spacing);
            self.publish_grid_offsets();
        }
    }

    fn publish_grid_offsets(&self) {
        let [fine, coarse] = self.grid_spacing.get();
        self.live_grid_fine_offset.set([
            grid_offset(self.pan[0], fine),
            grid_offset(self.pan[1], fine),
        ]);
        self.live_grid_coarse_offset.set([
            grid_offset(self.pan[0], coarse),
            grid_offset(self.pan[1], coarse),
        ]);
    }

    pub fn scale(&self) -> f32 {
        self.scale
    }

    pub fn pan(&self) -> [f32; 2] {
        self.pan
    }

    pub fn viewport(&self) -> [f32; 2] {
        self.viewport.get()
    }

    /// Updates the measured viewport size used for fit and cursor-anchored zoom.
    pub fn set_viewport(&self, viewport: [f32; 2]) {
        if viewport[0].is_finite() && viewport[1].is_finite() {
            self.viewport
                .set([viewport[0].max(1.0), viewport[1].max(1.0)]);
        }
    }

    /// Stores the camera values and publishes them through the live bindings without a
    /// transaction (used by initial setup and tests).
    pub fn set_view(&mut self, scale: f32, pan: [f32; 2]) {
        let scale = self.clamp_scale(scale);
        let pan = [finite_or(pan[0], 0.0), finite_or(pan[1], 0.0)];
        self.scale = scale;
        self.pan = pan;
        self.live_scale.set(scale);
        self.live_offset.set(pan);
        self.publish_grid_offsets();
    }

    fn clamp_scale(&self, scale: f32) -> f32 {
        finite_or(scale, 1.0).clamp(MIN_SCALE, MAX_SCALE)
    }

    fn sync_live(&self, tx: &mut Tx, live_only: bool) {
        self.live_scale.set(self.scale);
        self.live_offset.set(self.pan);
        self.publish_grid_offsets();
        if live_only {
            tx.live_only();
        } else {
            tx.instant();
        }
    }

    pub fn screen_to_world(&self, at: [f32; 2]) -> [f32; 2] {
        let scale = self.scale.max(f32::EPSILON);
        [(at[0] - self.pan[0]) / scale, (at[1] - self.pan[1]) / scale]
    }

    pub fn world_to_screen(&self, at: [f32; 2]) -> [f32; 2] {
        [
            self.pan[0] + at[0] * self.scale,
            self.pan[1] + at[1] * self.scale,
        ]
    }

    pub fn world_rect_to_screen(&self, rect: Rect) -> [f32; 4] {
        let min = self.world_to_screen([rect.x as f32, rect.y as f32]);
        [
            min[0],
            min[1],
            (rect.w as f32 * self.scale).max(0.0),
            (rect.h as f32 * self.scale).max(0.0),
        ]
    }

    /// Zooms to `target_scale` (clamped) while keeping the world point under `anchor`
    /// (viewport points from top-left) stationary.
    pub fn zoom_at(&mut self, target_scale: f32, anchor: [f32; 2], tx: &mut Tx) -> bool {
        if target_scale.is_nan() || !anchor[0].is_finite() || !anchor[1].is_finite() {
            return false;
        }
        let next = self.clamp_scale(target_scale);
        if (next - self.scale).abs() <= f32::EPSILON {
            return false;
        }
        let world = self.screen_to_world(anchor);
        let pan = [anchor[0] - world[0] * next, anchor[1] - world[1] * next];
        self.scale = next;
        self.pan = pan;
        self.sync_live(tx, false);
        true
    }

    /// Zooms by `factor` about the viewport centre.
    pub fn zoom_by(&mut self, factor: f32, tx: &mut Tx) -> bool {
        if !factor.is_finite() || factor <= 0.0 {
            return false;
        }
        let viewport = self.viewport();
        self.zoom_at(
            self.scale * factor,
            [viewport[0] * 0.5, viewport[1] * 0.5],
            tx,
        )
    }

    /// Pans by a viewport delta. A pure pan uses only live bindings (`live_only`), so drags do
    /// not re-run layout.
    pub fn pan_by(&mut self, delta: [f32; 2], tx: &mut Tx, live_only: bool) -> bool {
        if !delta[0].is_finite() || !delta[1].is_finite() || delta == [0.0, 0.0] {
            return false;
        }
        self.pan = [self.pan[0] + delta[0], self.pan[1] + delta[1]];
        self.sync_live(tx, live_only);
        true
    }

    /// Fits a world-space rectangle into the padded viewport and centers it.
    pub fn fit_rect(&mut self, bounds: Rect, tx: &mut Tx) -> bool {
        let viewport = self.viewport();
        let pad = FIT_PADDING.min(viewport[0] * 0.25).min(viewport[1] * 0.25);
        let avail_w = (viewport[0] - pad * 2.0).max(1.0);
        let avail_h = (viewport[1] - pad * 2.0).max(1.0);
        let (scale, pan) = if bounds.w.is_finite()
            && bounds.h.is_finite()
            && bounds.w > 1.0e-6
            && bounds.h > 1.0e-6
        {
            let raw = (avail_w / bounds.w as f32).min(avail_h / bounds.h as f32);
            let scale = self.clamp_scale(raw);
            let cx = bounds.x as f32 + bounds.w as f32 * 0.5;
            let cy = bounds.y as f32 + bounds.h as f32 * 0.5;
            let pan = [
                viewport[0] * 0.5 - cx * scale,
                viewport[1] * 0.5 - cy * scale,
            ];
            (scale, pan)
        } else {
            (1.0, [viewport[0] * 0.5, viewport[1] * 0.5])
        };
        if (scale - self.scale).abs() <= f32::EPSILON && pan == self.pan {
            return false;
        }
        self.scale = scale;
        self.pan = pan;
        self.sync_live(tx, false);
        true
    }

    /// Wheel handling: plain wheel (including trackpad scroll and touch) pans; Shift+wheel pans
    /// horizontally; Ctrl/Cmd+wheel zooms anchored at the cursor.
    pub fn handle_wheel(&mut self, event: WheelEvent, tx: &mut Tx, live: bool) -> bool {
        if event.touch {
            if event.dx == 0.0 && event.dy == 0.0 {
                if live {
                    tx.live_only();
                } else {
                    tx.instant();
                }
                return true;
            }
            self.pan_by([event.dx, event.dy], tx, live);
            return true;
        }
        let mods = event.mods;
        if (mods.ctrl || mods.cmd) && !mods.alt {
            let factor = notch_factor(event.ticks).unwrap_or_else(|| {
                if event.dy.is_finite() {
                    (event.dy.clamp(-30.0, 30.0) / 100.0).exp()
                } else {
                    1.0
                }
            });
            self.zoom_at(self.scale * factor, [event.x, event.y], tx);
            return true;
        }
        if mods.shift {
            let dx = if event.dx != 0.0 {
                event.dx
            } else if let Some(unrouted) = event.unrouted_dy.filter(|dy| *dy != 0.0) {
                unrouted
            } else {
                event.dy
            };
            self.pan_by([dx, 0.0], tx, live);
            return true;
        }
        self.pan_by([event.dx, event.dy], tx, live);
        true
    }

    /// Trackpad/touchscreen pinch and synthetic Ctrl+wheel magnification zoom anchored at the
    /// pointer.
    pub fn handle_magnify(&mut self, event: MagnifyEvent, tx: &mut Tx, _live: bool) -> bool {
        let factor = notch_factor(event.ticks).unwrap_or_else(|| {
            if event.delta.is_finite() {
                (1.0 + event.delta).max(0.01)
            } else {
                1.0
            }
        });
        self.zoom_at(self.scale * factor, [event.x, event.y], tx);
        true
    }

    /// Zooms to `target_scale` (clamped) anchored on the viewport centre.
    pub fn zoom_to(&mut self, target_scale: f32, tx: &mut Tx) -> bool {
        let viewport = self.viewport();
        self.zoom_at(target_scale, [viewport[0] * 0.5, viewport[1] * 0.5], tx)
    }

    /// Converts a screen point to a world point as `solidraw_core::Point`.
    pub fn point_at_screen(&self, at: [f32; 2]) -> Point {
        let world = self.screen_to_world(at);
        Point::new(f64::from(world[0]), f64::from(world[1]))
    }
}
