//! Obstacle-avoiding connector geometry. Knows about points and rectangles
//! only; [`crate::arrows`] decides what is connected and what is in the way.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use solidraw_core::{CubicBezier, Path, PathSegment, Point, Rect, Side};

/// Distance a route keeps from the boxes it passes.
pub(crate) const CLEARANCE: f64 = 12.0;
/// Distance between parallel channels of different routes.
const CHANNEL: f64 = 8.0;
/// Extra path length one bend is worth.
const BEND_COST: f64 = 20.0;
/// Turning straight back is only ever a last resort.
const REVERSAL_COST: f64 = 1e6;
/// Per pixel inside a box: any detour around a box is cheaper than crossing it.
const BLOCKED_COST: f64 = 1e4;
/// Per pixel closer to a box than `CLEARANCE`.
const CROWDED_COST: f64 = 2.0;
/// Per pixel drawn on top of an earlier route.
const SHARED_COST: f64 = 3.0;
/// Circular-arc approximation constant for a cubic quarter turn.
const KAPPA: f64 = 0.552_284_749_8;
const EPS: f64 = 1e-6;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Dir {
    Right,
    Down,
    Left,
    Up,
}

impl Dir {
    const ALL: [Dir; 4] = [Dir::Right, Dir::Down, Dir::Left, Dir::Up];

    /// Outward direction of a box side. `Center` is not a side of its own.
    pub(crate) fn outward(side: Side) -> Option<Self> {
        match side {
            Side::Right => Some(Dir::Right),
            Side::Bottom => Some(Dir::Down),
            Side::Left => Some(Dir::Left),
            Side::Top => Some(Dir::Up),
            Side::Center => None,
        }
    }

    pub(crate) fn opposite(self) -> Self {
        Self::ALL[(self as usize + 2) % 4]
    }

    pub(crate) fn step(self, point: Point, distance: f64) -> Point {
        match self {
            Dir::Right => Point::new(point.x + distance, point.y),
            Dir::Down => Point::new(point.x, point.y + distance),
            Dir::Left => Point::new(point.x - distance, point.y),
            Dir::Up => Point::new(point.x, point.y - distance),
        }
    }
}

/// One end of a connector.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Terminal {
    pub point: Point,
    /// Direction pointing away from the terminal, when it sits on a box side.
    pub exit: Option<Dir>,
    /// Where a perpendicular lead-out ends; equals `point` without an exit.
    pub lead: Point,
}

/// Length of the segment `a..b` strictly inside `rect`.
pub(crate) fn length_inside(a: Point, b: Point, rect: &Rect) -> f64 {
    let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
    for (start, delta, low, high) in [
        (a.x, b.x - a.x, rect.x, rect.right()),
        (a.y, b.y - a.y, rect.y, rect.bottom()),
    ] {
        if delta.abs() < EPS {
            if start <= low + EPS || start >= high - EPS {
                return 0.0;
            }
        } else {
            let (t0, t1) = ((low - start) / delta, (high - start) / delta);
            enter = enter.max(t0.min(t1));
            leave = leave.min(t0.max(t1));
        }
    }
    (leave - enter).max(0.0) * a.distance(b)
}

/// Length of the segment `a..b` inside a convex polygon with its corners in
/// clockwise order, as drawn.
fn length_in_outline(a: Point, b: Point, outline: &[Point]) -> f64 {
    let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
    for (from, to) in outline.iter().zip(outline.iter().cycle().skip(1)) {
        let side = from.distance(*to);
        if side < EPS {
            continue;
        }
        // Distance to the inner side of this edge.
        let depth =
            |p: Point| ((to.x - from.x) * (p.y - from.y) - (to.y - from.y) * (p.x - from.x)) / side;
        let (start, delta) = (depth(a), depth(b) - depth(a));
        if delta.abs() < EPS {
            if start <= EPS {
                return 0.0;
            }
        } else if delta > 0.0 {
            enter = enter.max(-start / delta);
        } else {
            leave = leave.min(-start / delta);
        }
    }
    (leave - enter).max(0.0) * a.distance(b)
}

