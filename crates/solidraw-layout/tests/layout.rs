mod common;

use solidraw_core::{ElementKind, NodeId, PropValue, Rect, SceneGraph};
use solidraw_layout::{ComputedLayout, HEADER_VERTICAL_PADDING, LayoutEngine, LayoutResult};

fn elem(
    graph: &mut SceneGraph,
    parent: NodeId,
    kind: ElementKind,
    props: &[(&str, PropValue)],
) -> NodeId {
    let id = graph.create_element(kind, None).unwrap();
    for (name, value) in props {
        graph.set_prop(id, *name, value.clone()).unwrap();
    }
    graph.insert_before(parent, id, None).unwrap();
    id
}

fn raw_text(graph: &mut SceneGraph, parent: NodeId, text: &str) -> NodeId {
    let id = graph.create_text(text).unwrap();
    graph.insert_before(parent, id, None).unwrap();
    id
}

fn text_elem(
    graph: &mut SceneGraph,
    parent: NodeId,
    text: &str,
    props: &[(&str, PropValue)],
) -> NodeId {
    let id = elem(graph, parent, ElementKind::Text, props);
    raw_text(graph, id, text);
    id
}

fn box_label(
    graph: &mut SceneGraph,
    parent: NodeId,
    label: &str,
    props: &[(&str, PropValue)],
) -> NodeId {
    let id = elem(graph, parent, ElementKind::Box, props);
    raw_text(graph, id, label);
    id
}

fn layout(graph: &SceneGraph) -> LayoutResult {
    LayoutEngine::new().layout(graph).unwrap()
}

fn node(result: &LayoutResult, id: NodeId) -> &ComputedLayout {
    result
        .get(id)
        .unwrap_or_else(|| panic!("missing layout for {id}"))
}

fn assert_close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 0.01,
        "expected {expected}, got {actual}"
    );
}

#[test]
fn row_sizing_gap_and_alignment() {
    let mut graph = SceneGraph::new();
    let row = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Row,
        &[
            ("w", PropValue::from(300.0)),
            ("h", PropValue::from(100.0)),
            ("gap", PropValue::from(10.0)),
            ("align", PropValue::from("center")),
        ],
    );
    let a = box_label(
        &mut graph,
        row,
        "A",
        &[("w", PropValue::from(50.0)), ("h", PropValue::from(40.0))],
    );
    let b = box_label(
        &mut graph,
        row,
        "B",
        &[("w", PropValue::from(30.0)), ("h", PropValue::from(60.0))],
    );
    let result = layout(&graph);
    let row_layout = node(&result, row);
    assert_close(row_layout.rect.w, 300.0);
    assert_close(row_layout.rect.h, 100.0);
    let a = node(&result, a);
    let b = node(&result, b);
    assert_close(a.rect.x, 0.0);
    assert_close(a.rect.y, (100.0 - 40.0) / 2.0);
    assert_close(a.rect.w, 50.0);
    assert_close(a.rect.h, 40.0);
    assert_close(b.rect.x, 50.0 + 10.0);
    assert_close(b.rect.y, (100.0 - 60.0) / 2.0);
    assert_close(b.rect.w, 30.0);
    assert_close(b.rect.h, 60.0);
}

#[test]
fn col_wrap_and_justify() {
    let mut graph = SceneGraph::new();
    let col = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Col,
        &[
            ("w", PropValue::from(200.0)),
            ("h", PropValue::from(200.0)),
            ("gap", PropValue::from(10.0)),
            ("justify", PropValue::from("center")),
        ],
    );
    let a = box_label(
        &mut graph,
        col,
        "A",
        &[("w", PropValue::from(40.0)), ("h", PropValue::from(30.0))],
    );
    let b = box_label(
        &mut graph,
        col,
        "B",
        &[("w", PropValue::from(40.0)), ("h", PropValue::from(30.0))],
    );
    let result = layout(&graph);
    // content total 70, free 130 -> offset 65.
    let a = node(&result, a);
    let b = node(&result, b);
    assert_close(a.rect.x, 0.0);
    assert_close(a.rect.y, 65.0);
    assert_close(b.rect.x, 0.0);
    assert_close(b.rect.y, 65.0 + 30.0 + 10.0);
}

#[test]
fn grid_columns_gap_and_nested_layout() {
    let mut graph = SceneGraph::new();
    let grid = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Grid,
        &[
            ("w", PropValue::from(200.0)),
            ("gap", PropValue::from(10.0)),
            ("cols", PropValue::from(3.0)),
        ],
    );
    let cells: Vec<NodeId> = (0..3)
        .map(|index| {
            box_label(
                &mut graph,
                grid,
                &format!("C{index}"),
                &[("h", PropValue::from(30.0))],
            )
        })
        .collect();
    let result = layout(&graph);
    // content width = 200, gaps = 20, tracks = 60 each.
    for (index, id) in cells.iter().enumerate() {
        let cell = node(&result, *id);
        assert_close(cell.rect.w, 60.0);
        assert_close(cell.rect.h, 30.0);
        assert_close(cell.rect.x, index as f64 * 70.0);
        assert_close(cell.rect.y, 0.0);
    }
    assert_close(node(&result, grid).rect.h, 30.0);
}

#[test]
fn grid_mixed_auto_and_fraction_tracks() {
    let mut graph = SceneGraph::new();
    let grid = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Grid,
        &[
            ("w", PropValue::from(260.0)),
            (
                "cols",
                PropValue::from(vec![
                    PropValue::from(100.0),
                    PropValue::from("auto"),
                    PropValue::from("1fr"),
                ]),
            ),
        ],
    );
    let a = box_label(&mut graph, grid, "fixed", &[("h", PropValue::from(20.0))]);
    let b = box_label(&mut graph, grid, "auto", &[("h", PropValue::from(20.0))]);
    let c = box_label(&mut graph, grid, "grow", &[("h", PropValue::from(20.0))]);
    let result = layout(&graph);
    let a = node(&result, a);
    let b = node(&result, b);
    let c = node(&result, c);
    assert_close(a.rect.x, 0.0);
    assert_close(a.rect.w, 100.0);
    assert!(b.rect.x >= 99.99);
    assert!(c.rect.x > b.rect.x);
    assert_close(c.rect.right(), 260.0);
}

