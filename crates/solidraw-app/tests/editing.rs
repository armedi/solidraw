use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use rune::{Env, Key, KeyEvent, Mods, Runtime};
use solidraw_app::viewer::{ViewerState, view};
use solidraw_core::{PathSegment, Point};

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("solidraw-edit-{name}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"edit-fixture","private":true,"type":"module"}"#,
        )
        .unwrap();
        let vendor =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../solidraw-js/tests/fixtures/vendor");
        copy_dir(&vendor, &root.join("node_modules"));
        Self { root }
    }

    fn entry(&self) -> PathBuf {
        self.root.join("scene.tsx")
    }

    fn write(&self, contents: &str) {
        fs::write(self.entry(), contents).unwrap();
    }

    fn read(&self) -> String {
        fs::read_to_string(self.entry()).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn copy_dir(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn setup(fixture: &Fixture, source: &str) -> Runtime<ViewerState> {
    fixture.write(source);
    let state = ViewerState::from_path(&fixture.entry(), None).expect("viewer state");
    assert_eq!(state.error(), None, "fixture scene should load");
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    rune::render::cpu_boot::attach_text(&mut rt.text.atlas);
    rt.state.set_camera(1.0, [40.0, 120.0]);
    rt.frame(0.0);
    rt
}

fn settle(rt: &mut Runtime<ViewerState>, frames: usize) {
    for _ in 0..frames {
        rt.frame(1.0 / 60.0);
    }
}

fn node_rect(rt: &Runtime<ViewerState>, id: &str) -> solidraw_core::Rect {
    let node = rt.state.node_by_public_id(id).expect("node id");
    rt.state.layout().get(node).expect("node layout").rect
}

fn screen_of(rt: &Runtime<ViewerState>, world: Point) -> [f32; 2] {
    rt.state
        .camera()
        .world_to_screen([world.x as f32, world.y as f32])
}

fn center(rect: solidraw_core::Rect) -> Point {
    Point::new(rect.x + rect.w * 0.5, rect.y + rect.h * 0.5)
}

fn drag(rt: &mut Runtime<ViewerState>, from: [f32; 2], to: [f32; 2]) {
    rt.pointer_move(from[0], from[1]);
    rt.pointer_down(from[0], from[1]);
    settle(rt, 1);
    let steps = 6;
    for step in 1..=steps {
        let t = step as f32 / steps as f32;
        rt.pointer_move(
            from[0] + (to[0] - from[0]) * t,
            from[1] + (to[1] - from[1]) * t,
        );
        settle(rt, 1);
    }
    rt.pointer_up(to[0], to[1]);
    settle(rt, 3);
}

const ROW_SCENE: &str = r#"export default function Scene() {
  return (
    <row id="row" gap={12} pad={12}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
      <box id="c" w={80} h={40} />
    </row>
  );
}
"#;

#[test]
fn sibling_reorder_inside_row_writes_reorder_child() {
    let fixture = Fixture::new("reorder");
    let mut rt = setup(&fixture, ROW_SCENE);
    let a = center(node_rect(&rt, "a"));
    let b = center(node_rect(&rt, "b"));
    let start = screen_of(&rt, a);
    let end = screen_of(&rt, b);

    rt.pointer_move(start[0], start[1]);
    rt.pointer_down(start[0], start[1]);
    settle(&mut rt, 1);
    for step in 1..=5 {
        let t = step as f32 / 5.0;
        rt.pointer_move(
            start[0] + (end[0] - start[0]) * t,
            start[1] + (end[1] - start[1]) * t,
        );
        settle(&mut rt, 1);
    }
    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("drop-slot")),
        "drop slot indicator should be shown while dragging over a sibling"
    );
    rt.pointer_up(end[0], end[1]);
    settle(&mut rt, 3);

    let source = fixture.read();
    let pos_b = source.find("<box id=\"b\"").unwrap();
    let pos_a = source.find("<box id=\"a\"").unwrap();
    let pos_c = source.find("<box id=\"c\"").unwrap();
    assert!(
        pos_b < pos_a && pos_a < pos_c,
        "unexpected order:\n{source}"
    );
    assert_eq!(rt.state.error(), None);
}

#[test]
fn gap_handle_drag_previews_and_writes_gap() {
    let fixture = Fixture::new("gap");
    let mut rt = setup(&fixture, ROW_SCENE);
    let a = node_rect(&rt, "a");
    let b = node_rect(&rt, "b");
    let gap_center = Point::new(
        (a.right() + b.x) * 0.5,
        (a.y + a.h * 0.5 + b.y + b.h * 0.5) * 0.5,
    );
    let start = screen_of(&rt, gap_center);
    let end = [start[0] + 20.0, start[1]];

    rt.pointer_move(start[0], start[1]);
    rt.pointer_down(start[0], start[1]);
    settle(&mut rt, 1);
    rt.pointer_move(end[0], end[1]);
    settle(&mut rt, 2);
    let live_b = node_rect(&rt, "b");
    assert!(
        (live_b.x - b.x - 20.0).abs() < 0.5,
        "gap preview should move sibling live: {} -> {}",
        b.x,
        live_b.x
    );
    rt.pointer_up(end[0], end[1]);
    settle(&mut rt, 3);

    let source = fixture.read();
    assert!(source.contains("gap={32}"), "expected gap 32 in:\n{source}");
    // Formatting and comments outside the edited prop stay intact.
    assert!(source.contains("<box id=\"a\" w={80} h={40} />"));
}

