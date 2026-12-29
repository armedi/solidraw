//! Deterministic table column sizing, wrapping and cell placement planning.
//!
//! This is a port of the legacy DOM-free table solver: naturally sized columns
//! are capped per column at [`TABLE_MAX_COLUMN_WIDTH`], declared widths are
//! distributed proportionally with each column clamped to
//! [`TABLE_MIN_COLUMN_WIDTH`], cell text wraps at its column width, and rows
//! grow to the tallest wrapped cell.

use solidraw_core::{Align, ElementKind, NodeId, PropName, Props, SceneGraph};

use crate::style::{
    HEADER_VERTICAL_PADDING, TABLE_CELL_PADDING_X, TABLE_CELL_PADDING_Y, TABLE_MAX_COLUMN_WIDTH,
    TABLE_MIN_COLUMN_WIDTH, TextStyle, parse_align, parse_col_span, parse_title,
};
use crate::text::{ShapedLine, ShapedText, TextSystem, WrapMode};

#[derive(Clone, Debug)]
pub(crate) struct CellModel {
    pub cell_id: NodeId,
    pub span: usize,
    pub text: String,
    pub style: TextStyle,
    pub align: Align,
    pub explicit_text: Option<NodeId>,
}

#[derive(Clone, Debug)]
pub(crate) struct RowModel {
    pub row_id: NodeId,
    pub section_id: Option<NodeId>,
    pub cells: Vec<CellModel>,
}

#[derive(Clone, Debug)]
pub(crate) struct PlannedCell {
    pub cell: CellModel,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug)]
pub(crate) struct PlannedRow {
    pub row_id: NodeId,
    pub section_id: Option<NodeId>,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub cells: Vec<PlannedCell>,
}

/// Complete table geometry relative to the table's content box origin.
#[derive(Clone, Debug)]
pub(crate) struct TablePlan {
    pub width: f64,
    pub height: f64,
    pub title_height: f64,
    pub title: Option<(String, TextStyle, ShapedText)>,
    pub rows: Vec<PlannedRow>,
}

impl TablePlan {
    /// Generate shaped lines for a cell at its planned position.
    pub(crate) fn cell_lines(
        &self,
        text_system: &mut TextSystem,
        cell: &PlannedCell,
    ) -> ShapedText {
        let content_width = (cell.width - TABLE_CELL_PADDING_X).max(0.0);
        let mut shaped = text_system.shape(
            &cell.cell.text,
            &cell.cell.style,
            Some(content_width),
            WrapMode::WordOrGlyph,
        );
        let align_offset = match cell.cell.align {
            Align::Center => ((content_width - shaped.width).max(0.0)) / 2.0,
            Align::End => (content_width - shaped.width).max(0.0),
            Align::Start | Align::Stretch | Align::Baseline => 0.0,
        };
        let origin_x = cell.x + TABLE_CELL_PADDING_X / 2.0;
        let origin_y = cell.y + TABLE_CELL_PADDING_Y / 2.0;
        offset_shaped(&mut shaped, origin_x, origin_y);
        if align_offset != 0.0 {
            shift_shaped_x(&mut shaped, align_offset);
        }
        shaped
    }
}

fn offset_shaped(shaped: &mut ShapedText, dx: f64, dy: f64) {
    for line in &mut shaped.lines {
        line.x += dx;
        line.y += dy;
        line.baseline += dy;
    }
}

fn shift_shaped_x(shaped: &mut ShapedText, dx: f64) {
    for line in &mut shaped.lines {
        line.x += dx;
    }
}

/// Convert shaped lines to output lines with a role and absolute origin.
pub(crate) fn to_output_lines(
    lines: &[ShapedLine],
    style: &TextStyle,
    role: crate::LineRole,
) -> Vec<crate::LaidOutLine> {
    lines
        .iter()
        .map(|line| crate::LaidOutLine {
            text: line.text.clone(),
            rect: solidraw_core::Rect::new(line.x, line.y, line.width, line.height),
            baseline: line.baseline,
            font_size: style.font_size,
            line_height: style.line_height,
            weight: style.weight,
            family: style.family,
            role,
        })
        .collect()
}

