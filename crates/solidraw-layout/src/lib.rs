//! Deterministic, headless layout engine for SoliDraw v2 scene graphs.
//!
//! The crate is deliberately free of Rune, JavaScript engines, GPU and
//! windowing dependencies. It consumes [`solidraw_core::SceneGraph`] and emits
//! pixel bounding boxes, wrapped text lines and intrinsic sizes for every
//! supported intrinsic element.

mod layout;
mod result;
mod style;
mod table;
mod text;

use thiserror::Error;

pub use layout::{LayoutEngine, layout};
pub use result::{ComputedLayout, LaidOutLine, LayoutResult, LineRole, ResolvedShape};
pub use style::{
    DEFAULT_BOX_PADDING, DEFAULT_CANVAS_PADDING, DEFAULT_CONTAINER_PADDING, DEFAULT_FONT_SIZE,
    DEFAULT_MEDIA_HEIGHT, DEFAULT_MEDIA_WIDTH, HEADER_VERTICAL_PADDING, LINE_HEIGHT_SCALE,
    TABLE_CELL_PADDING_X, TABLE_CELL_PADDING_Y, TABLE_MAX_COLUMN_WIDTH, TABLE_MIN_COLUMN_WIDTH,
    TITLE_FONT_SIZE, TextStyle,
};
pub use text::{
    FONT_MONO_BOLD, FONT_MONO_REGULAR, FONT_SANS_BOLD, FONT_SANS_REGULAR, TextSystem, bundled_fonts,
};

/// Errors returned by layout solving.
#[derive(Debug, Error)]
pub enum LayoutError {
    #[error("unknown scene node {0}")]
    UnknownNode(solidraw_core::NodeId),
    #[error("taffy layout error: {0}")]
    Taffy(#[from] taffy::TaffyError),
}
