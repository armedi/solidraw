//! Scene graph to deterministic geometry solver.

use std::collections::{BTreeMap, HashMap};

use solidraw_core::{Align, ElementKind, Length, NodeId, PropName, Props, Rect, SceneGraph, Shape};
use taffy::{
    AlignContent, AlignSelf, AvailableSpace, Display, FlexDirection, FlexWrap, JustifySelf,
    LayoutInput, LayoutOutput, Style, TaffyTree,
    geometry::Size as TSize,
    style::{
        Dimension, GridTemplateComponent, LengthPercentage, LengthPercentageAuto,
        TrackSizingFunction,
    },
    style_helpers::{FromLength, TaffyAuto, flex, length},
};

use crate::LayoutError;
use crate::result::{ComputedLayout, LaidOutLine, LayoutResult, LineRole, ResolvedShape};
use crate::style::{
    DEFAULT_BOX_PADDING, DEFAULT_CANVAS_PADDING, DEFAULT_CONTAINER_PADDING, DEFAULT_MEDIA_HEIGHT,
    DEFAULT_MEDIA_WIDTH, Edges, GridColumnSpec, HEADER_VERTICAL_PADDING, TABLE_CELL_PADDING_X,
    TABLE_CELL_PADDING_Y, TextStyle, align_items, dimension_from_length, has_explicit_size,
    justify_content, padding_rect, parse_align, parse_gap, parse_grid_columns, parse_justify,
    parse_padding, parse_px_prop, parse_radius, parse_shape, parse_size_length, parse_title,
    parse_wrap,
};
use crate::table::{plan_table, table_min_content_width, to_output_lines};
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
}

impl LayoutEngine {
    /// Create an engine with only the bundled Liberation faces loaded.
    pub fn new() -> Self {
        Self {
            text: TextSystem::new(),
        }
    }

    /// Solve the scene graph from the scene root.
    pub fn layout(&mut self, graph: &SceneGraph) -> Result<LayoutResult, LayoutError> {
        let mut result = LayoutResult::default();
        let root = graph.root();
        for child_id in root.children().iter().copied() {
            let Some(child) = graph.node(child_id) else {
                continue;
            };
            if matches!(child.kind(), ElementKind::Flow | ElementKind::Arrow) {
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
            let mut child_layout = self.solve_subtree_with_inherited(
                graph,
                child_id,
                available,
                TextStyle::default(),
            )?;
            let dx = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0)
                + parse_px_prop(child.props(), &PropName::Dx).unwrap_or(0.0);
            let dy = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0)
                + parse_px_prop(child.props(), &PropName::Dy).unwrap_or(0.0);
            child_layout.translate(dx, dy);
            result.nodes.extend(child_layout.nodes);
        }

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
                finalize_shape(graph, *id, layout);
                finalize_clip(graph, *id, layout);
            }
        }

        let mut bounds: Option<Rect> = None;
        for (id, layout) in &result.nodes {
            if *id == NodeId::ROOT {
                continue;
            }
            bounds = Some(match bounds {
                Some(current) => current.union(&layout.rect),
                None => layout.rect,
            });
        }
        let bounds = bounds.unwrap_or_default();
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
    Table {
        table_id: NodeId,
        explicit_width: bool,
    },
    Canvas {
        node_id: NodeId,
        inherited: TextStyle,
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
}

