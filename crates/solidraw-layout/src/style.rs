//! Prop parsing, defaults and shared layout constants.

use solidraw_core::{Align, FontFamily, Justify, Length, PropName, PropValue, Props, Shape};
use taffy::{
    AlignItems, JustifyContent,
    style::{Dimension, LengthPercentage},
    style_helpers::{FromLength, FromPercent, TaffyAuto},
};

/// Default body font size (`<text>`, `<box>` labels, table cells, notes).
pub const DEFAULT_FONT_SIZE: f64 = 14.0;
/// Line height multiplier for every bundled font.
pub const LINE_HEIGHT_SCALE: f64 = 1.4;
/// Default padding for `<frame>` and `<note>`.
pub const DEFAULT_CONTAINER_PADDING: f64 = 12.0;
/// Default padding for `<box>` unless `pad` overrides it.
pub const DEFAULT_BOX_PADDING: f64 = 8.0;
/// Default padding for `<canvas>` and the scene root.
pub const DEFAULT_CANVAS_PADDING: f64 = 0.0;
/// Default title font size for `<frame>`/`<note>`/`<table>` headers.
pub const TITLE_FONT_SIZE: f64 = 14.0;
/// Default distance between neighbours of one `<flow>` rank.
pub const DEFAULT_FLOW_GAP: f64 = 32.0;
/// Default distance between two `<flow>` ranks.
pub const DEFAULT_FLOW_RANK_GAP: f64 = 64.0;
/// Room kept on both sides of an arrow label between two `<flow>` ranks.
pub const FLOW_LABEL_MARGIN: f64 = 16.0;
/// Distance between an anchored `<note>` and its target.
pub const NOTE_ANCHOR_MARGIN: f64 = 16.0;
/// Vertical padding above and below a frame/table title inside its header bar.
pub const HEADER_VERTICAL_PADDING: f64 = 4.0;

/// Legacy-compatible table cell horizontal padding (left + right).
pub const TABLE_CELL_PADDING_X: f64 = 20.0;
/// Legacy-compatible table cell vertical padding (top + bottom).
pub const TABLE_CELL_PADDING_Y: f64 = 12.0;
/// Minimum width of a table column when a declared table width squeezes it.
pub const TABLE_MIN_COLUMN_WIDTH: f64 = 48.0;
/// Soft cap for a naturally sized table column.
pub const TABLE_MAX_COLUMN_WIDTH: f64 = 280.0;

/// Default intrinsic image/svg box width.
pub const DEFAULT_MEDIA_WIDTH: f64 = 160.0;
/// Default intrinsic image/svg box height.
pub const DEFAULT_MEDIA_HEIGHT: f64 = 120.0;

/// Four non-negative edge lengths in CSS order.
#[derive(Copy, Clone, Debug, Default, PartialEq)]
pub struct Edges {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

impl Edges {
    pub const fn all(value: f64) -> Self {
        Self {
            top: value,
            right: value,
            bottom: value,
            left: value,
        }
    }

    pub const fn horizontal(&self) -> f64 {
        self.left + self.right
    }

    pub const fn vertical(&self) -> f64 {
        self.top + self.bottom
    }
}

/// Resolved typography for measuring and shaping text.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextStyle {
    pub font_size: f64,
    pub weight: u16,
    pub line_height: f64,
    pub family: FontFamily,
}

impl Default for TextStyle {
    fn default() -> Self {
        let font_size = DEFAULT_FONT_SIZE;
        Self {
            font_size,
            weight: 400,
            line_height: font_size * LINE_HEIGHT_SCALE,
            family: FontFamily::Sans,
        }
    }
}

impl TextStyle {
    pub fn new(font_size: f64, weight: u16, family: FontFamily) -> Self {
        let font_size = if font_size.is_finite() && font_size > 0.0 {
            font_size
        } else {
            DEFAULT_FONT_SIZE
        };
        Self {
            font_size,
            weight,
            line_height: font_size * LINE_HEIGHT_SCALE,
            family,
        }
    }

    /// Apply any text-related props present on a node, leaving absent props
    /// inherited from `self`.
    pub fn apply_props(&mut self, props: &Props) -> &mut Self {
        if let Some(size) = props.get(&PropName::Size).and_then(parse_font_size) {
            self.font_size = size;
            self.line_height = size * LINE_HEIGHT_SCALE;
        }
        if let Some(weight) = props.get(&PropName::Weight).and_then(parse_weight) {
            self.weight = weight;
        }
        if let Some(family) = props.get(&PropName::Font).and_then(parse_font_family) {
            self.family = family;
        }
        self
    }

    pub fn with_props(mut self, props: &Props) -> Self {
        self.apply_props(props);
        self
    }

