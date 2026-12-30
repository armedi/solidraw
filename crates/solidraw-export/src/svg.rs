//! Deterministic direct SVG document writer.

use std::fs;
use std::path::{Path as FsPath, PathBuf};

use base64::Engine as _;
use resvg::usvg::roxmltree;
use solidraw_core::{
    ArrowHead, ColorRole, ElementKind, FontFamily, Node, NodeId, Path, PathSegment, Point,
    PropName, PropValue, Props, Rect, Rgba, SceneGraph, Theme,
};
use solidraw_layout::{
    ComputedLayout, LaidOutLine, LayoutResult, LineRole, ResolvedShape, RoutedArrow,
};

use crate::ExportError;
use crate::ExportOptions;

/// Logical viewport of one export, in scene coordinates.
#[derive(Clone, Debug)]
pub(crate) struct Viewport {
    pub rect: Rect,
    pub selection: Option<NodeId>,
}

/// Resolve an element selection and the cropped viewport for an export.
pub(crate) fn compute_viewport(
    graph: &SceneGraph,
    layout: &LayoutResult,
    options: &ExportOptions,
) -> Result<Viewport, ExportError> {
    if !options.padding.is_finite() || options.padding < 0.0 {
        return Err(ExportError::InvalidPadding(options.padding));
    }
    if !options.scale.is_finite() || options.scale <= 0.0 {
        return Err(ExportError::InvalidScale(options.scale));
    }

    let selection = match options.element_id.as_deref() {
        Some(id) => {
            let matches = graph.nodes_by_id(id);
            match matches.as_slice() {
                [] => return Err(ExportError::UnknownElement(id.to_owned())),
                [only] => Some(*only),
                many => {
                    return Err(ExportError::AmbiguousElement {
                        id: id.to_owned(),
                        count: many.len(),
                    });
                }
            }
        }
        None => None,
    };

    let lone_frame = selection
        .and_then(|id| graph.node(id))
        .is_some_and(|node| node.kind() == ElementKind::Frame);
    let padding = if lone_frame {
        0.0
    } else {
        f64::from(options.padding)
    };

    let base = match selection {
        Some(id) if lone_frame => {
            let rect = layout
                .get(id)
                .map(|entry| entry.rect)
                .ok_or_else(|| ExportError::NoGeometry(format!("frame {id}")))?;
            rotated_rect_bounds(rect, rect.center(), rotation_of(graph, id))
        }
        Some(id) => bounds_of_node(graph, layout, id)
            .ok_or_else(|| ExportError::NoGeometry(format!("element {id}")))?,
        None => root_bounds(graph, layout).unwrap_or(layout.bounds),
    };

    let x = finite_or(base.x, 0.0) - padding;
    let y = finite_or(base.y, 0.0) - padding;
    let w = finite_or(base.w, 0.0).max(0.0) + padding * 2.0;
    let h = finite_or(base.h, 0.0).max(0.0) + padding * 2.0;
    let rect = Rect::new(x, y, w.max(1.0), h.max(1.0));
    Ok(Viewport { rect, selection })
}

fn finite_or(value: f64, fallback: f64) -> f64 {
    if value.is_finite() { value } else { fallback }
}

fn root_bounds(graph: &SceneGraph, layout: &LayoutResult) -> Option<Rect> {
    let mut union: Option<Rect> = None;
    for child in graph.root().children() {
        if let Some(bounds) = bounds_of_node(graph, layout, *child) {
            union = Some(union_rect(union, bounds));
        }
    }
    union
}

fn bounds_of_node(graph: &SceneGraph, layout: &LayoutResult, id: NodeId) -> Option<Rect> {
    let node = graph.node(id)?;
    let own = layout
        .get(id)
        .map(|entry| entry.rect)
        .or_else(|| layout.arrow(id).map(arrow_export_bounds));
    let mut combined = own;
    for child in node.children() {
        if let Some(child_bounds) = bounds_of_node(graph, layout, *child) {
            combined = Some(union_rect(combined, child_bounds));
        }
    }
    if let (Some(rect), Some(angle)) = (
        own,
        node.prop(&PropName::Rotation)
            .and_then(PropValue::as_degrees),
    ) && angle.abs() > 1e-9
    {
        let center = rect.center();
        combined = Some(rotated_rect_bounds(combined.unwrap_or(rect), center, angle));
    }
    combined
}

fn rotation_of(graph: &SceneGraph, id: NodeId) -> f64 {
    graph
        .node(id)
        .and_then(|node| node.prop(&PropName::Rotation))
        .and_then(PropValue::as_degrees)
        .unwrap_or(0.0)
}

fn rotated_rect_bounds(rect: Rect, center: Point, degrees: f64) -> Rect {
    if degrees.abs() < 1e-9 {
        return rect;
    }
    let radians = degrees.to_radians();
    let (sin, cos) = (radians.sin(), radians.cos());
    let corners = [
        Point::new(rect.x, rect.y),
        Point::new(rect.right(), rect.y),
        Point::new(rect.right(), rect.bottom()),
        Point::new(rect.x, rect.bottom()),
    ];
    let rotated = corners.map(|corner| {
        let dx = corner.x - center.x;
        let dy = corner.y - center.y;
        Point::new(
            center.x + dx * cos - dy * sin,
            center.y + dx * sin + dy * cos,
        )
    });
    Rect::from_points(rotated).unwrap_or(rect)
}

fn arrow_export_bounds(arrow: &RoutedArrow) -> Rect {
    let bounds = arrow.bounds();
    let [start_dir, end_dir] = path_end_directions(&arrow.path);
    let mut points = Vec::new();
    if arrow.start_head != ArrowHead::None {
        let direction = Point::new(-start_dir.x, -start_dir.y);
        head_points(&mut points, arrow.path.start, direction, arrow.start_head);
    }
    if let Some(end) = path_end_point(&arrow.path)
        && arrow.end_head != ArrowHead::None
    {
        head_points(&mut points, end, end_dir, arrow.end_head);
    }
    match Rect::from_points(points) {
        Some(heads) => bounds.union(&heads),
        None => bounds,
    }
}

fn head_points(points: &mut Vec<Point>, tip: Point, dir: Point, head: ArrowHead) {
    let length = 10.0;
    let half = 4.0;
    let perp = Point::new(-dir.y, dir.x);
    let back = Point::new(tip.x - dir.x * length, tip.y - dir.y * length);
    let left = Point::new(back.x + perp.x * half, back.y + perp.y * half);
    let right = Point::new(back.x - perp.x * half, back.y - perp.y * half);
    match head {
        ArrowHead::None => {}
        ArrowHead::Arrow => points.extend([left, tip, right]),
        ArrowHead::Triangle => points.extend([tip, left, right]),
        ArrowHead::Diamond => {
            let side1 = Point::new(
                tip.x - dir.x * length / 2.0 + perp.x * half,
                tip.y - dir.y * length / 2.0 + perp.y * half,
            );
            let rear = Point::new(tip.x - dir.x * length, tip.y - dir.y * length);
            let side2 = Point::new(
                tip.x - dir.x * length / 2.0 - perp.x * half,
                tip.y - dir.y * length / 2.0 - perp.y * half,
            );
            points.extend([tip, side1, rear, side2]);
        }
        ArrowHead::Circle => {
            let center = Point::new(tip.x - dir.x * half, tip.y - dir.y * half);
            points.extend([
                Point::new(center.x - half, center.y - half),
                Point::new(center.x + half, center.y - half),
                Point::new(center.x + half, center.y + half),
                Point::new(center.x - half, center.y + half),
            ]);
        }
        ArrowHead::Bar => {
            points.push(Point::new(tip.x + perp.x * 5.0, tip.y + perp.y * 5.0));
            points.push(Point::new(tip.x - perp.x * 5.0, tip.y - perp.y * 5.0));
        }
    }
}

