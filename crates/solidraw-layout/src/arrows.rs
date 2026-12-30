//! `<arrow>` resolution: endpoints, sides, shared ports, routes and labels.

use std::collections::{BTreeMap, BTreeSet};
use std::f64::consts::{FRAC_PI_2, TAU};

use solidraw_core::{
    ArrowHead, Direction, ElementKind, NodeId, Path, Point, PropName, PropValue, Props, Rect,
    Route, SceneGraph, Side,
};

use crate::references::{
    Endpoint, References, ancestors_or_self, child_containing, common_ancestor, parse_point,
};
use crate::result::{ComputedLayout, LineRole, ResolvedShape, RoutedArrow};
use crate::route::{
    self, Blockers, CLEARANCE, Dir, Terminal, bezier, flatten, length_inside, ortho_points,
    path_is_clear, polyline, pull_taut, rounded_clear, spline,
};
use crate::style::{TextStyle, parse_px_prop};
use crate::table::to_output_lines;
use crate::text::{ShapedText, TextSystem, WrapMode};
use crate::turn::Turn;

/// Corner radius of `route="ortho"`.
const ORTHO_RADII: [f64; 3] = [8.0, 4.0, 2.0];
/// Corner radii tried when a curve has to go around something.
const CURVE_RADII: [f64; 5] = [64.0, 32.0, 16.0, 8.0, 4.0];
/// Largest distance between two arrows sharing a side.
const MAX_PORT_SPACING: f64 = 40.0;
/// Misalignment that a lone port gives way to, so the arrow runs straight.
const PORT_SLIDE: f64 = 16.0;
/// Padding around label text.
const LABEL_PADDING: (f64, f64) = (4.0, 2.0);

type Nodes = BTreeMap<NodeId, ComputedLayout>;

/// Shape an arrow's label. The size includes its padding.
pub(crate) fn shape_label(
    text: &mut TextSystem,
    props: &Props,
) -> Option<(ShapedText, TextStyle, (f64, f64))> {
    let label = props.get(&PropName::Label)?.as_str()?;
    if label.trim().is_empty() {
        return None;
    }
    let style = TextStyle::default().with_props(props);
    let shaped = text.shape(label, &style, None, WrapMode::None);
    let size = (
        shaped.width + 2.0 * LABEL_PADDING.0,
        shaped.height + 2.0 * LABEL_PADDING.1,
    );
    Some((shaped, style, size))
}

/// Main axis of a flow: whether it is horizontal, and whether ranks advance
/// toward smaller coordinates.
pub(crate) fn flow_axis(props: &Props) -> (bool, bool) {
    let direction = props
        .get(&PropName::Direction)
        .and_then(PropValue::as_str)
        .and_then(Direction::parse)
        .unwrap_or(Direction::Lr);
    match direction {
        Direction::Right | Direction::Lr => (true, false),
        Direction::Left => (true, true),
        Direction::Down | Direction::Tb => (false, false),
        Direction::Up => (false, true),
    }
}

/// One end of an arrow, in scene coordinates.
#[derive(Clone, Copy)]
struct End {
    node: Option<NodeId>,
    /// As seen from the arrow's parent. Zero-sized for an explicit point.
    rect: Rect,
    /// Box side the arrow attaches to, or the authored port of a point.
    side: Option<Side>,
    /// The other end lies inside this box, so the arrow leaves inward.
    inward: bool,
}

struct Pending {
    id: NodeId,
    route: Route,
    ends: [End; 2],
    /// Position of each end along its side, relative to the side's middle.
    offsets: [f64; 2],
    waypoints: Vec<Point>,
    /// Drawn outline of each end that is turned relative to the arrow.
    outlines: [Option<Vec<Point>>; 2],
    /// Turn of the arrow's parent. Arrows are only comparable within the same one.
    frame: Turn,
}