#[test]
fn nudge_uses_relative_dx_dy_and_reset_offset_removes_them() {
    let fixture = Fixture::new("nudge");
    let mut rt = setup(&fixture, ROW_SCENE);
    let a = center(node_rect(&rt, "a"));
    let start = screen_of(&rt, a);
    let end = [start[0] + 24.0, start[1] + 10.0];
    drag(&mut rt, start, end);

    let source = fixture.read();
    assert!(source.contains("dx={24}"), "missing dx in:\n{source}");
    assert!(source.contains("dy={10}"), "missing dy in:\n{source}");
    let box_a = &source[source.find("<box id=\"a\"").unwrap()..];
    let box_a_line = box_a.lines().next().unwrap();
    assert!(
        !box_a_line.contains(" x=") && !box_a_line.contains(" y="),
        "layout child must not get absolute x/y: {box_a_line}"
    );
    assert!(
        rt.state.selected().len() == 1,
        "selection should survive reload"
    );

    rt.try_click("reset-offset")
        .expect("reset button clickable");
    settle(&mut rt, 3);
    let reset = fixture.read();
    assert!(!reset.contains("dx="), "dx not removed:\n{reset}");
    assert!(!reset.contains("dy="), "dy not removed:\n{reset}");
    assert_eq!(reset, ROW_SCENE, "reset should restore original source");
}

#[test]
fn horizontal_resize_writes_w_only_preserving_auto_height() {
    let source = r#"export default function Scene() {
  return (
    <row id="row" gap={12} pad={12}>
      <box id="a" w={80} />
      <box id="b" w={80} h={40} />
    </row>
  );
}
"#;
    let fixture = Fixture::new("resize");
    let mut rt = setup(&fixture, source);
    let a = node_rect(&rt, "a");
    let a_center = screen_of(&rt, center(a));
    rt.pointer_move(a_center[0], a_center[1]);
    rt.pointer_down(a_center[0], a_center[1]);
    rt.pointer_up(a_center[0], a_center[1]);
    settle(&mut rt, 2);

    let right_mid = Point::new(a.right(), a.y + a.h * 0.5);
    let start = screen_of(&rt, right_mid);
    let end = [start[0] + 40.0, start[1]];
    drag(&mut rt, start, end);

    let edited = fixture.read();
    assert!(
        edited.contains("w={120}"),
        "horizontal resize should update w:\n{edited}"
    );
    let a_line = edited
        .lines()
        .find(|line| line.contains("id=\"a\""))
        .unwrap();
    assert!(
        !a_line.contains("h="),
        "horizontal resize must not add h: {a_line}"
    );
    assert_eq!(rt.state.error(), None);
}

#[test]
fn corner_resize_writes_w_and_h() {
    let source = r#"export default function Scene() {
  return (
    <row id="row" gap={12} pad={12}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
    </row>
  );
}
"#;
    let fixture = Fixture::new("corner-resize");
    let mut rt = setup(&fixture, source);
    let a = node_rect(&rt, "a");
    let a_center = screen_of(&rt, center(a));
    rt.pointer_move(a_center[0], a_center[1]);
    rt.pointer_down(a_center[0], a_center[1]);
    rt.pointer_up(a_center[0], a_center[1]);
    settle(&mut rt, 2);
    let se = Point::new(a.right(), a.bottom());
    let start = screen_of(&rt, se);
    let end = [start[0] + 20.0, start[1] + 15.0];
    drag(&mut rt, start, end);
    let edited = fixture.read();
    assert!(edited.contains("w={100}"), "corner resize w:\n{edited}");
    assert!(edited.contains("h={55}"), "corner resize h:\n{edited}");
}

#[test]
fn arrow_end_handle_snaps_to_another_box_and_rewrites_to() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="board" w={520} h={260}>
      <box id="a" x={20} y={20} w={80} h={40} />
      <box id="b" x={200} y={20} w={80} h={40} />
      <box id="c" x={200} y={150} w={80} h={40} />
      <arrow id="edge" from="a" to="b" route="curve" />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("arrow");
    let mut rt = setup(&fixture, source);
    let edge = rt.state.node_by_public_id("edge").expect("arrow");
    let (mid, end) = {
        let arrow = rt.state.layout().arrow(edge).expect("routed arrow");
        let end = match *arrow.path.segments.last().expect("segment") {
            PathSegment::Line { to } | PathSegment::Cubic { to, .. } => to,
        };
        let mid = {
            let first = arrow.path.segments.first().copied().unwrap();
            match first {
                PathSegment::Line { to } => Point::new(
                    (arrow.path.start.x + to.x) * 0.5,
                    (arrow.path.start.y + to.y) * 0.5,
                ),
                PathSegment::Cubic { c1, c2, to } => {
                    solidraw_core::CubicBezier::new(arrow.path.start, c1, c2, to).point_at(0.5)
                }
            }
        };
        (mid, end)
    };
    let mid_screen = screen_of(&rt, mid);
    rt.pointer_move(mid_screen[0], mid_screen[1]);
    rt.pointer_down(mid_screen[0], mid_screen[1]);
    rt.pointer_up(mid_screen[0], mid_screen[1]);
    settle(&mut rt, 2);
    assert!(
        rt.state
            .selected()
            .iter()
            .any(|loc| loc.file.ends_with("scene.tsx")),
        "arrow should be selected"
    );

    let start = screen_of(&rt, end);
    let c = center(node_rect(&rt, "c"));
    let target = screen_of(&rt, c);
    drag(&mut rt, start, target);

    let edited = fixture.read();
    let edge_line = edited
        .lines()
        .find(|line| line.contains("id=\"edge\""))
        .unwrap();
    assert!(
        edge_line.contains("to=\"c\""),
        "arrow to should rebind to c: {edge_line}\n{edited}"
    );
    assert!(
        edge_line.contains("from=\"a\""),
        "from should stay a: {edge_line}"
    );
}

