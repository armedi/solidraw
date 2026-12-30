//! Deterministic table column sizing, wrapping and cell placement planning.
//!
//! This is a port of the legacy DOM-free table solver: naturally sized columns
//! are capped per column at [`TABLE_MAX_COLUMN_WIDTH`], declared widths are
//! distributed proportionally with each column clamped to
//! [`TABLE_MIN_COLUMN_WIDTH`], cell text wraps at its column width, and rows
//! grow to the tallest wrapped cell.

use solidraw_core::{Align, ElementKind, NodeId, PropName, Props, Rect, SceneGraph};

use crate::style::{
    HEADER_VERTICAL_PADDING, TABLE_CELL_PADDING_X, TABLE_CELL_PADDING_Y, TABLE_MAX_COLUMN_WIDTH,
    TABLE_MIN_COLUMN_WIDTH, TextStyle, parse_align, parse_col_span, parse_title, parse_weight,
};
use crate::text::{ShapedLine, ShapedText, TextSystem, WrapMode};

#[derive(Clone, Debug)]
pub(crate) struct CellTextRun {
    pub text: String,
    pub style: TextStyle,
    pub explicit_text: Option<NodeId>,
}

#[derive(Clone, Debug)]
pub(crate) struct CellModel {
    pub cell_id: NodeId,
    pub span: usize,
    pub style: TextStyle,
    pub align: Align,
    pub runs: Vec<CellTextRun>,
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

/// One shaped run inside a planned cell, relative to the table's content box.
#[derive(Clone, Debug)]
pub(crate) struct ShapedCellRun {
    pub explicit_text: Option<NodeId>,
    pub style: TextStyle,
    pub rect: Rect,
    pub lines: Vec<ShapedLine>,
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
    /// Shape every text run in a cell for its final column width.
    ///
    /// Coordinates are relative to the table's content box origin.
    pub(crate) fn shape_cell_runs(
        &self,
        text_system: &mut TextSystem,
        cell: &PlannedCell,
    ) -> Vec<ShapedCellRun> {
        let content_width = (cell.width - TABLE_CELL_PADDING_X).max(1.0);
        let origin_x = cell.x + TABLE_CELL_PADDING_X / 2.0;
        let mut cursor_y = cell.y + TABLE_CELL_PADDING_Y / 2.0;
        let mut output = Vec::new();

        if cell.cell.runs.is_empty() {
            let shaped = text_system.shape(
                "",
                &cell.cell.style,
                Some(content_width),
                WrapMode::WordOrGlyph,
            );
            let align_offset = align_offset(cell.cell.align, content_width, shaped.width);
            let rect = Rect::new(origin_x, cursor_y, content_width, shaped.height);
            output.push(ShapedCellRun {
                explicit_text: None,
                style: cell.cell.style,
                rect,
                lines: offset_lines(&shaped.lines, origin_x + align_offset, cursor_y),
            });
            return output;
        }

        for run in &cell.cell.runs {
            let mut shaped = text_system.shape(
                &run.text,
                &run.style,
                Some(content_width),
                WrapMode::WordOrGlyph,
            );
            let align_offset = align_offset(cell.cell.align, content_width, shaped.width);
            let rect = Rect::new(origin_x, cursor_y, content_width, shaped.height);
            align_lines(&mut shaped.lines, cell.cell.align);
            output.push(ShapedCellRun {
                explicit_text: run.explicit_text,
                style: run.style,
                rect,
                lines: offset_lines(&shaped.lines, origin_x + align_offset, cursor_y),
            });
            cursor_y += shaped.height;
        }
        output
    }
}

/// Align each line within the widest one; the block itself is placed separately.
pub(crate) fn align_lines(lines: &mut [ShapedLine], align: Align) {
    let widest = lines.iter().map(|line| line.width).fold(0.0_f64, f64::max);
    for line in lines {
        line.x += align_offset(align, widest, line.width);
    }
}

fn align_offset(align: Align, content_width: f64, shaped_width: f64) -> f64 {
    match align {
        Align::Center => (content_width - shaped_width).max(0.0) / 2.0,
        Align::End => (content_width - shaped_width).max(0.0),
        Align::Start | Align::Stretch | Align::Baseline => 0.0,
    }
}

fn offset_lines(lines: &[ShapedLine], dx: f64, dy: f64) -> Vec<ShapedLine> {
    lines
        .iter()
        .map(|line| {
            let mut line = line.clone();
            line.x += dx;
            line.y += dy;
            line.baseline += dy;
            line
        })
        .collect()
}

fn cell_model(
    graph: &SceneGraph,
    table_node: &solidraw_core::Node,
    row_is_header: bool,
    cell_id: NodeId,
) -> CellModel {
    let cell = graph.node(cell_id).expect("cell exists");
    let cell_props = cell.props();
    let is_header = row_is_header || cell.kind() == ElementKind::Th;

    let mut base_style = TextStyle::default().with_props(table_node.props());
    base_style.apply_props(cell_props);
    let cell_weight_set = cell_props
        .get(&PropName::Weight)
        .and_then(parse_weight)
        .is_some();
    if is_header && !cell_weight_set {
        base_style.weight = 700;
    }

    let mut align = parse_align(cell_props, Align::Start);
    if !cell_props.contains_key(&PropName::Align) {
        for child_id in cell.children().iter().copied() {
            if let Some(child) = graph.node(child_id)
                && child.kind() == ElementKind::Text
                && child.props().get(&PropName::Align).is_some()
            {
                align = parse_align(child.props(), Align::Start);
                break;
            }
        }
    }

    let mut runs = Vec::new();
    let children: Vec<NodeId> = cell.children().to_vec();
    let mut index = 0usize;
    while index < children.len() {
        let child_id = children[index];
        let Some(child) = graph.node(child_id) else {
            index += 1;
            continue;
        };
        match child.kind() {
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
                    runs.push(CellTextRun {
                        text,
                        style: base_style,
                        explicit_text: None,
                    });
                }
            }
            ElementKind::Text => {
                let mut style = base_style;
                style.apply_props(child.props());
                runs.push(CellTextRun {
                    text: graph.text_content(child_id),
                    style,
                    explicit_text: Some(child_id),
                });
                index += 1;
            }
            _ => {
                index += 1;
            }
        }
    }

    CellModel {
        cell_id,
        span: parse_col_span(cell_props),
        style: base_style,
        align,
        runs,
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

/// Measure a cell at either its natural unconstrained width or a wrapped
/// content width. Returns `(max line width, total stacked height)`.
fn measure_cell(
    text_system: &mut TextSystem,
    cell: &CellModel,
    max_width: Option<f64>,
) -> (f64, f64) {
    let wrap = if max_width.is_some() {
        WrapMode::WordOrGlyph
    } else {
        WrapMode::None
    };
    if cell.runs.is_empty() {
        let shaped = text_system.shape("", &cell.style, max_width, wrap);
        return (shaped.width, shaped.height);
    }
    let mut width = 0.0_f64;
    let mut height = 0.0_f64;
    for run in &cell.runs {
        let shaped = text_system.shape(&run.text, &run.style, max_width, wrap);
        width = width.max(shaped.width);
        height += shaped.height;
    }
    (width, height)
}

fn distribute_columns(natural: &[f64], minimums: &[f64], target: f64) -> Vec<f64> {
    let natural_total: f64 = natural.iter().sum();
    if natural_total <= 0.0 {
        return natural.to_vec();
    }
    let mut columns: Vec<f64> = natural
        .iter()
        .enumerate()
        .map(|(index, width)| minimums[index].max((width / natural_total) * target))
        .collect();
    for _ in 0..4 {
        let total: f64 = columns.iter().sum();
        let deficit = target - total;
        if deficit.abs() < 0.01 {
            break;
        }
        if deficit > 0.0 {
            let pool: f64 = columns.iter().sum();
            if pool <= 0.0 {
                break;
            }
            for col in &mut columns {
                *col += (*col / pool) * deficit;
            }
        } else {
            let room: f64 = columns
                .iter()
                .enumerate()
                .map(|(index, width)| (width - minimums[index]).max(0.0))
                .sum();
            if room < 0.01 {
                break;
            }
            for (index, width) in columns.iter_mut().enumerate() {
                let excess = (*width - minimums[index]).max(0.0);
                *width -= excess * (-deficit / room);
            }
        }
    }
    columns
}

/// Plan a table for a target content width (`None` means auto natural sizing).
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

    let (title_value, title_style) = table_title_style(table_node.props());
    let title_natural_width = match (&title_value, &title_style) {
        (Some(title), Some(style)) => text_system.shape(title, style, None, WrapMode::None).width,
        _ => 0.0,
    };
    let explicit_target = target_content_width.filter(|width| *width > 0.0);

    if column_count == 0 {
        return title_only_plan(
            title_value,
            title_style,
            title_natural_width,
            explicit_target,
            text_system,
        );
    }

    let minimums = vec![TABLE_MIN_COLUMN_WIDTH; column_count];
    let mut natural = vec![0.0_f64; column_count];

    // Single-span cells define each column's natural width.
    for row in &rows_model {
        let mut col = 0usize;
        for cell in &row.cells {
            if cell.span == 1 && col < column_count {
                let (width, _) = measure_cell(text_system, cell, None);
                let needed = width + TABLE_CELL_PADDING_X;
                natural[col] = natural[col].max(TABLE_MAX_COLUMN_WIDTH.min(needed));
            }
            col += cell.span;
        }
    }
    // Initialize every column to its minimum before distributing span deficits.
    for (index, width) in natural.iter_mut().enumerate() {
        *width = width.max(minimums[index]);
    }

    // Spanning cells grow covered columns within the per-column soft cap.
    for row in &rows_model {
        let mut col = 0usize;
        for cell in &row.cells {
            if cell.span > 1 {
                let (width, _) = measure_cell(text_system, cell, None);
                let need =
                    (width + TABLE_CELL_PADDING_X).min(TABLE_MAX_COLUMN_WIDTH * cell.span as f64);
                let end = (col + cell.span).min(column_count);
                if col < end {
                    let have: f64 = natural[col..end].iter().sum();
                    let mut deficit = (need - have).max(0.0);
                    while deficit > 0.001 {
                        let mut slots = 0usize;
                        for width in &natural[col..end] {
                            if *width < TABLE_MAX_COLUMN_WIDTH - 0.001 {
                                slots += 1;
                            }
                        }
                        if slots == 0 {
                            break;
                        }
                        let share = deficit / slots as f64;
                        for width in &mut natural[col..end] {
                            if *width < TABLE_MAX_COLUMN_WIDTH - 0.001 {
                                let add = share.min(TABLE_MAX_COLUMN_WIDTH - *width);
                                *width += add;
                                deficit -= add;
                            }
                        }
                    }
                }
            }
            col += cell.span;
        }
    }

    let natural_total: f64 = natural.iter().sum();
    let allocation_target = match explicit_target {
        Some(target) => target,
        None => natural_total.max(title_natural_width.ceil()),
    };
    let mut columns = if (allocation_target - natural_total).abs() < 0.001 {
        natural.clone()
    } else {
        distribute_columns(&natural, &minimums, allocation_target)
    };
    for (index, col) in columns.iter_mut().enumerate() {
        *col = round2((*col).max(minimums[index]));
    }
    let table_width = round2(columns.iter().sum());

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
            let (_, cell_height) = measure_cell(text_system, cell, Some(wrapped_width));
            height = height.max(cell_height + TABLE_CELL_PADDING_Y);
            col += cell.span;
        }
        row_heights.push(round2(height.max(1.0)));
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
        if props
            .get(&PropName::Weight)
            .and_then(parse_weight)
            .is_none()
        {
            style.weight = 700;
        }
        style
    });
    (title, style)
}