fn union_rect(acc: Option<Rect>, rect: Rect) -> Rect {
    if !rect.x.is_finite() || !rect.y.is_finite() || !rect.w.is_finite() || !rect.h.is_finite() {
        return acc.unwrap_or_default();
    }
    match acc {
        Some(existing) => existing.union(&rect),
        None => rect,
    }
}

/// Render the full SVG document string.
pub(crate) fn render_svg(
    graph: &SceneGraph,
    layout: &LayoutResult,
    options: &ExportOptions,
) -> Result<String, ExportError> {
    let viewport = compute_viewport(graph, layout, options)?;
    Ok(render_document(graph, layout, options, &viewport))
}

/// Render an SVG document for the given resolved viewport. Width and height
/// match the logical viewport; PNG applies its own scale transform.
pub(crate) fn render_document(
    graph: &SceneGraph,
    layout: &LayoutResult,
    options: &ExportOptions,
    viewport: &Viewport,
) -> String {
    let mut emitter = Emitter::new(graph, layout, options.theme);
    match viewport.selection {
        Some(id) => emitter.render_selection(id),
        None => {
            let children = graph.root().children().to_vec();
            for child in children {
                emitter.render_node(child, false);
            }
        }
    }
    let body = emitter.out;
    let defs = emitter.defs;
    let rect = viewport.rect;
    let tokens = options.theme.tokens();

    let mut svg = String::with_capacity(body.len() + defs.len() + 256);
    svg.push_str(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\"",
    );
    svg.push_str(&format!(
        " width=\"{}\" height=\"{}\" viewBox=\"{} {} {} {}\" preserveAspectRatio=\"none\">\n",
        fnum(rect.w),
        fnum(rect.h),
        fnum(rect.x),
        fnum(rect.y),
        fnum(rect.w),
        fnum(rect.h),
    ));
    svg.push_str(&setup_background(rect, tokens.canvas));
    if !defs.is_empty() {
        svg.push_str("<defs>\n");
        svg.push_str(&defs);
        svg.push_str("</defs>\n");
    }
    svg.push_str(&body);
    svg.push_str("</svg>\n");
    svg
}

fn setup_background(rect: Rect, color: Rgba) -> String {
    format!(
        "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\"{} />\n",
        fnum(rect.x),
        fnum(rect.y),
        fnum(rect.w),
        fnum(rect.h),
        color_attrs("fill", Some(color)),
    )
}

struct Emitter<'a> {
    graph: &'a SceneGraph,
    layout: &'a LayoutResult,
    theme: Theme,
    out: String,
    defs: String,
    next_clip: u32,
}

impl<'a> Emitter<'a> {
    fn new(graph: &'a SceneGraph, layout: &'a LayoutResult, theme: Theme) -> Self {
        Self {
            graph,
            layout,
            theme,
            out: String::new(),
            defs: String::new(),
            next_clip: 0,
        }
    }