#[test]
fn double_click_opens_inline_text_editor_and_commit_writes_text() {
    let source = r#"export default function Scene() {
  return (
    <row id="row" gap={12} pad={12}>
      <text id="label">Alpha</text>
    </row>
  );
}
"#;
    let fixture = Fixture::new("inline-text");
    let mut rt = setup(&fixture, source);
    let label_center = screen_of(&rt, center(node_rect(&rt, "label")));
    rt.pointer_move(label_center[0], label_center[1]);
    rt.pointer_down(label_center[0], label_center[1]);
    rt.pointer_up(label_center[0], label_center[1]);
    settle(&mut rt, 1);
    rt.pointer_down(label_center[0], label_center[1]);
    rt.pointer_up(label_center[0], label_center[1]);
    settle(&mut rt, 3);

    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("inline-text-input")),
        "double-click should mount inline text input"
    );
    rt.key(KeyEvent {
        key: Key::Text("Beta".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Enter,
        mods: Mods::default(),
    });
    settle(&mut rt, 3);

    let edited = fixture.read();
    assert!(
        edited.contains(">Beta</text>"),
        "expected committed text:\n{edited}"
    );
    let label = rt.state.node_by_public_id("label").unwrap();
    assert_eq!(rt.state.scene().text_content(label), "Beta");
    assert!(
        !rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("inline-text-input")),
        "editor should close after commit"
    );
}

#[test]
fn dynamic_for_edit_is_refused_with_toast_and_scene_restores() {
    let source = r#"export default function Scene() {
  const items = [1, 2];
  return (
    <row id="row" gap={12} pad={12}>
      {items.map((item) => <box id="item" w={80} h={40} />)}
    </row>
  );
}
"#;
    let fixture = Fixture::new("dynamic");
    let mut rt = setup(&fixture, source);
    let node = rt.state.node_by_public_id("item").unwrap();
    let before = rt.state.layout().get(node).unwrap().rect;
    let start = screen_of(&rt, center(before));
    let end = [start[0], start[1] + 30.0];
    drag(&mut rt, start, end);

    let after = rt.state.layout().get(node).unwrap().rect;
    assert!(
        (after.y - before.y).abs() < 1e-6,
        "preview should snap back after refusal"
    );
    assert_eq!(
        fixture.read(),
        source,
        "dynamic edit must not change the file"
    );
    assert!(
        rt.state.toast().is_some(),
        "a toast should explain the refusal"
    );
    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("toast")),
        "toast should be rendered"
    );
    let toast = rt.state.toast().unwrap().to_ascii_lowercase();
    assert!(
        toast.contains("dynamic") || toast.contains("expression"),
        "toast: {toast}"
    );
}

