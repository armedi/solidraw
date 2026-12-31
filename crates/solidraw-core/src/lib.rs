//! Core data model for SoliDraw v2.
//!
//! This crate is deliberately Rune-free and JS-free: it provides the scene
//! graph, lowercase intrinsic schema, universal scene ops, structural source
//! identity, design tokens, geometry/hit-test helpers, page conventions and
//! bundled JSX declarations shared by every downstream crate.

pub mod diff;
pub mod geometry;
pub mod kind;
pub mod mermaid;
pub mod op;
pub mod page;
pub mod props;
pub mod scene;
pub mod snapshot;
pub mod source;
pub mod theme;
pub mod value;

pub use diff::diff;
pub use geometry::{
    CubicBezier, Path, PathHit, PathSegment, Point, Rect, nearest_on_cubic, nearest_on_polyline,
    nearest_on_segment,
};
pub use kind::{ElementKind, NodeId};
pub use mermaid::MermaidData;
pub use op::SceneOp;
pub use page::{PageEntry, PagesMeta, natural_cmp, order_pages, order_slugs, page_slug};
pub use props::{
    Align, ArrowHead, FontFamily, Justify, Length, OtherProp, PropName, Props, Route, Shape, Side,
    TableBorders,
};
pub use scene::{Node, SceneError, SceneGraph};
pub use snapshot::{SceneSnapshot, prop_str};
pub use source::{InstanceKey, SourceLoc, StructuralKey};
pub use theme::{ColorRole, Palette, Rgba, Swatch, Theme, ThemeTokens};
pub use value::{HandlerRef, PropValue};

/// Bundled TypeScript declarations for the v2 lowercase intrinsic JSX schema.
pub const JSX_DTS: &str = include_str!("../types/jsx.d.ts");

/// Return the bundled `jsx.d.ts` contents.
pub fn jsx_dts() -> &'static str {
    JSX_DTS
}