/// Route every attached arrow whose endpoints resolve.
pub(crate) fn route_arrows(
    graph: &SceneGraph,
    references: &References,
    text: &mut TextSystem,
    nodes: &Nodes,
) -> BTreeMap<NodeId, RoutedArrow> {
    let mut pending: Vec<Pending> = graph
        .descendants(NodeId::ROOT)
        .filter(|id| graph.node(*id).map(|n| n.kind()) == Some(ElementKind::Arrow))
        .filter_map(|id| prepare(graph, references, nodes, id))
        .collect();
    distribute_ports(&mut pending);

    let mut routed = BTreeMap::new();
    let mut in_the_way = Vec::new();
    let mut channels: Vec<(Turn, (Point, Point))> = Vec::new();
    for arrow in &pending {
        let Some(node) = graph.node(arrow.id) else {
            continue;
        };
        let found = obstacles(graph, references, nodes, arrow);
        let terminals = terminals(nodes, arrow, &found);
        // The bounds of a slanted end reach past its outline, so a direct line may enter them,
        // but not the outline.
        let slanted: Vec<NodeId> = (0..2)
            .filter(|end| arrow.outlines[*end].is_some())
            .filter(|end| !on_edge(terminals[*end].point, &arrow.ends[*end].rect))
            .filter_map(|end| arrow.ends[end].node)
            .collect();
        // A box that covers an endpoint is a backdrop, not an obstacle.
        let found: Vec<(NodeId, Rect)> = found
            .into_iter()
            .filter(|(owner, rect)| {
                arrow.ends.iter().any(|end| end.node == Some(*owner))
                    || !terminals
                        .iter()
                        .any(|t| strictly_inside(t.point, rect) || strictly_inside(t.lead, rect))
            })
            .collect();
        let boxes: Vec<Rect> = found.iter().map(|(_, rect)| *rect).collect();
        let in_line: Vec<Rect> = found
            .iter()
            .filter(|(owner, _)| !slanted.contains(owner))
            .map(|(_, rect)| *rect)
            .collect();
        let outlines: Vec<&[Point]> = (0..2)
            .filter(|end| {
                found
                    .iter()
                    .any(|(owner, _)| arrow.ends[*end].node == Some(*owner))
            })
            .filter_map(|end| arrow.outlines[end].as_deref())
            .collect();
        let around = Blockers {
            boxes: &boxes,
            outlines: &outlines,
        };
        let in_line = Blockers {
            boxes: &in_line,
            outlines: &outlines,
        };
        let near: Vec<(Point, Point)> = channels
            .iter()
            .filter(|(frame, _)| *frame == arrow.frame)
            .map(|(_, channel)| *channel)
            .collect();
        let (path, points) = draw(arrow, node.props(), &terminals, around, in_line, &near);
        if matches!(arrow.route, Route::Ortho | Route::Elbow) {
            channels.extend(
                points
                    .windows(2)
                    .map(|pair| (arrow.frame, (pair[0], pair[1]))),
            );
        }
        let head = |name: &PropName, default: ArrowHead| {
            node.prop(name)
                .and_then(PropValue::as_str)
                .and_then(ArrowHead::parse)
                .unwrap_or(default)
        };
        routed.insert(
            arrow.id,
            RoutedArrow {
                route: arrow.route,
                path,
                start_side: arrow.ends[0].side,
                end_side: arrow.ends[1].side,
                start_head: head(&PropName::StartHead, ArrowHead::None),
                end_head: head(&PropName::EndHead, ArrowHead::Arrow),
                label_rect: None,
                label_lines: Vec::new(),
            },
        );
        in_the_way.push(boxes);
    }

    let traces: Vec<Vec<Point>> = pending
        .iter()
        .filter_map(|arrow| routed.get(&arrow.id))
        .map(|arrow| flatten(&arrow.path))
        .collect();
    let mut labels: Vec<(Turn, Rect)> = Vec::new();
    for (index, (arrow, boxes)) in pending.iter().zip(&in_the_way).enumerate() {
        let Some((shaped, style, size)) = graph
            .node(arrow.id)
            .and_then(|node| shape_label(text, node.props()))
        else {
            continue;
        };
        let others: Vec<&[Point]> = traces
            .iter()
            .enumerate()
            .filter(|(other, _)| *other != index && pending[*other].frame == arrow.frame)
            .map(|(_, trace)| trace.as_slice())
            .collect();
        let near: Vec<Rect> = labels
            .iter()
            .filter(|(frame, _)| *frame == arrow.frame)
            .map(|(_, label)| *label)
            .collect();
        let rect = place_label(&traces[index], size, boxes, &near, &others);
        labels.push((arrow.frame, rect));
        let mut lines = shaped.lines;
        for line in &mut lines {
            // Center each line of a multi-line label.
            line.x += rect.x + (rect.w - line.width) / 2.0;
            line.y += rect.y + LABEL_PADDING.1;
            line.baseline += rect.y + LABEL_PADDING.1;
        }
        if let Some(result) = routed.get_mut(&arrow.id) {
            result.label_rect = Some(rect);
            result.label_lines = to_output_lines(&lines, &style, LineRole::Label);
        }
    }
    routed
}