#[test]
fn nested_col_inside_row_inside_grid() {
    let mut graph = SceneGraph::new();
    let grid = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Grid,
        &[
            ("w", PropValue::from(240.0)),
            ("gap", PropValue::from(20.0)),
            ("cols", PropValue::from(2.0)),
            ("align", PropValue::from("start")),
        ],
    );
    let col = elem(
        &mut graph,
        grid,
        ElementKind::Col,
        &[("gap", PropValue::from(5.0))],
    );
    let a = box_label(
        &mut graph,
        col,
        "A",
        &[("w", PropValue::from(40.0)), ("h", PropValue::from(20.0))],
    );
    let b = box_label(
        &mut graph,
        col,
        "B",
        &[("w", PropValue::from(60.0)), ("h", PropValue::from(20.0))],
    );
    let row = elem(
        &mut graph,
        grid,
        ElementKind::Row,
        &[("gap", PropValue::from(10.0))],
    );
    let c = box_label(
        &mut graph,
        row,
        "C",
        &[("w", PropValue::from(30.0)), ("h", PropValue::from(20.0))],
    );
    let d = box_label(
        &mut graph,
        row,
        "D",
        &[("w", PropValue::from(30.0)), ("h", PropValue::from(20.0))],
    );
    let result = layout(&graph);
    // col hug: width max(40,60) = 60; height 20+5+20 = 45.
    let col_layout = node(&result, col);
    assert_close(col_layout.rect.w, 60.0);
    assert_close(col_layout.rect.h, 45.0);
    assert_close(node(&result, a).rect.x, col_layout.rect.x);
    assert_close(node(&result, b).rect.y, col_layout.rect.y + 20.0 + 5.0);
    // row hug: width 30+10+30 = 70; height 20.
    let row_layout = node(&result, row);
    assert_close(row_layout.rect.w, 70.0);
    assert_close(row_layout.rect.h, 20.0);
    assert_close(node(&result, c).rect.x, row_layout.rect.x);
    assert_close(node(&result, d).rect.x, row_layout.rect.x + 30.0 + 10.0);
    // grid height is max child height (45).
    assert_close(node(&result, grid).rect.h, 45.0);
}

#[test]
fn fill_and_percent_children() {
    let mut graph = SceneGraph::new();
    let row = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Row,
        &[("w", PropValue::from(300.0))],
    );
    let a = box_label(
        &mut graph,
        row,
        "A",
        &[("w", PropValue::from("fill")), ("h", PropValue::from(20.0))],
    );
    let b = box_label(
        &mut graph,
        row,
        "B",
        &[("w", PropValue::from("fill")), ("h", PropValue::from(20.0))],
    );
    let result = layout(&graph);
    assert_close(node(&result, a).rect.w, 150.0);
    assert_close(node(&result, b).rect.w, 150.0);
    assert_close(node(&result, b).rect.x, 150.0);

    let mut graph2 = SceneGraph::new();
    let col = elem(
        &mut graph2,
        NodeId::ROOT,
        ElementKind::Col,
        &[("w", PropValue::from(200.0)), ("h", PropValue::from(100.0))],
    );
    let p = box_label(
        &mut graph2,
        col,
        "P",
        &[("w", PropValue::from("50%")), ("h", PropValue::from(20.0))],
    );
    let result2 = layout(&graph2);
    assert_close(node(&result2, p).rect.w, 100.0);
}

#[test]
fn box_intrinsic_growth_and_pinned_width_wrap() {
    let mut graph = SceneGraph::new();
    let natural_box = box_label(&mut graph, NodeId::ROOT, "Hello world", &[]);
    let result = layout(&graph);
    let natural = node(&result, natural_box);
    assert!(natural.rect.w > 20.0);
    assert!(natural.rect.h > 14.0);
    assert_eq!(natural.text_lines.len(), 1);
    assert_eq!(natural.text_lines[0].text, "Hello world");
    assert!(!natural.clipped_text);

    let mut graph2 = SceneGraph::new();
    let pinned = box_label(
        &mut graph2,
        NodeId::ROOT,
        "Hello world from a pinned narrow box",
        &[("w", PropValue::from(70.0))],
    );
    let result2 = layout(&graph2);
    let pinned_layout = node(&result2, pinned);
    assert_close(pinned_layout.rect.w, 70.0);
    assert!(pinned_layout.rect.h > natural.rect.h);
    assert!(pinned_layout.text_lines.len() > 1);
    assert!(!pinned_layout.clipped_text);

    let mut graph3 = SceneGraph::new();
    let clipped = box_label(
        &mut graph3,
        NodeId::ROOT,
        "Hello world from a pinned short box",
        &[("w", PropValue::from(70.0)), ("h", PropValue::from(20.0))],
    );
    let result3 = layout(&graph3);
    let clipped_layout = node(&result3, clipped);
    assert_close(clipped_layout.rect.w, 70.0);
    assert_close(clipped_layout.rect.h, 20.0);
    assert!(clipped_layout.clipped_text);
}

#[test]
fn xy_is_ignored_outside_a_canvas() {
    let build = |positioned: bool| {
        let mut graph = SceneGraph::new();
        let row = elem(
            &mut graph,
            NodeId::ROOT,
            ElementKind::Row,
            &[
                ("w", PropValue::from(240.0)),
                ("h", PropValue::from(60.0)),
                ("gap", PropValue::from(10.0)),
                ("align", PropValue::from("start")),
            ],
        );
        let mut first_props = vec![("w", PropValue::from(40.0)), ("h", PropValue::from(30.0))];
        if positioned {
            first_props.push(("x", PropValue::from(25.0)));
            first_props.push(("y", PropValue::from(12.0)));
        }
        let first = box_label(&mut graph, row, "first", &first_props);
        let second = box_label(
            &mut graph,
            row,
            "second",
            &[("w", PropValue::from(40.0)), ("h", PropValue::from(30.0))],
        );
        (graph, row, first, second)
    };
    let (g0, r0, f0, s0) = build(false);
    let (g1, r1, f1, s1) = build(true);
    let res0 = layout(&g0);
    let res1 = layout(&g1);
    assert_eq!(node(&res0, r0).rect, node(&res1, r1).rect);
    assert_eq!(node(&res0, s0).rect, node(&res1, s1).rect);
    assert_eq!(node(&res0, f0).rect, node(&res1, f1).rect);
}

#[test]
fn frame_title_reserves_header_space() {
    let build = |title: Option<&str>| {
        let mut graph = SceneGraph::new();
        let mut props = vec![
            ("pad", PropValue::from(10.0)),
            ("w", PropValue::from(180.0)),
        ];
        if let Some(title) = title {
            props.push(("title", PropValue::from(title)));
        }
        let frame = elem(&mut graph, NodeId::ROOT, ElementKind::Frame, &props);
        let child = box_label(
            &mut graph,
            frame,
            "body",
            &[("w", PropValue::from(60.0)), ("h", PropValue::from(24.0))],
        );
        (graph, frame, child)
    };
    let (g0, f0, c0) = build(None);
    let (g1, f1, c1) = build(Some("Header"));
    let r0 = layout(&g0);
    let r1 = layout(&g1);
    let frame0 = node(&r0, f0).clone();
    let frame1 = node(&r1, f1).clone();
    let child0 = node(&r0, c0);
    let child1 = node(&r1, c1);
    let header_height = 14.0 * 1.4 + 2.0 * HEADER_VERTICAL_PADDING;
    assert_close(frame1.rect.h - frame0.rect.h, header_height);
    assert_close(child1.rect.y - child0.rect.y, header_height);
    assert_close(
        frame1.content_rect.y - frame1.rect.y - (frame0.content_rect.y - frame0.rect.y),
        header_height,
    );
    assert_eq!(frame1.text_lines.len(), 1);
    assert_eq!(frame1.text_lines[0].text, "Header");
    assert_eq!(frame1.text_lines[0].role, solidraw_layout::LineRole::Title);
    assert!(frame1.rect.w >= 180.0);

    // Auto width includes a long title width in the frame's minimum width.
    let mut graph2 = SceneGraph::new();
    let frame = elem(
        &mut graph2,
        NodeId::ROOT,
        ElementKind::Frame,
        &[("title", PropValue::from("A very long frame title"))],
    );
    box_label(
        &mut graph2,
        frame,
        "x",
        &[("w", PropValue::from(30.0)), ("h", PropValue::from(20.0))],
    );
    let result = layout(&graph2);
    let frame_layout = node(&result, frame);
    let title_line = &frame_layout.text_lines[0];
    assert!(frame_layout.rect.w >= title_line.rect.w + 20.0);
}

