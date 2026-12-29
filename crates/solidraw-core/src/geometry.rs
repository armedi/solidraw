//! Geometry and arrow hit-testing helpers.

use serde::{Deserialize, Serialize};

/// A point in canvas coordinates.
#[derive(Copy, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    pub fn distance(self, other: Point) -> f64 {
        self.distance_sq(other).sqrt()
    }

    pub fn distance_sq(self, other: Point) -> f64 {
        let dx = self.x - other.x;
        let dy = self.y - other.y;
        dx * dx + dy * dy
    }

    pub fn lerp(self, other: Point, t: f64) -> Point {
        Point::new(
            self.x + (other.x - self.x) * t,
            self.y + (other.y - self.y) * t,
        )
    }
}

impl From<(f64, f64)> for Point {
    fn from((x, y): (f64, f64)) -> Self {
        Point::new(x, y)
    }
}

/// An axis-aligned rectangle.
#[derive(Copy, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub const fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { x, y, w, h }
    }

    /// Build a normalized rectangle from two arbitrary corners.
    pub fn from_corners(a: Point, b: Point) -> Self {
        let min_x = a.x.min(b.x);
        let min_y = a.y.min(b.y);
        let max_x = a.x.max(b.x);
        let max_y = a.y.max(b.y);
        Self::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }

    /// Bounding box of points, or `None` when the iterator is empty.
    pub fn from_points<I: IntoIterator<Item = Point>>(points: I) -> Option<Self> {
        let mut iter = points.into_iter();
        let first = iter.next()?;
        let mut min_x = first.x;
        let mut min_y = first.y;
        let mut max_x = first.x;
        let mut max_y = first.y;
        for point in iter {
            min_x = min_x.min(point.x);
            min_y = min_y.min(point.y);
            max_x = max_x.max(point.x);
            max_y = max_y.max(point.y);
        }
        Some(Self::new(min_x, min_y, max_x - min_x, max_y - min_y))
    }

    pub fn right(&self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.h
    }

    pub fn center(&self) -> Point {
        Point::new(self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    /// Inclusive point containment.
    pub fn contains(&self, point: Point) -> bool {
        point.x >= self.x
            && point.x <= self.right()
            && point.y >= self.y
            && point.y <= self.bottom()
    }

    /// Whether two rectangles overlap (touching edges count).
    pub fn intersects(&self, other: &Rect) -> bool {
        self.x <= other.right()
            && other.x <= self.right()
            && self.y <= other.bottom()
            && other.y <= self.bottom()
    }

    /// Smallest rectangle containing both.
    pub fn union(&self, other: &Rect) -> Rect {
        let min_x = self.x.min(other.x);
        let min_y = self.y.min(other.y);
        let max_x = self.right().max(other.right());
        let max_y = self.bottom().max(other.bottom());
        Rect::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }

    /// Expand (or shrink) by `amount` on each side, clamping size at zero.
    pub fn inflate(&self, amount: f64) -> Rect {
        Rect::new(
            self.x - amount,
            self.y - amount,
            (self.w + amount * 2.0).max(0.0),
            (self.h + amount * 2.0).max(0.0),
        )
    }

    /// Distance from a point to the rectangle; zero inside or on the edge.
    pub fn distance_to_point(&self, point: Point) -> f64 {
        let dx = if point.x < self.x {
            self.x - point.x
        } else if point.x > self.right() {
            point.x - self.right()
        } else {
            0.0
        };
        let dy = if point.y < self.y {
            self.y - point.y
        } else if point.y > self.bottom() {
            point.y - self.bottom()
        } else {
            0.0
        };
        (dx * dx + dy * dy).sqrt()
    }
}

/// Result of the closest-point query against a path or segment.
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PathHit {
    /// Euclidean distance from the query point to the hit point.
    pub distance: f64,
    /// Closest point on the path.
    pub point: Point,
    /// Zero-based segment index.
    pub segment: usize,
    /// Segment parameter in `0..=1`.
    pub t: f64,
}

fn nearest_hit_is_better(candidate: &PathHit, current: &PathHit) -> bool {
    if candidate.distance < current.distance {
        return true;
    }
    if candidate.distance > current.distance {
        return false;
    }
    candidate.segment < current.segment
        || (candidate.segment == current.segment && candidate.t < current.t)
}

/// Closest point on the line segment `a..b`.
pub fn nearest_on_segment(point: Point, a: Point, b: Point) -> PathHit {
    let ab_x = b.x - a.x;
    let ab_y = b.y - a.y;
    let len_sq = ab_x * ab_x + ab_y * ab_y;
    let t = if len_sq == 0.0 {
        0.0
    } else {
        let ap_x = point.x - a.x;
        let ap_y = point.y - a.y;
        ((ap_x * ab_x + ap_y * ab_y) / len_sq).clamp(0.0, 1.0)
    };
    let hit_point = a.lerp(b, t);
    PathHit {
        distance: point.distance(hit_point),
        point: hit_point,
        segment: 0,
        t,
    }
}

/// Closest point on a polyline. Returns `None` for an empty point list and a
/// point hit at that point for a single point.
pub fn nearest_on_polyline(point: Point, points: &[Point]) -> Option<PathHit> {
    let first = *points.first()?;
    if points.len() == 1 {
        return Some(PathHit {
            distance: point.distance(first),
            point: first,
            segment: 0,
            t: 0.0,
        });
    }
    let mut best: Option<PathHit> = None;
    for (index, pair) in points.windows(2).enumerate() {
        let mut candidate = nearest_on_segment(point, pair[0], pair[1]);
        candidate.segment = index;
        let replace = best
            .as_ref()
            .is_none_or(|current| nearest_hit_is_better(&candidate, current));
        if replace {
            best = Some(candidate);
        }
    }
    best
}

/// A cubic Bézier curve.
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CubicBezier {
    pub p0: Point,
    pub c1: Point,
    pub c2: Point,
    pub p3: Point,
}

impl CubicBezier {
    pub const fn new(p0: Point, c1: Point, c2: Point, p3: Point) -> Self {
        Self { p0, c1, c2, p3 }
    }

    pub fn point_at(&self, t: f64) -> Point {
        let mt = 1.0 - t;
        let mt2 = mt * mt;
        let t2 = t * t;
        let x = mt2 * mt * self.p0.x
            + 3.0 * mt2 * t * self.c1.x
            + 3.0 * mt * t2 * self.c2.x
            + t2 * t * self.p3.x;
        let y = mt2 * mt * self.p0.y
            + 3.0 * mt2 * t * self.c1.y
            + 3.0 * mt * t2 * self.c2.y
            + t2 * t * self.p3.y;
        Point::new(x, y)
    }

    /// Tight axis-aligned bounds from the curve extrema.
    pub fn bounds(&self) -> Rect {
        let (min_x, max_x) = cubic_axis_bounds(self.p0.x, self.c1.x, self.c2.x, self.p3.x);
        let (min_y, max_y) = cubic_axis_bounds(self.p0.y, self.c1.y, self.c2.y, self.p3.y);
        Rect::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }

    /// Closest point on the curve using dense sampling plus ternary refinement
    /// of every local minimum.
    pub fn nearest(&self, point: Point) -> PathHit {
        const SAMPLES: usize = 64;
        let eval = |t: f64| -> f64 { self.point_at(t).distance_sq(point) };

        let mut samples = [0.0_f64; SAMPLES + 1];
        for (index, slot) in samples.iter_mut().enumerate() {
            *slot = eval(index as f64 / SAMPLES as f64);
        }

        let mut best_t = 0.0_f64;
        let mut best_d2 = samples[0];
        let consider = |t: f64, d2: f64, best_t: &mut f64, best_d2: &mut f64| {
            if d2 < *best_d2 || (d2 == *best_d2 && t < *best_t) {
                *best_t = t;
                *best_d2 = d2;
            }
        };
        for (index, &d2) in samples.iter().enumerate().skip(1) {
            consider(index as f64 / SAMPLES as f64, d2, &mut best_t, &mut best_d2);
        }

        for index in 0..=SAMPLES {
            let is_minimum = (index == 0 || samples[index] <= samples[index - 1])
                && (index == SAMPLES || samples[index] <= samples[index + 1]);
            if !is_minimum {
                continue;
            }
            let mut lo = if index == 0 {
                0.0
            } else {
                (index - 1) as f64 / SAMPLES as f64
            };
            let mut hi = if index == SAMPLES {
                1.0
            } else {
                (index + 1) as f64 / SAMPLES as f64
            };
            for _ in 0..40 {
                let m1 = lo + (hi - lo) / 3.0;
                let m2 = hi - (hi - lo) / 3.0;
                if eval(m1) <= eval(m2) {
                    hi = m2;
                } else {
                    lo = m1;
                }
            }
            let t = (lo + hi) / 2.0;
            consider(t, eval(t), &mut best_t, &mut best_d2);
        }

        PathHit {
            distance: best_d2.sqrt(),
            point: self.point_at(best_t),
            segment: 0,
            t: best_t,
        }
    }
}

/// Free-function wrapper around [`CubicBezier::nearest`].
pub fn nearest_on_cubic(point: Point, bezier: &CubicBezier) -> PathHit {
    bezier.nearest(point)
}

fn cubic_axis_bounds(p0: f64, c1: f64, c2: f64, p3: f64) -> (f64, f64) {
    let mut min = p0.min(p3);
    let mut max = p0.max(p3);
    let mut consider = |t: f64| {
        if (0.0..=1.0).contains(&t) {
            let mt = 1.0 - t;
            let value =
                mt * mt * mt * p0 + 3.0 * mt * mt * t * c1 + 3.0 * mt * t * t * c2 + t * t * t * p3;
            min = min.min(value);
            max = max.max(value);
        }
    };

    let a = -p0 + 3.0 * c1 - 3.0 * c2 + p3;
    let b = 2.0 * (p0 - 2.0 * c1 + c2);
    let c = c1 - p0;
    const EPS: f64 = 1e-12;

    if a.abs() < EPS {
        if b.abs() >= EPS {
            consider(-c / b);
        }
    } else {
        let disc = b * b - 4.0 * a * c;
        if disc >= 0.0 {
            let root = disc.sqrt();
            consider((-b - root) / (2.0 * a));
            consider((-b + root) / (2.0 * a));
        }
    }
    (min, max)
}

/// One segment of a composite path.
#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PathSegment {
    Line { to: Point },
    Cubic { c1: Point, c2: Point, to: Point },
}

