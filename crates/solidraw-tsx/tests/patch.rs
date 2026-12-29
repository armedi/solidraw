use std::collections::BTreeMap;

use solidraw_core::SourceLoc;
use solidraw_tsx::{
    PatchError, PatchOp, PropPatchValue, apply_patch, apply_patches, generate_readable_id,
};

fn loc(source: &str, needle: &str) -> SourceLoc {
    let start = source
        .find(needle)
        .unwrap_or_else(|| panic!("missing `{needle}` in:\n{source}"));
    let end = start + needle.len();
    let before = &source[..start];
    let line = before.bytes().filter(|byte| *byte == b'\n').count() as u32 + 1;
    let line_start = before.rfind('\n').map(|index| index + 1).unwrap_or(0);
    let col = (start - line_start) as u32;
    SourceLoc::new("pages/a.tsx", line, col, start as u32, end as u32)
}

fn apply(source: &str, op: PatchOp) -> String {
    apply_patch(source, &op).unwrap_or_else(|error| panic!("patch failed: {error}"))
}

fn point(x: f64, y: f64) -> PropPatchValue {
    let mut map = BTreeMap::new();
    map.insert("x".to_owned(), PropPatchValue::Number(x));
    map.insert("y".to_owned(), PropPatchValue::Number(y));
    PropPatchValue::Object(map)
}

#[test]
fn reorder_children_preserves_leading_comments_and_indentation() {
    let source = r#"export default function Page() {
  return (
    <row gap={8}>
      {/* first */}
      <box id="a" />
      {/* second */}
      <box id="b" />
      <box id="c" />
    </row>
  );
}
"#;
    let container = loc(source, "<row gap={8}>");
    // The loc spans the whole element, not just the opening tag.
    let container = SourceLoc::new(
        "pages/a.tsx",
        container.line,
        container.col,
        container.start_byte,
        (source.find("</row>").unwrap() + "</row>".len()) as u32,
    );
    let output = apply(
        source,
        PatchOp::ReorderChild {
            container,
            from_index: 0,
            to_index: 2,
        },
    );
    let expected = r#"export default function Page() {
  return (
    <row gap={8}>
      {/* second */}
      <box id="b" />
      <box id="c" />
      {/* first */}
      <box id="a" />
    </row>
  );
}
"#;
    assert_eq!(output, expected);
}

#[test]
fn reorder_children_backward_and_noop() {
    let source = r#"const view = (
  <col>
    <box id="a" />
    <box id="b" />
    <box id="c" />
  </col>
);
"#;
    let start = source.find("<col>").unwrap();
    let end = source.find("</col>").unwrap() + "</col>".len();
    let container = SourceLoc::new("pages/a.tsx", 0, 0, start as u32, end as u32);
    let moved = apply(
        source,
        PatchOp::ReorderChild {
            container: container.clone(),
            from_index: 2,
            to_index: 0,
        },
    );
    assert_eq!(
        moved,
        r#"const view = (
  <col>
    <box id="c" />
    <box id="a" />
    <box id="b" />
  </col>
);
"#
    );
    let noop = apply(
        source,
        PatchOp::ReorderChild {
            container,
            from_index: 1,
            to_index: 1,
        },
    );
    assert_eq!(noop, source);
}

#[test]
fn set_literal_prop_updates_gap_and_keeps_unrelated_bytes() {
    let source = r#"const view = (
  <row   gap={4}   fill="red">
    <box w={100} h={50} />
  </row>
);
"#;
    let row_start = source.find("<row").unwrap();
    let row_end = source.find("</row>").unwrap() + "</row>".len();
    let row = SourceLoc::new("pages/a.tsx", 0, 0, row_start as u32, row_end as u32);
    let output = apply(
        source,
        PatchOp::SetLiteralProp {
            target: row,
            name: "gap".to_owned(),
            value: PropPatchValue::Number(16.0),
        },
    );
    assert_eq!(output, source.replace("gap={4}", "gap={16}"));

    let box_start = source.find("<box").unwrap();
    let box_end = source[box_start..].find("/>").unwrap() + box_start + 2;
    let box_loc = SourceLoc::new("pages/a.tsx", 0, 0, box_start as u32, box_end as u32);
    let resized = apply(
        source,
        PatchOp::SetLiteralProp {
            target: box_loc,
            name: "w".to_owned(),
            value: PropPatchValue::Number(240.0),
        },
    );
    assert_eq!(
        resized,
        source.replace("<box w={100} h={50} />", "<box w={240} h={50} />")
    );
}

