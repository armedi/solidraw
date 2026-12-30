//! `diagnose`: what is reported, what is not, and the JSON it produces.

mod common;

use common::{Scene, scene};
use serde_json::{Value, json};
use solidraw_layout::{DiagnosticCode, LayoutDiagnostics, Severity, diagnose};

fn check(scene: &Scene) -> LayoutDiagnostics {
    diagnose(&scene.graph, &scene.result)
}

/// `(code, node, related)` with public ids.
fn found(roots: Value) -> Vec<(DiagnosticCode, String, Option<String>)> {
    let scene = scene(roots);
    let name = |id| {
        let node = scene.graph.node(id).unwrap();
        node.public_id().unwrap_or("?").to_owned()
    };
    check(&scene)
        .iter()
        .map(|d| (d.code, name(d.node_id), d.related_node_id.map(name)))
        .collect()
}

fn entry(
    code: DiagnosticCode,
    node: &str,
    related: Option<&str>,
) -> (DiagnosticCode, String, Option<String>) {
    (code, node.to_owned(), related.map(str::to_owned))
}

#[test]
fn a_sound_scene_has_no_diagnostics() {
    let scene = scene(json!([["frame", {"title": "System", "w": 900, "h": 400},
        ["row", {"gap": 24, "align": "center"},
            ["box", {"id": "a"}, "Client"],
            ["col", {"id": "b", "gap": 4}, ["box", {}, "API"], ["box", {}, "Worker"]],
            ["table", {"id": "t", "columns": [{}, {}]},
                ["tr", {}, ["text", {}, "id"], ["text", {}, "uuid"]]],
            ["arrow", {"from": "a", "to": "b", "label": "calls"}],
            ["arrow", {"from": "b", "to": "t"}], ["arrow", {"from": "t", "to": "a"}],
            ["note", {"anchor": "a", "side": "bottom"}, "public"]]]]));
    let diagnostics = check(&scene);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    assert!(!diagnostics.has_errors());
}

