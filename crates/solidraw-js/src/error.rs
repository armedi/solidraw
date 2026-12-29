//! Errors produced by the embedded JavaScript runtime.

use solidraw_core::SceneError;
use solidraw_tsx::TsxError;
use thiserror::Error;

/// Error returned by [`crate::JsEngine`] operations.
#[derive(Debug, Error)]
pub enum JsError {
    /// TSX transform or module graph resolution failed.
    #[error(transparent)]
    Tsx(#[from] TsxError),

    /// A scene graph mutation was rejected.
    #[error(transparent)]
    Scene(#[from] SceneError),

    /// JavaScript threw an error (or the runtime failed).
    #[error("JavaScript error: {message}")]
    Js {
        /// Exception message.
        message: String,
        /// Optional JavaScript stack trace.
        stack: Option<String>,
    },

    /// An operation that needs a loaded scene was called too early.
    #[error("no scene is loaded")]
    NoScene,

    /// A scene module did not provide an intrinsic element tag.
    #[error("unknown intrinsic element tag `{0}`")]
    UnknownKind(String),

    /// A generated source location could not be parsed.
    #[error("invalid source location `{0}`")]
    InvalidSourceLoc(String),

    /// The scene module graph is missing the built-in runtime module.
    #[error("scene module graph does not reference the built-in `{0}` runtime")]
    MissingRuntime(String),

    /// A reload could not align the fresh scene graph with the prior one.
    #[error("could not align reloaded scene graph: {0}")]
    ReloadAlign(String),

    /// Invalid event payload passed from the host.
    #[error("invalid event payload: {0}")]
    Payload(String),

    /// Filesystem error while locating the project root.
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl JsError {
    pub(crate) fn from_caught(caught: rquickjs::CaughtError<'_>) -> Self {
        match caught {
            rquickjs::CaughtError::Exception(exception) => JsError::Js {
                message: exception.message().unwrap_or_else(|| "Error".to_owned()),
                stack: exception.stack(),
            },
            rquickjs::CaughtError::Value(value) => JsError::Js {
                message: format!("{value:?}"),
                stack: None,
            },
            rquickjs::CaughtError::Error(error) => JsError::Js {
                message: error.to_string(),
                stack: None,
            },
        }
    }
}
