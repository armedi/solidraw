use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use rune::render::cpu_boot::{CpuPainter, Scene, Target, attach_text};
use rune::{Drag, Env, Runtime};
use solidraw_app::viewer::{ViewerState, view};

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "solidraw-viewer-{name}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"viewer-fixture","private":true,"type":"module"}"#,
        )
        .unwrap();
        let vendor =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../solidraw-js/tests/fixtures/vendor");
        copy_dir(&vendor, &root.join("node_modules"));
        Self { root }
    }

    fn path(&self) -> &Path {
        &self.root
    }

    fn entry(&self) -> PathBuf {
        self.root.join("scene.tsx")
    }

    fn write(&self, relative: &str, contents: &str) {
        let path = self.root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, contents).unwrap();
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

const SCENE: &str = r#"
import { createSignal } from "solid-js";

export default function Scene() {
  const [label, setLabel] = createSignal("Before");
  const [count, setCount] = createSignal(0);
  const bump = () => {
    setCount((value) => value + 1);
    setLabel("After");
  };
  return (
    <col id="page" gap={24}>
      <row id="top" gap={12}>
        <text id="status">Status: {label()} {count()}</text>
      </row>
      <row id="diagram" gap={40} align="center">
        <box id="a" w={120} h={64} onClick={bump}>Alpha</box>
        <box id="b" w={120} h={64}>Beta</box>
        <box id="c" w={120} h={64} fill="blue">Gamma</box>
        <arrow id="edge-a-b" from="a" to="b" route="curve" />
        <arrow id="edge-b-c" from="b" to="c" route="curve" endHead="triangle" />
      </row>
      <frame id="frame" title="Details" pad={12}>
        <text id="frame-body">Frame body</text>
      </frame>
      <table id="table" title="Rows" striped columns={[{ label: "Name" }, { label: "Value" }]}>
        <tr><text>Alpha</text><text>1</text></tr>
      </table>
      <note id="note" title="Hint" anchor="a" side="right">Remember to save</note>
    </col>
  );
}
"#;

fn setup_runtime(fixture: &Fixture) -> Runtime<ViewerState> {
    fixture.write("scene.tsx", SCENE);
    let state = ViewerState::from_path(&fixture.entry(), None).expect("open viewer state");
    assert_eq!(state.error(), None, "fixture scene should load");
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    rt
}

fn settle(rt: &mut Runtime<ViewerState>, frames: usize) {
    for _ in 0..frames {
        rt.frame(1.0 / 60.0);
    }
}

fn center_view_camera(rt: &mut Runtime<ViewerState>, zoom: f32) {
    let bounds = rt.state.layout().bounds;
    let (w, h) = (1024.0_f64, 768.0_f64);
    let cx = bounds.x + bounds.w * 0.5;
    let cy = bounds.y + bounds.h * 0.5;
    let pan = [
        (w * 0.5 - cx * f64::from(zoom)) as f32,
        (h * 0.5 - cy * f64::from(zoom)) as f32,
    ];
    rt.state.set_camera(zoom, pan);
    // Let live-scale text settle to exact-scale crisp rasterization (>0.1 s).
    settle(rt, 14);
}

struct Captured {
    png: Vec<u8>,
    non_background: usize,
    width: u32,
    height: u32,
}

fn capture_png(
    rt: &mut Runtime<ViewerState>,
    painter: &mut CpuPainter,
    width: u32,
    height: u32,
) -> Captured {
    painter.forget();
    painter.fill_masks(&mut rt.text.atlas);
    let spatial_nodes: Vec<_> = rt.spatial_nodes().to_vec();
    let mut scene = Scene::new(
        &rt.instances,
        &rt.text.atlas,
        &rt.images,
        (width, height),
        rt.clear_color(),
    )
    .srgb_blend(rt.srgb_blend())
    .dither(rt.dither())
    .fade_stops(rt.fade_stops())
    .backdrop_filters(rt.backdrop_filters())
    .layer_render_effects(rt.layer_render_effects())
    .font_smoothing(rt.font_smoothing());
    if !spatial_nodes.is_empty() {
        scene = scene.spatial_nodes(&spatial_nodes);
    }
    let mut bgra = vec![0u8; (width * height * 4) as usize];
    {
        let mut target = Target::new(&mut bgra, width, height);
        painter
            .paint(&scene, &mut target)
            .expect("CpuPainter paints the viewer frame");
    }
    let rgba: Vec<u8> = bgra
        .as_chunks::<4>()
        .0
        .iter()
        .flat_map(|pixel| [pixel[2], pixel[1], pixel[0], pixel[3]])
        .collect();
    let background = [rgba[0], rgba[1], rgba[2], rgba[3]];
    let non_background = rgba
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|pixel| **pixel != background)
        .count();
    let png = encode_png(width, height, &rgba);
    Captured {
        png,
        non_background,
        width,
        height,
    }
}

fn decode_captured(captured: &Captured) -> Vec<u8> {
    let mut reader = png::Decoder::new(std::io::Cursor::new(captured.png.as_slice()))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut pixels).unwrap();
    pixels.truncate(info.buffer_size());
    pixels
}

fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(rgba).unwrap();
    }
    bytes
}

fn png_dimensions(bytes: &[u8]) -> (u32, u32) {
    assert_eq!(&bytes[0..8], b"\x89PNG\r\n\x1a\n");
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    (width, height)
}

#[test]
fn renders_real_solidjs_layout_and_row_at_three_zooms_with_cpu_painter() {
    let fixture = Fixture::new("zoom-render");
    let mut rt = setup_runtime(&fixture);
    let mut painter = CpuPainter::new(2);

    for (label, zoom) in [("0.25", 0.25_f32), ("1.0", 1.0_f32), ("4.0", 4.0_f32)] {
        center_view_camera(&mut rt, zoom);
        let captured = capture_png(&mut rt, &mut painter, 1024, 768);
        let (w, h) = png_dimensions(&captured.png);
        assert_eq!(
            (w, h),
            (captured.width, captured.height),
            "{label}: PNG size"
        );
        assert!(
            captured.non_background > 500,
            "{label}: expected a non-blank PNG, got {} non-background pixels",
            captured.non_background
        );
        assert!(
            rt.state.camera().scale() == zoom,
            "{label}: camera scale was {}",
            rt.state.camera().scale()
        );
    }
}

#[test]
fn hit_tests_boxes_and_bezier_arrows_at_transformed_coordinates() {
    let fixture = Fixture::new("hit");
    fixture.write("scene.tsx", SCENE);
    let mut state = ViewerState::from_path(&fixture.entry(), None).unwrap();
    let a = state.node_by_public_id("a").expect("box a");
    let edge = state.node_by_public_id("edge-a-b").expect("arrow edge-a-b");
    let box_rect = state.layout().get(a).expect("a layout").rect;
    assert!(
        state
            .layout()
            .arrow(edge)
            .expect("arrow layout")
            .path
            .segments
            .iter()
            .any(|segment| matches!(segment, solidraw_core::PathSegment::Cubic { .. })),
        "curve arrow should be routed as a cubic Bézier"
    );

    let arrow_point = {
        let arrow = state.layout().arrow(edge).unwrap();
        let first = arrow.path.segments.first().copied().unwrap();
        match first {
            solidraw_core::PathSegment::Line { to } => solidraw_core::Point::new(
                (arrow.path.start.x + to.x) * 0.5,
                (arrow.path.start.y + to.y) * 0.5,
            ),
            solidraw_core::PathSegment::Cubic { c1, c2, to } => {
                solidraw_core::CubicBezier::new(arrow.path.start, c1, c2, to).point_at(0.5)
            }
        }
    };

    for zoom in [0.25_f32, 1.0_f32, 4.0_f32] {
        let pan = [-60.0_f32 * zoom, -30.0_f32 * zoom];
        state.set_camera(zoom, pan);
        let box_center = [
            box_rect.x as f32 + box_rect.w as f32 * 0.5,
            box_rect.y as f32 + box_rect.h as f32 * 0.5,
        ];
        let box_screen = state.camera().world_to_screen(box_center);
        assert_eq!(
            state.hit_test_screen(box_screen),
            Some(a),
            "box hit at zoom {zoom}"
        );

        let arrow_screen = state
            .camera()
            .world_to_screen([arrow_point.x as f32, arrow_point.y as f32]);
        assert_eq!(
            state.hit_test_screen(arrow_screen),
            Some(edge),
            "Bézier arrow hit at zoom {zoom}"
        );
    }
}

#[test]
fn clicking_reactive_onclick_node_updates_scene_and_rendered_png() {
    let fixture = Fixture::new("click");
    let mut rt = setup_runtime(&fixture);
    center_view_camera(&mut rt, 2.0);
    let mut painter = CpuPainter::new(2);
    let before = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(before.non_background > 500);

    let a = rt.state.node_by_public_id("a").unwrap();
    let rect = rt.state.layout().get(a).expect("box a layout").rect;
    let world = [
        rect.x as f32 + rect.w as f32 * 0.5,
        rect.y as f32 + rect.h as f32 * 0.5,
    ];
    let screen = rt.state.camera().world_to_screen(world);

    rt.pointer_move(screen[0], screen[1]);
    rt.pointer_down(screen[0], screen[1]);
    rt.pointer_up(screen[0], screen[1]);
    settle(&mut rt, 6);

    let status = {
        let scene = rt.state.scene();
        let id = scene.node_by_id("status").expect("status node");
        scene.text_content(id)
    };
    assert_eq!(
        status, "Status: After 1",
        "reactive onClick updated the scene"
    );
    assert!(
        rt.state.selected().is_empty(),
        "interactive elements dispatch to SolidJS without being selected in default mode"
    );
    let elements = rt.elements();
    assert!(
        elements.iter().any(|element| element
            .text
            .as_deref()
            .is_some_and(|text| text.contains("After"))),
        "updated text should be part of the rendered Rune frame"
    );

    let after = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(after.non_background > 500);
    assert_ne!(
        before.png, after.png,
        "rendered PNG must reflect the new scene"
    );
}

#[test]
fn reload_from_disk_preserves_camera_and_recovers_from_errors() {
    let fixture = Fixture::new("reload");
    let mut rt = setup_runtime(&fixture);
    rt.state.set_camera(1.5, [-80.0, -40.0]);
    settle(&mut rt, 14);
    let camera_before = (rt.state.camera().scale(), rt.state.camera().pan());

    // Select non-interactive box c so selection persistence can be checked as well.
    let c = rt.state.node_by_public_id("c").unwrap();
    let rect = rt.state.layout().get(c).unwrap().rect;
    let center = rt.state.camera().world_to_screen([
        rect.x as f32 + rect.w as f32 * 0.5,
        rect.y as f32 + rect.h as f32 * 0.5,
    ]);
    rt.pointer_down(center[0], center[1]);
    rt.pointer_up(center[0], center[1]);
    settle(&mut rt, 4);
    let selected_before = rt.state.selected().clone();
    assert!(!selected_before.is_empty());

    let updated = SCENE
        .replace("Frame body", "Frame body v2")
        .replace("Remember to save", "Saved");
    fixture.write("scene.tsx", &updated);
    assert!(rt.state.reload_from_disk(), "reload should report a change");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let text = {
        let scene = rt.state.scene();
        let id = scene.node_by_id("frame-body").expect("frame-body node");
        scene.text_content(id)
    };
    assert_eq!(text, "Frame body v2");
    assert_eq!(
        (rt.state.camera().scale(), rt.state.camera().pan()),
        camera_before,
        "live reload preserves camera pan/zoom"
    );
    assert_eq!(
        rt.state.selected(),
        &selected_before,
        "selection survives reload"
    );
    assert_eq!(rt.state.error(), None);

    let mut painter = CpuPainter::new(2);
    let reloaded = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(reloaded.non_background > 500);
    assert!(rt.elements().iter().any(|element| {
        element
            .text
            .as_deref()
            .is_some_and(|value| value.contains("Frame body v2"))
    }));

    // A broken TSX file keeps the last good frame and camera but raises the banner error.
    fixture.write(
        "scene.tsx",
        "export default function Scene() { const = ; }\n",
    );
    assert!(rt.state.reload_from_disk());
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.state.error().is_some(),
        "broken scene should surface an error"
    );
    assert_eq!(
        (rt.state.camera().scale(), rt.state.camera().pan()),
        camera_before
    );
    let still_last_good = {
        let scene = rt.state.scene();
        let id = scene.node_by_id("frame-body").expect("last good node kept");
        scene.text_content(id)
    };
    assert_eq!(still_last_good, "Frame body v2");
    let error_frame = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(error_frame.non_background > 500);
    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("error-banner"))
    );

    // A successful reactive event on the last good frame must not hide the
    // sticky reload failure while disk source is still broken.
    let a = rt.state.node_by_public_id("a").unwrap();
    let rect = rt.state.layout().get(a).unwrap().rect;
    let at = rt.state.camera().world_to_screen([
        (rect.x + rect.w * 0.5) as f32,
        (rect.y + rect.h * 0.5) as f32,
    ]);
    rt.pointer_down(at[0], at[1]);
    rt.pointer_up(at[0], at[1]);
    settle(&mut rt, 3);
    assert!(
        rt.state.error().is_some(),
        "reload failure banner must persist across unrelated reactive events"
    );

    // Fixing the file clears the banner and applies the new source.
    let fixed = SCENE.replace("Frame body", "Frame body v3");
    fixture.write("scene.tsx", &fixed);
    assert!(rt.state.reload_from_disk());
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.error(), None);
    let fixed_text = {
        let scene = rt.state.scene();
        let id = scene.node_by_id("frame-body").expect("frame-body node");
        scene.text_content(id)
    };
    assert_eq!(fixed_text, "Frame body v3");
    assert_eq!(
        (rt.state.camera().scale(), rt.state.camera().pan()),
        camera_before
    );
}

#[test]
fn page_tabs_switch_pages_in_a_project() {
    let fixture = Fixture::new("pages");
    fixture.write(
        "pages/index.tsx",
        r#"export default function Page() { return <row id="one"><text id="label">First page</text></row>; }"#,
    );
    fixture.write(
        "pages/second.tsx",
        r#"export default function Page() { return <row id="two"><text id="label">Second page</text></row>; }"#,
    );
    let state = ViewerState::from_path(fixture.path(), None).expect("open project pages");
    assert_eq!(
        state.page_slugs(),
        vec!["index".to_owned(), "second".to_owned()]
    );
    assert_eq!(state.active_page(), 0);
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    assert!(
        rt.elements()
            .iter()
            .any(|element| element.key.as_deref() == Some("page-tab-1")),
        "page tabs should be rendered for multi-page projects"
    );
    rt.click("page-tab-1");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.active_page(), 1);
    let text = {
        let scene = rt.state.scene();
        let id = scene.node_by_id("label").expect("label");
        scene.text_content(id)
    };
    assert_eq!(text, "Second page");
}

// Keep unused import from drifting if tests are extended to drag helpers.
#[allow(dead_code)]
fn _drag_type_hint(_: &Drag) {}

const ALL_PRIMITIVES_SCENE: &str = r##"
export default function Scene() {
  return (
    <frame id="all" pad={16} gap={12}>
      <row gap={8}>
        <box id="rect" w={80} h={40}>rect</box>
        <box id="pill" w={80} h={40} shape="pill">pill</box>
        <box id="ellipse" w={80} h={40} shape="ellipse">ellipse</box>
        <box id="diamond" w={80} h={40} shape="diamond">diamond</box>
        <box id="cylinder" w={80} h={40} shape="cylinder">cylinder</box>
      </row>
      <text id="text">Plain text</text>
      <frame id="frame" title="Frame"><text>body</text></frame>
      <note id="note" title="Note" anchor="text" side="right">note body</note>
      <table id="table" title="Table" columns={[{ label: "H" }, { label: "V" }]}>
        <tr><text>D</text><text>2</text></tr>
      </table>
      <svg id="svg" w={80} h={60}>{'<circle cx="40" cy="30" r="20" fill="#2563eb" />'}</svg>
      <image id="image" w={64} h={48} src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" />
      <arrow id="arrow" from="rect" to="pill" route="curve" />
    </frame>
  );
}
"##;

