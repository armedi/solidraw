//! Shared table chrome geometry and theme tokens for SVG and viewer parity.

use solidraw_core::{
    ColorRole, NodeId, PropName, PropValue, Rect, Rgba, SceneGraph, TableBorders, Theme,
};

use crate::result::{LayoutResult, TableCellLayout, TableRowKind};

/// One flat filled rectangle used for table backgrounds and dividers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TablePaint {
    pub rect: Rect,
    pub color: Rgba,
}

/// Resolved table chrome shared by every renderer.
#[derive(Clone, Debug, PartialEq)]
pub struct TableChrome {
    /// Flat panel fills in paint order, inside the rounded clip.
    pub fills: Vec<TablePaint>,
    /// Hairline and footer-rule rectangles in paint order.
    pub rules: Vec<TablePaint>,
    /// Rounded outer surface fill.
    pub surface: Rgba,
    /// Rounded outer frame stroke.
    pub frame: Option<Rgba>,
    /// Table title text color.
    pub title_text: Rgba,
    /// Fallback header-label color when a column has no explicit color.
    pub header_text: Rgba,
    /// Table body text color.
    pub body_text: Rgba,
}

fn resolve_prop(
    theme: Theme,
    props: &solidraw_core::Props,
    name: &PropName,
    role: ColorRole,
) -> Option<Rgba> {
    props
        .get(name)
        .and_then(PropValue::as_str)
        .and_then(|value| theme.resolve(value, role))
}

/// Paint fills, rules and token colors for one laid-out table.
pub fn table_chrome(
    graph: &SceneGraph,
    layout: &LayoutResult,
    table_id: NodeId,
    theme: Theme,
) -> Option<TableChrome> {
    let node = graph.node(table_id)?;
    let entry = layout.get(table_id)?;
    let table = layout.table(table_id)?;
    let tokens = theme.tokens();
    let props = node.props();

    let authored_fill = resolve_prop(theme, props, &PropName::Fill, ColorRole::Fill);
    let authored_stroke = resolve_prop(theme, props, &PropName::Stroke, ColorRole::Stroke);
    let authored_color = resolve_prop(theme, props, &PropName::Color, ColorRole::Text);
    let surface = authored_fill.unwrap_or(tokens.surface);
    let thin = authored_stroke.unwrap_or(tokens.border);
    let strong = authored_stroke.unwrap_or(tokens.muted);

    let mut fills = Vec::new();
    let has_title = entry
        .text_lines
        .iter()
        .any(|line| line.role == crate::LineRole::Title);
    if has_title {
        let title_height = (entry.content_rect.y - entry.rect.y).max(0.0);
        if title_height > 0.5 {
            fills.push(TablePaint {
                rect: Rect::new(entry.rect.x, entry.rect.y, entry.rect.w, title_height),
                color: tokens.grid,
            });
        }
    }
    for row in &table.rows {
        let color = row
            .fill
            .as_deref()
            .and_then(|value| theme.resolve(value, ColorRole::Fill))
            .or_else(|| match row.kind {
                TableRowKind::Header => Some(tokens.palette.blue.soft),
                TableRowKind::Section => Some(tokens.grid),
                TableRowKind::Footer | TableRowKind::Body => row.striped.then_some(tokens.canvas),
            });
        if let Some(color) = color
            && row.rect.w > 0.0
            && row.rect.h > 0.0
        {
            fills.push(TablePaint {
                rect: row.rect,
                color,
            });
        }
    }

    let mut rules = Vec::new();
    let column_count = table.columns.len();
    let row_count = table.rows.len();
    let mut owner = vec![vec![None; column_count]; row_count];
    for row in &table.rows {
        for cell in &row.cells {
            mark_owner(&mut owner, cell, column_count, row_count);
        }
    }

    // Vertical grid rules.
    if table.borders == TableBorders::Grid && column_count > 1 {
        for (row_index, row) in table.rows.iter().enumerate() {
            if row.rect.h <= 0.01 {
                continue;
            }
            for column in 0..column_count - 1 {
                let left = owner[row_index][column];
                let right = owner[row_index][column + 1];
                if left == right && left.is_some() {
                    continue;
                }
                let boundary_x = table.columns[column].x + table.columns[column].w;
                rules.push(TablePaint {
                    rect: Rect::new(boundary_x - 0.5, row.rect.y, 1.0, row.rect.h),
                    color: thin,
                });
            }
        }
    }

    // Horizontal row dividers and the stronger footer top rule.
    for row_index in 0..row_count.saturating_sub(1) {
        let upper = &table.rows[row_index];
        let lower = &table.rows[row_index + 1];
        if upper.rect.h <= 0.01 || lower.rect.h <= 0.01 {
            continue;
        }
        let boundary_y = upper.rect.bottom();
        let strong_rule = lower.kind == TableRowKind::Footer
            && (row_index == 0 || table.rows[row_index - 1].kind != TableRowKind::Footer);
        let draw = strong_rule || table.borders != TableBorders::None;
        if !draw || column_count == 0 {
            continue;
        }
        let mut segment_start: Option<(f64, f64)> = None;
        for column in 0..column_count {
            let a = owner[row_index][column];
            let b = owner[row_index + 1][column];
            let differs = a != b || a.is_none() || b.is_none();
            let col = &table.columns[column];
            match (differs, &mut segment_start) {
                (true, Some((_, end))) => *end = col.x + col.w,
                (true, None) => segment_start = Some((col.x, col.x + col.w)),
                (false, Some((start, end))) => {
                    push_horizontal_rule(
                        &mut rules,
                        *start,
                        *end,
                        boundary_y,
                        if strong_rule { strong } else { thin },
                        strong_rule,
                    );
                    segment_start = None;
                }
                (false, None) => {}
            }
        }
        if let Some((start, end)) = segment_start {
            push_horizontal_rule(
                &mut rules,
                start,
                end,
                boundary_y,
                if strong_rule { strong } else { thin },
                strong_rule,
            );
        }
    }

    Some(TableChrome {
        fills,
        rules,
        surface,
        frame: Some(thin),
        title_text: authored_color.unwrap_or(tokens.text),
        header_text: authored_color.unwrap_or(tokens.palette.blue.text),
        body_text: authored_color.unwrap_or(tokens.text),
    })
}