fn on_edge(point: Point, rect: &Rect) -> bool {
    !rect.inflate(-0.5).contains(point)
}

fn strictly_inside(point: Point, rect: &Rect) -> bool {
    rect.inflate(-0.01).contains(point)
}

fn prepare(
    graph: &SceneGraph,
    references: &References,
    nodes: &Nodes,
    id: NodeId,
) -> Option<Pending> {
    let node = graph.node(id)?;
    // Points are authored in the parent's coordinates, like canvas children.
    let origin = node
        .parent()
        .and_then(|parent| solved_layout(graph, nodes, parent))
        .map_or(Point::default(), |(_, layout)| {
            Point::new(layout.content_rect.x, layout.content_rect.y)
        });
    let to_scene = |point: Point| Point::new(point.x + origin.x, point.y + origin.y);
    let resolve = |prop: &PropName| match references.endpoint(graph, id, prop).ok()? {
        Endpoint::Node(target) => {
            let (target, layout) = solved_layout(graph, nodes, target)?;
            let turn = Turn::seen_from(graph, nodes, target, id);
            let outline = (!turn.is_none()).then(|| {
                outline(layout)
                    .into_iter()
                    .map(|point| turn.point(point))
                    .collect::<Vec<_>>()
            });
            let rect = outline
                .as_ref()
                .and_then(|points| Rect::from_points(points.iter().copied()))
                .unwrap_or(layout.rect);
            Some((Some(target), rect, outline))
        }
        Endpoint::Point(point) => {
            let point = to_scene(point);
            Some((None, Rect::new(point.x, point.y, 0.0, 0.0), None))
        }
    };
    let (from, from_rect, from_outline) = resolve(&PropName::From)?;
    let (to, to_rect, to_outline) = resolve(&PropName::To)?;
    let waypoints: Vec<Point> = node
        .prop(&PropName::Waypoints)
        .and_then(PropValue::as_array)
        .unwrap_or_default()
        .iter()
        .filter_map(parse_point)
        .map(to_scene)
        .collect();

    // The flow whose ranks separate the two ends, if any.
    let flow = match (from, to) {
        (Some(from), Some(to)) => common_ancestor(graph, from, to).filter(|flow| {
            graph.node(*flow).map(|n| n.kind()) == Some(ElementKind::Flow)
                && child_containing(graph, *flow, from) != child_containing(graph, *flow, to)
        }),
        _ => None,
    };
    let horizontal = flow
        .and_then(|flow| graph.node(flow))
        .map(|flow| flow_axis(flow.props()).0);
    let in_flow = ancestors_or_self(graph, id)
        .any(|n| graph.node(n).map(|n| n.kind()) == Some(ElementKind::Flow));
    let route = node
        .prop(&PropName::Route)
        .and_then(PropValue::as_str)
        .and_then(Route::parse)
        .unwrap_or(if in_flow || flow.is_some() {
            Route::Ortho
        } else {
            Route::Straight
        });

    let is_ancestor = |outer: Option<NodeId>, inner: Option<NodeId>| match (outer, inner) {
        (Some(outer), Some(inner)) => {
            outer != inner && ancestors_or_self(graph, inner).any(|n| n == outer)
        }
        _ => false,
    };
    let inward = [is_ancestor(from, to), is_ancestor(to, from)];
    let as_rect = |point: &Point| Rect::new(point.x, point.y, 0.0, 0.0);
    let auto = if from.is_some() && from == to && waypoints.is_empty() {
        [Side::Right, Side::Top]
    } else if inward[0] || inward[1] {
        let (outer, inner) = if inward[0] {
            (from_rect, to_rect)
        } else {
            (to_rect, from_rect)
        };
        [nearest_side(&outer, &inner); 2]
    } else {
        let facing = [
            facing_side(
                &from_rect,
                &waypoints.first().map_or(to_rect, as_rect),
                horizontal,
            ),
            facing_side(
                &to_rect,
                &waypoints.last().map_or(from_rect, as_rect),
                horizontal,
            ),
        ];
        // Above and below a row is the rest of its table; use the open sides.
        let beside = |id: Option<NodeId>, rect: &Rect, other: &Rect, side: Side| {
            let kind = id.and_then(|id| graph.node(id)).map(|node| node.kind());
            match kind {
                Some(kind) if !is_table_part(kind) => side,
                Some(_) if other.center().x < rect.center().x => Side::Left,
                Some(_) => Side::Right,
                None => side,
            }
        };
        [
            beside(from, &from_rect, &to_rect, facing[0]),
            beside(to, &to_rect, &from_rect, facing[1]),
        ]
    };
    let port = |prop: &PropName| {
        node.prop(prop)
            .and_then(PropValue::as_str)
            .and_then(Side::parse)
            // `center` names no side; choose one automatically.
            .filter(|side| *side != Side::Center)
    };
    Some(Pending {
        id,
        route,
        ends: [
            End {
                node: from,
                rect: from_rect,
                side: port(&PropName::FromPort).or(from.map(|_| auto[0])),
                inward: inward[0],
            },
            End {
                node: to,
                rect: to_rect,
                side: port(&PropName::ToPort).or(to.map(|_| auto[1])),
                inward: inward[1],
            },
        ],
        offsets: [0.0; 2],
        waypoints,
        outlines: [from_outline, to_outline],
        // The root is never turned, so this is the turn of everything around the arrow.
        frame: node.parent().map_or(Turn::NONE, |parent| {
            Turn::seen_from(graph, nodes, parent, NodeId::ROOT)
        }),
    })
}