    fn tokens(&self) -> &'static solidraw_core::ThemeTokens {
        self.theme.tokens()
    }

    /// Draw the selected element. A frame shows nothing outside its border, and
    /// the viewport of a rotated one reaches past it at the corners.
    fn render_selection(&mut self, id: NodeId) {
        let is_frame = self
            .graph
            .node(id)
            .is_some_and(|node| node.kind() == ElementKind::Frame);
        let angle = rotation_of(self.graph, id);
        let rect = self.layout.get(id).map(|entry| entry.rect);
        let Some(rect) = rect.filter(|_| is_frame && angle.abs() > 1e-9) else {
            self.render_node(id, false);
            return;
        };
        let clip = self.add_turned_clip_rect(rect, 0.0, angle);
        self.out
            .push_str(&format!("<g clip-path=\"url(#{clip})\">\n"));
        self.render_node(id, false);
        self.out.push_str("</g>\n");
    }

    fn render_node(&mut self, id: NodeId, inside_table: bool) {
        let Some(node) = self.graph.node(id).cloned() else {
            return;
        };
        let kind = node.kind();
        if matches!(kind, ElementKind::Root | ElementKind::TextNode) {
            return;
        }

        let layout_entry = self.layout.get(id).cloned();
        let arrow_entry = self.layout.arrow(id).cloned();
        let center = layout_entry
            .as_ref()
            .map(|entry| entry.rect.center())
            .or_else(|| arrow_entry.as_ref().map(|arrow| arrow.bounds().center()));
        let decor = decor_attrs(&node, center);
        if !decor.is_empty() {
            self.out.push_str(&format!("<g{decor}>\n"));
        }

        match kind {
            ElementKind::Box => self.render_box(&node, layout_entry.as_ref(), inside_table),
            ElementKind::Frame => self.render_frame(&node, layout_entry.as_ref()),
            ElementKind::Note => self.render_note(&node, layout_entry.as_ref()),
            ElementKind::Text => {
                if let Some(entry) = layout_entry.as_ref() {
                    let fill = self.prop_color(&node, &PropName::Fill, ColorRole::Fill);
                    let stroke = self.prop_color(&node, &PropName::Stroke, ColorRole::Stroke);
                    if fill.is_some() || stroke.is_some() {
                        let shape = entry
                            .resolved_shape
                            .clone()
                            .unwrap_or(ResolvedShape::Rect { radius: 0.0 });
                        draw_shape(&mut self.out, &shape, entry.rect, fill, stroke, 1.0);
                    }
                    let color = self
                        .prop_color(&node, &PropName::Color, ColorRole::Text)
                        .unwrap_or(self.tokens().text);
                    draw_lines(&mut self.out, &entry.text_lines, color, color);
                }
            }
            ElementKind::Arrow => {
                if let Some(arrow) = arrow_entry.as_ref() {
                    self.render_arrow(&node, arrow);
                }
            }
            ElementKind::Table => self.render_table(&node, layout_entry.as_ref()),
            ElementKind::Svg => {
                if let Some(entry) = layout_entry.as_ref() {
                    self.render_svg_asset(&node, entry.rect);
                }
            }
            ElementKind::Image => {
                if let Some(entry) = layout_entry.as_ref() {
                    self.render_image_asset(&node, entry.rect);
                }
            }
            ElementKind::Th | ElementKind::Td => {
                if inside_table {
                    self.render_table_cell_text(&node, layout_entry.as_ref());
                    self.render_children(id, true);
                } else {
                    if let Some(entry) = layout_entry.as_ref() {
                        let tokens = self.tokens();
                        let header = is_header_cell(self.graph, id);
                        let fill = self
                            .prop_color(&node, &PropName::Fill, ColorRole::Fill)
                            .or_else(|| header.then_some(tokens.palette.blue.soft));
                        let stroke = self
                            .prop_color(&node, &PropName::Stroke, ColorRole::Stroke)
                            .or_else(|| {
                                self.table_ancestor_color(id, &PropName::Stroke, ColorRole::Stroke)
                            })
                            .unwrap_or(tokens.border);
                        if fill.is_some() || stroke.a != 0 {
                            draw_rect(&mut self.out, entry.rect, 0.0, fill, Some(stroke), 1.0);
                        }
                        let color = self.cell_text_color(&node, id, header);
                        draw_lines(&mut self.out, &entry.text_lines, color, color);
                    }
                    self.render_children(id, false);
                }
            }
            ElementKind::Thead | ElementKind::Tbody | ElementKind::Tr if inside_table => {
                self.render_children(id, true);
            }
            _ => self.render_container(&node, layout_entry.as_ref(), inside_table, id),
        }

        if !decor.is_empty() {
            self.out.push_str("</g>\n");
        }
    }

    fn render_children(&mut self, id: NodeId, inside_table: bool) {
        let children = self
            .graph
            .node(id)
            .map(|node| node.children().to_vec())
            .unwrap_or_default();
        for child in children {
            self.render_node(child, inside_table);
        }
    }

    fn render_container(
        &mut self,
        node: &Node,
        entry: Option<&ComputedLayout>,
        inside_table: bool,
        id: NodeId,
    ) {
        if let Some(entry) = entry {
            let fill = self.prop_color(node, &PropName::Fill, ColorRole::Fill);
            let stroke = self.prop_color(node, &PropName::Stroke, ColorRole::Stroke);
            if fill.is_some() || stroke.is_some() {
                let shape = entry
                    .resolved_shape
                    .clone()
                    .unwrap_or(ResolvedShape::Rect { radius: 0.0 });
                draw_shape(&mut self.out, &shape, entry.rect, fill, stroke, 1.5);
            }
            let color = self
                .prop_color(node, &PropName::Color, ColorRole::Text)
                .unwrap_or(self.tokens().text);
            draw_lines(&mut self.out, &entry.text_lines, color, color);
        }
        self.render_children(id, inside_table);
    }

    fn render_box(&mut self, node: &Node, entry: Option<&ComputedLayout>, inside_table: bool) {
        if let Some(entry) = entry {
            let tokens = self.tokens();
            let fill = self
                .prop_color(node, &PropName::Fill, ColorRole::Fill)
                .unwrap_or(tokens.surface);
            let stroke = self
                .prop_color(node, &PropName::Stroke, ColorRole::Stroke)
                .or_else(|| self.palette_fill_as_stroke(node))
                .unwrap_or(tokens.border);
            let shape = entry
                .resolved_shape
                .clone()
                .unwrap_or(ResolvedShape::Rect { radius: 0.0 });
            draw_shape(
                &mut self.out,
                &shape,
                entry.rect,
                Some(fill),
                Some(stroke),
                1.5,
            );
            let color = self
                .prop_color(node, &PropName::Color, ColorRole::Text)
                .unwrap_or(self.tokens().text);
            draw_lines(&mut self.out, &entry.text_lines, color, color);
        }
        let id = node.id();
        self.render_children(id, inside_table);
    }

    fn render_frame(&mut self, node: &Node, entry: Option<&ComputedLayout>) {
        let Some(entry) = entry else {
            return;
        };
        let tokens = self.tokens();
        let rect = entry.rect;
        let radius = visual_radius(node, entry, 8.0);
        let fill = self
            .prop_color(node, &PropName::Fill, ColorRole::Fill)
            .unwrap_or(tokens.surface);
        let stroke = self
            .prop_color(node, &PropName::Stroke, ColorRole::Stroke)
            .unwrap_or(tokens.border);
        let clip = self.add_clip_rect(rect, radius);

        draw_rect(&mut self.out, rect, radius, Some(fill), None, 1.0);

        let has_title = entry
            .text_lines
            .iter()
            .any(|line| line.role == LineRole::Title);
        let header_height = if has_title {
            (entry.content_rect.y - rect.y).max(0.0)
        } else {
            0.0
        };
        self.out
            .push_str(&format!("<g clip-path=\"url(#{clip})\">\n"));
        if header_height > 0.5 {
            draw_rect(
                &mut self.out,
                Rect::new(rect.x, rect.y, rect.w, header_height),
                0.0,
                Some(tokens.grid),
                None,
                1.0,
            );
            let y = rect.y + header_height;
            draw_line(
                &mut self.out,
                Point::new(rect.x, y),
                Point::new(rect.right(), y),
                Some(tokens.border),
                1.0,
            );
        }
        let body_color = self
            .prop_color(node, &PropName::Color, ColorRole::Text)
            .unwrap_or(self.tokens().text);
        draw_lines(&mut self.out, &entry.text_lines, body_color, body_color);

        // In-flow children are clipped to the frame; direct arrows and anchored
        // notes may intentionally leave the frame and are painted afterwards.
        let children = node.children().to_vec();
        let mut unclipped = Vec::new();
        for child in children {
            let Some(child_node) = self.graph.node(child) else {
                continue;
            };
            let leaves_frame = matches!(child_node.kind(), ElementKind::Arrow)
                || (child_node.kind() == ElementKind::Note
                    && child_node.prop(&PropName::Anchor).is_some());
            if leaves_frame {
                unclipped.push(child);
            } else {
                self.render_node(child, false);
            }
        }
        self.out.push_str("</g>\n");
        draw_rect(&mut self.out, rect, radius, None, Some(stroke), 1.0);

        for child in unclipped {
            self.render_node(child, false);
        }
    }

    fn render_note(&mut self, node: &Node, entry: Option<&ComputedLayout>) {
        let Some(entry) = entry else {
            self.render_children(node.id(), false);
            return;
        };
        let tokens = self.tokens();
        let rect = entry.rect;
        let radius = visual_radius(node, entry, 6.0);
        let palette = tokens.palette.yellow;
        let fill = self
            .prop_color(node, &PropName::Fill, ColorRole::Fill)
            .unwrap_or(palette.soft);
        let stroke = self
            .prop_color(node, &PropName::Stroke, ColorRole::Stroke)
            .unwrap_or(palette.solid);
        let authored = self.prop_color(node, &PropName::Color, ColorRole::Text);
        let body_color = authored.unwrap_or(palette.text);
        let title_color = authored.unwrap_or(palette.text);
        draw_rect(&mut self.out, rect, radius, Some(fill), None, 1.0);
        draw_lines(&mut self.out, &entry.text_lines, body_color, title_color);
        self.render_children(node.id(), false);
        draw_rect(&mut self.out, rect, radius, None, Some(stroke), 1.0);
    }

    fn render_table(&mut self, node: &Node, entry: Option<&ComputedLayout>) {
        let Some(entry) = entry else {
            self.render_children(node.id(), true);
            return;
        };
        let tokens = self.tokens();
        let rect = entry.rect;
        let radius = visual_radius(node, entry, 6.0);
        let fill = self
            .prop_color(node, &PropName::Fill, ColorRole::Fill)
            .unwrap_or(tokens.surface);
        let stroke = self
            .prop_color(node, &PropName::Stroke, ColorRole::Stroke)
            .unwrap_or(tokens.border);
        let clip = self.add_clip_rect(rect, radius);

        draw_rect(&mut self.out, rect, radius, Some(fill), None, 1.0);
        self.out
            .push_str(&format!("<g clip-path=\"url(#{clip})\">\n"));

        let has_title = entry
            .text_lines
            .iter()
            .any(|line| line.role == LineRole::Title);
        if has_title {
            let band_h = (entry.content_rect.y - rect.y).max(0.0);
            if band_h > 0.5 {
                draw_rect(
                    &mut self.out,
                    Rect::new(rect.x, rect.y, rect.w, band_h),
                    0.0,
                    Some(tokens.grid),
                    None,
                    1.0,
                );
            }
        }

        // Cell backgrounds and grid lines come directly from laid-out cells so
        // spanning cells produce the correct missing inner lines.
        let descendants: Vec<NodeId> = self.graph.descendants(node.id()).collect();
        for cell_id in descendants {
            let Some(cell) = self.graph.node(cell_id).cloned() else {
                continue;
            };
            if !matches!(cell.kind(), ElementKind::Th | ElementKind::Td) {
                continue;
            }
            let Some(cell_layout) = self.layout.get(cell_id) else {
                continue;
            };
            let header = is_header_cell(self.graph, cell_id);
            let cell_fill = self
                .prop_color(&cell, &PropName::Fill, ColorRole::Fill)
                .or_else(|| header.then_some(tokens.palette.blue.soft));
            let cell_stroke = self
                .prop_color(&cell, &PropName::Stroke, ColorRole::Stroke)
                .unwrap_or(stroke);
            draw_rect(
                &mut self.out,
                cell_layout.rect,
                0.0,
                cell_fill,
                Some(cell_stroke),
                1.0,
            );
        }

        let body_color = self
            .prop_color(node, &PropName::Color, ColorRole::Text)
            .unwrap_or(self.tokens().text);
        draw_lines(&mut self.out, &entry.text_lines, body_color, body_color);
        self.render_children(node.id(), true);
        self.out.push_str("</g>\n");
        draw_rect(&mut self.out, rect, radius, None, Some(stroke), 1.0);
    }

    fn render_table_cell_text(&mut self, node: &Node, entry: Option<&ComputedLayout>) {
        let Some(entry) = entry else {
            return;
        };
        let header = is_header_cell(self.graph, node.id());
        let color = self.cell_text_color(node, node.id(), header);
        draw_lines(&mut self.out, &entry.text_lines, color, color);
    }

    fn cell_text_color(&self, node: &Node, id: NodeId, header: bool) -> Rgba {
        let tokens = self.tokens();
        self.prop_color(node, &PropName::Color, ColorRole::Text)
            .or_else(|| self.table_ancestor_color(id, &PropName::Color, ColorRole::Text))
            .unwrap_or(if header {
                tokens.palette.blue.text
            } else {
                tokens.text
            })
    }

    fn table_ancestor_color(&self, id: NodeId, name: &PropName, role: ColorRole) -> Option<Rgba> {
        let mut cursor = self.graph.parent(id);
        while let Some(parent) = cursor {
            let node = self.graph.node(parent)?;
            if node.kind() == ElementKind::Table {
                return self.prop_color(node, name, role);
            }
            cursor = self.graph.parent(parent);
        }
        None
    }

    fn render_arrow(&mut self, node: &Node, arrow: &RoutedArrow) {
        let stroke = self
            .prop_color(node, &PropName::Stroke, ColorRole::Stroke)
            .unwrap_or(self.tokens().muted);
        let label_color = self
            .prop_color(node, &PropName::Color, ColorRole::Text)
            .unwrap_or(self.tokens().text);
        draw_arrow(&mut self.out, arrow, stroke, label_color, self.theme);
    }

    fn render_svg_asset(&mut self, node: &Node, rect: Rect) {
        let id = node.id();
        if let Some(code) = node.prop(&PropName::Code).and_then(PropValue::as_str)
            && !code.trim().is_empty()
            && let Some(markup) = render_svg_fragment(id, code, rect)
        {
            self.out.push_str(&markup);
            return;
        }
        if let Some(src) = node.prop(&PropName::Src).and_then(PropValue::as_str) {
            let src = src.trim();
            if src.starts_with("data:") {
                if is_safe_data_image(src) {
                    self.out.push_str(&image_element(src, rect));
                } else {
                    draw_placeholder(&mut self.out, rect, self.theme);
                }
                return;
            }
            if let Some(path) = resolve_asset_path(node, src) {
                if let Some(text) = read_asset_text(&path)
                    && let Some(markup) = render_svg_fragment(id, &text, rect)
                {
                    self.out.push_str(&markup);
                    return;
                }
                if let Some((href, original)) = resolve_image_href(node, src) {
                    self.out
                        .push_str(&image_element_with_source(&href, original.as_deref(), rect));
                    return;
                }
            }
            draw_placeholder(&mut self.out, rect, self.theme);
            return;
        }
        let text = self.graph.text_content(id);
        if !text.trim().is_empty()
            && let Some(markup) = render_svg_fragment(id, &text, rect)
        {
            self.out.push_str(&markup);
            return;
        }
        draw_placeholder(&mut self.out, rect, self.theme);
    }

    fn render_image_asset(&mut self, node: &Node, rect: Rect) {
        let Some(src) = node.prop(&PropName::Src).and_then(PropValue::as_str) else {
            draw_placeholder(&mut self.out, rect, self.theme);
            return;
        };
        let src = src.trim();
        if src.starts_with("data:") {
            if is_safe_data_image(src) {
                self.out.push_str(&image_element(src, rect));
            } else {
                draw_placeholder(&mut self.out, rect, self.theme);
            }
            return;
        }
        if src.starts_with("http://") || src.starts_with("https://") {
            // Deterministic exports never fetch or reference remote assets.
            draw_placeholder(&mut self.out, rect, self.theme);
            return;
        }
        if let Some((href, original)) = resolve_image_href(node, src) {
            self.out
                .push_str(&image_element_with_source(&href, original.as_deref(), rect));
        } else {
            draw_placeholder(&mut self.out, rect, self.theme);
        }
    }

    fn prop_color(&self, node: &Node, name: &PropName, role: ColorRole) -> Option<Rgba> {
        resolve_prop_color(self.theme, node.props(), name, role)
    }

    fn palette_fill_as_stroke(&self, node: &Node) -> Option<Rgba> {
        let fill = node.prop(&PropName::Fill)?.as_str()?;
        let name = fill.trim().to_ascii_lowercase();
        self.tokens().palette.get(&name).map(|swatch| swatch.solid)
    }

    fn add_clip_rect(&mut self, rect: Rect, radius: f64) -> String {
        self.add_turned_clip_rect(rect, radius, 0.0)
    }

    /// Clip to a rectangle turned about its center.
    fn add_turned_clip_rect(&mut self, rect: Rect, radius: f64, degrees: f64) -> String {
        let id = format!("clip-{}", self.next_clip);
        self.next_clip += 1;
        let shape = rect_element(rect, radius, None, None, 0.0, true);
        let center = rect.center();
        let turn = if degrees.abs() > 1e-9 {
            format!(
                " transform=\"rotate({} {} {})\"",
                fnum(degrees),
                fnum(center.x),
                fnum(center.y)
            )
        } else {
            String::new()
        };
        self.defs
            .push_str(&format!("<clipPath id=\"{id}\"{turn}>{shape}</clipPath>\n"));
        id
    }
}