/// What a line keeps out of: boxes, and the outlines of slanted ends.
#[derive(Clone, Copy)]
pub(crate) struct Blockers<'a> {
    pub boxes: &'a [Rect],
    pub outlines: &'a [&'a [Point]],
}

impl Blockers<'_> {
    fn block(&self, a: Point, b: Point) -> bool {
        self.boxes
            .iter()
            .any(|rect| length_inside(a, b, rect) > 0.01)
            || self
                .outlines
                .iter()
                .any(|outline| length_in_outline(a, b, outline) > 0.01)
    }

    fn clear(&self, points: &[Point]) -> bool {
        !points.windows(2).any(|pair| self.block(pair[0], pair[1]))
    }
}

fn crosses(points: &[Point], rect: &Rect) -> bool {
    points
        .windows(2)
        .any(|pair| length_inside(pair[0], pair[1], rect) > 0.01)
}

// --- orthogonal search -------------------------------------------------------

/// Orthogonal polyline from `start` to `end` through `waypoints`.
pub(crate) fn ortho_points(
    start: &Terminal,
    waypoints: &[Point],
    end: &Terminal,
    obstacles: &[Rect],
    earlier: &[(Point, Point)],
) -> Vec<Point> {
    let mut points = vec![start.point, start.lead];
    let mut heading = start.exit;
    for waypoint in waypoints {
        let from = points[points.len() - 1];
        points.extend(search(from, heading, *waypoint, None, obstacles, earlier));
        points = simplify(&points);
        heading = last_heading(&points).or(heading);
    }
    let from = points[points.len() - 1];
    let arrive = end.exit.map(Dir::opposite);
    points.extend(search(from, heading, end.lead, arrive, obstacles, earlier));
    points.push(end.point);
    simplify(&points)
}

fn last_heading(points: &[Point]) -> Option<Dir> {
    let [.., a, b] = points else { return None };
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    Some(match (dx.abs() >= dy.abs(), dx >= 0.0, dy >= 0.0) {
        (true, true, _) => Dir::Right,
        (true, false, _) => Dir::Left,
        (false, _, true) => Dir::Down,
        (false, _, false) => Dir::Up,
    })
}

/// Search with only the obstacles that matter: start with none and add those
/// the route runs into until it is clear of all others. This keeps the grid
/// small in large scenes; `active` only grows, so the loop ends.
fn search(
    from: Point,
    heading: Option<Dir>,
    to: Point,
    arrive: Option<Dir>,
    obstacles: &[Rect],
    earlier: &[(Point, Point)],
) -> Vec<Point> {
    let mut active: Vec<usize> = Vec::new();
    loop {
        let rects: Vec<Rect> = active.iter().map(|index| obstacles[*index]).collect();
        let points = grid_search(from, heading, to, arrive, &rects, earlier);
        let known = active.len();
        for (index, rect) in obstacles.iter().enumerate() {
            if !active.contains(&index) && crosses(&points, &rect.inflate(CLEARANCE - 0.01)) {
                active.push(index);
            }
        }
        if active.len() == known {
            return points;
        }
    }
}

/// Candidate coordinates along one axis.
fn grid_lines(from: f64, to: f64, spans: impl Iterator<Item = (f64, f64)>) -> Vec<f64> {
    let mut edges = vec![from, to];
    let mut lines = Vec::new();
    for end in [from, to] {
        lines.extend([end - CLEARANCE, end, end + CLEARANCE]);
    }
    for (low, high) in spans {
        edges.extend([low, high]);
        lines.extend([low - CLEARANCE, high + CLEARANCE]);
    }
    // Middles of narrow corridors, where CLEARANCE does not fit.
    edges.sort_by(f64::total_cmp);
    lines.extend(edges.windows(2).map(|pair| (pair[0] + pair[1]) / 2.0));
    let middle = (from + to) / 2.0;
    lines.extend((-3..=3).map(|n| middle + f64::from(n) * CHANNEL));
    lines.sort_by(f64::total_cmp);
    lines.dedup_by(|a, b| (*a - *b).abs() < EPS);
    lines
}