#[test]
fn renders_all_v2_primitives_including_svg_and_image() {
    let fixture = Fixture::new("primitives");
    fixture.write("scene.tsx", ALL_PRIMITIVES_SCENE);
    let state = ViewerState::from_path(&fixture.entry(), None).expect("open primitives scene");
    assert_eq!(
        state.error(),
        None,
        "all-primitives scene should load: {:?}",
        state.error()
    );
    for id in [
        "rect", "pill", "ellipse", "diamond", "cylinder", "text", "frame", "note", "table", "svg",
        "image", "arrow",
    ] {
        assert!(
            state.node_by_public_id(id).is_some(),
            "missing primitive {id}"
        );
    }
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    center_view_camera(&mut rt, 1.0);
    let mut painter = CpuPainter::new(2);
    let captured = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(
        captured.non_background > 500,
        "all primitives render non-blank"
    );
}

#[test]
fn wheel_pans_and_modified_wheel_pans_or_zooms_anchored_at_cursor() {
    use rune::{Key, KeyEvent, MagnifyEvent, Mods, PointerButton, WheelEvent};
    let fixture = Fixture::new("camera-wheel");
    let mut rt = setup_runtime(&fixture);
    center_view_camera(&mut rt, 1.0);

    // Click background to focus the canvas viewport.
    rt.pointer_down(1000.0, 740.0);
    rt.pointer_up(1000.0, 740.0);
    settle(&mut rt, 2);

    let close = |a: f32, b: f32| (a - b).abs() < 0.5;
    let close_scale = |a: f32, b: f32| (a - b).abs() < 0.01;
    let close2 = |a: [f32; 2], b: [f32; 2]| close(a[0], b[0]) && close(a[1], b[1]);
    let anchor = [420.0_f32, 300.0_f32];

    // Plain two-finger trackpad scroll (precise, including momentum) pans in 2D.
    let scale_before = rt.state.camera().scale();
    let pan_before = rt.state.camera().pan();
    rt.wheel_event(
        WheelEvent::new(12.0, -8.0)
            .at(anchor[0], anchor[1])
            .precise(true)
            .momentum(true),
    );
    settle(&mut rt, 2);
    assert!(
        close_scale(rt.state.camera().scale(), scale_before),
        "plain precise wheel must not zoom"
    );
    assert!(
        close2(
            rt.state.camera().pan(),
            [pan_before[0] + 12.0, pan_before[1] - 8.0]
        ),
        "plain precise wheel should pan by its delta: {:?}",
        rt.state.camera().pan()
    );

    // Plain notched mouse wheel also pans without changing scale.
    let scale_before = rt.state.camera().scale();
    let pan_before = rt.state.camera().pan();
    rt.wheel_event(
        WheelEvent::new(0.0, 20.0)
            .at(anchor[0], anchor[1])
            .ticks(Some(1.0)),
    );
    settle(&mut rt, 2);
    assert!(
        close_scale(rt.state.camera().scale(), scale_before),
        "plain notched wheel must not zoom"
    );
    assert!(
        rt.state.camera().pan()[1] > pan_before[1]
            && close(rt.state.camera().pan()[0], pan_before[0]),
        "plain notched wheel should pan vertically: {:?}",
        rt.state.camera().pan()
    );

    // Touch pan pans even without a wheel, without changing scale.
    let scale_before = rt.state.camera().scale();
    let pan_before = rt.state.camera().pan();
    rt.wheel_event(
        WheelEvent::new(-6.0, 4.0)
            .at(anchor[0], anchor[1])
            .touch(true),
    );
    settle(&mut rt, 2);
    assert!(close_scale(rt.state.camera().scale(), scale_before));
    assert!(close2(
        rt.state.camera().pan(),
        [pan_before[0] - 6.0, pan_before[1] + 4.0]
    ));

    // Unmodified Alt+wheel still pans.
    let scale_before = rt.state.camera().scale();
    let pan_before = rt.state.camera().pan();
    rt.wheel_event(
        WheelEvent::new(5.0, -7.0)
            .at(anchor[0], anchor[1])
            .mods(Mods {
                alt: true,
                ..Mods::default()
            })
            .precise(true),
    );
    settle(&mut rt, 2);
    assert!(close_scale(rt.state.camera().scale(), scale_before));
    assert!(close2(
        rt.state.camera().pan(),
        [pan_before[0] + 5.0, pan_before[1] - 7.0]
    ));

    // Shift+wheel routes vertical delta into horizontal pan, or preserves OS-routed dx.
    let shift = Mods {
        shift: true,
        ..Mods::default()
    };
    let scale_before = rt.state.camera().scale();
    let pan_before = rt.state.camera().pan();
    rt.wheel_event(
        WheelEvent::new(0.0, 24.0)
            .at(anchor[0], anchor[1])
            .mods(shift)
            .precise(true),
    );
    settle(&mut rt, 2);
    assert!(close_scale(rt.state.camera().scale(), scale_before));
    assert!(
        close2(
            rt.state.camera().pan(),
            [pan_before[0] + 24.0, pan_before[1]]
        ),
        "shift+vertical wheel should pan horizontally: {:?}",
        rt.state.camera().pan()
    );

    let scale_before = rt.state.camera().scale();
    let pan_before = rt.state.camera().pan();
    rt.wheel_event(
        WheelEvent::new(18.0, 24.0)
            .at(anchor[0], anchor[1])
            .mods(shift)
            .unrouted_dy(Some(24.0))
            .precise(true),
    );
    settle(&mut rt, 2);
    assert!(close_scale(rt.state.camera().scale(), scale_before));
    assert!(
        close2(
            rt.state.camera().pan(),
            [pan_before[0] + 18.0, pan_before[1]]
        ),
        "OS-routed shift+wheel should preserve dx: {:?}",
        rt.state.camera().pan()
    );

    // Ctrl/Cmd+wheel zooms smoothly anchored at the cursor.
    for mods in [
        Mods {
            ctrl: true,
            ..Mods::default()
        },
        Mods {
            cmd: true,
            ..Mods::default()
        },
    ] {
        rt.state.set_camera(1.0, [0.0, 0.0]);
        settle(&mut rt, 2);
        let world_before = rt.state.camera().screen_to_world(anchor);
        rt.wheel_event(
            WheelEvent::new(0.0, 20.0)
                .at(anchor[0], anchor[1])
                .mods(mods)
                .precise(true),
        );
        settle(&mut rt, 2);
        let expected = (20.0_f32 / 100.0).exp();
        assert!(
            close_scale(rt.state.camera().scale(), expected),
            "smooth modified wheel zoom scale was {}",
            rt.state.camera().scale()
        );
        let world_after = rt.state.camera().screen_to_world(anchor);
        assert!(
            close2(world_before, world_after),
            "cursor-anchored wheel zoom moved {world_before:?} -> {world_after:?}"
        );
    }

    // Notched Ctrl+wheel uses discrete 1.2^ticks stepping instead of smooth dy, still anchored.
    rt.state.set_camera(1.0, [0.0, 0.0]);
    settle(&mut rt, 2);
    let world_before = rt.state.camera().screen_to_world(anchor);
    rt.wheel_event(
        WheelEvent::new(0.0, 999.0)
            .at(anchor[0], anchor[1])
            .mods(Mods {
                ctrl: true,
                ..Mods::default()
            })
            .ticks(Some(1.0)),
    );
    settle(&mut rt, 2);
    assert!(
        close_scale(rt.state.camera().scale(), 1.2),
        "discrete wheel zoom scale was {}",
        rt.state.camera().scale()
    );
    assert!(close2(
        world_before,
        rt.state.camera().screen_to_world(anchor)
    ));
    rt.wheel_event(
        WheelEvent::new(0.0, -20.0)
            .at(anchor[0], anchor[1])
            .mods(Mods {
                ctrl: true,
                ..Mods::default()
            })
            .ticks(Some(-1.0)),
    );
    settle(&mut rt, 2);
    assert!(
        close_scale(rt.state.camera().scale(), 1.0),
        "reciprocal notch should return to 1.0, got {}",
        rt.state.camera().scale()
    );

    // Ctrl+Alt+wheel is not zoom: it pans.
    rt.state.set_camera(1.0, [0.0, 0.0]);
    settle(&mut rt, 2);
    rt.wheel_event(
        WheelEvent::new(5.0, -7.0)
            .at(anchor[0], anchor[1])
            .mods(Mods {
                ctrl: true,
                alt: true,
                ..Mods::default()
            })
            .precise(true),
    );
    settle(&mut rt, 2);
    assert!(close_scale(rt.state.camera().scale(), 1.0));
    assert!(close2(rt.state.camera().pan(), [5.0, -7.0]));

    // Synthetic Ctrl+wheel magnify and native trackpad pinch both zoom anchored at cursor.
    for (event, expected) in [
        (
            MagnifyEvent::new(0.2).at(anchor[0], anchor[1]).wheel(true),
            1.2,
        ),
        (
            MagnifyEvent::new(-0.5)
                .at(anchor[0], anchor[1])
                .wheel(true)
                .ticks(Some(1.0)),
            1.2,
        ),
        (
            MagnifyEvent::new(0.25)
                .at(anchor[0], anchor[1])
                .wheel(false),
            1.25,
        ),
    ] {
        rt.state.set_camera(1.0, [0.0, 0.0]);
        settle(&mut rt, 2);
        let world_before = rt.state.camera().screen_to_world(anchor);
        rt.magnify_event(event);
        settle(&mut rt, 2);
        assert!(
            close_scale(rt.state.camera().scale(), expected),
            "magnify scale was {} expected {expected}",
            rt.state.camera().scale()
        );
        assert!(
            close2(world_before, rt.state.camera().screen_to_world(anchor)),
            "magnify moved cursor anchor"
        );
    }

    // Middle drag still pans the infinite canvas.
    let pan_before = rt.state.camera().pan();
    rt.button_down(900.0, 700.0, PointerButton::Middle);
    rt.pointer_move(950.0, 730.0);
    rt.button_up(950.0, 730.0, PointerButton::Middle);
    settle(&mut rt, 2);
    let pan_after = rt.state.camera().pan();
    assert!(
        close(pan_after[0] - pan_before[0], 50.0) && close(pan_after[1] - pan_before[1], 30.0),
        "middle drag should pan: {pan_before:?} -> {pan_after:?}"
    );

    // Bare 0/1 are no-ops; Shift+1 fits the scene.
    let before = (rt.state.camera().scale(), rt.state.camera().pan());
    for key in ["0", "1"] {
        rt.key(KeyEvent {
            key: Key::Text(key.into()),
            mods: Mods::default(),
        });
        settle(&mut rt, 2);
        assert_eq!(
            (rt.state.camera().scale(), rt.state.camera().pan()),
            before,
            "bare {key} must not move the camera"
        );
    }
}