fn is_header_cell(graph: &SceneGraph, cell_id: NodeId) -> bool {
    let mut cursor = Some(cell_id);
    while let Some(id) = cursor {
        let Some(node) = graph.node(id) else {
            break;
        };
        match node.kind() {
            ElementKind::Th | ElementKind::Thead => return true,
            ElementKind::Table => return false,
            _ => cursor = graph.parent(id),
        }
    }
    false
}

fn resolve_prop_color(
    theme: Theme,
    props: &Props,
    name: &PropName,
    role: ColorRole,
) -> Option<Rgba> {
    props
        .get(name)
        .and_then(PropValue::as_str)
        .and_then(|value| theme.resolve(value, role))
}

fn visual_radius(node: &Node, entry: &ComputedLayout, default: f64) -> f64 {
    let half = (entry.rect.w.min(entry.rect.h) / 2.0).max(0.0);
    node.prop(&PropName::Radius)
        .and_then(parse_number)
        .map(|value| value.max(0.0))
        .unwrap_or(default)
        .min(half)
}

fn decor_attrs(node: &Node, center: Option<Point>) -> String {
    let mut attrs = String::new();
    if let Some(public_id) = node.public_id() {
        attrs.push_str(&format!(" data-id=\"{}\"", escape_xml(public_id)));
    }
    if let Some(opacity) = node.prop(&PropName::Opacity).and_then(parse_opacity) {
        attrs.push_str(&format!(" opacity=\"{}\"", fnum(opacity)));
    }
    if let Some(rotation) = node
        .prop(&PropName::Rotation)
        .and_then(PropValue::as_degrees)
        && rotation.abs() > 1e-9
    {
        let center = center.unwrap_or_default();
        attrs.push_str(&format!(
            " transform=\"rotate({} {} {})\"",
            fnum(rotation),
            fnum(center.x),
            fnum(center.y),
        ));
    }
    attrs
}

