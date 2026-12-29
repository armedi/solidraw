//! Error types surfaced by the TSX transform and module graph.

use thiserror::Error;

/// Errors produced while transforming TSX, resolving imports, or preparing a graph.
#[derive(Debug, Error)]
pub enum TsxError {
    /// The source could not be parsed or failed semantic checks.
    #[error("failed to parse {file}: {message}")]
    Parse {
        /// Project-relative file name or virtual module id.
        file: String,
        /// Rendered oxc diagnostics.
        message: String,
    },

    /// The source uses JSX in a way the Solid-universal transform does not support.
    #[error("unsupported JSX in {file}: {message}")]
    UnsupportedJsx {
        /// Project-relative file name or virtual module id.
        file: String,
        /// Human-readable reason.
        message: String,
    },

    /// A module specifier could not be resolved.
    #[error("cannot resolve `{specifier}` from {importer}: {message}")]
    Resolve {
        /// The unresolved specifier.
        specifier: String,
        /// The importing file.
        importer: String,
        /// Resolver error text.
        message: String,
    },

    /// A Node.js builtin module was imported and cannot be provided.
    #[error("Node builtin module `{specifier}` imported from {importer} is not available")]
    NodeBuiltin {
        /// Builtin specifier, such as `fs` or `node:fs`.
        specifier: String,
        /// The importing file.
        importer: String,
    },

    /// A CommonJS module uses syntax that cannot be wrapped safely.
    #[error("unsupported CommonJS in {path}: {reason}")]
    UnsupportedCommonJs {
        /// Owning package name, if any.
        package: Option<String>,
        /// File path (project-relative where possible).
        path: String,
        /// Human-readable reason.
        reason: String,
        /// Source location string, when available.
        loc: Option<String>,
    },

    /// A file type is not supported by the graph builder.
    #[error("unsupported file {path}: {message}")]
    UnsupportedFile {
        /// File path or virtual module id.
        path: String,
        /// Human-readable reason.
        message: String,
    },

    /// File-system IO failed.
    #[error("failed to read {path}: {source}")]
    Io {
        /// The path that failed.
        path: String,
        /// Underlying IO error.
        #[source]
        source: std::io::Error,
    },
}

impl TsxError {
    pub(crate) fn parse(file: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Parse {
            file: file.into(),
            message: message.into(),
        }
    }

    pub(crate) fn jsx(file: impl Into<String>, message: impl Into<String>) -> Self {
        Self::UnsupportedJsx {
            file: file.into(),
            message: message.into(),
        }
    }
}
