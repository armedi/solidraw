//! Scene hit-testing in world space: laid-out boxes plus routed Bézier/polyline arrows.

use std::collections::BTreeSet;

use solidraw_core::{
    ElementKind, Node, NodeId, Point, PropName, Rect, SceneGraph, SourceLoc,
};
use solidraw_layout::LayoutResult;

/// Screen-space pointer slop used when picking arrows, in points.
pub const ARROW_HIT_TOLERANCE_PX: f64 = 6.0;

fn is_hittable(node: &Node) -> bool {
    match node.kind() {
        ElementKind::Box
        | ElementKind::Frame
        | ElementKind::Note
        | ElementKind::Text
        | ElementKind::Table
        | ElementKind::Th
        | ElementKind::Td
        | ElementKind::Svg
        | ElementKind::Image
        | ElementKind::Canvas => true,
        ElementKind::Arrow => false,
        ElementKind::Root | ElementKind::TextNode => false,
        _ => {
            // Layout-only containers become pickable when styled or carrying an event handler.
            node.prop(&PropName::Fill).is_some()
                || node.prop(&PropName::Stroke).is_some()
                || node
                    .props()
                    .iter()
                    .any(|(name, value)| value.is_handler() && name.as_str().starts_with("on"))
        }
    }
}

/// Hit-test a world point against the scene's boxes and routed arrows.
///
/// Boxes are checked in reverse document order so nested/topmost visual elements win. Arrows
/// are then checked with `solidraw-core`'s exact line/cubic Bézier distance test; `tolerance`
/// is in world units (convert from screen slop by dividing by the camera scale).
pub fn hit_test_world(
    graph: &SceneGraph,
    layout: &LayoutResult,
    world: Point,
    arrow_tolerance: f64,
) -> Option<NodeId> {
    let order: Vec<NodeId> = graph.descendants(NodeId::ROOT).collect();
    for id in order.into_iter().rev() {
        if id == NodeId::ROOT {
            continue;
        }
        let Some(node) = graph.node(id) else {
            continue;
        };
        if node.kind() == ElementKind::Arrow || !is_hittable(node) {
            continue;
        }
        if let Some(entry) = layout.get(id)
            && entry.rect.contains(world)
        {
            return Some(id);
        }
    }

    let tolerance = if arrow_tolerance.is_finite() && arrow_tolerance >= 0.0 {
        arrow_tolerance
    } else {
        0.0
    };
    let mut best: Option<(f64, NodeId)> = None;
    for (id, arrow) in &layout.arrows {
        let distance = if let Some(label) = arrow.label_rect
            && label.contains(world)
        {
            0.0
        } else {
            match arrow.path.nearest(world) {
                Some(hit) if hit.distance <= tolerance => hit.distance,
                _ => continue,
            }
        };
        if best.is_none_or(|(current, _)| distance < current) {
            best = Some((distance, *id));
        }
    }
    best.map(|(_, id)| id)
}

/// All attached visual nodes/arrows whose bounds intersect a world-space marquee rectangle.
pub fn marquee_hit(
    graph: &SceneGraph,
    layout: &LayoutResult,
    marquee: Rect,
) -> BTreeSet<SourceLoc> {
    let mut selected = BTreeSet::new();
    for id in graph.descendants(NodeId::ROOT) {
        let Some(node) = graph.node(id) else {
            continue;
        };
        if !is_hittable(node) {
            continue;
        }
        let Some(entry) = layout.get(id) else {
            continue;
        };
        if entry.rect.intersects(&marquee) {
            if let Some(source) = node.source() {
                selected.insert(source.loc.clone());
            }
        }
    }
    for (id, arrow) in &layout.arrows {
        let Some(node) = graph.node(*id) else {
            continue;
        };
        if arrow.bounds().intersects(&marquee) {
            if let Some(source) = node.source() {
                selected.insert(source.loc.clone());
            }
        }
    }
    selected
}