#[test]
fn set_literal_prop_inserts_adds_and_updates_arrow_props() {
    let source = r#"const view = (
  <arrow from="a" to="b" fill="blue" />
);
"#;
    let arrow_loc = loc(source, "<arrow from=\"a\" to=\"b\" fill=\"blue\" />");
    let from_updated = apply(
        source,
        PatchOp::SetLiteralProp {
            target: arrow_loc.clone(),
            name: "from".to_owned(),
            value: PropPatchValue::String("start".to_owned()),
        },
    );
    assert_eq!(
        from_updated,
        source.replace(
            "<arrow from=\"a\" to=\"b\" fill=\"blue\" />",
            "<arrow from=\"start\" to=\"b\" fill=\"blue\" />"
        )
    );
    let to_point = apply(
        source,
        PatchOp::SetLiteralProp {
            target: arrow_loc.clone(),
            name: "to".to_owned(),
            value: point(24.0, 12.0),
        },
    );
    assert_eq!(
        to_point,
        source.replace(
            "<arrow from=\"a\" to=\"b\" fill=\"blue\" />",
            "<arrow from=\"a\" to={{ x: 24, y: 12 }} fill=\"blue\" />"
        )
    );
    let bent = apply(
        source,
        PatchOp::SetLiteralProp {
            target: arrow_loc.clone(),
            name: "bend".to_owned(),
            value: PropPatchValue::Number(-18.0),
        },
    );
    assert_eq!(
        bent,
        source.replace(
            "<arrow from=\"a\" to=\"b\" fill=\"blue\" />",
            "<arrow from=\"a\" to=\"b\" fill=\"blue\" bend={-18} />"
        )
    );
    let shadowed = apply(
        source,
        PatchOp::SetLiteralProp {
            target: arrow_loc,
            name: "fill".to_owned(),
            value: PropPatchValue::String("red".to_owned()),
        },
    );
    assert_eq!(
        shadowed,
        source.replace(
            "<arrow from=\"a\" to=\"b\" fill=\"blue\" />",
            "<arrow from=\"a\" to=\"b\" fill=\"red\" />"
        )
    );
}

#[test]
fn set_literal_prop_preserves_expression_string_style_and_escapes() {
    let source = r#"const view = <box fill={"blue"} label="x" />;"#;
    let box_loc = loc(source, "<box fill={\"blue\"} label=\"x\" />");
    let output = apply(
        source,
        PatchOp::SetLiteralProp {
            target: box_loc.clone(),
            name: "fill".to_owned(),
            value: PropPatchValue::String("red".to_owned()),
        },
    );
    assert_eq!(output, source.replace("{\"blue\"}", "{\"red\"}"));
    let inserted = apply(
        source,
        PatchOp::SetLiteralProp {
            target: box_loc,
            name: "title".to_owned(),
            value: PropPatchValue::String("say \"hi\" & bye".to_owned()),
        },
    );
    assert_eq!(
        inserted,
        source.replace(
            "label=\"x\" />",
            "label=\"x\" title={\"say \\\"hi\\\" & bye\"} />"
        )
    );
}

#[test]
fn remove_prop_resets_relative_delta_and_preserves_comments() {
    let source = r#"const view = (
  <row gap={8}>
    <box id="a" dx={4} dy={6} fill="red" />
    <box id="b" dx={1} />
  </row>
);
"#;
    let box_a = loc(source, "<box id=\"a\" dx={4} dy={6} fill=\"red\" />");
    let removed = apply(
        source,
        PatchOp::RemoveProp {
            target: box_a.clone(),
            name: "dx".to_owned(),
        },
    );
    assert_eq!(
        removed,
        source.replace(
            "<box id=\"a\" dx={4} dy={6} fill=\"red\" />",
            "<box id=\"a\" dy={6} fill=\"red\" />"
        )
    );
    let reset = apply(
        source,
        PatchOp::RemoveProp {
            target: box_a,
            name: "dy".to_owned(),
        },
    );
    assert_eq!(
        reset,
        source.replace(
            "<box id=\"a\" dx={4} dy={6} fill=\"red\" />",
            "<box id=\"a\" dx={4} fill=\"red\" />"
        )
    );

    let multiline = r#"const view = (
  <box
    // keep this comment
    fill="red"
    gap={4}
    w={100}
  />
);
"#;
    let box_loc = loc(
        multiline,
        "<box\n    // keep this comment\n    fill=\"red\"\n    gap={4}\n    w={100}\n  />",
    );
    let output = apply(
        multiline,
        PatchOp::RemoveProp {
            target: box_loc,
            name: "gap".to_owned(),
        },
    );
    assert_eq!(output, multiline.replace("    gap={4}\n", ""));
    assert!(output.contains("// keep this comment"));
}

