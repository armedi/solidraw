use std::io::BufReader;

use base64::Engine as _;
use resvg::tiny_skia::{Color, Pixmap};
use serde_json::{Value, json};
use solidraw_core::{ElementKind, NodeId, PropValue, SceneGraph, SourceLoc, StructuralKey, Theme};
use solidraw_export::{ExportError, ExportOptions, export_png, export_svg};
use solidraw_layout::{LayoutEngine, LayoutResult};

fn build(roots: &Value) -> SceneGraph {
    let mut graph = SceneGraph::new();
    for root in roots.as_array().expect("a list of roots") {
        insert(&mut graph, NodeId::ROOT, root);
    }
    graph
}

fn insert(graph: &mut SceneGraph, parent: NodeId, value: &Value) {
    let id = match value {
        Value::String(text) => graph.create_text(text.as_str()).unwrap(),
        Value::Array(parts) => {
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
            id
        }
        other => panic!("not an element: {other}"),
    };
    graph.insert_before(parent, id, None).unwrap();
}

fn layout(graph: &SceneGraph) -> LayoutResult {
    LayoutEngine::new().layout(graph).unwrap()
}

fn png_data_uri() -> String {
    let mut pixmap = Pixmap::new(4, 4).unwrap();
    pixmap.fill(Color::from_rgba8(220, 38, 38, 255));
    let bytes = pixmap.encode_png().unwrap();
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn rich_scene(image_src: &str) -> SceneGraph {
    let roots = json!([
        ["frame", {
            "id": "board",
            "title": "Export Board",
            "w": 560,
            "pad": 16,
            "gap": 12
        },
            ["row", {
                "id": "toolbar",
                "w": "fill",
                "gap": 12,
                "align": "center"
            },
                ["box", {
                    "id": "rect",
                    "shape": "rect",
                    "w": 84,
                    "h": 44,
                    "fill": "blue",
                    "opacity": 0.85,
                    "rotation": 8
                }, "Rect"],
                ["box", {
                    "id": "pill",
                    "shape": "pill",
                    "w": 84,
                    "h": 40,
                    "fill": "green"
                }, "Pill"],
                ["box", {
                    "id": "diamond",
                    "shape": "diamond",
                    "w": 84,
                    "h": 84
                }, "Diamond"],
                ["box", {
                    "id": "ellipse",
                    "shape": "ellipse",
                    "w": 84,
                    "h": 60
                }, "Ellipse"],
                ["box", {
                    "id": "cylinder",
                    "shape": "cylinder",
                    "w": 84,
                    "h": 60
                }, "DB"]
            ],
            ["col", {
                "id": "details",
                "w": "fill",
                "gap": 10
            },
                ["text", {
                    "id": "wrapped",
                    "w": 220,
                    "size": "m"
                }, "A wrapped paragraph that spans multiple visual lines neatly."],
                ["row", {
                    "id": "diagram",
                    "gap": 24,
                    "align": "center"
                },
                    ["box", {"id": "start", "w": 90, "h": 44, "fill": "violet"}, "Start"],
                    ["box", {"id": "end", "w": 90, "h": 44, "fill": "teal"}, "End"],
                    ["arrow", {
                        "id": "elbow",
                        "from": "start",
                        "to": "end",
                        "route": "elbow",
                        "label": "elbow label",
                        "startHead": "circle",
                        "endHead": "arrow"
                    }]
                ]
            ]
        ],
        ["table", {
            "id": "metrics",
            "title": "Metrics",
            "w": 380,
            "fill": "white",
            "columns": [
                {"label": "Key"},
                {"label": "Value"}
            ]
        },
            ["tr", {},
                ["text", {}, "Alpha"],
                ["text", {}, "42"]
            ],
            ["tr", {"footer": true},
                ["text", {"colSpan": 2}, "Spanning footer"]
            ]
        ],
        ["note", {
            "id": "callout",
            "title": "Heads up",
            "anchor": "rect",
            "side": "bottom"
        }, "Anchored note with styled text."],
        ["svg", {
            "id": "icon",
            "w": 64,
            "h": 64
        }, "<svg viewBox=\"0 0 32 32\"><defs><linearGradient id=\"g\"><stop offset=\"0\" stop-color=\"#2563eb\"/></linearGradient></defs><circle cx=\"16\" cy=\"16\" r=\"12\" fill=\"url(#g)\"/></svg>"],
        ["image", {
            "id": "pixel",
            "w": 40,
            "h": 40,
            "src": image_src
        }],
        ["arrow", {
            "id": "curve",
            "from": "pill",
            "to": "cylinder",
            "route": "curve",
            "bend": 24,
            "label": "curve"
        }]
    ]);
    build(&roots)
}

fn options(theme: Theme) -> ExportOptions {
    ExportOptions {
        element_id: None,
        padding: 32.0,
        theme,
        scale: 1.0,
    }
}

fn parse_svg(svg: &str) -> roxmltree::Document<'_> {
    roxmltree::Document::parse(svg).unwrap_or_else(|error| panic!("invalid SVG: {error}\n{svg}"))
}

