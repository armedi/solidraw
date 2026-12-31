//! Column-first table model parsing, cell placement and metadata helpers.
//!
//! Actual geometry is solved by Taffy Grid in [`crate::layout`]; this module
//! only interprets `<table columns>` / `<tr>` authoring props into a compact
//! grid model shared by layout, diagnostics and renderers.

use solidraw_core::{
    Align, ElementKind, FontFamily, NodeId, PropName, PropValue, Props, Rect, SceneGraph,
    TableBorders,
};

use crate::result::{
    TableCellLayout, TableColumnLayout, TableLayout, TableRowKind, TableRowLayout,
};
use crate::style::{TextStyle, parse_font_family, parse_px_prop, parse_weight};
use crate::text::ShapedLine;

/// One parsed column definition from the `<table columns>` prop.
#[derive(Clone, Debug)]
pub(crate) struct ColumnModel {
    pub label: Option<String>,
    pub width: ColumnWidth,
    pub width_explicit: bool,
    pub align: Option<Align>,
    pub font: Option<FontFamily>,
    pub weight: Option<u16>,
    pub color: Option<String>,
}

/// Track sizing requested by a column definition.
#[derive(Copy, Clone, Debug, PartialEq)]
pub(crate) enum ColumnWidth {
    Px(f64),
    Auto,
    Fr(f64),
}

/// One row in visual table order.
#[derive(Clone, Debug)]
pub(crate) struct RowModel {
    /// `None` for the synthesized header row.
    pub node_id: Option<NodeId>,
    pub kind: TableRowKind,
    pub fill: Option<String>,
    pub striped: bool,
    pub cells: Vec<CellModel>,
}

/// Placement of one authored cell primitive within the table grid.
#[derive(Clone, Debug)]
pub(crate) struct CellModel {
    pub node_id: NodeId,
    pub column: usize,
    pub row: usize,
    pub col_span: usize,
    pub row_span: usize,
}

/// Complete column/row/cell grid model for one table.
#[derive(Clone, Debug)]
pub(crate) struct TableModel {
    pub columns: Vec<ColumnModel>,
    pub rows: Vec<RowModel>,
    pub has_header: bool,
}

/// Parse a boolean table/row prop (`striped`, `footer`, `section`).
pub(crate) fn parse_bool_prop(props: &Props, name: &PropName) -> bool {
    match props.get(name) {
        Some(PropValue::Bool(value)) => *value,
        Some(PropValue::String(text)) => matches!(text.as_str(), "true" | "1" | "yes"),
        Some(PropValue::Number(number)) => *number != 0.0,
        _ => false,
    }
}

/// Resolve the table divider mode (`rows` by default).
pub(crate) fn parse_table_borders(props: &Props) -> TableBorders {
    props
        .get(&PropName::Borders)
        .and_then(PropValue::as_str)
        .and_then(TableBorders::parse)
        .unwrap_or(TableBorders::Rows)
}

pub(crate) fn parse_row_span(props: &Props) -> usize {
    parse_px_prop(props, &PropName::RowSpan)
        .filter(|value| *value >= 1.0)
        .map_or(1usize, |value| value.round().clamp(1.0, 1000.0) as usize)
}

fn parse_col_span(props: &Props) -> usize {
    parse_px_prop(props, &PropName::ColSpan)
        .filter(|value| *value >= 1.0)
        .map_or(1usize, |value| value.round().clamp(1.0, 1000.0) as usize)
}

fn parse_column_width(value: &PropValue) -> ColumnWidth {
    match value {
        PropValue::Number(number) if number.is_finite() => ColumnWidth::Px(number.max(0.0)),
        PropValue::String(text) => {
            let text = text.trim();
            if text == "auto" {
                return ColumnWidth::Auto;
            }
            if let Some(parts) = text.strip_suffix("fr")
                && let Ok(value) = parts.trim().parse::<f64>()
                && value.is_finite()
                && value > 0.0
            {
                return ColumnWidth::Fr(value);
            }
            if let Ok(value) = text.parse::<f64>()
                && value.is_finite()
            {
                return ColumnWidth::Px(value.max(0.0));
            }
            ColumnWidth::Auto
        }
        _ => ColumnWidth::Auto,
    }
}

fn parse_columns(props: &Props) -> Vec<ColumnModel> {
    let Some(PropValue::Array(values)) = props.get(&PropName::Columns) else {
        return Vec::new();
    };
    values
        .iter()
        .filter_map(|value| {
            let object = value.as_object()?;
            let label = object
                .get("label")
                .and_then(PropValue::as_str)
                .map(str::to_owned);
            let width_explicit = object.contains_key("w");
            let width = object
                .get("w")
                .map_or(ColumnWidth::Auto, parse_column_width);
            let align = object
                .get("align")
                .and_then(PropValue::as_str)
                .and_then(Align::parse);
            let font = object.get("font").and_then(parse_font_family);
            let weight = object.get("weight").and_then(parse_weight);
            let color = object
                .get("color")
                .and_then(PropValue::as_str)
                .map(str::to_owned);
            Some(ColumnModel {
                label,
                width,
                width_explicit,
                align,
                font,
                weight,
                color,
            })
        })
        .collect()
}

