//! Scene graph to deterministic geometry solver.

use std::collections::{BTreeMap, HashMap};

use solidraw_core::{
    Align, ElementKind, Length, NodeId, PropName, PropValue, Props, Rect, SceneGraph, Shape,
};
use taffy::{
    AlignContent, AlignSelf, AvailableSpace, Baselines, Display, FlexDirection, FlexWrap,
    JustifyContent, JustifySelf, LayoutInput, LayoutOutput, RunMode, Style, TaffyTree,
    geometry::{Line, Size as TSize},
    style::{
        Dimension, GridTemplateComponent, LengthPercentage, LengthPercentageAuto,
        TrackSizingFunction,
    },
    style_helpers::{FromLength, TaffyAuto, flex, length, line, span},
};

use crate::LayoutError;
use crate::arrows::route_arrows;
use crate::notes::{Attached, place_note};
use crate::references::{References, ancestors_or_self};
use crate::result::{ComputedLayout, LaidOutLine, LayoutResult, LineRole, ResolvedShape};
use crate::style::{
    DEFAULT_BOX_PADDING, DEFAULT_CANVAS_PADDING, DEFAULT_CONTAINER_PADDING, DEFAULT_MEDIA_HEIGHT,
    DEFAULT_MEDIA_WIDTH, Edges, GridColumnSpec, HEADER_VERTICAL_PADDING, TABLE_CELL_PADDING_X,
    TABLE_CELL_PADDING_Y, TextStyle, align_items, dimension_from_length, has_explicit_size,
    justify_content, padding_rect, parse_align, parse_gap, parse_grid_columns, parse_justify,
    parse_padding, parse_px_prop, parse_radius, parse_shape, parse_size_length, parse_title,
    parse_weight, parse_wrap,
};
use crate::table::{
    ColumnWidth, align_lines, align_offset, cell_style, header_style, parse_bool_prop,
    parse_table_borders, table_layout, table_model, to_output_lines,
};
use crate::text::{TextSystem, WrapMode};

const SQRT_2: f64 = std::f64::consts::SQRT_2;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum FlowParentExt {
    Row,
    Col,
    Grid,
}

/// A layout engine that owns the bundled-font shaper.
#[derive(Debug, Default)]
pub struct LayoutEngine {
    text: TextSystem,
    subtree_cache: HashMap<SolveKey, LayoutResult>,
    box_size_cache: HashMap<BoxSizeKey, (f64, f64)>,
    references: References,
}

impl LayoutEngine {
    /// Create an engine with only the bundled Liberation faces loaded.
    pub fn new() -> Self {
        Self {
            text: TextSystem::new(),
            subtree_cache: HashMap::new(),
            box_size_cache: HashMap::new(),
            references: References::default(),
        }
    }

    /// Solve the scene graph from the scene root.
    pub fn layout(&mut self, graph: &SceneGraph) -> Result<LayoutResult, LayoutError> {
        self.subtree_cache.clear();
        self.box_size_cache.clear();
        self.references = References::new(graph);
        let mut result = LayoutResult::default();
        let root = graph.root();
        for child_id in root.children().iter().copied() {
            let Some(child) = graph.node(child_id) else {
                continue;
            };
            if self.references.is_out_of_flow(graph, child_id) {
                continue;
            }
            if child.kind() == ElementKind::TextNode {
                // Raw text at the scene root is not a drawable node; skip it.
                continue;
            }
            let available = TSize {
                width: AvailableSpace::MaxContent,
                height: AvailableSpace::MaxContent,
            };
            let child_layout = self.solve_subtree_with_inherited(
                graph,
                child_id,
                available,
                TextStyle::default(),
            )?;
            result.absorb(child_layout);
        }

        self.place_anchored_notes(graph, &mut result)?;

        // Fill in placeholder entries for raw #text nodes (they own no lines).
        let attached_ids: Vec<NodeId> = graph
            .node_ids()
            .filter(|id| graph.is_attached(*id))
            .collect();
        for id in attached_ids {
            if result.nodes.contains_key(&id) {
                continue;
            }
            let Some(node) = graph.node(id) else {
                continue;
            };
            if node.kind() != ElementKind::TextNode {
                continue;
            }
            let mut cursor = graph.parent(id);
            while let Some(parent) = cursor {
                if let Some(parent_node) = graph.node(parent)
                    && parent_node.kind() == ElementKind::Arrow
                {
                    break;
                }
                if parent != NodeId::ROOT
                    && let Some(parent_layout) = result.nodes.get(&parent)
                {
                    let rect = parent_layout.content_rect;
                    result.nodes.insert(
                        id,
                        ComputedLayout {
                            rect,
                            content_rect: rect,
                            text_lines: Vec::new(),
                            clipped_text: false,
                            resolved_shape: None,
                        },
                    );
                    break;
                }
                cursor = graph.parent(parent);
            }
        }

        // Finalize shapes, clipping and scene bounds.
        let ids: Vec<NodeId> = result.nodes.keys().copied().collect();
        for id in &ids {
            if let Some(layout) = result.nodes.get_mut(id) {
                finalize_header_content_rect(graph, *id, layout);
                finalize_shape(graph, *id, layout);
                finalize_clip(graph, *id, layout);
            }
        }

        result.arrows = route_arrows(graph, &self.references, &mut self.text, &result.nodes);

        let bounds = result
            .nodes
            .values()
            .map(|layout| layout.rect)
            .chain(result.arrows.values().map(|arrow| arrow.bounds()))
            .reduce(|bounds, rect| bounds.union(&rect))
            .unwrap_or_default();
        result.nodes.insert(
            NodeId::ROOT,
            ComputedLayout {
                rect: bounds,
                content_rect: bounds,
                text_lines: Vec::new(),
                clipped_text: false,
                resolved_shape: None,
            },
        );
        result.bounds = bounds;
        Ok(result)
    }
}

/// One-shot convenience wrapper around [`LayoutEngine::layout`].
pub fn layout(graph: &SceneGraph) -> Result<LayoutResult, LayoutError> {
    LayoutEngine::new().layout(graph)
}

// --- internal taffy tree plumbing -----------------------------------------

#[derive(Clone, Debug)]
enum TaffyRole {
    Scene(NodeId),
    Synthetic {
        owner: NodeId,
        role: LineRole,
        text_nodes: Vec<NodeId>,
    },
    TableGrid {
        table_id: NodeId,
    },
    Virtual,
}

#[derive(Clone, Debug)]
enum MeasureKind {
    None,
    Text {
        text: String,
        style: TextStyle,
    },
    Media,
    Intrinsic {
        width: f64,
        height: f64,
    },
    Canvas {
        node_id: NodeId,
        inherited: TextStyle,
        stretched_w: bool,
        stretched_h: bool,
    },
    BoxIsland {
        node_id: NodeId,
        shape: Shape,
        inherited: TextStyle,
    },
}

#[derive(Clone, Debug)]
struct NodeMeta {
    role: TaffyRole,
    measure: MeasureKind,
    text_align: Option<Align>,
}

#[derive(Clone, Debug)]
struct NodeCtx {
    measure: MeasureKind,
}

struct SyntheticSpec {
    owner: NodeId,
    role: LineRole,
    text_nodes: Vec<NodeId>,
    text: String,
    style: TextStyle,
    align: Option<Align>,
}

struct BuildContext {
    parent_kind: Option<FlowParentExt>,
    inherited: TextStyle,
    stretch: (bool, bool),
    text_align: Option<Align>,
}

struct CanvasConstraints {
    available_w: Option<f64>,
    available_h: Option<f64>,
    known_w: Option<f64>,
    known_h: Option<f64>,
    stretched_w: bool,
    stretched_h: bool,
}

enum MeasureRecord {
    TextWidth(Option<f64>),
    CanvasFlags(bool, bool),
}