fn png_size(bytes: &[u8]) -> (u32, u32) {
    assert_eq!(
        &bytes[..8],
        &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
        "PNG signature"
    );
    assert_eq!(&bytes[12..16], b"IHDR", "first PNG chunk must be IHDR");
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    assert!(width > 0 && height > 0);
    (width, height)
}

fn decode_png(bytes: &[u8]) -> (u32, u32, Vec<u8>) {
    let decoder = png::Decoder::new(BufReader::new(std::io::Cursor::new(bytes)));
    let mut reader = decoder.read_info().unwrap();
    let mut buffer = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut buffer).unwrap();
    assert_eq!(info.color_type, png::ColorType::Rgba);
    assert_eq!(info.bit_depth, png::BitDepth::Eight);
    buffer.truncate(info.buffer_size());
    (info.width, info.height, buffer)
}

fn assert_non_blank(png: &[u8]) {
    let (width, height, pixels) = decode_png(png);
    let first = [pixels[0], pixels[1], pixels[2], pixels[3]];
    let mut different = 0usize;
    for pixel in pixels.as_chunks::<4>().0 {
        let delta = (0..4)
            .map(|index| u8::abs_diff(pixel[index], first[index]))
            .max()
            .unwrap();
        if delta > 16 {
            different += 1;
        }
    }
    assert!(
        different > 50,
        "expected non-blank PNG ({width}x{height}), only {different} pixels differ from corner"
    );
}

#[test]
fn rich_scene_exports_svg_and_png_in_light_and_dark_themes() {
    let graph = rich_scene(&png_data_uri());
    let solved = layout(&graph);
    let light_options = options(Theme::Light);
    let dark_options = options(Theme::Dark);

    let light_svg = export_svg(&graph, &solved, &light_options).unwrap();
    let dark_svg = export_svg(&graph, &solved, &dark_options).unwrap();

    for svg in [&light_svg, &dark_svg] {
        let doc = parse_svg(svg);
        assert_eq!(doc.root_element().tag_name().name(), "svg");
        let tags: Vec<&str> = doc
            .descendants()
            .filter(|node| node.is_element())
            .map(|node| node.tag_name().name())
            .collect();
        for expected in [
            "svg", "rect", "polygon", "ellipse", "path", "text", "image", "circle", "line",
        ] {
            assert!(tags.contains(&expected), "missing <{expected}> in SVG");
        }
    }
    assert_ne!(light_svg, dark_svg);
    assert!(light_svg.contains("#f8fafc"));
    assert!(dark_svg.contains("#0b1220"));
    assert!(light_svg.contains("#dbeafe"));
    assert!(dark_svg.contains("#172554"));
    assert!(light_svg.contains("opacity=\"0.85\""));
    assert!(light_svg.contains("transform=\"rotate(8 "));
    assert!(light_svg.contains("Export Board"));
    assert!(light_svg.contains("Spanning footer"));
    assert!(light_svg.contains("elbow label"));
    assert!(light_svg.contains("curve"));
    assert!(light_svg.contains("clipPath"));

    for opts in [&light_options, &dark_options] {
        let png = export_png(&graph, &solved, opts).unwrap();
        let (width, height) = png_size(&png.bytes);
        assert_eq!((width, height), (png.width, png.height));
        assert_eq!((png.width(), png.height()), (width, height));
        assert_eq!(png.data(), png.bytes.as_slice());
        assert_non_blank(&png.bytes);
        let expected_w = (solved.bounds.w + 64.0).ceil() as u32;
        let expected_h = (solved.bounds.h + 64.0).ceil() as u32;
        assert_eq!((width, height), (expected_w, expected_h));
    }
}

#[test]
fn svg_output_is_deterministic() {
    let image = png_data_uri();
    let graph_a = rich_scene(&image);
    let layout_a = layout(&graph_a);
    let graph_b = rich_scene(&image);
    let layout_b = layout(&graph_b);
    let opts = options(Theme::Light);

    let first = export_svg(&graph_a, &layout_a, &opts).unwrap();
    let second = export_svg(&graph_a, &layout_a, &opts).unwrap();
    let rebuilt = export_svg(&graph_b, &layout_b, &opts).unwrap();
    assert_eq!(first, second);
    assert_eq!(first, rebuilt);
}