fn nearest_line(lines: &[f64], value: f64) -> usize {
    let after = lines.partition_point(|line| *line < value);
    if after > 0 && (after == lines.len() || value - lines[after - 1] < lines[after] - value) {
        after - 1
    } else {
        after
    }
}

/// Dijkstra over `(grid point, heading)`.
fn grid_search(
    from: Point,
    heading: Option<Dir>,
    to: Point,
    arrive: Option<Dir>,
    obstacles: &[Rect],
    earlier: &[(Point, Point)],
) -> Vec<Point> {
    let xs = grid_lines(from.x, to.x, obstacles.iter().map(|r| (r.x, r.right())));
    let ys = grid_lines(from.y, to.y, obstacles.iter().map(|r| (r.y, r.bottom())));
    let (columns, rows) = (xs.len(), ys.len());
    let at = |cell: usize| Point::new(xs[cell % columns], ys[cell / columns]);
    let middle = from.lerp(to, 0.5);

    // Cost of the grid edge leaving each cell to the right and downward.
    let edge_costs = |vertical: bool| -> Vec<f64> {
        let mut costs = vec![f64::INFINITY; columns * rows];
        let lines = if vertical { &xs } else { &ys };
        let steps = if vertical { rows } else { columns };
        for (line, position) in lines.iter().enumerate() {
            let shared: Vec<(f64, f64)> = earlier
                .iter()
                .filter_map(|(a, b)| {
                    let (a, b) = if vertical {
                        ((a.x, a.y), (b.x, b.y))
                    } else {
                        ((a.y, a.x), (b.y, b.x))
                    };
                    let along = (a.0 - b.0).abs() < EPS && (a.0 - position).abs() < CHANNEL / 2.0;
                    along.then(|| (a.1.min(b.1), a.1.max(b.1)))
                })
                .collect();
            // Only boxes this grid line runs through can add to its cost.
            let near: Vec<(Rect, Rect)> = obstacles
                .iter()
                .map(|rect| (*rect, rect.inflate(CLEARANCE)))
                .filter(|(_, wide)| {
                    if vertical {
                        wide.x < *position && *position < wide.right()
                    } else {
                        wide.y < *position && *position < wide.bottom()
                    }
                })
                .collect();
            for step in 1..steps {
                let (cell, next) = if vertical {
                    ((step - 1) * columns + line, step * columns + line)
                } else {
                    (line * columns + step - 1, line * columns + step)
                };
                let (a, b) = (at(cell), at(next));
                let length = a.distance(b);
                // Among equal routes, turn halfway between the ends.
                let drift = if vertical {
                    (a.x - middle.x).abs()
                } else {
                    (a.y - middle.y).abs()
                };
                let mut cost = length * (1.0 + drift * 1e-5);
                for (rect, wide) in &near {
                    cost += BLOCKED_COST * length_inside(a, b, rect)
                        + CROWDED_COST * length_inside(a, b, wide);
                }
                let (low, high) = if vertical { (a.y, b.y) } else { (a.x, b.x) };
                for (start, end) in &shared {
                    cost += SHARED_COST * (high.min(*end) - low.max(*start)).max(0.0);
                }
                costs[cell] = cost;
            }
        }
        costs
    };
    let rightward = edge_costs(false);
    let downward = edge_costs(true);

    let start = nearest_line(&ys, from.y) * columns + nearest_line(&xs, from.x);
    let goal = nearest_line(&ys, to.y) * columns + nearest_line(&xs, to.x);
    let finish = columns * rows * 4;
    let mut costs = vec![f64::INFINITY; finish + 1];
    let mut previous = vec![usize::MAX; finish + 1];
    let mut queue = BinaryHeap::new();
    for dir in Dir::ALL {
        if heading.is_none_or(|heading| heading == dir) {
            let state = start * 4 + dir as usize;
            costs[state] = 0.0;
            queue.push(Reverse((Cost(0.0), state)));
        }
    }
    let turn = |from: Dir, to: Dir| {
        if from == to {
            0.0
        } else if from == to.opposite() {
            REVERSAL_COST
        } else {
            BEND_COST
        }
    };
    while let Some(Reverse((Cost(cost), state))) = queue.pop() {
        if state == finish {
            break;
        }
        if cost > costs[state] {
            continue;
        }
        let (cell, dir) = (state / 4, Dir::ALL[state % 4]);
        let mut relax = |next: usize, next_cost: f64| {
            if next_cost < costs[next] {
                costs[next] = next_cost;
                previous[next] = state;
                queue.push(Reverse((Cost(next_cost), next)));
            }
        };
        if cell == goal {
            relax(
                finish,
                cost + arrive.map_or(0.0, |arrive| turn(dir, arrive)),
            );
        }
        let (column, row) = (cell % columns, cell / columns);
        for next_dir in Dir::ALL {
            let (next, edge) = match next_dir {
                Dir::Right if column + 1 < columns => (cell + 1, rightward[cell]),
                Dir::Down if row + 1 < rows => (cell + columns, downward[cell]),
                Dir::Left if column > 0 => (cell - 1, rightward[cell - 1]),
                Dir::Up if row > 0 => (cell - columns, downward[cell - columns]),
                _ => continue,
            };
            relax(
                next * 4 + next_dir as usize,
                cost + edge + turn(dir, next_dir),
            );
        }
    }

    let mut points = vec![to];
    let mut state = previous[finish];
    while state != usize::MAX {
        points.push(at(state / 4));
        state = previous[state];
    }
    points.push(from);
    points.reverse();
    simplify(&points)
}