#[test]
fn text_measuring_basics_bold_and_mono() {
    let text_system = solidraw_layout::TextSystem::new();
    assert_eq!(text_system.face_count(), 4);
    let mut engine = LayoutEngine::new();
    let mut graph = SceneGraph::new();
    let text = text_elem(
        &mut graph,
        NodeId::ROOT,
        "Hello world",
        &[("size", PropValue::from("m"))],
    );
    let result = engine.layout(&graph).unwrap();
    let layout = node(&result, text);
    assert!(layout.rect.w > 20.0);
    assert!(layout.rect.h > 14.0);
    assert_eq!(layout.text_lines.len(), 1);
    assert_eq!(layout.text_lines[0].text, "Hello world");
    assert!(layout.text_lines[0].rect.w > 0.0);
    assert!(!layout.clipped_text);

    // Text wrapping with pinned width.
    let mut graph2 = SceneGraph::new();
    let wrapped = text_elem(
        &mut graph2,
        NodeId::ROOT,
        "one two three four five six seven eight nine ten",
        &[("w", PropValue::from(80.0)), ("size", PropValue::from("m"))],
    );
    let result2 = engine.layout(&graph2).unwrap();
    let wrapped_layout = node(&result2, wrapped);
    assert_close(wrapped_layout.rect.w, 80.0);
    assert!(wrapped_layout.text_lines.len() > 1);
    assert!(
        wrapped_layout
            .text_lines
            .iter()
            .all(|line| line.rect.w <= 81.0)
    );

    // Bold is wider than regular, and determinism across fresh engines.
    let mut graph_bold = SceneGraph::new();
    let bold_id = text_elem(
        &mut graph_bold,
        NodeId::ROOT,
        "Hello",
        &[
            ("size", PropValue::from("m")),
            ("weight", PropValue::from("bold")),
        ],
    );
    let mut graph_regular = SceneGraph::new();
    let regular_id = text_elem(
        &mut graph_regular,
        NodeId::ROOT,
        "Hello",
        &[
            ("size", PropValue::from("m")),
            ("weight", PropValue::from("normal")),
        ],
    );
    let rb = engine.layout(&graph_bold).unwrap();
    let rr = engine.layout(&graph_regular).unwrap();
    assert!(node(&rb, bold_id).rect.w > node(&rr, regular_id).rect.w);

    let fresh1 = LayoutEngine::new().layout(&graph_bold).unwrap();
    let fresh2 = LayoutEngine::new().layout(&graph_bold).unwrap();
    assert_eq!(fresh1, fresh2);
}

#[test]
fn canvas_positions_children_absolutely_and_hugs_bounds() {
    let mut graph = SceneGraph::new();
    let canvas_id = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Canvas,
        &[("pad", PropValue::from(10.0))],
    );
    let a = box_label(
        &mut graph,
        canvas_id,
        "A",
        &[
            ("x", PropValue::from(5.0)),
            ("y", PropValue::from(7.0)),
            ("w", PropValue::from(40.0)),
            ("h", PropValue::from(20.0)),
        ],
    );
    let b = box_label(
        &mut graph,
        canvas_id,
        "B",
        &[
            ("x", PropValue::from(100.0)),
            ("y", PropValue::from(30.0)),
            ("w", PropValue::from(30.0)),
            ("h", PropValue::from(20.0)),
        ],
    );
    let c = box_label(
        &mut graph,
        canvas_id,
        "C",
        &[("w", PropValue::from(20.0)), ("h", PropValue::from(10.0))],
    );
    let result = layout(&graph);
    let canvas = node(&result, canvas_id);
    // Content origin = (10, 10); extent = max right 130, max bottom 50 -> 160x70.
    assert_close(canvas.rect.w, 150.0);
    assert_close(canvas.rect.h, 70.0);
    let a = node(&result, a);
    let b = node(&result, b);
    let c = node(&result, c);
    assert_close(a.rect.x, 15.0);
    assert_close(a.rect.y, 17.0);
    assert_close(b.rect.x, 110.0);
    assert_close(b.rect.y, 40.0);
    assert_close(c.rect.x, 10.0);
    assert_close(c.rect.y, 10.0);

    // Pinned canvas size does not force auto children to fill.
    let mut graph2 = SceneGraph::new();
    let canvas_id = elem(
        &mut graph2,
        NodeId::ROOT,
        ElementKind::Canvas,
        &[("w", PropValue::from(200.0)), ("h", PropValue::from(100.0))],
    );
    let child = box_label(
        &mut graph2,
        canvas_id,
        "fixed",
        &[
            ("x", PropValue::from(20.0)),
            ("y", PropValue::from(10.0)),
            ("w", PropValue::from(40.0)),
            ("h", PropValue::from(20.0)),
        ],
    );
    let result2 = layout(&graph2);
    assert_close(node(&result2, canvas_id).rect.w, 200.0);
    let child_layout = node(&result2, child);
    assert_close(child_layout.rect.w, 40.0);
    assert_close(child_layout.rect.h, 20.0);
    assert_close(child_layout.rect.x, 20.0);
    assert_close(child_layout.rect.y, 10.0);
}

#[test]
fn parent_flex_ignores_xy() {
    let mut graph = SceneGraph::new();
    let col = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Col,
        &[("gap", PropValue::from(0.0))],
    );
    let a = box_label(
        &mut graph,
        col,
        "A",
        &[
            ("x", PropValue::from(999.0)),
            ("y", PropValue::from(999.0)),
            ("w", PropValue::from(20.0)),
            ("h", PropValue::from(20.0)),
        ],
    );
    let b = box_label(
        &mut graph,
        col,
        "B",
        &[("w", PropValue::from(20.0)), ("h", PropValue::from(20.0))],
    );
    let result = layout(&graph);
    let a = node(&result, a);
    let b = node(&result, b);
    assert_close(a.rect.x, 0.0);
    assert_close(a.rect.y, 0.0);
    assert_close(b.rect.y, 20.0);
}

