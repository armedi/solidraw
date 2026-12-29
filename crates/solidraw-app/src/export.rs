//! `solidraw export`: direct SVG and headless CPU PNG output.

use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, anyhow};
use solidraw_core::Theme;
use solidraw_export::{ExportOptions, export_png, export_svg};
use solidraw_layout::LayoutEngine;

use crate::{
    cli::{ExportArgs, FormatArg, ThemeArg},
    error::{AppError, AppResult},
    project::{resolve_export_selection, resolve_target},
    scene::{root_hint, with_scene},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OutputFormat {
    Png,
    Svg,
}

pub fn run_export(args: &ExportArgs) -> AppResult<i32> {
    let target = resolve_target(args.path.as_deref(), args.scratch)?;
    let (page, element_id) =
        resolve_export_selection(&target, args.page.as_deref(), args.element.as_deref())?;
    let format = resolve_format(args.format, args.out.as_deref())?;
    if format == OutputFormat::Svg && args.scale != 1.0 {
        eprintln!("solidraw: warning: --scale is ignored for SVG output");
    }

    let cwd = std::env::current_dir()?;
    let extension = match format {
        OutputFormat::Png => "png",
        OutputFormat::Svg => "svg",
    };
    let default_name = format!(
        "{}{}.{}",
        sanitize_segment(&page.slug),
        element_id
            .as_deref()
            .map(|id| format!(".{}", sanitize_segment(id)))
            .unwrap_or_default(),
        extension
    );
    let output_path = match args.out.as_deref() {
        Some(path) => {
            let absolute = if path.is_absolute() {
                path.to_path_buf()
            } else {
                cwd.join(path)
            };
            let raw = path.to_string_lossy();
            if absolute.is_dir() || raw.ends_with('/') || raw.ends_with('\\') {
                absolute.join(&default_name)
            } else {
                absolute
            }
        }
        None => {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or_default();
            let dir = std::env::temp_dir().join(format!(
                "solidraw-export-{}-{stamp}",
                std::process::id()
            ));
            if dir.is_absolute() {
                dir.join(&default_name)
            } else {
                cwd.join(dir).join(&default_name)
            }
        }
    };

    let options = ExportOptions {
        element_id: element_id.clone(),
        padding: args.padding,
        theme: match args.theme {
            ThemeArg::Light => Theme::Light,
            ThemeArg::Dark => Theme::Dark,
        },
        scale: args.scale,
    };
    let mut layouts = LayoutEngine::new();
    let run = match with_scene(&target, page, &mut layouts, |graph, layout, root| {
        if let Some(root) = root {
            std::env::set_current_dir(root).map_err(|error| {
                AppError::runtime(anyhow!(
                    "cannot enter project root {}: {error}",
                    root.display()
                ))
            })?;
        }
        match format {
            OutputFormat::Svg => export_svg(graph, layout, &options)
                .map(|svg| svg.into_bytes())
                .map_err(|error| AppError::runtime(anyhow!("{error}"))),
            OutputFormat::Png => export_png(graph, layout, &options)
                .map(|png| png.into_bytes())
                .map_err(|error| AppError::runtime(anyhow!("{error}"))),
        }
    }) {
        Ok(run) => run,
        Err(failure) => return Err(failure.into_app_error(root_hint(&target, page))),
    };

    for line in &run.console_logs {
        eprintln!("solidraw: scene console: {line}");
    }
    for message in &run.reported_errors {
        eprintln!("solidraw: warning: scene reported error: {message}");
    }
    let bytes = run.value?;

    if let Some(parent) = output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .with_context(|| format!("cannot create output directory {}", parent.display()))?;
    }
    fs::write(&output_path, bytes)
        .with_context(|| format!("cannot write {}", output_path.display()))?;
    println!("{}", output_path.display());
    Ok(0)
}

fn resolve_format(format: Option<FormatArg>, out: Option<&Path>) -> AppResult<OutputFormat> {
    let inferred = out
        .and_then(|path| path.extension())
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .and_then(|extension| match extension.as_str() {
            "png" => Some(OutputFormat::Png),
            "svg" => Some(OutputFormat::Svg),
            _ => None,
        });
    let explicit = format.map(|format| match format {
        FormatArg::Png => OutputFormat::Png,
        FormatArg::Svg => OutputFormat::Svg,
    });
    match (explicit, inferred) {
        (Some(explicit), Some(inferred)) if explicit != inferred => {
            let explicit_name = match explicit {
                OutputFormat::Png => "png",
                OutputFormat::Svg => "svg",
            };
            let inferred_name = match inferred {
                OutputFormat::Png => "png",
                OutputFormat::Svg => "svg",
            };
            Err(AppError::usage(format!(
                "--format {explicit_name} conflicts with --out extension .{inferred_name}"
            )))
        }
        (Some(explicit), _) => Ok(explicit),
        (None, Some(inferred)) => Ok(inferred),
        (None, None) => Ok(OutputFormat::Png),
    }
}

fn sanitize_segment(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                character
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('_').to_owned();
    if cleaned.is_empty() {
        "page".to_owned()
    } else {
        cleaned
    }
}