fn parse_number(value: &PropValue) -> Option<f64> {
    match value {
        PropValue::Number(number) if number.is_finite() => Some(*number),
        PropValue::String(text) => text
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|number| number.is_finite()),
        _ => None,
    }
}

fn parse_opacity(value: &PropValue) -> Option<f64> {
    parse_number(value).map(|number| number.clamp(0.0, 1.0))
}

fn color_attrs(key: &str, color: Option<Rgba>) -> String {
    let Some(color) = color else {
        return format!(" {key}=\"none\"");
    };
    if color.a == 0 {
        return format!(" {key}=\"none\"");
    }
    let hex = format!("#{:02x}{:02x}{:02x}", color.r, color.g, color.b);
    if color.a == 255 {
        format!(" {key}=\"{hex}\"")
    } else {
        format!(
            " {key}=\"{hex}\" {key}-opacity=\"{}\"",
            fnum(f64::from(color.a) / 255.0)
        )
    }
}

fn stroke_attrs(color: Option<Rgba>, width: f64) -> String {
    if color.is_none_or(|c| c.a == 0) {
        return " stroke=\"none\"".to_owned();
    }
    format!(
        "{} stroke-width=\"{}\"",
        color_attrs("stroke", color),
        fnum(width)
    )
}

fn rect_element(
    rect: Rect,
    radius: f64,
    fill: Option<Rgba>,
    stroke: Option<Rgba>,
    stroke_width: f64,
    close: bool,
) -> String {
    let radius = radius.max(0.0).min(rect.w.min(rect.h) / 2.0);
    let mut element = format!(
        "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\"",
        fnum(rect.x),
        fnum(rect.y),
        fnum(rect.w.max(0.0)),
        fnum(rect.h.max(0.0)),
    );
    if radius > 0.0 {
        element.push_str(&format!(" rx=\"{}\" ry=\"{}\"", fnum(radius), fnum(radius)));
    }
    element.push_str(&color_attrs("fill", fill));
    element.push_str(&stroke_attrs(stroke, stroke_width));
    if close {
        element.push_str(" />\n");
    }
    element
}

fn draw_rect(
    out: &mut String,
    rect: Rect,
    radius: f64,
    fill: Option<Rgba>,
    stroke: Option<Rgba>,
    stroke_width: f64,
) {
    out.push_str(&rect_element(
        rect,
        radius,
        fill,
        stroke,
        stroke_width,
        true,
    ));
}

fn draw_line(out: &mut String, from: Point, to: Point, color: Option<Rgba>, width: f64) {
    out.push_str(&format!(
        "<line x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\"{} />\n",
        fnum(from.x),
        fnum(from.y),
        fnum(to.x),
        fnum(to.y),
        stroke_attrs(color, width),
    ));
}

fn draw_shape(
    out: &mut String,
    shape: &ResolvedShape,
    rect: Rect,
    fill: Option<Rgba>,
    stroke: Option<Rgba>,
    stroke_width: f64,
) {
    match *shape {
        ResolvedShape::Rect { radius } => {
            draw_rect(out, rect, radius, fill, stroke, stroke_width);
        }
        ResolvedShape::Pill { radius } => {
            draw_rect(out, rect, radius, fill, stroke, stroke_width);
        }
        ResolvedShape::Ellipse => {
            out.push_str(&format!(
                "<ellipse cx=\"{}\" cy=\"{}\" rx=\"{}\" ry=\"{}\"{}{} />\n",
                fnum(rect.x + rect.w / 2.0),
                fnum(rect.y + rect.h / 2.0),
                fnum(rect.w / 2.0),
                fnum(rect.h / 2.0),
                color_attrs("fill", fill),
                stroke_attrs(stroke, stroke_width),
            ));
        }
        ResolvedShape::Diamond => {
            let points = format!(
                "{},{} {},{} {},{} {},{}",
                fnum(rect.x + rect.w / 2.0),
                fnum(rect.y),
                fnum(rect.right()),
                fnum(rect.y + rect.h / 2.0),
                fnum(rect.x + rect.w / 2.0),
                fnum(rect.bottom()),
                fnum(rect.x),
                fnum(rect.y + rect.h / 2.0),
            );
            out.push_str(&format!(
                "<polygon points=\"{points}\"{}{} />\n",
                color_attrs("fill", fill),
                stroke_attrs(stroke, stroke_width),
            ));
        }
        ResolvedShape::Cylinder { cap_height } => {
            let cap = cap_height.max(0.0).min(rect.h / 2.0).min(rect.w / 2.0);
            if cap <= 0.0 || rect.w <= 0.0 || rect.h <= 0.0 {
                draw_rect(out, rect, 0.0, fill, stroke, stroke_width);
                return;
            }
            let x = rect.x;
            let y = rect.y;
            let right = rect.right();
            let bottom = rect.bottom();
            let rx = rect.w / 2.0;
            let d = format!(
                "M {} {} A {} {} 0 0 1 {} {} L {} {} A {} {} 0 0 1 {} {} Z",
                fnum(x),
                fnum(y + cap),
                fnum(rx),
                fnum(cap),
                fnum(right),
                fnum(y + cap),
                fnum(right),
                fnum(bottom - cap),
                fnum(rx),
                fnum(cap),
                fnum(x),
                fnum(bottom - cap),
            );
            out.push_str(&format!(
                "<path d=\"{d}\"{}{} />\n",
                color_attrs("fill", fill),
                stroke_attrs(stroke, stroke_width),
            ));
            out.push_str(&format!(
                "<ellipse cx=\"{}\" cy=\"{}\" rx=\"{}\" ry=\"{}\"{}{} />\n",
                fnum(rect.x + rx),
                fnum(y + cap),
                fnum(rx),
                fnum(cap),
                color_attrs("fill", fill),
                stroke_attrs(stroke, stroke_width),
            ));
        }
    }
}