#[test]
fn space_and_middle_drag_show_grab_cursors_and_focus_loss_clears_space() {
    use rune::{Cursor, Key, KeyEvent, Mods, PointerButton};
    let fixture = Fixture::new("camera-cursor");
    let mut rt = setup_runtime(&fixture);
    center_view_camera(&mut rt, 1.0);

    let close = |a: f32, b: f32| (a - b).abs() < 2.0;
    let empty = [900.0_f32, 700.0_f32];
    rt.pointer_move(empty[0], empty[1]);
    settle(&mut rt, 2);
    assert_eq!(rt.cursor(), Cursor::Default);

    // Holding Space shows the grab hand.
    rt.key(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 2);
    assert_eq!(rt.cursor(), Cursor::Grab, "Space should show Cursor::Grab");

    // Space+primary drag pans and switches to grabbing until release.
    let pan_before_space = rt.state.camera().pan();
    rt.pointer_down(empty[0], empty[1]);
    settle(&mut rt, 1);
    assert_eq!(
        rt.cursor(),
        Cursor::Grabbing,
        "active pan should show Cursor::Grabbing"
    );
    rt.pointer_move(empty[0] + 20.0, empty[1] + 15.0);
    rt.pointer_up(empty[0] + 20.0, empty[1] + 15.0);
    settle(&mut rt, 2);
    let pan_after_space = rt.state.camera().pan();
    assert!(
        close(pan_after_space[0] - pan_before_space[0], 20.0)
            && close(pan_after_space[1] - pan_before_space[1], 15.0),
        "space drag should pan: {pan_before_space:?} -> {pan_after_space:?}"
    );
    assert_eq!(
        rt.cursor(),
        Cursor::Grab,
        "after releasing the drag with Space held, Grab returns"
    );

    // Releasing Space restores the normal cursor.
    rt.key_up(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 2);
    assert_eq!(rt.cursor(), Cursor::Default);

    // Plain left-drag on empty canvas remains a marquee, not a pan.
    let pan_after_release = rt.state.camera().pan();
    rt.pointer_move(empty[0], empty[1]);
    rt.pointer_down(empty[0], empty[1]);
    rt.pointer_move(empty[0] + 30.0, empty[1] + 20.0);
    settle(&mut rt, 2);
    assert!(
        has_element_key(&rt, "marquee"),
        "plain empty-canvas drag should draw a marquee"
    );
    rt.pointer_up(empty[0] + 30.0, empty[1] + 20.0);
    settle(&mut rt, 2);
    assert_eq!(
        rt.state.camera().pan(),
        pan_after_release,
        "marquee drag must not pan"
    );

    // Middle-mouse drag shows grabbing and pans without Space held.
    rt.pointer_move(empty[0], empty[1]);
    settle(&mut rt, 1);
    let pan_before_middle = rt.state.camera().pan();
    rt.button_down(empty[0], empty[1], PointerButton::Middle);
    settle(&mut rt, 1);
    assert_eq!(rt.cursor(), Cursor::Grabbing);
    rt.pointer_move(empty[0] + 50.0, empty[1] + 30.0);
    rt.button_up(empty[0] + 50.0, empty[1] + 30.0, PointerButton::Middle);
    settle(&mut rt, 2);
    let pan_after_middle = rt.state.camera().pan();
    assert!(
        close(pan_after_middle[0] - pan_before_middle[0], 50.0)
            && close(pan_after_middle[1] - pan_before_middle[1], 30.0),
        "middle drag should pan: {pan_before_middle:?} -> {pan_after_middle:?}"
    );
    assert_eq!(rt.cursor(), Cursor::Default);

    // Releasing Space mid-drag keeps panning with grabbing until mouse up.
    rt.pointer_move(empty[0], empty[1]);
    rt.key(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 1);
    rt.pointer_down(empty[0], empty[1]);
    settle(&mut rt, 1);
    assert_eq!(rt.cursor(), Cursor::Grabbing);
    rt.key_up(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 1);
    assert_eq!(
        rt.cursor(),
        Cursor::Grabbing,
        "an active pan keeps grabbing after Space releases"
    );
    rt.pointer_move(empty[0] + 5.0, empty[1] + 5.0);
    rt.pointer_up(empty[0] + 5.0, empty[1] + 5.0);
    settle(&mut rt, 2);
    assert_eq!(rt.cursor(), Cursor::Default);

    // Window focus loss clears Space so it cannot stick.
    rt.pointer_move(empty[0], empty[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 1);
    assert_eq!(rt.cursor(), Cursor::Grab);
    rt.window_focus(true);
    settle(&mut rt, 1);
    rt.window_focus(false);
    settle(&mut rt, 2);
    assert_eq!(
        rt.cursor(),
        Cursor::Default,
        "window focus loss must clear Space cursor"
    );
    rt.window_focus(true);
    settle(&mut rt, 1);
    rt.pointer_move(empty[0], empty[1]);
    settle(&mut rt, 1);
    let pan_before_blur_drag = rt.state.camera().pan();
    rt.pointer_down(empty[0], empty[1]);
    rt.pointer_move(empty[0] + 25.0, empty[1] + 25.0);
    settle(&mut rt, 1);
    assert!(
        has_element_key(&rt, "marquee"),
        "after focus loss, primary drag should be a marquee"
    );
    rt.pointer_up(empty[0] + 25.0, empty[1] + 25.0);
    settle(&mut rt, 2);
    assert_eq!(
        rt.state.camera().pan(),
        pan_before_blur_drag,
        "cleared Space must not pan after focus loss"
    );

    // Canvas focus loss also clears Space.
    rt.pointer_down(empty[0], empty[1]);
    rt.pointer_up(empty[0], empty[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 1);
    assert_eq!(rt.cursor(), Cursor::Grab);
    rt.update(|_, tx| tx.focus("zoom-in", false));
    settle(&mut rt, 2);
    rt.pointer_move(empty[0], empty[1]);
    settle(&mut rt, 1);
    assert_eq!(
        rt.cursor(),
        Cursor::Default,
        "canvas focus loss must clear Space cursor"
    );
    let pan_before_canvas_blur = rt.state.camera().pan();
    rt.pointer_down(empty[0], empty[1]);
    rt.pointer_move(empty[0] + 15.0, empty[1] + 15.0);
    settle(&mut rt, 1);
    assert!(
        has_element_key(&rt, "marquee"),
        "after canvas focus loss, primary drag should be a marquee"
    );
    rt.pointer_up(empty[0] + 15.0, empty[1] + 15.0);
    settle(&mut rt, 2);
    assert_eq!(rt.state.camera().pan(), pan_before_canvas_blur);
}

#[test]
fn wheel_pan_refreshes_hover_under_a_stationary_pointer() {
    use rune::WheelEvent;
    let fixture = Fixture::new("camera-wheel-hover");
    let mut rt = open_scene(
        &fixture,
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [log, setLog] = createSignal("");
  const add = (name) => () => setLog((value) => value + name + " ");
  return (
    <col gap={12}>
      <text id="log">{log()}</text>
      <box id="box" w={160} h={80} onPointerOut={add("out")} onPointerLeave={add("leave")} />
    </col>
  );
}
"#,
    );
    let at = center_on_screen(&rt, "box");
    rt.pointer_move(at[0], at[1]);
    settle(&mut rt, 2);
    assert_eq!(text_of(&rt, "log").trim(), "");
    rt.wheel_event(WheelEvent::new(500.0, 0.0).at(at[0], at[1]).precise(true));
    settle(&mut rt, 3);
    let log = text_of(&rt, "log");
    assert!(
        log.contains("out") && log.contains("leave"),
        "wheel pan should refresh hover under the stationary pointer, got {log:?}"
    );
}

#[test]
fn keyboard_camera_actions_refresh_an_active_marquee() {
    use rune::{Key, KeyEvent, Mods};
    let fixture = Fixture::new("camera-marquee-key");
    let mut rt = open_scene(
        &fixture,
        r#"export default function Scene() {
  return (
    <row gap={80}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
    </row>
  );
}
"#,
    );
    rt.state.set_camera(2.0, [50.0, 50.0]);
    settle(&mut rt, 2);
    let start = [300.0_f32, 250.0_f32];
    let end = [500.0_f32, 450.0_f32];
    assert!(rt.state.hit_test_screen(start).is_none());
    let start_world = rt.state.camera().point_at_screen(start);
    rt.pointer_move(start[0], start[1]);
    rt.pointer_down(start[0], start[1]);
    rt.pointer_move(end[0], end[1]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Text("0".into()),
        mods: Mods {
            shift: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    let end_world = rt.state.camera().point_at_screen(end);
    let expected = rt
        .state
        .camera()
        .world_rect_to_screen(solidraw_core::Rect::from_corners(start_world, end_world));
    let marquee = rt
        .elements()
        .into_iter()
        .find(|element| element.key.as_deref() == Some("marquee"))
        .expect("marquee overlay should remain visible");
    for index in 0..4 {
        assert!(
            (marquee.rect[index] - expected[index]).abs() < 1.0,
            "marquee rect {:?} should match {:?} after a zoom shortcut",
            marquee.rect,
            expected
        );
    }
    rt.pointer_up(end[0], end[1]);
    settle(&mut rt, 2);
}

#[test]
fn figma_zoom_shortcuts_fit_actual_size_selection_and_steps() {
    use rune::{Key, KeyEvent, Mods, PhysicalKeyCode};
    let fixture = Fixture::new("camera-shortcuts");
    let mut rt = open_scene(
        &fixture,
        r#"export default function Scene() {
  return (
    <row id="row" gap={24}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
      <text id="label">Alpha</text>
    </row>
  );
}
"#,
    );
    let shift = Mods {
        shift: true,
        ..Mods::default()
    };
    let cmd = Mods {
        cmd: true,
        ..Mods::default()
    };
    let ctrl = Mods {
        ctrl: true,
        ..Mods::default()
    };
    let close = |a: f32, b: f32| (a - b).abs() < 0.01;

    // Shift+1 fits all content; both the digit and its US shifted character work.
    rt.state.set_camera(2.0, [100.0, -50.0]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Text("1".into()),
        mods: shift,
    });
    settle(&mut rt, 3);
    let fitted = (rt.state.camera().scale(), rt.state.camera().pan());
    assert_ne!(fitted, (2.0, [100.0, -50.0]));
    rt.state.set_camera(1.7, [40.0, 30.0]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Text("!".into()),
        mods: shift,
    });
    settle(&mut rt, 3);
    assert!(
        close(rt.state.camera().scale(), fitted.0)
            && close(rt.state.camera().pan()[0], fitted.1[0])
            && close(rt.state.camera().pan()[1], fitted.1[1]),
        "Shift+1 and Shift+! should fit the same view"
    );

    // Shift+0, Cmd+0 and Ctrl+0 all zoom to 100% around the viewport centre.
    let center = [512.0_f32, 384.0_f32];
    for (key, mods) in [
        (Key::Text("0".into()), shift),
        (Key::Text(")".into()), shift),
        (Key::Command('0'), cmd),
        (Key::Text("0".into()), ctrl),
    ] {
        rt.state.set_camera(2.0, [120.0, -80.0]);
        settle(&mut rt, 2);
        let world_before = rt.state.camera().screen_to_world(center);
        rt.key(KeyEvent { key, mods });
        settle(&mut rt, 3);
        assert_eq!(
            rt.state.camera().scale(),
            1.0,
            "shortcut should set scale to 100%"
        );
        let world_after = rt.state.camera().screen_to_world(center);
        assert!(
            close(world_before[0], world_after[0]) && close(world_before[1], world_after[1]),
            "100% zoom moved viewport centre {world_before:?} -> {world_after:?}"
        );
    }

    // Layout base wins over US punctuation: German Shift+9 is ")", not 100%.
    rt.state.set_camera(1.5, [20.0, 30.0]);
    settle(&mut rt, 2);
    let before_wrong_layout = (rt.state.camera().scale(), rt.state.camera().pan());
    rt.key_with(
        KeyEvent {
            key: Key::Text(")".into()),
            mods: shift,
        },
        PhysicalKeyCode::Digit9,
        Some('9'),
    );
    settle(&mut rt, 2);
    assert_eq!(
        (rt.state.camera().scale(), rt.state.camera().pan()),
        before_wrong_layout,
        "German Shift+9 must not trigger the Shift+0 shortcut"
    );
    // German Shift+0 types "=" but has base '0', so it is still 100%.
    rt.state.set_camera(2.0, [20.0, 30.0]);
    settle(&mut rt, 2);
    rt.key_with(
        KeyEvent {
            key: Key::Text("=".into()),
            mods: shift,
        },
        PhysicalKeyCode::Digit0,
        Some('0'),
    );
    settle(&mut rt, 3);
    assert_eq!(rt.state.camera().scale(), 1.0);

    // Shift+2 is a no-op when the selection is empty.
    let before_empty = (rt.state.camera().scale(), rt.state.camera().pan());
    rt.key(KeyEvent {
        key: Key::Text("2".into()),
        mods: shift,
    });
    settle(&mut rt, 3);
    assert_eq!(
        (rt.state.camera().scale(), rt.state.camera().pan()),
        before_empty,
        "Shift+2 with no selection must not move the camera"
    );

    // Shift+2 zooms to a selected node (scale and centering).
    let b_node = rt.state.node_by_public_id("b").unwrap();
    let b_rect = rt.state.layout().get(b_node).unwrap().rect;
    let expected_selection_scale =
        ((960.0_f32 / b_rect.w as f32).min(704.0_f32 / b_rect.h as f32)).clamp(0.25, 8.0);
    let b = center_on_screen(&rt, "b");
    rt.pointer_move(b[0], b[1]);
    rt.pointer_down(b[0], b[1]);
    rt.pointer_up(b[0], b[1]);
    settle(&mut rt, 3);
    assert!(!rt.state.selected().is_empty());
    rt.state.set_camera(0.5, [-300.0, 200.0]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Text("@".into()),
        mods: shift,
    });
    settle(&mut rt, 3);
    assert!(
        close(rt.state.camera().scale(), expected_selection_scale),
        "Shift+2 scale was {}, expected {expected_selection_scale}",
        rt.state.camera().scale()
    );
    let b_center = center_on_screen(&rt, "b");
    assert!(
        (b_center[0] - center[0]).abs() < 3.0 && (b_center[1] - center[1]).abs() < 3.0,
        "Shift+2 should center the selected node, got {b_center:?}"
    );

    // +/= zoom in and -/_ zoom out, bare or with Cmd/Ctrl.
    rt.state.set_camera(1.0, [0.0, 0.0]);
    settle(&mut rt, 2);
    for (key, mods) in [
        (Key::Text("+".into()), Mods::default()),
        (Key::Text("=".into()), Mods::default()),
        (Key::Command('='), cmd),
        (Key::Text("+".into()), ctrl),
    ] {
        let before = rt.state.camera().scale();
        rt.key(KeyEvent { key, mods });
        settle(&mut rt, 2);
        assert!(
            rt.state.camera().scale() > before,
            "zoom-in shortcut should increase scale"
        );
    }
    for (key, mods) in [
        (Key::Text("-".into()), Mods::default()),
        (Key::Text("_".into()), shift),
        (Key::Command('-'), cmd),
        (Key::Text("_".into()), ctrl),
    ] {
        let before = rt.state.camera().scale();
        rt.key(KeyEvent { key, mods });
        settle(&mut rt, 2);
        assert!(
            rt.state.camera().scale() < before,
            "zoom-out shortcut should decrease scale"
        );
    }

    // Fit button advertises the new Shift+1 shortcut.
    let fit = rt
        .elements()
        .into_iter()
        .find(|element| element.key.as_deref() == Some("fit-view"))
        .expect("fit button");
    assert!(
        fit.label
            .as_deref()
            .is_some_and(|label| label.contains("⇧1")),
        "fit view label should mention ⇧1: {:?}",
        fit.label
    );
}

