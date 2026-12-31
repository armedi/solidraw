//! Placement of `<note anchor>` next to its target.

use std::collections::BTreeMap;

use solidraw_core::{NodeId, Point, PropName, PropValue, Rect, SceneGraph, Side};

use crate::arrows::solved_layout;
use crate::references::ancestors_or_self;
use crate::result::ComputedLayout;
use crate::style::NOTE_ANCHOR_MARGIN;
use crate::turn::Turn;

/// Sides tried, in order, when a note does not choose one.
const PREFERENCE: [Side; 4] = [Side::Right, Side::Bottom, Side::Left, Side::Top];

/// Notes already attached to each `(target, side)`, as one rectangle that
/// includes the target. The next note on that side goes beyond it.
pub(crate) type Attached = BTreeMap<(NodeId, Side), Rect>;

/// Rectangle for a note of the given size anchored to `target`.
pub(crate) fn place_note(
    graph: &SceneGraph,
    nodes: &BTreeMap<NodeId, ComputedLayout>,
    attached: &mut Attached,
    note: NodeId,
    target: NodeId,
    (w, h): (f64, f64),
) -> Rect {
    let Some((target, layout)) = solved_layout(graph, nodes, target) else {
        return Rect::new(0.0, 0.0, w, h);
    };
    let target_rect = Turn::seen_from(graph, nodes, target, note).bounds(layout.rect);
    let around: Vec<NodeId> = ancestors_or_self(graph, target).collect();
    // The room the note takes as drawn, when it has a rotation of its own.
    let drawn =
        Turn::at(graph, note, Some(Point::default())).bounds(Rect::new(-w / 2.0, -h / 2.0, w, h));
    let beside = |side: Side| {
        let (w, h) = (drawn.w, drawn.h);
        let base = attached
            .get(&(target, side))
            .map_or(target_rect, |taken| taken.union(&target_rect));
        let center = target_rect.center();
        let (x, y) = match side {
            Side::Top => (center.x - w / 2.0, base.y - NOTE_ANCHOR_MARGIN - h),
            Side::Bottom => (center.x - w / 2.0, base.bottom() + NOTE_ANCHOR_MARGIN),
            Side::Left => (base.x - NOTE_ANCHOR_MARGIN - w, center.y - h / 2.0),
            Side::Right | Side::Center => (base.right() + NOTE_ANCHOR_MARGIN, center.y - h / 2.0),
        };
        Rect::new(x, y, w, h)
    };
    let upright = |drawn: Rect| {
        let center = drawn.center();
        Rect::new(center.x - w / 2.0, center.y - h / 2.0, w, h)
    };
    let authored = graph
        .node(note)
        .and_then(|node| node.prop(&PropName::Side))
        .and_then(PropValue::as_str)
        .and_then(Side::parse)
        // `center` would cover the target; choose a side instead.
        .filter(|side| *side != Side::Center);
    let side = authored.unwrap_or_else(|| {
        let others: Vec<(Turn, Rect)> = nodes
            .iter()
            .filter(|(id, _)| !around.contains(id))
            .map(|(id, layout)| (Turn::seen_from(graph, nodes, *id, note), layout.rect))
            .collect();
        PREFERENCE
            .into_iter()
            .find(|side| {
                let rect = upright(beside(*side));
                let own = Turn::at(graph, note, Some(rect.center()));
                !others
                    .iter()
                    .any(|(turn, other)| turn.relative_to(own).meets(*other, rect))
            })
            .unwrap_or(PREFERENCE[0])
    });
    let rect = beside(side);
    attached
        .entry((target, side))
        .and_modify(|taken| *taken = taken.union(&rect))
        .or_insert(rect);
    upright(rect)
}