#[test]
fn undo_and_redo_shortcuts_revert_and_reapply_tsx() {
    let fixture = Fixture::new("undo-redo");
    let mut rt = setup(&fixture, ROW_SCENE);
    let a = center(node_rect(&rt, "a"));
    let start = screen_of(&rt, a);
    let end = [start[0] + 20.0, start[1] + 8.0];
    drag(&mut rt, start, end);
    let edited = fixture.read();
    assert_ne!(edited, ROW_SCENE);

    rt.key(KeyEvent {
        key: Key::Command('z'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        fixture.read(),
        ROW_SCENE,
        "undo should restore exact original TSX"
    );
    assert_eq!(rt.state.error(), None);

    rt.key(KeyEvent {
        key: Key::Command('z'),
        mods: Mods {
            cmd: true,
            shift: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(fixture.read(), edited, "redo should reapply the exact edit");
    assert_eq!(rt.state.error(), None);
}

#[test]
fn toolbar_creates_nodes_with_readable_ids_and_delete_key_removes_selected() {
    let source = r#"export default function Scene() {
  return (
    <row id="row" gap={12} pad={12}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
    </row>
  );
}
"#;
    let fixture = Fixture::new("toolbar");
    let mut rt = setup(&fixture, source);
    // Select a so the arrow binds a -> b and new nodes append to its parent row.
    let a = screen_of(&rt, center(node_rect(&rt, "a")));
    rt.pointer_move(a[0], a[1]);
    rt.pointer_down(a[0], a[1]);
    rt.pointer_up(a[0], a[1]);
    settle(&mut rt, 2);

    for key in [
        "toolbar-box",
        "toolbar-note",
        "toolbar-frame",
        "toolbar-arrow",
    ] {
        rt.try_click(key)
            .unwrap_or_else(|error| panic!("{key}: {error}"));
        settle(&mut rt, 3);
    }
    let created = fixture.read();
    for needle in [
        "<box w={120} h={80}",
        "<note title=\"Note\"",
        "<frame title=\"Frame\"",
        "<arrow id=\"",
    ] {
        assert!(
            created.contains(needle),
            "missing `{needle}` in:\n{created}"
        );
    }
    assert!(
        created.contains("from=\"a\""),
        "arrow should bind selected node:\n{created}"
    );
    assert!(rt.state.error().is_none(), "error: {:?}", rt.state.error());

    // Select the newly created/last arrow, then delete it with the Delete key.
    let arrow_id = created
        .split("<arrow id=\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .unwrap()
        .to_owned();
    let arrow_node = rt
        .state
        .node_by_public_id(&arrow_id)
        .expect("created arrow");
    let arrow_point = {
        let arrow = rt.state.layout().arrow(arrow_node).expect("routed arrow");
        match *arrow.path.segments.first().unwrap() {
            PathSegment::Line { to } => Point::new(
                (arrow.path.start.x + to.x) * 0.5,
                (arrow.path.start.y + to.y) * 0.5,
            ),
            PathSegment::Cubic { c1, c2, to } => {
                solidraw_core::CubicBezier::new(arrow.path.start, c1, c2, to).point_at(0.5)
            }
        }
    };
    let arrow_screen = screen_of(&rt, arrow_point);
    rt.pointer_move(arrow_screen[0], arrow_screen[1]);
    rt.pointer_down(arrow_screen[0], arrow_screen[1]);
    rt.pointer_up(arrow_screen[0], arrow_screen[1]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Delete,
        mods: Mods::default(),
    });
    settle(&mut rt, 3);
    let deleted = fixture.read();
    assert!(
        !deleted.contains(&format!("id=\"{arrow_id}\"")),
        "Delete key should remove the selected arrow:\n{deleted}"
    );
}

#[test]
fn detach_child_onto_canvas_sets_explicit_xy() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="board" w={520} h={320}>
      <row id="row" gap={8} pad={12}>
        <box id="a" w={80} h={40} />
        <box id="b" w={80} h={40} />
      </row>
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("detach");
    let mut rt = setup(&fixture, source);
    let a = center(node_rect(&rt, "a"));
    let start = screen_of(&rt, a);
    let board = node_rect(&rt, "board");
    let target_world = Point::new(board.right() - 60.0, board.bottom() - 60.0);
    let end = screen_of(&rt, target_world);
    drag(&mut rt, start, end);

    let edited = fixture.read();
    let row_start = edited.find("<row").unwrap();
    let row_end = edited.find("</row>").unwrap();
    let row_slice = &edited[row_start..row_end];
    assert!(
        !row_slice.contains("id=\"a\""),
        "a should leave the row:\n{edited}"
    );
    let a_line = edited
        .lines()
        .find(|line| line.contains("id=\"a\""))
        .unwrap();
    assert!(a_line.contains("x={"), "detach should write x: {a_line}");
    assert!(a_line.contains("y={"), "detach should write y: {a_line}");
    assert!(!a_line.contains("dx="), "detach should drop dx: {a_line}");
}

fn double_click(rt: &mut Runtime<ViewerState>, at: [f32; 2]) {
    rt.pointer_move(at[0], at[1]);
    for _ in 0..2 {
        rt.pointer_down(at[0], at[1]);
        rt.pointer_up(at[0], at[1]);
        settle(rt, 1);
    }
    settle(rt, 2);
}

#[test]
fn gap_handle_drag_works_inside_an_unstyled_row_in_canvas() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={500} h={300}>
      <row id="r" x={20} y={20} gap={40}>
        <box id="a" w={80} h={40} />
        <box id="b" w={80} h={40} />
      </row>
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("gap-canvas");
    let mut rt = setup(&fixture, source);
    let a = node_rect(&rt, "a");
    let b = node_rect(&rt, "b");
    let start = screen_of(&rt, Point::new((a.right() + b.x) * 0.5, a.y + a.h * 0.5));
    drag(&mut rt, start, [start[0] + 20.0, start[1]]);
    let edited = fixture.read();
    assert!(
        edited.contains("gap={60}"),
        "gap inside canvas should edit:\n{edited}"
    );
}

#[test]
fn grid_small_drag_nudges_and_cross_cell_drag_reorders() {
    let source = r#"export default function Scene() {
  return (
    <grid id="g" cols={2} gap={12}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
      <box id="c" w={80} h={40} />
      <box id="d" w={80} h={40} />
    </grid>
  );
}
"#;
    let fixture = Fixture::new("grid");
    let mut rt = setup(&fixture, source);
    let d = screen_of(&rt, center(node_rect(&rt, "d")));
    drag(&mut rt, d, [d[0] - 5.0, d[1]]);
    let nudged = fixture.read();
    assert!(
        nudged.contains("dx={-5}"),
        "small grid drag should nudge:\n{nudged}"
    );
    assert!(
        !nudged.contains("id=\"b\"")
            || nudged.find("id=\"a\"").unwrap() < nudged.find("id=\"d\"").unwrap(),
        "small grid drag must not reorder:\n{nudged}"
    );

    // Dragging d onto c's cell reorders them.
    let fixture = Fixture::new("grid-reorder");
    let mut rt = setup(&fixture, source);
    let d_rect = node_rect(&rt, "d");
    let c = screen_of(&rt, center(node_rect(&rt, "c")));
    let d_start = screen_of(&rt, center(d_rect));
    drag(&mut rt, d_start, c);
    let reordered = fixture.read();
    let pos_c = reordered.find("id=\"c\"").unwrap();
    let pos_d = reordered.find("id=\"d\"").unwrap();
    assert!(
        pos_d < pos_c,
        "cross-cell drag should reorder d before c:\n{reordered}"
    );
}

#[test]
fn arrow_between_siblings_does_not_break_relative_nudge() {
    let source = r#"export default function Scene() {
  return (
    <row id="r" gap={12} pad={12}>
      <box id="a" w={80} h={40} />
      <arrow id="e" from="a" to="b" />
      <box id="b" w={80} h={40} />
    </row>
  );
}
"#;
    let fixture = Fixture::new("arrow-between");
    let mut rt = setup(&fixture, source);
    let b = screen_of(&rt, center(node_rect(&rt, "b")));
    drag(&mut rt, b, [b[0] + 5.0, b[1]]);
    let edited = fixture.read();
    assert!(
        edited.contains("id=\"b\" w={80} h={40} dx={5}"),
        "expected nudge on b:\n{edited}"
    );
    assert!(edited.find("id=\"a\"").unwrap() < edited.find("id=\"e\"").unwrap());
}