#[test]
fn shift_2_zooms_to_a_selected_mermaid_part() {
    use rune::{Key, KeyEvent, Mods};
    let fixture = Fixture::new("camera-selection-mermaid");
    let mut rt = open_scene(&fixture, MERMAID_SCENE);
    let node = rt.state.node_by_public_id("diagram").expect("mermaid node");
    let (data, rect, parts) = {
        let state = &rt.state;
        let data = state.scene().node(node).unwrap().mermaid().unwrap().clone();
        let rect = state.layout().get(node).unwrap().rect;
        let parts = state.mermaid_parts(node).expect("mermaid parts");
        (data, rect, parts)
    };
    let api = parts
        .iter()
        .find(|part| part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api")
        .expect("api part");
    let scale = (rect.w / data.width).min(rect.h / data.height);
    let offset_x = rect.x + (rect.w - data.width * scale) * 0.5;
    let offset_y = rect.y + (rect.h - data.height * scale) * 0.5;
    let part_rect = solidraw_core::Rect::new(
        offset_x + api.rect.x * scale,
        offset_y + api.rect.y * scale,
        api.rect.w * scale,
        api.rect.h * scale,
    );
    let world_center = [
        (offset_x + (api.rect.x + api.rect.w * 0.5) * scale) as f32,
        (offset_y + (api.rect.y + api.rect.h * 0.5) * scale) as f32,
    ];
    let expected_scale =
        ((960.0_f32 / part_rect.w as f32).min(704.0_f32 / part_rect.h as f32)).clamp(0.25, 8.0);
    let at = rt.state.camera().world_to_screen(world_center);
    let (hit_node, hit_part) = rt
        .state
        .mermaid_part_at_screen(at)
        .expect("api part under pointer");
    assert_eq!(hit_node, node);
    assert_eq!(hit_part.id, "api");

    rt.pointer_move(at[0], at[1]);
    rt.pointer_down(at[0], at[1]);
    rt.pointer_up(at[0], at[1]);
    settle(&mut rt, 3);
    rt.state.set_camera(0.5, [100.0, -100.0]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Text("2".into()),
        mods: Mods {
            shift: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert!(
        (rt.state.camera().scale() - expected_scale).abs() < 0.01,
        "Shift+2 part scale was {}, expected {expected_scale}",
        rt.state.camera().scale()
    );
    let after = rt.state.camera().world_to_screen(world_center);
    assert!(
        (after[0] - 512.0).abs() < 4.0 && (after[1] - 384.0).abs() < 4.0,
        "Shift+2 should center the selected mermaid part, got {after:?}"
    );
}

#[test]
fn shift_2_zooms_to_a_combined_node_and_mermaid_part_selection() {
    use rune::{Key, KeyEvent, Mods, PhysicalInput};
    let fixture = Fixture::new("camera-selection-combined");
    let mut rt = open_scene(
        &fixture,
        r##"export default function Scene() {
  return (
    <row id="row" gap={120} align="center">
      <box id="box" w={120} h={60}>Box</box>
      <mermaid id="diagram" w={320}>{`flowchart LR
  api[API] --> db[(DB)]`}</mermaid>
    </row>
  );
}
"##,
    );
    let box_node = rt.state.node_by_public_id("box").unwrap();
    let box_rect = rt.state.layout().get(box_node).unwrap().rect;
    let diagram = rt.state.node_by_public_id("diagram").unwrap();
    let (data, rect, parts) = {
        let state = &rt.state;
        let data = state
            .scene()
            .node(diagram)
            .unwrap()
            .mermaid()
            .unwrap()
            .clone();
        let rect = state.layout().get(diagram).unwrap().rect;
        let parts = state.mermaid_parts(diagram).expect("mermaid parts");
        (data, rect, parts)
    };
    let api = parts
        .iter()
        .find(|part| part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api")
        .expect("api part");
    let scale = (rect.w / data.width).min(rect.h / data.height);
    let offset_x = rect.x + (rect.w - data.width * scale) * 0.5;
    let offset_y = rect.y + (rect.h - data.height * scale) * 0.5;
    let part_rect = solidraw_core::Rect::new(
        offset_x + api.rect.x * scale,
        offset_y + api.rect.y * scale,
        api.rect.w * scale,
        api.rect.h * scale,
    );

    let box_at = rt.state.camera().world_to_screen([
        (box_rect.x + box_rect.w * 0.5) as f32,
        (box_rect.y + box_rect.h * 0.5) as f32,
    ]);
    rt.pointer_move(box_at[0], box_at[1]);
    rt.pointer_down(box_at[0], box_at[1]);
    rt.pointer_up(box_at[0], box_at[1]);
    settle(&mut rt, 2);

    let part_center = part_rect.center();
    let part_at = rt
        .state
        .camera()
        .world_to_screen([part_center.x as f32, part_center.y as f32]);
    let (hit_node, hit_part) = rt
        .state
        .mermaid_part_at_screen(part_at)
        .expect("api part under pointer");
    assert_eq!(hit_node, diagram);
    assert_eq!(hit_part.id, "api");
    rt.physical_input(PhysicalInput::Modifiers(Mods {
        shift: true,
        ..Mods::default()
    }));
    rt.pointer_move(part_at[0], part_at[1]);
    rt.pointer_down(part_at[0], part_at[1]);
    rt.pointer_up(part_at[0], part_at[1]);
    rt.physical_input(PhysicalInput::Modifiers(Mods::default()));
    settle(&mut rt, 3);

    rt.state.set_camera(0.5, [100.0, -100.0]);
    settle(&mut rt, 2);
    rt.key(KeyEvent {
        key: Key::Text("2".into()),
        mods: Mods {
            shift: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);

    let union = box_rect.union(&part_rect);
    let expected_scale =
        ((960.0_f32 / union.w as f32).min(704.0_f32 / union.h as f32)).clamp(0.25, 8.0);
    let center = union.center();
    let expected_pan = [
        512.0 - center.x as f32 * expected_scale,
        384.0 - center.y as f32 * expected_scale,
    ];
    assert!(
        (rt.state.camera().scale() - expected_scale).abs() < 0.01,
        "combined selection scale was {}, expected {expected_scale}",
        rt.state.camera().scale()
    );
    let pan = rt.state.camera().pan();
    assert!(
        (pan[0] - expected_pan[0]).abs() < 0.5 && (pan[1] - expected_pan[1]).abs() < 0.5,
        "combined selection pan was {pan:?}, expected {expected_pan:?}"
    );
}

#[test]
fn marquee_drag_selects_intersecting_nodes() {
    let fixture = Fixture::new("marquee");
    let mut rt = setup_runtime(&fixture);
    center_view_camera(&mut rt, 1.0);
    let locs = {
        let scene = rt.state.scene();
        let a = scene.node_by_id("a").unwrap();
        let b = scene.node_by_id("b").unwrap();
        (
            scene.node(a).unwrap().source().unwrap().loc.clone(),
            scene.node(b).unwrap().source().unwrap().loc.clone(),
        )
    };
    let (a_rect, b_rect) = {
        let layout = rt.state.layout();
        let a = rt.state.node_by_public_id("a").unwrap();
        let b = rt.state.node_by_public_id("b").unwrap();
        (layout.get(a).unwrap().rect, layout.get(b).unwrap().rect)
    };
    let start_world = [a_rect.x as f32 - 12.0, a_rect.y as f32 - 12.0];
    let end_world = [b_rect.right() as f32 + 8.0, b_rect.bottom() as f32 + 8.0];
    let start = rt.state.camera().world_to_screen(start_world);
    let end = rt.state.camera().world_to_screen(end_world);

    rt.pointer_move(start[0], start[1]);
    rt.pointer_down(start[0], start[1]);
    rt.pointer_move(end[0], end[1]);
    settle(&mut rt, 2);
    let marquee = rt
        .elements()
        .into_iter()
        .find(|element| element.key.as_deref() == Some("marquee"))
        .expect("marquee overlay should render");
    let expected = [
        start[0],
        start[1],
        (end[0] - start[0]).abs(),
        (end[1] - start[1]).abs(),
    ];
    for index in 0..4 {
        assert!(
            (marquee.rect[index] - expected[index]).abs() < 2.0,
            "marquee rect {:?} should match screen rect {:?}",
            marquee.rect,
            expected
        );
    }
    rt.pointer_up(end[0], end[1]);
    settle(&mut rt, 3);

    assert!(
        rt.state.selected().contains(&locs.0) && rt.state.selected().contains(&locs.1),
        "marquee should select both boxes: {:?}",
        rt.state.selected()
    );
}

const POINTER_EVENT_SCENE: &str = r#"
import { createSignal } from "solid-js";

export default function Scene() {
  const [events, setEvents] = createSignal("");
  const push = (name) => setEvents((value) => value + name);
  return (
    <col id="root" gap={12}>
      <text id="log">Events: {events()}</text>
      <box
        id="pad"
        w={160}
        h={72}
        onPointerDown={() => push("D")}
        onPointerUp={() => push("U")}
        onPointerMove={() => push("M")}
      >
        Pointer target
      </box>
    </col>
  );
}
"#;

#[test]
fn dispatches_solidjs_pointer_down_up_move_events() {
    let fixture = Fixture::new("pointer-events");
    fixture.write("scene.tsx", POINTER_EVENT_SCENE);
    let state = ViewerState::from_path(&fixture.entry(), None).unwrap();
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    center_view_camera(&mut rt, 1.0);
    let pad = rt.state.node_by_public_id("pad").unwrap();
    let rect = rt.state.layout().get(pad).unwrap().rect;
    let screen = rt.state.camera().world_to_screen([
        rect.x as f32 + rect.w as f32 * 0.5,
        rect.y as f32 + rect.h as f32 * 0.5,
    ]);

    rt.pointer_move(screen[0], screen[1]);
    settle(&mut rt, 2);
    rt.pointer_down(screen[0], screen[1]);
    rt.pointer_move(screen[0] + 6.0, screen[1] + 3.0);
    rt.pointer_up(screen[0] + 6.0, screen[1] + 3.0);
    settle(&mut rt, 4);

    let log = {
        let scene = rt.state.scene();
        let id = scene.node_by_id("log").unwrap();
        scene.text_content(id)
    };
    assert!(log.contains('D'), "pointerdown event missing: {log}");
    assert!(log.contains('U'), "pointerup event missing: {log}");
    assert!(log.contains('M'), "pointermove event missing: {log}");
}

const FRAME_ARROW_SCENE: &str = r#"
export default function Scene() {
  return (
    <frame id="frame" title="Framed diagram" pad={16}>
      <row id="diagram" gap={40} align="center">
        <box id="a" w={100} h={56}>A</box>
        <box id="b" w={100} h={56}>B</box>
        <arrow id="edge" from="a" to="b" route="curve" />
      </row>
    </frame>
  );
}
"#;

#[test]
fn hit_tests_bezier_arrow_nested_inside_a_frame() {
    let fixture = Fixture::new("frame-arrow");
    fixture.write("scene.tsx", FRAME_ARROW_SCENE);
    let state = ViewerState::from_path(&fixture.entry(), None).unwrap();
    let edge = state.node_by_public_id("edge").expect("arrow edge");
    let point = {
        let arrow = state.layout().arrow(edge).expect("routed arrow");
        let first = arrow.path.segments.first().copied().expect("segment");
        match first {
            solidraw_core::PathSegment::Line { to } => solidraw_core::Point::new(
                (arrow.path.start.x + to.x) * 0.5,
                (arrow.path.start.y + to.y) * 0.5,
            ),
            solidraw_core::PathSegment::Cubic { c1, c2, to } => {
                solidraw_core::CubicBezier::new(arrow.path.start, c1, c2, to).point_at(0.5)
            }
        }
    };
    for zoom in [0.25_f32, 1.0_f32, 4.0_f32] {
        let pan = [40.0_f32 * zoom, 25.0_f32 * zoom];
        let mut state = ViewerState::from_path(&fixture.entry(), None).unwrap();
        state.set_camera(zoom, pan);
        let screen = state
            .camera()
            .world_to_screen([point.x as f32, point.y as f32]);
        assert_eq!(
            state.hit_test_screen(screen),
            Some(edge),
            "frame container must not hide its arrow at zoom {zoom}"
        );
    }
}

fn open_scene(fixture: &Fixture, scene: &str) -> Runtime<ViewerState> {
    fixture.write("scene.tsx", scene);
    let state = ViewerState::from_path(&fixture.entry(), None).unwrap();
    assert_eq!(state.error(), None);
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    center_view_camera(&mut rt, 1.0);
    rt
}

fn center_on_screen(rt: &Runtime<ViewerState>, id: &str) -> [f32; 2] {
    let node = rt.state.node_by_public_id(id).expect("node id");
    let rect = rt.state.layout().get(node).expect("node layout").rect;
    let center = rect.center();
    rt.state
        .camera()
        .world_to_screen([center.x as f32, center.y as f32])
}

fn text_of(rt: &Runtime<ViewerState>, id: &str) -> String {
    let scene = rt.state.scene();
    scene.text_content(scene.node_by_id(id).expect("text id"))
}

#[test]
fn dispatches_hover_double_click_and_drag_events() {
    let fixture = Fixture::new("more-events");
    let mut rt = open_scene(
        &fixture,
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [log, setLog] = createSignal("");
  const add = (name) => () => setLog((value) => value + name + " ");
  return (
    <col gap={24}>
      <text id="log">{log()}</text>
      <row id="outer" gap={0} onPointerEnter={add("enter-outer")} onPointerLeave={add("leave-outer")}>
        <box id="a" w={100} h={60} onPointerEnter={add("enter-a")} onPointerLeave={add("leave-a")} />
        <box id="b" w={100} h={60} onDblClick={add("dbl")} onDragStart={add("start")} onDrag={add("drag")} onDragEnd={add("end")} />
      </row>
    </col>
  );
}
"#,
    );
    let a = center_on_screen(&rt, "a");
    rt.pointer_move(a[0], a[1]);
    settle(&mut rt, 1);
    let b = center_on_screen(&rt, "b");
    rt.pointer_move(b[0], b[1]);
    settle(&mut rt, 1);
    assert_eq!(text_of(&rt, "log").trim(), "enter-outer enter-a leave-a");

    let b = center_on_screen(&rt, "b");
    for _ in 0..2 {
        rt.pointer_down(b[0], b[1]);
        rt.pointer_up(b[0], b[1]);
    }
    settle(&mut rt, 1);
    assert!(text_of(&rt, "log").trim().ends_with("dbl"));

    settle(&mut rt, 60);
    let b = center_on_screen(&rt, "b");
    rt.pointer_down(b[0], b[1]);
    rt.pointer_move(b[0] + 10.0, b[1]);
    rt.pointer_up(b[0] + 10.0, b[1]);
    settle(&mut rt, 1);
    let log = text_of(&rt, "log");
    assert!(log.contains("start drag"), "{log}");
    assert!(log.trim().ends_with("end"), "{log}");
}

#[test]
fn leaving_the_canvas_ends_the_hover() {
    let fixture = Fixture::new("hover-leave");
    let mut rt = open_scene(
        &fixture,
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [log, setLog] = createSignal("");
  const add = (name) => () => setLog((value) => value + name + " ");
  return (
    <col gap={24}>
      <text id="log">{log()}</text>
      <box id="a" w={100} h={60} onPointerEnter={add("enter")} onPointerOut={add("out")} onPointerLeave={add("leave")} />
    </col>
  );
}
"#,
    );
    let a = center_on_screen(&rt, "a");
    rt.pointer_move(a[0], a[1]);
    settle(&mut rt, 1);
    assert_eq!(text_of(&rt, "log").trim(), "enter");

    rt.pointer_leave();
    settle(&mut rt, 1);
    assert_eq!(text_of(&rt, "log").trim(), "enter out leave");

    let a = center_on_screen(&rt, "a");
    rt.pointer_move(a[0], a[1]);
    settle(&mut rt, 1);
    assert_eq!(text_of(&rt, "log").trim(), "enter out leave enter");
}

#[test]
fn padding_of_a_front_container_is_picked_before_what_it_covers() {
    for tag in ["box", "frame"] {
        let fixture = Fixture::new(&format!("front-{tag}"));
        let rt = open_scene(
            &fixture,
            &format!(
                r##"
export default function Scene() {{
  return (
    <canvas w={{500}} h={{400}}>
      <box id="back" x={{40}} y={{40}} w={{300}} h={{300}} fill="#dddddd" />
      <{tag} id="front" x={{100}} y={{100}} w={{200}} h={{200}} pad={{60}} fill="#ffffff">
        <box id="inner" w={{60}} h={{60}} fill="#ff0000" />
      </{tag}>
    </canvas>
  );
}}
"##
            ),
        );
        let scene = rt.state.scene();
        let id = |name: &str| scene.node_by_id(name).expect("node");
        let front = rt.state.layout().get(id("front")).expect("layout").rect;
        let pick = |x: f64, y: f64| {
            let at = rt.state.camera().world_to_screen([x as f32, y as f32]);
            rt.state.hit_test_screen(at)
        };
        assert_eq!(
            pick(front.x + 20.0, front.y + front.h - 20.0),
            Some(id("front")),
            "{tag} padding"
        );
        assert_eq!(pick(front.x - 20.0, front.y + 20.0), Some(id("back")));
        assert_eq!(
            rt.state.hit_test_screen(center_on_screen(&rt, "inner")),
            Some(id("inner"))
        );
    }
}

#[test]
fn content_of_a_box_is_picked_before_the_box() {
    let fixture = Fixture::new("box-content");
    let mut rt = open_scene(
        &fixture,
        r#"
export default function Scene() {
  return (
    <box id="outer" pad={20}>
      <row id="row" gap={40} onClick={() => {}}>
        <box id="a" w={60} h={40} />
        <box id="b" w={60} h={40} />
      </row>
    </box>
  );
}
"#,
    );
    let row = rt.state.node_by_public_id("row");
    let gap = center_on_screen(&rt, "row");
    assert_eq!(rt.state.hit_test_screen(gap), row);
    let a = center_on_screen(&rt, "a");
    assert_eq!(rt.state.hit_test_screen(a), rt.state.node_by_public_id("a"));
    settle(&mut rt, 1);
}

#[test]
fn table_chrome_renders_in_both_themes_and_cell_click_bubbles_to_row() {
    let fixture = Fixture::new("table-chrome");
    let mut rt = open_scene(
        &fixture,
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [count, setCount] = createSignal(0);
  return (
    <col gap={12}>
      <table
        id="table"
        title="Quarterly"
        striped
        borders="grid"
        columns={[{ label: "Name" }, { label: "Amount", align: "end" }]}
      >
        <tr id="row" onClick={() => setCount((value) => value + 1)}>
          <text id="cell">Alpha</text>
          <text>10</text>
        </tr>
        <tr><text>Beta</text><text>20</text></tr>
        <tr section><text>Group</text></tr>
        <tr><text>Gamma</text><text>30</text></tr>
        <tr><text>Delta</text><text>40</text></tr>
        <tr footer fill="blue"><text colSpan={2}>Total</text></tr>
        <tr footer><text colSpan={2}>Tax included</text></tr>
      </table>
      <text id="status">{count()}</text>
    </col>
  );
}
"#,
    );
    let table_id = rt.state.node_by_public_id("table").expect("table");
    let table_meta = rt
        .state
        .layout()
        .table(table_id)
        .cloned()
        .expect("table metadata");
    center_view_camera(&mut rt, 1.5);
    let mut painter = CpuPainter::new(2);
    let light = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(light.non_background > 500, "light table chrome renders");
    let light_pixels = decode_captured(&light);
    let light_tokens = solidraw_core::Theme::Light.tokens();
    let header_row = table_meta.rows[0].rect;
    let stripe_row = table_meta.rows[2].rect;
    let first_body = table_meta.rows[1].rect;
    let last_body = table_meta.rows[5].rect;
    let first_column = &table_meta.columns[0];
    let header_px = sample_world(&rt, &light_pixels, first_column.x + 3.0, header_row.y + 3.0);
    assert!(
        pixel_near(header_px, light_tokens.palette.blue.soft, 4),
        "light header band: {header_px:?}"
    );
    let stripe_px = sample_world(&rt, &light_pixels, first_column.x + 3.0, stripe_row.y + 3.0);
    assert!(
        pixel_near(stripe_px, light_tokens.canvas, 4),
        "light stripe row: {stripe_px:?}"
    );
    let divider_x = first_column.x + first_column.w / 2.0;
    assert!(
        rule_near_world(
            &rt,
            &light_pixels,
            divider_x,
            first_body.bottom(),
            light_tokens.border,
        ),
        "light row divider"
    );
    assert!(
        rule_near_world(
            &rt,
            &light_pixels,
            divider_x,
            last_body.bottom(),
            light_tokens.muted,
        ),
        "light footer strong rule"
    );
    assert!(
        rule_near_world(
            &rt,
            &light_pixels,
            first_column.x + first_column.w,
            first_body.y + first_body.h / 2.0,
            light_tokens.border,
        ),
        "light vertical grid rule"
    );

    rt.click("theme-toggle");
    settle(&mut rt, 2);
    center_view_camera(&mut rt, 1.5);
    let dark = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(dark.non_background > 500, "dark table chrome renders");
    assert_ne!(light.png, dark.png, "light and dark table themes differ");
    let dark_pixels = decode_captured(&dark);
    let dark_tokens = solidraw_core::Theme::Dark.tokens();
    let dark_header_px = sample_world(&rt, &dark_pixels, first_column.x + 3.0, header_row.y + 3.0);
    assert!(
        pixel_near(dark_header_px, dark_tokens.palette.blue.soft, 4),
        "dark header band: {dark_header_px:?}"
    );
    let dark_stripe_px = sample_world(&rt, &dark_pixels, first_column.x + 3.0, stripe_row.y + 3.0);
    assert!(
        pixel_near(dark_stripe_px, dark_tokens.canvas, 4),
        "dark stripe row: {dark_stripe_px:?}"
    );
    assert!(
        rule_near_world(
            &rt,
            &dark_pixels,
            divider_x,
            first_body.bottom(),
            dark_tokens.border,
        ),
        "dark row divider"
    );
    assert!(
        rule_near_world(
            &rt,
            &dark_pixels,
            divider_x,
            last_body.bottom(),
            dark_tokens.muted,
        ),
        "dark footer strong rule"
    );

    let at = center_on_screen(&rt, "cell");
    rt.pointer_move(at[0], at[1]);
    rt.pointer_down(at[0], at[1]);
    rt.pointer_up(at[0], at[1]);
    settle(&mut rt, 4);
    assert_eq!(text_of(&rt, "status"), "1");
}

#[test]
fn row_span_cell_wins_hit_test_over_later_sibling_row() {
    let fixture = Fixture::new("table-rowspan-hit");
    let mut rt = open_scene(
        &fixture,
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [count, setCount] = createSignal(0);
  return (
    <col gap={12}>
      <table id="table" columns={[{}, {}]}>
        <tr>
          <box id="span" rowSpan={2} onClick={() => setCount((value) => value + 1)}>Span</box>
          <text>A</text>
        </tr>
        <tr><text>B</text></tr>
      </table>
      <text id="status">{count()}</text>
    </col>
  );
}
"#,
    );
    let span = rt
        .state
        .layout()
        .get(rt.state.node_by_public_id("span").expect("span"))
        .expect("span layout")
        .rect;
    let world = [
        (span.x + span.w * 0.5) as f32,
        (span.y + span.h * 0.8) as f32,
    ];
    let screen = rt.state.camera().world_to_screen(world);
    assert_eq!(
        rt.state.hit_test_screen(screen),
        rt.state.node_by_public_id("span"),
        "spanning cell must be picked even over a later row"
    );
    rt.pointer_move(screen[0], screen[1]);
    rt.pointer_down(screen[0], screen[1]);
    rt.pointer_up(screen[0], screen[1]);
    settle(&mut rt, 4);
    assert_eq!(text_of(&rt, "status"), "1");
}

#[test]
fn project_relative_assets_load_whatever_the_working_directory() {
    let fixture = Fixture::new("asset-root");
    fixture.write(
        "public/picture.svg",
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>"#,
    );
    let rt = open_scene(
        &fixture,
        r#"
export default function Scene() {
  return <row><image id="found" src="public/picture.svg" w={80} h={60} /></row>;
}
"#,
    );
    assert!(
        !rt.elements().iter().any(|element| element
            .key
            .as_deref()
            .is_some_and(|key| key.starts_with("placeholder-"))),
        "the asset should resolve against the project root"
    );
}

#[test]
fn opacity_fades_layout_containers_and_arrows() {
    let scene = |opacity: &str| {
        format!(
            r#"
export default function Scene() {{
  return (
    <row gap={{80}} opacity={{{opacity}}}>
      <box id="a" w={{100}} h={{60}} fill="black" />
      <box id="b" w={{100}} h={{60}} fill="black" />
      <arrow from="a" to="b" stroke="black" />
    </row>
  );
}}
"#
        )
    };
    let mut painter = CpuPainter::new(2);
    let mut darkest = |name: &str, opacity: &str, x_offset: f32| {
        let fixture = Fixture::new(name);
        let mut rt = open_scene(&fixture, &scene(opacity));
        let a = center_on_screen(&rt, "a");
        let captured = capture_png(&mut rt, &mut painter, 1024, 768);
        let mut reader = png::Decoder::new(std::io::Cursor::new(captured.png))
            .read_info()
            .unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut pixels).unwrap();
        let x = (a[0] + x_offset) as usize;
        (a[1] as usize - 3..a[1] as usize + 3)
            .map(|y| pixels[(y * 1024 + x) * 4])
            .min()
            .unwrap()
    };
    // Inside box `a`, then on the arrow between the boxes.
    for (part, x_offset) in [("box", 0.0), ("arrow", 85.0)] {
        let solid = darkest(&format!("opaque-{part}"), "1", x_offset);
        let faded = darkest(&format!("faded-{part}"), "0.3", x_offset);
        assert!(
            faded > solid.saturating_add(60),
            "{part}: {solid} should fade, got {faded}"
        );
    }
}

