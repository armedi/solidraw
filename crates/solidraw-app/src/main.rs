//! Standalone SoliDraw v2 command line interface.

mod check;
mod cli;
mod error;
mod export;
mod init;
mod open;
mod project;
mod scene;
mod skill;

use std::process::ExitCode;

use clap::Parser;

use crate::{
    check::run_check,
    cli::{Cli, Command},
    error::{AppError, AppResult},
    export::run_export,
    init::run_init,
    open::run_open,
    skill::run_skill,
};

fn main() -> ExitCode {
    let cli = Cli::parse();
    let result: AppResult<i32> = match &cli.command {
        Command::Check(args) => run_check(args),
        Command::Export(args) => run_export(args),
        Command::Init(args) => run_init(args),
        Command::Skill => run_skill(),
        Command::Open(args) => run_open(args),
    };
    match result {
        Ok(code) => ExitCode::from(code as u8),
        Err(AppError::Usage(message)) => {
            eprintln!("solidraw: {message}");
            ExitCode::from(2)
        }
        Err(AppError::Runtime(error)) => {
            eprintln!("solidraw: {error:#}");
            ExitCode::from(1)
        }
    }
}