/// The layout of `id`, or of its closest ancestor that has one. Content the
/// table layout does not place individually attaches to its cell this way.
pub(crate) fn solved_layout<'a>(
    graph: &SceneGraph,
    nodes: &'a Nodes,
    id: NodeId,
) -> Option<(NodeId, &'a ComputedLayout)> {
    ancestors_or_self(graph, id).find_map(|n| nodes.get(&n).map(|layout| (n, layout)))
}

/// Side of `rect` that faces `other`: along the axis on which the boxes are
/// further apart, unless a flow's rank axis already separates them.
fn facing_side(rect: &Rect, other: &Rect, flow_horizontal: Option<bool>) -> Side {
    let gap_x = (other.x - rect.right()).max(rect.x - other.right());
    let gap_y = (other.y - rect.bottom()).max(rect.y - other.bottom());
    let (a, b) = (rect.center(), other.center());
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let horizontal = match flow_horizontal {
        Some(true) if gap_x >= 0.0 => true,
        Some(false) if gap_y >= 0.0 => false,
        _ if gap_x == gap_y => dx.abs() >= dy.abs(),
        _ => gap_x > gap_y,
    };
    match (horizontal, dx >= 0.0, dy >= 0.0) {
        (true, true, _) => Side::Right,
        (true, false, _) => Side::Left,
        (false, _, true) => Side::Bottom,
        (false, _, false) => Side::Top,
    }
}

fn nearest_side(outer: &Rect, inner: &Rect) -> Side {
    [
        (inner.x - outer.x, Side::Left),
        (outer.right() - inner.right(), Side::Right),
        (inner.y - outer.y, Side::Top),
        (outer.bottom() - inner.bottom(), Side::Bottom),
    ]
    .into_iter()
    .min_by(|a, b| a.0.total_cmp(&b.0))
    .map_or(Side::Left, |(_, side)| side)
}