/// A path starting at `start` followed by line/cubic segments.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Path {
    pub start: Point,
    pub segments: Vec<PathSegment>,
}

impl Path {
    pub fn new(start: Point) -> Self {
        Self {
            start,
            segments: Vec::new(),
        }
    }

    pub fn line_to(mut self, to: Point) -> Self {
        self.segments.push(PathSegment::Line { to });
        self
    }

    pub fn cubic_to(mut self, c1: Point, c2: Point, to: Point) -> Self {
        self.segments.push(PathSegment::Cubic { c1, c2, to });
        self
    }

    /// Closest point on any segment. A path with no segments returns `None`.
    pub fn nearest(&self, point: Point) -> Option<PathHit> {
        if self.segments.is_empty() {
            return None;
        }
        let mut current = self.start;
        let mut best: Option<PathHit> = None;
        for (index, segment) in self.segments.iter().enumerate() {
            let mut candidate = match *segment {
                PathSegment::Line { to } => nearest_on_segment(point, current, to),
                PathSegment::Cubic { c1, c2, to } => {
                    CubicBezier::new(current, c1, c2, to).nearest(point)
                }
            };
            candidate.segment = index;
            let replace = best
                .as_ref()
                .is_none_or(|current| nearest_hit_is_better(&candidate, current));
            if replace {
                best = Some(candidate);
            }
            current = match *segment {
                PathSegment::Line { to } | PathSegment::Cubic { to, .. } => to,
            };
        }
        best
    }

    /// Nearest hit within `tolerance` pixels.
    pub fn hit_test(&self, point: Point, tolerance: f64) -> Option<PathHit> {
        let hit = self.nearest(point)?;
        (hit.distance <= tolerance.max(0.0)).then_some(hit)
    }

    /// Tight bounds of the drawn path. A path with no segments has a
    /// zero-sized box at `start`.
    pub fn bounds(&self) -> Rect {
        let mut min_x = self.start.x;
        let mut min_y = self.start.y;
        let mut max_x = self.start.x;
        let mut max_y = self.start.y;
        let mut include = |rect: Rect| {
            min_x = min_x.min(rect.x);
            min_y = min_y.min(rect.y);
            max_x = max_x.max(rect.right());
            max_y = max_y.max(rect.bottom());
        };
        let mut current = self.start;
        for segment in &self.segments {
            match *segment {
                PathSegment::Line { to } => {
                    include(Rect::from_corners(current, to));
                    current = to;
                }
                PathSegment::Cubic { c1, c2, to } => {
                    include(CubicBezier::new(current, c1, c2, to).bounds());
                    current = to;
                }
            }
        }
        Rect::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }
}
