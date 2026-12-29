//! `solidraw check`: evaluate, lay out and diagnose scenes.

use serde::Serialize;
use solidraw_core::Rect;
use solidraw_layout::{DiagnosticCode, LayoutDiagnostic, LayoutEngine, Severity, diagnose};

use crate::{
    cli::CheckArgs,
    error::{AppError, AppResult},
    project::{Page, resolve_page, resolve_target},
    scene::{root_hint, with_scene},
};

#[derive(Clone, Debug, Serialize)]
pub struct CheckDiagnostic {
    #[serde(flatten)]
    pub diagnostic: LayoutDiagnostic,
    pub element_id: Option<String>,
    pub related_element_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CheckError {
    pub kind: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PageReport {
    pub slug: String,
    pub name: Option<String>,
    pub path: String,
    pub bounds: Option<Rect>,
    pub errors: Vec<CheckError>,
    pub diagnostics: Vec<CheckDiagnostic>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct CheckSummary {
    pub pages: usize,
    pub errors: usize,
    pub warnings: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct CheckReport {
    pub ok: bool,
    pub summary: CheckSummary,
    pub bounds: Option<Rect>,
    pub diagnostics: Vec<CheckDiagnostic>,
    pub pages: Vec<PageReport>,
}

pub fn run_check(args: &CheckArgs) -> AppResult<i32> {
    let target = resolve_target(args.path.as_deref(), args.scratch)?;
    let pages: Vec<&Page> = match args.page.as_deref() {
        Some(selector) => vec![resolve_page(&target, Some(selector))?],
        None => target.pages().iter().collect(),
    };
    if pages.is_empty() {
        return Err(AppError::runtime(anyhow::anyhow!(
            "no pages found; add pages/<slug>.tsx or pass a single .tsx file"
        )));
    }

    let mut layouts = LayoutEngine::new();
    let mut page_reports = Vec::with_capacity(pages.len());
    let mut all_diagnostics = Vec::new();
    let mut summary = CheckSummary {
        pages: pages.len(),
        ..CheckSummary::default()
    };

    for page in pages {
        let result = with_scene(&target, page, &mut layouts, |graph, layout, _| {
            let diagnostics = diagnose(graph, layout);
            let mapped = diagnostics
                .iter()
                .map(|diagnostic| CheckDiagnostic {
                    diagnostic: diagnostic.clone(),
                    element_id: graph
                        .node(diagnostic.node_id)
                        .and_then(|node| node.public_id())
                        .map(str::to_owned),
                    related_element_id: diagnostic
                        .related_node_id
                        .and_then(|id| graph.node(id))
                        .and_then(|node| node.public_id())
                        .map(str::to_owned),
                })
                .collect::<Vec<_>>();
            (mapped, layout.bounds)
        });

        let page_report = match result {
            Ok(run) => {
                for line in &run.console_logs {
                    eprintln!("solidraw: scene console: {line}");
                }
                let (diagnostics, bounds) = run.value;
                let errors = run
                    .reported_errors
                    .into_iter()
                    .map(|message| CheckError {
                        kind: "runtime".to_owned(),
                        message,
                        stack: None,
                    })
                    .collect::<Vec<_>>();
                PageReport {
                    slug: page.slug.clone(),
                    name: page.name.clone(),
                    path: page.module_path.clone(),
                    bounds: Some(bounds),
                    errors,
                    diagnostics,
                }
            }
            Err(failure) => {
                let (message, stack) = failure.details(root_hint(&target, page));
                PageReport {
                    slug: page.slug.clone(),
                    name: page.name.clone(),
                    path: page.module_path.clone(),
                    bounds: None,
                    errors: vec![CheckError {
                        kind: failure.kind().to_owned(),
                        message,
                        stack,
                    }],
                    diagnostics: Vec::new(),
                }
            }
        };

        summary.errors += page_report.errors.len()
            + page_report
                .diagnostics
                .iter()
                .filter(|item| item.diagnostic.severity == Severity::Error)
                .count();
        summary.warnings += page_report
            .diagnostics
            .iter()
            .filter(|item| item.diagnostic.severity == Severity::Warning)
            .count();
        all_diagnostics.extend(page_report.diagnostics.iter().cloned());
        page_reports.push(page_report);
    }

    let bounds = page_reports
        .iter()
        .filter_map(|page| page.bounds)
        .reduce(|left, right| left.union(&right));
    let report = CheckReport {
        ok: summary.errors == 0,
        summary,
        bounds,
        diagnostics: all_diagnostics,
        pages: page_reports,
    };

    if args.json {
        let json = serde_json::to_string_pretty(&report)
            .map_err(|error| AppError::runtime(anyhow::anyhow!(error)))?;
        println!("{json}");
    } else {
        print_human(&report);
    }

    Ok(if report.ok { 0 } else { 1 })
}

fn print_human(report: &CheckReport) {
    for page in &report.pages {
        for error in &page.errors {
            println!(
                "{}: {}: {}",
                page.path,
                error.kind,
                error.message
            );
            if let Some(stack) = &error.stack
                && !stack.is_empty()
            {
                println!("{stack}");
            }
        }
        for item in &page.diagnostics {
            let diagnostic = &item.diagnostic;
            let location = diagnostic
                .source_loc
                .as_ref()
                .map(|loc| format!("{}:{}:{}: ", loc.file, loc.line, loc.col + 1))
                .unwrap_or_else(|| format!("{}: ", page.path));
            let mut line = format!(
                "{location}{} [{}] {}",
                severity_name(diagnostic.severity),
                code_name(diagnostic.code),
                diagnostic.message
            );
            if let Some(bounds) = diagnostic.bounds {
                line.push_str(&format!(
                    " (x={:.1}, y={:.1}, w={:.1}, h={:.1})",
                    bounds.x, bounds.y, bounds.w, bounds.h
                ));
            }
            println!("{line}");
        }
        if let Some(bounds) = page.bounds {
            println!(
                "{}: bounds x={:.1} y={:.1} w={:.1} h={:.1}",
                page.path, bounds.x, bounds.y, bounds.w, bounds.h
            );
        }
    }
    println!(
        "{} page(s): {} error(s), {} warning(s)",
        report.summary.pages, report.summary.errors, report.summary.warnings
    );
}

fn severity_name(severity: Severity) -> &'static str {
    match severity {
        Severity::Error => "error",
        Severity::Warning => "warning",
    }
}

fn code_name(code: DiagnosticCode) -> &'static str {
    match code {
        DiagnosticCode::DuplicateId => "duplicate_id",
        DiagnosticCode::UnresolvedReference => "unresolved_reference",
        DiagnosticCode::OverlappingNodes => "overlapping_nodes",
        DiagnosticCode::ClippedText => "clipped_text",
        DiagnosticCode::FrameOverflow => "frame_overflow",
    }
}