/// Parts of a table touch each other and have no space of their own around.
fn is_table_part(kind: ElementKind) -> bool {
    matches!(
        kind,
        ElementKind::Thead
            | ElementKind::Tbody
            | ElementKind::Tr
            | ElementKind::Th
            | ElementKind::Td
    )
}

fn is_vertical_side(side: Side) -> bool {
    matches!(side, Side::Left | Side::Right)
}

/// Spread arrows that share a box side, ordered by where they lead so that
/// they do not cross right at the box.
fn distribute_ports(arrows: &mut [Pending]) {
    // (where the other end is along the side, arrow, end)
    type Port = (f64, usize, usize);
    let mut groups: BTreeMap<(NodeId, Side), Vec<Port>> = BTreeMap::new();
    for (index, arrow) in arrows.iter().enumerate() {
        for end in 0..2 {
            let (Some(node), Some(side)) = (arrow.ends[end].node, arrow.ends[end].side) else {
                continue;
            };
            let toward = if end == 0 {
                arrow.waypoints.first()
            } else {
                arrow.waypoints.last()
            }
            .copied()
            .unwrap_or_else(|| arrow.ends[1 - end].rect.center());
            let along = if is_vertical_side(side) {
                toward.y
            } else {
                toward.x
            };
            groups
                .entry((node, side))
                .or_default()
                .push((along, index, end));
        }
    }
    let mut alone = BTreeSet::new();
    for ((_, side), mut members) in groups {
        if let [(_, index, end)] = members.as_slice() {
            alone.insert((*index, *end));
        }
        members.sort_by(|a, b| {
            a.0.total_cmp(&b.0)
                .then_with(|| (a.1, a.2).cmp(&(b.1, b.2)))
        });
        let count = members.len() as f64;
        for (slot, (_, index, end)) in members.into_iter().enumerate() {
            let rect = arrows[index].ends[end].rect;
            let length = if is_vertical_side(side) {
                rect.h
            } else {
                rect.w
            };
            let spacing = (length / (count + 1.0)).min(MAX_PORT_SPACING);
            arrows[index].offsets[end] = (slot as f64 - (count - 1.0) / 2.0) * spacing;
        }
    }

    for (index, arrow) in arrows.iter_mut().enumerate() {
        let [Some(a), Some(b)] = arrow.ends.map(|end| end.side) else {
            continue;
        };
        let facing = Dir::outward(a) == Dir::outward(b).map(Dir::opposite);
        if !facing || !arrow.waypoints.is_empty() {
            continue;
        }
        let along = |end: usize| {
            let center = arrow.ends[end].rect.center();
            let middle = if is_vertical_side(a) {
                center.y
            } else {
                center.x
            };
            middle + arrow.offsets[end]
        };
        let shift = along(1) - along(0);
        for (end, shift) in [(0, shift), (1, -shift)] {
            let rect = arrow.ends[end].rect;
            let length = if is_vertical_side(a) { rect.h } else { rect.w };
            let offset = arrow.offsets[end] + shift;
            if alone.contains(&(index, end))
                && shift.abs() <= PORT_SLIDE
                && offset.abs() <= length / 4.0
            {
                arrow.offsets[end] = offset;
                break;
            }
        }
    }
}

/// How far the drawn outline is inside the bounding box, `offset` away from
/// the middle of a side with the given half length and depth.
fn outline_inset(
    shape: Option<&ResolvedShape>,
    offset: f64,
    half_length: f64,
    half_depth: f64,
) -> f64 {
    let offset = offset.abs().min(half_length);
    match shape {
        Some(ResolvedShape::Ellipse) if half_length > 0.0 => {
            half_depth * (1.0 - (1.0 - (offset / half_length).powi(2)).sqrt())
        }
        Some(ResolvedShape::Diamond) if half_length > 0.0 => half_depth * offset / half_length,
        Some(ResolvedShape::Rect { radius } | ResolvedShape::Pill { radius }) => {
            let into_corner = (offset - (half_length - radius)).max(0.0).min(*radius);
            radius - (radius * radius - into_corner * into_corner).sqrt()
        }
        _ => 0.0,
    }
}

