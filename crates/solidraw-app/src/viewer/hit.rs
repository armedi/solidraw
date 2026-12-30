//! Scene hit-testing in world space: laid-out boxes plus routed Bézier/polyline arrows.

use std::collections::BTreeSet;

use solidraw_core::{ElementKind, Node, NodeId, Point, PropName, Rect, SceneGraph, SourceLoc};
use solidraw_layout::LayoutResult;

/// Screen-space pointer slop used when picking arrows, in points.
pub const ARROW_HIT_TOLERANCE_PX: f64 = 6.0;

fn is_leaf_visual(graph: &SceneGraph, node: &Node) -> bool {
    // A box or cell holding other elements is a container: its content is picked first.
    let holds_elements = node.children().iter().any(|child| {
        graph
            .node(*child)
            .is_some_and(|child| child.kind() != ElementKind::TextNode)
    });
    !holds_elements
        && matches!(
            node.kind(),
            ElementKind::Box
                | ElementKind::Text
                | ElementKind::Th
                | ElementKind::Td
                | ElementKind::Svg
                | ElementKind::Image
        )
}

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

    // Leaf visuals win when the pointer is directly over a box/cell/media element (so an
    // arrow endpoint drawn on a box still picks the box). Arrows are then checked before
    // containers, because arrows paint on top of frames/canvases/flow graphs and must stay
    // pickable when nested inside a styled container.
    for id in order.iter().rev().copied() {
        if id == NodeId::ROOT {
            continue;
        }
        let Some(node) = graph.node(id) else {
            continue;
        };
        if !is_leaf_visual(graph, node) {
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
    if let Some((_, id)) = best {
        return Some(id);
    }

    for id in order.into_iter().rev() {
        if id == NodeId::ROOT {
            continue;
        }
        let Some(node) = graph.node(id) else {
            continue;
        };
        if node.kind() == ElementKind::Arrow || !is_hittable(node) || is_leaf_visual(graph, node) {
            continue;
        }
        if let Some(entry) = layout.get(id)
            && entry.rect.contains(world)
        {
            return Some(id);
        }
    }
    None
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
        if entry.rect.intersects(&marquee)
            && let Some(source) = node.source()
        {
            selected.insert(source.loc.clone());
        }
    }
    for (id, arrow) in &layout.arrows {
        let Some(node) = graph.node(*id) else {
            continue;
        };
        if arrow.bounds().intersects(&marquee)
            && let Some(source) = node.source()
        {
            selected.insert(source.loc.clone());
        }
    }
    selected
}
