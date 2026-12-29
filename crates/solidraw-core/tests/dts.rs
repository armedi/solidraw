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
    for legacy in ["geo: ", "stack: ", "mermaid: ", "rect: "] {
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
        "Direction",
        &solidraw_core::Direction::ALL
            .iter()
            .map(|v| v.as_str())
            .collect::<Vec<_>>(),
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
    assert_union("PaletteColor", solidraw_core::Palette::NAMES);
    let _ = Theme::Light;
}