/// Drawn outline of a box in its own coordinates, as a closed polygon.
pub(crate) fn outline(layout: &ComputedLayout) -> Vec<Point> {
    let rect = layout.rect;
    let center = rect.center();
    let arc = |center: Point, rx: f64, ry: f64, from: f64, to: f64, steps: u32| {
        (0..=steps).map(move |step| {
            let angle = from + (to - from) * f64::from(step) / f64::from(steps);
            Point::new(center.x + rx * angle.cos(), center.y + ry * angle.sin())
        })
    };
    match layout.resolved_shape {
        Some(ResolvedShape::Ellipse) => {
            arc(center, rect.w / 2.0, rect.h / 2.0, 0.0, TAU, 96).collect()
        }
        Some(ResolvedShape::Diamond) => vec![
            Point::new(rect.right(), center.y),
            Point::new(center.x, rect.bottom()),
            Point::new(rect.x, center.y),
            Point::new(center.x, rect.y),
        ],
        Some(ResolvedShape::Rect { radius } | ResolvedShape::Pill { radius }) if radius > 0.0 => [
            (rect.right() - radius, rect.bottom() - radius),
            (rect.x + radius, rect.bottom() - radius),
            (rect.x + radius, rect.y + radius),
            (rect.right() - radius, rect.y + radius),
        ]
        .into_iter()
        .zip(0..4)
        .flat_map(|((x, y), quarter)| {
            let from = FRAC_PI_2 * f64::from(quarter);
            arc(Point::new(x, y), radius, radius, from, from + FRAC_PI_2, 12)
        })
        .collect(),
        _ => vec![
            Point::new(rect.right(), rect.bottom()),
            Point::new(rect.x, rect.bottom()),
            Point::new(rect.x, rect.y),
            Point::new(rect.right(), rect.y),
        ],
    }
}

/// How far inside its bounds a turned outline is, going in from `edge` against `outward`.
fn turned_inset(outline: &[Point], edge: Point, outward: Dir) -> f64 {
    // (along the side, into the box), measured from the edge.
    let place = |point: Point| {
        let (x, y) = (point.x - edge.x, point.y - edge.y);
        match outward {
            Dir::Right => (y, -x),
            Dir::Left => (y, x),
            Dir::Down => (x, -y),
            Dir::Up => (x, y),
        }
    };
    outline
        .iter()
        .zip(outline.iter().cycle().skip(1))
        .filter_map(|(a, b)| {
            let ((a, depth_a), (b, depth_b)) = (place(*a), place(*b));
            if a.min(b) > 1e-6 || a.max(b) < -1e-6 {
                return None;
            }
            if (b - a).abs() < 1e-9 {
                return Some(depth_a.min(depth_b));
            }
            Some(depth_a + (depth_b - depth_a) * (-a / (b - a)).clamp(0.0, 1.0))
        })
        .reduce(f64::min)
        .unwrap_or(0.0)
        .max(0.0)
}