struct RawRow {
    node_id: NodeId,
    kind: TableRowKind,
    fill: Option<String>,
    cells: Vec<(NodeId, usize, usize)>,
}

fn raw_rows(
    graph: &SceneGraph,
    table_id: NodeId,
    is_out_of_flow: &dyn Fn(NodeId) -> bool,
) -> Vec<RawRow> {
    let Some(table) = graph.node(table_id) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for child_id in table.children().iter().copied() {
        if is_out_of_flow(child_id) {
            continue;
        }
        let Some(row) = graph.node(child_id) else {
            continue;
        };
        if row.kind() != ElementKind::Tr {
            continue;
        }
        let props = row.props();
        let section = parse_bool_prop(props, &PropName::Section);
        let footer = parse_bool_prop(props, &PropName::Footer);
        let kind = if section {
            TableRowKind::Section
        } else if footer {
            TableRowKind::Footer
        } else {
            TableRowKind::Body
        };
        let fill = props
            .get(&PropName::Fill)
            .and_then(PropValue::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let cells = row
            .children()
            .iter()
            .copied()
            .filter_map(|cell_id| {
                if is_out_of_flow(cell_id) {
                    return None;
                }
                let cell = graph.node(cell_id)?;
                if cell.kind() == ElementKind::TextNode {
                    return None;
                }
                Some((
                    cell_id,
                    parse_col_span(cell.props()),
                    parse_row_span(cell.props()),
                ))
            })
            .collect();
        rows.push(RawRow {
            node_id: child_id,
            kind,
            fill,
            cells,
        });
    }
    rows
}

fn span_is_free(
    occupied: &[Vec<bool>],
    row_start: usize,
    row_end: usize,
    column: usize,
    span: usize,
) -> bool {
    occupied[row_start..row_end]
        .iter()
        .all(|row| row[column..column + span].iter().all(|slot| !slot))
}

fn find_free_span(
    occupied: &[Vec<bool>],
    row_start: usize,
    row_end: usize,
    column_count: usize,
    cursor: usize,
    span: usize,
) -> Option<(usize, usize)> {
    let max_span = span.min(column_count).max(1);
    for try_span in (1..=max_span).rev() {
        let limit = column_count - try_span;
        let start = cursor.min(limit);
        for column in start..=limit {
            if span_is_free(occupied, row_start, row_end, column, try_span) {
                return Some((column, try_span));
            }
        }
    }
    None
}

fn occupy_slot(
    occupied: &mut [Vec<bool>],
    row_start: usize,
    row_end: usize,
    column: usize,
    span: usize,
) {
    for row in &mut occupied[row_start..row_end] {
        row[column..column + span].fill(true);
    }
}

/// Parse and place a table's full grid model from the scene graph.
pub(crate) fn table_model(
    graph: &SceneGraph,
    table_id: NodeId,
    is_out_of_flow: &dyn Fn(NodeId) -> bool,
) -> TableModel {
    let Some(table) = graph.node(table_id) else {
        return TableModel {
            columns: Vec::new(),
            rows: Vec::new(),
            has_header: false,
        };
    };
    let mut columns = parse_columns(table.props());
    let has_header = columns.iter().any(|column| column.label.is_some());
    let raw = raw_rows(graph, table_id, is_out_of_flow);
    let needed_columns = raw
        .iter()
        .map(|row| {
            if row.kind == TableRowKind::Section && row.cells.len() <= 1 {
                row.cells.len()
            } else {
                row.cells.iter().map(|(_, span, _)| *span).sum::<usize>()
            }
        })
        .max()
        .unwrap_or(0)
        .max(1);
    while columns.len() < needed_columns {
        columns.push(ColumnModel {
            label: None,
            width: ColumnWidth::Auto,
            width_explicit: false,
            align: None,
            font: None,
            weight: None,
            color: None,
        });
    }
    let column_count = columns.len();
    let total_rows = raw.len() + usize::from(has_header);
    let striped_enabled = parse_bool_prop(table.props(), &PropName::Striped);

    let section_rows: Vec<usize> = raw
        .iter()
        .enumerate()
        .filter(|(_, row)| row.kind == TableRowKind::Section)
        .map(|(index, _)| index + usize::from(has_header))
        .collect();

    let mut rows = Vec::with_capacity(total_rows);
    let mut occupied = vec![vec![false; column_count]; total_rows];
    if has_header {
        rows.push(RowModel {
            node_id: None,
            kind: TableRowKind::Header,
            fill: None,
            striped: false,
            cells: Vec::new(),
        });
        occupied[0].fill(true);
    }

    let mut body_index = 0usize;
    for (raw_index, raw_row) in raw.into_iter().enumerate() {
        let row_index = raw_index + usize::from(has_header);
        let mut row = RowModel {
            node_id: Some(raw_row.node_id),
            kind: raw_row.kind,
            fill: raw_row.fill,
            striped: false,
            cells: Vec::new(),
        };

        if row.kind == TableRowKind::Section {
            body_index = 0;
            let mut cells = raw_row.cells;
            if cells.len() == 1 {
                let (node_id, _, _) = cells.remove(0);
                row.cells.push(CellModel {
                    node_id,
                    column: 0,
                    row: row_index,
                    col_span: column_count,
                    row_span: 1,
                });
            } else {
                let mut cursor = 0usize;
                for (node_id, col_span, _) in cells {
                    let Some((column, span)) = find_free_span(
                        &occupied,
                        row_index,
                        row_index + 1,
                        column_count,
                        cursor,
                        col_span.min(column_count).max(1),
                    ) else {
                        continue;
                    };
                    occupy_slot(&mut occupied, row_index, row_index + 1, column, span);
                    row.cells.push(CellModel {
                        node_id,
                        column,
                        row: row_index,
                        col_span: span,
                        row_span: 1,
                    });
                    cursor = (column + span).min(column_count);
                }
            }
            occupied[row_index].fill(true);
            rows.push(row);
            continue;
        }

        let mut cursor = 0usize;
        for (node_id, raw_col_span, raw_row_span) in raw_row.cells {
            let span = raw_col_span.min(column_count).max(1);
            let next_section = section_rows
                .iter()
                .copied()
                .filter(|section| *section > row_index)
                .min()
                .unwrap_or(total_rows);
            let max_row_span = next_section.saturating_sub(row_index).max(1);
            let row_span = raw_row_span.min(max_row_span).max(1);
            let end_row = (row_index + row_span).min(total_rows);
            let row_span = end_row - row_index;

            let Some((column, placed_span)) =
                find_free_span(&occupied, row_index, end_row, column_count, cursor, span)
            else {
                continue;
            };
            occupy_slot(&mut occupied, row_index, end_row, column, placed_span);
            row.cells.push(CellModel {
                node_id,
                column,
                row: row_index,
                col_span: placed_span,
                row_span,
            });
            cursor = (column + placed_span).min(column_count);
        }

        if row.kind == TableRowKind::Body {
            row.striped = striped_enabled && body_index % 2 == 1;
            body_index += 1;
        }
        rows.push(row);
    }

    TableModel {
        columns,
        rows,
        has_header,
    }
}

/// Build public structured table metadata from solved row/column geometry.
pub(crate) fn table_layout(
    model: &TableModel,
    borders: TableBorders,
    striped: bool,
    column_rects: &[Rect],
    row_rects: &[Rect],
) -> TableLayout {
    let mut columns = Vec::with_capacity(model.columns.len());
    for (index, column) in model.columns.iter().enumerate() {
        let rect = column_rects.get(index).copied().unwrap_or_default();
        columns.push(TableColumnLayout {
            x: rect.x,
            w: rect.w,
            color: column.color.clone(),
            align: column.align,
        });
    }

    let mut rows = Vec::with_capacity(model.rows.len());
    for (row_index, row) in model.rows.iter().enumerate() {
        let rect = row_rects.get(row_index).copied().unwrap_or_default();
        let cells = row
            .cells
            .iter()
            .map(|cell| TableCellLayout {
                node_id: cell.node_id,
                column: cell.column,
                row: row_index,
                col_span: cell.col_span,
                row_span: cell.row_span,
            })
            .collect();
        rows.push(TableRowLayout {
            node_id: row.node_id,
            rect,
            kind: row.kind,
            fill: row.fill.clone(),
            striped: row.striped,
            cells,
        });
    }

    TableLayout {
        columns,
        rows,
        striped,
        borders,
    }
}

/// Align each line within the widest one; the block itself is placed separately.
pub(crate) fn align_lines(lines: &mut [ShapedLine], align: Align) {
    let widest = lines.iter().map(|line| line.width).fold(0.0_f64, f64::max);
    for line in lines {
        line.x += align_offset(align, widest, line.width);
    }
}

/// Horizontal offset for a block of width `shaped_width` inside `content_width`.
pub(crate) fn align_offset(align: Align, content_width: f64, shaped_width: f64) -> f64 {
    match align {
        Align::Center => (content_width - shaped_width).max(0.0) / 2.0,
        Align::End => (content_width - shaped_width).max(0.0),
        Align::Start | Align::Stretch | Align::Baseline => 0.0,
    }
}

pub(crate) fn apply_column_style(style: &mut TextStyle, column: &ColumnModel) {
    if let Some(font) = column.font {
        style.family = font;
    }
    if let Some(weight) = column.weight {
        style.weight = weight;
    }
}

pub(crate) fn header_style(base: TextStyle, column: &ColumnModel) -> TextStyle {
    let mut style = base;
    apply_column_style(&mut style, column);
    if column.weight.is_none() {
        style.weight = 700;
    }
    style
}

pub(crate) fn cell_style(base: TextStyle, column: &ColumnModel, footer: bool) -> TextStyle {
    let mut style = base;
    if footer {
        style.weight = 700;
    }
    apply_column_style(&mut style, column);
    style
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