fn push_horizontal_rule(
    rules: &mut Vec<TablePaint>,
    x: f64,
    right: f64,
    boundary_y: f64,
    color: Rgba,
    strong: bool,
) {
    let thickness = if strong { 2.0 } else { 1.0 };
    if right - x <= 0.01 {
        return;
    }
    rules.push(TablePaint {
        rect: Rect::new(x, boundary_y - thickness / 2.0, right - x, thickness),
        color,
    });
}

fn mark_owner(
    owner: &mut [Vec<Option<NodeId>>],
    cell: &TableCellLayout,
    column_count: usize,
    row_count: usize,
) {
    let row_end = (cell.row + cell.row_span).min(row_count);
    let col_end = (cell.column + cell.col_span).min(column_count);
    for row_slots in &mut owner[cell.row..row_end] {
        for slot in &mut row_slots[cell.column..col_end] {
            *slot = Some(cell.node_id);
        }
    }
}

/// Header label color for a line based on the column it falls in.
pub fn header_line_color(
    chrome: &TableChrome,
    table: &crate::TableLayout,
    line: &crate::LaidOutLine,
    theme: Theme,
) -> Rgba {
    let center = line.rect.x + line.rect.w / 2.0;
    table
        .columns
        .iter()
        .find(|column| center >= column.x && center <= column.x + column.w)
        .and_then(|column| {
            column
                .color
                .as_deref()
                .and_then(|value| theme.resolve(value, ColorRole::Text))
        })
        .unwrap_or(chrome.header_text)
}