#[test]
fn detach_to_canvas_moves_node_sets_xy_and_strips_dx_dy() {
    let source = r#"export default () => (
  <canvas>
    <row gap={8}>
      <box id="a" dx={4} dy={6} w={100} h={40} />
      <box id="b" />
    </row>
  </canvas>
);
"#;
    let target = loc(source, "<box id=\"a\" dx={4} dy={6} w={100} h={40} />");
    let canvas_start = source.find("<canvas>").unwrap();
    let canvas_end = source.find("</canvas>").unwrap() + "</canvas>".len();
    let canvas = SourceLoc::new("pages/a.tsx", 0, 0, canvas_start as u32, canvas_end as u32);
    let output = apply(
        source,
        PatchOp::DetachToCanvas {
            target,
            canvas,
            x: 120.0,
            y: 80.0,
        },
    );
    let expected = r#"export default () => (
  <canvas>
    <row gap={8}>
      <box id="b" />
    </row>
    <box id="a" w={100} h={40} x={120} y={80} />
  </canvas>
);
"#;
    assert_eq!(output, expected);
}

#[test]
fn detach_into_self_closing_canvas_expands_it() {
    let source = r#"const view = (
  <frame>
    <row>
      <box id="a" dx={2} />
    </row>
    <canvas />
  </frame>
);
"#;
    let target = loc(source, "<box id=\"a\" dx={2} />");
    let canvas = loc(source, "<canvas />");
    let output = apply(
        source,
        PatchOp::DetachToCanvas {
            target,
            canvas,
            x: 10.5,
            y: 20.0,
        },
    );
    let expected = r#"const view = (
  <frame>
    <row>
    </row>
    <canvas>
      <box id="a" x={10.5} y={20} />
    </canvas>
  </frame>
);
"#;
    assert_eq!(output, expected);
}

#[test]
fn set_text_content_updates_literal_children() {
    let source = r#"const view = (
  <box fill="red">
    <text fill="blue">old label</text>
    <note>note old</note>
    <table><tbody><tr><td>cell old</td><th>head old</th></tr></tbody></table>
  </box>
);
"#;
    let text_loc = loc(source, "<text fill=\"blue\">old label</text>");
    let updated = apply(
        source,
        PatchOp::SetTextContent {
            target: text_loc,
            text: "new label".to_owned(),
        },
    );
    assert_eq!(
        updated,
        source.replace(
            "<text fill=\"blue\">old label</text>",
            "<text fill=\"blue\">new label</text>"
        )
    );
    let cell_loc = loc(source, "<td>cell old</td>");
    let updated = apply(
        source,
        PatchOp::SetTextContent {
            target: cell_loc,
            text: "x < y & z".to_owned(),
        },
    );
    assert_eq!(
        updated,
        source.replace("<td>cell old</td>", "<td>{\"x < y & z\"}</td>")
    );

    let multiline = r#"const view = (
  <text>
    old text
  </text>
);
"#;
    let loc_text = loc(multiline, "<text>\n    old text\n  </text>");
    let output = apply(
        multiline,
        PatchOp::SetTextContent {
            target: loc_text,
            text: "fresh".to_owned(),
        },
    );
    assert_eq!(output, multiline.replace("old text", "fresh"));
}

