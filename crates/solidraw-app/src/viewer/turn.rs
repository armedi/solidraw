//! Putting elements where `rotation` turns them.

use rune::El;
use solidraw_core::{NodeId, Rect, SceneGraph};
use solidraw_layout::{LayoutResult, Turn};

pub(super) trait Place {
    /// Position, size and turn an element so that it covers `rect` as drawn.
    fn place(&self, element: El, rect: Rect) -> El;
}

impl Place for Turn {
    fn place(&self, element: El, rect: Rect) -> El {
        let element = element.size(rect.w as f32, rect.h as f32);
        if self.is_none() {
            return element.absolute(rect.x as f32, rect.y as f32);
        }
        let center = self.point(rect.center());
        element
            .absolute(
                (center.x - rect.w * 0.5) as f32,
                (center.y - rect.h * 0.5) as f32,
            )
            .rotate(self.radians())
    }
}

/// Bounds of everything in the scene as drawn.
pub(super) fn drawn_bounds(graph: &SceneGraph, layout: &LayoutResult) -> Rect {
    // The root's own rectangle covers the scene before anything is turned.
    let boxes = layout
        .iter()
        .filter(|(id, _)| *id != NodeId::ROOT)
        .map(|(id, entry)| (id, entry.rect));
    let arrows = layout
        .arrows
        .iter()
        .map(|(id, arrow)| (*id, arrow.bounds()));
    boxes
        .chain(arrows)
        .map(|(id, rect)| Turn::of(graph, layout, id).bounds(rect))
        .reduce(|all, rect| all.union(&rect))
        .unwrap_or(layout.bounds)
}