#[test]
fn undo_refuses_to_overwrite_external_disk_edit() {
    let fixture = Fixture::new("undo-external");
    let mut rt = setup(&fixture, ROW_SCENE);
    let a = screen_of(&rt, center(node_rect(&rt, "a")));
    drag(&mut rt, a, [a[0] + 10.0, a[1] + 10.0]);
    let external = fixture.read().replace(
        "</row>",
        "  <box id=\"external\" w={10} h={10} />\n    </row>",
    );
    fixture.write(&external);
    rt.state.reload_from_disk();
    assert!(!rt.state.undo(), "undo must refuse after an external edit");
    let after = fixture.read();
    assert!(
        after.contains("id=\"external\""),
        "external edit must survive:\n{after}"
    );
    assert!(rt.state.toast().is_some(), "refusal should show a toast");
}

#[test]
fn bend_handle_writes_bend_for_curve_and_waypoints_for_straight_or_ortho() {
    for route in ["straight", "ortho", "curve"] {
        let source = format!(
            r#"export default function Scene() {{
  return (
    <canvas id="cv" w={{500}} h={{300}}>
      <box id="a" x={{20}} y={{100}} w={{80}} h={{40}} />
      <box id="b" x={{300}} y={{100}} w={{80}} h={{40}} />
      <arrow id="e" from="a" to="b" route="{route}" />
    </canvas>
  );
}}
"#
        );
        let fixture = Fixture::new(&format!("bend-{route}"));
        let mut rt = setup(&fixture, &source);
        let a = node_rect(&rt, "a");
        let b = node_rect(&rt, "b");
        let mid = screen_of(&rt, Point::new((a.right() + b.x) * 0.5, a.y + a.h * 0.5));
        let e = rt.state.node_by_public_id("e").unwrap();
        let before = format!("{:?}", rt.state.layout().arrow(e).unwrap().path);
        double_click(&mut rt, mid);
        rt.pointer_move(mid[0], mid[1]);
        rt.pointer_down(mid[0], mid[1]);
        rt.pointer_up(mid[0], mid[1]);
        settle(&mut rt, 2);
        // The handle drag should be recognised from the selected arrow's midpoint.
        rt.pointer_move(mid[0], mid[1]);
        rt.pointer_down(mid[0], mid[1]);
        settle(&mut rt, 1);
        for step in 1..=4 {
            rt.pointer_move(mid[0], mid[1] + 50.0 * (step as f32 / 4.0));
            settle(&mut rt, 1);
        }
        rt.pointer_up(mid[0], mid[1] + 50.0);
        settle(&mut rt, 3);
        let edited = fixture.read();
        let after = format!(
            "{:?}",
            rt.state
                .layout()
                .arrow(rt.state.node_by_public_id("e").unwrap())
                .unwrap()
                .path
        );
        assert_ne!(before, after, "route {route} path should change:\n{edited}");
        if route == "curve" {
            assert!(
                edited.contains("bend={"),
                "curve should write bend:\n{edited}"
            );
        } else {
            assert!(
                edited.contains("waypoints={["),
                "route {route} should write waypoints:\n{edited}"
            );
        }
    }
}

#[test]
fn refusal_toast_is_brief_and_expires_after_frames() {
    let source = r#"export default function Scene() {
  const items = [1];
  return (
    <row id="row" pad={12}>
      {items.map((item) => <box id="item" w={80} h={40} />)}
    </row>
  );
}
"#;
    let fixture = Fixture::new("toast-expire");
    let mut rt = setup(&fixture, source);
    let start = screen_of(&rt, center(node_rect(&rt, "item")));
    drag(&mut rt, start, [start[0], start[1] + 20.0]);
    assert!(rt.state.toast().is_some());
    settle(&mut rt, 400);
    assert!(
        rt.state.toast().is_none(),
        "toast should expire after a brief time"
    );
    assert!(
        !rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("toast"))
    );
}

#[test]
fn small_node_double_click_works_when_zoomed_out_and_jitter_does_not_write() {
    let source = r#"export default function Scene() {
  return (
    <row id="r" pad={12}>
      <text id="t">Alpha label</text>
    </row>
  );
}
"#;
    let fixture = Fixture::new("small-zoom");
    let mut rt = setup(&fixture, source);
    rt.state.set_camera(0.5, [40.0, 120.0]);
    settle(&mut rt, 2);
    let p = screen_of(&rt, center(node_rect(&rt, "t")));
    double_click(&mut rt, p);
    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("inline-text-input")),
        "double-click at 50% zoom should open inline editor"
    );
    rt.key(KeyEvent {
        key: Key::Escape,
        mods: Mods::default(),
    });
    settle(&mut rt, 2);

    let jitter_source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={500} h={300}>
      <box id="a" x={20} y={100} w={80} h={40} />
      <box id="b" x={300} y={100} w={80} h={40} />
      <arrow id="e" from="a" to="b" />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("jitter");
    let mut rt = setup(&fixture, jitter_source);
    let a = node_rect(&rt, "a");
    let b = node_rect(&rt, "b");
    let mid = screen_of(&rt, Point::new((a.right() + b.x) * 0.5, a.y + a.h * 0.5));
    rt.pointer_move(mid[0], mid[1]);
    rt.pointer_down(mid[0], mid[1]);
    rt.pointer_up(mid[0], mid[1]);
    settle(&mut rt, 2);
    let e = rt.state.node_by_public_id("e").unwrap();
    let end = match *rt
        .state
        .layout()
        .arrow(e)
        .unwrap()
        .path
        .segments
        .last()
        .unwrap()
    {
        PathSegment::Line { to } | PathSegment::Cubic { to, .. } => to,
    };
    let end_screen = screen_of(&rt, end);
    rt.pointer_move(end_screen[0], end_screen[1]);
    rt.pointer_down(end_screen[0], end_screen[1]);
    settle(&mut rt, 1);
    rt.pointer_move(end_screen[0] - 1.0, end_screen[1]);
    settle(&mut rt, 1);
    rt.pointer_up(end_screen[0] - 1.0, end_screen[1]);
    settle(&mut rt, 2);
    assert_eq!(
        fixture.read(),
        jitter_source,
        "1px jitter must not rewrite arrow"
    );
}

