//! Output geometry for a solved scene layout.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use solidraw_core::{Align, ArrowHead, FontFamily, NodeId, Path, Rect, Route, Side, TableBorders};

/// The resolved geometry of a scene (or subtree).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LayoutResult {
    /// Layout entry for every attached node that participates in layout.
    ///
    /// Detached nodes are not included. Neither are `arrow` nodes, which have
    /// no box; see [`LayoutResult::arrows`].
    pub nodes: BTreeMap<NodeId, ComputedLayout>,
    /// Routed geometry of every attached arrow whose endpoints resolve.
    #[serde(default)]
    pub arrows: BTreeMap<NodeId, RoutedArrow>,
    /// Structured layout metadata for every laid-out `<table>`.
    #[serde(default)]
    pub tables: BTreeMap<NodeId, TableLayout>,
    /// Union of all node rectangles, arrow paths and arrow labels in absolute
    /// scene coordinates.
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

    /// Look up the routed geometry of an arrow.
    pub fn arrow(&self, id: NodeId) -> Option<&RoutedArrow> {
        self.arrows.get(&id)
    }

    /// Look up structured table metadata for a table node.
    pub fn table(&self, id: NodeId) -> Option<&TableLayout> {
        self.tables.get(&id)
    }

    /// Look up the column metadata for a cell node in any table.
    pub fn column_for_cell(&self, cell_id: NodeId) -> Option<&TableColumnLayout> {
        for table in self.tables.values() {
            if let Some(cell) = table.cell(cell_id)
                && let Some(column) = table.columns.get(cell.column)
            {
                return Some(column);
            }
        }
        None
    }

    /// Whether the result contains a layout entry for `id`.
    pub fn contains(&self, id: NodeId) -> bool {
        self.nodes.contains_key(&id)
    }

    /// Iterate over `(node, layout)` pairs in deterministic node-id order.
    pub fn iter(&self) -> impl Iterator<Item = (NodeId, &ComputedLayout)> {
        self.nodes.iter().map(|(id, layout)| (*id, layout))
    }

    /// Merge a solved subtree into this result, keeping every table's metadata.
    pub(crate) fn absorb(&mut self, other: LayoutResult) {
        self.nodes.extend(other.nodes);
        self.arrows.extend(other.arrows);
        self.tables.extend(other.tables);
    }

    /// Translate every rectangle and text line of a subtree by `(dx, dy)`.
    /// Arrows are routed after all subtrees are placed, so there are none yet.
    pub(crate) fn translate(&mut self, dx: f64, dy: f64) {
        if dx == 0.0 && dy == 0.0 {
            return;
        }
        for layout in self.nodes.values_mut() {
            layout.translate(dx, dy);
        }
        for table in self.tables.values_mut() {
            table.translate(dx, dy);
        }
        self.bounds = Rect::new(
            self.bounds.x + dx,
            self.bounds.y + dy,
            self.bounds.w,
            self.bounds.h,
        );
    }
}

/// Structured geometry and styling flags for a laid-out `<table>`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableLayout {
    /// Column track geometry in absolute scene coordinates.
    pub columns: Vec<TableColumnLayout>,
    /// Rows in visual order, including the synthesized header row when present.
    pub rows: Vec<TableRowLayout>,
    /// Whether alternating body rows are striped.
    pub striped: bool,
    /// Resolved divider mode.
    pub borders: TableBorders,
}

impl TableLayout {
    pub(crate) fn translate(&mut self, dx: f64, dy: f64) {
        for column in &mut self.columns {
            column.x += dx;
        }
        for row in &mut self.rows {
            row.rect.x += dx;
            row.rect.y += dy;
        }
    }

    /// Find the cell metadata that owns `node_id`, if it is a table cell.
    pub fn cell(&self, node_id: NodeId) -> Option<&TableCellLayout> {
        self.rows
            .iter()
            .flat_map(|row| row.cells.iter())
            .find(|cell| cell.node_id == node_id)
    }
}

/// One column track of a table.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableColumnLayout {
    /// Absolute x coordinate of the track's left edge.
    pub x: f64,
    /// Track width.
    pub w: f64,
    /// Column default text color token, if authored.
    pub color: Option<String>,
    /// Column default horizontal alignment, if authored.
    pub align: Option<Align>,
}

/// One row of a table.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRowLayout {
    /// Scene node id of the `<tr>`, or `None` for the synthesized header row.
    pub node_id: Option<NodeId>,
    /// Absolute row rectangle.
    pub rect: Rect,
    /// Row role.
    pub kind: TableRowKind,
    /// Row background fill token, if authored on `<tr>`.
    pub fill: Option<String>,
    /// Whether this row uses the striped body background.
    pub striped: bool,
    /// Cells placed in this row, in column order.
    #[serde(default)]
    pub cells: Vec<TableCellLayout>,
}

/// Semantic role of a table row.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TableRowKind {
    Header,
    Body,
    Section,
    Footer,
}

/// Placement of one cell within a table grid.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCellLayout {
    /// The cell primitive's scene node id.
    pub node_id: NodeId,
    /// Zero-based starting column.
    pub column: usize,
    /// Zero-based row index within [`TableLayout::rows`].
    pub row: usize,
    pub col_span: usize,
    pub row_span: usize,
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
    /// `table` title/header, `frame` title, …) owns them.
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

/// A routed connector in absolute scene coordinates.
///
/// Serializes flat: the path contributes `start` and `segments`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutedArrow {
    /// The authored route, or the default for the arrow's context.
    pub route: Route,
    /// Lines and cubic Béziers from the `from` end to the `to` end.
    #[serde(flatten)]
    pub path: Path,
    /// Side of the `from` box the arrow leaves. `None` for a free point.
    pub start_side: Option<Side>,
    /// Side of the `to` box the arrow enters. `None` for a free point.
    pub end_side: Option<Side>,
    pub start_head: ArrowHead,
    pub end_head: ArrowHead,
    /// Label box including its padding.
    pub label_rect: Option<Rect>,
    /// Shaped label text inside `label_rect`.
    pub label_lines: Vec<LaidOutLine>,
}

impl RoutedArrow {
    /// Bounds of the path and the label.
    pub fn bounds(&self) -> Rect {
        let path = self.path.bounds();
        self.label_rect.map_or(path, |label| path.union(&label))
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
