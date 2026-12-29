//! `solidraw open`: clean stub ahead of the Rune desktop viewer task.

use crate::{cli::OpenArgs, error::AppResult};

pub fn run_open(_args: &OpenArgs) -> AppResult<i32> {
    eprintln!(
        "solidraw: desktop viewer coming in next task (the Rune desktop canvas is not part of this build)"
    );
    Ok(1)
}