struct BuiltFlow {
    taffy: TaffyTree<NodeCtx>,
    root: taffy::NodeId,
    meta: HashMap<taffy::NodeId, NodeMeta>,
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
        let mut built = self.build_flow_tree(graph, node_id, None, inherited)?;
        self.compute_built(graph, &mut built, available)?;
        let mut out = ExtractOutput::default();
        self.extract_walk(graph, &built, built.root, (0.0, 0.0), true, &mut out)?;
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
            parent_kind,
            inherited,
        )?;
        Ok(BuiltFlow { taffy, root, meta })
    }

    fn compute_built(
        &mut self,
        graph: &SceneGraph,
        built: &mut BuiltFlow,
        available: TSize<AvailableSpace>,
    ) -> Result<(), LayoutError> {
        let mut deferred_error: Option<LayoutError> = None;
        let root = built.root;
        let taffy = &mut built.taffy;
        taffy.compute_layout_with_measure(root, available, |inputs, _id, ctx, style| {
            let measure = ctx
                .map(|context| context.measure.clone())
                .unwrap_or(MeasureKind::None);
            self.measure_leaf(graph, inputs, &measure, style, &mut deferred_error)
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
        parent_kind: Option<FlowParentExt>,
        inherited: TextStyle,
    ) -> Result<taffy::NodeId, LayoutError> {
        let Some(node) = graph.node(node_id) else {
            return Err(LayoutError::UnknownNode(node_id));
        };
        let kind = node.kind();
        let props = node.props();

        let mut effective = inherited;
        if matches!(
            kind,
            ElementKind::Box | ElementKind::Note | ElementKind::Text
        ) {
            effective.apply_props(props);
        }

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
        ) || (kind == ElementKind::Box && !is_box_island);

        if is_container {
            let mut children = Vec::new();
            if kind == ElementKind::Box
                && let Some(label) = props
                    .get(&PropName::Label)
                    .and_then(|value| value.as_str())
                    .filter(|label| !label.is_empty())
            {
                let taffy_id = self.push_synthetic_text(
                    taffy,
                    meta,
                    SyntheticSpec {
                        owner: node_id,
                        role: LineRole::Label,
                        text_nodes: Vec::new(),
                        text: label.to_owned(),
                        style: effective,
                    },
                )?;
                children.push(taffy_id);
            }
            let child_parent = container_child_parent(kind);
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
                                },
                            )?;
                            children.push(taffy_id);
                        }
                    }
                    ElementKind::Flow | ElementKind::Arrow => {
                        index += 1;
                    }
                    _ => {
                        let child_taffy = self.build_taffy_node(
                            graph,
                            taffy,
                            meta,
                            child_id,
                            Some(child_parent),
                            effective,
                        )?;
                        children.push(child_taffy);
                        index += 1;
                    }
                }
            }
            let taffy_id = taffy.new_with_children(style, &children)?;
            meta.insert(
                taffy_id,
                NodeMeta {
                    role: TaffyRole::Scene(node_id),
                    measure: MeasureKind::None,
                },
            );
            Ok(taffy_id)
        } else {
            let measure = match kind {
                ElementKind::Text => MeasureKind::Text {
                    text: graph.text_content(node_id),
                    style: effective,
                },
                ElementKind::Table => MeasureKind::Table {
                    table_id: node_id,
                    explicit_width: has_explicit_size(props, &PropName::W),
                },
                ElementKind::Canvas => MeasureKind::Canvas {
                    node_id,
                    inherited: effective,
                },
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
                },
            );
            Ok(taffy_id)
        }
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
        } = spec;
        let leaf_style = Style::default();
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
        if let Some(label) = node
            .props()
            .get(&PropName::Label)
            .and_then(|value| value.as_str())
            .filter(|label| !label.is_empty())
        {
            let taffy_id = self.push_synthetic_text(
                taffy,
                meta,
                SyntheticSpec {
                    owner: box_id,
                    role: LineRole::Label,
                    text_nodes: Vec::new(),
                    text: label.to_owned(),
                    style: effective,
                },
            )?;
            children.push(taffy_id);
        }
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
                            },
                        )?;
                        children.push(taffy_id);
                    }
                }
                ElementKind::Flow | ElementKind::Arrow => {
                    index += 1;
                }
                _ => {
                    let child_taffy = self.build_taffy_node(
                        graph,
                        taffy,
                        meta,
                        child_id,
                        Some(FlowParentExt::Col),
                        effective,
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
            ElementKind::Box if !is_box_island => {
                style.display = Display::Flex;
                style.flex_direction = FlexDirection::Column;
                style.align_items = align_items(parse_align(props, Align::Center));
                style.justify_content =
                    justify_content(parse_justify(props, solidraw_core::Justify::Center));
            }
            ElementKind::Canvas => {
                style.display = Display::Flex;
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
            _ => 0.0,
        };
        let mut edges = parse_padding(props, default_padding);
        if is_box_island {
            edges = Edges::all(0.0);
        }
        if kind == ElementKind::Table {
            edges = parse_padding(props, 0.0);
        }
        if matches!(kind, ElementKind::Frame | ElementKind::Note)
            && let Some(title) = parse_title(props)
        {
            let title_style = header_title_style(props);
            let header_height = title_style.line_height + 2.0 * HEADER_VERTICAL_PADDING;
            edges.top += header_height;
            if !has_explicit_size(props, &PropName::W) {
                let title_width = self
                    .text
                    .shape(&title, &title_style, None, WrapMode::None)
                    .width;
                style.min_size.width =
                    LengthPercentageAuto::from_length(title_width + edges.horizontal());
            }
        }
        style.padding = padding_rect(edges);

        let gap = parse_gap(props);
        style.gap = TSize {
            width: LengthPercentage::from_length(gap),
            height: LengthPercentage::from_length(gap),
        };

        if kind == ElementKind::Table {
            style.size.height = Dimension::AUTO;
            let min_width = table_min_content_width(graph, node_id) + edges.horizontal();
            if min_width > 0.0 {
                style.min_size.width = LengthPercentageAuto::from_length(min_width);
            }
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
    ) -> LayoutOutput {
        let kind = measure.clone();
        taffy::compute_leaf_layout(
            inputs,
            style,
            |_, _| 0.0,
            |_known, available| match &kind {
                MeasureKind::None => TSize::ZERO,
                MeasureKind::Text { text, style } => self.measure_text(text, *style, available),
                MeasureKind::Media => TSize {
                    width: DEFAULT_MEDIA_WIDTH as f32,
                    height: DEFAULT_MEDIA_HEIGHT as f32,
                },
                MeasureKind::Table {
                    table_id,
                    explicit_width,
                } => {
                    let avail_w = match available.width {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    let target = if *explicit_width { avail_w } else { None };
                    let plan = plan_table(graph, &mut self.text, *table_id, target);
                    TSize {
                        width: plan.width as f32,
                        height: plan.height as f32,
                    }
                }
                MeasureKind::Canvas { node_id, inherited } => {
                    let avail_w = match available.width {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    let avail_h = match available.height {
                        AvailableSpace::Definite(value) => Some(f64::from(value.max(0.0))),
                        _ => None,
                    };
                    match self.measure_canvas(graph, *node_id, *inherited, avail_w, avail_h) {
                        Ok(size) => size,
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
        )
    }

    fn measure_text(
        &mut self,
        text: &str,
        style: TextStyle,
        available: TSize<AvailableSpace>,
    ) -> TSize<f32> {
        match available.width {
            AvailableSpace::Definite(width) => {
                let shaped = self.text.shape(
                    text,
                    &style,
                    Some(f64::from(width.max(0.0))),
                    WrapMode::WordOrGlyph,
                );
                TSize {
                    width: shaped.width as f32,
                    height: shaped.height as f32,
                }
            }
            AvailableSpace::MaxContent => {
                let shaped = self.text.shape(text, &style, None, WrapMode::None);
                TSize {
                    width: shaped.width as f32,
                    height: shaped.height as f32,
                }
            }
            AvailableSpace::MinContent => {
                let min_width = self.text.min_content_width(text, &style);
                let shaped = self
                    .text
                    .shape(text, &style, Some(min_width), WrapMode::WordOrGlyph);
                TSize {
                    width: min_width.max(shaped.width) as f32,
                    height: shaped.height as f32,
                }
            }
        }
    }

    fn measure_canvas(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        inherited: TextStyle,
        available_w: Option<f64>,
        available_h: Option<f64>,
    ) -> Result<TSize<f32>, LayoutError> {
        let Some(node) = graph.node(node_id) else {
            return Ok(TSize::ZERO);
        };
        let props = node.props();
        let content_w_def = if has_explicit_size(props, &PropName::W) {
            available_w
        } else {
            None
        };
        let content_h_def = if has_explicit_size(props, &PropName::H) {
            available_h
        } else {
            None
        };

        let mut max_right = 0.0_f64;
        let mut max_bottom = 0.0_f64;
        for child_id in node.children().iter().copied() {
            let Some(child) = graph.node(child_id) else {
                continue;
            };
            if matches!(child.kind(), ElementKind::Flow | ElementKind::Arrow)
                || child.kind() == ElementKind::TextNode
            {
                continue;
            }
            let available = canvas_child_available(graph, child_id, content_w_def, content_h_def);
            let child_layout =
                self.solve_subtree_with_inherited(graph, child_id, available, inherited)?;
            let Some(child_layout) = child_layout.nodes.get(&child_id) else {
                continue;
            };
            let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0);
            let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0);
            max_right = max_right.max(x + child_layout.rect.w);
            max_bottom = max_bottom.max(y + child_layout.rect.h);
        }
        Ok(TSize {
            width: max_right.max(0.0) as f32,
            height: max_bottom.max(0.0) as f32,
        })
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
        let mut built = self.build_box_block(graph, box_id, width, height, effective)?;
        let available = TSize {
            width: AvailableSpace::MaxContent,
            height: AvailableSpace::MaxContent,
        };
        self.compute_built(graph, &mut built, available)?;
        let layout = *built.taffy.layout(built.root)?;
        Ok((
            f64::from(layout.size.width.max(0.0)),
            f64::from(layout.size.height.max(0.0)),
        ))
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
            },
        );
        Ok(BuiltFlow { taffy, root, meta })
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
        let (own_dx, own_dy) = if is_tree_root {
            (0.0, 0.0)
        } else if let TaffyRole::Scene(node_id) = &meta.role
            && let Some(node) = graph.node(*node_id)
        {
            (
                parse_px_prop(node.props(), &PropName::Dx).unwrap_or(0.0),
                parse_px_prop(node.props(), &PropName::Dy).unwrap_or(0.0),
            )
        } else {
            (0.0, 0.0)
        };
        let origin = (base.0 + own_dx, base.1 + own_dy);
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
            TaffyRole::Synthetic {
                owner,
                role,
                text_nodes,
            } => {
                let lines = if let MeasureKind::Text { text, style } = &meta.measure {
                    let shaped = self.text.shape(
                        text,
                        style,
                        Some(rect.w.max(0.0) + 0.5),
                        WrapMode::WordOrGlyph,
                    );
                    let mut lines = shaped.lines.clone();
                    for line in &mut lines {
                        line.x += rect.x;
                        line.y += rect.y;
                        line.baseline += rect.y;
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
                    ElementKind::Text => {
                        if let MeasureKind::Text { text, style } = &meta.measure {
                            let shaped = self.text.shape(
                                text,
                                style,
                                Some(content_rect.w.max(0.0)),
                                WrapMode::WordOrGlyph,
                            );
                            let mut lines = shaped.lines.clone();
                            for line in &mut lines {
                                line.x += content_rect.x;
                                line.y += content_rect.y;
                                line.baseline += content_rect.y;
                            }
                            let output_lines = to_output_lines(&lines, style, LineRole::Body);
                            if let Some(layout) = out.result.nodes.get_mut(&node_id) {
                                layout.text_lines.extend(output_lines);
                            }
                        }
                    }
                    ElementKind::Frame | ElementKind::Note => {
                        self.append_header_title_lines(graph, node_id, &content_rect, out);
                    }
                    ElementKind::Table => {
                        self.place_table_out(graph, node_id, &rect, &content_rect, out)?;
                    }
                    ElementKind::Canvas => {
                        if let MeasureKind::Canvas { inherited, .. } = &meta.measure {
                            self.place_canvas_out(
                                graph,
                                node_id,
                                &rect,
                                &content_rect,
                                *inherited,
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

    fn append_header_title_lines(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        content_rect: &Rect,
        out: &mut ExtractOutput,
    ) {
        let Some(node) = graph.node(node_id) else {
            return;
        };
        let props = node.props();
        let Some(title) = parse_title(props) else {
            return;
        };
        let style = header_title_style(props);
        let header_height = style.line_height + 2.0 * HEADER_VERTICAL_PADDING;
        let title_y = content_rect.y - header_height + HEADER_VERTICAL_PADDING;
        let shaped = self.text.shape(
            &title,
            &style,
            Some(content_rect.w.max(0.0)),
            WrapMode::WordOrGlyph,
        );
        let mut lines = shaped.lines.clone();
        // `content_rect.x` is `rect.x + padding.left`, which is the header's x.
        let origin_x = content_rect.x;
        for line in &mut lines {
            line.x += origin_x;
            line.y += title_y;
            line.baseline += title_y;
        }
        let output = to_output_lines(&lines, &style, LineRole::Title);
        if let Some(layout) = out.result.nodes.get_mut(&node_id) {
            layout.text_lines.extend(output);
        }
    }

    fn place_table_out(
        &mut self,
        graph: &SceneGraph,
        table_id: NodeId,
        _rect: &Rect,
        outer_content_rect: &Rect,
        out: &mut ExtractOutput,
    ) -> Result<(), LayoutError> {
        let explicit_width = graph
            .node(table_id)
            .is_some_and(|node| has_explicit_size(node.props(), &PropName::W));
        let target = if explicit_width && outer_content_rect.w > 0.0 {
            Some(outer_content_rect.w)
        } else {
            None
        };
        let plan = plan_table(graph, &mut self.text, table_id, target);
        let origin_x = outer_content_rect.x;
        let origin_y = outer_content_rect.y;
        let grid_rect = Rect::new(
            origin_x,
            origin_y + plan.title_height,
            plan.width,
            (outer_content_rect.h - plan.title_height).max(0.0),
        );
        if let Some(layout) = out.result.nodes.get_mut(&table_id) {
            layout.content_rect = grid_rect;
            if let Some((_, style, shaped)) = &plan.title {
                let mut lines = shaped.lines.clone();
                for line in &mut lines {
                    line.x += origin_x;
                    line.y += origin_y + HEADER_VERTICAL_PADDING;
                    line.baseline += origin_y + HEADER_VERTICAL_PADDING;
                }
                layout
                    .text_lines
                    .extend(to_output_lines(&lines, style, LineRole::Title));
            }
        }

        let mut section_rows: BTreeMap<NodeId, Vec<&crate::table::PlannedRow>> = BTreeMap::new();
        for row in &plan.rows {
            let row_rect = Rect::new(origin_x + row.x, origin_y + row.y, row.width, row.height);
            out.result.nodes.insert(
                row.row_id,
                ComputedLayout {
                    rect: row_rect,
                    content_rect: row_rect,
                    text_lines: Vec::new(),
                    clipped_text: false,
                    resolved_shape: None,
                },
            );
            if let Some(section_id) = row.section_id {
                section_rows.entry(section_id).or_default().push(row);
            }
            for cell in &row.cells {
                let cell_rect = Rect::new(
                    origin_x + cell.x,
                    origin_y + cell.y,
                    cell.width,
                    cell.height,
                );
                let half_x = TABLE_CELL_PADDING_X / 2.0;
                let half_y = TABLE_CELL_PADDING_Y / 2.0;
                let cell_content = Rect::new(
                    cell_rect.x + half_x,
                    cell_rect.y + half_y,
                    (cell_rect.w - TABLE_CELL_PADDING_X).max(0.0),
                    (cell_rect.h - TABLE_CELL_PADDING_Y).max(0.0),
                );
                let mut shaped = plan.cell_lines(&mut self.text, cell);
                for line in &mut shaped.lines {
                    line.x += origin_x;
                    line.y += origin_y;
                    line.baseline += origin_y;
                }
                let lines = to_output_lines(&shaped.lines, &cell.cell.style, LineRole::Body);
                if let Some(explicit_text) = cell.cell.explicit_text {
                    out.result.nodes.insert(
                        cell.cell.cell_id,
                        ComputedLayout {
                            rect: cell_rect,
                            content_rect: cell_content,
                            text_lines: Vec::new(),
                            clipped_text: false,
                            resolved_shape: None,
                        },
                    );
                    out.result.nodes.insert(
                        explicit_text,
                        ComputedLayout {
                            rect: cell_content,
                            content_rect: cell_content,
                            text_lines: lines,
                            clipped_text: false,
                            resolved_shape: None,
                        },
                    );
                } else {
                    out.result.nodes.insert(
                        cell.cell.cell_id,
                        ComputedLayout {
                            rect: cell_rect,
                            content_rect: cell_content,
                            text_lines: lines,
                            clipped_text: false,
                            resolved_shape: None,
                        },
                    );
                }
            }
        }

        if let Some(node) = graph.node(table_id) {
            for child_id in node.children().iter().copied() {
                let Some(child) = graph.node(child_id) else {
                    continue;
                };
                if !matches!(child.kind(), ElementKind::Thead | ElementKind::Tbody) {
                    continue;
                }
                let rows = section_rows.get(&child_id);
                let (rect, content) = match rows {
                    Some(rows) if !rows.is_empty() => {
                        let first_y =
                            origin_y + rows.iter().map(|row| row.y).fold(f64::INFINITY, f64::min);
                        let last_bottom = origin_y
                            + rows
                                .iter()
                                .map(|row| row.y + row.height)
                                .fold(f64::NEG_INFINITY, f64::max);
                        let rect = Rect::new(
                            origin_x,
                            first_y,
                            plan.width,
                            (last_bottom - first_y).max(0.0),
                        );
                        (rect, rect)
                    }
                    _ => {
                        let rect =
                            Rect::new(origin_x, origin_y + plan.title_height, plan.width, 0.0);
                        (rect, rect)
                    }
                };
                out.result.nodes.insert(
                    child_id,
                    ComputedLayout {
                        rect,
                        content_rect: content,
                        text_lines: Vec::new(),
                        clipped_text: false,
                        resolved_shape: None,
                    },
                );
            }
        }

        Ok(())
    }

    fn place_canvas_out(
        &mut self,
        graph: &SceneGraph,
        node_id: NodeId,
        _rect: &Rect,
        content_rect: &Rect,
        inherited: TextStyle,
        out: &mut ExtractOutput,
    ) -> Result<(), LayoutError> {
        let Some(node) = graph.node(node_id) else {
            return Ok(());
        };
        let props = node.props();
        let content_w_def = if has_explicit_size(props, &PropName::W) {
            Some(content_rect.w)
        } else {
            None
        };
        let content_h_def = if has_explicit_size(props, &PropName::H) {
            Some(content_rect.h)
        } else {
            None
        };
        let children: Vec<NodeId> = node.children().to_vec();
        let mut index = 0usize;
        while index < children.len() {
            let child_id = children[index];
            let Some(child) = graph.node(child_id) else {
                index += 1;
                continue;
            };
            match child.kind() {
                ElementKind::Flow | ElementKind::Arrow => {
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
                        let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0)
                            + parse_px_prop(child.props(), &PropName::Dx).unwrap_or(0.0);
                        let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0)
                            + parse_px_prop(child.props(), &PropName::Dy).unwrap_or(0.0);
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
                    let x = parse_px_prop(child.props(), &PropName::X).unwrap_or(0.0)
                        + parse_px_prop(child.props(), &PropName::Dx).unwrap_or(0.0);
                    let y = parse_px_prop(child.props(), &PropName::Y).unwrap_or(0.0)
                        + parse_px_prop(child.props(), &PropName::Dy).unwrap_or(0.0);
                    child_layout.translate(content_rect.x + x, content_rect.y + y);
                    out.result.nodes.extend(child_layout.nodes);
                    index += 1;
                }
            }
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
        out.result.nodes.extend(block_out.result.nodes);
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

fn container_child_parent(kind: ElementKind) -> FlowParentExt {
    match kind {
        ElementKind::Row => FlowParentExt::Row,
        ElementKind::Grid => FlowParentExt::Grid,
        _ => FlowParentExt::Col,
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

fn header_title_style(props: &Props) -> TextStyle {
    let mut style = TextStyle::default().with_props(props);
    if !props.contains_key(&PropName::Weight) {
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