#[test]
fn insert_child_matches_indentation_and_generates_readable_unique_ids() {
    let source = r#"const view = (
  <row>
    <box id="card" />
    <box id="box-1" />
  </row>
);
"#;
    let row_start = source.find("<row>").unwrap();
    let row_end = source.find("</row>").unwrap() + "</row>".len();
    let row = SourceLoc::new("pages/a.tsx", 0, 0, row_start as u32, row_end as u32);
    let output = apply(
        source,
        PatchOp::InsertChild {
            parent: row.clone(),
            index: Some(0),
            jsx: "<box w={120} h={80} />".to_owned(),
        },
    );
    let expected = r#"const view = (
  <row>
    <box w={120} h={80} id="box-2" />
    <box id="card" />
    <box id="box-1" />
  </row>
);
"#;
    assert_eq!(output, expected);

    let appended = apply(
        source,
        PatchOp::InsertChild {
            parent: row,
            index: None,
            jsx: "<arrow from=\"card\" to=\"box-1\" bend={12} />".to_owned(),
        },
    );
    let expected = r#"const view = (
  <row>
    <box id="card" />
    <box id="box-1" />
    <arrow from="card" to="box-1" bend={12} id="arrow-1" />
  </row>
);
"#;
    assert_eq!(appended, expected);
}

#[test]
fn insert_child_expands_empty_and_self_closing_parents() {
    let source = r#"const view = (
  <canvas>
  </canvas>
);
"#;
    let start = source.find("<canvas>").unwrap();
    let end = source.find("</canvas>").unwrap() + "</canvas>".len();
    let canvas = SourceLoc::new("pages/a.tsx", 0, 0, start as u32, end as u32);
    let output = apply(
        source,
        PatchOp::InsertChild {
            parent: canvas,
            index: None,
            jsx: "<note title=\"Login flow\">Sign in</note>".to_owned(),
        },
    );
    let expected = r#"const view = (
  <canvas>
    <note title="Login flow" id="login-flow">Sign in</note>
  </canvas>
);
"#;
    assert_eq!(output, expected);

    let self_closing = "const view = <canvas />;\n";
    let canvas = loc(self_closing, "<canvas />");
    let output = apply(
        self_closing,
        PatchOp::InsertChild {
            parent: canvas,
            index: None,
            jsx: "<box w={40} h={20} />".to_owned(),
        },
    );
    assert_eq!(
        output,
        "const view = <canvas>\n  <box w={40} h={20} id=\"box-1\" />\n</canvas>;\n"
    );
}

#[test]
fn delete_node_cleans_its_line_and_preserves_siblings_comments() {
    let source = r#"const view = (
  <row>
    <box id="a" />
    {/* keep me */}
    <box id="b" />
  </row>
);
"#;
    let target = loc(source, "<box id=\"a\" />");
    let output = apply(source, PatchOp::DeleteNode { target });
    let expected = r#"const view = (
  <row>
    {/* keep me */}
    <box id="b" />
  </row>
);
"#;
    assert_eq!(output, expected);

    let inline = "const view = <row><box id=\"a\" /><box id=\"b\" /></row>;\n";
    let target = loc(inline, "<box id=\"a\" />");
    let output = apply(inline, PatchOp::DeleteNode { target });
    assert_eq!(output, "const view = <row><box id=\"b\" /></row>;\n");
}

#[test]
fn refuses_dynamic_prop_expressions_and_spreads() {
    for (source, name) in [
        ("const v = <row gap={gap()} />;", "gap"),
        ("const v = <row gap={spacing} />;", "gap"),
        ("const v = <row gap={base + 4} />;", "gap"),
    ] {
        let target = loc(
            source,
            source.trim_end_matches(';').split_once("= ").unwrap().1,
        );
        let err = apply_patch(
            source,
            &PatchOp::SetLiteralProp {
                target,
                name: name.to_owned(),
                value: PropPatchValue::Number(8.0),
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, PatchError::DynamicExpression { .. }),
            "expected dynamic refusal, got: {err}"
        );
    }

    let spread = "const v = <row {...props} />;";
    let target = loc(spread, "<row {...props} />");
    let err = apply_patch(
        spread,
        &PatchOp::SetLiteralProp {
            target,
            name: "gap".to_owned(),
            value: PropPatchValue::Number(8.0),
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));

    let dynamic_prop = "const v = <box dx={delta()} />;";
    let target = loc(dynamic_prop, "<box dx={delta()} />");
    let err = apply_patch(
        dynamic_prop,
        &PatchOp::RemoveProp {
            target,
            name: "dx".to_owned(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));
}

#[test]
fn refuses_dynamic_text_and_control_flow_children() {
    for source in [
        "const v = <box>{count()}</box>;",
        "const v = <box><For each={items()}>{(item) => <text>{item.name}</text>}</For></box>;",
        "const v = <text><Show when={ready()}>ready</Show></text>;",
    ] {
        let box_start = source
            .find("<box")
            .or_else(|| source.find("<text"))
            .unwrap();
        let tag = if source[box_start..].starts_with("<box") {
            "box"
        } else {
            "text"
        };
        let close = format!("</{tag}>");
        let end = source.find(&close).unwrap() + close.len();
        let target = SourceLoc::new("pages/a.tsx", 0, 0, box_start as u32, end as u32);
        let err = apply_patch(
            source,
            &PatchOp::SetTextContent {
                target,
                text: "new".to_owned(),
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, PatchError::DynamicExpression { .. }),
            "source={source}, got={err}"
        );
    }

    let source = "const v = <row><For each={items()}>{(i) => <box />}</For></row>;";
    let row_start = source.find("<row>").unwrap();
    let row_end = source.find("</row>").unwrap() + "</row>".len();
    let container = SourceLoc::new("pages/a.tsx", 0, 0, row_start as u32, row_end as u32);
    let err = apply_patch(
        source,
        &PatchOp::ReorderChild {
            container: container.clone(),
            from_index: 0,
            to_index: 0,
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));

    let err = apply_patch(
        source,
        &PatchOp::InsertChild {
            parent: container,
            index: Some(0),
            jsx: "<box />".to_owned(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));

    let for_start = source.find("<For").unwrap();
    let for_end = source.find("</For>").unwrap() + "</For>".len();
    let for_loc = SourceLoc::new("pages/a.tsx", 0, 0, for_start as u32, for_end as u32);
    let err = apply_patch(source, &PatchOp::DeleteNode { target: for_loc }).unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));
}