fn title_only_plan(
    title_value: Option<String>,
    title_style: Option<TextStyle>,
    title_natural_width: f64,
    target: Option<f64>,
    text_system: &mut TextSystem,
) -> TablePlan {
    let table_width = target.unwrap_or_else(|| title_natural_width.ceil());
    match (title_value, title_style) {
        (Some(title), Some(style)) if table_width > 0.0 => {
            let shaped =
                text_system.shape(&title, &style, Some(table_width), WrapMode::WordOrGlyph);
            let title_height = shaped.height + 2.0 * HEADER_VERTICAL_PADDING;
            TablePlan {
                width: table_width,
                height: title_height,
                title_height,
                title: Some((title, style, shaped)),
                rows: Vec::new(),
            }
        }
        _ => {
            let width = target.unwrap_or(0.0);
            TablePlan {
                width,
                height: 0.0,
                title_height: 0.0,
                title: None,
                rows: Vec::new(),
            }
        }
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

pub(crate) fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

/// Convert shaped lines to output lines with a role.
pub(crate) fn to_output_lines(
    lines: &[ShapedLine],
    style: &TextStyle,
    role: crate::LineRole,
) -> Vec<crate::LaidOutLine> {
    lines
        .iter()
        .map(|line| crate::LaidOutLine {
            text: line.text.clone(),
            rect: Rect::new(line.x, line.y, line.width, line.height),
            baseline: line.baseline,
            font_size: style.font_size,
            line_height: style.line_height,
            weight: style.weight,
            family: style.family,
            role,
        })
        .collect()
}
