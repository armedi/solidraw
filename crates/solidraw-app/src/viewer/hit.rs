//! Scene hit-testing in world space: laid-out boxes plus routed Bézier/polyline arrows.

use std::collections::BTreeSet;

use solidraw_core::{ElementKind, Node, NodeId, Point, PropName, Rect, SceneGraph, SourceLoc};
use solidraw_layout::{LayoutResult, Turn};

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
                | ElementKind::Svg
                | ElementKind::Mermaid
                | ElementKind::Image
        )
}

/// Whether a layout-only element handles anything itself. Layout containers draw
/// no background or border chrome, so only event handlers make them pickable.
fn is_styled(node: &Node) -> bool {
    let painted = matches!(node.kind(), ElementKind::Canvas)
        && (node.prop(&PropName::Fill).is_some() || node.prop(&PropName::Stroke).is_some());
    painted
        || node
            .props()
            .iter()
            .any(|(name, value)| value.is_handler() && name.as_str().starts_with("on"))
}

fn is_hittable(node: &Node) -> bool {
    match node.kind() {
        ElementKind::Box
        | ElementKind::Frame
        | ElementKind::Note
        | ElementKind::Text
        | ElementKind::Table
        | ElementKind::Tr
        | ElementKind::Svg
        | ElementKind::Mermaid
        | ElementKind::Image
        | ElementKind::Canvas => true,
        ElementKind::Arrow => false,
        ElementKind::Root | ElementKind::TextNode => false,
        _ => {
            // Layout-only containers become pickable when styled or carrying an event handler.
            is_styled(node)
        }
    }
}

/// Hit-test a world point against the scene's boxes and routed arrows.
///
/// Elements are checked in reverse document order, so the frontmost one wins and content wins
/// over the element that holds it. Arrows paint on top of containers and must stay pickable
/// inside them, so an arrow within reach wins over a container, but not over a leaf visual (an
/// arrow endpoint drawn on a box still picks the box). Arrows use `solidraw-core`'s exact
/// line/cubic Bézier distance test; `tolerance` is in world units (convert from screen slop by
/// dividing by the camera scale). Rotated elements are picked where they are drawn.
pub fn hit_test_world(
    graph: &SceneGraph,
    layout: &LayoutResult,
    world: Point,
    arrow_tolerance: f64,
) -> Option<NodeId> {
    let order: Vec<NodeId> = graph.descendants(NodeId::ROOT).collect();
    let mut under_pointer: Vec<NodeId> = order
        .into_iter()
        .rev()
        .filter(|id| {
            graph.node(*id).is_some_and(is_hittable)
                && layout.get(*id).is_some_and(|entry| {
                    entry
                        .rect
                        .contains(Turn::of(graph, layout, *id).undo_point(world))
                })
        })
        .collect();
    // Rows and tables are structural fallbacks: real cell content under the
    // pointer wins even when a spanning cell precedes a later sibling row.
    under_pointer.sort_by_key(|id| match graph.node(*id).map(|node| node.kind()) {
        Some(ElementKind::Tr) => 1,
        Some(ElementKind::Table) => 2,
        _ => 0,
    });
    let mut front = None;
    for id in under_pointer {
        let clear = graph
            .node(id)
            .is_some_and(|node| node.kind() == ElementKind::Canvas && !is_styled(node));
        match front {
            // What shows through an unpainted canvas is picked before the canvas, unless the
            // canvas lies in it.
            Some(canvas) => {
                let mut around = std::iter::successors(Some(canvas), |id| graph.parent(*id));
                if around.any(|outer| outer == id) {
                    break;
                }
                if !clear {
                    front = Some(id);
                    break;
                }
            }
            None => {
                front = Some(id);
                if !clear {
                    break;
                }
            }
        }
    }
    if let Some(id) = front
        && graph
            .node(id)
            .is_some_and(|node| is_leaf_visual(graph, node))
    {
        return Some(id);
    }

    let tolerance = if arrow_tolerance.is_finite() && arrow_tolerance >= 0.0 {
        arrow_tolerance
    } else {
        0.0
    };
    let mut best: Option<(f64, NodeId)> = None;
    for (id, arrow) in &layout.arrows {
        let world = Turn::of(graph, layout, *id).undo_point(world);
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
    best.map(|(_, id)| id).or(front)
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
        if Turn::of(graph, layout, id).meets(entry.rect, marquee)
            && let Some(source) = node.source()
        {
            selected.insert(source.loc.clone());
        }
    }
    for (id, arrow) in &layout.arrows {
        let Some(node) = graph.node(*id) else {
            continue;
        };
        if Turn::of(graph, layout, *id).meets(arrow.bounds(), marquee)
            && let Some(source) = node.source()
        {
            selected.insert(source.loc.clone());
        }
    }
    selected
}