pub(crate) fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn cell_model(
    graph: &SceneGraph,
    table_node: &solidraw_core::Node,
    row_is_header: bool,
    cell_id: NodeId,
) -> CellModel {
    let cell = graph.node(cell_id).expect("cell exists");
    let cell_props = cell.props();
    let text = graph.text_content(cell_id);
    let explicit_text = cell.children().iter().copied().find(|child| {
        graph
            .node(*child)
            .is_some_and(|node| node.kind() == ElementKind::Text)
    });
    let is_header = row_is_header || cell.kind() == ElementKind::Th;

    let mut style = TextStyle::default().with_props(table_node.props());
    style.apply_props(cell_props);
    let cell_weight_set = cell_props.get(&PropName::Weight).is_some();
    let mut text_weight_set = false;
    if let Some(text_id) = explicit_text
        && let Some(text_node) = graph.node(text_id)
    {
        style.apply_props(text_node.props());
        text_weight_set = text_node.props().get(&PropName::Weight).is_some();
    }
    if is_header && !cell_weight_set && !text_weight_set {
        style.weight = 700;
    }

    let mut align = parse_align(cell_props, Align::Start);
    if !cell_props.contains_key(&PropName::Align)
        && let Some(text_id) = explicit_text
        && let Some(text_node) = graph.node(text_id)
    {
        align = parse_align(text_node.props(), Align::Start);
    }

    CellModel {
        cell_id,
        span: parse_col_span(cell_props),
        text,
        style,
        align,
        explicit_text,
    }
}

pub(crate) fn collect_table_rows(graph: &SceneGraph, table_id: NodeId) -> Vec<RowModel> {
    let Some(table) = graph.node(table_id) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for child_id in table.children().iter().copied() {
        let Some(child) = graph.node(child_id) else {
            continue;
        };
        match child.kind() {
            ElementKind::Tr => {
                let cells = child
                    .children()
                    .iter()
                    .copied()
                    .filter_map(|cell_id| {
                        let cell = graph.node(cell_id)?;
                        matches!(cell.kind(), ElementKind::Th | ElementKind::Td)
                            .then(|| cell_model(graph, table, false, cell_id))
                    })
                    .collect::<Vec<_>>();
                rows.push(RowModel {
                    row_id: child_id,
                    section_id: None,
                    cells,
                });
            }
            ElementKind::Thead | ElementKind::Tbody => {
                let is_header = child.kind() == ElementKind::Thead;
                for row_id in child.children().iter().copied() {
                    let Some(row) = graph.node(row_id) else {
                        continue;
                    };
                    if row.kind() != ElementKind::Tr {
                        continue;
                    }
                    let cells = row
                        .children()
                        .iter()
                        .copied()
                        .filter_map(|cell_id| {
                            let cell = graph.node(cell_id)?;
                            matches!(cell.kind(), ElementKind::Th | ElementKind::Td)
                                .then(|| cell_model(graph, table, is_header, cell_id))
                        })
                        .collect::<Vec<_>>();
                    rows.push(RowModel {
                        row_id,
                        section_id: Some(child_id),
                        cells,
                    });
                }
            }
            _ => {}
        }
    }
    rows
}

fn measure_cell(
    text_system: &mut TextSystem,
    cell: &CellModel,
    max_width: Option<f64>,
) -> ShapedText {
    let wrap = if max_width.is_some() {
        WrapMode::WordOrGlyph
    } else {
        WrapMode::None
    };
    text_system.shape(&cell.text, &cell.style, max_width, wrap)
}

