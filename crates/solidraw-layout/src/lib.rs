//! Deterministic, headless layout engine for SoliDraw v2 scene graphs.
//!
//! The crate is deliberately free of Rune, JavaScript engines, GPU and
//! windowing dependencies. It consumes [`solidraw_core::SceneGraph`] and emits
//! pixel bounding boxes, wrapped text lines and routed arrows. [`diagnose`]
//! reports authoring problems in a solved scene for `solidraw check`.

mod arrows;
mod chrome;
mod diagnostics;
mod layout;
mod notes;
mod references;
mod result;
mod route;
mod style;
mod table;
mod text;
mod turn;

use thiserror::Error;

pub use chrome::{TableChrome, TablePaint, header_line_color, table_chrome};
pub use diagnostics::{DiagnosticCode, LayoutDiagnostic, LayoutDiagnostics, Severity, diagnose};
pub use layout::{LayoutEngine, layout};
pub use result::{
    ComputedLayout, LaidOutLine, LayoutResult, LineRole, ResolvedShape, RoutedArrow,
    TableCellLayout, TableColumnLayout, TableLayout, TableRowKind, TableRowLayout,
};
pub use style::{
    DEFAULT_BOX_PADDING, DEFAULT_CANVAS_PADDING, DEFAULT_CONTAINER_PADDING, DEFAULT_FONT_SIZE,
    DEFAULT_MEDIA_HEIGHT, DEFAULT_MEDIA_WIDTH, HEADER_VERTICAL_PADDING, LINE_HEIGHT_SCALE,
    NOTE_ANCHOR_MARGIN, TABLE_CELL_PADDING_X, TABLE_CELL_PADDING_Y, TITLE_FONT_SIZE, TextStyle,
};
pub use text::{
    FONT_MONO_BOLD, FONT_MONO_REGULAR, FONT_SANS_BOLD, FONT_SANS_REGULAR, TextSystem, WrapMode,
    bundled_fonts,
};
pub use turn::Turn;

/// Errors returned by layout solving.
#[derive(Debug, Error)]
pub enum LayoutError {
    #[error("unknown scene node {0}")]
    UnknownNode(solidraw_core::NodeId),
    #[error("taffy layout error: {0}")]
    Taffy(#[from] taffy::TaffyError),
}