fn draw_lines(out: &mut String, lines: &[LaidOutLine], body_color: Rgba, title_color: Rgba) {
    for line in lines {
        let color = if line.role == LineRole::Title {
            title_color
        } else {
            body_color
        };
        let family = font_family_css(line.family);
        let mut text = format!(
            "<text x=\"{}\" y=\"{}\" font-family=\"{}\" font-size=\"{}\" font-weight=\"{}\"{} xml:space=\"preserve\"",
            fnum(line.rect.x),
            fnum(line.baseline),
            family,
            fnum(line.font_size),
            line.weight,
            color_attrs("fill", Some(color)),
        );
        let trimmed = line.text.trim_end();
        if !trimmed.is_empty()
            && trimmed.chars().count() > 1
            && line.rect.w > 0.0
            && line.rect.w.is_finite()
        {
            text.push_str(&format!(
                " textLength=\"{}\" lengthAdjust=\"spacing\"",
                fnum(line.rect.w)
            ));
        }
        text.push('>');
        text.push_str(&escape_xml(&line.text));
        text.push_str("</text>\n");
        out.push_str(&text);
    }
}

fn font_family_css(family: FontFamily) -> &'static str {
    match family {
        FontFamily::Mono => "'Liberation Mono', 'Courier New', monospace",
        FontFamily::Sans | FontFamily::Serif | FontFamily::Hand => {
            "'Liberation Sans', Arial, Helvetica, sans-serif"
        }
    }
}

fn draw_arrow(
    out: &mut String,
    arrow: &RoutedArrow,
    stroke: Rgba,
    label_color: Rgba,
    theme: Theme,
) {
    let d = path_data(&arrow.path);
    out.push_str(&format!(
        "<path d=\"{d}\" fill=\"none\"{} stroke-linecap=\"round\" stroke-linejoin=\"round\" />\n",
        stroke_attrs(Some(stroke), 1.5),
    ));

    let [start_dir, end_dir] = path_end_directions(&arrow.path);
    if arrow.start_head != ArrowHead::None {
        let direction = Point::new(-start_dir.x, -start_dir.y);
        draw_arrow_head(out, arrow.path.start, direction, arrow.start_head, stroke);
    }
    if let Some(end) = path_end_point(&arrow.path)
        && arrow.end_head != ArrowHead::None
    {
        draw_arrow_head(out, end, end_dir, arrow.end_head, stroke);
    }

    if let Some(rect) = arrow.label_rect {
        let tokens = theme.tokens();
        draw_rect(
            out,
            rect,
            rect.h / 2.0,
            Some(tokens.surface),
            Some(tokens.border),
            1.0,
        );
        draw_lines(out, &arrow.label_lines, label_color, label_color);
    }
}

fn path_data(path: &Path) -> String {
    let mut d = format!("M {} {}", fnum(path.start.x), fnum(path.start.y));
    for segment in &path.segments {
        match *segment {
            PathSegment::Line { to } => {
                d.push_str(&format!(" L {} {}", fnum(to.x), fnum(to.y)));
            }
            PathSegment::Cubic { c1, c2, to } => {
                d.push_str(&format!(
                    " C {} {} {} {} {} {}",
                    fnum(c1.x),
                    fnum(c1.y),
                    fnum(c2.x),
                    fnum(c2.y),
                    fnum(to.x),
                    fnum(to.y),
                ));
            }
        }
    }
    d
}

fn path_end_point(path: &Path) -> Option<Point> {
    match path.segments.last()? {
        PathSegment::Line { to } | PathSegment::Cubic { to, .. } => Some(*to),
    }
}

fn unit(dx: f64, dy: f64) -> Point {
    let length = (dx * dx + dy * dy).sqrt();
    if length.is_finite() && length > 1e-9 {
        Point::new(dx / length, dy / length)
    } else {
        Point::new(1.0, 0.0)
    }
}

fn path_end_directions(path: &Path) -> [Point; 2] {
    let start = path.start;
    let start_dir = match path.segments.first() {
        Some(PathSegment::Line { to }) => unit(to.x - start.x, to.y - start.y),
        Some(PathSegment::Cubic { c1, c2, to }) => {
            let first = unit(c1.x - start.x, c1.y - start.y);
            if (c1.x - start.x).abs() > 1e-9 || (c1.y - start.y).abs() > 1e-9 {
                first
            } else if (c2.x - start.x).abs() > 1e-9 || (c2.y - start.y).abs() > 1e-9 {
                unit(c2.x - start.x, c2.y - start.y)
            } else {
                unit(to.x - start.x, to.y - start.y)
            }
        }
        None => Point::new(1.0, 0.0),
    };

    let mut current = start;
    let mut end_dir = start_dir;
    for segment in &path.segments {
        match *segment {
            PathSegment::Line { to } => {
                end_dir = unit(to.x - current.x, to.y - current.y);
                current = to;
            }
            PathSegment::Cubic { c1, c2, to } => {
                let d = if (to.x - c2.x).abs() > 1e-9 || (to.y - c2.y).abs() > 1e-9 {
                    unit(to.x - c2.x, to.y - c2.y)
                } else if (to.x - c1.x).abs() > 1e-9 || (to.y - c1.y).abs() > 1e-9 {
                    unit(to.x - c1.x, to.y - c1.y)
                } else {
                    unit(to.x - current.x, to.y - current.y)
                };
                end_dir = d;
                current = to;
            }
        }
    }
    [start_dir, end_dir]
}