const TURNED_SCENE: &str = r##"
export default function Scene() {
  return (
    <canvas id="cv" w={700} h={500}>
      <box id="bar" x={60} y={200} w={200} h={30} rotation={90} fill="#ff0000" stroke="#ff0000" />
      <row id="turned" x={350} y={200} w={300} h={60} gap={140} rotation="90deg">
        <box id="first" w={80} h={60} fill="#00ff00" stroke="#00ff00" />
        <box id="second" w={80} h={60} rotation={-90} fill="#0000ff" stroke="#0000ff" />
        <arrow id="link" from="first" to="second" stroke="#ff00ff" />
      </row>
    </canvas>
  );
}
"##;

fn pixel_near(pixel: [u8; 3], want: solidraw_core::Rgba, tolerance: u8) -> bool {
    pixel[0].abs_diff(want.r) <= tolerance
        && pixel[1].abs_diff(want.g) <= tolerance
        && pixel[2].abs_diff(want.b) <= tolerance
}

fn world_screen_point(rt: &Runtime<ViewerState>, x: f64, y: f64) -> (i32, i32) {
    let at = rt.state.camera().world_to_screen([x as f32, y as f32]);
    (at[0].round() as i32, at[1].round() as i32)
}

fn sample_world(rt: &Runtime<ViewerState>, pixels: &[u8], x: f64, y: f64) -> [u8; 3] {
    let (px, py) = world_screen_point(rt, x, y);
    let px = px.clamp(0, 1023) as usize;
    let py = py.clamp(0, 767) as usize;
    let index = (py * 1024 + px) * 4;
    [pixels[index], pixels[index + 1], pixels[index + 2]]
}

fn rule_near_world(
    rt: &Runtime<ViewerState>,
    pixels: &[u8],
    x: f64,
    y: f64,
    want: solidraw_core::Rgba,
) -> bool {
    let (cx, cy) = world_screen_point(rt, x, y);
    (-2..=2).any(|dx| {
        (-2..=2).any(|dy| {
            let px = (cx + dx).clamp(0, 1023) as usize;
            let py = (cy + dy).clamp(0, 767) as usize;
            let index = (py * 1024 + px) * 4;
            pixel_near(
                [pixels[index], pixels[index + 1], pixels[index + 2]],
                want,
                8,
            )
        })
    })
}

/// Where a point given relative to the canvas element is on the screen.
fn on_canvas(rt: &Runtime<ViewerState>, x: f64, y: f64) -> [f32; 2] {
    let canvas = rt.state.node_by_public_id("cv").expect("canvas");
    let rect = rt.state.layout().get(canvas).expect("canvas layout").rect;
    rt.state
        .camera()
        .world_to_screen([(rect.x + x) as f32, (rect.y + y) as f32])
}

#[test]
fn rotated_elements_are_picked_where_they_are_drawn() {
    let fixture = Fixture::new("rotation");
    let mut rt = open_scene(&fixture, TURNED_SCENE);
    let mut painter = CpuPainter::new(2);
    let captured = capture_png(&mut rt, &mut painter, 1024, 768);
    let mut reader = png::Decoder::new(std::io::Cursor::new(captured.png))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    reader.next_frame(&mut pixels).unwrap();
    let red = [255, 0, 0];
    let green = [0, 255, 0];
    let blue = [0, 0, 255];
    let magenta = [255, 0, 255];
    // The bar's center is (160, 215); the row's is (500, 230).
    for (x, y, name, color) in [
        (160.0, 125.0, "bar", Some(red)),
        (160.0, 305.0, "bar", Some(red)),
        (75.0, 215.0, "cv", None),
        (245.0, 215.0, "cv", None),
        (500.0, 90.0, "first", Some(green)),
        (522.0, 150.0, "first", Some(green)),
        // Turned back upright inside the turned row.
        (500.0, 340.0, "second", Some(blue)),
        (535.0, 340.0, "second", Some(blue)),
        (500.0, 375.0, "turned", None),
        (500.0, 220.0, "link", Some(magenta)),
    ] {
        let at = on_canvas(&rt, x, y);
        let index = (at[1].round() as usize * 1024 + at[0].round() as usize) * 4;
        let pixel = &pixels[index..index + 3];
        let is_near = |color: [u8; 3]| {
            pixel
                .iter()
                .zip(color)
                .all(|(have, want)| have.abs_diff(want) < 90)
        };
        match color {
            Some(color) => assert!(is_near(color), "({x},{y}) {name}: {pixel:?}"),
            None => assert!(
                ![red, green, blue].into_iter().any(is_near),
                "({x},{y}) {name}: {pixel:?}"
            ),
        }
        if name != "turned" {
            assert_eq!(
                rt.state.hit_test_screen(at),
                rt.state.node_by_public_id(name),
                "pick at ({x},{y})"
            );
        }
    }
}

#[test]
fn an_anchored_note_turns_with_its_frame() {
    let fixture = Fixture::new("rotated-note");
    let rt = open_scene(
        &fixture,
        r#"
export default function Scene() {
  return (
    <canvas id="cv" w={700} h={500}>
      <frame id="f" x={200} y={150} w={200} h={100} rotation={90}>
        <box id="b" w={80} h={40} />
        <note id="n" anchor="b" side="right">Hi</note>
      </frame>
    </canvas>
  );
}
"#,
    );
    let layout = |id: &str| {
        let node = rt.state.node_by_public_id(id).unwrap();
        rt.state.layout().get(node).unwrap().rect
    };
    let (frame, note) = (layout("f").center(), layout("n").center());
    // A quarter turn clockwise about the frame's center.
    let drawn = [frame.x - (note.y - frame.y), frame.y + (note.x - frame.x)];
    let at = rt
        .state
        .camera()
        .world_to_screen([drawn[0] as f32, drawn[1] as f32]);
    assert_eq!(
        rt.state.hit_test_screen(at),
        rt.state.node_by_public_id("n")
    );
    let element = rt
        .elements()
        .into_iter()
        .find(|element| {
            let id = rt.state.node_by_public_id("n").unwrap().raw();
            element.key.as_deref() == Some(&format!("node-{id}"))
        })
        .expect("note element");
    let [x, y, w, h] = element.rect;
    assert!(
        (x + w * 0.5 - at[0]).abs() < 1.5 && (y + h * 0.5 - at[1]).abs() < 1.5,
        "note drawn at {:?}, expected its center at {at:?}",
        element.rect
    );
}

#[test]
fn an_unpainted_canvas_does_not_take_clicks_from_what_shows_through_it() {
    let fixture = Fixture::new("clear-canvas");
    let rt = open_scene(
        &fixture,
        r##"
export default function Scene() {
  return (
    <canvas id="cv" w={700} h={500}>
      <box id="seen" x={50} y={50} w={200} h={100} />
      <canvas id="clear" x={150} y={50} w={200} h={100} />
      <box id="hidden" x={50} y={250} w={200} h={100} />
      <canvas id="painted" x={150} y={250} w={200} h={100} fill="#ffffff" />
      <frame id="holder" x={400} y={50} w={200} h={200}>
        <canvas id="inner" w={100} h={100} />
      </frame>
    </canvas>
  );
}
"##,
    );
    for (x, y, name) in [
        (200.0, 100.0, "seen"),
        (300.0, 100.0, "clear"),
        (200.0, 300.0, "painted"),
    ] {
        assert_eq!(
            rt.state.hit_test_screen(on_canvas(&rt, x, y)),
            rt.state.node_by_public_id(name),
            "({x},{y})"
        );
    }
    assert_eq!(
        rt.state.hit_test_screen(center_on_screen(&rt, "inner")),
        rt.state.node_by_public_id("inner")
    );
}

#[test]
fn fitting_the_view_uses_the_rotated_size() {
    let zoom = |name: &str, props: &str| {
        let fixture = Fixture::new(name);
        let rt = open_scene(
            &fixture,
            &format!("export default function Scene() {{ return <box id=\"a\" {props} />; }}"),
        );
        rt.state.camera().scale()
    };
    let turned = zoom("fit-turned", "w={30} h={800} rotation={90}");
    let upright = zoom("fit-upright", "w={800} h={30}");
    assert!(
        (turned - upright).abs() < 0.01,
        "{turned} should be {upright}"
    );
}

#[test]
fn selection_follows_a_node_moved_by_an_external_edit() {
    let fixture = Fixture::new("reload-selection");
    let scene = r#"export default function Scene() {
  return (
    <row id="row" gap={12}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
    </row>
  );
}
"#;
    let mut rt = open_scene(&fixture, scene);
    let b = center_on_screen(&rt, "b");
    rt.pointer_move(b[0], b[1]);
    rt.pointer_down(b[0], b[1]);
    rt.pointer_up(b[0], b[1]);
    settle(&mut rt, 2);

    fixture.write("scene.tsx", &format!("// a new first line\n{scene}"));
    assert!(rt.state.reload_from_disk());
    let b = rt.state.node_by_public_id("b").unwrap();
    let loc = &rt.state.scene().node(b).unwrap().source().unwrap().loc;
    assert_eq!(rt.state.selected().iter().collect::<Vec<_>>(), vec![loc]);
}

#[test]
fn viewer_gestures_and_shortcuts_never_write_source() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("read-only");
    let scene = r#"export default function Scene() {
  return (
    <row id="row" gap={24}>
      <box id="a" w={80} h={40} />
      <box id="b" w={80} h={40} />
      <text id="label">Alpha</text>
    </row>
  );
}
"#;
    let mut rt = open_scene(&fixture, scene);
    let before_source = fs::read_to_string(fixture.entry()).unwrap();
    let a_before = rt
        .state
        .layout()
        .get(rt.state.node_by_public_id("a").unwrap())
        .unwrap()
        .rect;
    let a = center_on_screen(&rt, "a");

    // Dragging a box dispatches events but never previews or writes layout changes.
    rt.pointer_move(a[0], a[1]);
    rt.pointer_down(a[0], a[1]);
    rt.pointer_move(a[0] + 30.0, a[1] + 20.0);
    settle(&mut rt, 2);
    let a_mid_drag = rt
        .state
        .layout()
        .get(rt.state.node_by_public_id("a").unwrap())
        .unwrap()
        .rect;
    assert_eq!(a_mid_drag, a_before, "drag must not mutate the scene");
    rt.pointer_up(a[0] + 30.0, a[1] + 20.0);
    settle(&mut rt, 2);

    // Dragging the gap between boxes must not invoke gap editing.
    let a_rect = a_before;
    let b_rect = rt
        .state
        .layout()
        .get(rt.state.node_by_public_id("b").unwrap())
        .unwrap()
        .rect;
    let gap_world = [
        (a_rect.x + a_rect.w + b_rect.x) as f32 * 0.5,
        (a_rect.y + a_rect.h * 0.5) as f32,
    ];
    let gap = rt.state.camera().world_to_screen(gap_world);
    rt.pointer_move(gap[0], gap[1]);
    rt.pointer_down(gap[0], gap[1]);
    rt.pointer_move(gap[0] + 20.0, gap[1]);
    rt.pointer_up(gap[0] + 20.0, gap[1]);
    settle(&mut rt, 2);

    // Double-click no longer opens an inline editor; edit shortcuts are inert.
    let label = center_on_screen(&rt, "label");
    for _ in 0..2 {
        rt.pointer_move(label[0], label[1]);
        rt.pointer_down(label[0], label[1]);
        rt.pointer_up(label[0], label[1]);
        settle(&mut rt, 1);
    }
    for event in [
        KeyEvent {
            key: Key::Delete,
            mods: Mods::default(),
        },
        KeyEvent {
            key: Key::Text("r".into()),
            mods: Mods::default(),
        },
        KeyEvent {
            key: Key::Command('z'),
            mods: Mods {
                cmd: true,
                ..Mods::default()
            },
        },
    ] {
        rt.key(event);
        settle(&mut rt, 2);
    }

    assert_eq!(
        fs::read_to_string(fixture.entry()).unwrap(),
        before_source,
        "viewer gestures and shortcuts must never modify source"
    );
    assert_eq!(
        rt.state
            .layout()
            .get(rt.state.node_by_public_id("a").unwrap())
            .unwrap()
            .rect,
        a_before,
        "scene layout must stay unchanged"
    );
    let b_after = rt
        .state
        .layout()
        .get(rt.state.node_by_public_id("b").unwrap())
        .unwrap()
        .rect;
    assert_eq!(b_after, b_rect, "sibling layout must stay unchanged");
}

