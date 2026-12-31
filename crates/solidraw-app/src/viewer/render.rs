//! Renders a solved `SceneGraph` + `LayoutResult` as passive Rune elements inside the infinite
//! world layer, preserving live-scale crisp text and all v2 primitives.

use std::{
    cell::RefCell,
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    fs,
    hash::{Hash, Hasher},
    path::{Path as FsPath, PathBuf},
    sync::LazyLock,
};

use base64::Engine as _;
use resvg::{
    tiny_skia::{Color as SkiaColor, Pixmap, Transform},
    usvg,
};
use rune::{
    Color, El, Family, LineCap, Path as RunePath, Pixels, Shape, SurfaceFit, TextStyle, canvas, el,
    text,
};
use solidraw_core::{
    ArrowHead, ColorRole, ElementKind, FontFamily, Node, NodeId, PropName, PropValue, Rect, Rgba,
    SceneGraph, Theme,
};
use solidraw_export::{MermaidPart, extract_mermaid_parts, inline_mermaid_svg};
use solidraw_layout::{
    ComputedLayout, LaidOutLine, LayoutResult, LineRole, ResolvedShape, RoutedArrow, TableLayout,
    Turn, header_line_color, table_chrome,
};

use crate::viewer::ViewerState;
use crate::viewer::hit::ARROW_HIT_TOLERANCE_PX;
use crate::viewer::turn::Place;

pub type AssetCache = RefCell<HashMap<String, Option<Pixels>>>;

const MERMAID_MAX_PIXEL_DIM: u32 = 4096;
const MERMAID_RASTER_ENTRIES: usize = 64;
const MERMAID_RASTER_MAX_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MermaidRasterKey {
    node_id: u32,
    prepared: u64,
    width: u32,
    height: u32,
}

struct PreparedMermaidEntry {
    key: u64,
    #[allow(dead_code)]
    inlined_svg: Option<String>,
    parts: Vec<MermaidPart>,
    tree: Option<usvg::Tree>,
}

struct MermaidRasterEntry {
    key: MermaidRasterKey,
    pixels: Option<Pixels>,
    bytes: usize,
}

/// Prepared inlined SVGs, semantic hit boxes and zoom-bucketed rasters for
/// `<mermaid>` nodes.
pub(crate) struct MermaidCache {
    prepared: HashMap<NodeId, PreparedMermaidEntry>,
    rasters: VecDeque<MermaidRasterEntry>,
    raster_bytes: usize,
}

impl Default for MermaidCache {
    fn default() -> Self {
        Self::new()
    }
}

impl MermaidCache {
    pub(crate) fn new() -> Self {
        Self {
            prepared: HashMap::new(),
            rasters: VecDeque::new(),
            raster_bytes: 0,
        }
    }

    pub(crate) fn clear(&mut self) {
        self.prepared.clear();
        self.rasters.clear();
        self.raster_bytes = 0;
    }

    pub(crate) fn prune(&mut self, graph: &SceneGraph) {
        let live: HashSet<NodeId> = graph
            .node_ids()
            .filter(|id| {
                graph.is_attached(*id)
                    && graph
                        .node(*id)
                        .is_some_and(|node| node.kind() == ElementKind::Mermaid)
            })
            .collect();
        self.prepared.retain(|id, _| live.contains(id));
        let mut bytes = 0usize;
        self.rasters.retain(|entry| {
            let keep = live.contains(&NodeId(entry.key.node_id));
            if keep {
                bytes = bytes.saturating_add(entry.bytes);
            }
            keep
        });
        self.raster_bytes = bytes;
    }

    fn ensure_prepared(
        &mut self,
        node_id: NodeId,
        data: &solidraw_core::MermaidData,
        theme: Theme,
        css: &str,
    ) -> u64 {
        let key = mermaid_prepared_key(data, theme, css);
        let needs_prepare = self
            .prepared
            .get(&node_id)
            .is_none_or(|entry| entry.key != key);
        if needs_prepare {
            let (inlined_svg, parts, tree) = match inline_mermaid_svg(&data.svg, theme, css) {
                Ok(inlined) => {
                    let parts = extract_mermaid_parts(&inlined);
                    let tree = parse_svg_tree(&inlined);
                    (Some(inlined), parts, tree)
                }
                Err(_) => (None, Vec::new(), None),
            };
            self.prepared.insert(
                node_id,
                PreparedMermaidEntry {
                    key,
                    inlined_svg,
                    parts,
                    tree,
                },
            );
        }
        key
    }

    pub(crate) fn parts(
        &mut self,
        node_id: NodeId,
        data: &solidraw_core::MermaidData,
        theme: Theme,
        css: &str,
    ) -> Option<Vec<MermaidPart>> {
        self.ensure_prepared(node_id, data, theme, css);
        self.prepared.get(&node_id).map(|entry| entry.parts.clone())
    }

    pub(crate) fn raster_pixels(
        &mut self,
        node_id: NodeId,
        data: &solidraw_core::MermaidData,
        theme: Theme,
        css: &str,
        camera_scale: f64,
        rect: Rect,
    ) -> Option<Pixels> {
        if data.width <= 0.0 || data.height <= 0.0 {
            return None;
        }
        let prepared = self.ensure_prepared(node_id, data, theme, css);
        let fit = (rect.w / data.width).min(rect.h / data.height).max(0.0);
        let needed = camera_scale.max(0.01) * fit;
        let bucket: f64 = if needed <= 1.0 {
            1.0
        } else if needed <= 2.0 {
            2.0
        } else if needed <= 4.0 {
            4.0
        } else {
            8.0
        };
        let longest = data.width.max(data.height);
        let max_dim = f64::from(MERMAID_MAX_PIXEL_DIM);
        let scale = if longest > 0.0 {
            bucket.min(max_dim / longest)
        } else {
            bucket
        };
        let target_w = (data.width * scale)
            .ceil()
            .clamp(1.0, f64::from(MERMAID_MAX_PIXEL_DIM)) as u32;
        let target_h = (data.height * scale)
            .ceil()
            .clamp(1.0, f64::from(MERMAID_MAX_PIXEL_DIM)) as u32;
        let key = MermaidRasterKey {
            node_id: node_id.raw(),
            prepared,
            width: target_w,
            height: target_h,
        };
        if let Some(cached) = self.raster_get(&key) {
            return cached;
        }
        let pixels = {
            let tree = self.prepared.get(&node_id)?.tree.as_ref()?;
            rasterize_svg_tree_to_pixels(tree, target_w, target_h)
        };
        let bytes = if pixels.is_some() {
            (target_w as usize)
                .saturating_mul(target_h as usize)
                .saturating_mul(4)
        } else {
            0
        };
        self.raster_put(key, pixels.clone(), bytes);
        pixels
    }