#[test]
fn batch_ops_use_original_locations_and_commit_atomically() {
    let source = r#"const view = (
  <row gap={4}>
    <box w={100} h={50} />
    <text>old</text>
  </row>
);
"#;
    let row_start = source.find("<row").unwrap();
    let row_end = source.find("</row>").unwrap() + "</row>".len();
    let row = SourceLoc::new("pages/a.tsx", 0, 0, row_start as u32, row_end as u32);
    let box_loc = loc(source, "<box w={100} h={50} />");
    let text_loc = loc(source, "<text>old</text>");
    let output = apply_patches(
        source,
        &[
            PatchOp::SetLiteralProp {
                target: row.clone(),
                name: "gap".to_owned(),
                value: PropPatchValue::Number(12.0),
            },
            PatchOp::SetLiteralProp {
                target: box_loc,
                name: "w".to_owned(),
                value: PropPatchValue::Number(140.0),
            },
            PatchOp::SetTextContent {
                target: text_loc,
                text: "new".to_owned(),
            },
        ],
    )
    .unwrap();
    assert_eq!(
        output,
        source
            .replace("gap={4}", "gap={12}")
            .replace("w={100}", "w={140}")
            .replace("<text>old</text>", "<text>new</text>")
    );

    // An invalid op fails the whole batch, leaving the caller's source intact.
    let bad = apply_patches(
        source,
        &[
            PatchOp::SetLiteralProp {
                target: row,
                name: "gap".to_owned(),
                value: PropPatchValue::Number(12.0),
            },
            PatchOp::DeleteNode {
                target: SourceLoc::new("pages/a.tsx", 1, 0, 0, 1),
            },
        ],
    );
    assert!(bad.is_err());
}

#[test]
fn generate_readable_id_slugifies_and_deduplicates() {
    let source = r#"const v = <row><box id="login-flow" /><arrow from="login-flow-2" /></row>;"#;
    assert_eq!(generate_readable_id(source, "Login Flow"), "login-flow-3");
    assert_eq!(generate_readable_id(source, "new card"), "new-card");
}

#[test]
fn multibyte_prefix_does_not_break_byte_spans() {
    let source = r#"const é = "héllo"; const view = (
  <text>café</text>
);
"#;
    let target = loc(source, "<text>café</text>");
    let output = apply(
        source,
        PatchOp::SetTextContent {
            target,
            text: "naïve".to_owned(),
        },
    );
    assert_eq!(
        output,
        source.replace("<text>café</text>", "<text>naïve</text>")
    );
}

fn assert_parses_tsx(source: &str) {
    let allocator = oxc_allocator::Allocator::default();
    let parsed =
        oxc_parser::Source::from_str(source, oxc_span::SourceType::tsx(), &allocator).parse();
    assert!(
        parsed.diagnostics.is_empty(),
        "patched TSX failed to parse:\n{source}\n{:?}",
        parsed.diagnostics
    );
}