#[test]
fn mermaid_parts_do_not_leak_through_foreground_elements() {
    let fixture = Fixture::new("mermaid-viewer-foreground");
    fixture.write(
        "scene.tsx",
        r##"
export default function Scene() {
  return (
    <canvas id="cv" w={400} h={240}>
      <mermaid id="diagram" x={20} y={20} w={320}>{`flowchart LR
  api[API] --> db[(DB)]`}</mermaid>
      <box id="cover" x={0} y={0} w={400} h={240} fill="#ffffff">Cover</box>
    </canvas>
  );
}
"##,
    );
    let state = ViewerState::from_path(&fixture.entry(), None).unwrap();
    let diagram = state.node_by_public_id("diagram").unwrap();
    let data = state.scene().node(diagram).unwrap().mermaid().unwrap();
    let parts = state.mermaid_parts(diagram).unwrap();
    let api = parts
        .iter()
        .find(|part| part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api")
        .unwrap();
    let rect = state.layout().get(diagram).unwrap().rect;
    let scale = (rect.w / data.width).min(rect.h / data.height);
    let offset_x = rect.x + (rect.w - data.width * scale) * 0.5;
    let offset_y = rect.y + (rect.h - data.height * scale) * 0.5;
    let world = solidraw_core::Point::new(
        offset_x + (api.rect.x + api.rect.w * 0.5) * scale,
        offset_y + (api.rect.y + api.rect.h * 0.5) * scale,
    );
    assert!(
        state.mermaid_part_at_world(world).is_none(),
        "opaque foreground box must block Mermaid part hits"
    );
    assert_eq!(
        state.hit_test_screen(
            state
                .camera()
                .world_to_screen([world.x as f32, world.y as f32])
        ),
        state.node_by_public_id("cover")
    );
}

const MERMAID_SCENE: &str = r##"
export default function Scene() {
  return (
    <col id="page" gap={12}>
      <mermaid id="diagram" css={`:scope { --pele-accent: #e03131; } .pele-node[data-id="api"] rect { fill: #abcdef; }`} w={400}>{`flowchart LR
  api[API] --> db[(DB)]
  db --> cache[(Cache)]`}</mermaid>
    </col>
  );
}
"##;

#[test]
fn mermaid_renders_crisp_and_exposes_cached_hit_boxes_across_zooms() {
    let fixture = Fixture::new("mermaid-viewer");
    let mut rt = open_scene(&fixture, MERMAID_SCENE);
    let node = rt.state.node_by_public_id("diagram").expect("mermaid node");
    let (data, rect, parts) = {
        let state = &rt.state;
        let scene = state.scene();
        let resolved = scene.node(node).unwrap();
        assert_eq!(resolved.mermaid_error(), None);
        let data = resolved.mermaid().unwrap().clone();
        assert!(data.is_ready());
        let rect = state.layout().get(node).unwrap().rect;
        let parts = state.mermaid_parts(node).expect("mermaid parts");
        (data, rect, parts)
    };
    assert!((rect.w - 400.0).abs() < 0.01);
    assert!(
        (rect.h - 400.0 * data.height / data.width).abs() < 0.01,
        "explicit w scales height proportionally: {} vs {}x{}",
        rect.h,
        data.width,
        data.height
    );
    assert!(
        parts
            .iter()
            .any(|part| part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api"),
        "missing api node part: {parts:?}"
    );
    assert!(
        parts
            .iter()
            .any(|part| part.kind == solidraw_export::MermaidPartKind::Edge),
        "missing edge parts"
    );
    // Cached parts are stable across repeated queries.
    assert_eq!(rt.state.mermaid_parts(node).unwrap().len(), parts.len(),);

    let api = parts
        .iter()
        .find(|part| part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api")
        .unwrap();
    let scale = (rect.w / data.width).min(rect.h / data.height);
    let offset_x = rect.x + (rect.w - data.width * scale) * 0.5;
    let offset_y = rect.y + (rect.h - data.height * scale) * 0.5;
    let world = [
        (offset_x + (api.rect.x + api.rect.w * 0.5) * scale) as f32,
        (offset_y + (api.rect.y + api.rect.h * 0.5) * scale) as f32,
    ];

    let mut painter = CpuPainter::new(2);
    for zoom in [0.5_f32, 1.0, 2.0, 4.0, 8.0] {
        let bounds = rt.state.layout().bounds;
        let cx = bounds.x + bounds.w * 0.5;
        let cy = bounds.y + bounds.h * 0.5;
        let pan = [
            (512.0 - cx * f64::from(zoom)) as f32,
            (384.0 - cy * f64::from(zoom)) as f32,
        ];
        rt.state.set_camera(zoom, pan);
        settle(&mut rt, 2);
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        let screen = rt.state.camera().world_to_screen(world);
        let (hit_node, hit_part) = rt
            .state
            .mermaid_part_at_screen(screen)
            .expect("mermaid part hit");
        assert_eq!(hit_node, node, "zoom {zoom}");
        assert_eq!(hit_part.kind, solidraw_export::MermaidPartKind::Node);
        assert_eq!(hit_part.id, "api");
        let elements = rt.elements();
        assert!(
            elements.iter().any(|element| {
                element.key.as_deref() == Some(&format!("mermaid-{}", node.raw()))
            }),
            "mermaid raster element missing at zoom {zoom}"
        );
        let captured = capture_png(&mut rt, &mut painter, 1024, 768);
        assert!(
            captured.non_background > 200,
            "zoom {zoom}: mermaid render is blank"
        );
    }

    // Theme switching re-inlines CSS but does not re-run Pele or re-layout.
    center_view_camera(&mut rt, 1.0);
    let before_layout = rt.state.layout().bounds;
    let before_svg = rt
        .state
        .scene()
        .node(node)
        .unwrap()
        .mermaid()
        .unwrap()
        .svg
        .clone();
    let before_png = capture_png(&mut rt, &mut painter, 1024, 768);
    rt.click("theme-toggle");
    settle(&mut rt, 3);
    let after_png = capture_png(&mut rt, &mut painter, 1024, 768);
    assert_ne!(before_png.png, after_png.png, "dark theme mermaid differs");
    assert_eq!(rt.state.layout().bounds, before_layout);
    assert_eq!(
        rt.state.scene().node(node).unwrap().mermaid().unwrap().svg,
        before_svg,
        "theme switch must not rerun Pele"
    );
    // Author CSS override still applies after switching themes.
    assert!(
        rt.elements()
            .iter()
            .any(|element| { element.key.as_deref() == Some(&format!("mermaid-{}", node.raw())) })
    );
}

#[test]
fn mermaid_pele_error_renders_non_crashing_error_card() {
    let fixture = Fixture::new("mermaid-viewer-error");
    let mut rt = open_scene(
        &fixture,
        r##"
export default function Scene() {
  return (
    <col gap={12}>
      <mermaid id="broken">{`flowchart LR
  A -->`}</mermaid>
    </col>
  );
}
"##,
    );
    let node = rt.state.node_by_public_id("broken").unwrap();
    {
        let scene = rt.state.scene();
        let broken = scene.node(node).unwrap();
        assert_eq!(broken.mermaid(), None);
        assert!(broken.mermaid_error().is_some());
    }
    assert!(rt.state.mermaid_parts(node).is_none());
    let elements = rt.elements();
    assert!(
        elements.iter().any(|element| {
            element
                .text
                .as_deref()
                .is_some_and(|text| text.contains("Mermaid error"))
        }),
        "viewer error card should include Mermaid error title"
    );
    let mut painter = CpuPainter::new(2);
    let captured = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(captured.non_background > 100);
}

fn clipboard_text(board: &rune::clipboard::MemoryClipboard) -> Option<String> {
    board.text().map(|text| text.as_str().to_owned())
}

fn open_project_page(fixture: &Fixture, page: &str) -> Runtime<ViewerState> {
    let state = ViewerState::from_path(fixture.path(), Some(page)).expect("open project page");
    assert_eq!(state.error(), None);
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    center_view_camera(&mut rt, 1.0);
    rt
}

fn right_click(rt: &mut Runtime<ViewerState>, at: [f32; 2]) {
    rt.pointer_move(at[0], at[1]);
    rt.secondary_down(at[0], at[1]);
    rt.secondary_up(at[0], at[1]);
    settle(rt, 2);
}

fn has_element_key(rt: &Runtime<ViewerState>, key: &str) -> bool {
    rt.elements()
        .iter()
        .any(|element| element.key.as_deref() == Some(key))
}

fn element_text_contains(rt: &Runtime<ViewerState>, key: &str, needle: &str) -> bool {
    rt.elements().iter().any(|element| {
        element.key.as_deref() == Some(key)
            && element
                .text
                .as_deref()
                .is_some_and(|text| text.contains(needle))
    })
}

fn canvas_dot_pixels(pixels: &[u8], background: solidraw_core::Rgba) -> Vec<(usize, usize)> {
    let mut dots = Vec::new();
    for y in 100..650usize {
        for x in 200..900usize {
            let index = (y * 1024 + x) * 4;
            let pixel = [pixels[index], pixels[index + 1], pixels[index + 2]];
            if !pixel_near(pixel, background, 4) {
                dots.push((x, y));
            }
        }
    }
    dots
}

const REF_SCENE: &str = r#"export default function Scene() {
  return (
    <row id="root" gap={24}>
      <box id="api" w={120} h={64}>API</box>
      <text>Plain label</text>
    </row>
  );
}
"#;

#[test]
fn cmd_l_copies_selected_and_hovered_compact_inline_references() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("refs-inline");
    fixture.write("pages/architecture.tsx", REF_SCENE);
    let mut rt = open_project_page(&fixture, "architecture");
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);

    // Hovered element with empty selection copies immediately without clicking.
    let api = center_on_screen(&rt, "api");
    rt.pointer_move(api[0], api[1]);
    settle(&mut rt, 1);
    assert!(rt.state.selected().is_empty());
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("pages/architecture.tsx:4 (<box id=\"api\">)".to_owned())
    );
    assert!(has_element_key(&rt, "copy-toast"));
    assert!(element_text_contains(&rt, "copy-toast-text", "Copied:"));

    // Selected element copies its reference even if the pointer is elsewhere.
    let board_selected = rune::clipboard::memory();
    rt.use_clipboard(&board_selected);
    rt.pointer_move(1000.0, 740.0);
    settle(&mut rt, 1);
    rt.pointer_down(api[0], api[1]);
    rt.pointer_up(api[0], api[1]);
    settle(&mut rt, 2);
    assert!(!rt.state.selected().is_empty());
    rt.pointer_move(1000.0, 740.0);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board_selected),
        Some("pages/architecture.tsx:4 (<box id=\"api\">)".to_owned())
    );

    // Elements without a public id use the compact (<tag>) form.
    let board_text = rune::clipboard::memory();
    rt.use_clipboard(&board_text);
    let plain = rt
        .state
        .scene()
        .nodes()
        .find(|node| {
            node.kind() == solidraw_core::ElementKind::Text
                && node.public_id().is_none()
                && node.source().is_some_and(|source| source.loc.line == 5)
        })
        .expect("plain text node")
        .id();
    let rect = rt.state.layout().get(plain).expect("plain layout").rect;
    let plain_center = rt.state.camera().world_to_screen([
        (rect.x + rect.w * 0.5) as f32,
        (rect.y + rect.h * 0.5) as f32,
    ]);
    // Clear selection by clicking empty canvas, then hover the un-id'd text.
    rt.pointer_down(1000.0, 740.0);
    rt.pointer_up(1000.0, 740.0);
    settle(&mut rt, 2);
    rt.pointer_move(plain_center[0], plain_center[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board_text),
        Some("pages/architecture.tsx:5 (<text>)".to_owned())
    );
}

#[test]
fn cmd_l_over_mermaid_sub_element_copies_mermaid_part_reference() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("refs-mermaid");
    fixture.write(
        "pages/architecture.tsx",
        r##"export default function Scene() {
  return (
    <col gap={12}>
      <mermaid id="flow" w={400}>{`flowchart LR
  api[API] --> db[(DB)]`}</mermaid>
    </col>
  );
}
"##,
    );
    let mut rt = open_project_page(&fixture, "architecture");
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);

    let node = rt.state.node_by_public_id("flow").expect("mermaid node");
    let (data, rect, parts) = {
        let state = &rt.state;
        let scene = state.scene();
        let data = scene.node(node).unwrap().mermaid().unwrap().clone();
        let rect = state.layout().get(node).unwrap().rect;
        let parts = state.mermaid_parts(node).expect("mermaid parts");
        (data, rect, parts)
    };
    let api = parts
        .iter()
        .find(|part| part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api")
        .expect("api part");
    let scale = (rect.w / data.width).min(rect.h / data.height);
    let offset_x = rect.x + (rect.w - data.width * scale) * 0.5;
    let offset_y = rect.y + (rect.h - data.height * scale) * 0.5;
    let world = [
        (offset_x + (api.rect.x + api.rect.w * 0.5) * scale) as f32,
        (offset_y + (api.rect.y + api.rect.h * 0.5) * scale) as f32,
    ];
    let at = rt.state.camera().world_to_screen(world);
    rt.pointer_move(at[0], at[1]);
    settle(&mut rt, 2);
    assert!(rt.state.selected().is_empty());
    assert!(!has_element_key(&rt, "inspect-label"));

    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("pages/architecture.tsx:4 (<mermaid id=\"flow\">, node \"api\")".to_owned())
    );
}

