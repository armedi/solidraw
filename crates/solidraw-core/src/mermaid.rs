//! Resolved Pele Mermaid render data attached to scene nodes.
//!
//! `solidraw-js` runs the embedded Pele renderer and stores the raw result on
//! each [`ElementKind::Mermaid`](crate::ElementKind::Mermaid) node so layout,
//! export and the viewer stay JavaScript-free. Theme-specific CSS variables and
//! author `css` are applied later by the pure-Rust cascade inliner. Render
//! failures are stored separately as [`Node::mermaid_error`](crate::Node::mermaid_error).

use serde::{Deserialize, Serialize};

/// Raw Pele SVG result and intrinsic dimensions for a successful `<mermaid>`
/// render.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MermaidData {
    /// Raw Pele SVG before theme variables and author CSS are inlined.
    #[serde(default)]
    pub svg: String,
    /// Intrinsic SVG width reported by Pele, in logical pixels.
    #[serde(default)]
    pub width: f64,
    /// Intrinsic SVG height reported by Pele, in logical pixels.
    #[serde(default)]
    pub height: f64,
}

impl MermaidData {
    /// Create resolved Mermaid render data.
    pub fn new(svg: impl Into<String>, width: f64, height: f64) -> Self {
        Self {
            svg: svg.into(),
            width,
            height,
        }
    }

    /// Alias for [`MermaidData::new`].
    pub fn rendered(svg: impl Into<String>, width: f64, height: f64) -> Self {
        Self::new(svg, width, height)
    }

    /// Whether this holds a successful render with positive finite dimensions.
    pub fn is_ready(&self) -> bool {
        self.intrinsic_size().is_some()
    }

    /// Intrinsic `(width, height)` when both are positive and finite.
    pub fn intrinsic_size(&self) -> Option<(f64, f64)> {
        (self.width.is_finite() && self.height.is_finite() && self.width > 0.0 && self.height > 0.0)
            .then_some((self.width, self.height))
    }
}