#[test]
fn table_column_tracks_header_and_colspan() {
    let scene = common::scene(serde_json::json!([[
        "table", {
            "id": "t",
            "columns": [
                {"label": "Name"},
                {"label": "Details"},
                {"label": "Total", "w": 80}
            ]
        },
        ["tr", {},
            ["text", {"id": "a"}, "Alpha"],
            ["text", {"id": "b", "colSpan": 2}, "Spanning information"]],
        ["tr", {},
            ["text", {"id": "c"}, "Beta"],
            ["text", {"id": "d"}, "x"],
            ["text", {"id": "e"}, "z"]]
    ]]));
    let table = scene.result.table(scene.id("t")).expect("table metadata");
    assert_eq!(table.columns.len(), 3);
    assert_eq!(table.rows.len(), 3);
    assert_eq!(table.rows[0].kind, solidraw_layout::TableRowKind::Header);
    assert!(scene.rect("b").w > scene.rect("a").w);
    assert_close(
        scene.rect("b").w,
        node(&scene.result, scene.id("d")).rect.w + node(&scene.result, scene.id("e")).rect.w,
    );
    assert_close(scene.rect("b").right(), scene.rect("t").right());
    let table_layout = node(&scene.result, scene.id("t"));
    let labels: Vec<_> = table_layout
        .text_lines
        .iter()
        .filter(|line| line.role == solidraw_layout::LineRole::Label)
        .collect();
    assert_eq!(labels.len(), 3);
    assert!(labels.iter().all(|line| line.weight == 700));
    let d = scene.result.get(scene.id("d")).unwrap();
    assert!(!d.text_lines.is_empty());
    let row1_y = scene.rect("c").y;
    let row2_y = scene.result.table(scene.id("t")).unwrap().rows[2].rect.y;
    assert_close(row1_y, row2_y);
}

#[test]
fn table_headerless_and_track_widths() {
    let headerless = common::scene(serde_json::json!([[
        "table", {"id": "t", "columns": [{}, {}]},
        ["tr", {}, ["text", {"id": "a"}, "Left"], ["text", {"id": "b"}, "Right"]],
        ["tr", {}, ["text", {"id": "c"}, "One"], ["text", {"id": "d"}, "Two"]]
    ]]));
    let table = headerless.result.table(headerless.id("t")).unwrap();
    assert_eq!(table.rows.len(), 2);
    assert!(
        table
            .rows
            .iter()
            .all(|row| row.kind == solidraw_layout::TableRowKind::Body)
    );
    assert!(
        node(&headerless.result, headerless.id("t"))
            .text_lines
            .is_empty()
    );

    let fixed = common::scene(serde_json::json!([[
        "table", {
            "id": "t",
            "w": 300,
            "columns": [{"w": "2fr"}, {"w": "1fr"}]
        },
        ["tr", {}, ["text", {"id": "a"}, "Left"], ["text", {"id": "b"}, "Right"]]
    ]]));
    let left = fixed.rect("a");
    let right = fixed.rect("b");
    assert_close(left.w + right.w, 300.0);
    assert_close(left.w, 200.0);
    assert_close(right.w, 100.0);

    let omitted = common::scene(serde_json::json!([[
        "table", {"id": "t", "w": 300, "columns": [{}, {}]},
        ["tr", {}, ["text", {"id": "a"}, "Left"], ["text", {"id": "b"}, "Right"]]
    ]]));
    assert_close(omitted.rect("a").w, 150.0);
    assert_close(omitted.rect("b").w, 150.0);

    let mixed = common::scene(serde_json::json!([[
        "table", {
            "id": "t",
            "w": 400,
            "columns": [{"w": 100}, {"w": "auto"}, {"w": "1fr"}]
        },
        ["tr", {},
            ["text", {"id": "a"}, "Fixed"],
            ["text", {"id": "b"}, "abc"],
            ["text", {"id": "c"}, "Grow"]]
    ]]));
    let b = mixed.rect("b");
    let c = mixed.rect("c");
    assert_close(mixed.rect("a").w, 100.0);
    assert!(b.w > 0.0 && b.w < 150.0);
    assert!(c.w > b.w);
    assert_close(mixed.rect("a").w + b.w + c.w, 400.0);
}

#[test]
fn table_column_style_inheritance_footer_section_and_stripes() {
    let scene = common::scene(serde_json::json!([[
        "table", {
            "id": "t",
            "striped": true,
            "columns": [
                {"label": "Item", "align": "end", "font": "mono", "weight": "bold", "color": "green"},
                {"label": "Value"}
            ]
        },
        ["tr", {}, ["text", {"id": "inherit"}, "Alpha"], ["text", {"id": "plain"}, "1"]],
        ["tr", {"section": true}, ["text", {"id": "section"}, "Group"]],
        ["tr", {}, ["text", {"id": "override", "weight": "normal", "font": "sans"}, "Beta"], ["text", {"id": "v"}, "2"]],
        ["tr", {}, ["text", {"id": "after"}, "Gamma"], ["text", {"id": "v2"}, "4"]],
        ["tr", {"footer": true, "fill": "blue"},
            ["text", {"id": "footer"}, "Total"], ["text", {"id": "sum"}, "3"]]
    ]]));
    let table = scene.result.table(scene.id("t")).unwrap();
    let kinds: Vec<_> = table.rows.iter().map(|row| row.kind).collect();
    assert_eq!(
        kinds,
        vec![
            solidraw_layout::TableRowKind::Header,
            solidraw_layout::TableRowKind::Body,
            solidraw_layout::TableRowKind::Section,
            solidraw_layout::TableRowKind::Body,
            solidraw_layout::TableRowKind::Body,
            solidraw_layout::TableRowKind::Footer,
        ]
    );
    assert!(!table.rows[1].striped);
    assert!(!table.rows[3].striped);
    assert!(table.rows[4].striped);
    assert_eq!(table.rows[5].fill.as_deref(), Some("blue"));
    assert_eq!(table.columns[0].color.as_deref(), Some("green"));
    assert_eq!(table.columns[0].align, Some(solidraw_core::Align::End));
    let inherit = &node(&scene.result, scene.id("inherit")).text_lines[0];
    assert_eq!(inherit.weight, 700);
    assert_eq!(inherit.family, solidraw_core::FontFamily::Mono);
    let override_line = &node(&scene.result, scene.id("override")).text_lines[0];
    assert_eq!(override_line.weight, 400);
    assert_eq!(override_line.family, solidraw_core::FontFamily::Sans);
    let footer_line = &node(&scene.result, scene.id("footer")).text_lines[0];
    assert_eq!(footer_line.weight, 700);
    let section_cell = scene.rect("section");
    assert_close(section_cell.w, scene.rect("t").w);
    let inherit_rect = node(&scene.result, scene.id("inherit"));
    let last = inherit_rect.text_lines[0].rect;
    assert_close(last.right(), inherit_rect.content_rect.right());
}