fn terminals(nodes: &Nodes, arrow: &Pending, obstacles: &[(NodeId, Rect)]) -> [Terminal; 2] {
    let mut out = [0, 1].map(|index| {
        let end = &arrow.ends[index];
        let Some(outward) = end.side.and_then(Dir::outward) else {
            let point = Point::new(end.rect.x, end.rect.y);
            return Terminal {
                point,
                exit: None,
                lead: point,
            };
        };
        let (rect, offset) = (end.rect, arrow.offsets[index]);
        let center = rect.center();
        let (edge, half_length, half_depth) = match outward {
            Dir::Right => (
                Point::new(rect.right(), center.y + offset),
                rect.h / 2.0,
                rect.w / 2.0,
            ),
            Dir::Left => (
                Point::new(rect.x, center.y + offset),
                rect.h / 2.0,
                rect.w / 2.0,
            ),
            Dir::Down => (
                Point::new(center.x + offset, rect.bottom()),
                rect.w / 2.0,
                rect.h / 2.0,
            ),
            Dir::Up => (
                Point::new(center.x + offset, rect.y),
                rect.w / 2.0,
                rect.h / 2.0,
            ),
        };
        let shape = end
            .node
            .and_then(|id| nodes.get(&id))
            .and_then(|layout| layout.resolved_shape.as_ref());
        let inset = match &arrow.outlines[index] {
            Some(outline) => turned_inset(outline, edge, outward),
            None => outline_inset(shape, offset, half_length, half_depth),
        };
        let exit = if end.inward {
            outward.opposite()
        } else {
            outward
        };
        // Meet halfway when another box is too close for a full lead-out.
        let probe = exit.step(edge, 2.0 * CLEARANCE);
        let room = obstacles
            .iter()
            .filter(|(owner, _)| Some(*owner) != end.node)
            .map(|(_, rect)| 2.0 * CLEARANCE - length_inside(edge, probe, rect))
            .fold(2.0 * CLEARANCE, f64::min);
        Terminal {
            point: outward.step(edge, -inset),
            exit: Some(exit),
            lead: exit.step(edge, room / 2.0),
        }
    });
    // Sub-pixel misalignment would show as a tiny kink in a straight run.
    let [start, end] = &mut out;
    if let (Some(a), Some(b)) = (start.exit, end.exit)
        && a == b.opposite()
        && arrow.waypoints.is_empty()
    {
        if matches!(a, Dir::Left | Dir::Right) && (start.point.y - end.point.y).abs() < 1.0 {
            end.point.y = start.point.y;
            end.lead.y = start.point.y;
        } else if matches!(a, Dir::Up | Dir::Down) && (start.point.x - end.point.x).abs() < 1.0 {
            end.point.x = start.point.x;
            end.lead.x = start.point.x;
        }
    }
    out
}

/// Boxes an arrow between `ends` has to avoid: every topmost node that does
/// not contain an end, plus text drawn directly by the containers that do.
fn obstacles(
    graph: &SceneGraph,
    references: &References,
    nodes: &Nodes,
    arrow: &Pending,
) -> Vec<(NodeId, Rect)> {
    let ends = &arrow.ends;
    let open: BTreeSet<NodeId> = ends
        .iter()
        .filter_map(|end| end.node)
        .flat_map(|id| ancestors_or_self(graph, id).skip(1))
        .chain([NodeId::ROOT])
        .collect();
    let mut out = Vec::new();
    // Anchored notes are drawn outside their parent, so visit them separately.
    let mut stack: Vec<NodeId> = references.anchors().keys().rev().copied().collect();
    stack.push(NodeId::ROOT);
    while let Some(id) = stack.pop() {
        let (Some(node), layout) = (graph.node(id), nodes.get(&id)) else {
            continue;
        };
        if open.contains(&id) {
            if let Some(layout) = layout {
                let turn = Turn::seen_from(graph, nodes, id, arrow.id);
                out.extend(
                    layout
                        .text_lines
                        .iter()
                        .map(|line| (id, turn.bounds(line.rect))),
                );
            }
            stack.extend(
                node.children()
                    .iter()
                    .rev()
                    .filter(|child| !references.is_out_of_flow(graph, **child)),
            );
            continue;
        }
        let is_end = ends.iter().any(|end| end.node == Some(id));
        // Cells touch each other, so an arrow to a cell has to cross some.
        if node.kind() == ElementKind::TextNode || (is_table_part(node.kind()) && !is_end) {
            continue;
        }
        if let Some(layout) = layout
            && layout.rect.w > 0.0
            && layout.rect.h > 0.0
        {
            let end = ends.iter().find(|end| end.node == Some(id));
            let rect = end.map_or_else(
                || Turn::seen_from(graph, nodes, id, arrow.id).bounds(layout.rect),
                |end| end.rect,
            );
            out.push((id, rect));
        }
    }
    out
}