    fn raster_get(&mut self, key: &MermaidRasterKey) -> Option<Option<Pixels>> {
        let position = self.rasters.iter().position(|entry| &entry.key == key)?;
        let entry = self.rasters.remove(position)?;
        let pixels = entry.pixels.clone();
        self.rasters.push_back(entry);
        Some(pixels)
    }

    fn raster_put(&mut self, key: MermaidRasterKey, pixels: Option<Pixels>, bytes: usize) {
        if let Some(position) = self.rasters.iter().position(|entry| entry.key == key)
            && let Some(removed) = self.rasters.remove(position)
        {
            self.raster_bytes = self.raster_bytes.saturating_sub(removed.bytes);
        }
        while !self.rasters.is_empty()
            && (self.rasters.len() >= MERMAID_RASTER_ENTRIES
                || self.raster_bytes.saturating_add(bytes) > MERMAID_RASTER_MAX_BYTES)
        {
            if let Some(removed) = self.rasters.pop_front() {
                self.raster_bytes = self.raster_bytes.saturating_sub(removed.bytes);
            }
        }
        self.raster_bytes = self.raster_bytes.saturating_add(bytes);
        self.rasters
            .push_back(MermaidRasterEntry { key, pixels, bytes });
    }
}

fn mermaid_prepared_key(data: &solidraw_core::MermaidData, theme: Theme, css: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    data.svg.hash(&mut hasher);
    data.width.to_bits().hash(&mut hasher);
    data.height.to_bits().hash(&mut hasher);
    theme.hash(&mut hasher);
    css.hash(&mut hasher);
    hasher.finish()
}