#[test]
fn inline_editing_a_labelled_box_updates_its_label_without_adding_children() {
    let source = r#"export default function Scene() {
  return (
    <row id="r" pad={12}>
      <box id="a" label="Old" w={120} h={80} />
    </row>
  );
}
"#;
    let fixture = Fixture::new("label-edit");
    let mut rt = setup(&fixture, source);
    let p = screen_of(&rt, center(node_rect(&rt, "a")));
    double_click(&mut rt, p);
    rt.key(KeyEvent {
        key: Key::Text("New".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Enter,
        mods: Mods::default(),
    });
    settle(&mut rt, 3);
    let edited = fixture.read();
    assert!(
        edited.contains("label=\"New\""),
        "label should update:\n{edited}"
    );
    assert!(
        !edited.contains(">New<"),
        "editing label must not add child text:\n{edited}"
    );
    let a = rt.state.node_by_public_id("a").unwrap();
    let lines: Vec<String> = rt
        .state
        .layout()
        .get(a)
        .unwrap()
        .text_lines
        .iter()
        .map(|line| line.text.clone())
        .collect();
    assert_eq!(lines, vec!["New".to_owned()]);
}

#[test]
fn toolbar_arrow_binds_the_selected_node_first() {
    let fixture = Fixture::new("arrow-selection");
    let mut rt = setup(&fixture, ROW_SCENE);
    let c = screen_of(&rt, center(node_rect(&rt, "c")));
    rt.pointer_move(c[0], c[1]);
    rt.pointer_down(c[0], c[1]);
    rt.pointer_up(c[0], c[1]);
    settle(&mut rt, 2);
    rt.try_click("toolbar-arrow").unwrap();
    settle(&mut rt, 3);
    let edited = fixture.read();
    let arrow_line = edited
        .lines()
        .find(|line| line.contains("<arrow"))
        .expect("created arrow");
    assert!(
        arrow_line.contains("from=\"c\""),
        "arrow should bind selected c: {arrow_line}"
    );
}

#[test]
fn west_resize_on_canvas_child_adjusts_x_and_w() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={500} h={300}>
      <box id="a" x={20} y={100} w={80} h={40} />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("west-resize");
    let mut rt = setup(&fixture, source);
    let a = node_rect(&rt, "a");
    let center_screen = screen_of(&rt, center(a));
    rt.pointer_move(center_screen[0], center_screen[1]);
    rt.pointer_down(center_screen[0], center_screen[1]);
    rt.pointer_up(center_screen[0], center_screen[1]);
    settle(&mut rt, 2);
    let west = Point::new(a.x, a.y + a.h * 0.5);
    let start = screen_of(&rt, west);
    drag(&mut rt, start, [start[0] - 20.0, start[1]]);
    let edited = fixture.read();
    assert!(
        edited.contains("x={0}"),
        "west resize should update x:\n{edited}"
    );
    assert!(
        edited.contains("w={100}"),
        "west resize should update w:\n{edited}"
    );
}

#[test]
fn open_inline_editor_reconciles_after_external_reload() {
    let source = r#"export default function Scene() {
  return (
    <row id="r" pad={12}>
      <text id="t">Alpha</text>
    </row>
  );
}
"#;
    let fixture = Fixture::new("inline-reload");
    let mut rt = setup(&fixture, source);
    let p = screen_of(&rt, center(node_rect(&rt, "t")));
    double_click(&mut rt, p);
    rt.key(KeyEvent {
        key: Key::Text("Edited".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 1);
    // External edit shifts the source spans while the editor is open.
    fixture.write(&source.replace("Alpha", "External longer text"));
    rt.state.reload_from_disk();
    rt.invalidate();
    settle(&mut rt, 3);
    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("inline-text-input")),
        "inline editor should survive a reload of its still-present node"
    );
    rt.key(KeyEvent {
        key: Key::Enter,
        mods: Mods::default(),
    });
    settle(&mut rt, 3);
    let edited = fixture.read();
    assert!(
        edited.contains(">Edited<"),
        "commit should target the reconciled source span:\n{edited}"
    );
    assert!(!edited.contains("External longer text"));
}

fn click(rt: &mut Runtime<ViewerState>, at: [f32; 2]) {
    rt.pointer_move(at[0], at[1]);
    rt.pointer_down(at[0], at[1]);
    rt.pointer_up(at[0], at[1]);
    settle(rt, 2);
}

#[test]
fn dragging_a_node_back_to_its_start_writes_nothing() {
    let fixture = Fixture::new("drag-back");
    let mut rt = setup(&fixture, ROW_SCENE);
    let before = node_rect(&rt, "a");
    let start = screen_of(&rt, center(before));
    rt.pointer_move(start[0], start[1]);
    rt.pointer_down(start[0], start[1]);
    settle(&mut rt, 1);
    for offset in [20.0, 12.0, 1.0] {
        rt.pointer_move(start[0] + offset, start[1]);
        settle(&mut rt, 1);
    }
    rt.pointer_up(start[0] + 1.0, start[1]);
    settle(&mut rt, 3);
    assert_eq!(fixture.read(), ROW_SCENE);
    assert_eq!(node_rect(&rt, "a"), before);
}

