//! Direct deterministic SVG emitter and headless CPU PNG rasterizer for
//! SoliDraw v2 scenes.
//!
//! The crate consumes a solved [`solidraw_core::SceneGraph`] and
//! [`solidraw_layout::LayoutResult`] and renders every v2 primitive to crisp
//! vector SVG or antialiased PNG pixels without a GPU, browser, or Rune
//! dependency.

pub mod mermaid;
mod png;
mod svg;

use std::borrow::Borrow;

use solidraw_core::{SceneGraph, Theme};
use solidraw_layout::LayoutResult;
use thiserror::Error;

pub use mermaid::{
    MermaidPart, MermaidPartKind, extract_mermaid_parts, inline_mermaid_css, inline_mermaid_svg,
};
pub use png::PngExport;
/// Compatibility aliases for the PNG result type.
pub type PngImage = PngExport;
/// Compatibility alias for the PNG result type.
pub type PngOutput = PngExport;
/// Compatibility alias for the PNG result type.
pub type RenderedImage = PngExport;

/// Options controlling one SVG or PNG export.
#[derive(Clone, Debug, PartialEq)]
pub struct ExportOptions {
    /// Public `id` of the element to export, or `None` for the full page.
    pub element_id: Option<String>,
    /// Content padding in logical pixels around the export bounds.
    ///
    /// A lone selected `<frame>` clips to its exact bounds and ignores padding.
    pub padding: f32,
    /// Theme palette used for Canvas, surface, borders, text, and palettes.
    pub theme: Theme,
    /// Output scale multiplier for PNG pixel dimensions. SVG output stays in
    /// logical scene coordinates and ignores this field.
    pub scale: f32,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            element_id: None,
            padding: 32.0,
            theme: Theme::Light,
            scale: 1.0,
        }
    }
}

impl ExportOptions {
    /// Default options for a full light-theme page export.
    pub fn new() -> Self {
        Self::default()
    }

    /// Select one element by its public `id`.
    pub fn with_element_id(mut self, element_id: impl Into<String>) -> Self {
        self.element_id = Some(element_id.into());
        self
    }

    /// Set the padding in logical pixels.
    pub fn with_padding(mut self, padding: f32) -> Self {
        self.padding = padding;
        self
    }

    /// Set the export theme.
    pub fn with_theme(mut self, theme: Theme) -> Self {
        self.theme = theme;
        self
    }

    /// Set the output scale multiplier.
    pub fn with_scale(mut self, scale: f32) -> Self {
        self.scale = scale;
        self
    }
}

/// Errors returned by SVG and PNG export.
#[derive(Debug, Error)]
pub enum ExportError {
    /// No attached node has the requested public element id.
    #[error("unknown element id `{0}`")]
    UnknownElement(String),
    /// More than one attached node has the requested public element id.
    #[error("element id `{id}` is ambiguous ({count} nodes)")]
    AmbiguousElement { id: String, count: usize },
    /// The selected node has no solved layout geometry.
    #[error("no geometry for {0}")]
    NoGeometry(String),
    /// The scale was non-finite or not strictly positive.
    #[error("export scale must be finite and greater than zero (got {0})")]
    InvalidScale(f32),
    /// The padding was non-finite or negative.
    #[error("export padding must be finite and non-negative (got {0})")]
    InvalidPadding(f32),
    /// The emitted SVG could not be parsed for rasterization.
    #[error("failed to parse SVG: {0}")]
    SvgParse(String),
    /// The rasterizer could not allocate the requested bitmap size.
    #[error("invalid PNG dimensions {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    /// PNG encoding failed.
    #[error("failed to encode PNG: {0}")]
    PngEncode(String),
}

/// Render a solved scene directly to a deterministic SVG document.
pub fn export_svg<O>(
    graph: &SceneGraph,
    layout: &LayoutResult,
    options: O,
) -> Result<String, ExportError>
where
    O: Borrow<ExportOptions>,
{
    svg::render_svg(graph, layout, options.borrow())
}

/// Rasterize a solved scene on the CPU and encode it as an RGBA PNG.
pub fn export_png<O>(
    graph: &SceneGraph,
    layout: &LayoutResult,
    options: O,
) -> Result<PngExport, ExportError>
where
    O: Borrow<ExportOptions>,
{
    png::render_png(graph, layout, options.borrow())
}