#[test]
fn table_row_span_and_rich_cell_primitives() {
    let scene = common::scene(serde_json::json!([[
        "table", {"id": "t", "columns": [{"label": "A"}, {"label": "B"}, {"label": "C"}]},
        ["tr", {},
            ["text", {"id": "a0"}, "A0"],
            ["box", {"id": "spanbox", "rowSpan": 2, "pad": 4},
                ["row", {"id": "richrow", "gap": 4},
                    ["text", {"id": "r1"}, "R1"],
                    ["text", {"id": "r2"}, "R2"]]],
            ["text", {"id": "c0"}, "C0"]],
        ["tr", {},
            ["text", {"id": "a1"}, "A1"],
            ["text", {"id": "c1"}, "C1"]],
        ["tr", {},
            ["text", {"id": "d0"}, "D0"],
            ["col", {"id": "richcol", "gap": 4},
                ["text", {"id": "co1"}, "Top"],
                ["text", {"id": "co2"}, "Bottom"]]]
    ]]));
    let table = scene.result.table(scene.id("t")).unwrap();
    let cell = |id: &str| {
        table
            .rows
            .iter()
            .flat_map(|row| row.cells.iter())
            .find(|cell| cell.node_id == scene.id(id))
            .unwrap()
    };
    assert_eq!(cell("spanbox").column, 1);
    assert_eq!(cell("spanbox").row_span, 2);
    assert_eq!(cell("a1").column, 0);
    assert_eq!(cell("c1").column, 2);
    let span = scene.rect("spanbox");
    assert!(span.h > scene.rect("a0").h + 1.0);
    let rich_row = scene.rect("richrow");
    let r1 = scene.rect("r1");
    let r2 = scene.rect("r2");
    assert_close(r1.y, r2.y);
    assert!(r2.x > r1.x);
    assert!(rich_row.w <= span.w + 0.01);
    let co1 = scene.rect("co1");
    let co2 = scene.rect("co2");
    assert_close(co1.x, co2.x);
    assert!(co2.y > co1.y);
}

#[test]
fn table_title_wraps_and_auto_respects_container() {
    let titled = common::scene(serde_json::json!([[
        "table", {
            "id": "t",
            "w": 160,
            "title": "A long title that must wrap inside a narrow table",
            "columns": [{"label": "One"}]
        },
        ["tr", {}, ["text", {"id": "a"}, "value"]]
    ]]));
    let entry = node(&titled.result, titled.id("t"));
    assert_close(entry.rect.w, 160.0);
    assert!(entry.content_rect.y > entry.rect.y);
    let title_lines: Vec<_> = entry
        .text_lines
        .iter()
        .filter(|line| line.role == solidraw_layout::LineRole::Title)
        .collect();
    assert!(title_lines.len() > 1);
    assert!(!entry.clipped_text);

    let constrained = common::scene(serde_json::json!([[
        "row", {"id": "row", "w": 120},
        ["table", {"id": "t", "columns": [{}]},
            ["tr", {}, ["text", {"id": "cell"}, "overflowing table cell text overflowing table cell text"]]]
    ]]));
    let row = constrained.rect("row");
    let table = constrained.rect("t");
    assert!(table.w <= row.w + 0.01);
    assert!(constrained.rect("cell").right() <= table.right() + 0.01);
}

#[test]
fn table_title_geometry_and_metadata_translate_inside_canvas() {
    let scene = common::scene(serde_json::json!([[
        "canvas", {"id": "canvas"},
        ["table", {
            "id": "t",
            "x": 20,
            "y": 30,
            "columns": [{"label": "Key"}, {"label": "Value"}]
        },
        ["tr", {}, ["text", {"id": "k"}, "Alpha"], ["text", {"id": "v"}, "42"]]]
    ]]));
    let table_rect = scene.rect("t");
    let meta = scene.result.table(scene.id("t")).expect("table meta");
    assert!(meta.columns[0].x >= table_rect.x - 0.01);
    assert!(meta.rows[0].rect.y >= table_rect.y - 0.01);
    assert!(meta.rows[1].rect.y >= meta.rows[0].rect.y);
    assert!(scene.rect("k").y >= table_rect.y);
    assert!(scene.rect("v").x > scene.rect("k").x);
    assert!(table_rect.x >= 20.0);
    assert!(table_rect.y >= 30.0);

    let noted = common::scene(serde_json::json!([
        ["box", {"id": "target", "w": 80, "h": 40}],
        ["note", {"id": "callout", "anchor": "target", "side": "right"},
            ["table", {"id": "t", "columns": [{}, {}]},
                ["tr", {}, ["text", {"id": "a"}, "A"], ["text", {"id": "b"}, "B"]]]]
    ]));
    let table_rect = noted.rect("t");
    let meta = noted.result.table(noted.id("t")).expect("noted table meta");
    assert_close(meta.columns[0].x, table_rect.x);
    assert!(meta.rows[0].rect.y >= table_rect.y - 0.01);
    assert!(noted.rect("a").x >= table_rect.x - 0.01);
}

#[test]
fn table_proportional_tracks_contain_long_words() {
    let long = "identifier_without_any_break_opportunities_here_0123456789";
    let scene = common::scene(serde_json::json!([[
        "table", {
            "id": "t",
            "w": 160,
            "columns": [{"w": "1fr"}, {"w": "1fr"}]
        },
        ["tr", {},
            ["text", {"id": "long"}, long],
            ["text", {"id": "ok"}, "OK"]]
    ]]));
    let table = scene.rect("t");
    let long_cell = scene.rect("long");
    let ok_cell = scene.rect("ok");
    assert_close(table.w, 160.0);
    assert_close(long_cell.w + ok_cell.w, 160.0);
    assert!(long_cell.right() <= table.right() + 0.01);
    assert!(ok_cell.right() <= table.right() + 0.01);
    assert!(
        node(&scene.result, scene.id("long")).text_lines.len() > 1,
        "long word must wrap within its fractional track"
    );
}

#[test]
fn table_span_conflicts_shrink_without_overlapping() {
    let scene = common::scene(serde_json::json!([[
        "table", {"id": "t", "columns": [{"w": 80}, {"w": 80}, {"w": 80}]},
        ["tr", {},
            ["text", {"id": "a0"}, "A0"],
            ["box", {"id": "span", "rowSpan": 2, "pad": 4}, "Span"],
            ["text", {"id": "c0"}, "C0"]],
        ["tr", {},
            ["text", {"id": "wide", "colSpan": 2}, "Wide"]]
    ]]));
    let span = scene.rect("span");
    let wide = scene.rect("wide");
    assert!(
        !common::overlap(&span, &wide),
        "conflicting spans must not overlap: {span:?} vs {wide:?}"
    );
    let table = scene.result.table(scene.id("t")).unwrap();
    let cell = table
        .rows
        .iter()
        .flat_map(|row| row.cells.iter())
        .find(|cell| cell.node_id == scene.id("wide"))
        .unwrap();
    assert_eq!(cell.column, 0);
    assert_eq!(cell.col_span, 1);
}

#[test]
fn table_skips_out_of_flow_arrow_and_note_children() {
    let scene = common::scene(serde_json::json!([[
        "table", {"id": "t", "columns": [{"w": 80}, {"w": 80}]},
        ["tr", {},
            ["text", {"id": "a"}, "A"],
            ["arrow", {"from": "a", "to": "b"}],
            ["note", {"anchor": "a"}, "aside"],
            ["text", {"id": "b"}, "B"]]
    ]]));
    let table = scene.result.table(scene.id("t")).unwrap();
    let cells = &table.rows[0].cells;
    assert_eq!(cells.len(), 2);
    assert_eq!(cells[0].column, 0);
    assert_eq!(cells[1].column, 1);
    assert_close(scene.rect("a").w, 80.0);
    assert_close(scene.rect("b").w, 80.0);
}