#[test]
fn element_selection_crops_and_lone_frame_ignores_padding() {
    let graph = rich_scene(&png_data_uri());
    let solved = layout(&graph);

    let pill = graph.node_by_id("pill").unwrap();
    let pill_rect = solved.get(pill).unwrap().rect;
    let board = graph.node_by_id("board").unwrap();
    let board_rect = solved.get(board).unwrap().rect;

    let unpadded = ExportOptions {
        element_id: Some("pill".into()),
        padding: 0.0,
        theme: Theme::Light,
        scale: 1.0,
    };
    let padded = ExportOptions {
        padding: 16.0,
        ..unpadded.clone()
    };
    let p0 = export_png(&graph, &solved, &unpadded).unwrap();
    let p16 = export_png(&graph, &solved, &padded).unwrap();
    assert_eq!(
        (p0.width, p0.height),
        (pill_rect.w.ceil() as u32, pill_rect.h.ceil() as u32)
    );
    assert_eq!(
        (p16.width, p16.height),
        (
            (pill_rect.w + 32.0).ceil() as u32,
            (pill_rect.h + 32.0).ceil() as u32
        )
    );
    assert!(p0.width < p16.width);
    assert_non_blank(&p0.bytes);

    let lone_frame = ExportOptions {
        element_id: Some("board".into()),
        padding: 48.0,
        theme: Theme::Light,
        scale: 1.0,
    };
    let frame_png = export_png(&graph, &solved, &lone_frame).unwrap();
    assert_eq!(
        (frame_png.width, frame_png.height),
        (board_rect.w.ceil() as u32, board_rect.h.ceil() as u32)
    );
    let frame_svg = export_svg(&graph, &solved, &lone_frame).unwrap();
    let doc = parse_svg(&frame_svg);
    let view_box = doc.root_element().attribute("viewBox").unwrap();
    let numbers: Vec<f64> = view_box
        .split_whitespace()
        .map(|part| part.parse().unwrap())
        .collect();
    assert!((numbers[0] - board_rect.x).abs() < 0.01);
    assert!((numbers[1] - board_rect.y).abs() < 0.01);
    assert!((numbers[2] - board_rect.w).abs() < 0.01);
    assert!((numbers[3] - board_rect.h).abs() < 0.01);
    // Selecting a frame does not draw unrelated siblings into its viewport.
    assert!(!frame_svg.contains("Spanning footer"));

    let missing = ExportOptions {
        element_id: Some("does-not-exist".into()),
        ..unpadded.clone()
    };
    assert!(matches!(
        export_svg(&graph, &solved, &missing),
        Err(ExportError::UnknownElement(_))
    ));
}

#[test]
fn rotation_expands_selection_bounds() {
    let roots = json!([["box", {"id": "a", "w": 300, "h": 20, "rotation": 90, "fill": "red"}]]);
    let graph = build(&roots);
    let solved = layout(&graph);

    let tight = ExportOptions {
        element_id: Some("a".into()),
        padding: 0.0,
        theme: Theme::Light,
        scale: 1.0,
    };
    let tight_png = export_png(&graph, &solved, &tight).unwrap();
    assert_eq!((tight_png.width, tight_png.height), (20, 300));
    assert_non_blank(&tight_png.bytes);

    let padded = ExportOptions {
        padding: 32.0,
        ..tight.clone()
    };
    let padded_png = export_png(&graph, &solved, &padded).unwrap();
    assert_eq!((padded_png.width, padded_png.height), (84, 364));
    assert_non_blank(&padded_png.bytes);
}

#[test]
fn scale_doubles_png_dimensions_and_svg_ignores_scale() {
    let graph = rich_scene(&png_data_uri());
    let solved = layout(&graph);
    let base = ExportOptions {
        element_id: Some("pill".into()),
        padding: 0.0,
        theme: Theme::Light,
        scale: 1.0,
    };
    let scaled = ExportOptions {
        scale: 2.0,
        ..base.clone()
    };
    let p1 = export_png(&graph, &solved, &base).unwrap();
    let p2 = export_png(&graph, &solved, &scaled).unwrap();
    assert_eq!((p2.width, p2.height), (p1.width * 2, p1.height * 2));
    assert_eq!(png_size(&p2.bytes), (p2.width, p2.height));
    assert_non_blank(&p2.bytes);

    let s1 = export_svg(&graph, &solved, &base).unwrap();
    let s2 = export_svg(&graph, &solved, &scaled).unwrap();
    assert_eq!(s1, s2);

    let roots = json!([["box", {"id": "wide", "w": 1000, "h": 50}]]);
    let wide_graph = build(&roots);
    let wide_solved = layout(&wide_graph);
    let fractional = ExportOptions {
        element_id: Some("wide".into()),
        padding: 0.0,
        theme: Theme::Light,
        scale: 1.1,
    };
    let fractional_png = export_png(&wide_graph, &wide_solved, &fractional).unwrap();
    assert_eq!((fractional_png.width, fractional_png.height), (1100, 55));
    assert_eq!(png_size(&fractional_png.bytes), (1100, 55));
}