#[test]
fn cmd_l_on_table_cells_copies_exact_cell_source_locations() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("refs-table");
    let mut rt = open_scene(
        &fixture,
        r#"export default function Scene() {
  return (
    <table id="table" columns={[{}, {}]}>
      <tr>
        <text id="cell">Alpha</text>
        <row id="layout-cell"><text>Nested</text></row>
      </tr>
    </table>
  );
}
"#,
    );
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);

    let cell = center_on_screen(&rt, "cell");
    rt.pointer_move(cell[0], cell[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:5 (<text id=\"cell\">)".to_owned())
    );

    let nested = {
        let scene = rt.state.scene();
        let id = scene
            .nodes()
            .find(|node| {
                node.kind() == solidraw_core::ElementKind::Text
                    && node.source().is_some_and(|source| source.loc.line == 6)
                    && scene.text_content(node.id()) == "Nested"
            })
            .expect("nested text")
            .id();
        let rect = rt.state.layout().get(id).expect("nested layout").rect;
        rt.state.camera().world_to_screen([
            (rect.x + rect.w * 0.5) as f32,
            (rect.y + rect.h * 0.5) as f32,
        ])
    };
    rt.pointer_move(nested[0], nested[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:6 (<row id=\"layout-cell\">)".to_owned())
    );
}

#[test]
fn context_menu_items_copy_and_zoom_and_prevent_default_suppresses_it() {
    use rune::{Key, KeyEvent, Mods, PointerButton};

    let fixture = Fixture::new("context-menu");
    let mut rt = open_scene(
        &fixture,
        r#"import { createSignal } from "solid-js";
export default function Scene() {
  const [blocked, setBlocked] = createSignal(false);
  return (
    <col gap={12}>
      <text id="status">{blocked() ? "prevented" : "open"}</text>
      <box id="a" w={120} h={64}>Alpha</box>
      <box id="shield" w={120} h={64} onContextMenu={(event) => { event.preventDefault(); setBlocked(true); }}>Shield</box>
    </col>
  );
}
"#,
    );
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);
    let a = center_on_screen(&rt, "a");

    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-menu"));
    rt.click("context-copy-reference");
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:7 (<box id=\"a\">)".to_owned())
    );
    assert!(!has_element_key(&rt, "context-menu"));

    right_click(&mut rt, a);
    rt.click("context-copy-file-line");
    settle(&mut rt, 3);
    assert_eq!(clipboard_text(&board), Some("scene.tsx:7".to_owned()));

    right_click(&mut rt, a);
    rt.click("context-copy-selector");
    settle(&mut rt, 3);
    assert_eq!(clipboard_text(&board), Some("scene#a".to_owned()));

    let before = (rt.state.camera().scale(), rt.state.camera().pan());
    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-zoom-element"));
    rt.click("context-zoom-element");
    settle(&mut rt, 3);
    assert!(!has_element_key(&rt, "context-menu"));
    let after = (rt.state.camera().scale(), rt.state.camera().pan());
    assert_ne!(after, before, "zoom to element changes the camera");
    let rect = rt
        .state
        .layout()
        .get(rt.state.node_by_public_id("a").unwrap())
        .unwrap()
        .rect;
    let center = rt.state.camera().world_to_screen([
        (rect.x + rect.w * 0.5) as f32,
        (rect.y + rect.h * 0.5) as f32,
    ]);
    assert!(
        (center[0] - 512.0).abs() < 2.0 && (center[1] - 384.0).abs() < 2.0,
        "zoom to element centers it: {center:?}"
    );

    // onContextMenu with preventDefault suppresses the viewer menu.
    let shield = center_on_screen(&rt, "shield");
    right_click(&mut rt, shield);
    assert!(!has_element_key(&rt, "context-menu"));
    assert_eq!(text_of(&rt, "status"), "prevented");

    // No selector item for elements without a public id.
    let fixture_no_id = Fixture::new("context-menu-no-id");
    let mut rt_no_id = open_scene(
        &fixture_no_id,
        r#"export default function Scene() {
  return <box w={120} h={64}>Anon</box>;
}
"#,
    );
    let anon = {
        let id = rt_no_id
            .state
            .scene()
            .nodes()
            .find(|node| node.kind() == solidraw_core::ElementKind::Box)
            .expect("box")
            .id();
        let rect = rt_no_id.state.layout().get(id).unwrap().rect;
        rt_no_id.state.camera().world_to_screen([
            (rect.x + rect.w * 0.5) as f32,
            (rect.y + rect.h * 0.5) as f32,
        ])
    };
    right_click(&mut rt_no_id, anon);
    assert!(has_element_key(&rt_no_id, "context-menu"));
    assert!(!has_element_key(&rt_no_id, "context-copy-selector"));

    // Dismissal on Escape, outside click, wheel pan and middle-drag pan.
    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-menu"));
    rt.key(KeyEvent {
        key: Key::Escape,
        mods: Mods::default(),
    });
    settle(&mut rt, 2);
    assert!(!has_element_key(&rt, "context-menu"));

    right_click(&mut rt, a);
    rt.pointer_down(1000.0, 740.0);
    rt.pointer_up(1000.0, 740.0);
    settle(&mut rt, 2);
    assert!(!has_element_key(&rt, "context-menu"));

    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-menu"));
    let (menu_x, menu_y) = rt
        .find("context-copy-reference")
        .expect("context menu item should be visible");
    rt.wheel_event(
        rune::WheelEvent::new(0.0, 20.0)
            .at(menu_x, menu_y)
            .precise(true),
    );
    settle(&mut rt, 2);
    assert!(
        !has_element_key(&rt, "context-menu"),
        "wheel over a menu item dismisses and passes below"
    );

    // The wheel panned the canvas, so locate the element again before right-clicking.
    let a = center_on_screen(&rt, "a");
    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-menu"));
    rt.button_down(900.0, 700.0, PointerButton::Middle);
    rt.pointer_move(950.0, 730.0);
    rt.button_up(950.0, 730.0, PointerButton::Middle);
    settle(&mut rt, 2);
    assert!(!has_element_key(&rt, "context-menu"));

    // Keyboard zoom/fit shortcuts dismiss the menu and act on the camera.
    let a = center_on_screen(&rt, "a");
    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-menu"));
    let scale_before = rt.state.camera().scale();
    rt.key(KeyEvent {
        key: Key::Text("+".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 2);
    assert!(!has_element_key(&rt, "context-menu"));
    assert!(rt.state.camera().scale() > scale_before);

    let a = center_on_screen(&rt, "a");
    right_click(&mut rt, a);
    assert!(has_element_key(&rt, "context-menu"));
    rt.key(KeyEvent {
        key: Key::Text("1".into()),
        mods: Mods {
            shift: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 2);
    assert!(!has_element_key(&rt, "context-menu"));
}

#[test]
fn inspect_mode_selects_interactive_elements_without_onclick_and_multi_select_copies() {
    use rune::{Key, KeyEvent, Mods, PhysicalInput};

    let fixture = Fixture::new("inspect-mode");
    let mut rt = open_scene(
        &fixture,
        r#"import { createSignal } from "solid-js";
export default function Scene() {
  const [count, setCount] = createSignal(0);
  return (
    <col gap={12}>
      <text id="count">{count()}</text>
      <box id="btn" w={120} h={64} onClick={() => setCount((value) => value + 1)}>Button</box>
      <box id="plain" w={120} h={64}>Plain</box>
    </col>
  );
}
"#,
    );
    let btn = center_on_screen(&rt, "btn");
    let plain = center_on_screen(&rt, "plain");

    // Default mode: SolidJS onClick fires and the interactive element is not selected.
    rt.pointer_down(btn[0], btn[1]);
    rt.pointer_up(btn[0], btn[1]);
    settle(&mut rt, 3);
    assert_eq!(text_of(&rt, "count"), "1");
    assert!(rt.state.selected().is_empty());

    // Toggle Inspect with I, hover shows outline + floating label.
    rt.key(KeyEvent {
        key: Key::Text("i".into()),
        mods: Mods::default(),
    });
    settle(&mut rt, 2);
    rt.pointer_move(btn[0], btn[1]);
    settle(&mut rt, 2);
    assert!(has_element_key(&rt, "inspect-highlight"));
    assert!(element_text_contains(
        &rt,
        "inspect-label",
        "<box id=\"btn\"> · scene.tsx:7"
    ));

    // Inspect click selects the interactive element without firing onClick.
    rt.pointer_down(btn[0], btn[1]);
    rt.pointer_up(btn[0], btn[1]);
    settle(&mut rt, 3);
    assert_eq!(text_of(&rt, "count"), "1");
    assert!(rt.state.selected().iter().any(|loc| loc.line == 7));

    // Shift+Click adds another element to the multi-selection.
    rt.physical_input(PhysicalInput::Modifiers(Mods {
        shift: true,
        ..Mods::default()
    }));
    rt.pointer_move(plain[0], plain[1]);
    rt.pointer_down(plain[0], plain[1]);
    rt.pointer_up(plain[0], plain[1]);
    rt.physical_input(PhysicalInput::Modifiers(Mods::default()));
    settle(&mut rt, 3);
    assert!(
        rt.state.selected().iter().any(|loc| loc.line == 7)
            && rt.state.selected().iter().any(|loc| loc.line == 8)
    );

    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:7 (<box id=\"btn\">)\nscene.tsx:8 (<box id=\"plain\">)".to_owned())
    );

    // Cmd+C must never trigger reference copying.
    let board_c = rune::clipboard::memory();
    rt.use_clipboard(&board_c);
    rt.key(KeyEvent {
        key: Key::Command('c'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(board_c.revision(), 0);
    assert_eq!(clipboard_text(&board_c), None);
}

#[test]
fn viewer_chrome_renders_dot_grid_controls_and_page_switcher() {
    let fixture = Fixture::new("chrome");
    let mut rt = setup_runtime(&fixture);
    for key in [
        "dot-grid",
        "viewer-controls",
        "zoom-out",
        "zoom-in",
        "zoom-indicator",
        "fit-view",
        "theme-toggle",
        "inspect-toggle",
    ] {
        assert!(has_element_key(&rt, key), "missing chrome element {key}");
    }
    assert!(!has_element_key(&rt, "page-switcher"));
    assert!(
        has_element_key(&rt, "dot-grid-fine") || has_element_key(&rt, "dot-grid-coarse"),
        "dot grid tile layer should render"
    );
    let before = rt.state.camera().scale();
    rt.click("zoom-in");
    settle(&mut rt, 2);
    assert!(rt.state.camera().scale() > before);
    rt.click("theme-toggle");
    settle(&mut rt, 2);
    assert!(has_element_key(&rt, "dot-grid"));

    let fixture_pages = Fixture::new("chrome-pages");
    fixture_pages.write(
        "pages/index.tsx",
        r#"export default function Page() { return <row id="one"><text id="label">First</text></row>; }"#,
    );
    fixture_pages.write(
        "pages/second.tsx",
        r#"export default function Page() { return <row id="two"><text id="label">Second</text></row>; }"#,
    );
    let state = ViewerState::from_path(fixture_pages.path(), None).expect("project");
    let mut rt_pages = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt_pages.text.atlas);
    rt_pages.frame(0.0);
    assert!(has_element_key(&rt_pages, "page-switcher"));
    assert!(has_element_key(&rt_pages, "page-tab-1"));

    // The dot grid paints visible dots on an unobstructed canvas region in both themes.
    use rune::PointerButton;
    let blank = Fixture::new("chrome-grid-pixels");
    let mut rt_blank = open_scene(
        &blank,
        "export default function Scene() { return <row />; }",
    );
    let mut painter = CpuPainter::new(2);
    let light_tokens = solidraw_core::Theme::Light.tokens();
    let light = capture_png(&mut rt_blank, &mut painter, 1024, 768);
    let light_pixels = decode_captured(&light);
    let dots_before = canvas_dot_pixels(&light_pixels, light_tokens.canvas);
    assert!(
        dots_before.len() > 100,
        "dot grid should paint visible dots in light theme ({} dot pixels)",
        dots_before.len()
    );

    // A live-only middle-drag pan moves the world-aligned grid dots with the camera.
    let (probe_x, probe_y) = dots_before[0];
    let before_index = (probe_y * 1024 + probe_x) * 4;
    let before_pixel = [
        light_pixels[before_index],
        light_pixels[before_index + 1],
        light_pixels[before_index + 2],
    ];
    rt_blank.button_down(900.0, 700.0, PointerButton::Middle);
    rt_blank.pointer_move(907.0, 705.0);
    rt_blank.button_up(907.0, 705.0, PointerButton::Middle);
    settle(&mut rt_blank, 2);
    let panned = capture_png(&mut rt_blank, &mut painter, 1024, 768);
    let panned_pixels = decode_captured(&panned);
    let shifted_index = ((probe_y + 5) * 1024 + (probe_x + 7)) * 4;
    let shifted_pixel = [
        panned_pixels[shifted_index],
        panned_pixels[shifted_index + 1],
        panned_pixels[shifted_index + 2],
    ];
    assert!(
        shifted_pixel
            .iter()
            .zip(before_pixel)
            .all(|(have, want)| have.abs_diff(want) <= 8),
        "grid dot pixels should move with the live pan: {before_pixel:?} -> {shifted_pixel:?}"
    );
    assert_ne!(light.png, panned.png, "live pan moves the dot grid");

    rt_blank.click("theme-toggle");
    settle(&mut rt_blank, 2);
    let dark = capture_png(&mut rt_blank, &mut painter, 1024, 768);
    let dark_pixels = decode_captured(&dark);
    let dark_tokens = solidraw_core::Theme::Dark.tokens();
    assert!(
        canvas_dot_pixels(&dark_pixels, dark_tokens.canvas).len() > 100,
        "dot grid should paint visible dots in dark theme"
    );
    assert_ne!(light.png, dark.png, "light and dark grids differ");
}

#[test]
fn nested_interactive_table_content_receives_events_and_can_prevent_context_menu() {
    let fixture = Fixture::new("table-interactive");
    let mut rt = open_scene(
        &fixture,
        r#"import { createSignal } from "solid-js";
export default function Scene() {
  const [count, setCount] = createSignal(0);
  const [blocked, setBlocked] = createSignal(false);
  return (
    <col gap={8}>
      <text id="status">{count()} {blocked() ? "blocked" : "open"}</text>
      <table id="table" columns={[{}]}>
        <tr>
          <box id="cell" w={160} h={48} onClick={() => setCount((value) => value + 1)} onContextMenu={(event) => { event.preventDefault(); setBlocked(true); }}>
            <text id="cell-text">Cell</text>
          </box>
        </tr>
      </table>
    </col>
  );
}
"#,
    );
    let at = center_on_screen(&rt, "cell-text");
    rt.pointer_down(at[0], at[1]);
    rt.pointer_up(at[0], at[1]);
    settle(&mut rt, 3);
    assert_eq!(text_of(&rt, "status"), "1 open");
    assert!(rt.state.selected().is_empty());

    right_click(&mut rt, at);
    assert!(!has_element_key(&rt, "context-menu"));
    assert_eq!(text_of(&rt, "status"), "1 blocked");
}

#[test]
fn row_spanned_layout_only_cell_wins_in_its_lower_region() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("table-rowspan-layout-cell");
    let mut rt = open_scene(
        &fixture,
        r#"export default function Scene() {
  return (
    <table id="table" columns={[{}, {}]}>
      <tr>
        <row id="span" rowSpan={2}><text>Span</text></row>
        <text>A</text>
      </tr>
      <tr>
        <text>B</text>
      </tr>
    </table>
  );
}
"#,
    );
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);
    let rect = {
        let id = rt.state.node_by_public_id("span").expect("span cell");
        rt.state.layout().get(id).expect("span layout").rect
    };
    let at = rt.state.camera().world_to_screen([
        (rect.x + rect.w * 0.5) as f32,
        (rect.y + rect.h * 0.8) as f32,
    ]);
    rt.pointer_move(at[0], at[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:5 (<row id=\"span\">)".to_owned())
    );
}

#[test]
fn single_file_imports_reference_their_own_relative_path() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("single-file-import");
    fixture.write(
        "pages/main.tsx",
        r#"import { Card } from "../components/Card";
export default function Scene() {
  return (
    <col gap={12}>
      <box id="main" w={80} h={40}>Main</box>
      <Card />
    </col>
  );
}
"#,
    );
    fixture.write(
        "components/Card.tsx",
        "export function Card() { return <box id=\"card\" w={80} h={40}>Card</box>; }\n",
    );
    let state = ViewerState::from_path(&fixture.path().join("pages/main.tsx"), None)
        .expect("open single file");
    assert_eq!(state.error(), None);
    let mut rt = Runtime::new(state, view, (1024.0, 768.0), Env::new(false, 1.0));
    attach_text(&mut rt.text.atlas);
    rt.frame(0.0);
    center_view_camera(&mut rt, 1.0);
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);

    let at = center_on_screen(&rt, "card");
    rt.pointer_move(at[0], at[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("../components/Card.tsx:1 (<box id=\"card\">)".to_owned())
    );
}

#[test]
fn detached_selection_is_pruned_so_hover_copy_works() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("detached-selection");
    let mut rt = open_scene(
        &fixture,
        r#"import { createSignal, Show } from "solid-js";
export default function Scene() {
  const [shown, setShown] = createSignal(true);
  return (
    <col gap={8}>
      <box id="toggle" w={100} h={48} onClick={() => setShown(false)}>Toggle</box>
      <Show when={shown()}><box id="target" w={100} h={48}>Target</box></Show>
    </col>
  );
}
"#,
    );
    let target = center_on_screen(&rt, "target");
    rt.pointer_down(target[0], target[1]);
    rt.pointer_up(target[0], target[1]);
    settle(&mut rt, 3);
    assert!(!rt.state.selected().is_empty());

    let toggle = center_on_screen(&rt, "toggle");
    rt.pointer_down(toggle[0], toggle[1]);
    rt.pointer_up(toggle[0], toggle[1]);
    settle(&mut rt, 3);
    assert!(
        rt.state.selected().is_empty(),
        "detached selected nodes must be pruned"
    );

    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);
    rt.pointer_move(toggle[0], toggle[1]);
    settle(&mut rt, 1);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:6 (<box id=\"toggle\">)".to_owned())
    );
}