/// Plan a table for a target content width (`None` or non-positive means auto
/// natural sizing).
pub(crate) fn plan_table(
    graph: &SceneGraph,
    text_system: &mut TextSystem,
    table_id: NodeId,
    target_content_width: Option<f64>,
) -> TablePlan {
    let Some(table_node) = graph.node(table_id) else {
        return empty_plan();
    };
    let rows_model = collect_table_rows(graph, table_id);
    let column_count = rows_model
        .iter()
        .map(|row| row.cells.iter().map(|cell| cell.span).sum::<usize>())
        .max()
        .unwrap_or(0);

    if column_count == 0 {
        return title_only_plan(graph, text_system, table_id);
    }

    let mut natural = vec![0.0_f64; column_count];
    let minimums = vec![TABLE_MIN_COLUMN_WIDTH; column_count];

    // Single-span cells define each column's natural and minimum width.
    for row in &rows_model {
        let mut col = 0usize;
        for cell in &row.cells {
            if cell.span == 1 && col < column_count {
                let shaped = measure_cell(text_system, cell, None);
                let needed = shaped.width + TABLE_CELL_PADDING_X;
                natural[col] = natural[col].max(TABLE_MAX_COLUMN_WIDTH.min(needed));
                natural[col] = natural[col].max(minimums[col]);
            }
            col += cell.span;
        }
    }

    // Spanning cells grow the last covered column when they need more room.
    for row in &rows_model {
        let mut col = 0usize;
        for cell in &row.cells {
            if cell.span > 1 {
                let shaped = measure_cell(text_system, cell, None);
                let need = (shaped.width + TABLE_CELL_PADDING_X)
                    .min(TABLE_MAX_COLUMN_WIDTH * cell.span as f64);
                let end = (col + cell.span).min(column_count);
                let have: f64 = if col < end {
                    natural[col..end].iter().sum()
                } else {
                    0.0
                };
                if have < need && end > col {
                    natural[end - 1] += need - have;
                }
            }
            col += cell.span;
        }
    }
    for (col, width) in natural.iter_mut().enumerate() {
        *width = width.max(minimums[col]).max(TABLE_MIN_COLUMN_WIDTH);
    }

    let natural_total: f64 = natural.iter().sum();
    let explicit_target = target_content_width.filter(|width| *width > 0.0);
    let mut columns = match explicit_target {
        Some(target) if natural_total > 0.0 => {
            let mut cols: Vec<f64> = natural
                .iter()
                .enumerate()
                .map(|(index, width)| minimums[index].max((width / natural_total) * target))
                .collect();
            for _ in 0..4 {
                let total: f64 = cols.iter().sum();
                let deficit = target - total;
                if deficit.abs() < 0.01 {
                    break;
                }
                if deficit > 0.0 {
                    let pool: f64 = cols.iter().sum();
                    if pool <= 0.0 {
                        break;
                    }
                    for col in &mut cols {
                        *col += (*col / pool) * deficit;
                    }
                } else {
                    let room: f64 = cols
                        .iter()
                        .enumerate()
                        .map(|(index, width)| (width - minimums[index]).max(0.0))
                        .sum();
                    if room < 0.01 {
                        break;
                    }
                    for (index, width) in cols.iter_mut().enumerate() {
                        let excess = (*width - minimums[index]).max(0.0);
                        *width -= excess * (-deficit / room);
                    }
                }
            }
            cols
        }
        _ => natural,
    };
    for (index, col) in columns.iter_mut().enumerate() {
        *col = round2((*col).max(minimums[index]));
    }

    let mut table_width: f64 = round2(columns.iter().sum());
    let mut column_offsets = Vec::with_capacity(column_count);
    let mut cursor_x = 0.0;
    for width in &columns {
        column_offsets.push(cursor_x);
        cursor_x += *width;
    }

    let mut row_heights = Vec::with_capacity(rows_model.len());
    for row in &rows_model {
        let mut height: f64 = 0.0;
        let mut col = 0usize;
        for cell in &row.cells {
            let end = (col + cell.span).min(column_count);
            let cell_width: f64 = if col < end {
                columns[col..end].iter().sum()
            } else {
                columns.last().copied().unwrap_or(TABLE_MIN_COLUMN_WIDTH)
            };
            let wrapped_width = (cell_width - TABLE_CELL_PADDING_X).max(1.0);
            let shaped = measure_cell(text_system, cell, Some(wrapped_width));
            height = height.max(shaped.height + TABLE_CELL_PADDING_Y);
            col += cell.span;
        }
        row_heights.push(round2(height.max(1.0)));
    }

    let (title_value, title_style) = table_title_style(table_node.props());
    let title_width = match (&title_value, &title_style) {
        (Some(title), Some(style)) => text_system.shape(title, style, None, WrapMode::None).width,
        _ => 0.0,
    };
    if explicit_target.is_none() {
        table_width = table_width.max(title_width.ceil());
        table_width = round2(table_width);
    }
    let title = match (title_value, title_style) {
        (Some(title), Some(style)) => {
            let shaped =
                text_system.shape(&title, &style, Some(table_width), WrapMode::WordOrGlyph);
            Some((title, style, shaped))
        }
        _ => None,
    };
    let title_height = title.as_ref().map_or(0.0, |(_, _, shaped)| {
        shaped.height + 2.0 * HEADER_VERTICAL_PADDING
    });

    let mut placed_rows = Vec::with_capacity(rows_model.len());
    let mut y = title_height;
    for (row, row_height) in rows_model.into_iter().zip(row_heights) {
        let mut cells = Vec::with_capacity(row.cells.len());
        let mut col = 0usize;
        for cell in row.cells {
            let end = (col + cell.span).min(column_count);
            let cell_width: f64 = if col < end {
                columns[col..end].iter().sum()
            } else {
                columns.last().copied().unwrap_or(TABLE_MIN_COLUMN_WIDTH)
            };
            cells.push(PlannedCell {
                cell,
                x: column_offsets.get(col).copied().unwrap_or(0.0),
                y,
                width: cell_width,
                height: row_height,
            });
            col = end.max(col);
        }
        placed_rows.push(PlannedRow {
            row_id: row.row_id,
            section_id: row.section_id,
            x: 0.0,
            y,
            width: table_width,
            height: row_height,
            cells,
        });
        y += row_height;
    }

    TablePlan {
        width: table_width,
        height: y,
        title_height,
        title,
        rows: placed_rows,
    }
}