    pub fn with_weight(mut self, weight: u16) -> Self {
        self.weight = weight;
        self
    }
}

/// Optional font family selection used by [`TextSystem`](crate::text::TextSystem).
pub fn parse_font_family(value: &PropValue) -> Option<FontFamily> {
    let text = value.as_str()?;
    FontFamily::parse(text)
}

pub fn parse_font_size(value: &PropValue) -> Option<f64> {
    match value {
        PropValue::Number(number) if number.is_finite() && *number > 0.0 => Some(*number),
        PropValue::String(text) => match text.as_str() {
            "s" => Some(12.0),
            "m" => Some(14.0),
            "l" => Some(18.0),
            "xl" => Some(24.0),
            other => other
                .parse::<f64>()
                .ok()
                .filter(|number| number.is_finite() && *number > 0.0),
        },
        _ => None,
    }
}

pub fn parse_weight(value: &PropValue) -> Option<u16> {
    match value {
        PropValue::Number(number) if number.is_finite() => {
            Some(number.round().clamp(1.0, 1000.0) as u16)
        }
        PropValue::String(text) => match text.as_str() {
            "normal" | "regular" => Some(400),
            "medium" => Some(500),
            "bold" => Some(700),
            other => other
                .parse::<f64>()
                .ok()
                .filter(|number| number.is_finite())
                .map(|number| number.round().clamp(1.0, 1000.0) as u16),
        },
        _ => None,
    }
}

/// Parse a `pad` prop with `default` used for an absent or malformed prop.
///
/// `[vertical, horizontal]` follows the legacy two-value shorthand and
/// `[top, right, bottom, left]` follows CSS order.
pub fn parse_padding(props: &Props, default: f64) -> Edges {
    let Some(value) = props.get(&PropName::Pad) else {
        return Edges::all(default.max(0.0));
    };
    match value {
        PropValue::Number(number) if number.is_finite() => Edges::all(number.max(0.0)),
        PropValue::Array(values) => {
            let read = |index: usize| -> f64 {
                values
                    .get(index)
                    .and_then(PropValue::as_f64)
                    .filter(|number| number.is_finite())
                    .map_or(0.0, |number| number.max(0.0))
            };
            match values.len() {
                2 => {
                    let vertical = read(0);
                    let horizontal = read(1);
                    Edges {
                        top: vertical,
                        right: horizontal,
                        bottom: vertical,
                        left: horizontal,
                    }
                }
                4 => Edges {
                    top: read(0),
                    right: read(1),
                    bottom: read(2),
                    left: read(3),
                },
                _ => Edges::all(default.max(0.0)),
            }
        }
        _ => Edges::all(default.max(0.0)),
    }
}

pub fn parse_gap(props: &Props) -> f64 {
    match props.get(&PropName::Gap) {
        Some(PropValue::Number(number)) if number.is_finite() => number.max(0.0),
        Some(PropValue::String(text)) => text
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|number| number.is_finite())
            .map_or(0.0, |number| number.max(0.0)),
        _ => 0.0,
    }
}

pub fn parse_wrap(props: &Props) -> bool {
    match props.get(&PropName::Wrap) {
        Some(PropValue::Bool(value)) => *value,
        Some(PropValue::String(text)) => matches!(text.as_str(), "true" | "wrap" | "1"),
        Some(PropValue::Number(number)) => *number != 0.0,
        _ => false,
    }
}

pub fn parse_align(props: &Props, default: Align) -> Align {
    props
        .get(&PropName::Align)
        .and_then(PropValue::as_str)
        .and_then(Align::parse)
        .unwrap_or(default)
}

pub fn parse_justify(props: &Props, default: Justify) -> Justify {
    props
        .get(&PropName::Justify)
        .and_then(PropValue::as_str)
        .and_then(Justify::parse)
        .unwrap_or(default)
}

pub fn parse_length(props: &Props, name: &PropName) -> Option<Length> {
    props.get(name).and_then(Length::from_value)
}

/// Read `w` or `h`, clamping fixed pixel values at zero.
pub fn parse_size_length(props: &Props, name: &PropName) -> Option<Length> {
    parse_length(props, name).map(|length| match length {
        Length::Px(value) => Length::Px(value.max(0.0)),
        Length::Percent(value) => Length::Percent(value.max(0.0)),
        other => other,
    })
}

/// Whether a prop is an explicit, non-hug length.
pub fn has_explicit_size(props: &Props, name: &PropName) -> bool {
    matches!(
        parse_size_length(props, name),
        Some(Length::Px(_) | Length::Percent(_) | Length::Fill)
    )
}

pub fn parse_title(props: &Props) -> Option<String> {
    props
        .get(&PropName::Title)
        .and_then(PropValue::as_str)
        .filter(|title| !title.is_empty())
        .map(str::to_owned)
}

