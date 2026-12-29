//! CLI error types and exit-code mapping.

use anyhow::Error;

/// A failure while running a CLI command.
#[derive(Debug)]
pub enum AppError {
    /// Bad arguments or selection; exits with code 2.
    Usage(String),
    /// Operational, load, layout, export, or scaffold failure; exits with code 1.
    Runtime(Error),
}

impl AppError {
    pub fn usage(message: impl Into<String>) -> Self {
        Self::Usage(message.into())
    }

    pub fn runtime(error: impl Into<Error>) -> Self {
        Self::Runtime(error.into())
    }
}

impl From<Error> for AppError {
    fn from(error: Error) -> Self {
        Self::Runtime(error)
    }
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        Self::Runtime(error.into())
    }
}

pub type AppResult<T> = Result<T, AppError>;