#[test]
fn delta_add_round_trip_and_adjacent_comment_removal() {
    let source = r#"const view = (
  <row gap={8}>
    <box id="card" w={100} h={50} />
  </row>
);
"#;
    let box_loc = loc(source, "<box id=\"card\" w={100} h={50} />");
    let added = apply_patches(
        source,
        &[
            PatchOp::SetLiteralProp {
                target: box_loc.clone(),
                name: "dx".to_owned(),
                value: PropPatchValue::Number(4.0),
            },
            PatchOp::SetLiteralProp {
                target: box_loc.clone(),
                name: "dy".to_owned(),
                value: PropPatchValue::Number(6.0),
            },
        ],
    )
    .unwrap();
    assert_eq!(
        added,
        source.replace(
            "<box id=\"card\" w={100} h={50} />",
            "<box id=\"card\" w={100} h={50} dx={4} dy={6} />"
        )
    );
    assert_parses_tsx(&added);
    let reset = apply_patches(
        &added,
        &[
            PatchOp::RemoveProp {
                target: loc(&added, "<box id=\"card\" w={100} h={50} dx={4} dy={6} />"),
                name: "dx".to_owned(),
            },
            PatchOp::RemoveProp {
                target: loc(&added, "<box id=\"card\" w={100} h={50} dx={4} dy={6} />"),
                name: "dy".to_owned(),
            },
        ],
    )
    .unwrap();
    assert_eq!(reset, source);

    let commented = "const view = <box /*a*/ dx={1} dy={2} />;\n";
    let box_loc = loc(commented, "<box /*a*/ dx={1} dy={2} />");
    let output = apply_patches(
        commented,
        &[
            PatchOp::RemoveProp {
                target: box_loc.clone(),
                name: "dx".to_owned(),
            },
            PatchOp::RemoveProp {
                target: box_loc,
                name: "dy".to_owned(),
            },
        ],
    )
    .unwrap();
    assert_eq!(output, "const view = <box /*a*/ />;\n");
    assert_parses_tsx(&output);
}

#[test]
fn delete_refuses_dynamic_props_spreads_and_repeated_contexts() {
    for source in [
        "const view = <row><box w={f()} /></row>;",
        "const view = <row><box {...props} /></row>;",
        "const view = <row><box><note fill={color()} /></box></row>;",
    ] {
        let start = source.find("<box").unwrap();
        let close = if source[start..].starts_with("<box><") {
            source.find("</box>").unwrap() + "</box>".len()
        } else {
            source[start..].find("/>").unwrap() + start + 2
        };
        let target = SourceLoc::new("pages/a.tsx", 0, 0, start as u32, close as u32);
        let err = apply_patch(source, &PatchOp::DeleteNode { target }).unwrap_err();
        assert!(
            matches!(err, PatchError::DynamicExpression { .. }),
            "source={source}, got={err}"
        );
    }

    let spread_expr = "const view = <row {...fn(<box />)} />;";
    let box_loc = loc(spread_expr, "<box />");
    let err = apply_patch(spread_expr, &PatchOp::DeleteNode { target: box_loc }).unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));

    let mapped = "const view = items.map((i) => <row><box /></row>);";
    let box_loc = loc(mapped, "<box />");
    let err = apply_patch(mapped, &PatchOp::DeleteNode { target: box_loc }).unwrap_err();
    assert!(matches!(err, PatchError::DynamicExpression { .. }));
}

#[test]
fn bare_boolean_update_emits_valid_tsx() {
    let source = "const view = <box bold />;\n";
    let box_loc = loc(source, "<box bold />");
    let updated = apply(
        source,
        PatchOp::SetLiteralProp {
            target: box_loc.clone(),
            name: "bold".to_owned(),
            value: PropPatchValue::Bool(false),
        },
    );
    assert_eq!(updated, "const view = <box bold={false} />;\n");
    assert_parses_tsx(&updated);
    let noop = apply(
        source,
        PatchOp::SetLiteralProp {
            target: box_loc,
            name: "bold".to_owned(),
            value: PropPatchValue::Bool(true),
        },
    );
    assert_eq!(noop, source);
}

