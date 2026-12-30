use serde_json::json;
use solidraw_core::{
    ElementKind, MermaidData, NodeId, PropValue, SceneGraph, SourceLoc, StructuralKey, Theme,
};
use solidraw_export::{ExportOptions, export_png, export_svg};
use solidraw_layout::LayoutEngine;

fn insert(graph: &mut SceneGraph, parent: NodeId, value: &serde_json::Value) {
    match value {
        serde_json::Value::String(text) => {
            let id = graph.create_text(text.as_str()).unwrap();
            graph.insert_before(parent, id, None).unwrap();
        }
        serde_json::Value::Array(parts) => {
            let kind = ElementKind::from_tag(parts[0].as_str().unwrap()).unwrap();
            let line = graph.next_id().raw();
            let loc = SourceLoc::new("pages/test.tsx", line, 0, 0, 0);
            let id = graph
                .create_element(kind, Some(StructuralKey::new(loc)))
                .unwrap();
            for (name, prop) in parts[1].as_object().unwrap() {
                graph
                    .set_prop(id, name.as_str(), PropValue::from(prop))
                    .unwrap();
            }
            for child in &parts[2..] {
                insert(graph, id, child);
            }
            graph.insert_before(parent, id, None).unwrap();
        }
        other => panic!("not an element: {other}"),
    }
}

const RAW_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" class="pele" width="200" height="100" viewBox="0 0 200 100">
<style>
  .pele-node rect { fill: var(--pele-surface); stroke: var(--pele-accent); }
  .pele-edge path { stroke: var(--pele-line); }
</style>
<g class="pele-node" data-id="api"><rect x="10" y="20" width="80" height="40"/></g>
<g class="pele-edge" data-id="e"><path d="M 90 40 L 150 40" fill="none"/></g>
</svg>"##;

fn scene_graph() -> SolidScene {
    let mut graph = SceneGraph::new();
    insert(
        &mut graph,
        NodeId::ROOT,
        &json!([
            "col",
            {"id": "page", "gap": 12},
            [
                "mermaid",
                {
                    "id": "diagram",
                    "css": ":scope { --pele-accent: #e03131; } .pele-node[data-id=\"api\"] rect { fill: #abcdef; }"
                }
            ],
            [
                "mermaid",
                {"id": "themed"}
            ]
        ]),
    );
    let diagram = graph.node_by_id("diagram").unwrap();
    let themed = graph.node_by_id("themed").unwrap();
    graph
        .set_mermaid(diagram, Some(MermaidData::rendered(RAW_SVG, 200.0, 100.0)))
        .unwrap();
    graph
        .set_mermaid(themed, Some(MermaidData::rendered(RAW_SVG, 200.0, 100.0)))
        .unwrap();
    let layout = LayoutEngine::new().layout(&graph).unwrap();
    SolidScene { graph, layout }
}

struct SolidScene {
    graph: SceneGraph,
    layout: solidraw_layout::LayoutResult,
}

fn rect_attr_for_data_id(svg: &str, data_id: &str, attr: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(svg).expect("valid svg");
    doc.descendants()
        .find(|node| {
            node.is_element()
                && node.tag_name().name() == "g"
                && node.attribute("data-id") == Some(data_id)
        })
        .and_then(|group| {
            group
                .descendants()
                .find(|node| node.is_element() && node.tag_name().name() == "rect")
        })
        .and_then(|rect| rect.attribute(attr).map(str::to_owned))
}

#[test]
fn svg_and_png_exports_inline_theme_and_author_css_in_light_and_dark() {
    let scene = scene_graph();
    let light = export_svg(
        &scene.graph,
        &scene.layout,
        ExportOptions::new().with_theme(Theme::Light),
    )
    .unwrap();
    assert!(!light.contains("var("), "unresolved var() in export");
    assert!(!light.contains("<style"), "style left in export");
    // First diagram carries author overrides.
    assert_eq!(
        rect_attr_for_data_id(&light, "api", "fill").as_deref(),
        Some("#abcdef")
    );
    assert_eq!(
        rect_attr_for_data_id(&light, "api", "stroke").as_deref(),
        Some("#e03131")
    );
    let light_tokens = Theme::Light.tokens();
    assert!(
        light.contains(&light_tokens.palette.blue.solid.to_hex())
            || light.contains(&light_tokens.palette.gray.solid.to_hex())
    );

    let dark = export_svg(
        &scene.graph,
        &scene.layout,
        ExportOptions::new().with_theme(Theme::Dark),
    )
    .unwrap();
    assert!(!dark.contains("var("), "unresolved var() in dark export");
    assert_ne!(light, dark, "light and dark exports must differ");
    let dark_tokens = Theme::Dark.tokens();
    assert!(
        dark.contains(&dark_tokens.canvas.to_hex())
            || dark.contains(&dark_tokens.palette.gray.soft.to_hex())
    );

    let png = export_png(
        &scene.graph,
        &scene.layout,
        ExportOptions::new()
            .with_theme(Theme::Light)
            .with_scale(1.0),
    )
    .unwrap();
    assert_eq!(&png.bytes[..8], b"\x89PNG\r\n\x1a\n");
    let mut reader = png::Decoder::new(std::io::Cursor::new(png.bytes.as_slice()))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut pixels).unwrap();
    pixels.truncate(info.buffer_size());
    let background = &pixels[..4];
    let non_background = pixels
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| *pixel != background)
        .count();
    assert!(
        non_background > 500,
        "PNG should contain rendered diagram pixels"
    );
}

#[test]
fn svg_export_renders_mermaid_error_card_with_message() {
    let mut graph = SceneGraph::new();
    insert(
        &mut graph,
        NodeId::ROOT,
        &json!(["mermaid", {"id": "broken"}]),
    );
    let id = graph.node_by_id("broken").unwrap();
    graph
        .set_mermaid_error(id, Some("Parse error on line 1".to_owned()))
        .unwrap();
    let layout = LayoutEngine::new().layout(&graph).unwrap();
    let svg = export_svg(&graph, &layout, ExportOptions::new()).unwrap();
    roxmltree::Document::parse(&svg).expect("valid error card SVG");
    assert!(
        svg.contains("Mermaid error"),
        "missing error title in {svg}"
    );
    assert!(
        svg.contains("Parse error on line 1"),
        "missing message in {svg}"
    );
}