#[test]
fn row_align_does_not_become_text_alignment() {
    let scene = common::scene(serde_json::json!([[
        "row", {"id": "row", "w": 300, "align": "end"},
        ["text", {"id": "label", "w": 200}, "A"]
    ]]));
    let label = node(&scene.result, scene.id("label"));
    assert_close(label.text_lines[0].rect.x, label.content_rect.x);
}

#[test]
fn table_explicit_text_cell_owns_its_lines() {
    let mut graph = SceneGraph::new();
    let columns = PropValue::Array(vec![PropValue::Object(std::collections::BTreeMap::new())]);
    let table = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Table,
        &[("columns", columns)],
    );
    let row = elem(&mut graph, table, ElementKind::Tr, &[]);
    let explicit = text_elem(
        &mut graph,
        row,
        "12ms",
        &[
            ("color", PropValue::from("green")),
            ("weight", PropValue::from("bold")),
        ],
    );
    let result = layout(&graph);
    let text_layout = node(&result, explicit);
    assert_eq!(text_layout.text_lines.len(), 1);
    assert_eq!(text_layout.text_lines[0].text, "12ms");
    assert_eq!(text_layout.text_lines[0].weight, 700);
}

#[test]
fn table_header_stays_bold_when_weight_prop_is_not_a_token() {
    let mut graph = SceneGraph::new();
    let columns = PropValue::Array(vec![PropValue::Object(std::collections::BTreeMap::from([
        ("label".to_owned(), PropValue::from("Header")),
    ]))]);
    let table = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Table,
        &[
            ("columns", columns),
            ("weight", PropValue::from(900.0)),
            ("size", PropValue::from(30.0)),
        ],
    );
    let row = elem(&mut graph, table, ElementKind::Tr, &[]);
    text_elem(&mut graph, row, "cell", &[]);
    let result = layout(&graph);
    let line = node(&result, table)
        .text_lines
        .iter()
        .find(|line| line.role == solidraw_layout::LineRole::Label)
        .expect("header label");
    assert_eq!(line.weight, 700);
    assert_eq!(line.font_size, 14.0);
}

#[test]
fn table_fixed_width_wraps_and_grows_height() {
    let build = |width: Option<f64>| {
        let mut graph = SceneGraph::new();
        let columns = PropValue::Array(vec![
            PropValue::Object(std::collections::BTreeMap::new());
            3
        ]);
        let mut props = vec![("columns", columns)];
        if let Some(width) = width {
            props.push(("w", PropValue::from(width)));
        }
        let table = elem(&mut graph, NodeId::ROOT, ElementKind::Table, &props);
        let row = elem(&mut graph, table, ElementKind::Tr, &[]);
        let a = text_elem(&mut graph, row, &"alpha beta gamma delta ".repeat(6), &[]);
        let b = text_elem(&mut graph, row, "short", &[]);
        let c = text_elem(&mut graph, row, "tail", &[]);
        (graph, table, a, b, c)
    };
    let (g_auto, t_auto, _a_auto, _b_auto, _c_auto) = build(None);
    let (g_fixed, t_fixed, a_fixed, b_fixed, c_fixed) = build(Some(200.0));
    let res_auto = layout(&g_auto);
    let res_fixed = layout(&g_fixed);
    let t_auto = node(&res_auto, t_auto).clone();
    let t_fixed = node(&res_fixed, t_fixed).clone();
    assert_close(t_fixed.rect.w, 200.0);
    assert!(t_auto.rect.w > t_fixed.rect.w);
    let sum = node(&res_fixed, a_fixed).rect.w
        + node(&res_fixed, b_fixed).rect.w
        + node(&res_fixed, c_fixed).rect.w;
    assert_close(sum, 200.0);
    assert!(node(&res_fixed, a_fixed).text_lines.len() > 1);
    assert!(t_fixed.rect.h > t_auto.rect.h);
}

#[test]
fn table_wrapped_cells_align_every_line() {
    let scene = common::scene(serde_json::json!([[
        "table", {"w": 300, "columns": [{"align": "end"}]},
        ["tr", {}, ["text", {"id": "end"}, "a much longer first line\nshort"]]
    ]]));
    let cell = node(&scene.result, scene.id("end"));
    let lines = &cell.text_lines;
    assert_eq!(lines.len(), 2);
    assert!((lines[0].rect.right() - lines[1].rect.right()).abs() < 0.01);
    assert_close(lines[0].rect.right(), cell.content_rect.right());
}

#[test]
fn wrapped_frame_and_note_titles_reserve_all_lines() {
    for kind in [ElementKind::Frame, ElementKind::Note] {
        let mut graph = SceneGraph::new();
        let container = elem(
            &mut graph,
            NodeId::ROOT,
            kind,
            &[
                ("w", PropValue::from(80.0)),
                (
                    "title",
                    PropValue::from("A long wrapped title that needs several lines"),
                ),
            ],
        );
        let child = box_label(
            &mut graph,
            container,
            "body",
            &[("w", PropValue::from(20.0)), ("h", PropValue::from(20.0))],
        );
        let result = layout(&graph);
        let container_layout = node(&result, container);
        assert!(container_layout.text_lines.len() > 1);
        let title_bottom = container_layout
            .text_lines
            .iter()
            .map(|line| line.rect.bottom())
            .fold(f64::NEG_INFINITY, f64::max);
        assert!(node(&result, child).rect.y >= title_bottom + 2.0);
        assert!(container_layout.content_rect.y > title_bottom);
    }
}

#[test]
fn baseline_alignment_aligns_text_baselines() {
    let mut graph = SceneGraph::new();
    let row = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Row,
        &[
            ("align", PropValue::from("baseline")),
            ("gap", PropValue::from(12.0)),
        ],
    );
    let small = text_elem(&mut graph, row, "small", &[("size", PropValue::from("s"))]);
    let large = text_elem(&mut graph, row, "Large", &[("size", PropValue::from("xl"))]);
    let result = layout(&graph);
    let small_baseline = node(&result, small).text_lines[0].baseline;
    let large_baseline = node(&result, large).text_lines[0].baseline;
    assert_close(small_baseline, large_baseline);
}

#[test]
fn synthetic_box_text_measurement_matches_emitted_lines() {
    let mut graph = SceneGraph::new();
    let box_id = box_label(
        &mut graph,
        NodeId::ROOT,
        "hello world",
        &[("w", PropValue::from(49.0))],
    );
    let result = layout(&graph);
    let layout = node(&result, box_id);
    let line_height = layout
        .text_lines
        .first()
        .map_or(14.0 * 1.4, |line| line.line_height);
    assert!(
        (layout.rect.h - (layout.text_lines.len() as f64 * line_height + 16.0)).abs() < 0.05,
        "box height {} does not match {} lines (line height {})",
        layout.rect.h,
        layout.text_lines.len(),
        line_height
    );
}