pub fn parse_shape(props: &Props) -> Shape {
    props
        .get(&PropName::Shape)
        .and_then(PropValue::as_str)
        .and_then(Shape::parse)
        .unwrap_or(Shape::Rect)
}

pub fn parse_radius(props: &Props) -> f64 {
    props
        .get(&PropName::Radius)
        .and_then(PropValue::as_f64)
        .filter(|value| value.is_finite())
        .map_or(0.0, |value| value.max(0.0))
}

pub fn parse_px_prop(props: &Props, name: &PropName) -> Option<f64> {
    match props.get(name)? {
        PropValue::Number(number) if number.is_finite() => Some(*number),
        PropValue::String(text) => text
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|number| number.is_finite()),
        _ => None,
    }
}

pub fn parse_col_span(props: &Props) -> usize {
    parse_px_prop(props, &PropName::ColSpan)
        .filter(|value| *value >= 1.0)
        .map_or(1usize, |value| value.round().clamp(1.0, 1000.0) as usize)
}

/// One parsed entry of a `<grid cols={…}>` prop.
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum GridColumnSpec {
    Fixed(f64),
    Auto,
    Fr(f64),
}

pub fn parse_grid_columns(props: &Props) -> Vec<GridColumnSpec> {
    match props.get(&PropName::Cols) {
        Some(PropValue::Number(number)) if number.is_finite() => {
            let count = number.round().clamp(1.0, 128.0) as usize;
            vec![GridColumnSpec::Fr(1.0); count]
        }
        Some(PropValue::Array(values)) => {
            let specs: Vec<GridColumnSpec> =
                values.iter().filter_map(parse_grid_column_spec).collect();
            if specs.is_empty() {
                vec![GridColumnSpec::Fr(1.0)]
            } else {
                specs
            }
        }
        Some(PropValue::String(text)) => parse_grid_column_spec(&PropValue::String(text.clone()))
            .map_or_else(|| vec![GridColumnSpec::Fr(1.0)], |spec| vec![spec]),
        _ => vec![GridColumnSpec::Fr(1.0)],
    }
}

fn parse_grid_column_spec(value: &PropValue) -> Option<GridColumnSpec> {
    match value {
        PropValue::Number(number) if number.is_finite() => {
            if *number > 0.0 {
                Some(GridColumnSpec::Fixed(*number))
            } else {
                None
            }
        }
        PropValue::String(text) => {
            let text = text.trim();
            if text == "auto" {
                return Some(GridColumnSpec::Auto);
            }
            if let Some(parts) = text.strip_suffix("fr")
                && let Ok(value) = parts.trim().parse::<f64>()
                && value.is_finite()
                && value > 0.0
            {
                return Some(GridColumnSpec::Fr(value));
            }
            if let Ok(value) = text.parse::<f64>()
                && value.is_finite()
                && value > 0.0
            {
                return Some(GridColumnSpec::Fixed(value));
            }
            None
        }
        _ => None,
    }
}

// --- taffy conversions -----------------------------------------------------

pub fn dimension_from_length(length: Option<Length>) -> Dimension {
    match length {
        Some(Length::Px(value)) => Dimension::from_length(value.max(0.0)),
        Some(Length::Percent(value)) => Dimension::from_percent((value / 100.0).max(0.0)),
        Some(Length::Fill) => Dimension::from_percent(1.0),
        Some(Length::Hug) | None => Dimension::AUTO,
    }
}

pub fn padding_rect(edges: Edges) -> taffy::geometry::Rect<LengthPercentage> {
    taffy::geometry::Rect {
        left: LengthPercentage::from_length(edges.left),
        right: LengthPercentage::from_length(edges.right),
        top: LengthPercentage::from_length(edges.top),
        bottom: LengthPercentage::from_length(edges.bottom),
    }
}

pub fn align_items(align: Align) -> AlignItems {
    match align {
        Align::Start => AlignItems::FLEX_START,
        Align::Center => AlignItems::CENTER,
        Align::End => AlignItems::FLEX_END,
        Align::Stretch => AlignItems::STRETCH,
        Align::Baseline => AlignItems::BASELINE,
    }
}

pub fn justify_content(justify: Justify) -> JustifyContent {
    match justify {
        Justify::Start => JustifyContent::FLEX_START,
        Justify::Center => JustifyContent::CENTER,
        Justify::End => JustifyContent::FLEX_END,
        Justify::Between => JustifyContent::SPACE_BETWEEN,
        Justify::Around => JustifyContent::SPACE_AROUND,
        Justify::Evenly => JustifyContent::SPACE_EVENLY,
    }
}