fn table_title_style(props: &Props) -> (Option<String>, Option<TextStyle>) {
    let title = parse_title(props);
    let style = title.as_ref().map(|_| {
        let mut style = TextStyle::default().with_props(props);
        if props.get(&PropName::Weight).is_none() {
            style.weight = 700;
        }
        style
    });
    (title, style)
}

fn title_only_plan(
    graph: &SceneGraph,
    text_system: &mut TextSystem,
    table_id: NodeId,
) -> TablePlan {
    let Some(table_node) = graph.node(table_id) else {
        return empty_plan();
    };
    let (title_value, title_style) = table_title_style(table_node.props());
    match (title_value, title_style) {
        (Some(title), Some(style)) => {
            let natural = text_system.shape(&title, &style, None, WrapMode::None);
            let width = natural.width;
            let shaped = text_system.shape(&title, &style, Some(width), WrapMode::WordOrGlyph);
            let title_height = shaped.height + 2.0 * HEADER_VERTICAL_PADDING;
            TablePlan {
                width,
                height: title_height,
                title_height,
                title: Some((title, style, shaped)),
                rows: Vec::new(),
            }
        }
        _ => empty_plan(),
    }
}

fn empty_plan() -> TablePlan {
    TablePlan {
        width: 0.0,
        height: 0.0,
        title_height: 0.0,
        title: None,
        rows: Vec::new(),
    }
}

/// Compute the minimum table width for the table's rows (for taffy min-size).
pub(crate) fn table_min_content_width(graph: &SceneGraph, table_id: NodeId) -> f64 {
    let rows = collect_table_rows(graph, table_id);
    let column_count = rows
        .iter()
        .map(|row| row.cells.iter().map(|cell| cell.span).sum::<usize>())
        .max()
        .unwrap_or(0);
    column_count as f64 * TABLE_MIN_COLUMN_WIDTH
}