#[test]
fn refuses_children_props_spreads_and_dynamic_inserted_jsx() {
    for source in [
        "const view = <row children={items()} />;",
        "const view = <row {...props} />;",
    ] {
        let row_loc = loc(
            source,
            source.split_once("= ").unwrap().1.trim_end_matches(';'),
        );
        let err = apply_patch(
            source,
            &PatchOp::InsertChild {
                parent: row_loc,
                index: None,
                jsx: "<box />".to_owned(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, PatchError::DynamicExpression { .. }));
    }

    for source in [
        "const view = <text {...props} />;",
        "const view = <text children={label()} />;",
    ] {
        let target = loc(
            source,
            source.split_once("= ").unwrap().1.trim_end_matches(';'),
        );
        let err = apply_patch(
            source,
            &PatchOp::SetTextContent {
                target,
                text: "new".to_owned(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, PatchError::DynamicExpression { .. }));
    }

    let source = "const view = <row></row>;";
    let row_loc = loc(source, "<row></row>");
    let err = apply_patch(
        source,
        &PatchOp::InsertChild {
            parent: row_loc.clone(),
            index: None,
            jsx: "<box /> /* trailing */".to_owned(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::InvalidJsx { .. }));

    for bad in ["<box>{count()}</box>", "<box {...props} />"] {
        let err = apply_patch(
            source,
            &PatchOp::InsertChild {
                parent: row_loc.clone(),
                index: None,
                jsx: bad.to_owned(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, PatchError::DynamicExpression { .. }));
    }
}

#[test]
fn detach_rejects_root_targets_and_mixed_files() {
    let source = "const a = <box />; const b = <canvas />;";
    let target = loc(source, "<box />");
    let canvas = loc(source, "<canvas />");
    let err = apply_patch(
        source,
        &PatchOp::DetachToCanvas {
            target,
            canvas,
            x: 1.0,
            y: 2.0,
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::InvalidTarget { .. }));

    let source = "const view = (<canvas><row><box /></row></canvas>);";
    let target = loc(source, "<box />");
    let mut canvas = loc(source, "<canvas><row><box /></row></canvas>");
    canvas.end_byte = source.find("</canvas>").unwrap() as u32 + "</canvas>".len() as u32;
    let other_file = SourceLoc::new("pages/b.tsx", 0, 0, canvas.start_byte, canvas.end_byte);
    let err = apply_patch(
        source,
        &PatchOp::DetachToCanvas {
            target,
            canvas: other_file,
            x: 1.0,
            y: 2.0,
        },
    )
    .unwrap_err();
    assert!(matches!(err, PatchError::FileMismatch { .. }));
}

#[test]
fn inline_insertion_does_not_add_layout_text_nodes() {
    let source = "const view = <row><note /></row>;\n";
    let row_loc = loc(source, "<row><note /></row>");
    let output = apply(
        source,
        PatchOp::InsertChild {
            parent: row_loc,
            index: None,
            jsx: "<box w={1} />".to_owned(),
        },
    );
    assert_eq!(
        output,
        "const view = <row><note /><box w={1} id=\"box-1\" /></row>;\n"
    );
    assert!(!output.contains("> <"));
    assert_parses_tsx(&output);
}

#[test]
fn batch_ids_are_unique_and_same_prop_writes_coalesce() {
    let source = "const view = <row></row>;\n";
    let row_loc = loc(source, "<row></row>");
    let inserted = apply_patches(
        source,
        &[
            PatchOp::InsertChild {
                parent: row_loc.clone(),
                index: None,
                jsx: "<box />".to_owned(),
            },
            PatchOp::InsertChild {
                parent: row_loc.clone(),
                index: None,
                jsx: "<box />".to_owned(),
            },
        ],
    )
    .unwrap();
    assert_eq!(
        inserted,
        "const view = <row><box id=\"box-1\" /><box id=\"box-2\" /></row>;\n"
    );

    let source = "const view = <box active />;\n";
    let box_loc = loc(source, "<box active />");
    let updated = apply_patches(
        source,
        &[
            PatchOp::SetLiteralProp {
                target: box_loc.clone(),
                name: "active".to_owned(),
                value: PropPatchValue::Bool(false),
            },
            PatchOp::SetLiteralProp {
                target: box_loc.clone(),
                name: "w".to_owned(),
                value: PropPatchValue::Number(4.0),
            },
        ],
    )
    .unwrap();
    assert_eq!(updated, "const view = <box active={false} w={4} />;\n");
    assert_parses_tsx(&updated);

    let replaced = apply_patches(
        source,
        &[
            PatchOp::SetLiteralProp {
                target: box_loc.clone(),
                name: "w".to_owned(),
                value: PropPatchValue::Number(1.0),
            },
            PatchOp::SetLiteralProp {
                target: box_loc,
                name: "w".to_owned(),
                value: PropPatchValue::Number(2.0),
            },
        ],
    )
    .unwrap();
    assert_eq!(replaced, "const view = <box active w={2} />;\n");
}

#[test]
fn preserves_comments_in_reorder_self_closing_and_expression_text() {
    let source = r#"const view = (
  <row>
    <box id="a" /> {/* a */}
    <note id="b" />
  </row>
);
"#;
    let container_start = source.find("<row>").unwrap();
    let container_end = source.find("</row>").unwrap() + "</row>".len();
    let container = SourceLoc::new(
        "pages/a.tsx",
        0,
        0,
        container_start as u32,
        container_end as u32,
    );
    let reordered = apply(
        source,
        PatchOp::ReorderChild {
            container,
            from_index: 0,
            to_index: 1,
        },
    );
    assert_eq!(
        reordered,
        r#"const view = (
  <row>
    <note id="b" />
    <box id="a" /> {/* a */}
  </row>
);
"#
    );
    assert_parses_tsx(&reordered);

    let canvas = "const view = (\n  <canvas /*keep*/ />\n);\n";
    let canvas_loc = loc(canvas, "<canvas /*keep*/ />");
    let inserted = apply(
        canvas,
        PatchOp::InsertChild {
            parent: canvas_loc,
            index: None,
            jsx: "<box id=\"x\" />".to_owned(),
        },
    );
    assert!(inserted.contains("/*keep*/"));
    assert!(inserted.contains("<box id=\"x\" />"));
    assert_parses_tsx(&inserted);

    let text = "const view = <text /*keep*/ />;\n";
    let text_loc = loc(text, "<text /*keep*/ />");
    let updated = apply(
        text,
        PatchOp::SetTextContent {
            target: text_loc,
            text: "new".to_owned(),
        },
    );
    assert!(updated.contains("/*keep*/"));
    assert!(updated.contains("new"));
    assert!(!updated.contains("/*keep*/ >"));
    assert_parses_tsx(&updated);

    let expr_text = "const view = <text>{/*keep*/ 'Hello'}</text>;\n";
    let text_loc = loc(expr_text, "<text>{/*keep*/ 'Hello'}</text>");
    let updated = apply(
        expr_text,
        PatchOp::SetTextContent {
            target: text_loc,
            text: "new".to_owned(),
        },
    );
    assert_eq!(updated, "const view = <text>{/*keep*/ \"new\"}</text>;\n");
    assert_parses_tsx(&updated);
}

#[test]
fn crlf_delete_and_template_literal_detach_preserve_bytes() {
    let source = "const view = (\r\n  <row>\r\n    <box id=\"a\" />\r\n    <text>x</text>\r\n  </row>\r\n);\r\n";
    let target = loc(source, "<box id=\"a\" />");
    let output = apply(source, PatchOp::DeleteNode { target });
    assert_eq!(output, source.replace("    <box id=\"a\" />\r\n", ""));
    assert!(!output.contains("\r\n\r\n"));
    assert_parses_tsx(&output);

    let template = "const view = (\n  <frame>\n    <row>\n      <col>\n        <box title={`A\nB`} />\n      </col>\n    </row>\n    <canvas />\n  </frame>\n);\n";
    let target = loc(template, "<box title={`A\nB`} />");
    let canvas = loc(template, "<canvas />");
    let output = apply(
        template,
        PatchOp::DetachToCanvas {
            target,
            canvas,
            x: 5.0,
            y: 6.0,
        },
    );
    assert!(output.contains("`A\nB`"), "{output}");
    assert_parses_tsx(&output);
}

#[test]
fn generated_ids_skip_entity_decoded_existing_ids() {
    let source = r#"const view = <row><box id="box&#45;1" /></row>;"#;
    let row_start = source.find("<row>").unwrap();
    let row_end = source.find("</row>").unwrap() + "</row>".len();
    let row = SourceLoc::new("pages/a.tsx", 0, 0, row_start as u32, row_end as u32);
    let output = apply(
        source,
        PatchOp::InsertChild {
            parent: row,
            index: None,
            jsx: "<box />".to_owned(),
        },
    );
    assert!(output.contains("id=\"box-2\""), "{output}");
}