fn draw_arrow_head(out: &mut String, tip: Point, dir: Point, head: ArrowHead, color: Rgba) {
    let length = 10.0;
    let half = 4.0;
    let perp = Point::new(-dir.y, dir.x);
    let back = Point::new(tip.x - dir.x * length, tip.y - dir.y * length);
    let left = Point::new(back.x + perp.x * half, back.y + perp.y * half);
    let right = Point::new(back.x - perp.x * half, back.y - perp.y * half);
    match head {
        ArrowHead::None => {}
        ArrowHead::Arrow => {
            let d = format!(
                "M {} {} L {} {} L {} {}",
                fnum(left.x),
                fnum(left.y),
                fnum(tip.x),
                fnum(tip.y),
                fnum(right.x),
                fnum(right.y),
            );
            out.push_str(&format!(
                "<path d=\"{d}\" fill=\"none\"{} stroke-linecap=\"round\" stroke-linejoin=\"round\" />\n",
                stroke_attrs(Some(color), 1.8),
            ));
        }
        ArrowHead::Triangle | ArrowHead::Diamond => {
            if head == ArrowHead::Triangle {
                out.push_str(&format!(
                    "<polygon points=\"{},{} {},{} {},{}\"{} stroke=\"none\" />\n",
                    fnum(tip.x),
                    fnum(tip.y),
                    fnum(left.x),
                    fnum(left.y),
                    fnum(right.x),
                    fnum(right.y),
                    color_attrs("fill", Some(color)),
                ));
            } else {
                let front = tip;
                let side1 = Point::new(
                    tip.x - dir.x * length / 2.0 + perp.x * half,
                    tip.y - dir.y * length / 2.0 + perp.y * half,
                );
                let rear = Point::new(tip.x - dir.x * length, tip.y - dir.y * length);
                let side2 = Point::new(
                    tip.x - dir.x * length / 2.0 - perp.x * half,
                    tip.y - dir.y * length / 2.0 - perp.y * half,
                );
                out.push_str(&format!(
                    "<polygon points=\"{},{} {},{} {},{} {},{}\"{} stroke=\"none\" />\n",
                    fnum(front.x),
                    fnum(front.y),
                    fnum(side1.x),
                    fnum(side1.y),
                    fnum(rear.x),
                    fnum(rear.y),
                    fnum(side2.x),
                    fnum(side2.y),
                    color_attrs("fill", Some(color)),
                ));
            }
        }
        ArrowHead::Circle => {
            let center = Point::new(tip.x - dir.x * half, tip.y - dir.y * half);
            out.push_str(&format!(
                "<circle cx=\"{}\" cy=\"{}\" r=\"{}\"{} stroke=\"none\" />\n",
                fnum(center.x),
                fnum(center.y),
                fnum(half),
                color_attrs("fill", Some(color)),
            ));
        }
        ArrowHead::Bar => {
            let a = Point::new(tip.x + perp.x * 5.0, tip.y + perp.y * 5.0);
            let b = Point::new(tip.x - perp.x * 5.0, tip.y - perp.y * 5.0);
            draw_line(out, a, b, Some(color), 2.0);
        }
    }
}

fn strip_xml_prolog(text: &str) -> String {
    let mut rest = text.trim_start();
    loop {
        if rest.starts_with("<?")
            && let Some(end) = rest.find("?>")
        {
            rest = rest[end + 2..].trim_start();
            continue;
        }
        if rest.to_ascii_lowercase().starts_with("<!doctype")
            && let Some(end) = rest.find('>')
        {
            rest = rest[end + 1..].trim_start();
            continue;
        }
        break;
    }
    rest.to_owned()
}

const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const XML_NS: &str = "http://www.w3.org/XML/1998/namespace";
const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SVG_TEXT_BYTES: u64 = 2 * 1024 * 1024;

fn is_allowed_svg_tag(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "svg"
            | "g"
            | "defs"
            | "symbol"
            | "use"
            | "path"
            | "rect"
            | "circle"
            | "ellipse"
            | "line"
            | "polyline"
            | "polygon"
            | "text"
            | "tspan"
            | "textpath"
            | "title"
            | "desc"
            | "lineargradient"
            | "radialgradient"
            | "stop"
            | "pattern"
            | "clippath"
            | "mask"
            | "marker"
            | "filter"
            | "image"
            | "switch"
    ) || lower.starts_with("fe")
}

fn element_name(node: &roxmltree::Node) -> (String, bool) {
    let name = node.tag_name().name().to_ascii_lowercase();
    let namespace_ok = node
        .tag_name()
        .namespace()
        .is_none_or(|namespace| namespace == SVG_NS);
    (name, namespace_ok)
}

fn is_dropped_element(node: &roxmltree::Node) -> bool {
    let (name, namespace_ok) = element_name(node);
    !namespace_ok || !is_allowed_svg_tag(&name)
}

fn collect_svg_ids(node: &roxmltree::Node, ids: &mut Vec<String>) {
    if !node.is_element() || is_dropped_element(node) {
        return;
    }
    for attr in node.attributes() {
        if attr.name().eq_ignore_ascii_case("id") {
            let value = attr.value().trim();
            if !value.is_empty() {
                ids.push(value.to_owned());
            }
        }
    }
    for child in node.children() {
        if child.is_element() {
            collect_svg_ids(&child, ids);
        }
    }
}