struct BuiltFlow {
    taffy: TaffyTree<NodeCtx>,
    root: taffy::NodeId,
    meta: HashMap<taffy::NodeId, NodeMeta>,
    text_constraints: HashMap<taffy::NodeId, Option<f64>>,
    canvas_flags: HashMap<taffy::NodeId, (bool, bool)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum AvailableKey {
    Definite(u32),
    MinContent,
    MaxContent,
}

impl AvailableKey {
    fn from_available(available: AvailableSpace) -> Self {
        match available {
            AvailableSpace::Definite(value) => Self::Definite(value.to_bits()),
            AvailableSpace::MinContent => Self::MinContent,
            AvailableSpace::MaxContent => Self::MaxContent,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct TextStyleKey {
    font_size: u64,
    weight: u16,
    line_height: u64,
    family: solidraw_core::FontFamily,
}

impl TextStyleKey {
    fn from_style(style: TextStyle) -> Self {
        Self {
            font_size: style.font_size.to_bits(),
            weight: style.weight,
            line_height: style.line_height.to_bits(),
            family: style.family,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct SolveKey {
    node_id: NodeId,
    width: AvailableKey,
    height: AvailableKey,
    inherited: TextStyleKey,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct BoxSizeKey {
    box_id: NodeId,
    width: Option<u64>,
    height: Option<u64>,
    inherited: TextStyleKey,
}

#[derive(Default)]
struct ExtractOutput {
    result: LayoutResult,
    extra_lines: BTreeMap<NodeId, Vec<LaidOutLine>>,
}

impl LayoutEngine {
    fn solve_subtree_with_inherited(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        available: TSize<AvailableSpace>,
        inherited: TextStyle,
    ) -> Result<LayoutResult, LayoutError> {
        let key = SolveKey {
            node_id,
            width: AvailableKey::from_available(available.width),
            height: AvailableKey::from_available(available.height),
            inherited: TextStyleKey::from_style(inherited),
        };
        if let Some(cached) = self.subtree_cache.get(&key) {
            return Ok(cached.clone());
        }
        let mut built = self.build_flow_tree(graph, node_id, None, inherited)?;
        self.compute_built(graph, &mut built, available)?;
        let mut out = ExtractOutput::default();
        self.extract_walk(graph, &built, built.root, (0.0, 0.0), true, &mut out)?;
        self.subtree_cache.insert(key, out.result.clone());
        Ok(out.result)
    }

    fn build_flow_tree(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        parent_kind: Option<FlowParentExt>,
        inherited: TextStyle,
    ) -> Result<BuiltFlow, LayoutError> {
        let mut taffy = TaffyTree::new();
        taffy.disable_rounding();
        let mut meta = HashMap::new();
        let root = self.build_taffy_node(
            graph,
            &mut taffy,
            &mut meta,
            node_id,
            BuildContext {
                parent_kind,
                inherited,
                stretch: (false, false),
                text_align: None,
            },
        )?;
        Ok(BuiltFlow {
            taffy,
            root,
            meta,
            text_constraints: HashMap::new(),
            canvas_flags: HashMap::new(),
        })
    }

    fn compute_built(
        &mut self,
        graph: &SceneGraph,
        built: &mut BuiltFlow,
        available: TSize<AvailableSpace>,
    ) -> Result<(), LayoutError> {
        let mut deferred_error: Option<LayoutError> = None;
        let BuiltFlow {
            taffy,
            root,
            text_constraints,
            canvas_flags,
            ..
        } = built;
        let root = *root;
        taffy.compute_layout_with_measure(root, available, |inputs, id, ctx, style| {
            let measure = ctx
                .map(|context| context.measure.clone())
                .unwrap_or(MeasureKind::None);
            let (output, record) =
                self.measure_leaf(graph, inputs, &measure, style, &mut deferred_error);
            if inputs.run_mode == RunMode::PerformLayout
                && let Some(record) = record
            {
                match record {
                    MeasureRecord::TextWidth(width) => {
                        text_constraints.insert(id, width);
                    }
                    MeasureRecord::CanvasFlags(width, height) => {
                        canvas_flags.insert(id, (width, height));
                    }
                }
            }
            output
        })?;
        if let Some(error) = deferred_error {
            return Err(error);
        }
        Ok(())
    }

    fn build_taffy_node(
        &mut self,
        graph: &SceneGraph,
        taffy: &mut TaffyTree<NodeCtx>,
        meta: &mut HashMap<taffy::NodeId, NodeMeta>,
        node_id: NodeId,
        context: BuildContext,
    ) -> Result<taffy::NodeId, LayoutError> {
        let BuildContext {
            parent_kind,
            inherited,
            stretch: parent_stretch,
            text_align: parent_align,
        } = context;
        let Some(node) = graph.node(node_id) else {
            return Err(LayoutError::UnknownNode(node_id));
        };
        let kind = node.kind();
        let props = node.props();

        let mut effective = inherited;
        apply_text_style(&mut effective, kind, props);
        let own_align = props
            .get(&PropName::Align)
            .and_then(PropValue::as_str)
            .and_then(Align::parse);
        let cell_inheritance = parent_align.is_some();
        let text_align = if cell_inheritance {
            own_align.or(parent_align)
        } else if kind == ElementKind::Text {
            own_align
        } else {
            None
        };

        let box_shape = if kind == ElementKind::Box {
            parse_shape(props)
        } else {
            Shape::Rect
        };
        let is_box_island =
            kind == ElementKind::Box && matches!(box_shape, Shape::Ellipse | Shape::Diamond);

        let style = self.build_style(graph, node_id, parent_kind)?;
        let is_container = matches!(
            kind,
            ElementKind::Row
                | ElementKind::Col
                | ElementKind::Grid
                | ElementKind::Frame
                | ElementKind::Note
                | ElementKind::Table
        ) || (kind == ElementKind::Box && !is_box_island);

        if is_container {
            let mut children = Vec::new();
            if matches!(
                kind,
                ElementKind::Frame | ElementKind::Note | ElementKind::Table
            ) && let Some(title) = parse_title(props)
            {
                let taffy_id = self.push_synthetic_text(
                    taffy,
                    meta,
                    SyntheticSpec {
                        owner: node_id,
                        role: LineRole::Title,
                        text_nodes: Vec::new(),
                        text: title,
                        style: header_title_style(props),
                        align: None,
                    },
                )?;
                children.push(taffy_id);
            }
            if kind == ElementKind::Table {
                let grid =
                    self.build_table_grid(graph, taffy, meta, node_id, table_base_style(props))?;
                children.push(grid);
                let taffy_id = taffy.new_with_children(style, &children)?;
                meta.insert(
                    taffy_id,
                    NodeMeta {
                        role: TaffyRole::Scene(node_id),
                        measure: MeasureKind::None,
                        text_align,
                    },
                );
                return Ok(taffy_id);
            }
            let child_parent = container_child_parent(kind);
            let child_stretch = container_child_stretch(kind, props);
            let node_children: Vec<NodeId> = node.children().to_vec();
            let mut index = 0usize;
            while index < node_children.len() {
                let child_id = node_children[index];
                let Some(child) = graph.node(child_id) else {
                    index += 1;
                    continue;
                };
                match child.kind() {
                    ElementKind::TextNode => {
                        let mut text = String::new();
                        let mut text_nodes = Vec::new();
                        while index < node_children.len() {
                            let candidate_id = node_children[index];
                            let Some(candidate) = graph.node(candidate_id) else {
                                break;
                            };
                            if candidate.kind() != ElementKind::TextNode {
                                break;
                            }
                            if let Some(value) = candidate.text() {
                                text.push_str(value);
                            }
                            text_nodes.push(candidate_id);
                            index += 1;
                        }
                        if !text.is_empty() {
                            let taffy_id = self.push_synthetic_text(
                                taffy,
                                meta,
                                SyntheticSpec {
                                    owner: node_id,
                                    role: LineRole::Body,
                                    text_nodes,
                                    text,
                                    style: effective,
                                    align: if cell_inheritance { text_align } else { None },
                                },
                            )?;
                            children.push(taffy_id);
                        }
                    }
                    _ if self.references.is_out_of_flow(graph, child_id) => {
                        index += 1;
                    }
                    _ => {
                        let child_taffy = self.build_taffy_node(
                            graph,
                            taffy,
                            meta,
                            child_id,
                            BuildContext {
                                parent_kind: Some(child_parent),
                                inherited: effective,
                                stretch: child_stretch,
                                text_align: if cell_inheritance { text_align } else { None },
                            },
                        )?;
                        children.push(child_taffy);
                        index += 1;
                    }
                }
            }
            let mut style = style;
            if matches!(kind, ElementKind::Frame | ElementKind::Note)
                && children.len() > 1
                && parse_title(props).is_some()
                && parse_justify(props, solidraw_core::Justify::Start)
                    != solidraw_core::Justify::Start
            {
                // `justify` distributes the body only: the title stays in the header.
                let body_style = Style {
                    display: Display::Flex,
                    flex_direction: FlexDirection::Column,
                    flex_wrap: style.flex_wrap,
                    align_items: style.align_items,
                    justify_content: style.justify_content,
                    gap: style.gap,
                    flex_grow: 1.0,
                    align_self: Some(AlignSelf::STRETCH),
                    min_size: TSize {
                        width: LengthPercentageAuto::AUTO,
                        height: LengthPercentageAuto::from_length(0.0),
                    },
                    ..Style::default()
                };
                style.justify_content = justify_content(solidraw_core::Justify::Start);
                style.flex_wrap = FlexWrap::NoWrap;
                let body = taffy.new_with_children(body_style, &children[1..])?;
                meta.insert(
                    body,
                    NodeMeta {
                        role: TaffyRole::Virtual,
                        measure: MeasureKind::None,
                        text_align: None,
                    },
                );
                children.truncate(1);
                children.push(body);
            }
            let taffy_id = taffy.new_with_children(style, &children)?;
            meta.insert(
                taffy_id,
                NodeMeta {
                    role: TaffyRole::Scene(node_id),
                    measure: MeasureKind::None,
                    text_align,
                },
            );
            Ok(taffy_id)
        } else {
            let measure = match kind {
                ElementKind::Text => MeasureKind::Text {
                    text: graph.text_content(node_id),
                    style: effective,
                },
                ElementKind::Canvas => {
                    let stretched_w = match style.justify_self {
                        Some(JustifySelf::START) => false,
                        Some(JustifySelf::STRETCH) => true,
                        _ => parent_stretch.0,
                    };
                    let stretched_h = match style.align_self {
                        Some(AlignSelf::START) => false,
                        Some(AlignSelf::STRETCH) => true,
                        _ => parent_stretch.1,
                    };
                    MeasureKind::Canvas {
                        node_id,
                        inherited: effective,
                        stretched_w,
                        stretched_h,
                    }
                }
                ElementKind::Mermaid => {
                    if let Some(message) = node.mermaid_error() {
                        MeasureKind::Text {
                            text: mermaid_error_text(message),
                            style: mermaid_error_style(),
                        }
                    } else if let Some(data) = node.mermaid() {
                        let (width, height) = data
                            .intrinsic_size()
                            .unwrap_or((DEFAULT_MEDIA_WIDTH, DEFAULT_MEDIA_HEIGHT));
                        MeasureKind::Intrinsic { width, height }
                    } else {
                        MeasureKind::Intrinsic {
                            width: DEFAULT_MEDIA_WIDTH,
                            height: DEFAULT_MEDIA_HEIGHT,
                        }
                    }
                }
                ElementKind::Svg | ElementKind::Image => MeasureKind::Media,
                ElementKind::Box if is_box_island => MeasureKind::BoxIsland {
                    node_id,
                    shape: box_shape,
                    inherited: effective,
                },
                _ => MeasureKind::None,
            };
            let taffy_id = taffy.new_leaf_with_context(
                style,
                NodeCtx {
                    measure: measure.clone(),
                },
            )?;
            meta.insert(
                taffy_id,
                NodeMeta {
                    role: TaffyRole::Scene(node_id),
                    measure,
                    text_align,
                },
            );
            Ok(taffy_id)
        }
    }

    fn build_table_grid(
        &mut self,
        graph: &SceneGraph,
        taffy: &mut TaffyTree<NodeCtx>,
        meta: &mut HashMap<taffy::NodeId, NodeMeta>,
        table_id: NodeId,
        base_style: TextStyle,
    ) -> Result<taffy::NodeId, LayoutError> {
        let Some(table_node) = graph.node(table_id) else {
            return Err(LayoutError::UnknownNode(table_id));
        };
        let props = table_node.props();
        let out_of_flow = |id| self.references.is_out_of_flow(graph, id);
        let model = table_model(graph, table_id, &out_of_flow);
        let explicit_width = has_explicit_size(props, &PropName::W);
        let tracks: Vec<GridTemplateComponent<String>> = model
            .columns
            .iter()
            .map(|column| table_column_track(column, explicit_width))
            .collect();
        let row_tracks =
            vec![GridTemplateComponent::Single(TrackSizingFunction::AUTO); model.rows.len()];
        let grid_style = Style {
            display: Display::Grid,
            grid_template_columns: tracks,
            grid_template_rows: row_tracks,
            grid_auto_rows: vec![TrackSizingFunction::AUTO],
            align_items: align_items(Align::Stretch),
            justify_items: align_items(Align::Stretch),
            align_content: AlignContent::START,
            justify_content: JustifyContent::STRETCH,
            gap: TSize::zero(),
            padding: padding_rect(Edges::all(0.0)),
            ..Style::default()
        };

        let mut children = Vec::new();
        if model.has_header {
            for (column_index, column) in model.columns.iter().enumerate() {
                let Some(label) = column.label.clone() else {
                    continue;
                };
                let align = column.align.unwrap_or(Align::Start);
                let taffy_id = self.push_synthetic_text(
                    taffy,
                    meta,
                    SyntheticSpec {
                        owner: table_id,
                        role: LineRole::Label,
                        text_nodes: Vec::new(),
                        text: label,
                        style: header_style(base_style, column),
                        align: Some(align),
                    },
                )?;
                let mut style = taffy.style(taffy_id)?.clone();
                style.grid_row = Line {
                    start: line(1),
                    end: span(1),
                };
                style.grid_column = Line {
                    start: line(column_index as i16 + 1),
                    end: span(1),
                };
                style.padding = table_cell_padding();
                taffy.set_style(taffy_id, style)?;
                children.push(taffy_id);
            }
        }

        for row in &model.rows {
            let footer = row.kind == crate::result::TableRowKind::Footer;
            let section = row.kind == crate::result::TableRowKind::Section;
            for cell in &row.cells {
                let Some(cell_node) = graph.node(cell.node_id) else {
                    continue;
                };
                let column = model.columns.get(cell.column).unwrap_or(&model.columns[0]);
                let inherited = if section {
                    base_style
                } else {
                    cell_style(base_style, column, footer)
                };
                let own_align = cell_node
                    .props()
                    .get(&PropName::Align)
                    .and_then(PropValue::as_str)
                    .and_then(Align::parse);
                let cell_align = if section {
                    own_align
                } else {
                    own_align.or(column.align)
                };
                let cell_taffy = self.build_taffy_node(
                    graph,
                    taffy,
                    meta,
                    cell.node_id,
                    BuildContext {
                        parent_kind: Some(FlowParentExt::Grid),
                        inherited,
                        stretch: (true, true),
                        text_align: cell_align,
                    },
                )?;
                let mut style = taffy.style(cell_taffy)?.clone();
                style.grid_row = Line {
                    start: line(cell.row as i16 + 1),
                    end: span(cell.row_span as u16),
                };
                style.grid_column = Line {
                    start: line(cell.column as i16 + 1),
                    end: span(cell.col_span as u16),
                };
                if cell_node.kind() == ElementKind::Text
                    && !cell_node.props().contains_key(&PropName::Pad)
                {
                    style.padding = table_cell_padding();
                }
                taffy.set_style(cell_taffy, style)?;
                children.push(cell_taffy);
            }
        }

        let grid_id = taffy.new_with_children(grid_style, &children)?;
        meta.insert(
            grid_id,
            NodeMeta {
                role: TaffyRole::TableGrid { table_id },
                measure: MeasureKind::None,
                text_align: None,
            },
        );
        Ok(grid_id)
    }

    fn push_synthetic_text(
        &mut self,
        taffy: &mut TaffyTree<NodeCtx>,
        meta: &mut HashMap<taffy::NodeId, NodeMeta>,
        spec: SyntheticSpec,
    ) -> Result<taffy::NodeId, LayoutError> {
        let SyntheticSpec {
            owner,
            role,
            text_nodes,
            text,
            style,
            align,
        } = spec;
        let mut leaf_style = Style::default();
        if role == LineRole::Title {
            leaf_style.margin.bottom = LengthPercentageAuto::from_length(HEADER_VERTICAL_PADDING);
            leaf_style.flex_shrink = 0.0;
        }
        let measure = MeasureKind::Text { text, style };
        let taffy_id = taffy.new_leaf_with_context(
            leaf_style,
            NodeCtx {
                measure: measure.clone(),
            },
        )?;
        meta.insert(
            taffy_id,
            NodeMeta {
                role: TaffyRole::Synthetic {
                    owner,
                    role,
                    text_nodes,
                },
                measure,
                text_align: align,
            },
        );
        Ok(taffy_id)
    }

    fn append_box_children(
        &mut self,
        graph: &SceneGraph,
        box_id: NodeId,
        effective: TextStyle,
        taffy: &mut TaffyTree<NodeCtx>,
        meta: &mut HashMap<taffy::NodeId, NodeMeta>,
        children: &mut Vec<taffy::NodeId>,
    ) -> Result<(), LayoutError> {
        let Some(node) = graph.node(box_id) else {
            return Err(LayoutError::UnknownNode(box_id));
        };
        let parent_stretch = (
            parse_align(node.props(), Align::Center) == Align::Stretch,
            false,
        );
        let node_children: Vec<NodeId> = node.children().to_vec();
        let mut index = 0usize;
        while index < node_children.len() {
            let child_id = node_children[index];
            let Some(child) = graph.node(child_id) else {
                index += 1;
                continue;
            };
            match child.kind() {
                ElementKind::TextNode => {
                    let mut text = String::new();
                    let mut text_nodes = Vec::new();
                    while index < node_children.len() {
                        let candidate_id = node_children[index];
                        let Some(candidate) = graph.node(candidate_id) else {
                            break;
                        };
                        if candidate.kind() != ElementKind::TextNode {
                            break;
                        }
                        if let Some(value) = candidate.text() {
                            text.push_str(value);
                        }
                        text_nodes.push(candidate_id);
                        index += 1;
                    }
                    if !text.is_empty() {
                        let taffy_id = self.push_synthetic_text(
                            taffy,
                            meta,
                            SyntheticSpec {
                                owner: box_id,
                                role: LineRole::Body,
                                text_nodes,
                                text,
                                style: effective,
                                align: None,
                            },
                        )?;
                        children.push(taffy_id);
                    }
                }
                _ if self.references.is_out_of_flow(graph, child_id) => {
                    index += 1;
                }
                _ => {
                    let child_taffy = self.build_taffy_node(
                        graph,
                        taffy,
                        meta,
                        child_id,
                        BuildContext {
                            parent_kind: Some(FlowParentExt::Col),
                            inherited: effective,
                            stretch: parent_stretch,
                            text_align: None,
                        },
                    )?;
                    children.push(child_taffy);
                    index += 1;
                }
            }
        }
        Ok(())
    }

    fn build_style(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        parent_kind: Option<FlowParentExt>,
    ) -> Result<Style, LayoutError> {
        let Some(node) = graph.node(node_id) else {
            return Err(LayoutError::UnknownNode(node_id));
        };
        let kind = node.kind();
        let props = node.props();
        let mut style = Style::default();

        let w = parse_size_length(props, &PropName::W);
        let h = parse_size_length(props, &PropName::H);
        let mut width = dimension_from_length(w);
        let mut height = dimension_from_length(h);

        match parent_kind {
            Some(FlowParentExt::Row) => {
                if matches!(w, Some(Length::Fill)) {
                    style.flex_grow = 1.0;
                    style.flex_basis = Dimension::from_length(0.0);
                    width = Dimension::AUTO;
                    style.min_size.width = LengthPercentageAuto::from_length(0.0);
                } else if matches!(w, Some(Length::Px(_) | Length::Percent(_))) {
                    style.flex_shrink = 0.0;
                }
                match h {
                    Some(Length::Fill) => {
                        height = Dimension::AUTO;
                        style.align_self = Some(AlignSelf::STRETCH);
                    }
                    Some(Length::Hug) => style.align_self = Some(AlignSelf::START),
                    _ => {}
                }
            }
            Some(FlowParentExt::Col) => {
                if matches!(h, Some(Length::Fill)) {
                    style.flex_grow = 1.0;
                    style.flex_basis = Dimension::from_length(0.0);
                    height = Dimension::AUTO;
                    style.min_size.height = LengthPercentageAuto::from_length(0.0);
                } else if matches!(h, Some(Length::Px(_) | Length::Percent(_))) {
                    style.flex_shrink = 0.0;
                }
                match w {
                    Some(Length::Fill) => {
                        width = Dimension::AUTO;
                        style.align_self = Some(AlignSelf::STRETCH);
                    }
                    Some(Length::Hug) => style.align_self = Some(AlignSelf::START),
                    _ => {}
                }
            }
            Some(FlowParentExt::Grid) => {
                match w {
                    Some(Length::Fill) => {
                        width = Dimension::AUTO;
                        style.justify_self = Some(JustifySelf::STRETCH);
                    }
                    Some(Length::Hug) => style.justify_self = Some(JustifySelf::START),
                    _ => {}
                }
                match h {
                    Some(Length::Fill) => {
                        height = Dimension::AUTO;
                        style.align_self = Some(AlignSelf::STRETCH);
                    }
                    Some(Length::Hug) => style.align_self = Some(AlignSelf::START),
                    _ => {}
                }
            }
            None => {}
        }

        let mermaid_error = kind == ElementKind::Mermaid && node.mermaid_error().is_some();
        if mermaid_error && !has_explicit_size(props, &PropName::W) {
            width = Dimension::from_length(360.0);
        }
        style.size = TSize { width, height };

        let box_shape = if kind == ElementKind::Box {
            parse_shape(props)
        } else {
            Shape::Rect
        };
        let is_box_island =
            kind == ElementKind::Box && matches!(box_shape, Shape::Ellipse | Shape::Diamond);

        match kind {
            ElementKind::Row => {
                style.display = Display::Flex;
                style.flex_direction = FlexDirection::Row;
                style.flex_wrap = if parse_wrap(props) {
                    FlexWrap::Wrap
                } else {
                    FlexWrap::NoWrap
                };
                style.align_items = align_items(parse_align(props, Align::Start));
                style.justify_content =
                    justify_content(parse_justify(props, solidraw_core::Justify::Start));
            }
            ElementKind::Col => {
                style.display = Display::Flex;
                style.flex_direction = FlexDirection::Column;
                style.flex_wrap = if parse_wrap(props) {
                    FlexWrap::Wrap
                } else {
                    FlexWrap::NoWrap
                };
                style.align_items = align_items(parse_align(props, Align::Start));
                style.justify_content =
                    justify_content(parse_justify(props, solidraw_core::Justify::Start));
            }
            ElementKind::Grid => {
                style.display = Display::Grid;
                let align = parse_align(props, Align::Stretch);
                style.align_items = align_items(align);
                style.justify_items = align_items(align);
                style.justify_content =
                    justify_content(parse_justify(props, solidraw_core::Justify::Start));
                style.align_content = AlignContent::START;
                style.grid_template_columns = grid_template_columns(parse_grid_columns(props));
                style.grid_auto_rows = vec![TrackSizingFunction::AUTO];
            }
            ElementKind::Frame | ElementKind::Note => {
                style.display = Display::Flex;
                style.flex_direction = FlexDirection::Column;
                style.flex_wrap = if parse_wrap(props) {
                    FlexWrap::Wrap
                } else {
                    FlexWrap::NoWrap
                };
                style.align_items = align_items(parse_align(props, Align::Start));
                style.justify_content =
                    justify_content(parse_justify(props, solidraw_core::Justify::Start));
            }
            ElementKind::Table => {
                style.display = Display::Flex;
                style.flex_direction = FlexDirection::Column;
                style.flex_wrap = FlexWrap::NoWrap;
                style.align_items = align_items(Align::Stretch);
                style.justify_content = JustifyContent::FLEX_START;
            }
            ElementKind::Box if !is_box_island => {
                style.display = Display::Flex;
                style.flex_direction = FlexDirection::Column;
                style.flex_wrap = if parse_wrap(props) {
                    FlexWrap::Wrap
                } else {
                    FlexWrap::NoWrap
                };
                style.align_items = align_items(parse_align(props, Align::Center));
                style.justify_content =
                    justify_content(parse_justify(props, solidraw_core::Justify::Center));
            }
            ElementKind::Canvas => {
                style.display = Display::Flex;
            }
            ElementKind::Mermaid => {
                style.display = Display::Flex;
                if let Some((width, height)) = node
                    .mermaid()
                    .and_then(solidraw_core::MermaidData::intrinsic_size)
                {
                    style.aspect_ratio = Some((width / height) as f32);
                } else if node.mermaid_error().is_none() {
                    style.aspect_ratio = Some((DEFAULT_MEDIA_WIDTH / DEFAULT_MEDIA_HEIGHT) as f32);
                }
            }
            ElementKind::Svg | ElementKind::Image => {
                style.aspect_ratio = Some((DEFAULT_MEDIA_WIDTH / DEFAULT_MEDIA_HEIGHT) as f32);
            }
            _ => {
                style.display = Display::Flex;
            }
        }

        let default_padding = match kind {
            ElementKind::Row | ElementKind::Col | ElementKind::Grid => 0.0,
            ElementKind::Frame | ElementKind::Note => DEFAULT_CONTAINER_PADDING,
            ElementKind::Box => DEFAULT_BOX_PADDING,
            ElementKind::Canvas => DEFAULT_CANVAS_PADDING,
            ElementKind::Mermaid if mermaid_error => 12.0,
            _ => 0.0,
        };
        let mut edges = if kind.is_layout_only() {
            Edges::all(0.0)
        } else {
            parse_padding(props, default_padding)
        };
        if is_box_island {
            edges = Edges::all(0.0);
        }
        if kind == ElementKind::Table {
            edges = parse_padding(props, 0.0);
        }
        if matches!(
            kind,
            ElementKind::Frame | ElementKind::Note | ElementKind::Table
        ) && parse_title(props).is_some()
        {
            // The synthetic title flex item supplies the rest of the header bar
            // height; this top padding is the header's top inset.
            edges.top += HEADER_VERTICAL_PADDING;
        }
        style.padding = padding_rect(edges);

        let gap = parse_gap(props);
        style.gap = TSize {
            width: LengthPercentage::from_length(gap),
            height: LengthPercentage::from_length(gap),
        };

        if kind == ElementKind::Table {
            style.size.height = Dimension::AUTO;
        }

        Ok(style)
    }

    fn measure_leaf(
        &mut self,
        graph: &SceneGraph,
        inputs: LayoutInput,
        measure: &MeasureKind,
        style: &Style,
        deferred_error: &mut Option<LayoutError>,
    ) -> (LayoutOutput, Option<MeasureRecord>) {
        let kind = measure.clone();
        let run_mode = inputs.run_mode;
        let known_width = inputs.known_dimensions.width.map(f64::from);
        let known_height = inputs.known_dimensions.height.map(f64::from);
        let mut first_baseline: Option<f64> = None;
        let mut text_width_record: Option<Option<f64>> = None;
        let mut canvas_flags_record: Option<(bool, bool)> = None;

        let mut output = taffy::compute_leaf_layout(
            inputs,
            style,
            |_, _| 0.0,
            |_known, available| match &kind {
                MeasureKind::None => TSize::ZERO,
                MeasureKind::Text { text, style } => {
                    let (size, baseline, shaping_width) =
                        self.measure_text_full(text, *style, available);
                    first_baseline = Some(baseline);
                    if run_mode == RunMode::PerformLayout {
                        text_width_record = Some(shaping_width);
                    }
                    size
                }
                MeasureKind::Media => TSize {
                    width: DEFAULT_MEDIA_WIDTH as f32,
                    height: DEFAULT_MEDIA_HEIGHT as f32,
                },
                MeasureKind::Intrinsic { width, height } => {
                    let (width, height) = (*width, *height);
                    let computed_width = known_width.unwrap_or(width);
                    let computed_height = match (known_width, known_height) {
                        (_, Some(height)) => height,
                        (Some(width_known), None) if width > 0.0 => width_known * (height / width),
                        _ => height,
                    };
                    TSize {
                        width: computed_width.max(0.0) as f32,
                        height: computed_height.max(0.0) as f32,
                    }
                }
                MeasureKind::Canvas {
                    node_id,
                    inherited,
                    stretched_w,
                    stretched_h,
                } => {
                    let avail_w = match available.width {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    let avail_h = match available.height {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    match self.measure_canvas(
                        graph,
                        *node_id,
                        *inherited,
                        CanvasConstraints {
                            available_w: avail_w,
                            available_h: avail_h,
                            known_w: known_width,
                            known_h: known_height,
                            stretched_w: *stretched_w,
                            stretched_h: *stretched_h,
                        },
                    ) {
                        Ok((size, definite_w, definite_h)) => {
                            if run_mode == RunMode::PerformLayout {
                                canvas_flags_record = Some((definite_w, definite_h));
                            }
                            size
                        }
                        Err(error) => {
                            if deferred_error.is_none() {
                                *deferred_error = Some(error);
                            }
                            TSize::ZERO
                        }
                    }
                }
                MeasureKind::BoxIsland {
                    node_id,
                    shape,
                    inherited,
                } => {
                    let avail_w = match available.width {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    let avail_h = match available.height {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    match self
                        .measure_box_island(graph, *node_id, *shape, *inherited, avail_w, avail_h)
                    {
                        Ok(size) => size,
                        Err(error) => {
                            if deferred_error.is_none() {
                                *deferred_error = Some(error);
                            }
                            TSize::ZERO
                        }
                    }
                }
            },
        );
        if let Some(baseline) = first_baseline {
            output.baselines = Baselines::from_first(Some(baseline as f32));
        }
        let record = if let Some(width) = text_width_record {
            Some(MeasureRecord::TextWidth(width))
        } else {
            canvas_flags_record.map(|(width, height)| MeasureRecord::CanvasFlags(width, height))
        };
        (output, record)
    }

    fn measure_text_full(
        &mut self,
        text: &str,
        style: TextStyle,
        available: TSize<AvailableSpace>,
    ) -> (TSize<f32>, f64, Option<f64>) {
        let shaped_and_width = match available.width {
            AvailableSpace::Definite(width) => {
                let shaping_width = f64::from(width.max(0.0));
                let shaped =
                    self.text
                        .shape(text, &style, Some(shaping_width), WrapMode::WordOrGlyph);
                (shaped, Some(shaping_width))
            }
            AvailableSpace::MaxContent => {
                (self.text.shape(text, &style, None, WrapMode::None), None)
            }
            AvailableSpace::MinContent => {
                let min_width = self.text.min_content_width(text, &style);
                let shaped = self
                    .text
                    .shape(text, &style, Some(min_width), WrapMode::WordOrGlyph);
                (shaped, Some(min_width))
            }
        };
        let (shaped, shaping_width) = shaped_and_width;
        let baseline = shaped
            .lines
            .first()
            .map_or(style.line_height * 0.8, |line| line.baseline);
        let width = if matches!(available.width, AvailableSpace::MinContent) {
            self.text.min_content_width(text, &style).max(shaped.width)
        } else {
            shaped.width
        };
        (
            TSize {
                width: width as f32,
                height: shaped.height as f32,
            },
            baseline,
            shaping_width,
        )
    }

    fn measure_canvas(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        inherited: TextStyle,
        constraints: CanvasConstraints,
    ) -> Result<(TSize<f32>, bool, bool), LayoutError> {
        let CanvasConstraints {
            available_w,
            available_h,
            known_w,
            known_h,
            stretched_w,
            stretched_h,
        } = constraints;
        let Some(node) = graph.node(node_id) else {
            return Ok((TSize::ZERO, false, false));
        };
        let props = node.props();
        let edges = parse_padding(props, DEFAULT_CANVAS_PADDING);
        let known_content_w = known_w.map(|width| (width - edges.horizontal()).max(0.0));
        let known_content_h = known_h.map(|height| (height - edges.vertical()).max(0.0));
        let content_w_def = if has_explicit_size(props, &PropName::W) || stretched_w {
            available_w.or(known_content_w)
        } else {
            None
        };
        let content_h_def = if has_explicit_size(props, &PropName::H) || stretched_h {
            available_h.or(known_content_h)
        } else {
            None
        };

        let mut max_right = 0.0_f64;
        let mut max_bottom = 0.0_f64;
        let children: Vec<NodeId> = node.children().to_vec();
        let mut index = 0usize;
        while index < children.len() {
            let child_id = children[index];
            let Some(child) = graph.node(child_id) else {
                index += 1;
                continue;
            };
            match child.kind() {
                _ if self.references.is_out_of_flow(graph, child_id) => {
                    index += 1;
                }
                ElementKind::TextNode => {
                    let mut text = String::new();
                    while index < children.len() {
                        let candidate_id = children[index];
                        let Some(candidate) = graph.node(candidate_id) else {
                            break;
                        };
                        if candidate.kind() != ElementKind::TextNode {
                            break;
                        }
                        if let Some(value) = candidate.text() {
                            text.push_str(value);
                        }
                        index += 1;
                    }
                    if !text.is_empty() {
                        let shaped = self.text.shape(&text, &inherited, None, WrapMode::None);
                        let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0);
                        let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0);
                        max_right = max_right.max(x + shaped.width);
                        max_bottom = max_bottom.max(y + shaped.height);
                    }
                }
                _ => {
                    let available =
                        canvas_child_available(graph, child_id, content_w_def, content_h_def);
                    let child_layout =
                        self.solve_subtree_with_inherited(graph, child_id, available, inherited)?;
                    if let Some(child_layout) = child_layout.nodes.get(&child_id) {
                        let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0);
                        let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0);
                        max_right = max_right.max(x + child_layout.rect.w);
                        max_bottom = max_bottom.max(y + child_layout.rect.h);
                    }
                    index += 1;
                }
            }
        }
        Ok((
            TSize {
                width: max_right.max(0.0) as f32,
                height: max_bottom.max(0.0) as f32,
            },
            content_w_def.is_some(),
            content_h_def.is_some(),
        ))
    }

    fn measure_box_island(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        shape: Shape,
        inherited: TextStyle,
        available_w: Option<f64>,
        available_h: Option<f64>,
    ) -> Result<TSize<f32>, LayoutError> {
        let Some(node) = graph.node(node_id) else {
            return Ok(TSize::ZERO);
        };
        let props = node.props();
        let factor = match shape {
            Shape::Ellipse => SQRT_2,
            Shape::Diamond => 2.0,
            _ => 1.0,
        };
        let own_w_explicit = has_explicit_size(props, &PropName::W);
        let own_h_explicit = has_explicit_size(props, &PropName::H);

        let natural_block = self.solve_box_block_size(graph, node_id, None, None, inherited)?;
        let mut block_w: Option<f64> = None;
        if own_w_explicit {
            if let Some(limit) = available_w {
                block_w = Some((limit / factor).max(0.0));
            }
        } else if let Some(limit) = available_w {
            let natural_outer = factor * natural_block.0;
            if natural_outer > limit {
                block_w = Some((limit / factor).max(0.0));
            }
        }
        let block_h = if own_h_explicit {
            available_h.map(|height| (height / factor).max(0.0))
        } else {
            None
        };

        let block = if block_w.is_some() || block_h.is_some() {
            self.solve_box_block_size(graph, node_id, block_w, block_h, inherited)?
        } else {
            natural_block
        };
        let outer_w = if own_w_explicit {
            available_w.unwrap_or(factor * block.0)
        } else {
            factor * block.0
        };
        let outer_h = factor * block.1;
        Ok(TSize {
            width: outer_w.max(0.0) as f32,
            height: outer_h.max(0.0) as f32,
        })
    }

    fn solve_box_block_size(
        &mut self,
        graph: &SceneGraph,
        box_id: NodeId,
        width: Option<f64>,
        height: Option<f64>,
        effective: TextStyle,
    ) -> Result<(f64, f64), LayoutError> {
        let key = BoxSizeKey {
            box_id,
            width: width.map(f64::to_bits),
            height: height.map(f64::to_bits),
            inherited: TextStyleKey::from_style(effective),
        };
        if let Some(cached) = self.box_size_cache.get(&key) {
            return Ok(*cached);
        }
        let mut built = self.build_box_block(graph, box_id, width, height, effective)?;
        let available = TSize {
            width: AvailableSpace::MaxContent,
            height: AvailableSpace::MaxContent,
        };
        self.compute_built(graph, &mut built, available)?;
        let layout = *built.taffy.layout(built.root)?;
        let size = (
            f64::from(layout.size.width.max(0.0)),
            f64::from(layout.size.height.max(0.0)),
        );
        self.box_size_cache.insert(key, size);
        Ok(size)
    }

    fn build_box_block(
        &mut self,
        graph: &SceneGraph,
        box_id: NodeId,
        width: Option<f64>,
        height: Option<f64>,
        effective: TextStyle,
    ) -> Result<BuiltFlow, LayoutError> {
        let Some(node) = graph.node(box_id) else {
            return Err(LayoutError::UnknownNode(box_id));
        };
        let props = node.props();
        let gap = parse_gap(props);
        let edges = parse_padding(props, DEFAULT_BOX_PADDING);
        let mut size = TSize {
            width: Dimension::AUTO,
            height: Dimension::AUTO,
        };
        if let Some(width) = width {
            size.width = Dimension::from_length(width.max(0.0));
        }
        if let Some(height) = height {
            size.height = Dimension::from_length(height.max(0.0));
        }
        let style = Style {
            display: Display::Flex,
            flex_direction: FlexDirection::Column,
            flex_wrap: if parse_wrap(props) {
                FlexWrap::Wrap
            } else {
                FlexWrap::NoWrap
            },
            align_items: align_items(parse_align(props, Align::Center)),
            justify_content: justify_content(parse_justify(props, solidraw_core::Justify::Center)),
            gap: TSize {
                width: LengthPercentage::from_length(gap),
                height: LengthPercentage::from_length(gap),
            },
            padding: padding_rect(edges),
            size,
            ..Style::default()
        };

        let mut taffy = TaffyTree::new();
        taffy.disable_rounding();
        let mut meta = HashMap::new();
        let mut children = Vec::new();
        self.append_box_children(
            graph,
            box_id,
            effective,
            &mut taffy,
            &mut meta,
            &mut children,
        )?;
        let root = taffy.new_with_children(style, &children)?;
        meta.insert(
            root,
            NodeMeta {
                role: TaffyRole::Virtual,
                measure: MeasureKind::None,
                text_align: None,
            },
        );
        Ok(BuiltFlow {
            taffy,
            root,
            meta,
            text_constraints: HashMap::new(),
            canvas_flags: HashMap::new(),
        })
    }

    fn extract_walk(
        &mut self,
        graph: &SceneGraph,
        built: &BuiltFlow,
        taffy_id: taffy::NodeId,
        base_origin: (f64, f64),
        is_tree_root: bool,
        out: &mut ExtractOutput,
    ) -> Result<(), LayoutError> {
        let Some(meta) = built.meta.get(&taffy_id).cloned() else {
            return Ok(());
        };
        let layout = *built.taffy.layout(taffy_id)?;
        let loc_x = f64::from(layout.location.x);
        let loc_y = f64::from(layout.location.y);
        let base = if is_tree_root {
            base_origin
        } else {
            (base_origin.0 + loc_x, base_origin.1 + loc_y)
        };
        let origin = base;
        let rect = Rect::new(
            origin.0,
            origin.1,
            f64::from(layout.size.width.max(0.0)),
            f64::from(layout.size.height.max(0.0)),
        );
        let pad_left = f64::from(layout.padding.left);
        let pad_right = f64::from(layout.padding.right);
        let pad_top = f64::from(layout.padding.top);
        let pad_bottom = f64::from(layout.padding.bottom);
        let content_rect = Rect::new(
            rect.x + pad_left,
            rect.y + pad_top,
            (rect.w - pad_left - pad_right).max(0.0),
            (rect.h - pad_top - pad_bottom).max(0.0),
        );

        match &meta.role {
            TaffyRole::Virtual => {
                // Virtual flow roots (box-shape islands) contribute no layout of
                // their own; children are positioned relative to the root origin.
                let children = built.taffy.children(taffy_id)?;
                for child in children {
                    self.extract_walk(graph, built, child, origin, false, out)?;
                }
                return Ok(());
            }
            TaffyRole::TableGrid { table_id } => {
                let table_id = *table_id;
                let out_of_flow = |id| self.references.is_out_of_flow(graph, id);
                let model = table_model(graph, table_id, &out_of_flow);
                let (column_positions, row_positions) =
                    match built.taffy.detailed_layout_info(taffy_id) {
                        taffy::tree::DetailedLayoutInfo::Grid(info) => {
                            (info.columns.positions.clone(), info.rows.positions.clone())
                        }
                        _ => (Vec::new(), Vec::new()),
                    };
                let column_rects: Vec<Rect> = (0..model.columns.len())
                    .map(|index| {
                        column_positions.get(index).map_or_else(
                            || {
                                let width = if model.columns.is_empty() {
                                    rect.w
                                } else {
                                    rect.w / model.columns.len() as f64
                                };
                                Rect::new(rect.x + width * index as f64, rect.y, width, 0.0)
                            },
                            |position| {
                                Rect::new(
                                    rect.x + f64::from(position.start),
                                    rect.y,
                                    f64::from(position.end - position.start).max(0.0),
                                    rect.h,
                                )
                            },
                        )
                    })
                    .collect();
                let row_rects: Vec<Rect> = (0..model.rows.len())
                    .map(|index| {
                        row_positions.get(index).map_or_else(
                            || Rect::new(rect.x, rect.y, rect.w, 0.0),
                            |position| {
                                Rect::new(
                                    rect.x,
                                    rect.y + f64::from(position.start),
                                    rect.w,
                                    f64::from(position.end - position.start).max(0.0),
                                )
                            },
                        )
                    })
                    .collect();
                for (index, row) in model.rows.iter().enumerate() {
                    if let Some(row_id) = row.node_id
                        && let Some(row_rect) = row_rects.get(index).copied()
                    {
                        out.result.nodes.insert(
                            row_id,
                            ComputedLayout {
                                rect: row_rect,
                                content_rect: row_rect,
                                text_lines: Vec::new(),
                                clipped_text: false,
                                resolved_shape: None,
                            },
                        );
                    }
                }
                if let Some(table_node) = graph.node(table_id) {
                    let borders = parse_table_borders(table_node.props());
                    let striped = parse_bool_prop(table_node.props(), &PropName::Striped);
                    out.result.tables.insert(
                        table_id,
                        table_layout(&model, borders, striped, &column_rects, &row_rects),
                    );
                }
            }
            TaffyRole::Synthetic {
                owner,
                role,
                text_nodes,
            } => {
                let lines = if let MeasureKind::Text { text, style } = &meta.measure {
                    let shaped = match built.text_constraints.get(&taffy_id) {
                        Some(Some(width)) => {
                            self.text
                                .shape(text, style, Some(*width), WrapMode::WordOrGlyph)
                        }
                        Some(None) => self.text.shape(text, style, None, WrapMode::None),
                        None => self.text.shape(
                            text,
                            style,
                            Some(rect.w.max(0.0)),
                            WrapMode::WordOrGlyph,
                        ),
                    };
                    let mut lines = shaped.lines;
                    let align = meta.text_align.unwrap_or_else(|| {
                        graph
                            .node(*owner)
                            .map_or(Align::Start, synthetic_text_align)
                    });
                    let widest = lines.iter().map(|line| line.width).fold(0.0_f64, f64::max);
                    align_lines(&mut lines, align);
                    let offset = align_offset(align, content_rect.w, widest);
                    for line in &mut lines {
                        line.x += content_rect.x + offset;
                        line.y += content_rect.y;
                        line.baseline += content_rect.y;
                    }
                    to_output_lines(&lines, style, *role)
                } else {
                    Vec::new()
                };
                append_owned_lines(out, *owner, lines);
                for node_id in text_nodes {
                    out.result
                        .nodes
                        .entry(*node_id)
                        .or_insert_with(|| ComputedLayout {
                            rect,
                            content_rect: rect,
                            text_lines: Vec::new(),
                            clipped_text: false,
                            resolved_shape: None,
                        });
                }
                return Ok(());
            }
            TaffyRole::Scene(node_id) => {
                let node_id = *node_id;
                let Some(node) = graph.node(node_id) else {
                    return Ok(());
                };
                out.result.nodes.insert(
                    node_id,
                    ComputedLayout {
                        rect,
                        content_rect,
                        text_lines: Vec::new(),
                        clipped_text: false,
                        resolved_shape: None,
                    },
                );

                match node.kind() {
                    ElementKind::Text | ElementKind::Mermaid => {
                        if let MeasureKind::Text { text, style } = &meta.measure {
                            let shaped = match built.text_constraints.get(&taffy_id) {
                                Some(Some(width)) => self.text.shape(
                                    text,
                                    style,
                                    Some(*width),
                                    WrapMode::WordOrGlyph,
                                ),
                                Some(None) => self.text.shape(text, style, None, WrapMode::None),
                                None => self.text.shape(
                                    text,
                                    style,
                                    Some(content_rect.w.max(0.0)),
                                    WrapMode::WordOrGlyph,
                                ),
                            };
                            let mut lines = shaped.lines;
                            let align = meta.text_align.unwrap_or(Align::Start);
                            let widest =
                                lines.iter().map(|line| line.width).fold(0.0_f64, f64::max);
                            align_lines(&mut lines, align);
                            let offset = align_offset(align, content_rect.w, widest);
                            for line in &mut lines {
                                line.x += content_rect.x + offset;
                                line.y += content_rect.y;
                                line.baseline += content_rect.y;
                            }
                            let mut output_lines = to_output_lines(&lines, style, LineRole::Body);
                            if node.kind() == ElementKind::Mermaid {
                                output_lines.retain(|line| {
                                    line.rect.y >= content_rect.y - 0.5
                                        && line.rect.bottom() <= content_rect.bottom() + 0.5
                                });
                            }
                            if let Some(layout) = out.result.nodes.get_mut(&node_id) {
                                layout.text_lines.extend(output_lines);
                            }
                        }
                    }
                    ElementKind::Canvas => {
                        if let MeasureKind::Canvas { inherited, .. } = &meta.measure {
                            let flags = built.canvas_flags.get(&taffy_id).copied().unwrap_or((
                                has_explicit_size(node.props(), &PropName::W),
                                has_explicit_size(node.props(), &PropName::H),
                            ));
                            self.place_canvas_out(
                                graph,
                                node_id,
                                &content_rect,
                                *inherited,
                                flags,
                                out,
                            )?;
                        }
                    }
                    ElementKind::Box => {
                        if let MeasureKind::BoxIsland {
                            shape, inherited, ..
                        } = &meta.measure
                        {
                            self.place_box_island_out(
                                graph, node_id, *shape, *inherited, &rect, out,
                            )?;
                        }
                    }
                    _ => {}
                }
            }
        }

        let children = built.taffy.children(taffy_id)?;
        for child in children {
            self.extract_walk(graph, built, child, origin, false, out)?;
        }
        Ok(())
    }

    fn place_canvas_out(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        content_rect: &Rect,
        inherited: TextStyle,
        flags: (bool, bool),
        out: &mut ExtractOutput,
    ) -> Result<(), LayoutError> {
        let Some(node) = graph.node(node_id) else {
            return Ok(());
        };
        let content_w_def = if flags.0 { Some(content_rect.w) } else { None };
        let content_h_def = if flags.1 { Some(content_rect.h) } else { None };
        let children: Vec<NodeId> = node.children().to_vec();
        let mut index = 0usize;
        while index < children.len() {
            let child_id = children[index];
            let Some(child) = graph.node(child_id) else {
                index += 1;
                continue;
            };
            match child.kind() {
                _ if self.references.is_out_of_flow(graph, child_id) => {
                    index += 1;
                }
                ElementKind::TextNode => {
                    // Group consecutive raw text nodes into one text block.
                    let mut text = String::new();
                    let mut text_nodes = Vec::new();
                    while index < children.len() {
                        let candidate_id = children[index];
                        let Some(candidate) = graph.node(candidate_id) else {
                            break;
                        };
                        if candidate.kind() != ElementKind::TextNode {
                            break;
                        }
                        if let Some(value) = candidate.text() {
                            text.push_str(value);
                        }
                        text_nodes.push(candidate_id);
                        index += 1;
                    }
                    if !text.is_empty() {
                        let style = inherited;
                        let shape = self.text.shape(&text, &style, None, WrapMode::None);
                        let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0);
                        let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0);
                        let rect = Rect::new(
                            content_rect.x + x,
                            content_rect.y + y,
                            shape.width,
                            shape.height,
                        );
                        let mut lines = shape.lines.clone();
                        for line in &mut lines {
                            line.x += rect.x;
                            line.y += rect.y;
                            line.baseline += rect.y;
                        }
                        out.result.nodes.insert(
                            node_id,
                            out.result
                                .nodes
                                .get(&node_id)
                                .cloned()
                                .map(|mut layout| {
                                    layout.text_lines.extend(to_output_lines(
                                        &lines,
                                        &style,
                                        LineRole::Body,
                                    ));
                                    layout
                                })
                                .unwrap_or_else(|| ComputedLayout {
                                    rect,
                                    content_rect: rect,
                                    text_lines: Vec::new(),
                                    clipped_text: false,
                                    resolved_shape: None,
                                }),
                        );
                        for text_node in text_nodes {
                            out.result
                                .nodes
                                .entry(text_node)
                                .or_insert_with(|| ComputedLayout {
                                    rect,
                                    content_rect: rect,
                                    text_lines: Vec::new(),
                                    clipped_text: false,
                                    resolved_shape: None,
                                });
                        }
                    }
                }
                _ => {
                    let available =
                        canvas_child_available(graph, child_id, content_w_def, content_h_def);
                    let mut child_layout =
                        self.solve_subtree_with_inherited(graph, child_id, available, inherited)?;
                    let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0);
                    let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0);
                    child_layout.translate(content_rect.x + x, content_rect.y + y);
                    out.result.absorb(child_layout);
                    index += 1;
                }
            }
        }
        Ok(())
    }

    /// Solve every anchored note on its own and put it next to its target.
    fn place_anchored_notes(
        &mut self,
        graph: &SceneGraph,
        result: &mut LayoutResult,
    ) -> Result<(), LayoutError> {
        let mut waiting: Vec<(NodeId, NodeId)> = self
            .references
            .anchors()
            .iter()
            .map(|(note, target)| (*note, *target))
            .collect();
        let mut attached = Attached::new();
        while !waiting.is_empty() {
            // Targets inside another anchored note need that note first. There
            // are no cycles, so some note is always ready.
            let ready = waiting
                .iter()
                .position(|(note, _)| {
                    let needs = self.references.anchor_dependency(graph, *note);
                    !waiting.iter().any(|(other, _)| Some(*other) == needs)
                })
                .unwrap_or(0);
            let (note, target) = waiting.remove(ready);
            let mut inherited = TextStyle::default();
            let mut ancestors: Vec<NodeId> = ancestors_or_self(graph, note).skip(1).collect();
            ancestors.reverse();
            for ancestor in ancestors.iter().filter_map(|id| graph.node(*id)) {
                apply_text_style(&mut inherited, ancestor.kind(), ancestor.props());
            }
            let mut solved =
                self.solve_subtree_with_inherited(graph, note, MAX_CONTENT, inherited)?;
            let size = solved
                .get(note)
                .map_or((0.0, 0.0), |layout| (layout.rect.w, layout.rect.h));
            let rect = place_note(graph, &result.nodes, &mut attached, note, target, size);
            solved.translate(rect.x, rect.y);
            result.absorb(solved);
        }
        Ok(())
    }

    fn place_box_island_out(
        &mut self,
        graph: &SceneGraph,
        box_id: NodeId,
        shape: Shape,
        inherited: TextStyle,
        outer_rect: &Rect,
        out: &mut ExtractOutput,
    ) -> Result<(), LayoutError> {
        let factor = match shape {
            Shape::Ellipse => SQRT_2,
            Shape::Diamond => 2.0,
            _ => 1.0,
        };
        let block_w = (outer_rect.w / factor).max(0.0);
        let block_h = (outer_rect.h / factor).max(0.0);
        let block_rect = Rect::new(
            outer_rect.x + (outer_rect.w - block_w) / 2.0,
            outer_rect.y + (outer_rect.h - block_h) / 2.0,
            block_w,
            block_h,
        );
        let mut built =
            self.build_box_block(graph, box_id, Some(block_w), Some(block_h), inherited)?;
        let available = TSize {
            width: AvailableSpace::MaxContent,
            height: AvailableSpace::MaxContent,
        };
        self.compute_built(graph, &mut built, available)?;
        let mut block_out = ExtractOutput::default();
        self.extract_walk(graph, &built, built.root, (0.0, 0.0), true, &mut block_out)?;
        block_out.result.translate(block_rect.x, block_rect.y);
        out.result.absorb(block_out.result);
        for (owner, mut lines) in block_out.extra_lines {
            for line in &mut lines {
                line.rect.x += block_rect.x;
                line.rect.y += block_rect.y;
                line.baseline += block_rect.y;
            }
            append_owned_lines(out, owner, lines);
        }
        if let Some(node) = graph.node(box_id) {
            let pad = parse_padding(node.props(), DEFAULT_BOX_PADDING);
            let content = Rect::new(
                block_rect.x + pad.left,
                block_rect.y + pad.top,
                (block_rect.w - pad.horizontal()).max(0.0),
                (block_rect.h - pad.vertical()).max(0.0),
            );
            if let Some(layout) = out.result.nodes.get_mut(&box_id) {
                layout.content_rect = content;
            }
        }
        Ok(())
    }
}

// --- free helpers ----------------------------------------------------------

const MAX_CONTENT: TSize<AvailableSpace> = TSize {
    width: AvailableSpace::MaxContent,
    height: AvailableSpace::MaxContent,
};

fn table_base_style(props: &Props) -> TextStyle {
    TextStyle::default().with_props(props)
}

fn table_column_track(
    column: &crate::table::ColumnModel,
    explicit_width: bool,
) -> GridTemplateComponent<String> {
    match column.width {
        ColumnWidth::Px(value) => length(value.max(0.0)),
        ColumnWidth::Auto if !column.width_explicit && explicit_width => flex(1.0),
        ColumnWidth::Auto => taffy::style_helpers::auto(),
        ColumnWidth::Fr(value) => flex(value.max(0.0)),
    }
}

fn table_cell_padding() -> taffy::geometry::Rect<LengthPercentage> {
    padding_rect(Edges {
        top: TABLE_CELL_PADDING_Y / 2.0,
        right: TABLE_CELL_PADDING_X / 2.0,
        bottom: TABLE_CELL_PADDING_Y / 2.0,
        left: TABLE_CELL_PADDING_X / 2.0,
    })
}

fn mermaid_error_text(message: &str) -> String {
    format!("Mermaid error\n{message}")
}

fn mermaid_error_style() -> TextStyle {
    TextStyle::new(13.0, 500, solidraw_core::FontFamily::Sans)
}

/// Typography set on these elements is inherited by their content.
fn apply_text_style(style: &mut TextStyle, kind: ElementKind, props: &Props) {
    if matches!(
        kind,
        ElementKind::Box | ElementKind::Note | ElementKind::Text
    ) {
        style.apply_props(props);
    }
}

fn container_child_parent(kind: ElementKind) -> FlowParentExt {
    match kind {
        ElementKind::Row => FlowParentExt::Row,
        ElementKind::Grid => FlowParentExt::Grid,
        _ => FlowParentExt::Col,
    }
}

fn container_child_stretch(kind: ElementKind, props: &Props) -> (bool, bool) {
    match kind {
        ElementKind::Row => {
            let align = parse_align(props, Align::Start);
            (false, align == Align::Stretch)
        }
        ElementKind::Col | ElementKind::Frame | ElementKind::Note => {
            let align = parse_align(props, Align::Start);
            (align == Align::Stretch, false)
        }
        ElementKind::Box => {
            let align = parse_align(props, Align::Center);
            (align == Align::Stretch, false)
        }
        ElementKind::Grid => {
            let align = parse_align(props, Align::Stretch);
            (align == Align::Stretch, align == Align::Stretch)
        }
        _ => (false, false),
    }
}

fn canvas_child_available(
    graph: &SceneGraph,
    child_id: NodeId,
    content_w: Option<f64>,
    content_h: Option<f64>,
) -> TSize<AvailableSpace> {
    let Some(child) = graph.node(child_id) else {
        return TSize {
            width: AvailableSpace::MaxContent,
            height: AvailableSpace::MaxContent,
        };
    };
    let props = child.props();
    let width = match parse_size_length(props, &PropName::W) {
        Some(Length::Percent(_) | Length::Fill) => content_w
            .map_or(AvailableSpace::MaxContent, |value| {
                AvailableSpace::Definite(value.max(0.0) as f32)
            }),
        _ => AvailableSpace::MaxContent,
    };
    let height = match parse_size_length(props, &PropName::H) {
        Some(Length::Percent(_) | Length::Fill) => content_h
            .map_or(AvailableSpace::MaxContent, |value| {
                AvailableSpace::Definite(value.max(0.0) as f32)
            }),
        _ => AvailableSpace::MaxContent,
    };
    TSize { width, height }
}

fn grid_template_columns(specs: Vec<GridColumnSpec>) -> Vec<GridTemplateComponent<String>> {
    specs
        .into_iter()
        .map(|spec| match spec {
            GridColumnSpec::Fixed(value) => {
                let component: GridTemplateComponent<String> = length(value);
                component
            }
            GridColumnSpec::Auto => {
                let component: GridTemplateComponent<String> = taffy::style_helpers::auto();
                component
            }
            GridColumnSpec::Fr(value) => {
                let component: GridTemplateComponent<String> = flex(value);
                component
            }
        })
        .collect()
}

/// Horizontal alignment that `owner` gives its own label/title/literal text.
fn synthetic_text_align(owner: &solidraw_core::Node) -> Align {
    match owner.kind() {
        ElementKind::Box => parse_align(owner.props(), Align::Center),
        ElementKind::Col | ElementKind::Frame | ElementKind::Note | ElementKind::Grid => {
            parse_align(owner.props(), Align::Start)
        }
        // A row's `align` is vertical.
        _ => Align::Start,
    }
}

fn header_title_style(props: &Props) -> TextStyle {
    let mut style = TextStyle::default().with_props(props);
    if props
        .get(&PropName::Weight)
        .and_then(parse_weight)
        .is_none()
    {
        style.weight = 700;
    }
    style
}

fn append_owned_lines(out: &mut ExtractOutput, owner: NodeId, lines: Vec<LaidOutLine>) {
    if let Some(layout) = out.result.nodes.get_mut(&owner) {
        layout.text_lines.extend(lines);
    } else {
        out.extra_lines.entry(owner).or_default().extend(lines);
    }
}

fn finalize_header_content_rect(graph: &SceneGraph, node_id: NodeId, layout: &mut ComputedLayout) {
    let Some(node) = graph.node(node_id) else {
        return;
    };
    if !matches!(
        node.kind(),
        ElementKind::Frame | ElementKind::Note | ElementKind::Table
    ) || parse_title(node.props()).is_none()
    {
        return;
    }
    let title_bottom = layout
        .text_lines
        .iter()
        .filter(|line| line.role == LineRole::Title)
        .map(|line| line.rect.bottom())
        .fold(f64::NEG_INFINITY, f64::max);
    if !title_bottom.is_finite() {
        return;
    }
    let new_y = title_bottom + HEADER_VERTICAL_PADDING;
    let old_bottom = layout.content_rect.bottom();
    layout.content_rect.y = new_y;
    layout.content_rect.h = (old_bottom - new_y).max(0.0);
}

fn finalize_shape(graph: &SceneGraph, node_id: NodeId, layout: &mut ComputedLayout) {
    let Some(node) = graph.node(node_id) else {
        return;
    };
    let kind = node.kind();
    if kind == ElementKind::TextNode || kind == ElementKind::Root {
        layout.resolved_shape = None;
        return;
    }
    let props = node.props();
    let half_min = (layout.rect.w.min(layout.rect.h) / 2.0).max(0.0);
    let shape = if kind == ElementKind::Box {
        parse_shape(props)
    } else {
        Shape::Rect
    };
    layout.resolved_shape = Some(match shape {
        Shape::Rect => ResolvedShape::Rect {
            radius: parse_radius(props).min(half_min),
        },
        Shape::Pill => ResolvedShape::Pill { radius: half_min },
        Shape::Ellipse => ResolvedShape::Ellipse,
        Shape::Diamond => ResolvedShape::Diamond,
        Shape::Cylinder => ResolvedShape::Cylinder {
            cap_height: (layout.rect.h * 0.15).min(layout.rect.w / 2.0).max(0.0),
        },
    });
}

fn finalize_clip(graph: &SceneGraph, node_id: NodeId, layout: &mut ComputedLayout) {
    let Some(node) = graph.node(node_id) else {
        return;
    };
    let kind = node.kind();
    let header_region = if matches!(
        kind,
        ElementKind::Frame | ElementKind::Note | ElementKind::Table
    ) {
        let top = layout.rect.y;
        let bottom = layout.content_rect.y;
        Some(Rect::new(
            layout.content_rect.x,
            top,
            layout.content_rect.w,
            (bottom - top).max(0.0),
        ))
    } else {
        None
    };
    let mut clipped = false;
    for line in &layout.text_lines {
        let region = if line.role == LineRole::Title {
            header_region.unwrap_or(layout.content_rect)
        } else {
            layout.content_rect
        };
        if line.rect.x < region.x - 0.5
            || line.rect.right() > region.right() + 0.5
            || line.rect.y < region.y - 0.5
            || line.rect.bottom() > region.bottom() + 0.5
        {
            clipped = true;
            break;
        }
    }
    layout.clipped_text = clipped;
}