#[derive(Clone, Copy, PartialEq)]
struct Cost(f64);

impl Eq for Cost {}

impl PartialOrd for Cost {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Cost {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&other.0)
    }
}

/// Drop repeated points and the middle of straight runs.
fn simplify(points: &[Point]) -> Vec<Point> {
    let mut out: Vec<Point> = Vec::with_capacity(points.len());
    for point in points {
        if out.last().is_some_and(|last| last.distance(*point) < EPS) {
            continue;
        }
        if let [.., a, b] = out.as_slice() {
            let (ux, uy) = (b.x - a.x, b.y - a.y);
            let (vx, vy) = (point.x - b.x, point.y - b.y);
            let straight = (ux * vy - uy * vx).abs() < EPS * (1.0 + a.distance(*point));
            if straight && ux * vx + uy * vy > 0.0 {
                out.pop();
            }
        }
        out.push(*point);
    }
    out
}

// --- drawing polylines -------------------------------------------------------

/// Straight segments through `points`.
pub(crate) fn polyline(points: &[Point]) -> Path {
    rounded(points, 0.0)
}

/// Polyline with corners rounded by at most `radius`.
fn rounded(points: &[Point], radius: f64) -> Path {
    let mut path = Path::new(points.first().copied().unwrap_or_default());
    for (index, corner) in points.iter().enumerate().skip(1) {
        let Some(next) = points.get(index + 1) else {
            path = path.line_to(*corner);
            continue;
        };
        let before = points[index - 1];
        // Half of each leg at most, so neighbouring corners cannot overlap.
        let cut = radius
            .min(before.distance(*corner) / 2.0)
            .min(corner.distance(*next) / 2.0);
        if cut < 0.01 {
            path = path.line_to(*corner);
            continue;
        }
        let enter = corner.lerp(before, cut / corner.distance(before));
        let leave = corner.lerp(*next, cut / corner.distance(*next));
        path = path.line_to(enter).cubic_to(
            enter.lerp(*corner, KAPPA),
            leave.lerp(*corner, KAPPA),
            leave,
        );
    }
    path
}

