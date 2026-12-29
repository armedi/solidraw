//! TSX source locations and structural node identity keys.

use serde::{Deserialize, Serialize};

/// A half-open byte range in a TSX source file.
///
/// `line` is 1-based, `col` is the 0-based UTF-8 byte offset within that line,
/// and `start_byte..end_byte` spans the whole JSX element in the file. `file`
/// is project-relative and uses `/` separators.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SourceLoc {
    pub file: String,
    pub line: u32,
    pub col: u32,
    pub start_byte: u32,
    pub end_byte: u32,
}

impl SourceLoc {
    pub fn new(
        file: impl Into<String>,
        line: u32,
        col: u32,
        start_byte: u32,
        end_byte: u32,
    ) -> Self {
        Self {
            file: file.into(),
            line,
            col,
            start_byte,
            end_byte,
        }
    }

    /// Number of source bytes covered by the element.
    pub fn byte_len(&self) -> u32 {
        self.end_byte.saturating_sub(self.start_byte)
    }
}

/// Disambiguates nodes that share the same source location, such as elements
/// created inside loops or keyed blocks.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum InstanceKey {
    /// Positional disambiguator for repeated expansion.
    Index(u32),
    /// Explicit key when the source uses a keyed list.
    Key(String),
}

/// Identity of a node derived from its AST origin.
///
/// Structural keys are intentionally not globally unique: a reusable component
/// instantiated twice produces the same key twice. Lookups therefore return all
/// matches in document order.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct StructuralKey {
    pub loc: SourceLoc,
    pub instance: Option<InstanceKey>,
}

impl StructuralKey {
    pub fn new(loc: SourceLoc) -> Self {
        Self {
            loc,
            instance: None,
        }
    }

    pub fn with_instance(loc: SourceLoc, instance: InstanceKey) -> Self {
        Self {
            loc,
            instance: Some(instance),
        }
    }

    pub fn file(&self) -> &str {
        &self.loc.file
    }
}
