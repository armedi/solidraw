//! Element kinds for the v2 lowercase intrinsic JSX schema.

use std::fmt;

use serde::{Deserialize, Serialize};

/// Handle for a node inside a [`SceneGraph`](crate::SceneGraph).
///
/// Node ids are never reused by a graph. `0` is always the root node.
#[derive(Copy, Clone, Eq, PartialEq, Ord, PartialOrd, Hash, Debug, Serialize, Deserialize)]
#[serde(transparent)]
pub struct NodeId(pub u32);

impl NodeId {
    /// The graph root. It is created with every [`SceneGraph`](crate::SceneGraph).
    pub const ROOT: NodeId = NodeId(0);

    /// The raw numeric id.
    pub const fn raw(self) -> u32 {
        self.0
    }
}

impl fmt::Display for NodeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "#{}", self.0)
    }
}

/// Every node kind in a v2 scene.
///
/// [`ElementKind::INTRINSICS`] contains exactly the lowercase JSX tags.
#[derive(Copy, Clone, Eq, PartialEq, Ord, PartialOrd, Hash, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ElementKind {
    #[serde(rename = "#root")]
    Root,
    #[serde(rename = "#text")]
    TextNode,
    Row,
    Col,
    Grid,
    Frame,
    Canvas,
    Box,
    Text,
    Arrow,
    Table,
    Thead,
    Tbody,
    Tr,
    Th,
    Td,
    Note,
    Svg,
    Image,
}

impl ElementKind {
    /// All lowercase intrinsic tags, in declaration order.
    pub const INTRINSICS: &'static [ElementKind] = &[
        ElementKind::Row,
        ElementKind::Col,
        ElementKind::Grid,
        ElementKind::Frame,
        ElementKind::Canvas,
        ElementKind::Box,
        ElementKind::Text,
        ElementKind::Arrow,
        ElementKind::Table,
        ElementKind::Thead,
        ElementKind::Tbody,
        ElementKind::Tr,
        ElementKind::Th,
        ElementKind::Td,
        ElementKind::Note,
        ElementKind::Svg,
        ElementKind::Image,
    ];

    /// All layout containers (`row`, `col`, `grid`, `frame`, `canvas`).
    pub const LAYOUT_CONTAINERS: &'static [ElementKind] = &[
        ElementKind::Row,
        ElementKind::Col,
        ElementKind::Grid,
        ElementKind::Frame,
        ElementKind::Canvas,
    ];

    /// Parse a lowercase intrinsic tag. Internal kinds (`#root`, `#text`) and
    /// non-lowercase spellings are rejected.
    pub fn from_tag(tag: &str) -> Option<Self> {
        match tag {
            "row" => Some(ElementKind::Row),
            "col" => Some(ElementKind::Col),
            "grid" => Some(ElementKind::Grid),
            "frame" => Some(ElementKind::Frame),
            "canvas" => Some(ElementKind::Canvas),
            "box" => Some(ElementKind::Box),
            "text" => Some(ElementKind::Text),
            "arrow" => Some(ElementKind::Arrow),
            "table" => Some(ElementKind::Table),
            "thead" => Some(ElementKind::Thead),
            "tbody" => Some(ElementKind::Tbody),
            "tr" => Some(ElementKind::Tr),
            "th" => Some(ElementKind::Th),
            "td" => Some(ElementKind::Td),
            "note" => Some(ElementKind::Note),
            "svg" => Some(ElementKind::Svg),
            "image" => Some(ElementKind::Image),
            _ => None,
        }
    }

    /// The canonical tag name (`#root` and `#text` for internal nodes).
    pub const fn as_str(self) -> &'static str {
        match self {
            ElementKind::Root => "#root",
            ElementKind::TextNode => "#text",
            ElementKind::Row => "row",
            ElementKind::Col => "col",
            ElementKind::Grid => "grid",
            ElementKind::Frame => "frame",
            ElementKind::Canvas => "canvas",
            ElementKind::Box => "box",
            ElementKind::Text => "text",
            ElementKind::Arrow => "arrow",
            ElementKind::Table => "table",
            ElementKind::Thead => "thead",
            ElementKind::Tbody => "tbody",
            ElementKind::Tr => "tr",
            ElementKind::Th => "th",
            ElementKind::Td => "td",
            ElementKind::Note => "note",
            ElementKind::Svg => "svg",
            ElementKind::Image => "image",
        }
    }

    /// Whether this tag is a layout-only flex/grid container that draws no
    /// surface, border, padding or title.
    pub const fn is_layout_only(self) -> bool {
        matches!(
            self,
            ElementKind::Row | ElementKind::Col | ElementKind::Grid
        )
    }

    /// Whether this tag is one of the layout containers.
    pub const fn is_layout_container(self) -> bool {
        matches!(
            self,
            ElementKind::Row
                | ElementKind::Col
                | ElementKind::Grid
                | ElementKind::Frame
                | ElementKind::Canvas
        )
    }

    /// Whether this is one of the lowercase intrinsic JSX tags.
    pub const fn is_intrinsic(self) -> bool {
        !matches!(self, ElementKind::Root | ElementKind::TextNode)
    }
}

impl fmt::Display for ElementKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::str::FromStr for ElementKind {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        ElementKind::from_tag(value).ok_or_else(|| format!("unknown intrinsic tag `{value}`"))
    }
}