/// Draw the route. Also returns the corner points of orthogonal routes.
fn draw(
    arrow: &Pending,
    props: &Props,
    terminals: &[Terminal; 2],
    around: Blockers,
    in_line: Blockers,
    channels: &[(Point, Point)],
) -> (Path, Vec<Point>) {
    let [start, end] = terminals;
    let ortho = |channels: &[(Point, Point)]| {
        ortho_points(start, &arrow.waypoints, end, around.boxes, channels)
    };
    let taut = || {
        let boxes = half_clear(in_line.boxes, terminals);
        let blockers = Blockers {
            boxes: &boxes,
            ..in_line
        };
        pull_taut(&ortho(&[]), blockers)
    };
    match arrow.route {
        Route::Ortho => {
            let points = ortho(channels);
            (rounded_clear(&points, &ORTHO_RADII, around), points)
        }
        Route::Elbow => {
            let points = ortho(channels);
            (polyline(&points), points)
        }
        Route::Straight => {
            let mut direct = vec![start.point];
            direct.extend_from_slice(&arrow.waypoints);
            direct.push(end.point);
            let path = polyline(&direct);
            if !arrow.waypoints.is_empty() || path_is_clear(&path, in_line) {
                return (path, direct);
            }
            let points = taut();
            (polyline(&points), points)
        }
        Route::Curve => {
            if !arrow.waypoints.is_empty() {
                return (spline(start, &arrow.waypoints, end), Vec::new());
            }
            let bend = parse_px_prop(props, &PropName::Bend).unwrap_or(0.0);
            let path = bezier(start, end, bend);
            // An authored bend is a decision, not something to correct.
            if bend != 0.0 || path_is_clear(&path, in_line) {
                return (path, Vec::new());
            }
            let points = taut();
            (rounded_clear(&points, &CURVE_RADII, around), Vec::new())
        }
    }
}

/// Obstacles with some margin, except where an end is already that close.
fn half_clear(boxes: &[Rect], terminals: &[Terminal; 2]) -> Vec<Rect> {
    boxes
        .iter()
        .map(|rect| {
            let wide = rect.inflate(CLEARANCE / 2.0);
            if terminals.iter().any(|t| wide.contains(t.point)) {
                *rect
            } else {
                wide
            }
        })
        .collect()
}

/// Put a label on its arrow, as close to the middle as possible without
/// covering a box, another label or another arrow.
fn place_label(
    trace: &[Point],
    (w, h): (f64, f64),
    boxes: &[Rect],
    labels: &[Rect],
    others: &[&[Point]],
) -> Rect {
    let length: f64 = trace.windows(2).map(|p| p[0].distance(p[1])).sum();
    let at = |fraction: f64| {
        let mut left = length * fraction;
        for pair in trace.windows(2) {
            let step = pair[0].distance(pair[1]);
            if step > 0.0 && left <= step {
                return pair[0].lerp(pair[1], left / step);
            }
            left -= step;
        }
        trace.last().copied().unwrap_or_default()
    };
    let covered = |rect: &Rect, other: &Rect| {
        let w = rect.right().min(other.right()) - rect.x.max(other.x);
        let h = rect.bottom().min(other.bottom()) - rect.y.max(other.y);
        w.max(0.0) * h.max(0.0)
    };
    let shifts = [
        (0.0, 0.0),
        (0.0, -(h / 2.0 + 4.0)),
        (0.0, h / 2.0 + 4.0),
        (w / 2.0 + 4.0, 0.0),
        (-(w / 2.0 + 4.0), 0.0),
    ];
    let mut best = (f64::INFINITY, Rect::default());
    for (dx, dy) in shifts {
        for step in 0..=8 {
            for sign in [1.0, -1.0] {
                let center = at(0.5 + sign * f64::from(step) * 0.05);
                let rect = Rect::new(center.x + dx - w / 2.0, center.y + dy - h / 2.0, w, h);
                let area: f64 = boxes
                    .iter()
                    .chain(labels)
                    .map(|other| covered(&rect, other))
                    .sum();
                let struck: f64 = others
                    .iter()
                    .flat_map(|other| other.windows(2))
                    .map(|pair| route::length_inside(pair[0], pair[1], &rect))
                    .sum();
                let cost = area * 100.0 + struck;
                if cost < 0.01 {
                    return rect;
                }
                if cost < best.0 {
                    best = (cost, rect);
                }
            }
        }
    }
    best.1
}