#[test]
fn table_rows_and_cells_do_not_report_false_overlaps() {
    let scene = scene(json!([[
        "table", {
            "id": "t",
            "columns": [{"label": "Name"}, {"label": "Value"}]
        },
        ["tr", {},
            ["text", {"id": "name"}, "Alpha"],
            ["box", {"id": "value"}, ["text", {"id": "amount"}, "42"]]],
        ["tr", {"section": true}, ["text", {"id": "group"}, "Group"]],
        ["tr", {"footer": true, "fill": "blue"},
            ["text", {"id": "total", "colSpan": 2}, "Total"]]
    ]]));
    let diagnostics = check(&scene);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn overlaps_are_reported_once_for_the_outermost_pair() {
    use DiagnosticCode::OverlappingNodes;
    // Nested content overlaps as well, but only the two boxes are at fault.
    let pair = |x: i32| {
        json!([["canvas", {},
            ["box", {"id": "a", "x": 0, "y": 0, "w": 100, "h": 60}, ["text", {}, "first"]],
            ["box", {"id": "b", "x": x, "y": 0, "w": 100, "h": 60}, ["text", {}, "second"]]]])
    };
    assert_eq!(found(pair(40)), [entry(OverlappingNodes, "b", Some("a"))]);
    assert_eq!(found(pair(100)), [], "touching is fine");
    // Bare containers draw nothing, so cousins are compared directly.
    let cousins = json!([["canvas", {},
        ["col", {"x": 0, "y": 0}, ["box", {"id": "a", "w": 50, "h": 50}]],
        ["col", {"x": 30, "y": 0}, ["box", {"id": "b", "w": 50, "h": 50}]]]]);
    assert_eq!(found(cousins), [entry(OverlappingNodes, "b", Some("a"))]);
}

#[test]
fn canvas_backdrops_and_marked_overlays_are_intended() {
    use DiagnosticCode::OverlappingNodes;
    let canvas = |canvas: Value, b: Value| {
        let mut props = json!({"id": "b", "x": 60, "y": 10, "w": 80, "h": 20});
        props
            .as_object_mut()
            .unwrap()
            .extend(b.as_object().unwrap().clone());
        json!([["canvas", canvas, ["box", {"id": "a", "x": 0, "y": 0, "w": 100, "h": 100}],
            ["box", props]]])
    };
    let partial = [entry(OverlappingNodes, "b", Some("a"))];
    assert_eq!(found(canvas(json!({}), json!({}))), partial);
    assert_eq!(
        found(canvas(json!({}), json!({"data-overlay": false}))),
        partial
    );
    assert_eq!(found(canvas(json!({}), json!({"x": 10}))), [], "contained");
    assert_eq!(found(canvas(json!({}), json!({"data-overlay": true}))), []);
    assert_eq!(found(canvas(json!({"data-overlay": true}), json!({}))), []);
}

#[test]
fn clipped_text_is_reported_for_the_node_that_owns_it() {
    use DiagnosticCode::ClippedText;
    let long = "several words that need more room";
    let own = json!([["box", {"id": "b", "w": 60, "h": 30}, long]]);
    assert_eq!(found(own), [entry(ClippedText, "b", None)]);
    let nested = json!([["box", {"id": "b", "w": 60, "h": 30}, ["text", {"id": "t"}, long]]]);
    assert_eq!(found(nested), [entry(ClippedText, "t", Some("b"))]);
    let roomy = json!([["box", {"id": "b", "w": 60}, ["text", {"id": "t"}, long]]]);
    assert_eq!(found(roomy), []);
}

#[test]
fn unresolved_references_name_the_prop() {
    let scene = scene(json!([["canvas", {},
        ["box", {"id": "a"}, "a"],
        ["arrow", {"id": "ok", "from": "a", "to": [300, 0]}],
        ["arrow", {"id": "both", "from": "ghost", "to": "ok"}],
        ["arrow", {"id": "missing", "from": "a"}],
        ["arrow", {"id": "bad", "from": {"x": 1}, "to": "a"}],
        ["note", {"id": "lost", "anchor": "ghost", "y": 100}, "n"],
        ["note", {"id": "self", "anchor": "self", "y": 200}, "n"]]]));
    let diagnostics = check(&scene);
    assert!(diagnostics.has_errors());
    let reported: Vec<(&str, &str)> = diagnostics
        .iter()
        .map(|d| {
            assert_eq!(d.code, DiagnosticCode::UnresolvedReference);
            assert_eq!(d.severity, Severity::Error);
            let node = scene.graph.node(d.node_id).unwrap();
            (node.public_id().unwrap(), d.fields[0].as_str())
        })
        .collect();
    assert_eq!(
        reported,
        [
            ("both", "from"),
            ("both", "to"),
            ("missing", "to"),
            ("bad", "from"),
            ("lost", "anchor"),
            ("self", "anchor"),
        ]
    );
}

#[test]
fn content_escaping_a_pinned_frame_is_reported() {
    use DiagnosticCode::FrameOverflow;
    let frame = |props: Value| {
        json!([["frame", props,
            ["col", {"w": 80}, ["box", {"id": "wide", "w": 200, "h": 30},
                ["box", {"id": "inside", "w": 190, "h": 10}]]]]])
    };
    // The escaping box is reported, not what it contains.
    assert_eq!(
        found(frame(json!({"id": "f", "w": 120, "h": 100}))),
        [entry(FrameOverflow, "wide", Some("f"))]
    );
    assert_eq!(found(frame(json!({"id": "f", "w": 300, "h": 100}))), []);
    assert_eq!(found(frame(json!({"id": "f"}))), [], "not pinned");
}

#[test]
fn duplicate_ids_point_at_the_first_use() {
    let scene = scene(
        json!([["row", {}, ["box", {"id": "x"}, "1"], ["box", {"id": "x"}, "2"],
        ["box", {"id": "y"}, "3"], ["box", {"id": "x"}, "4"]]]),
    );
    let uses = scene.graph.nodes_by_id("x");
    let diagnostics = check(&scene);
    let reported: Vec<_> = diagnostics
        .iter()
        .map(|d| (d.code, d.node_id, d.related_node_id))
        .collect();
    assert_eq!(
        reported,
        [
            (DiagnosticCode::DuplicateId, uses[1], Some(uses[0])),
            (DiagnosticCode::DuplicateId, uses[2], Some(uses[0])),
        ]
    );
}

#[test]
fn json_is_complete_ordered_and_deterministic() {
    let source = json!([
        ["canvas", {},
            ["box", {"id": "a", "x": 0, "y": 0, "w": 40, "h": 40}],
            ["box", {"id": "a", "x": 30, "y": 0, "w": 40, "h": 40}]],
        ["arrow", {"from": "a", "to": "gone"}]
    ]);
    let run = || serde_json::to_string(&check(&scene(source.clone()))).unwrap();
    let json = run();
    assert_eq!(json, run());
    let loc = |line: u32| json!({"file": "pages/test.tsx", "line": line, "col": 0, "start_byte": 0, "end_byte": 0});
    assert_eq!(
        serde_json::from_str::<Value>(&json).unwrap(),
        json!({"diagnostics": [
            {
                "severity": "error", "code": "duplicate_id",
                "node_id": 3, "related_node_id": 2, "fields": ["id"], "source_loc": loc(3),
                "message": "id \"a\" is already used by an earlier <box>; references resolve to that one",
                "bounds": {"x": 30.0, "y": 0.0, "w": 40.0, "h": 40.0}
            },
            {
                "severity": "warning", "code": "overlapping_nodes",
                "node_id": 3, "related_node_id": 2, "fields": [], "source_loc": loc(3),
                "message": "<box id=\"a\"> overlaps <box id=\"a\">",
                "bounds": {"x": 30.0, "y": 0.0, "w": 10.0, "h": 40.0}
            },
            {
                "severity": "error", "code": "unresolved_reference",
                "node_id": 4, "related_node_id": null, "fields": ["to"], "source_loc": loc(4),
                "message": "`to` of <arrow> refers to unknown id \"gone\"",
                "bounds": null
            }
        ]})
    );
    let back: LayoutDiagnostics = serde_json::from_str(&json).unwrap();
    assert_eq!(serde_json::to_string(&back).unwrap(), json);
}

#[test]
fn rotated_elements_are_checked_as_drawn() {
    use DiagnosticCode::{ClippedText, FrameOverflow, OverlappingNodes};
    // Upright, the bar spans x 0..200, y 85..115. Turned, x 85..115, y 0..200.
    let bar = |rotation: i32, x: i32, y: i32| {
        json!([["canvas", {},
            ["box", {"id": "bar", "x": 0, "y": 85, "w": 200, "h": 30, "rotation": rotation}],
            ["box", {"id": "b", "x": x, "y": y, "w": 40, "h": 40}]]])
    };
    let overlap = [entry(OverlappingNodes, "b", Some("bar"))];
    assert_eq!(found(bar(0, 180, 80)), overlap);
    assert_eq!(found(bar(90, 180, 80)), []);
    assert_eq!(found(bar(0, 80, 10)), []);
    assert_eq!(found(bar(90, 80, 10)), overlap);
    // In a corner of the bounds of the slanted bar, but not on the bar.
    assert_eq!(found(bar(45, 130, 30)), []);
    assert_eq!(found(bar(45, 130, 130)), overlap);

    let frame = |rotation: i32| {
        json!([["frame", {"id": "f", "w": 300, "h": 100, "pad": 0},
            ["box", {"id": "bar", "w": 200, "h": 30, "rotation": rotation}]]])
    };
    assert_eq!(found(frame(0)), []);
    assert_eq!(found(frame(90)), [entry(FrameOverflow, "bar", Some("f"))]);

    let text = |rotation: i32| {
        json!([["box", {"id": "b", "w": 300, "h": 40},
            ["text", {"id": "t", "rotation": rotation}, "a fairly long line of text"]]])
    };
    assert_eq!(found(text(0)), []);
    assert_eq!(found(text(90)), [entry(ClippedText, "t", Some("b"))]);
}

#[test]
fn siblings_in_a_rotated_parent_are_compared_with_each_other() {
    let canvas = |x: i32| {
        json!([["canvas", {"rotation": 30},
            ["box", {"id": "a", "x": 0, "y": 0, "w": 100, "h": 60}],
            ["box", {"id": "b", "x": x, "y": 0, "w": 100, "h": 60}]]])
    };
    assert_eq!(found(canvas(100)), [], "touching is fine");
    assert_eq!(
        found(canvas(80)),
        [entry(DiagnosticCode::OverlappingNodes, "b", Some("a"))]
    );
}

#[test]
fn a_rotated_circle_is_as_large_as_it_is_drawn() {
    use DiagnosticCode::{FrameOverflow, OverlappingNodes};
    let framed = |shape: &str| {
        json!([["frame", {"id": "f", "w": 100, "h": 100, "pad": 2},
            ["box", {"id": "c", "shape": shape, "w": 96, "h": 96, "rotation": 45}]]])
    };
    assert_eq!(found(framed("ellipse")), []);
    assert_eq!(
        found(framed("rect")),
        [entry(FrameOverflow, "c", Some("f"))]
    );
    // The corners of the turned square would reach 20px past the circle.
    let beside = |x: i32| {
        json!([["canvas", {},
            ["box", {"id": "c", "shape": "ellipse", "x": 0, "y": 0, "w": 100, "h": 100, "rotation": 45}],
            ["box", {"id": "b", "x": x, "y": 40, "w": 40, "h": 20}]]])
    };
    assert_eq!(found(beside(105)), []);
    assert_eq!(found(beside(90)), [entry(OverlappingNodes, "b", Some("c"))]);
}

#[test]
fn notes_require_a_valid_anchor() {
    for roots in [
        json!([["note", {"id": "n"}, "n"]]),
        json!([["note", {"id": "n", "anchor": null}, "n"]]),
        json!([["note", {"id": "n", "anchor": 3}, "n"]]),
        json!([["note", {"id": "n", "anchor": "ghost"}, "n"]]),
        json!([["note", {"id": "n", "anchor": "n"}, "n"]]),
    ] {
        let diagnostics = check(&scene(roots));
        let unresolved: Vec<_> = diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == DiagnosticCode::UnresolvedReference)
            .collect();
        assert_eq!(unresolved.len(), 1, "{diagnostics:?}");
        assert_eq!(unresolved[0].severity, Severity::Error);
        assert_eq!(unresolved[0].fields, vec![solidraw_core::PropName::Anchor]);
    }

    let cyclic = scene(json!([["canvas", {},
        ["note", {"id": "a", "anchor": "b", "x": 0, "y": 0}, "a"],
        ["note", {"id": "b", "anchor": "a", "x": 300, "y": 0}, "b"]]]));
    let diagnostics = check(&cyclic);
    let errors: Vec<_> = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.code == DiagnosticCode::UnresolvedReference)
        .collect();
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert!(errors.iter().all(|diagnostic| {
        diagnostic.severity == Severity::Error
            && diagnostic.fields == vec![solidraw_core::PropName::Anchor]
    }));
}

#[test]
fn arrow_points_must_be_tuple_syntax() {
    let scene = scene(json!([["canvas", {},
        ["box", {"id": "a", "x": 0, "y": 0, "w": 40, "h": 20}],
        ["arrow", {"id": "good", "from": [0, 0], "to": [80, 0],
            "waypoints": [[20, 10], [40, 10]]}],
        ["arrow", {"id": "bad_from", "from": {"x": 0, "y": 0}, "to": "a"}],
        ["arrow", {"id": "bad_to", "from": "a", "to": {"x": 80, "y": 0}}],
        ["arrow", {"id": "bad_waypoints", "from": "a", "to": [80, 0],
            "waypoints": [[10, 10], {"x": 20, "y": 20}]}]]]));
    let diagnostics = check(&scene);
    let reported: Vec<(&str, String)> = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.code == DiagnosticCode::UnresolvedReference)
        .map(|diagnostic| {
            let node = scene.graph.node(diagnostic.node_id).unwrap();
            (
                node.public_id().unwrap(),
                diagnostic.fields[0].as_str().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        reported,
        [
            ("bad_from", "from".to_owned()),
            ("bad_to", "to".to_owned()),
            ("bad_waypoints", "waypoints".to_owned()),
        ]
    );
}