#[test]
fn anonymous_for_instances_keep_distinct_duplicate_references() {
    use rune::{Key, KeyEvent, Mods, PhysicalInput};

    let fixture = Fixture::new("for-reference-order");
    let mut rt = open_scene(
        &fixture,
        r#"import { For } from "solid-js";
export default function Scene() {
  return (
    <row id="row" gap={12}>
      <For each={[0, 1]}>{(index) => <box w={80} h={64} />}</For>
    </row>
  );
}
"#,
    );
    let mut boxes: Vec<([f32; 2], solidraw_core::NodeId)> = rt
        .state
        .scene()
        .nodes()
        .filter(|node| {
            node.kind() == solidraw_core::ElementKind::Box
                && rt.state.scene().is_attached(node.id())
        })
        .map(|node| {
            let rect = rt.state.layout().get(node.id()).expect("box layout").rect;
            let at = rt.state.camera().world_to_screen([
                (rect.x + rect.w * 0.5) as f32,
                (rect.y + rect.h * 0.5) as f32,
            ]);
            (at, node.id())
        })
        .collect();
    boxes.sort_by(|a, b| a.0[0].total_cmp(&b.0[0]));
    assert_eq!(boxes.len(), 2);

    rt.pointer_down(boxes[0].0[0], boxes[0].0[1]);
    rt.pointer_up(boxes[0].0[0], boxes[0].0[1]);
    settle(&mut rt, 2);
    rt.physical_input(PhysicalInput::Modifiers(Mods {
        shift: true,
        ..Mods::default()
    }));
    rt.pointer_down(boxes[1].0[0], boxes[1].0[1]);
    rt.pointer_up(boxes[1].0[0], boxes[1].0[1]);
    rt.physical_input(PhysicalInput::Modifiers(Mods::default()));
    settle(&mut rt, 2);

    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);
    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("scene.tsx:5 (<box>)\nscene.tsx:5 (<box>)".to_owned())
    );
}

#[test]
fn hover_reference_recomputes_after_camera_moves_without_pointer_motion() {
    use rune::{Key, KeyEvent, Mods};

    let fixture = Fixture::new("hover-after-camera");
    fixture.write("pages/architecture.tsx", REF_SCENE);
    let mut rt = open_project_page(&fixture, "architecture");
    let board = rune::clipboard::memory();
    rt.use_clipboard(&board);

    let empty = [900.0_f32, 650.0_f32];
    rt.pointer_move(empty[0], empty[1]);
    settle(&mut rt, 1);
    assert!(rt.state.hit_test_screen(empty).is_none());
    assert!(rt.state.selected().is_empty());

    let api = rt.state.node_by_public_id("api").expect("api node");
    let rect = rt.state.layout().get(api).expect("api layout").rect;
    let world = [
        (rect.x + rect.w * 0.5) as f32,
        (rect.y + rect.h * 0.5) as f32,
    ];
    let scale = rt.state.camera().scale();
    rt.state.set_camera(
        scale,
        [empty[0] - world[0] * scale, empty[1] - world[1] * scale],
    );
    assert_eq!(rt.state.hit_test_screen(empty), Some(api));

    rt.key(KeyEvent {
        key: Key::Command('l'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    settle(&mut rt, 3);
    assert_eq!(
        clipboard_text(&board),
        Some("pages/architecture.tsx:4 (<box id=\"api\">)".to_owned())
    );
}

#[test]
fn live_only_zoom_ticks_skip_rebuilds_update_hud_and_settle_on_timer() {
    use rune::{GesturePhase, MagnifyEvent, Mods, WheelEvent};

    let fixture = Fixture::new("live-zoom-timer");
    let mut rt = open_scene(&fixture, MERMAID_SCENE);
    rt.poll = Some(solidraw_app::viewer::poll);
    rt.state.set_camera(1.0, [0.0, 0.0]);
    rt.invalidate();
    rt.frame(0.0);
    settle(&mut rt, 2);
    rt.check_live_only(false);

    let rebuilds = rt.stats.rebuilds;
    let live_events = rt.live_only_events();
    let anchor = [420.0_f32, 300.0_f32];
    let ctrl = Mods {
        ctrl: true,
        ..Mods::default()
    };

    // A zero-delta gesture start still stays live-only rather than committing a no-op frame.
    rt.wheel_event(
        WheelEvent::new(0.0, 0.0)
            .at(anchor[0], anchor[1])
            .mods(ctrl)
            .phase(GesturePhase::Began)
            .precise(true),
    );
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "zero-delta gesture start must not rebuild the view"
    );

    for _ in 0..8 {
        rt.wheel_event(
            WheelEvent::new(0.0, 20.0)
                .at(anchor[0], anchor[1])
                .mods(ctrl)
                .phase(GesturePhase::Moved)
                .precise(true),
        );
        rt.frame(1.0 / 60.0);
    }
    let live_scale = rt.state.camera().scale();
    assert!(live_scale > 2.0, "expected live zoom > 2x, got {live_scale}");
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "active live zoom ticks must not rebuild the view"
    );
    assert!(
        rt.live_only_events() >= live_events + 9,
        "every zoom tick should be live-only"
    );
    let live_label = format!("{:.0}%", live_scale * 100.0);
    assert!(
        element_text_contains(&rt, "zoom-indicator", &live_label),
        "HUD should show live zoom {live_label}"
    );
    assert!(
        (rt.state.camera().settled_scale() - 1.0).abs() < 0.001,
        "settled scale must stay at the committed view scale until settle"
    );

    // The settle timer waits for its quiet period before committing.
    rt.frame(0.10);
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "settle timer must not fire before 150ms"
    );
    assert!((rt.state.camera().settled_scale() - 1.0).abs() < 0.001);

    rt.frame(0.25);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "settle timer should commit exactly one crisp frame"
    );
    assert!(
        (rt.state.camera().settled_scale() - live_scale).abs() < 0.001,
        "settled scale should catch up to live scale"
    );
    assert!(element_text_contains(&rt, "zoom-indicator", &live_label));
    settle(&mut rt, 5);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "no additional rebuilds after the zoom settles"
    );

    // Native phased pinch magnification follows the same live-only and Ended settle path.
    rt.state.set_camera(1.0, [0.0, 0.0]);
    rt.invalidate();
    rt.frame(0.0);
    settle(&mut rt, 2);
    let rebuilds = rt.stats.rebuilds;
    rt.magnify_event(
        MagnifyEvent::new(0.25)
            .at(anchor[0], anchor[1])
            .phase(GesturePhase::Moved),
    );
    rt.frame(1.0 / 60.0);
    let magnify_scale = rt.state.camera().scale();
    assert!((magnify_scale - 1.25).abs() < 0.01);
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "active pinch ticks must not rebuild the view"
    );
    assert!(element_text_contains(
        &rt,
        "zoom-indicator",
        &format!("{:.0}%", magnify_scale * 100.0)
    ));
    assert!((rt.state.camera().settled_scale() - 1.0).abs() < 0.001);
    rt.magnify_event(
        MagnifyEvent::new(0.0)
            .at(anchor[0], anchor[1])
            .phase(GesturePhase::Ended),
    );
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "Ended pinch should commit exactly one frame"
    );
    assert!((rt.state.camera().settled_scale() - magnify_scale).abs() < 0.001);
    settle(&mut rt, 15);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "settled pinch should not commit its timer again"
    );
}

#[test]
fn live_only_zoom_is_stale_free_and_ended_commits_crisply() {
    use rune::{GesturePhase, Key, KeyEvent, Mods, WheelEvent};

    let fixture = Fixture::new("live-zoom-check");
    let mut rt = open_scene(&fixture, MERMAID_SCENE);
    rt.poll = Some(solidraw_app::viewer::poll);
    rt.state.set_camera(1.0, [0.0, 0.0]);
    rt.invalidate();
    rt.frame(0.0);
    settle(&mut rt, 2);

    let diagram = rt.state.node_by_public_id("diagram").expect("diagram");
    let diagram_rect = rt.state.layout().get(diagram).unwrap().rect;
    let diagram_data = rt
        .state
        .scene()
        .node(diagram)
        .unwrap()
        .mermaid()
        .unwrap()
        .clone();
    let parts = rt.state.mermaid_parts(diagram).expect("mermaid parts");
    let api_part = parts
        .iter()
        .find(|part| {
            part.kind == solidraw_export::MermaidPartKind::Node && part.id == "api"
        })
        .expect("api part");
    let fit_scale = (diagram_rect.w / diagram_data.width)
        .min(diagram_rect.h / diagram_data.height);
    let offset_x = diagram_rect.x + (diagram_rect.w - diagram_data.width * fit_scale) * 0.5;
    let offset_y = diagram_rect.y + (diagram_rect.h - diagram_data.height * fit_scale) * 0.5;
    let api_world = solidraw_core::Rect::new(
        offset_x + api_part.rect.x * fit_scale,
        offset_y + api_part.rect.y * fit_scale,
        api_part.rect.w * fit_scale,
        api_part.rect.h * fit_scale,
    );
    let diagram_center = diagram_rect.center();
    let anchor = [diagram_center.x as f32, diagram_center.y as f32];
    let ctrl = Mods {
        ctrl: true,
        ..Mods::default()
    };

    // Debug builds check a live-only event once its last commit is 0.25s old. The view must
    // build identically when that check forces a commit (no stale-view warnings).
    rt.frame(0.3);
    let rebuilds = rt.stats.rebuilds;
    rt.wheel_event(
        WheelEvent::new(0.0, 20.0)
            .at(anchor[0], anchor[1])
            .mods(ctrl)
            .phase(GesturePhase::Moved)
            .precise(true),
    );
    rt.frame(1.0 / 60.0);
    if cfg!(debug_assertions) {
        assert!(
            rt.stats.rebuilds > rebuilds,
            "debug live-only check should have rebuilt the view"
        );
    }
    assert!(
        rt.live_only_warnings().is_empty(),
        "live-only zoom left a stale view: {:#?}",
        rt.live_only_warnings()
    );
    let live_scale = rt.state.camera().scale();
    assert!(element_text_contains(
        &rt,
        "zoom-indicator",
        &format!("{:.0}%", live_scale * 100.0)
    ));
    assert!((rt.state.camera().settled_scale() - 1.0).abs() < 0.001);

    // With the debug check off, more ticks still avoid rebuilding the view.
    rt.check_live_only(false);
    let rebuilds = rt.stats.rebuilds;
    for _ in 0..4 {
        rt.wheel_event(
            WheelEvent::new(0.0, 20.0)
                .at(anchor[0], anchor[1])
                .mods(ctrl)
                .phase(GesturePhase::Moved)
                .precise(true),
        );
        rt.frame(1.0 / 60.0);
    }
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "active live ticks must not rebuild even across a Mermaid zoom bucket"
    );
    let live_scale = rt.state.camera().scale();
    let live_pan = rt.state.camera().pan();
    assert!(live_scale > 2.0, "expected >2x live zoom, got {live_scale}");
    let api_screen = rt.state.camera().world_rect_to_screen(api_world);
    let mut painter = CpuPainter::new(2);
    let live = capture_png(&mut rt, &mut painter, 1024, 768);

    // GesturePhase::Ended with zero delta settles the target scale in one commit.
    rt.wheel_event(
        WheelEvent::new(0.0, 0.0)
            .at(anchor[0], anchor[1])
            .mods(ctrl)
            .phase(GesturePhase::Ended),
    );
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "Ended should commit exactly one frame"
    );
    assert!((rt.state.camera().settled_scale() - live_scale).abs() < 0.001);
    let settled = capture_png(&mut rt, &mut painter, 1024, 768);
    assert!(settled.non_background > 500);
    assert_ne!(
        live.png, settled.png,
        "settling should re-rasterize the Mermaid diagram and grid crisply"
    );
    settle(&mut rt, 15);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "Ended should cancel the settle timer"
    );

    // The settled diagram region must match a fresh direct render at that final scale
    // (a permanently upscaled stale raster would differ).
    let mut reference = open_scene(&fixture, MERMAID_SCENE);
    reference.poll = Some(solidraw_app::viewer::poll);
    reference.state.set_camera(live_scale, live_pan);
    reference.invalidate();
    reference.frame(0.0);
    settle(&mut reference, 15);
    let mut reference_painter = CpuPainter::new(2);
    let fresh = capture_png(&mut reference, &mut reference_painter, 1024, 768);
    // Crop the opaque interior of the api node (inset from its border/grid behind it).
    let inset_x = api_screen[2] * 0.15;
    let inset_y = api_screen[3] * 0.15;
    let x0 = (api_screen[0] + inset_x).ceil().clamp(0.0, 1023.0) as usize;
    let y0 = (api_screen[1] + inset_y).ceil().clamp(0.0, 767.0) as usize;
    let x1 = (api_screen[0] + api_screen[2] - inset_x)
        .floor()
        .clamp((x0 + 1) as f32, 1024.0) as usize;
    let y1 = (api_screen[1] + api_screen[3] - inset_y)
        .floor()
        .clamp((y0 + 1) as f32, 768.0) as usize;
    let crop = |captured: &Captured| -> Vec<u8> {
        let rgba = decode_captured(captured);
        let mut out = Vec::with_capacity((x1 - x0) * (y1 - y0) * 4);
        for y in y0..y1 {
            let start = (y * 1024 + x0) * 4;
            let end = (y * 1024 + x1) * 4;
            out.extend_from_slice(&rgba[start..end]);
        }
        out
    };
    let settled_diagram = crop(&settled);
    let fresh_diagram = crop(&fresh);
    let live_diagram = crop(&live);
    let diff_bytes = |a: &[u8], b: &[u8]| {
        a.chunks_exact(4)
            .zip(b.chunks_exact(4))
            .filter(|(p, q)| p != q)
            .count()
    };
    let live_diff = diff_bytes(&live_diagram, &settled_diagram);
    let fresh_diff = diff_bytes(&settled_diagram, &fresh_diagram);
    assert!(
        live_diff > 0,
        "live gesture raster should not yet match the crisp settled diagram ({live_diff} differing pixels)"
    );
    let total_pixels = settled_diagram.len() / 4;
    assert!(
        fresh_diff * 20 <= total_pixels,
        "settled Mermaid pixels differ too much from a fresh render at the final scale ({fresh_diff}/{total_pixels})"
    );

    // An Ended with no gesture in progress and no delta is a live-only no-op.
    rt.wheel_event(
        WheelEvent::new(0.0, 0.0)
            .at(anchor[0], anchor[1])
            .mods(ctrl)
            .phase(GesturePhase::Ended),
    );
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, rebuilds + 1);

    // Reaching the 800% clamp then continuing the gesture still extends the settle timer,
    // so the view does not rebuild while the gesture is active.
    rt.state.set_camera(7.0, [0.0, 0.0]);
    rt.invalidate();
    rt.frame(0.0);
    settle(&mut rt, 2);
    let rebuilds = rt.stats.rebuilds;
    rt.wheel_event(
        WheelEvent::new(0.0, 20.0)
            .at(anchor[0], anchor[1])
            .mods(ctrl)
            .phase(GesturePhase::Moved)
            .precise(true),
    );
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.camera().scale(), 8.0);
    assert_eq!(rt.stats.rebuilds, rebuilds);
    for _ in 0..2 {
        rt.wheel_event(
            WheelEvent::new(0.0, 20.0)
                .at(anchor[0], anchor[1])
                .mods(ctrl)
                .phase(GesturePhase::Moved)
                .precise(true),
        );
        rt.frame(0.06);
    }
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "clamped live zoom ticks must not rebuild"
    );
    rt.frame(0.10);
    assert_eq!(
        rt.stats.rebuilds, rebuilds,
        "continuing clamped gesture ticks should extend the settle timer"
    );
    rt.frame(0.08);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "settle timer should commit once after the clamped gesture goes quiet"
    );
    assert_eq!(rt.state.camera().settled_scale(), 8.0);

    // A discrete shortcut during a pending gesture settles immediately and cancels the timer.
    let rebuilds = rt.stats.rebuilds;
    rt.wheel_event(
        WheelEvent::new(0.0, -20.0)
            .at(anchor[0], anchor[1])
            .mods(ctrl)
            .phase(GesturePhase::Moved)
            .precise(true),
    );
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, rebuilds);
    assert!(
        (rt.state.camera().settled_scale() - rt.state.camera().scale()).abs() > 0.001,
        "the live tick should leave a pending settle"
    );
    rt.key(KeyEvent {
        key: Key::Text("0".into()),
        mods: Mods {
            shift: true,
            ..Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "discrete Shift+0 during a pending zoom commits once"
    );
    assert_eq!(rt.state.camera().scale(), 1.0);
    assert_eq!(rt.state.camera().settled_scale(), 1.0);
    settle(&mut rt, 15);
    assert_eq!(
        rt.stats.rebuilds,
        rebuilds + 1,
        "discrete action should cancel the pending settle timer"
    );
}