fn is_safe_data_image(value: &str) -> bool {
    let lower = value.trim_start().to_ascii_lowercase();
    [
        "data:image/png",
        "data:image/jpeg",
        "data:image/jpg",
        "data:image/gif",
        "data:image/webp",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
}

fn all_url_references_internal(value: &str, prefix: &str) -> bool {
    let expected = format!("#{prefix}");
    let mut rest = value;
    while let Some(index) = rest.find("url(") {
        let after = &rest[index + 4..];
        let Some(close) = after.find(')') else {
            return false;
        };
        let target = after[..close]
            .trim()
            .trim_matches(|ch| ch == '"' || ch == '\'');
        if !target.starts_with(&expected) {
            return false;
        }
        rest = &after[close + 1..];
    }
    true
}

fn sanitize_svg_value(value: &str, prefix: &str, ids: &[String]) -> Option<String> {
    let mut sanitized = value.to_owned();
    for id in ids {
        sanitized = sanitized.replace(&format!("url(#{id})"), &format!("url(#{prefix}{id})"));
    }
    let lower = sanitized.to_ascii_lowercase();
    if lower.contains("javascript:") || lower.contains("@import") {
        return None;
    }
    if sanitized.contains("url(") && !all_url_references_internal(&sanitized, prefix) {
        return None;
    }
    if lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("file:")
        || lower.contains("data:")
    {
        return None;
    }
    Some(sanitized)
}

fn sanitize_svg_href(value: &str, prefix: &str, ids: &[String]) -> Option<String> {
    let value = value.trim();
    if let Some(id) = value.strip_prefix('#') {
        if ids.iter().any(|known| known == id) {
            return Some(format!("#{prefix}{id}"));
        }
        return None;
    }
    if is_safe_data_image(value) {
        return Some(value.to_owned());
    }
    None
}

fn sanitize_svg_attr(
    attr: &roxmltree::Attribute,
    prefix: &str,
    ids: &[String],
    is_root: bool,
) -> Option<(String, String)> {
    let name = attr.name();
    let lower = name.to_ascii_lowercase();
    if lower == "xmlns" || lower.starts_with("xmlns:") {
        return None;
    }
    if lower.starts_with("on") {
        return None;
    }
    if is_root
        && matches!(
            lower.as_str(),
            "x" | "y" | "width" | "height" | "viewbox" | "preserveaspectratio"
        )
    {
        return None;
    }
    if lower == "src" {
        return None;
    }
    let qualified_name = match attr.namespace() {
        Some(XLINK_NS) => format!("xlink:{name}"),
        Some(XML_NS) => format!("xml:{name}"),
        Some(SVG_NS) | None => name.to_owned(),
        Some(_) => return None,
    };
    if lower == "id" {
        let value = attr.value().trim();
        if value.is_empty() {
            return None;
        }
        return Some((qualified_name, format!("{prefix}{value}")));
    }
    if lower == "href" {
        let value = sanitize_svg_href(attr.value(), prefix, ids)?;
        return Some((qualified_name, value));
    }
    if lower == "style" {
        let style_lower = attr.value().to_ascii_lowercase();
        if style_lower.contains("@import") || style_lower.contains("javascript:") {
            return None;
        }
    }
    let value = sanitize_svg_value(attr.value(), prefix, ids)?;
    Some((qualified_name, value))
}

fn serialize_svg_element(node: &roxmltree::Node, prefix: &str, ids: &[String], out: &mut String) {
    if is_dropped_element(node) {
        return;
    }
    let tag = node.tag_name().name();
    out.push('<');
    out.push_str(tag);
    for attr in node.attributes() {
        if let Some((name, value)) = sanitize_svg_attr(&attr, prefix, ids, false) {
            out.push_str(&format!(" {name}=\"{}\"", escape_xml(&value)));
        }
    }
    out.push('>');
    serialize_svg_children(node, prefix, ids, out);
    out.push_str("</");
    out.push_str(tag);
    out.push('>');
}

fn serialize_svg_children(
    parent: &roxmltree::Node,
    prefix: &str,
    ids: &[String],
    out: &mut String,
) {
    for child in parent.children() {
        if child.is_text() {
            if let Some(text) = child.text() {
                out.push_str(&escape_xml(text));
            }
        } else if child.is_element() {
            serialize_svg_element(&child, prefix, ids, out);
        }
    }
}

fn render_svg_fragment(node_id: NodeId, raw: &str, rect: Rect) -> Option<String> {
    let stripped = strip_xml_prolog(raw.trim());
    if stripped.trim().is_empty() {
        return None;
    }
    let trimmed = stripped.trim();
    let looks_full = trimmed
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("<svg"))
        && trimmed
            .get(4..)
            .and_then(|rest| rest.chars().next())
            .is_some_and(|ch| ch.is_whitespace() || ch == '>' || ch == '/');
    let input = if looks_full {
        trimmed.to_owned()
    } else {
        format!("<svg xmlns=\"{SVG_NS}\" xmlns:xlink=\"{XLINK_NS}\">{trimmed}</svg>")
    };
    let doc = roxmltree::Document::parse(&input).ok()?;
    let root = doc.root_element();
    if root.tag_name().name() != "svg" || is_dropped_element(&root) {
        return None;
    }
    let full = looks_full.then_some(root);
    let mut ids = Vec::new();
    match full {
        Some(root) => collect_svg_ids(&root, &mut ids),
        None => {
            for child in root.children() {
                if child.is_element() {
                    collect_svg_ids(&child, &mut ids);
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    let prefix = format!("n{}-", node_id.raw());
    let viewbox = full
        .and_then(|root| root.attribute("viewBox"))
        .map(str::to_owned)
        .or_else(|| {
            let root = full?;
            let width = root.attribute("width").and_then(parse_num_prefix)?;
            let height = root.attribute("height").and_then(parse_num_prefix)?;
            (width > 0.0 && height > 0.0).then(|| format!("0 0 {} {}", fnum(width), fnum(height)))
        })
        .unwrap_or_else(|| format!("0 0 {} {}", fnum(rect.w), fnum(rect.h)));

    let mut out = String::new();
    out.push_str(&format!(
        "<svg x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" viewBox=\"{}\" preserveAspectRatio=\"xMidYMid meet\"",
        fnum(rect.x),
        fnum(rect.y),
        fnum(rect.w),
        fnum(rect.h),
        escape_xml(&viewbox),
    ));
    if let Some(root) = full {
        for attr in root.attributes() {
            if let Some((name, value)) = sanitize_svg_attr(&attr, &prefix, &ids, true) {
                out.push_str(&format!(" {name}=\"{}\"", escape_xml(&value)));
            }
        }
    }
    out.push('>');
    let children_root = full.unwrap_or(root);
    serialize_svg_children(&children_root, &prefix, &ids, &mut out);
    out.push_str("</svg>\n");
    Some(out)
}

fn parse_num_prefix(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let end = trimmed
        .char_indices()
        .find(|(index, ch)| {
            !(ch.is_ascii_digit()
                || *ch == '.'
                || *ch == '-'
                || *ch == '+'
                || (*index == 0 && (*ch == 'e' || *ch == 'E')))
        })
        .map_or(trimmed.len(), |(index, _)| index);
    trimmed[..end]
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
}

fn resolve_asset_path(node: &Node, src: &str) -> Option<PathBuf> {
    let src = src.trim();
    if src.is_empty() || src.contains('\0') {
        return None;
    }
    let path = if let Some(rest) = src.strip_prefix("file://") {
        PathBuf::from(rest)
    } else {
        PathBuf::from(src)
    };
    if path.is_absolute() {
        if path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return None;
        }
        return path.is_file().then_some(path);
    }
    if let Some(source) = node.source()
        && let Some(base) = FsPath::new(source.file()).parent()
    {
        let candidate = base.join(&path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let simple_relative = path.components().all(|component| {
        matches!(
            component,
            std::path::Component::Normal(_) | std::path::Component::CurDir
        )
    });
    (simple_relative && path.is_file()).then_some(path)
}

fn read_asset_text(path: &FsPath) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SVG_TEXT_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    String::from_utf8(bytes).ok()
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn read_image_asset(path: &FsPath) -> Option<(&'static str, Vec<u8>)> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let mime = sniff_image_mime(&bytes)?;
    Some((mime, bytes))
}

fn resolve_image_href(node: &Node, src: &str) -> Option<(String, Option<String>)> {
    if src.trim_start().starts_with("data:") {
        return is_safe_data_image(src).then(|| (src.to_owned(), None));
    }
    if src.starts_with("http://") || src.starts_with("https://") {
        return None;
    }
    let path = resolve_asset_path(node, src)?;
    let (mime, bytes) = read_image_asset(&path)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some((
        format!("data:{mime};base64,{encoded}"),
        Some(src.to_owned()),
    ))
}

fn image_element(src: &str, rect: Rect) -> String {
    image_element_with_source(src, None, rect)
}

fn image_element_with_source(src: &str, original: Option<&str>, rect: Rect) -> String {
    let mut element = format!(
        "<image x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" preserveAspectRatio=\"xMidYMid meet\" href=\"{}\"",
        fnum(rect.x),
        fnum(rect.y),
        fnum(rect.w),
        fnum(rect.h),
        escape_xml(src),
    );
    if let Some(original) = original {
        element.push_str(&format!(" data-src=\"{}\"", escape_xml(original)));
    }
    element.push_str(" />\n");
    element
}

fn draw_placeholder(out: &mut String, rect: Rect, theme: Theme) {
    let tokens = theme.tokens();
    draw_rect(out, rect, 2.0, Some(tokens.grid), Some(tokens.border), 1.0);
    draw_line(
        out,
        Point::new(rect.x, rect.y),
        Point::new(rect.right(), rect.bottom()),
        Some(tokens.muted),
        1.0,
    );
    draw_line(
        out,
        Point::new(rect.right(), rect.y),
        Point::new(rect.x, rect.bottom()),
        Some(tokens.muted),
        1.0,
    );
}

fn fnum(value: f64) -> String {
    if !value.is_finite() || value == 0.0 {
        return "0".to_owned();
    }
    let mut text = format!("{value:.3}");
    if text.contains('.') {
        text = text.trim_end_matches('0').trim_end_matches('.').to_owned();
    }
    if text == "-0" || text.is_empty() {
        "0".to_owned()
    } else {
        text
    }
}

fn escape_xml(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\'' => output.push_str("&apos;"),
            '\t' | '\n' | '\r' => output.push(ch),
            ch if (ch as u32) < 0x20 => output.push('\u{FFFD}'),
            ch => output.push(ch),
        }
    }
    output
}
