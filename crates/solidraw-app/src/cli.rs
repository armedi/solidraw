//! Command line definitions.

use std::path::PathBuf;

use clap::{Parser, Subcommand, ValueEnum};

#[derive(Debug, Parser)]
#[command(
    name = "solidraw",
    version,
    about = "Validate, export and scaffold SoliDraw v2 scenes without a browser",
    after_help = "Run `solidraw skill` for the concise agent manual."
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Evaluate and lay out a scene, reporting structured diagnostics
    Check(CheckArgs),
    /// Render a scene or one public element to SVG or PNG
    Export(ExportArgs),
    /// Scaffold a minimal SoliDraw project
    Init(InitArgs),
    /// Print the concise agent usage manual
    Skill,
    /// Open the desktop viewer (coming in the next task)
    Open(OpenArgs),
}

#[derive(Debug, clap::Args)]
pub struct CheckArgs {
    /// A single .tsx file or a project directory containing pages/
    pub path: Option<PathBuf>,
    /// Check only this page slug
    #[arg(long)]
    pub page: Option<String>,
    /// Print machine-readable JSON diagnostics
    #[arg(long)]
    pub json: bool,
    /// Use the global scratchpad at ~/.solidraw/scratchpad
    #[arg(long, conflicts_with = "path")]
    pub scratch: bool,
}

#[derive(Debug, clap::Args)]
pub struct ExportArgs {
    /// A single .tsx file or a project directory containing pages/
    pub path: Option<PathBuf>,
    /// Export this page slug
    #[arg(long)]
    pub page: Option<String>,
    /// Public element id, optionally qualified as <slug>#<id>
    #[arg(long)]
    pub element: Option<String>,
    /// Output format (defaults to the --out extension, then png)
    #[arg(short, long, value_enum)]
    pub format: Option<FormatArg>,
    /// Output file path; without it a file is written under the temp directory
    #[arg(short, long)]
    pub out: Option<PathBuf>,
    /// Content padding in logical pixels (finite, >= 0)
    #[arg(long, default_value = "32", value_parser = parse_padding)]
    pub padding: f32,
    /// Theme palette
    #[arg(long, value_enum, default_value_t = ThemeArg::Light)]
    pub theme: ThemeArg,
    /// PNG scale multiplier (finite, > 0)
    #[arg(long, default_value = "1", value_parser = parse_scale)]
    pub scale: f32,
    /// Use the global scratchpad at ~/.solidraw/scratchpad
    #[arg(long, conflicts_with = "path")]
    pub scratch: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum FormatArg {
    Png,
    Svg,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum ThemeArg {
    Light,
    Dark,
}

#[derive(Debug, clap::Args)]
pub struct InitArgs {
    /// Target directory (default: .solidraw)
    pub dir: Option<PathBuf>,
    /// Target the global scratchpad at ~/.solidraw/scratchpad
    #[arg(long, conflicts_with = "dir")]
    pub scratch: bool,
}

#[derive(Debug, clap::Args)]
pub struct OpenArgs {
    /// A single .tsx file or a project directory containing pages/
    pub path: Option<PathBuf>,
    /// Page slug to show first
    #[arg(long)]
    pub page: Option<String>,
    /// Use the global scratchpad at ~/.solidraw/scratchpad
    #[arg(long, conflicts_with = "path")]
    pub scratch: bool,
}

fn parse_padding(value: &str) -> Result<f32, String> {
    let padding: f32 = value
        .parse()
        .map_err(|_| format!("invalid padding `{value}`: expected a number"))?;
    if !padding.is_finite() || padding < 0.0 {
        return Err(format!(
            "invalid padding `{value}`: must be finite and non-negative"
        ));
    }
    Ok(padding)
}

fn parse_scale(value: &str) -> Result<f32, String> {
    let scale: f32 = value
        .parse()
        .map_err(|_| format!("invalid scale `{value}`: expected a number"))?;
    if !scale.is_finite() || scale <= 0.0 {
        return Err(format!(
            "invalid scale `{value}`: must be finite and greater than zero"
        ));
    }
    Ok(scale)
}
