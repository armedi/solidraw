use solidraw_core::{
    Align, ArrowHead, ElementKind, FontFamily, JSX_DTS, Justify, PropName, Route, Shape, Side,
    Theme, jsx_dts,
};

#[test]
fn bundled_jsx_dts_declares_every_intrinsic_and_prop() {
    assert!(!JSX_DTS.is_empty());
    assert_eq!(jsx_dts(), JSX_DTS);
    assert!(JSX_DTS.contains("import type { Element as SolidElement } from \"solid-js\""));
    assert!(JSX_DTS.contains("export namespace JSX"));
    assert!(JSX_DTS.contains("export type PagesMeta"));

    for kind in ElementKind::INTRINSICS {
        let tag = format!("    {}: ", kind.as_str());
        assert!(
            JSX_DTS.contains(&tag),
            "missing intrinsic declaration for `{}`",
            kind.as_str()
        );
    }
    for legacy in ["geo: ", "stack: ", "rect: "] {
        assert!(
            !JSX_DTS.contains(legacy),
            "legacy tag `{legacy}` still present"
        );
    }
    for prop in PropName::KNOWN {
        let name = prop.as_str();
        assert!(
            JSX_DTS.contains(&format!("{name}?: ")) || JSX_DTS.contains(&format!("{name}: ")),
            "missing prop declaration for `{name}`"
        );
    }
}

#[test]
fn interface_props_cover_layout_features() {
    fn interface_block(name: &str) -> &str {
        let type_header = format!("export type {name} =");
        let interface_header = format!("export interface {name}");
        let start = JSX_DTS
            .find(&type_header)
            .or_else(|| JSX_DTS.find(&interface_header))
            .unwrap_or_else(|| panic!("missing declaration `{name}`"));
        let end = JSX_DTS[start..]
            .find("\n\n")
            .map(|offset| start + offset)
            .unwrap_or(JSX_DTS.len());
        &JSX_DTS[start..end]
    }

    for (interface, props) in [
        ("BoxProps", &["gap", "pad", "align", "justify"][..]),
        ("NoteProps", &["gap", "pad", "align", "justify", "wrap"][..]),
        ("TextProps", &["align"][..]),
        ("TableProps", &["w", "title", "striped", "borders"][..]),
        ("TableRowProps", &["footer", "section", "fill"][..]),
        (
            "ColumnDef",
            &["label", "w", "align", "font", "weight", "color"][..],
        ),
    ] {
        let block = interface_block(interface);
        for prop in props {
            assert!(
                block.contains(&format!("{prop}?: ")),
                "{interface} is missing `{prop}`:\n{block}"
            );
        }
    }
    assert!(
        interface_block("LayoutCommon").contains("\"data-overlay\"?: "),
        "LayoutCommon is missing data-overlay"
    );
}

#[test]
fn jsx_dts_unions_match_rust_semantic_enums() {
    fn assert_union(name: &str, values: &[&str]) {
        let line = JSX_DTS
            .lines()
            .find(|line| {
                line.trim_start()
                    .starts_with(&format!("export type {name} ="))
            })
            .unwrap_or_else(|| panic!("missing union `{name}`"));
        // Unions may span multiple lines for the palette color type.
        let block = if line.contains(';') {
            line.to_owned()
        } else {
            let start = JSX_DTS.find(line).unwrap();
            let rest = &JSX_DTS[start..];
            rest[..rest.find(';').unwrap()].to_owned()
        };
        for value in values {
            assert!(
                block.contains(&format!("\"{value}\"")),
                "union `{name}` is missing `{value}`"
            );
        }
    }
    assert_union(
        "Shape",
        &Shape::ALL.iter().map(|v| v.as_str()).collect::<Vec<_>>(),
    );
    assert_union(
        "Align",
        &Align::ALL.iter().map(|v| v.as_str()).collect::<Vec<_>>(),
    );
    assert_union(
        "Justify",
        &Justify::ALL.iter().map(|v| v.as_str()).collect::<Vec<_>>(),
    );
    assert_union(
        "Side",
        &Side::ALL.iter().map(|v| v.as_str()).collect::<Vec<_>>(),
    );
    assert_union(
        "Route",
        &Route::ALL.iter().map(|v| v.as_str()).collect::<Vec<_>>(),
    );
    assert_union(
        "ArrowHead",
        &ArrowHead::ALL
            .iter()
            .map(|v| v.as_str())
            .collect::<Vec<_>>(),
    );
    assert_union(
        "FontFamily",
        &FontFamily::ALL
            .iter()
            .map(|v| v.as_str())
            .collect::<Vec<_>>(),
    );
    assert_union(
        "TableBorders",
        &solidraw_core::TableBorders::ALL
            .iter()
            .map(|v| v.as_str())
            .collect::<Vec<_>>(),
    );
    assert_union("PaletteColor", solidraw_core::Palette::NAMES);
    let _ = Theme::Light;
}