#[test]
fn a_drag_just_past_the_slop_saves_what_it_previews() {
    let fixture = Fixture::new("drag-slop");
    let mut rt = setup(&fixture, ROW_SCENE);
    let before = node_rect(&rt, "a");
    let start = screen_of(&rt, center(before));
    drag(&mut rt, start, [start[0], start[1] + 3.5]);
    assert!(fixture.read().contains("dy={3.5}"), "{}", fixture.read());
    assert!((node_rect(&rt, "a").y - before.y - 3.5).abs() < 1e-6);
}

#[test]
fn resizing_past_the_opposite_edge_keeps_that_edge_in_place() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={500} h={300}>
      <box id="a" x={100} y={100} w={50} h={40} />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("resize-clamp");
    let mut rt = setup(&fixture, source);
    let a = node_rect(&rt, "a");
    let middle = screen_of(&rt, center(a));
    click(&mut rt, middle);
    let start = screen_of(&rt, Point::new(a.x, a.y + a.h * 0.5));
    drag(&mut rt, start, [start[0] + 200.0, start[1]]);
    let edited = fixture.read();
    assert!(
        edited.contains("x={149}") && edited.contains("w={1}"),
        "{edited}"
    );
}

#[test]
fn bend_handle_keeps_the_other_waypoints() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={600} h={400}>
      <box id="a" x={20} y={20} w={80} h={40} />
      <box id="b" x={400} y={300} w={80} h={40} />
      <arrow id="e" from="a" to="b" route="straight" waypoints={[{ x: 200, y: 40.043 }, { x: 200, y: 320.043 }]} />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("waypoints");
    let mut rt = setup(&fixture, source);
    let origin = node_rect(&rt, "cv");
    let on_leg = screen_of(&rt, Point::new(origin.x + 200.0, origin.y + 80.0));
    click(&mut rt, on_leg);
    // The handle sits at the middle of the path, on the long vertical leg.
    let edge = rt.state.node_by_public_id("e").unwrap();
    let path = rt.state.layout().arrow(edge).unwrap().path.clone();
    let end = match *path.segments.last().unwrap() {
        PathSegment::Line { to } | PathSegment::Cubic { to, .. } => to,
    };
    let corner_a = Point::new(origin.x + 200.0, origin.y + 40.043);
    let corner_b = Point::new(origin.x + 200.0, origin.y + 320.043);
    let length = |a: Point, b: Point| (a.x - b.x).hypot(a.y - b.y);
    let first = length(path.start, corner_a);
    let half = (first + 280.0 + length(corner_b, end)) * 0.5;
    let handle = screen_of(&rt, Point::new(corner_a.x, corner_a.y + half - first));
    drag(&mut rt, handle, [handle[0] + 60.0, handle[1]]);

    let edited = fixture.read();
    let line = edited.lines().find(|line| line.contains("<arrow")).unwrap();
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    assert_ne!(edited, source, "the drag should be written");
    assert_eq!(compact.matches("x:").count(), 3, "{line}");
    assert!(compact.contains("[{x:200,y:40.043},{x:260,"), "{line}");
    assert!(compact.contains("{x:200,y:320.043}]"), "{line}");
}

#[test]
fn arrow_end_dropped_on_a_boxes_text_binds_to_the_box() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={520} h={260}>
      <box id="a" x={20} y={20} w={80} h={40} />
      <box id="b" x={200} y={20} w={80} h={40} />
      <box id="c" x={200} y={150} w={80} h={40}><text>API</text></box>
      <arrow id="edge" from="a" to="b" route="straight" />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("arrow-nested");
    let mut rt = setup(&fixture, source);
    let a = node_rect(&rt, "a");
    let b = node_rect(&rt, "b");
    let mid = screen_of(&rt, Point::new((a.right() + b.x) * 0.5, center(a).y));
    click(&mut rt, mid);
    let start = screen_of(&rt, Point::new(b.x, center(b).y));
    let target = screen_of(&rt, center(node_rect(&rt, "c")));
    drag(&mut rt, start, target);
    assert!(fixture.read().contains("to=\"c\""), "{}", fixture.read());
}

#[test]
fn edits_are_refused_when_the_file_changed_after_the_scene_loaded() {
    let source = r#"export default function Scene() {
  return (
    <col id="r" pad={12} gap={12}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
    </col>
  );
}
"#;
    let fixture = Fixture::new("stale-spans");
    let mut rt = setup(&fixture, source);
    let swapped = source
        .replace("id=\"a\"", "id=\"tmp\"")
        .replace("id=\"b\"", "id=\"a\"")
        .replace("id=\"tmp\"", "id=\"b\"");
    fixture.write(&swapped);
    let start = screen_of(&rt, center(node_rect(&rt, "a")));
    drag(&mut rt, start, [start[0] + 20.0, start[1]]);
    assert_eq!(fixture.read(), swapped, "the external edit must survive");
    assert!(rt.state.toast().is_some());

    // The refusal reloaded the scene, so the same gesture works now.
    let start = screen_of(&rt, center(node_rect(&rt, "a")));
    drag(&mut rt, start, [start[0] + 20.0, start[1]]);
    let edited = fixture.read();
    let line = edited
        .lines()
        .find(|line| line.contains("id=\"a\""))
        .unwrap();
    assert!(line.contains("dx={20}"), "{edited}");
}

#[test]
fn selection_follows_a_node_moved_by_an_external_edit() {
    let fixture = Fixture::new("reload-selection");
    let mut rt = setup(&fixture, ROW_SCENE);
    let b = screen_of(&rt, center(node_rect(&rt, "b")));
    click(&mut rt, b);
    fixture.write(&format!("// a new first line\n{ROW_SCENE}"));
    rt.state.reload_from_disk();
    let b = rt.state.node_by_public_id("b").unwrap();
    let loc = &rt.state.scene().node(b).unwrap().source().unwrap().loc;
    assert_eq!(rt.state.selected().iter().collect::<Vec<_>>(), vec![loc]);
}

