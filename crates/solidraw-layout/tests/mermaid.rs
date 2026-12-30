mod common;

use serde_json::json;
use solidraw_core::{ElementKind, MermaidData, NodeId};
use solidraw_layout::{DiagnosticCode, LayoutEngine, Severity, diagnose};

fn layout_mermaid(
    props: serde_json::Value,
    result: Option<Result<MermaidData, String>>,
) -> (solidraw_core::SceneGraph, solidraw_layout::LayoutResult) {
    let mut graph = common::build(&json!([["mermaid", props, "flowchart LR\n  A --> B"]]));
    let id = graph.node_by_id("d").unwrap();
    assert_eq!(graph.node(id).unwrap().kind(), ElementKind::Mermaid);
    if let Some(result) = result {
        graph.set_mermaid_result(id, result).unwrap();
    }
    let result = LayoutEngine::new().layout(&graph).unwrap();
    (graph, result)
}

#[test]
fn mermaid_uses_intrinsic_size_and_scales_on_one_explicit_dimension() {
    let data = || MermaidData::rendered("<svg/>", 200.0, 100.0);

    let (_, intrinsic) = layout_mermaid(json!({"id": "d"}), Some(Ok(data())));
    let rect = intrinsic.get(NodeId(1)).unwrap().rect;
    assert_eq!((rect.w, rect.h), (200.0, 100.0));

    let (_, wide) = layout_mermaid(json!({"id": "d", "w": 400}), Some(Ok(data())));
    let rect = wide.get(NodeId(1)).unwrap().rect;
    assert_eq!((rect.w, rect.h), (400.0, 200.0));

    let (_, tall) = layout_mermaid(json!({"id": "d", "h": 50}), Some(Ok(data())));
    let rect = tall.get(NodeId(1)).unwrap().rect;
    assert_eq!((rect.w, rect.h), (100.0, 50.0));

    let (_, both) = layout_mermaid(json!({"id": "d", "w": 300, "h": 150}), Some(Ok(data())));
    let rect = both.get(NodeId(1)).unwrap().rect;
    assert_eq!((rect.w, rect.h), (300.0, 150.0));
}

#[test]
fn unresolved_mermaid_keeps_media_default_without_diagnostic() {
    let (graph, result) = layout_mermaid(json!({"id": "d"}), None);
    let rect = result.get(NodeId(1)).unwrap().rect;
    assert_eq!((rect.w, rect.h), (160.0, 120.0));
    let diagnostics = diagnose(&graph, &result);
    assert!(diagnostics.is_empty(), "{:?}", diagnostics.diagnostics);
}

#[test]
fn mermaid_error_lays_out_as_text_card_and_reports_error_diagnostic() {
    let message = "Parse error on line 1:\nA -->\n----^";
    let (graph, result) = layout_mermaid(json!({"id": "d"}), Some(Err(message.to_owned())));
    assert_eq!(
        graph.node(NodeId(1)).unwrap().mermaid_error(),
        Some(message)
    );
    let entry = result.get(NodeId(1)).unwrap();
    assert_eq!(entry.rect.w, 360.0);
    assert!(entry.rect.h > 0.0);
    let text = entry
        .text_lines
        .iter()
        .map(|line| line.text.as_str())
        .collect::<String>();
    assert!(text.contains("Mermaid error"), "{text}");
    assert!(text.contains("Parse error"), "{text}");

    let diagnostics = diagnose(&graph, &result);
    let mermaid = diagnostics
        .iter()
        .find(|diagnostic| diagnostic.code == DiagnosticCode::MermaidError)
        .expect("mermaid_error diagnostic");
    assert_eq!(mermaid.severity, Severity::Error);
    assert_eq!(
        mermaid.source_loc.as_ref().map(|loc| loc.file.as_str()),
        Some("pages/test.tsx")
    );
    assert!(mermaid.message.contains(message), "{}", mermaid.message);
}

#[test]
fn small_explicit_error_card_truncates_text_lines_inside_its_bounds() {
    let message = "Parse error on line 3:\n  B -->\n------^";
    let (_, result) = layout_mermaid(
        json!({"id": "d", "w": 160, "h": 50}),
        Some(Err(format!("Mermaid error test\n{}", message))),
    );
    let entry = result.get(NodeId(1)).unwrap();
    assert_eq!((entry.rect.w, entry.rect.h), (160.0, 50.0));
    assert!(
        entry
            .text_lines
            .iter()
            .all(|line| line.rect.bottom() <= entry.rect.bottom() + 0.5),
        "error lines overflow card bounds: {:?}",
        entry.text_lines
    );
}

#[test]
fn empty_mermaid_text_without_resolved_data_reports_mermaid_error() {
    let graph = common::build(&json!([["mermaid", {"id": "d"}]]));
    let result = LayoutEngine::new().layout(&graph).unwrap();
    let diagnostics = diagnose(&graph, &result);
    let mermaid = diagnostics
        .iter()
        .find(|diagnostic| diagnostic.code == DiagnosticCode::MermaidError)
        .expect("mermaid_error diagnostic");
    assert_eq!(mermaid.severity, Severity::Error);
    assert!(mermaid.message.contains("empty"), "{}", mermaid.message);
}