#[test]
fn stretched_canvas_resolves_percent_children_and_raw_text_measures() {
    let mut graph = SceneGraph::new();
    let grid = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Grid,
        &[
            ("w", PropValue::from(300.0)),
            ("cols", PropValue::from(1.0)),
        ],
    );
    let canvas = elem(&mut graph, grid, ElementKind::Canvas, &[]);
    let child = box_label(
        &mut graph,
        canvas,
        "half",
        &[
            ("w", PropValue::from("50%")),
            ("h", PropValue::from(20.0)),
            ("x", PropValue::from(0.0)),
            ("y", PropValue::from(0.0)),
        ],
    );
    let result = layout(&graph);
    let canvas_layout = node(&result, canvas);
    assert_close(canvas_layout.rect.w, 300.0);
    assert_close(node(&result, child).rect.w, 150.0);

    // An auto canvas containing raw text includes that text in its hug size.
    let mut graph2 = SceneGraph::new();
    let canvas2 = elem(&mut graph2, NodeId::ROOT, ElementKind::Canvas, &[]);
    raw_text(&mut graph2, canvas2, "Yo!");
    let result2 = layout(&graph2);
    let canvas2_layout = node(&result2, canvas2);
    assert!(canvas2_layout.rect.w > 0.0);
    assert!(canvas2_layout.rect.h > 0.0);
    assert_eq!(canvas2_layout.text_lines.len(), 1);
    assert_eq!(canvas2_layout.text_lines[0].text, "Yo!");

    // A genuinely hugging canvas treats percent children as hug too.
    let mut graph3 = SceneGraph::new();
    let row = elem(
        &mut graph3,
        NodeId::ROOT,
        ElementKind::Row,
        &[
            ("w", PropValue::from(300.0)),
            ("align", PropValue::from("start")),
        ],
    );
    let canvas3 = elem(&mut graph3, row, ElementKind::Canvas, &[]);
    let child3 = box_label(
        &mut graph3,
        canvas3,
        "hug",
        &[("w", PropValue::from("50%")), ("h", PropValue::from(20.0))],
    );
    let result3 = layout(&graph3);
    let canvas3_layout = node(&result3, canvas3);
    assert!(canvas3_layout.rect.w < 150.0);
    assert_close(node(&result3, child3).rect.w, canvas3_layout.content_rect.w);
}

#[test]
fn deeply_nested_islands_do_not_explode() {
    // 14 alternating canvas/ellipse-box layers would be 2^14 solves without caching.
    let mut graph = SceneGraph::new();
    let mut parent = NodeId::ROOT;
    let mut ids = Vec::new();
    for level in 0..14 {
        let kind = if level % 2 == 0 {
            ElementKind::Canvas
        } else {
            ElementKind::Box
        };
        let props = if kind == ElementKind::Box {
            vec![("shape", PropValue::from("ellipse"))]
        } else {
            Vec::new()
        };
        let id = elem(&mut graph, parent, kind, &props);
        ids.push(id);
        parent = id;
    }
    let leaf = box_label(
        &mut graph,
        parent,
        "leaf",
        &[("w", PropValue::from(20.0)), ("h", PropValue::from(20.0))],
    );
    let result = layout(&graph);
    for id in ids {
        assert!(result.contains(id));
    }
    assert!(result.contains(leaf));
    assert!(result.bounds.w > 0.0 && result.bounds.h > 0.0);
}

#[test]
fn note_svg_and_image_are_laid_out() {
    let mut graph = SceneGraph::new();
    let target = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Box,
        &[
            ("id", PropValue::from("target")),
            ("w", PropValue::from(40.0)),
            ("h", PropValue::from(20.0)),
        ],
    );
    let note = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Note,
        &[
            ("title", PropValue::from("Note title")),
            ("anchor", PropValue::from("target")),
        ],
    );
    let _ = target;
    let body = text_elem(&mut graph, note, "body text", &[]);
    let svg = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Svg,
        &[("w", PropValue::from(120.0))],
    );
    let image = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Image,
        &[
            ("src", PropValue::from("x.png")),
            ("h", PropValue::from(100.0)),
        ],
    );
    let result = layout(&graph);
    let note_layout = node(&result, note);
    assert!(note_layout.rect.w > 0.0 && note_layout.rect.h > 0.0);
    assert_eq!(
        note_layout.text_lines[0].role,
        solidraw_layout::LineRole::Title
    );
    assert!(node(&result, body).text_lines.len() == 1);
    let svg_layout = node(&result, svg);
    assert_close(svg_layout.rect.w, 120.0);
    assert!(svg_layout.rect.h > 0.0);
    let image_layout = node(&result, image);
    assert_close(image_layout.rect.h, 100.0);
    assert!(image_layout.rect.w > 0.0);
}

#[test]
fn supported_shape_boxes_keep_text_inside() {
    for shape in ["ellipse", "diamond", "pill", "cylinder"] {
        let mut graph = SceneGraph::new();
        let id = box_label(
            &mut graph,
            NodeId::ROOT,
            "Centered",
            &[("shape", PropValue::from(shape))],
        );
        let result = layout(&graph);
        let layout = node(&result, id);
        assert!(layout.rect.w > 0.0 && layout.rect.h > 0.0);
        assert!(layout.text_lines.len() == 1);
        let line = &layout.text_lines[0].rect;
        assert!(line.x >= layout.rect.x && line.right() <= layout.rect.right() + 0.5);
        assert!(line.y >= layout.rect.y && line.bottom() <= layout.rect.bottom() + 0.5);
        assert!(layout.resolved_shape.is_some());
    }
}

#[test]
fn row_children_are_laid_out_but_arrows_and_detached_nodes_have_no_box() {
    let mut graph = SceneGraph::new();
    let row = elem(&mut graph, NodeId::ROOT, ElementKind::Row, &[]);
    let child = box_label(&mut graph, row, "in row", &[]);
    let arrow = elem(&mut graph, NodeId::ROOT, ElementKind::Arrow, &[]);
    let detached = graph.create_element(ElementKind::Box, None).unwrap();
    let result = layout(&graph);
    assert!(result.contains(row));
    assert!(!result.contains(arrow));
    assert!(result.arrow(arrow).is_none(), "it has no endpoints");
    assert!(!result.contains(detached));
    assert!(result.contains(NodeId::ROOT));
    assert_eq!(result.bounds, node(&result, child).rect);
}

#[test]
fn invalid_props_do_not_panic() {
    let mut graph = SceneGraph::new();
    let row = elem(
        &mut graph,
        NodeId::ROOT,
        ElementKind::Row,
        &[
            ("w", PropValue::from("garbage")),
            ("h", PropValue::from(-5.0)),
            ("pad", PropValue::from(vec![PropValue::from("x")])),
            ("gap", PropValue::from(-3.0)),
        ],
    );
    let text = text_elem(
        &mut graph,
        row,
        "ok",
        &[
            ("size", PropValue::from(-4.0)),
            ("weight", PropValue::from("nonsense")),
        ],
    );
    let result = layout(&graph);
    assert!(result.contains(row));
    assert!(result.contains(text));
    assert!(node(&result, text).rect.w > 0.0);
}

#[test]
fn empty_scene_has_zero_bounds() {
    let empty = layout(&SceneGraph::new());
    assert_eq!(empty.bounds, Rect::default());
    assert!(empty.contains(NodeId::ROOT));
}