fn turned_point(rt: &Runtime<ViewerState>, x: f64, y: f64) -> [f32; 2] {
    let origin = node_rect(rt, "cv");
    screen_of(rt, Point::new(origin.x + x, origin.y + y))
}

#[test]
fn resizing_a_rotated_node_follows_its_own_side_and_keeps_the_opposite_one() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={600} h={500}>
      <box id="a" x={200} y={200} w={100} h={60} rotation={90} />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("rotated-resize");
    let mut rt = setup(&fixture, source);
    // Drawn from (220,180) to (280,280): the east side is the bottom one.
    let at = turned_point(&rt, 250.0, 230.0);
    click(&mut rt, at);
    let from = turned_point(&rt, 250.0, 280.0);
    let to = turned_point(&rt, 250.0, 320.0);
    drag(&mut rt, from, to);
    let edited = fixture.read();
    // Now drawn from (220,180) to (280,320): center (250,250), 140 by 60 before the turn.
    assert!(edited.contains("w={140}"), "{edited}");
    assert!(edited.contains("x={180}"), "{edited}");
    assert!(edited.contains("y={220}"), "{edited}");
    assert!(edited.contains("h={60}"), "{edited}");
}

#[test]
fn dragging_inside_a_rotated_parent_follows_the_pointer() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={600} h={500}>
      <row id="r" x={200} y={200} w={200} h={100} rotation={90}>
        <box id="a" w={80} h={60} />
      </row>
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("rotated-nudge");
    let mut rt = setup(&fixture, source);
    let row = center(node_rect(&rt, "r"));
    let a = center(node_rect(&rt, "a"));
    // A quarter turn clockwise about the row's center.
    let drawn = Point::new(row.x - (a.y - row.y), row.y + (a.x - row.x));
    let from = screen_of(&rt, drawn);
    let to = screen_of(&rt, Point::new(drawn.x, drawn.y + 20.0));
    drag(&mut rt, from, to);
    let edited = fixture.read();
    assert!(edited.contains("dx={20}"), "{edited}");
    assert!(!edited.contains("dy="), "{edited}");
}

#[test]
fn detaching_from_a_rotated_parent_lands_under_the_pointer() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={700} h={600}>
      <row id="r" x={100} y={200} w={200} h={100} rotation={90}>
        <box id="a" w={80} h={60} />
      </row>
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("rotated-detach");
    let mut rt = setup(&fixture, source);
    let row = center(node_rect(&rt, "r"));
    let a = center(node_rect(&rt, "a"));
    let drawn = Point::new(row.x - (a.y - row.y), row.y + (a.x - row.x));
    let goal = Point::new(drawn.x + 300.0, drawn.y + 40.0);
    let (from, to) = (screen_of(&rt, drawn), screen_of(&rt, goal));
    drag(&mut rt, from, to);
    assert_ne!(fixture.read(), source, "the drag should be written");
    let landed = center(node_rect(&rt, "a"));
    assert!(
        (landed.x - goal.x).abs() < 0.2 && (landed.y - goal.y).abs() < 0.2,
        "{landed:?} should be {goal:?}"
    );
}

#[test]
fn an_arrow_end_dropped_inside_a_rotated_parent_lands_under_the_pointer() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={700} h={700}>
      <canvas id="in" x={200} y={250} w={300} h={200} rotation={90}>
        <box id="a" x={20} y={70} w={60} h={60} />
        <arrow id="e" from="a" to={{ x: 200, y: 100 }} route="straight" />
      </canvas>
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("rotated-arrow");
    let mut rt = setup(&fixture, source);
    // The inner canvas turns about (350,350), so its (x,y) is drawn at (450-y, 200+x).
    let on_arrow = turned_point(&rt, 350.0, 350.0);
    click(&mut rt, on_arrow);
    let from = turned_point(&rt, 350.0, 400.0);
    let to = turned_point(&rt, 390.0, 440.0);
    drag(&mut rt, from, to);
    let edited = fixture.read();
    let compact: String = edited.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(compact.contains("to={{x:240,y:60}}"), "{edited}");
}

#[test]
fn the_end_of_a_rotated_arrow_lands_under_the_pointer() {
    let source = r#"export default function Scene() {
  return (
    <canvas id="cv" w={700} h={700}>
      <arrow id="e" from={{ x: 200, y: 300 }} to={{ x: 400, y: 300 }} route="straight" rotation={90} />
    </canvas>
  );
}
"#;
    let fixture = Fixture::new("own-rotation");
    let mut rt = setup(&fixture, source);
    // Drawn from (300,200) down to (300,400).
    let on_arrow = turned_point(&rt, 300.0, 260.0);
    click(&mut rt, on_arrow);
    let from = turned_point(&rt, 300.0, 400.0);
    let to = turned_point(&rt, 360.0, 450.0);
    drag(&mut rt, from, to);
    assert_ne!(fixture.read(), source, "the drag should be written");
    let edge = rt.state.node_by_public_id("e").unwrap();
    let path = rt.state.layout().arrow(edge).unwrap().path.clone();
    let end = match *path.segments.last().unwrap() {
        PathSegment::Line { to } | PathSegment::Cubic { to, .. } => to,
    };
    let middle = path.start.lerp(end, 0.5);
    let drawn = Point::new(middle.x - (end.y - middle.y), middle.y + (end.x - middle.x));
    let origin = node_rect(&rt, "cv");
    let goal = Point::new(origin.x + 360.0, origin.y + 450.0);
    assert!(drawn.distance(goal) < 0.3, "{drawn:?} should be {goal:?}");
}