/// Round corners with the first radius that does not cut into a box the sharp
/// polyline avoids.
pub(crate) fn rounded_clear(points: &[Point], radii: &[f64], blockers: Blockers) -> Path {
    let boxes: Vec<Rect> = blockers
        .boxes
        .iter()
        .filter(|rect| !crosses(points, rect))
        .copied()
        .collect();
    let avoided = Blockers {
        boxes: &boxes,
        ..blockers
    };
    radii
        .iter()
        .map(|radius| rounded(points, *radius))
        .find(|path| path_is_clear(path, avoided))
        .unwrap_or_else(|| polyline(points))
}

/// Replace runs of orthogonal corners by direct lines where nothing is in the
/// way.
pub(crate) fn pull_taut(points: &[Point], blockers: Blockers) -> Vec<Point> {
    let mut out = Vec::new();
    let mut index = 0;
    while index < points.len() {
        out.push(points[index]);
        index = (index + 2..points.len())
            .rev()
            .find(|far| !blockers.block(points[index], points[*far]))
            .unwrap_or(index + 1);
    }
    out
}

/// Polyline approximation of a path.
pub(crate) fn flatten(path: &Path) -> Vec<Point> {
    let mut points = vec![path.start];
    for segment in &path.segments {
        match *segment {
            PathSegment::Line { to } => points.push(to),
            PathSegment::Cubic { c1, c2, to } => {
                let curve = CubicBezier::new(points[points.len() - 1], c1, c2, to);
                points.extend((1..=16).map(|n| curve.point_at(f64::from(n) / 16.0)));
            }
        }
    }
    points
}

/// Whether a path stays outside everything it has to.
pub(crate) fn path_is_clear(path: &Path, blockers: Blockers) -> bool {
    blockers.clear(&flatten(path))
}

// --- curves ------------------------------------------------------------------

/// Single cubic leaving and entering along the terminals' exits. `bend` moves
/// the middle of the curve that many pixels to the right of travel.
pub(crate) fn bezier(start: &Terminal, end: &Terminal, bend: f64) -> Path {
    let (a, b) = (start.point, end.point);
    let distance = a.distance(b);
    let reach = (distance * 0.4).max(CLEARANCE * 2.0);
    let control = |own: &Terminal, other: Point| match own.exit {
        Some(dir) => dir.step(own.point, reach),
        None => own.point.lerp(other, 1.0 / 3.0),
    };
    let (mut c1, mut c2) = (control(start, b), control(end, a));
    if distance > EPS {
        // The middle of a cubic moves by 3/4 of what both controls move.
        let push = bend * 4.0 / 3.0 / distance;
        let (nx, ny) = (-(b.y - a.y) * push, (b.x - a.x) * push);
        c1 = Point::new(c1.x + nx, c1.y + ny);
        c2 = Point::new(c2.x + nx, c2.y + ny);
    }
    Path::new(a).cubic_to(c1, c2, b)
}

/// Smooth curve through every waypoint.
pub(crate) fn spline(start: &Terminal, waypoints: &[Point], end: &Terminal) -> Path {
    let mut points = vec![start.point];
    points.extend_from_slice(waypoints);
    points.push(end.point);
    points.dedup_by(|a, b| a.distance(*b) < EPS);
    let last = points.len() - 1;
    let mut path = Path::new(points[0]);
    for index in 0..last {
        let (a, b) = (points[index], points[index + 1]);
        let third = a.distance(b) / 3.0;
        // Catmull-Rom tangents inside, terminal exits at both ends.
        let along = |from: Point, to: Point, at: Point, sign: f64| {
            Point::new(
                at.x + sign * (to.x - from.x) / 6.0,
                at.y + sign * (to.y - from.y) / 6.0,
            )
        };
        let c1 = match (index, start.exit) {
            (0, Some(dir)) => dir.step(a, third),
            (0, None) => a.lerp(b, 1.0 / 3.0),
            _ => along(points[index - 1], b, a, 1.0),
        };
        let c2 = match (index + 1 == last, end.exit) {
            (true, Some(dir)) => dir.step(b, third),
            (true, None) => b.lerp(a, 1.0 / 3.0),
            _ => along(a, points[index + 2], b, -1.0),
        };
        path = path.cubic_to(c1, c2, b);
    }
    path
}
