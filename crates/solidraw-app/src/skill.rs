//! `solidraw skill`: print the embedded agent manual.

use std::io::{self, Write};

use crate::error::{AppError, AppResult};

pub const SKILL: &str = include_str!("../../../skills/solidraw/SKILL.md");

pub fn run_skill() -> AppResult<i32> {
    let mut stdout = io::stdout().lock();
    match stdout.write_all(SKILL.as_bytes()) {
        Ok(()) => Ok(0),
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(0),
        Err(error) => Err(AppError::runtime(anyhow::anyhow!(
            "cannot write skill manual: {error}"
        ))),
    }
}