#[test]
fn text_escaping_and_exact_wrapped_lines_are_preserved() {
    let roots = json!([
        ["text", {
            "w": 90,
            "size": "m",
            "color": "red"
        }, "A & B <tag>  double spaced text that wraps"]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    let doc = parse_svg(&svg);
    let texts: Vec<&str> = doc
        .descendants()
        .filter(|node| node.is_element() && node.tag_name().name() == "text")
        .filter_map(|node| node.text())
        .collect();
    let text_node = graph.root().children()[0];
    let lines = &solved.get(text_node).unwrap().text_lines;
    assert!(lines.len() > 1, "expected wrapped text");
    assert_eq!(texts.len(), lines.len());
    let expected: Vec<&str> = lines.iter().map(|line| line.text.as_str()).collect();
    assert_eq!(texts, expected);
    assert!(svg.contains("&amp;"));
    assert!(svg.contains("&lt;tag&gt;"));
    assert!(svg.contains("xml:space=\"preserve\""));
}

#[test]
fn image_paths_embed_as_data_uris_and_missing_assets_use_placeholder() {
    let mut pixmap = Pixmap::new(3, 3).unwrap();
    pixmap.fill(Color::from_rgba8(37, 99, 235, 255));
    let bytes = pixmap.encode_png().unwrap();
    let path =
        std::env::temp_dir().join(format!("solidraw-export-test-{}.png", std::process::id()));
    std::fs::write(&path, bytes).unwrap();
    let fake = std::env::temp_dir().join(format!(
        "solidraw-export-test-{}-fake.png",
        std::process::id()
    ));
    std::fs::write(&fake, b"not an image").unwrap();
    let path_text = path.to_string_lossy().to_string();
    let fake_text = fake.to_string_lossy().to_string();
    let roots = json!([
        ["image", {"id": "fileimg", "w": 30, "h": 30, "src": path_text}],
        ["image", {"id": "missing", "w": 30, "h": 30, "src": "/definitely/not/here.png"}],
        ["image", {"id": "fake", "w": 30, "h": 30, "src": fake_text}]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    parse_svg(&svg);
    assert!(svg.contains("data:image/png;base64,"));
    assert!(svg.contains("data-src="));
    assert_eq!(svg.matches("<image ").count(), 1);
    assert!(!svg.contains("not an image"));
    assert!(svg.contains("<line"));
    let png = export_png(&graph, &solved, ExportOptions::default()).unwrap();
    assert_non_blank(&png.bytes);
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(fake);
}

#[test]
fn selected_table_keeps_header_tint_and_table_text_color() {
    let roots = json!([[
        "table",
        {"id": "table", "color": "red", "columns": [{"label": "Header"}]},
        ["tr", {}, ["text", {"id": "h"}, "Body"]]
    ]]);
    let graph = build(&roots);
    let solved = layout(&graph);
    let opts = ExportOptions::default()
        .with_element_id("table")
        .with_padding(0.0);
    let svg = export_svg(&graph, &solved, &opts).unwrap();
    parse_svg(&svg);
    assert!(svg.contains("#dbeafe"), "header tint should be preserved");
    assert!(
        svg.contains("#991b1b"),
        "table red text color should be inherited"
    );
    let png = export_png(&graph, &solved, &opts).unwrap();
    assert_non_blank(&png.bytes);
}

#[test]
fn table_chrome_matches_border_modes_and_themes() {
    let make = |borders: &str, theme: Theme| {
        let roots = json!([[
            "table", {
                "id": "t",
                "title": "Quarterly",
                "columns": [
                    {"label": "Item", "color": "green"},
                    {"label": "Amount", "align": "end"}
                ],
                "striped": true,
                "borders": borders
            },
            ["tr", {}, ["text", {}, "Alpha"], ["text", {}, "10"]],
            ["tr", {"section": true}, ["text", {}, "Group"]],
            ["tr", {"fill": "blue"}, ["text", {}, "Filled"], ["text", {}, "20"]],
            ["tr", {"footer": true}, ["text", {"colSpan": 2}, "Total 30"]],
            ["tr", {"footer": true}, ["text", {"colSpan": 2}, "Tax included"]]
        ]]);
        let graph = build(&roots);
        let solved = layout(&graph);
        let svg = export_svg(&graph, &solved, options(theme)).unwrap();
        parse_svg(&svg);
        let png = export_png(&graph, &solved, options(theme)).unwrap();
        assert_non_blank(&png.bytes);
        (graph, solved, svg)
    };
    let (_, _, grid_light) = make("grid", Theme::Light);
    let (_, _, rows_light) = make("rows", Theme::Light);
    let (_, _, none_light) = make("none", Theme::Light);
    let (_, _, grid_dark) = make("grid", Theme::Dark);
    let rules = |svg: &str| svg.matches("fill=\"#cbd5e1\"").count();
    assert!(rules(&grid_light) > rules(&rows_light));
    assert!(rules(&rows_light) > rules(&none_light));
    assert!(grid_light.contains("fill=\"#dbeafe\""), "header/fill tint");
    assert!(
        grid_light.contains("fill=\"#e2e8f0\""),
        "section/title tint"
    );
    assert!(grid_light.contains("fill=\"#f8fafc\""), "stripe tint");
    assert!(
        grid_light.contains("fill=\"#166534\""),
        "column header color"
    );
    assert!(
        grid_light.contains("fill=\"#64748b\""),
        "strong footer rule"
    );
    assert_eq!(
        grid_light.matches("fill=\"#64748b\"").count(),
        1,
        "only the first footer row gets the strong top rule"
    );
    assert!(
        grid_light
            .rfind("fill=\"#64748b\"")
            .expect("strong footer rule")
            > grid_light.find("Total 30").expect("footer cell text"),
        "rules paint above cell content"
    );
    assert!(grid_dark.contains("fill=\"#172554\""), "dark header band");
    assert!(grid_dark.contains("fill=\"#172236\""), "dark section tint");
    assert!(grid_dark.contains("fill=\"#0b1220\""), "dark stripe tint");
}

#[test]
fn table_column_color_inherits_through_layout_container_cells() {
    // Build manually so the <col> cell can hold literal text content.
    let mut graph = build(
        &json!([["table", {"id": "t", "columns": [{"color": "green"}]},
        ["tr", {}, ["col", {}]]]]),
    );
    let table = graph.node_by_id("t").unwrap();
    let row = graph.first_child(table).unwrap();
    let cell = graph.first_child(row).unwrap();
    let text = graph.create_text("Alpha").unwrap();
    graph.insert_before(cell, text, None).unwrap();
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    parse_svg(&svg);
    assert!(
        svg.contains("fill=\"#166534\""),
        "column color should reach literal text inside a layout container cell"
    );
}

#[test]
fn invalid_options_and_duplicate_ids_are_rejected() {
    let roots = json!([
        ["box", {"id": "same"}, "A"],
        ["box", {"id": "same"}, "B"]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);

    let duplicate = ExportOptions::default().with_element_id("same");
    assert!(matches!(
        export_svg(&graph, &solved, &duplicate),
        Err(ExportError::AmbiguousElement { count: 2, .. })
    ));

    let bad_scale = ExportOptions::default().with_scale(0.0);
    assert!(matches!(
        export_png(&graph, &solved, &bad_scale),
        Err(ExportError::InvalidScale(_))
    ));
    let bad_padding = ExportOptions::default().with_padding(-1.0);
    assert!(matches!(
        export_svg(&graph, &solved, &bad_padding),
        Err(ExportError::InvalidPadding(_))
    ));
    let empty_id = ExportOptions::default().with_element_id("");
    assert!(matches!(
        export_svg(&graph, &solved, &empty_id),
        Err(ExportError::UnknownElement(_))
    ));
}

#[test]
fn all_arrowhead_kinds_render_without_nan() {
    let roots = json!([
        ["row", {"id": "r", "gap": 20},
            ["box", {"id": "a", "w": 60, "h": 32}, "A"],
            ["box", {"id": "b", "w": 60, "h": 32}, "B"],
            ["box", {"id": "c", "w": 60, "h": 32}, "C"],
            ["box", {"id": "d", "w": 60, "h": 32}, "D"],
            ["box", {"id": "e", "w": 60, "h": 32}, "E"],
            ["box", {"id": "f", "w": 60, "h": 32}, "F"]
        ],
        ["arrow", {"from": "a", "to": "b", "startHead": "arrow", "endHead": "triangle"}],
        ["arrow", {"from": "b", "to": "c", "startHead": "circle", "endHead": "diamond"}],
        ["arrow", {"from": "c", "to": "d", "startHead": "bar", "endHead": "none"}],
        ["arrow", {"from": "d", "to": "d", "route": "curve", "label": "self"}]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    parse_svg(&svg);
    assert!(!svg.contains("NaN"));
    assert!(!svg.contains("inf"));
    assert!(
        svg.matches("<polygon").count() >= 2,
        "triangle and diamond heads"
    );
    assert!(svg.matches("<circle ").count() >= 1, "circle head");
    assert!(svg.matches("<line ").count() >= 1, "bar head");
    assert!(svg.matches("stroke-linecap=\"round\"").count() >= 2);
    let png = export_png(&graph, &solved, ExportOptions::default()).unwrap();
    assert_non_blank(&png.bytes);

    let arrow_roots = json!([[
        "arrow",
        {
            "id": "a",
            "from": [0, 0],
            "to": [120, 0],
            "route": "straight",
            "endHead": "triangle"
        }
    ]]);
    let arrow_graph = build(&arrow_roots);
    let arrow_solved = layout(&arrow_graph);
    let tight = ExportOptions {
        element_id: Some("a".into()),
        padding: 0.0,
        theme: Theme::Light,
        scale: 1.0,
    };
    let arrow_svg = export_svg(&arrow_graph, &arrow_solved, &tight).unwrap();
    let doc = parse_svg(&arrow_svg);
    let view_box = doc.root_element().attribute("viewBox").unwrap();
    let values: Vec<f64> = view_box
        .split_whitespace()
        .map(|part| part.parse().unwrap())
        .collect();
    assert!(
        (values[3] - 8.0).abs() < 0.01,
        "arrowhead height in viewBox"
    );
    let arrow_png = export_png(&arrow_graph, &arrow_solved, &tight).unwrap();
    assert_eq!((arrow_png.width, arrow_png.height), (120, 8));
    assert_non_blank(&arrow_png.bytes);
}

#[test]
fn svg_fragments_are_embedded_with_scoped_ids_and_malformed_input_stays_valid() {
    let roots = json!([
        ["svg", {
            "id": "one",
            "w": 40,
            "h": 40
        }, "<defs><linearGradient id=\"g\"><stop offset=\"0\" stop-color=\"#ff0000\"/></linearGradient></defs><rect width=\"40\" height=\"40\" fill=\"url(#g)\"/>"],
        ["svg", {
            "id": "two",
            "w": 40,
            "h": 40
        }, "<circle cx=\"20\" cy=\"20\" r=\"10\" fill=\"#00ff00\"/>"]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    parse_svg(&svg);
    assert!(svg.contains("id=\"n1-g\""));
    assert!(svg.contains("url(#n1-g)"));
    assert!(svg.contains("<circle"));

    let bad_roots = json!([
        ["svg", {"w": 40, "h": 40}, "<circle cx=\"1\""]
    ]);
    let bad_graph = build(&bad_roots);
    let bad_solved = layout(&bad_graph);
    let bad_svg = export_svg(&bad_graph, &bad_solved, ExportOptions::default()).unwrap();
    parse_svg(&bad_svg);
}

#[test]
fn nested_svg_preserves_root_attributes_and_sanitizes_unsafe_content() {
    let roots = json!([
        ["svg", {
            "id": "nested",
            "w": 40,
            "h": 40
        }, "<svg viewBox='0 0 40 40'><svg><rect width='30' height='30'/></svg></svg>"],
        ["svg", {
            "id": "stroke",
            "w": 40,
            "h": 40
        }, "<svg viewBox='0 0 40 40' fill='none' stroke='blue'><path d='M0 0L40 40'/></svg>"],
        ["svg", {
            "id": "unsafe",
            "w": 20,
            "h": 20
        }, "<svg viewBox='0 0 20 20'><script>alert(1)</script><style>rect{fill:red}</style><rect width='10' height='10' onclick='alert(1)' fill='url(https://evil.test/x)'/><a href='https://evil.test'><circle r='5'/></a></svg>"]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);

    let nested_svg = export_svg(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("nested"),
    )
    .unwrap();
    parse_svg(&nested_svg);
    let nested_png = export_png(
        &graph,
        &solved,
        ExportOptions::default()
            .with_element_id("nested")
            .with_padding(0.0),
    )
    .unwrap();
    assert_non_blank(&nested_png.bytes);

    let stroke_png = export_png(
        &graph,
        &solved,
        ExportOptions::default()
            .with_element_id("stroke")
            .with_padding(0.0),
    )
    .unwrap();
    let (_, _, pixels) = decode_png(&stroke_png.bytes);
    let blue_pixels = pixels
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| pixel[2] > 180 && pixel[0] < 120)
        .count();
    assert!(
        blue_pixels > 10,
        "root stroke attribute should paint the path"
    );

    let unsafe_svg = export_svg(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("unsafe"),
    )
    .unwrap();
    let doc = parse_svg(&unsafe_svg);
    let text = unsafe_svg.to_ascii_lowercase();
    assert!(!text.contains("script"));
    assert!(!text.contains("alert"));
    assert!(!text.contains("style"));
    assert!(!text.contains("onclick"));
    assert!(!text.contains("evil.test"));
    assert!(!text.contains("href=\"http"));
    assert!(
        doc.descendants()
            .any(|node| node.is_element() && node.tag_name().name() == "rect")
    );
}

#[test]
fn node_without_public_id_stays_renderable() {
    let roots = json!([["box", {"w": 80, "h": 40}, "Anonymous"]]);
    let graph = build(&roots);
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    parse_svg(&svg);
    assert!(svg.contains("<rect"));
    assert!(!svg.contains("data-id="));
    let png = export_png(&graph, &solved, ExportOptions::default()).unwrap();
    assert_non_blank(&png.bytes);
    assert!(matches!(
        export_svg(
            &graph,
            &solved,
            ExportOptions::default().with_element_id("anonymous")
        ),
        Err(ExportError::UnknownElement(_))
    ));
}

#[test]
fn embedded_image_and_svg_fragment_rasterize_their_content() {
    let data_uri = png_data_uri();
    let roots = json!([
        ["image", {"id": "red", "w": 8, "h": 8, "src": data_uri}],
        ["svg", {
            "id": "blue",
            "w": 16,
            "h": 16
        }, "<circle cx=\"8\" cy=\"8\" r=\"7\" fill=\"#2563eb\"/>"]
    ]);
    let graph = build(&roots);
    let solved = layout(&graph);

    let red = export_png(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("red"),
    )
    .unwrap();
    let (_, _, pixels) = decode_png(&red.bytes);
    let red_pixels = pixels
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| pixel[0] > 180 && pixel[1] < 80 && pixel[2] < 80)
        .count();
    assert!(red_pixels > 10, "expected visible red image pixels");

    let blue = export_png(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("blue"),
    )
    .unwrap();
    let (_, _, pixels) = decode_png(&blue.bytes);
    let blue_pixels = pixels
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| pixel[2] > 180 && pixel[0] < 120)
        .count();
    assert!(
        blue_pixels > 20,
        "expected visible blue SVG fragment pixels"
    );
}

#[test]
fn text_background_and_border_are_exported() {
    let graph = build(&json!([
        ["text", {"id": "t", "fill": "#ffff00", "stroke": "#ff0000", "radius": 4}, "Beta"],
        ["text", {"id": "plain"}, "Beta"]
    ]));
    let solved = layout(&graph);
    let svg = |id: &str| {
        export_svg(
            &graph,
            &solved,
            ExportOptions::default().with_element_id(id),
        )
        .unwrap()
    };
    let badge = svg("t");
    assert!(
        badge.contains("#ffff00") && badge.contains("#ff0000"),
        "{badge}"
    );
    // Only the page background is a rectangle for undecorated text.
    assert_eq!(svg("plain").matches("<rect").count(), 1);
}

#[test]
fn a_selected_rotated_frame_is_exported_whole() {
    let graph = build(&json!([["canvas", {},
        ["frame", {"id": "f", "x": 20, "y": 200, "w": 300, "h": 40, "rotation": 90}]]]));
    let solved = layout(&graph);
    let options = ExportOptions {
        element_id: Some("f".to_owned()),
        scale: 1.0,
        ..ExportOptions::default()
    };
    let png = export_png(&graph, &solved, &options).unwrap();
    // Turning may leave a sliver of rounding, which a pixel is added for.
    assert!(
        (40..=41).contains(&png.width) && (300..=301).contains(&png.height),
        "{}x{}",
        png.width,
        png.height
    );
}

#[test]
fn a_selected_slanted_frame_shows_nothing_outside_its_border() {
    let export = |arrow_y: Option<i32>| {
        let mut frame = vec![
            json!("frame"),
            json!({"id": "f", "x": 200, "y": 200, "w": 300, "h": 40, "rotation": 45}),
        ];
        frame.extend(arrow_y.map(|y| {
            json!(["arrow", {"from": [120, y], "to": [180, y],
                "route": "straight"}])
        }));
        let graph = build(&json!([["canvas", {}, frame]]));
        let solved = layout(&graph);
        let options = ExportOptions {
            element_id: Some("f".to_owned()),
            scale: 1.0,
            ..ExportOptions::default()
        };
        decode_png(&export_png(&graph, &solved, &options).unwrap().bytes)
    };
    let empty = export(None);
    assert!(export(Some(20)) != empty, "an arrow inside is drawn");
    assert!(export(Some(-60)) == empty, "an arrow outside is not");
}

#[test]
fn image_accepts_svg_file_sources() {
    let path = std::env::temp_dir().join(format!(
        "solidraw-export-test-{}-vector.svg",
        std::process::id()
    ));
    std::fs::write(
        &path,
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><style>.dot{fill:#2563eb}</style><circle class="dot" cx="10" cy="10" r="8"/></svg>"##,
    )
    .unwrap();
    let path_text = path.to_string_lossy().to_string();
    let graph = build(&json!([
        ["image", {"id": "pic", "w": 40, "h": 40, "src": path_text}]
    ]));
    let solved = layout(&graph);
    let svg = export_svg(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("pic"),
    )
    .unwrap();
    parse_svg(&svg);
    let marker = "data:image/svg+xml;base64,";
    let start = svg
        .find(marker)
        .expect("svg image is embedded as a data URI")
        + marker.len();
    let end = start + svg[start..].find('"').unwrap();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&svg[start..end])
        .unwrap();
    let decoded = String::from_utf8(decoded).unwrap();
    assert!(
        decoded.contains("<style>.dot{fill:#2563eb}</style>"),
        "{decoded}"
    );
    assert!(svg.contains("data-src="), "{svg}");
    let png = export_png(
        &graph,
        &solved,
        ExportOptions::default()
            .with_element_id("pic")
            .with_padding(0.0),
    )
    .unwrap();
    let (_, _, pixels) = decode_png(&png.bytes);
    let blue_pixels = pixels
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| pixel[2] > 180 && pixel[0] < 120)
        .count();
    assert!(blue_pixels > 20, "expected visible blue SVG image pixels");
    let _ = std::fs::remove_file(path);
}

#[test]
fn svg_uses_inline_children_only() {
    let graph = build(&json!([[
        "svg",
        {
            "id": "inline",
            "w": 40,
            "h": 40,
            "src": "/definitely/not/here.png",
            "code": "<circle cx=\"20\" cy=\"20\" r=\"10\" fill=\"#ff0000\"/>"
        },
        "<circle cx=\"20\" cy=\"20\" r=\"10\" fill=\"#00ff00\"/>"
    ]]));
    let solved = layout(&graph);
    let svg = export_svg(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("inline"),
    )
    .unwrap();
    parse_svg(&svg);
    assert!(svg.contains("#00ff00"), "{svg}");
    assert!(!svg.contains("#ff0000"), "{svg}");
}

#[test]
fn box_ignores_label_and_renders_children() {
    let graph = build(&json!([[
        "box",
        {"id": "b", "label": "IGNORED", "w": 80, "h": 40},
        "SHOWN"
    ]]));
    let solved = layout(&graph);
    let svg = export_svg(
        &graph,
        &solved,
        ExportOptions::default().with_element_id("b"),
    )
    .unwrap();
    parse_svg(&svg);
    assert!(svg.contains("SHOWN"), "{svg}");
    assert!(!svg.contains("IGNORED"), "{svg}");
}

#[test]
fn layout_only_containers_draw_no_fill_stroke_or_padding() {
    let graph = build(&json!([
        ["row", {"id": "r", "fill": "red", "stroke": "blue", "pad": 20}, "row text"],
        ["col", {"id": "c", "fill": "red", "stroke": "blue", "pad": 20}, "col text"],
        ["grid", {"id": "g", "fill": "red", "stroke": "blue", "pad": 20}, "grid text"]
    ]));
    let solved = layout(&graph);
    let svg = export_svg(&graph, &solved, ExportOptions::default()).unwrap();
    parse_svg(&svg);
    // Only the page background is a rectangle; no container chrome is drawn.
    assert_eq!(svg.matches("<rect").count(), 1, "{svg}");
    for text in ["row text", "col text", "grid text"] {
        assert!(svg.contains(text), "missing {text}: {svg}");
    }
}