#[test]
fn jsx_dts_enforces_the_single_way_schema() {
    fn block(name: &str) -> &'static str {
        let type_header = format!("export type {name} =");
        let interface_header = format!("export interface {name}");
        let start = JSX_DTS
            .find(&type_header)
            .or_else(|| JSX_DTS.find(&interface_header))
            .unwrap_or_else(|| panic!("missing declaration `{name}`"));
        let end = JSX_DTS[start..]
            .find("\n\n")
            .map(|offset| start + offset)
            .unwrap_or(JSX_DTS.len());
        &JSX_DTS[start..end]
    }

    for line in [
        "export type FontFamily = \"sans\" | \"mono\";",
        "export type Route = \"straight\" | \"elbow\" | \"curve\";",
        "export type FontSize = \"s\" | \"m\" | \"l\" | \"xl\";",
        "export type Weight = \"normal\" | \"medium\" | \"bold\";",
        "export type Endpoint = string | [number, number];",
        "export type Waypoints = [number, number][];",
        "export type TableBorders = \"rows\" | \"grid\" | \"none\";",
    ] {
        assert!(
            JSX_DTS.lines().any(|candidate| candidate.trim() == line),
            "missing canonical declaration `{line}`"
        );
    }
    for removed in [
        "onclick",
        "on:click",
        "dx?:",
        "dy?:",
        "Direction",
        "export type Point",
        "export type FlowProps",
        "    flow: ",
        "    thead: ",
        "    tbody: ",
        "    th: ",
        "    td: ",
    ] {
        assert!(
            !JSX_DTS.contains(removed),
            "removed schema spelling `{removed}` still present"
        );
    }
    let row = block("ContainerProps");
    for forbidden in ["fill?:", "stroke?:", "pad?:", "title?:"] {
        assert!(
            !row.contains(forbidden),
            "layout-only containers must not declare `{forbidden}`"
        );
    }
    assert!(block("GridProps").contains("cols?: "));
    assert!(block("TableProps").contains("columns: ColumnDef[];"));
    assert!(!block("BoxProps").contains("label?: "));
    let svg = block("SvgProps");
    assert!(!svg.contains("code?: ") && !svg.contains("src?: "));
    let mermaid = block("MermaidProps");
    assert!(mermaid.contains("css?: string;"));
    assert!(!mermaid.contains("code?: "));
    assert!(!mermaid.contains("source?: "));
    assert!(!mermaid.contains("src?: "));
    assert!(block("NoteProps").contains("anchor: string;"));
    assert!(!block("NoteProps").contains("anchor?:"));
    assert!(JSX_DTS.contains("onPointerDown?:"));
    assert!(JSX_DTS.contains("onDragStart?:"));
    assert!(JSX_DTS.contains("onClick?:"));

    assert_eq!(
        include_str!("../../../examples/solidraw-jsx.d.ts"),
        JSX_DTS,
        "examples/solidraw-jsx.d.ts must match the bundled typings"
    );
}