fn parse_svg_tree(document: &str) -> Option<usvg::Tree> {
    let options = usvg::Options {
        font_family: "Liberation Sans".to_owned(),
        ..usvg::Options::default()
    };
    let resolvers = usvg::Resolvers {
        font: &*SVG_FONTS,
        image_href: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    usvg::Tree::from_str(document, &options, &resolvers).ok()
}

fn rasterize_svg_tree_to_pixels(tree: &usvg::Tree, width: u32, height: u32) -> Option<Pixels> {
    let size = tree.size();
    if size.width() <= 0.0 || size.height() <= 0.0 {
        return None;
    }
    let sx = width as f32 / size.width();
    let sy = height as f32 / size.height();
    let mut pixmap = Pixmap::new(width, height)?;
    pixmap.fill(SkiaColor::TRANSPARENT);
    resvg::render(tree, Transform::from_scale(sx, sy), &mut pixmap.as_mut());
    let rgba = pixmap.take_demultiplied();
    Some(Pixels::from_rgba(width, height, rgba))
}

const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SVG_TEXT_BYTES: u64 = 2 * 1024 * 1024;

static SVG_FONTS: LazyLock<usvg::FontdbResolver> = LazyLock::new(|| {
    usvg::FontdbResolver::new(|| {
        let mut db = usvg::fontdb::Database::new();
        for (_, bytes) in solidraw_layout::bundled_fonts() {
            db.load_font_data(bytes.to_vec());
        }
        db.set_sans_serif_family("Liberation Sans");
        db.set_serif_family("Liberation Sans");
        db.set_cursive_family("Liberation Sans");
        db.set_fantasy_family("Liberation Sans");
        db.set_monospace_family("Liberation Mono");
        db
    })
});

fn rune_color(color: Rgba) -> Color {
    Color::srgba_u8(color.r, color.g, color.b, color.a)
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

fn prop_color(theme: Theme, node: &Node, name: &PropName, role: ColorRole) -> Option<Rgba> {
    node.prop(name)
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

fn palette_fill_as_stroke(theme: Theme, node: &Node) -> Option<Rgba> {
    let fill = node.prop(&PropName::Fill)?.as_str()?;
    let name = fill.trim().to_ascii_lowercase();
    theme.tokens().palette.get(&name).map(|swatch| swatch.solid)
}

struct Builder<'a> {
    graph: &'a SceneGraph,
    layout: &'a LayoutResult,
    theme: Theme,
    selected: &'a BTreeSet<NodeId>,
    assets: &'a AssetCache,
    mermaid: &'a RefCell<MermaidCache>,
    zoom: f32,
    project_root: Option<&'a FsPath>,
    deferred: Vec<El>,
}

impl<'a> Builder<'a> {
    #[allow(clippy::too_many_arguments)]
    fn new(
        graph: &'a SceneGraph,
        layout: &'a LayoutResult,
        theme: Theme,
        selected: &'a BTreeSet<NodeId>,
        assets: &'a AssetCache,
        mermaid: &'a RefCell<MermaidCache>,
        zoom: f32,
        project_root: Option<&'a FsPath>,
    ) -> Self {
        Self {
            graph,
            layout,
            theme,
            selected,
            assets,
            mermaid,
            zoom,
            project_root,
            deferred: Vec::new(),
        }
    }

    fn tokens(&self) -> &'static solidraw_core::ThemeTokens {
        self.theme.tokens()
    }

    /// Opacity of `id` including every ancestor, for elements drawn outside their parent.
    fn effective_opacity(&self, id: NodeId) -> f32 {
        std::iter::successors(Some(id), |id| self.graph.parent(*id))
            .filter_map(|id| self.graph.node(id)?.prop(&PropName::Opacity))
            .filter_map(parse_opacity)
            .product::<f64>() as f32
    }

    fn is_selected(&self, node: &Node) -> bool {
        self.selected.contains(&node.id())
    }

    fn node_text_color(&self, node: &Node, id: NodeId) -> Option<Rgba> {
        prop_color(self.theme, node, &PropName::Color, ColorRole::Text)
            .or_else(|| self.table_text_color(id))
    }

    fn table_text_color(&self, id: NodeId) -> Option<Rgba> {
        let mut cursor = Some(id);
        while let Some(current) = cursor {
            let node = self.graph.node(current)?;
            if node.kind() == ElementKind::Table {
                return prop_color(self.theme, node, &PropName::Color, ColorRole::Text);
            }
            if let Some(column) = self.layout.column_for_cell(current) {
                if let Some(color) = prop_color(self.theme, node, &PropName::Color, ColorRole::Text)
                {
                    return Some(color);
                }
                if let Some(token) = column.color.as_deref()
                    && let Some(color) = self.theme.resolve(token, ColorRole::Text)
                {
                    return Some(color);
                }
            }
            cursor = self.graph.parent(current);
        }
        None
    }

    fn render_scene(mut self) -> Vec<El> {
        let mut out = Vec::new();
        let root_children = self.graph.root().children().to_vec();
        for id in root_children {
            self.render_node(id, [0.0, 0.0], &mut out);
        }
        out.append(&mut self.deferred);
        for (id, arrow) in &self.layout.arrows {
            if let Some(el) = self.render_arrow(*id, arrow) {
                out.push(el);
            }
            if let Some(label) = self.render_arrow_label(*id, arrow) {
                out.push(label);
            }
        }
        out
    }

    fn render_children(
        &mut self,
        node: &Node,
        origin: [f32; 2],
        out: &mut Vec<El>,
        defer_anchored_notes: bool,
    ) {
        for child in node.children() {
            let Some(child_node) = self.graph.node(*child) else {
                continue;
            };
            match child_node.kind() {
                ElementKind::Arrow => continue,
                ElementKind::Note
                    if defer_anchored_notes && child_node.prop(&PropName::Anchor).is_some() =>
                {
                    let mut deferred = Vec::new();
                    self.render_node(*child, [0.0, 0.0], &mut deferred);
                    let opacity = self.effective_opacity(*child);
                    let turn = Turn::of(self.graph, self.layout, *child);
                    let rect = self.layout.get(*child).map(|entry| entry.rect);
                    self.deferred.extend(deferred.into_iter().map(|note| {
                        let note = note.opacity(opacity);
                        match rect {
                            Some(rect) if !turn.is_none() => turn.place(note, rect),
                            _ => note,
                        }
                    }));
                }
                _ => self.render_node(*child, origin, out),
            }
        }
    }

    fn render_node(&mut self, id: NodeId, origin: [f32; 2], out: &mut Vec<El>) {
        let Some(node) = self.graph.node(id).cloned() else {
            return;
        };
        let kind = node.kind();
        if matches!(
            kind,
            ElementKind::Root | ElementKind::TextNode | ElementKind::Arrow
        ) {
            return;
        }
        let Some(entry) = self.layout.get(id).cloned() else {
            self.render_children(&node, origin, out, false);
            return;
        };

        let rect = entry.rect;
        let w = rect.w as f32;
        let h = rect.h as f32;
        let x = (rect.x - f64::from(origin[0])) as f32;
        let y = (rect.y - f64::from(origin[1])) as f32;

        let turn = Turn::own(self.graph, self.layout, id);
        let has_handlers = node
            .props()
            .iter()
            .any(|(name, value)| value.is_handler() && name.as_str().starts_with("on"));
        let is_visual = matches!(
            kind,
            ElementKind::Box
                | ElementKind::Frame
                | ElementKind::Note
                | ElementKind::Table
                | ElementKind::Text
                | ElementKind::Svg
                | ElementKind::Mermaid
                | ElementKind::Image
                | ElementKind::Canvas
        ) || has_handlers
            || node
                .prop(&PropName::Opacity)
                .and_then(parse_opacity)
                .is_some_and(|opacity| opacity < 1.0)
            || !turn.is_none()
            || self.is_selected(&node);

        if !is_visual && entry.text_lines.is_empty() {
            // Transparent layout container: keep its children in the parent's coordinate space.
            self.render_children(&node, origin, out, false);
            return;
        }

        let mut container = el()
            .key(format!("node-{}", id.raw()))
            .absolute(x.max(-1.0e6), y.max(-1.0e6))
            .size(w.max(0.0), h.max(0.0));
        if let Some(opacity) = node.prop(&PropName::Opacity).and_then(parse_opacity)
            && opacity < 1.0
        {
            container = container.opacity(opacity as f32);
        }
        if !turn.is_none() {
            container = container.rotate(turn.radians());
        }

        let selected = self.is_selected(&node);
        let shape = entry
            .resolved_shape
            .clone()
            .unwrap_or(ResolvedShape::Rect { radius: 0.0 });

        // Frame/table children are clipped to the container's rounded box.
        if matches!(kind, ElementKind::Frame | ElementKind::Table) {
            let radius = visual_radius(
                &node,
                &entry,
                if kind == ElementKind::Frame { 8.0 } else { 6.0 },
            );
            container = container.clip_rounded(radius as f32);
        }

        let rect_origin = [rect.x as f32, rect.y as f32];
        let body_color;
        let title_color;
        let mut stroke;
        let mut stroke_width;
        let mut table_ctx: Option<(solidraw_layout::TableChrome, TableLayout)> = None;

        match kind {
            ElementKind::Box => {
                let tokens = self.tokens();
                let fill = prop_color(self.theme, &node, &PropName::Fill, ColorRole::Fill)
                    .unwrap_or(tokens.surface);
                let stroke_rgba =
                    prop_color(self.theme, &node, &PropName::Stroke, ColorRole::Stroke)
                        .or_else(|| palette_fill_as_stroke(self.theme, &node))
                        .unwrap_or(tokens.border);
                body_color = self.node_text_color(&node, id).unwrap_or(tokens.text);
                title_color = body_color;
                stroke = stroke_rgba;
                stroke_width = 1.5;
                if (fill.a != 0 || stroke.a != 0)
                    && let Some(bg) = shape_element(&shape, w, h, Some(fill), None, 0.0, false)
                {
                    container = container.child(bg);
                }
            }
            ElementKind::Frame => {
                let tokens = self.tokens();
                let fill = prop_color(self.theme, &node, &PropName::Fill, ColorRole::Fill)
                    .unwrap_or(tokens.surface);
                let stroke_rgba =
                    prop_color(self.theme, &node, &PropName::Stroke, ColorRole::Stroke)
                        .unwrap_or(tokens.border);
                let radius = visual_radius(&node, &entry, 8.0);
                body_color = self.node_text_color(&node, id).unwrap_or(tokens.text);
                title_color = body_color;
                stroke = stroke_rgba;
                stroke_width = 1.0;
                if fill.a != 0 {
                    container = container.child(rect_fill(w, h, radius as f32, fill));
                }
                let has_title = entry
                    .text_lines
                    .iter()
                    .any(|line| line.role == LineRole::Title);
                let header_height = if has_title {
                    (entry.content_rect.y - rect.y).max(0.0) as f32
                } else {
                    0.0
                };
                if header_height > 0.5 {
                    container = container
                        .child(rect_fill(w, header_height, 0.0, tokens.grid))
                        .child(rect_fill(w, 1.0, 0.0, tokens.border).absolute(0.0, header_height));
                }
            }
            ElementKind::Note => {
                let tokens = self.tokens();
                let palette = tokens.palette.yellow;
                let fill = prop_color(self.theme, &node, &PropName::Fill, ColorRole::Fill)
                    .unwrap_or(palette.soft);
                let stroke_rgba =
                    prop_color(self.theme, &node, &PropName::Stroke, ColorRole::Stroke)
                        .unwrap_or(palette.solid);
                let radius = visual_radius(&node, &entry, 6.0);
                let authored = self.node_text_color(&node, id);
                body_color = authored.unwrap_or(palette.text);
                title_color = authored.unwrap_or(palette.text);
                stroke = stroke_rgba;
                stroke_width = 1.0;
                if fill.a != 0 {
                    container = container.child(rect_fill(w, h, radius as f32, fill));
                }
            }
            ElementKind::Table => {
                let tokens = self.tokens();
                let radius = visual_radius(&node, &entry, 6.0);
                if let Some(chrome) = table_chrome(self.graph, self.layout, id, self.theme) {
                    body_color = chrome.body_text;
                    title_color = chrome.title_text;
                    stroke = chrome.frame.unwrap_or(Rgba::rgba(0, 0, 0, 0));
                    stroke_width = if chrome.frame.is_some() { 1.0 } else { 0.0 };
                    if chrome.surface.a != 0 {
                        container = container.child(rect_fill(w, h, radius as f32, chrome.surface));
                    }
                    for fill in &chrome.fills {
                        container = container.child(
                            rect_fill(fill.rect.w as f32, fill.rect.h as f32, 0.0, fill.color)
                                .absolute(
                                    (fill.rect.x - rect.x) as f32,
                                    (fill.rect.y - rect.y) as f32,
                                ),
                        );
                    }
                    table_ctx = Some((chrome, self.layout.table(id).cloned().unwrap_or_default()));
                } else {
                    body_color = tokens.text;
                    title_color = body_color;
                    stroke = Rgba::rgba(0, 0, 0, 0);
                    stroke_width = 0.0;
                }
            }
            ElementKind::Tr => {
                body_color = self
                    .node_text_color(&node, id)
                    .unwrap_or(self.tokens().text);
                title_color = body_color;
                stroke = Rgba::rgba(0, 0, 0, 0);
                stroke_width = 0.0;
            }
            ElementKind::Text => {
                let tokens = self.tokens();
                body_color = self.node_text_color(&node, id).unwrap_or(tokens.text);
                title_color = body_color;
                stroke = Rgba::rgba(0, 0, 0, 0);
                stroke_width = 0.0;
                if let Some(fill) = prop_color(self.theme, &node, &PropName::Fill, ColorRole::Fill)
                    && fill.a != 0
                {
                    let radius = shape_radius(&shape);
                    container = container.child(rect_fill(w, h, radius, fill));
                }
                if let Some(stroke_rgba) =
                    prop_color(self.theme, &node, &PropName::Stroke, ColorRole::Stroke)
                    && stroke_rgba.a != 0
                {
                    stroke = stroke_rgba;
                    stroke_width = 1.0;
                }
            }
            ElementKind::Svg | ElementKind::Image => {
                body_color = self.tokens().text;
                title_color = body_color;
                stroke = self.tokens().border;
                stroke_width = 0.0;
                container = container.child(self.render_asset(&node, &entry, id));
            }
            ElementKind::Mermaid => {
                let tokens = self.tokens();
                let radius = visual_radius(&node, &entry, 6.0);
                if node.mermaid_error().is_some() {
                    let red = tokens.palette.red;
                    body_color = red.text;
                    title_color = red.text;
                    stroke = red.solid;
                    stroke_width = 1.0;
                    if red.soft.a != 0 {
                        container = container.child(rect_fill(w, h, radius as f32, red.soft));
                    }
                } else if node.mermaid().is_some() {
                    body_color = tokens.text;
                    title_color = body_color;
                    stroke = Rgba::rgba(0, 0, 0, 0);
                    stroke_width = 0.0;
                    container = container.child(self.render_mermaid_asset(&node, &entry, id));
                } else {
                    let red = tokens.palette.red;
                    body_color = red.text;
                    title_color = red.text;
                    stroke = red.solid;
                    stroke_width = 1.0;
                    if red.soft.a != 0 {
                        container = container.child(rect_fill(w, h, radius as f32, red.soft));
                    }
                    container = container.child(
                        text("Mermaid diagram has not been rendered.")
                            .key(format!("mermaid-unresolved-{}", id.raw()))
                            .absolute(10.0, 10.0)
                            .w((w - 20.0).max(1.0))
                            .h((h - 20.0).max(1.0))
                            .font(TextStyle::new(13.0, 500.0))
                            .color(rune_color(red.text))
                            .wrap(),
                    );
                }
            }
            ElementKind::Row | ElementKind::Col | ElementKind::Grid => {
                body_color = self
                    .node_text_color(&node, id)
                    .unwrap_or(self.tokens().text);
                title_color = body_color;
                stroke = Rgba::rgba(0, 0, 0, 0);
                stroke_width = 0.0;
            }
            _ => {
                let tokens = self.tokens();
                let fill = prop_color(self.theme, &node, &PropName::Fill, ColorRole::Fill);
                let stroke_rgba =
                    prop_color(self.theme, &node, &PropName::Stroke, ColorRole::Stroke);
                body_color = self.node_text_color(&node, id).unwrap_or(tokens.text);
                title_color = body_color;
                stroke = stroke_rgba.unwrap_or(Rgba::rgba(0, 0, 0, 0));
                stroke_width = 1.5;
                if (fill.is_some() || stroke_rgba.is_some())
                    && let Some(bg) =
                        shape_element(&shape, w, h, fill, stroke_rgba, stroke_width, false)
                {
                    container = container.child(bg);
                }
            }
        }

        let lines = if let Some((chrome, table)) = table_ctx.as_ref() {
            self.table_line_els(id, &entry.text_lines, rect, chrome, table)
        } else {
            self.line_els(id, &entry.text_lines, rect, body_color, title_color)
        };
        container = container.children(lines);

        let mut child_els = Vec::new();
        if matches!(kind, ElementKind::Frame | ElementKind::Table) {
            self.render_children(&node, rect_origin, &mut child_els, true);
        } else {
            self.render_children(&node, rect_origin, &mut child_els, false);
        }
        container = container.children(child_els);
        if kind == ElementKind::Table
            && let Some((chrome, _)) = table_ctx.as_ref()
        {
            for rule in &chrome.rules {
                container = container.child(
                    rect_fill(rule.rect.w as f32, rule.rect.h as f32, 0.0, rule.color)
                        .absolute((rule.rect.x - rect.x) as f32, (rule.rect.y - rect.y) as f32),
                );
            }
        }

        // Border drawn after content for crisp edges over children.
        if stroke.a != 0 && stroke_width > 0.0 {
            match kind {
                ElementKind::Box => {
                    if let Some(border) =
                        shape_element(&shape, w, h, None, Some(stroke), stroke_width, true)
                    {
                        container = container.child(border);
                    }
                }
                ElementKind::Frame | ElementKind::Note | ElementKind::Table => {
                    let radius = match kind {
                        ElementKind::Frame => visual_radius(&node, &entry, 8.0),
                        ElementKind::Note | ElementKind::Table => visual_radius(&node, &entry, 6.0),
                        _ => 0.0,
                    };
                    container = container.child(rect_border(
                        w,
                        h,
                        radius as f32,
                        stroke,
                        stroke_width as f32,
                    ));
                }
                ElementKind::Text => {
                    container = container.child(rect_border(
                        w,
                        h,
                        shape_radius(&shape),
                        stroke,
                        stroke_width as f32,
                    ));
                }
                ElementKind::Mermaid => {
                    let radius = visual_radius(&node, &entry, 6.0);
                    container = container.child(rect_border(
                        w,
                        h,
                        radius as f32,
                        stroke,
                        stroke_width as f32,
                    ));
                }
                _ => {}
            }
        }

        if selected {
            let radius = shape_radius(&shape);
            container = container.child(
                rect_border(w, h, radius, self.tokens().selection, 2.0)
                    .non_scaling_strokes(true),
            );
        }

        out.push(container);
    }

    fn line_els(
        &self,
        owner: NodeId,
        lines: &[LaidOutLine],
        owner_rect: Rect,
        body_color: Rgba,
        title_color: Rgba,
    ) -> Vec<El> {
        let mut els = Vec::with_capacity(lines.len());
        for (index, line) in lines.iter().enumerate() {
            if line.text.trim().is_empty() {
                continue;
            }
            let color = if line.role == LineRole::Title {
                title_color
            } else {
                body_color
            };
            let family = match line.family {
                FontFamily::Mono => Family::Mono,
                FontFamily::Sans => Family::Sans,
            };
            let font = TextStyle::new(line.font_size as f32, line.weight as f32)
                .family(family)
                .lh(line.line_height as f32);
            let x = (line.rect.x - owner_rect.x) as f32;
            let y = (line.rect.y - owner_rect.y) as f32;
            let w = (line.rect.w as f32 + 2.0).max(1.0);
            let h = (line.rect.h as f32).max(1.0);
            els.push(
                text(line.text.clone())
                    .key(format!("ln-{}-{index}", owner.raw()))
                    .absolute(x, y)
                    .w(w)
                    .h(h)
                    .font(font)
                    .color(rune_color(color)),
            );
        }
        els
    }

    fn table_line_els(
        &self,
        owner: NodeId,
        lines: &[LaidOutLine],
        owner_rect: Rect,
        chrome: &solidraw_layout::TableChrome,
        table: &TableLayout,
    ) -> Vec<El> {
        let mut els = Vec::with_capacity(lines.len());
        for (index, line) in lines.iter().enumerate() {
            if line.text.trim().is_empty() {
                continue;
            }
            let color = match line.role {
                LineRole::Title => chrome.title_text,
                LineRole::Label => header_line_color(chrome, table, line, self.theme),
                _ => chrome.body_text,
            };
            let family = match line.family {
                FontFamily::Mono => Family::Mono,
                FontFamily::Sans => Family::Sans,
            };
            let font = TextStyle::new(line.font_size as f32, line.weight as f32)
                .family(family)
                .lh(line.line_height as f32);
            let x = (line.rect.x - owner_rect.x) as f32;
            let y = (line.rect.y - owner_rect.y) as f32;
            let w = (line.rect.w as f32 + 2.0).max(1.0);
            let h = (line.rect.h as f32).max(1.0);
            els.push(
                text(line.text.clone())
                    .key(format!("ln-{}-{index}", owner.raw()))
                    .absolute(x, y)
                    .w(w)
                    .h(h)
                    .font(font)
                    .color(rune_color(color)),
            );
        }
        els
    }

    fn render_mermaid_asset(&self, node: &Node, entry: &ComputedLayout, id: NodeId) -> El {
        let rect = entry.rect;
        let w = rect.w.max(1.0) as f32;
        let h = rect.h.max(1.0) as f32;
        let Some(data) = node.mermaid() else {
            return self.mermaid_placeholder(id, w, h);
        };
        let css = node
            .prop(&PropName::Css)
            .and_then(PropValue::as_str)
            .unwrap_or("");
        let pixels = self.mermaid.borrow_mut().raster_pixels(
            id,
            data,
            self.theme,
            css,
            f64::from(self.zoom),
            rect,
        );
        if let Some(pixels) = pixels {
            return el()
                .key(format!("mermaid-{}", id.raw()))
                .absolute(0.0, 0.0)
                .size(w, h)
                .pixels_fit(&pixels, SurfaceFit::Fit);
        }
        self.mermaid_placeholder(id, w, h)
    }

    fn mermaid_placeholder(&self, id: NodeId, w: f32, h: f32) -> El {
        let tokens = self.tokens();
        let shape = Shape::new()
            .rounded_rect([0.0, 0.0, w, h], 4.0, rune_color(tokens.surface))
            .line(
                [0.0, 0.0],
                [w, h],
                1.0,
                LineCap::Butt,
                rune_color(tokens.border),
            )
            .line(
                [w, 0.0],
                [0.0, h],
                1.0,
                LineCap::Butt,
                rune_color(tokens.border),
            );
        canvas(shape)
            .key(format!("mermaid-placeholder-{}", id.raw()))
            .absolute(0.0, 0.0)
            .size(w, h)
    }

    fn render_asset(&self, node: &Node, entry: &ComputedLayout, id: NodeId) -> El {
        let rect = entry.rect;
        let w = rect.w.max(1.0);
        let h = rect.h.max(1.0);
        let (src, text_content) = if matches!(node.kind(), ElementKind::Svg) {
            (String::new(), self.graph.text_content(id))
        } else {
            (
                node.prop(&PropName::Src)
                    .and_then(PropValue::as_str)
                    .unwrap_or("")
                    .to_owned(),
                String::new(),
            )
        };
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (id.raw(), self.theme, &src, &text_content).hash(&mut hasher);
        let key = format!(
            "asset-{:x}-{}x{}",
            hasher.finish(),
            w.round() as i64,
            h.round() as i64
        );
        let cached = self.assets.borrow().get(&key).cloned();
        let pixels = match cached {
            Some(value) => value,
            None => {
                let built = build_asset_pixels(node, rect, &src, &text_content, self.project_root);
                self.assets.borrow_mut().insert(key, built.clone());
                built
            }
        };
        if let Some(pixels) = pixels {
            return el()
                .key(format!("asset-{}", id.raw()))
                .absolute(0.0, 0.0)
                .size(w as f32, h as f32)
                .pixels_fit(&pixels, SurfaceFit::Fit);
        }
        // Placeholder: tinted grid box with a diagonal cross.
        let tokens = self.tokens();
        let shape = Shape::new()
            .rounded_rect([0.0, 0.0, w as f32, h as f32], 2.0, rune_color(tokens.grid))
            .line(
                [0.0, 0.0],
                [w as f32, h as f32],
                1.0,
                LineCap::Butt,
                rune_color(tokens.border),
            )
            .line(
                [w as f32, 0.0],
                [0.0, h as f32],
                1.0,
                LineCap::Butt,
                rune_color(tokens.border),
            );
        canvas(shape)
            .key(format!("placeholder-{}", id.raw()))
            .absolute(0.0, 0.0)
            .size(w as f32, h as f32)
    }

    fn render_arrow(&self, id: NodeId, arrow: &RoutedArrow) -> Option<El> {
        let node = self.graph.node(id)?;
        let stroke = prop_color(self.theme, node, &PropName::Stroke, ColorRole::Stroke)
            .unwrap_or(self.tokens().muted);
        let selected = self.is_selected(node);
        let bounds = arrow.bounds().inflate(16.0);
        let offset = solidraw_core::Point::new(bounds.x, bounds.y);
        let path = rune_path(&arrow.path, offset);

        let mut shape = Shape::new();
        if selected {
            shape = shape.stroke_path(
                &path,
                4.5,
                LineCap::Round,
                rune_color(self.tokens().selection),
            );
        }
        shape = shape.stroke_path(&path, 1.5, LineCap::Round, rune_color(stroke));

        let [start_dir, end_dir] = path_end_directions(&arrow.path);
        if arrow.start_head != ArrowHead::None {
            let direction = solidraw_core::Point::new(-start_dir.x, -start_dir.y);
            shape = append_head(
                shape,
                arrow.path.start,
                direction,
                arrow.start_head,
                stroke,
                offset,
            );
        }
        if let Some(end) = path_end_point(&arrow.path)
            && arrow.end_head != ArrowHead::None
        {
            shape = append_head(shape, end, end_dir, arrow.end_head, stroke, offset);
        }
        let arrow = canvas(shape)
            .key(format!("arrow-{}", id.raw()))
            .opacity(self.effective_opacity(id));
        Some(Turn::of(self.graph, self.layout, id).place(arrow, bounds))
    }

    fn render_arrow_label(&self, id: NodeId, arrow: &RoutedArrow) -> Option<El> {
        let label_rect = arrow.label_rect?;
        let node = self.graph.node(id)?;
        let label_color = prop_color(self.theme, node, &PropName::Color, ColorRole::Text)
            .unwrap_or(self.tokens().text);
        let tokens = self.tokens();
        let mut label = el()
            .key(format!("arrow-label-{}", id.raw()))
            .radius((label_rect.h / 2.0) as f32)
            .fill(rune_color(tokens.surface))
            .border(1.0, rune_color(tokens.border))
            .opacity(self.effective_opacity(id));
        for (index, line) in arrow.label_lines.iter().enumerate() {
            if line.text.trim().is_empty() {
                continue;
            }
            let family = match line.family {
                FontFamily::Mono => Family::Mono,
                _ => Family::Sans,
            };
            let font = TextStyle::new(line.font_size as f32, line.weight as f32)
                .family(family)
                .lh(line.line_height as f32);
            label = label.child(
                text(line.text.clone())
                    .key(format!("arrow-line-{}-{index}", id.raw()))
                    .absolute(
                        (line.rect.x - label_rect.x) as f32,
                        (line.rect.y - label_rect.y) as f32,
                    )
                    .w((line.rect.w as f32 + 2.0).max(1.0))
                    .h((line.rect.h as f32).max(1.0))
                    .font(font)
                    .color(rune_color(label_color)),
            );
        }
        Some(Turn::of(self.graph, self.layout, id).place(label, label_rect))
    }
}

fn shape_radius(shape: &ResolvedShape) -> f32 {
    match shape {
        ResolvedShape::Rect { radius } | ResolvedShape::Pill { radius } => *radius as f32,
        _ => 0.0,
    }
}

fn rect_fill(w: f32, h: f32, radius: f32, color: Rgba) -> El {
    el().absolute(0.0, 0.0)
        .size(w.max(0.0), h.max(0.0))
        .radius(radius.max(0.0))
        .fill(rune_color(color))
}

fn rect_border(w: f32, h: f32, radius: f32, color: Rgba, width: f32) -> El {
    el().absolute(0.0, 0.0)
        .size(w.max(0.0), h.max(0.0))
        .radius(radius.max(0.0))
        .border(width.max(0.0), rune_color(color))
}

fn shape_element(
    shape: &ResolvedShape,
    w: f32,
    h: f32,
    fill: Option<Rgba>,
    stroke: Option<Rgba>,
    stroke_width: f64,
    border_only: bool,
) -> Option<El> {
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    match shape {
        ResolvedShape::Rect { radius } | ResolvedShape::Pill { radius } => {
            if border_only {
                let stroke = stroke?;
                if stroke.a == 0 {
                    return None;
                }
                Some(rect_border(
                    w,
                    h,
                    *radius as f32,
                    stroke,
                    stroke_width as f32,
                ))
            } else {
                let fill = fill?;
                let mut e = el()
                    .absolute(0.0, 0.0)
                    .size(w, h)
                    .radius((*radius as f32).max(0.0));
                if fill.a != 0 {
                    e = e.fill(rune_color(fill));
                }
                if let Some(stroke) = stroke
                    && stroke.a != 0
                    && stroke_width > 0.0
                {
                    e = e.border(stroke_width as f32, rune_color(stroke));
                }
                Some(e)
            }
        }
        ResolvedShape::Ellipse | ResolvedShape::Diamond | ResolvedShape::Cylinder { .. } => {
            if border_only && stroke.is_none_or(|c| c.a == 0) {
                return None;
            }
            if !border_only && fill.is_none_or(|c| c.a == 0) && stroke.is_none_or(|c| c.a == 0) {
                return None;
            }
            let mut canvas_shape = Shape::new();
            if !border_only
                && let Some(fill) = fill
                && fill.a != 0
            {
                canvas_shape = append_shape_fill(canvas_shape, shape, w, h, fill);
            }
            if let Some(stroke) = stroke
                && stroke.a != 0
            {
                canvas_shape = append_shape_stroke(
                    canvas_shape,
                    shape,
                    w,
                    h,
                    stroke,
                    if border_only {
                        2.0
                    } else {
                        stroke_width as f32
                    },
                );
            }
            if canvas_shape.is_empty() {
                return None;
            }
            Some(canvas(canvas_shape).absolute(0.0, 0.0).size(w, h))
        }
    }
}

fn shape_svg_path(shape: &ResolvedShape, w: f32, h: f32) -> Option<String> {
    match shape {
        ResolvedShape::Ellipse => Some(ellipse_path(w, h)),
        ResolvedShape::Diamond => {
            let cx = w * 0.5;
            let cy = h * 0.5;
            Some(format!("M {cx} 0 L {w} {cy} L {cx} {h} L 0 {cy} Z"))
        }
        ResolvedShape::Cylinder { cap_height } => {
            let cap = (*cap_height as f32).max(0.0).min(h * 0.5).min(w * 0.5);
            if cap <= 0.0 {
                return None;
            }
            let rx = w * 0.5;
            Some(format!(
                "M 0 {cap} A {rx} {cap} 0 0 1 {w} {cap} L {w} {} A {rx} {cap} 0 0 1 0 {} Z",
                h - cap,
                h - cap
            ))
        }
        _ => None,
    }
}

fn ellipse_path(w: f32, h: f32) -> String {
    let cy = h * 0.5;
    let rx = w * 0.5;
    let ry = h * 0.5;
    format!("M 0 {cy} A {rx} {ry} 0 1 0 {w} {cy} A {rx} {ry} 0 1 0 0 {cy} Z")
}

fn append_shape_fill(
    mut shape: Shape,
    resolved: &ResolvedShape,
    w: f32,
    h: f32,
    color: Rgba,
) -> Shape {
    if let Some(d) = shape_svg_path(resolved, w, h) {
        shape = shape.fill_svg(&d, rune_color(color));
    }
    shape
}

fn append_shape_stroke(
    mut shape: Shape,
    resolved: &ResolvedShape,
    w: f32,
    h: f32,
    color: Rgba,
    width: f32,
) -> Shape {
    if let Some(d) = shape_svg_path(resolved, w, h) {
        shape = shape.stroke_svg(&d, width, LineCap::Round, rune_color(color));
    }
    shape
}

fn rune_path(path: &solidraw_core::Path, offset: solidraw_core::Point) -> RunePath {
    let start = [
        (path.start.x - offset.x) as f32,
        (path.start.y - offset.y) as f32,
    ];
    let mut out = RunePath::new().move_to(start);
    for segment in &path.segments {
        match *segment {
            solidraw_core::PathSegment::Line { to } => {
                out = out.line_to([(to.x - offset.x) as f32, (to.y - offset.y) as f32]);
            }
            solidraw_core::PathSegment::Cubic { c1, c2, to } => {
                out = out.cubic_to(
                    [(c1.x - offset.x) as f32, (c1.y - offset.y) as f32],
                    [(c2.x - offset.x) as f32, (c2.y - offset.y) as f32],
                    [(to.x - offset.x) as f32, (to.y - offset.y) as f32],
                );
            }
        }
    }
    out
}

fn path_end_point(path: &solidraw_core::Path) -> Option<solidraw_core::Point> {
    match path.segments.last()? {
        solidraw_core::PathSegment::Line { to } | solidraw_core::PathSegment::Cubic { to, .. } => {
            Some(*to)
        }
    }
}

fn unit(dx: f64, dy: f64) -> solidraw_core::Point {
    let length = (dx * dx + dy * dy).sqrt();
    if length.is_finite() && length > 1.0e-9 {
        solidraw_core::Point::new(dx / length, dy / length)
    } else {
        solidraw_core::Point::new(1.0, 0.0)
    }
}

fn path_end_directions(path: &solidraw_core::Path) -> [solidraw_core::Point; 2] {
    let start = path.start;
    let start_dir = match path.segments.first() {
        Some(solidraw_core::PathSegment::Line { to }) => unit(to.x - start.x, to.y - start.y),
        Some(solidraw_core::PathSegment::Cubic { c1, c2, to }) => {
            if (c1.x - start.x).abs() > 1.0e-9 || (c1.y - start.y).abs() > 1.0e-9 {
                unit(c1.x - start.x, c1.y - start.y)
            } else if (c2.x - start.x).abs() > 1.0e-9 || (c2.y - start.y).abs() > 1.0e-9 {
                unit(c2.x - start.x, c2.y - start.y)
            } else {
                unit(to.x - start.x, to.y - start.y)
            }
        }
        None => solidraw_core::Point::new(1.0, 0.0),
    };
    let mut current = start;
    let mut end_dir = start_dir;
    for segment in &path.segments {
        match *segment {
            solidraw_core::PathSegment::Line { to } => {
                end_dir = unit(to.x - current.x, to.y - current.y);
                current = to;
            }
            solidraw_core::PathSegment::Cubic { c1, c2, to } => {
                let d = if (to.x - c2.x).abs() > 1.0e-9 || (to.y - c2.y).abs() > 1.0e-9 {
                    unit(to.x - c2.x, to.y - c2.y)
                } else if (to.x - c1.x).abs() > 1.0e-9 || (to.y - c1.y).abs() > 1.0e-9 {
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

fn append_head(
    mut shape: Shape,
    tip: solidraw_core::Point,
    dir: solidraw_core::Point,
    head: ArrowHead,
    color: Rgba,
    offset: solidraw_core::Point,
) -> Shape {
    let length = 10.0;
    let half = 4.0;
    let perp = solidraw_core::Point::new(-dir.y, dir.x);
    let back = solidraw_core::Point::new(tip.x - dir.x * length, tip.y - dir.y * length);
    let left = solidraw_core::Point::new(back.x + perp.x * half, back.y + perp.y * half);
    let right = solidraw_core::Point::new(back.x - perp.x * half, back.y - perp.y * half);
    let local = |p: solidraw_core::Point| [(p.x - offset.x) as f32, (p.y - offset.y) as f32];
    let color = rune_color(color);
    match head {
        ArrowHead::None => {}
        ArrowHead::Arrow => {
            shape = shape.stroke_with(
                vec![local(left), local(tip), local(right)],
                false,
                1.8,
                LineCap::Round,
                color,
            );
        }
        ArrowHead::Triangle => {
            shape = shape.fill(vec![local(tip), local(left), local(right)], color);
        }
        ArrowHead::Diamond => {
            let side1 = solidraw_core::Point::new(
                tip.x - dir.x * length / 2.0 + perp.x * half,
                tip.y - dir.y * length / 2.0 + perp.y * half,
            );
            let rear = solidraw_core::Point::new(tip.x - dir.x * length, tip.y - dir.y * length);
            let side2 = solidraw_core::Point::new(
                tip.x - dir.x * length / 2.0 - perp.x * half,
                tip.y - dir.y * length / 2.0 - perp.y * half,
            );
            shape = shape.fill(
                vec![local(tip), local(side1), local(rear), local(side2)],
                color,
            );
        }
        ArrowHead::Circle => {
            let center = solidraw_core::Point::new(tip.x - dir.x * half, tip.y - dir.y * half);
            let mut pts = Vec::with_capacity(24);
            for index in 0..24 {
                let angle = index as f64 / 24.0 * std::f64::consts::TAU;
                pts.push(local(solidraw_core::Point::new(
                    center.x + angle.cos() * half,
                    center.y + angle.sin() * half,
                )));
            }
            shape = shape.fill(pts, color);
        }
        ArrowHead::Bar => {
            let a = solidraw_core::Point::new(tip.x + perp.x * 5.0, tip.y + perp.y * 5.0);
            let b = solidraw_core::Point::new(tip.x - perp.x * 5.0, tip.y - perp.y * 5.0);
            shape = shape.line(local(a), local(b), 2.0, LineCap::Round, color);
        }
    }
    shape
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

fn svg_document(code: &str, w: f64, h: f64) -> Option<String> {
    let stripped = strip_xml_prolog(code.trim());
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
    if looks_full {
        Some(trimmed.to_owned())
    } else {
        Some(format!(
            "<svg xmlns=\"{SVG_NS}\" xmlns:xlink=\"{XLINK_NS}\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\">{trimmed}</svg>",
            w.max(1.0),
            h.max(1.0),
            w.max(1.0),
            h.max(1.0),
        ))
    }
}

fn image_wrapper_svg(href: &str, w: f64, h: f64) -> String {
    format!(
        "<svg xmlns=\"{SVG_NS}\" xmlns:xlink=\"{XLINK_NS}\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\"><image href=\"{href}\" width=\"{}\" height=\"{}\" preserveAspectRatio=\"xMidYMid meet\" /></svg>",
        w.max(1.0),
        h.max(1.0),
        w.max(1.0),
        h.max(1.0),
        w.max(1.0),
        h.max(1.0),
    )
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

/// Resolve a local asset beside its module or under the project root, wherever the
/// process was started.
fn resolve_asset_path(node: &Node, src: &str, project_root: Option<&FsPath>) -> Option<PathBuf> {
    let project_root = project_root.unwrap_or(FsPath::new(""));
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
        let candidate = project_root.join(base).join(&path);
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
    let path = project_root.join(path);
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

fn read_image_asset(path: &FsPath) -> Option<(&'static str, Vec<u8>)> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let mime = sniff_image_mime(&bytes)?;
    Some((mime, bytes))
}

fn build_asset_pixels(
    node: &Node,
    rect: Rect,
    src: &str,
    text_content: &str,
    project_root: Option<&FsPath>,
) -> Option<Pixels> {
    let w = rect.w.max(1.0);
    let h = rect.h.max(1.0);
    let mut document: Option<String> = None;

    if matches!(node.kind(), ElementKind::Svg) {
        if !text_content.trim().is_empty() {
            document = svg_document(text_content, w, h);
        }
    } else {
        let src = src.trim();
        if !src.is_empty() {
            if src.starts_with("data:") {
                if is_safe_data_image(src) {
                    document = Some(image_wrapper_svg(src, w, h));
                }
            } else if !src.starts_with("http://")
                && !src.starts_with("https://")
                && let Some(path) = resolve_asset_path(node, src, project_root)
            {
                if let Some((mime, bytes)) = read_image_asset(&path) {
                    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
                    document = Some(image_wrapper_svg(
                        &format!("data:{mime};base64,{encoded}"),
                        w,
                        h,
                    ));
                } else if let Some(text) = read_asset_text(&path) {
                    document = svg_document(&text, w, h);
                }
            }
        }
    }

    let document = document.as_ref()?;
    rasterize_svg(document, (w.max(h) * 2.0).clamp(64.0, 1024.0) as u32)
}

fn rasterize_svg(document: &str, target_px: u32) -> Option<Pixels> {
    let options = usvg::Options {
        font_family: "Liberation Sans".to_owned(),
        ..usvg::Options::default()
    };
    let resolvers = usvg::Resolvers {
        font: &*SVG_FONTS,
        image_href: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    let tree = usvg::Tree::from_str(document, &options, &resolvers).ok()?;
    let size = tree.size();
    if size.width() <= 0.0 || size.height() <= 0.0 {
        return None;
    }
    let long = size.width().max(size.height());
    let scale = (target_px.max(1) as f32 / long).clamp(0.05, 4.0);
    let pw = (size.width() * scale).ceil().max(1.0) as u32;
    let ph = (size.height() * scale).ceil().max(1.0) as u32;
    let mut pixmap = Pixmap::new(pw, ph)?;
    pixmap.fill(SkiaColor::TRANSPARENT);
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    let rgba = pixmap.take_demultiplied();
    Some(Pixels::from_rgba(pw, ph, rgba))
}

/// Render the scene's world-space elements (without viewport/chrome).
pub fn render_world(s: &ViewerState, graph: &SceneGraph) -> Vec<El> {
    Builder::new(
        graph,
        &s.layout,
        s.theme,
        &s.selection_nodes,
        &s.assets,
        &s.mermaid,
        s.camera.settled_scale(),
        s.engine.project_root(),
    )
    .render_scene()
}

pub fn arrow_tolerance_world(s: &ViewerState) -> f64 {
    f64::from(ARROW_HIT_TOLERANCE_PX as f32) / f64::from(s.camera.scale().max(f32::EPSILON))
}