#[test]
fn root_children_ignore_xy_and_scene_bounds_union() {
    let mut graph = SceneGraph::new();
    let a = box_label(
        &mut graph,
        NodeId::ROOT,
        "A",
        &[
            ("x", PropValue::from(10.0)),
            ("y", PropValue::from(20.0)),
            ("w", PropValue::from(40.0)),
            ("h", PropValue::from(30.0)),
        ],
    );
    let b = box_label(
        &mut graph,
        NodeId::ROOT,
        "B",
        &[
            ("x", PropValue::from(100.0)),
            ("y", PropValue::from(50.0)),
            ("w", PropValue::from(20.0)),
            ("h", PropValue::from(20.0)),
        ],
    );
    let result = layout(&graph);
    assert_close(node(&result, a).rect.x, 0.0);
    assert_close(node(&result, a).rect.y, 0.0);
    assert_close(node(&result, b).rect.x, 0.0);
    assert_close(node(&result, b).rect.y, 0.0);
    let expected = node(&result, a).rect.union(&node(&result, b).rect);
    assert_eq!(result.bounds, expected);
}

#[test]
fn titled_frame_justifies_its_body_and_keeps_the_title_on_top() {
    let frame = |justify: &str| {
        common::scene(serde_json::json!([[
            "frame",
            {"id": "f", "title": "API", "w": 200, "h": 400, "justify": justify},
            ["box", {"id": "a", "w": 80, "h": 40}],
            ["box", {"id": "b", "w": 80, "h": 40}]
        ]]))
    };
    let start = frame("start");
    let title_y = start.result.get(start.id("f")).unwrap().text_lines[0]
        .rect
        .y;
    for justify in ["center", "end", "between"] {
        let scene = frame(justify);
        let entry = scene.result.get(scene.id("f")).unwrap();
        assert!(
            (entry.text_lines[0].rect.y - title_y).abs() < 1e-6,
            "{justify}"
        );
        let (a, b) = (scene.rect("a"), scene.rect("b"));
        let bottom = entry.content_rect.bottom();
        match justify {
            "center" => {
                let above = a.y - entry.content_rect.y;
                assert!((above - (bottom - b.bottom())).abs() < 1.0, "{above}");
            }
            "end" => assert!((b.bottom() - bottom).abs() < 1e-3),
            _ => {
                assert!((a.y - entry.content_rect.y).abs() < 1.0);
                assert!((b.bottom() - bottom).abs() < 1e-3);
            }
        }
    }
}

#[test]
fn layout_only_containers_ignore_padding() {
    for kind in [ElementKind::Row, ElementKind::Col, ElementKind::Grid] {
        let build = |padded: bool| {
            let mut graph = SceneGraph::new();
            let mut container_props = vec![];
            if kind == ElementKind::Grid {
                container_props.push(("cols", PropValue::from(1.0)));
            }
            if padded {
                container_props.push(("pad", PropValue::from(30.0)));
            }
            let container = elem(&mut graph, NodeId::ROOT, kind, &container_props);
            let child = box_label(
                &mut graph,
                container,
                "body",
                &[("w", PropValue::from(40.0)), ("h", PropValue::from(20.0))],
            );
            (graph, container, child)
        };
        let (g0, c0, ch0) = build(false);
        let (g1, c1, ch1) = build(true);
        let res0 = layout(&g0);
        let res1 = layout(&g1);
        assert_eq!(node(&res0, c0).rect, node(&res1, c1).rect, "{kind}");
        assert_eq!(node(&res0, ch0).rect, node(&res1, ch1).rect, "{kind}");
    }
}

#[test]
fn box_label_prop_is_ignored_and_children_still_render() {
    for shape in [None, Some("ellipse")] {
        let mut graph = SceneGraph::new();
        let mut props = vec![
            ("label", PropValue::from("IGNORED")),
            ("w", PropValue::from(80.0)),
            ("h", PropValue::from(40.0)),
        ];
        if let Some(shape) = shape {
            props.push(("shape", PropValue::from(shape)));
        }
        let box_id = elem(&mut graph, NodeId::ROOT, ElementKind::Box, &props);
        raw_text(&mut graph, box_id, "SHOWN");
        let result = layout(&graph);
        let text: String = node(&result, box_id)
            .text_lines
            .iter()
            .map(|line| line.text.as_str())
            .collect();
        assert_eq!(text, "SHOWN", "shape={shape:?}");
        assert!(!text.contains("IGNORED"), "shape={shape:?}");
    }
}

#[test]
fn box_wrap_wraps_children() {
    for shape in [None, Some("ellipse"), Some("diamond")] {
        let build = |wrap: bool| {
            let mut graph = SceneGraph::new();
            let mut props = vec![
                ("w", PropValue::from(200.0)),
                ("h", PropValue::from(60.0)),
                ("align", PropValue::from("start")),
            ];
            if wrap {
                props.push(("wrap", PropValue::from(true)));
            }
            if let Some(shape) = shape {
                props.push(("shape", PropValue::from(shape)));
            }
            let box_id = elem(&mut graph, NodeId::ROOT, ElementKind::Box, &props);
            let a = box_label(
                &mut graph,
                box_id,
                "A",
                &[("w", PropValue::from(60.0)), ("h", PropValue::from(30.0))],
            );
            let b = box_label(
                &mut graph,
                box_id,
                "B",
                &[("w", PropValue::from(60.0)), ("h", PropValue::from(30.0))],
            );
            (graph, a, b)
        };
        let (g0, a0, b0) = build(false);
        let res0 = layout(&g0);
        let a0 = node(&res0, a0).rect;
        let b0 = node(&res0, b0).rect;
        assert_close(b0.x, a0.x);
        assert!(b0.y > a0.y, "shape={shape:?}");

        let (g1, a1, b1) = build(true);
        let res1 = layout(&g1);
        let a1 = node(&res1, a1).rect;
        let b1 = node(&res1, b1).rect;
        assert!(b1.x > a1.x, "shape={shape:?} should wrap into a new column");
        assert_close(b1.y, a1.y);
    }
}

#[test]
fn typography_accepts_tokens_only() {
    let mut graph = SceneGraph::new();
    let numeric = text_elem(
        &mut graph,
        NodeId::ROOT,
        "Numeric",
        &[
            ("size", PropValue::from(30.0)),
            ("weight", PropValue::from(900.0)),
            ("font", PropValue::from("serif")),
        ],
    );
    let token = text_elem(
        &mut graph,
        NodeId::ROOT,
        "Token",
        &[
            ("size", PropValue::from("xl")),
            ("weight", PropValue::from("bold")),
            ("font", PropValue::from("mono")),
        ],
    );
    let result = layout(&graph);
    let numeric = node(&result, numeric).text_lines[0].clone();
    assert_eq!(numeric.font_size, 14.0);
    assert_eq!(numeric.weight, 400);
    assert_eq!(numeric.family, solidraw_core::FontFamily::Sans);
    let token = node(&result, token).text_lines[0].clone();
    assert_eq!(token.font_size, 24.0);
    assert_eq!(token.weight, 700);
    assert_eq!(token.family, solidraw_core::FontFamily::Mono);
}
