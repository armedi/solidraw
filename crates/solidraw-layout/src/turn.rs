//! Where `rotation` puts an element on the canvas.
//!
//! Layout keeps every box upright. An element is drawn turned about its own center together with
//! everything in it, so what is on the canvas is the layout moved by the turns of the element and
//! all its ancestors. Routing, drawing, picking and editing share this mapping.

use std::collections::BTreeMap;

use solidraw_core::{NodeId, Point, PropName, PropValue, Rect, SceneGraph};

use crate::references::ancestors_or_self;
use crate::result::{ComputedLayout, LayoutResult};

/// A clockwise rotation followed by a shift, from layout coordinates to canvas coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Turn {
    radians: f64,
    cos: f64,
    sin: f64,
    shift: Point,
}

impl Turn {
    pub const NONE: Self = Self {
        radians: 0.0,
        cos: 1.0,
        sin: 0.0,
        shift: Point { x: 0.0, y: 0.0 },
    };

    fn about(center: Point, degrees: f64) -> Self {
        let radians = degrees.to_radians();
        let mut turn = Self {
            radians,
            cos: radians.cos(),
            sin: radians.sin(),
            shift: Point::default(),
        };
        let moved = turn.vector(center);
        turn.shift = Point::new(center.x - moved.x, center.y - moved.y);
        turn
    }

    /// The turn `id` adds to its content when its center is at `center`.
    pub(crate) fn at(graph: &SceneGraph, id: NodeId, center: Option<Point>) -> Self {
        let degrees = graph
            .node(id)
            .and_then(|node| node.prop(&PropName::Rotation))
            .and_then(PropValue::as_degrees)
            .filter(|degrees| degrees.abs() > 1e-9);
        match (degrees, center) {
            (Some(degrees), Some(center)) => Self::about(center, degrees),
            _ => Self::NONE,
        }
    }

    /// Turns listed from the innermost element outward, as one.
    fn nested(turns: impl Iterator<Item = Self>) -> Self {
        turns
            .filter(|turn| !turn.is_none())
            .fold(Self::NONE, |inner, outer| outer.after(inner))
    }

    /// The turn that `id` itself adds to its content.
    pub fn own(graph: &SceneGraph, layout: &LayoutResult, id: NodeId) -> Self {
        let center = layout
            .get(id)
            .map(|entry| entry.rect.center())
            .or_else(|| layout.arrow(id).map(|arrow| arrow.bounds().center()));
        Self::at(graph, id, center)
    }

    /// The turn `id` is drawn with: its own and those of all its ancestors.
    pub fn of(graph: &SceneGraph, layout: &LayoutResult, id: NodeId) -> Self {
        Self::nested(ancestors_or_self(graph, id).map(|id| Self::own(graph, layout, id)))
    }

    /// How `id` is turned as seen from inside the parent of `viewer`. Exactly [`Turn::NONE`]
    /// when only ancestors of both are rotated.
    pub(crate) fn seen_from(
        graph: &SceneGraph,
        nodes: &BTreeMap<NodeId, ComputedLayout>,
        id: NodeId,
        viewer: NodeId,
    ) -> Self {
        let own = |id: NodeId| Self::at(graph, id, nodes.get(&id).map(|entry| entry.rect.center()));
        let around: Vec<NodeId> = ancestors_or_self(graph, viewer).skip(1).collect();
        let shared = ancestors_or_self(graph, id).find(|id| around.contains(id));
        let inside = |id: &NodeId| Some(*id) != shared;
        let there = Self::nested(ancestors_or_self(graph, id).take_while(inside).map(own));
        let here = Self::nested(around.iter().copied().take_while(inside).map(own));
        there.relative_to(here)
    }

    /// This turn as seen from inside an element drawn with `viewer`.
    pub(crate) fn relative_to(self, viewer: Self) -> Self {
        if viewer.is_none() {
            self
        } else {
            viewer.inverse().after(self)
        }
    }

    fn inverse(self) -> Self {
        let shift = self.undo_vector(self.shift);
        Self {
            radians: -self.radians,
            cos: self.cos,
            sin: -self.sin,
            shift: Point::new(-shift.x, -shift.y),
        }
    }

    fn after(self, inner: Self) -> Self {
        Self {
            radians: self.radians + inner.radians,
            cos: self.cos * inner.cos - self.sin * inner.sin,
            sin: self.sin * inner.cos + self.cos * inner.sin,
            shift: self.point(inner.shift),
        }
    }

    pub fn is_none(&self) -> bool {
        *self == Self::NONE
    }

    pub fn radians(&self) -> f32 {
        self.radians as f32
    }

    /// A layout distance, as drawn.
    pub fn vector(&self, v: Point) -> Point {
        Point::new(
            v.x * self.cos - v.y * self.sin,
            v.x * self.sin + v.y * self.cos,
        )
    }

    /// A drawn distance, in layout coordinates.
    pub fn undo_vector(&self, v: Point) -> Point {
        Point::new(
            v.x * self.cos + v.y * self.sin,
            v.y * self.cos - v.x * self.sin,
        )
    }

    /// Where a layout point is drawn.
    pub fn point(&self, p: Point) -> Point {
        let v = self.vector(p);
        Point::new(v.x + self.shift.x, v.y + self.shift.y)
    }

    /// The layout point drawn at `p`.
    pub fn undo_point(&self, p: Point) -> Point {
        self.undo_vector(Point::new(p.x - self.shift.x, p.y - self.shift.y))
    }

    /// Upright bounds of a layout rectangle as drawn.
    pub fn bounds(&self, rect: Rect) -> Rect {
        if self.is_none() {
            return rect;
        }
        Rect::from_points(corners(rect).map(|corner| self.point(corner))).unwrap_or(rect)
    }

    /// Whether a layout rectangle, as drawn, meets an upright rectangle on the canvas.
    pub fn meets(&self, rect: Rect, canvas: Rect) -> bool {
        // Two rectangles are apart only if a side of one of them separates them.
        self.bounds(rect).intersects(&canvas)
            && (self.is_none()
                || Rect::from_points(corners(canvas).map(|corner| self.undo_point(corner)))
                    .is_some_and(|canvas| canvas.intersects(&rect)))
    }
}

fn corners(rect: Rect) -> [Point; 4] {
    [
        Point::new(rect.x, rect.y),
        Point::new(rect.right(), rect.y),
        Point::new(rect.right(), rect.bottom()),
        Point::new(rect.x, rect.bottom()),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: Point, b: Point) {
        assert!(a.distance(b) < 1e-9, "{a:?} is not {b:?}");
    }

    #[test]
    fn nested_turns_apply_inside_out_and_undo() {
        let outer = Turn::about(Point::new(100.0, 100.0), 90.0);
        let inner = Turn::about(Point::new(150.0, 100.0), 90.0);
        let both = outer.after(inner);
        // Inner: (160,100) -> (150,110). Outer: -> (90,150).
        close(
            both.point(Point::new(160.0, 100.0)),
            Point::new(90.0, 150.0),
        );
        close(
            both.undo_point(Point::new(90.0, 150.0)),
            Point::new(160.0, 100.0),
        );
    }

    #[test]
    fn a_turned_rectangle_does_not_meet_its_empty_corners() {
        let turn = Turn::about(Point::new(50.0, 50.0), 45.0);
        let rect = Rect::new(0.0, 0.0, 100.0, 100.0);
        assert!(!turn.meets(rect, Rect::new(-20.0, -20.0, 25.0, 25.0)));
        assert!(turn.meets(rect, Rect::new(45.0, -15.0, 10.0, 10.0)));
    }
}
