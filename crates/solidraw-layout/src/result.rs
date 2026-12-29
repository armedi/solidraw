//! Output geometry for a solved scene layout.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use solidraw_core::{FontFamily, NodeId, Rect};

/// The resolved geometry of a scene (or subtree).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LayoutResult {
    /// Layout entry for every attached node that participates in layout.
    ///
    /// Detached nodes, `flow` nodes, `arrow` nodes and the subtrees of `flow`
    /// nodes are not included.
    pub nodes: BTreeMap<NodeId, ComputedLayout>,
    /// Union of all laid-out node rectangles in absolute scene coordinates.
    pub bounds: Rect,
}

impl LayoutResult {
    /// Look up a node's computed layout.
    pub fn get(&self, id: NodeId) -> Option<&ComputedLayout> {
        self.nodes.get(&id)
    }

    /// Alias for [`LayoutResult::get`].
    pub fn layout(&self, id: NodeId) -> Option<&ComputedLayout> {
        self.nodes.get(&id)
    }

    /// Whether the result contains a layout entry for `id`.
    pub fn contains(&self, id: NodeId) -> bool {
        self.nodes.contains_key(&id)
    }

    /// Iterate over `(node, layout)` pairs in deterministic node-id order.
    pub fn iter(&self) -> impl Iterator<Item = (NodeId, &ComputedLayout)> {
        self.nodes.iter().map(|(id, layout)| (*id, layout))
    }

    /// Translate every rectangle and text line by `(dx, dy)`.
    pub(crate) fn translate(&mut self, dx: f64, dy: f64) {
        if dx == 0.0 && dy == 0.0 {
            return;
        }
        for layout in self.nodes.values_mut() {
            layout.translate(dx, dy);
        }
        self.bounds = Rect::new(
            self.bounds.x + dx,
            self.bounds.y + dy,
            self.bounds.w,
            self.bounds.h,
        );
    }
}

/// Computed geometry for one scene node.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputedLayout {
    /// Absolute border-box rectangle.
    pub rect: Rect,
    /// Absolute content rectangle: the area inside padding, frame/table headers
    /// and box-shape insets where children and text are placed.
    pub content_rect: Rect,
    /// Text lines owned by this node, in layout order.
    ///
    /// Raw `#text` nodes own no lines; their drawing element (`text`, `box`,
    /// `th`/`td`, `frame` title, `table` title, …) owns them.
    pub text_lines: Vec<LaidOutLine>,
    /// Whether owned text extends outside `content_rect` (or its header band).
    pub clipped_text: bool,
    /// Resolved silhouette for the renderer, including clamped radii.
    pub resolved_shape: Option<ResolvedShape>,
}

impl ComputedLayout {
    pub(crate) fn translate(&mut self, dx: f64, dy: f64) {
        self.rect.x += dx;
        self.rect.y += dy;
        self.content_rect.x += dx;
        self.content_rect.y += dy;
        for line in &mut self.text_lines {
            line.rect.x += dx;
            line.rect.y += dy;
            line.baseline += dy;
        }
    }
}

/// Which part of a node a laid-out line belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LineRole {
    Body,
    Label,
    Title,
}

/// One wrapped line of shaped text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaidOutLine {
    /// Visual line text (without a trailing newline).
    pub text: String,
    /// Absolute line box.
    pub rect: Rect,
    /// Absolute baseline y coordinate.
    pub baseline: f64,
    /// Font size used to shape the line.
    pub font_size: f64,
    /// Line height used to lay out the line.
    pub line_height: f64,
    /// Resolved font weight.
    pub weight: u16,
    /// Resolved font family token.
    pub family: FontFamily,
    /// Text role within the owning node.
    pub role: LineRole,
}

/// A resolved node silhouette, with dimensions clamped to the node rectangle.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "shape", rename_all = "lowercase")]
pub enum ResolvedShape {
    Rect { radius: f64 },
    Pill { radius: f64 },
    Ellipse,
    Diamond,
    Cylinder { cap_height: f64 },
}

impl ResolvedShape {
    /// The semantic shape token before resolving radii.
    pub fn keyword(&self) -> solidraw_core::Shape {
        match self {
            ResolvedShape::Rect { .. } => solidraw_core::Shape::Rect,
            ResolvedShape::Pill { .. } => solidraw_core::Shape::Pill,
            ResolvedShape::Ellipse => solidraw_core::Shape::Ellipse,
            ResolvedShape::Diamond => solidraw_core::Shape::Diamond,
            ResolvedShape::Cylinder { .. } => solidraw_core::Shape::Cylinder,
        }
    }
}
