//! `solidraw open`: an infinite-canvas Rune desktop viewer over SoliDraw v2 scenes.

mod camera;
mod hit;
mod reference;
mod render;
mod turn;
mod watch;

use std::{
    cell::RefCell,
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use rune::{
    AppSpec, Color, Cursor, Cx, Drag, El, ImageFilter, Key, KeyEvent, MagnifyEvent,
    Phase, Pixels, PointerButton, PointerEvent, TextStyle, Tx, WakeKey, Waker, WheelEvent, col, el,
    row, text,
};
use solidraw_core::{
    ElementKind, Node, NodeId, Point, PropName, PropValue, Rect, SceneGraph, SourceLoc, Theme,
    ThemeTokens,
};
use solidraw_export::MermaidPart;
use solidraw_js::{EventPayload, JsError, QuickJsEngine};
use solidraw_layout::{
    DiagnosticCode, LayoutDiagnostic, LayoutEngine, LayoutResult, Severity, Turn, diagnose,
};

use crate::{
    cli::OpenArgs,
    error::{AppError, AppResult},
    project::{Page, Target, resolve_page, resolve_target},
};

use camera::{CameraChange, FIT_PADDING};
pub use camera::ViewerCamera;
use hit::{ARROW_HIT_TOLERANCE_PX, hit_test_world, marquee_hit};
use reference::{SelectedPart, TargetRef};
use render::{AssetCache, MermaidCache, arrow_tolerance_world, render_world};
use turn::drawn_bounds;
use watch::{FileWatch, discover_watched_files};

const DEFAULT_VIEWPORT: [f32; 2] = [1280.0, 800.0];
const ZOOM_KEY_STEP: f32 = std::f32::consts::SQRT_2;
const TIMER_WAKE: WakeKey = WakeKey::new(1);
const TOAST_WAKE: WakeKey = WakeKey::new(2);
const ZOOM_SETTLE_WAKE: WakeKey = WakeKey::new(3);
const TOAST_DURATION: Duration = Duration::from_millis(2200);
const ZOOM_SETTLE_DELAY: Duration = Duration::from_millis(150);
const DRAG_SLOP_PX: f32 = 3.0;
const GRID_TARGET_PX: f32 = 32.0;

/// Viewer state driven by Rune's view/input loop.
pub struct ViewerState {
    pages: Vec<Page>,
    active_page: usize,
    engine: QuickJsEngine,
    layouts: LayoutEngine,
    scene: SceneGraph,
    layout: LayoutResult,
    theme: Theme,
    camera: ViewerCamera,
    selection_nodes: BTreeSet<NodeId>,
    selection: BTreeSet<SourceLoc>,
    selected_parts: Vec<SelectedPart>,
    inspect: bool,
    marquee: Option<Marquee>,
    error: Option<String>,
    sticky_error: bool,
    assets: AssetCache,
    mermaid: RefCell<MermaidCache>,
    grid_tiles: RefCell<HashMap<u32, Pixels>>,
    diagnostics: Vec<LayoutDiagnostic>,
    watch: Option<FileWatch>,
    interaction: Interaction,
    space_down: bool,
    hovered: Option<NodeId>,
    hover_target: Option<TargetRef>,
    pointer_inside: bool,
    /// Where the pointer last was over the canvas.
    hover_at: [f32; 2],
    context_menu: Option<ContextMenu>,
    toast: Option<Toast>,
    project_root: Option<PathBuf>,
    single_file: bool,
    console_logs: Vec<String>,
    reported_errors: Vec<String>,
    /// When the scene's timer clock was last brought up to real time.
    timers_synced: Instant,
    /// Logical-clock deadline at which an active zoom gesture should settle.
    zoom_settle_at: Option<f64>,
}

struct Marquee {
    start_world: Point,
    current_world: Point,
}

#[derive(Clone, Debug)]
struct ContextMenu {
    at: [f32; 2],
    target: TargetRef,
}

#[derive(Clone, Debug)]
struct Toast {
    message: String,
    expires_at: Instant,
}

#[derive(Clone, Copy, Debug, Default)]
struct NodeDispatch {
    changed: bool,
    default_prevented: bool,
}

#[derive(Default)]
enum Interaction {
    #[default]
    Idle,
    Pan {
        before: [f32; 2],
        last: [f32; 2],
        moved: bool,
        live_only: bool,
    },
    Node {
        target: NodeId,
        start: [f32; 2],
        moved: bool,
        silent: bool,
    },
    Marquee {
        start: [f32; 2],
        start_world: Point,
        current_world: Point,
        moved: bool,
        additive: bool,
        clicks: u32,
    },
}

/// Run `solidraw open`.
pub fn run_open(args: &OpenArgs) -> AppResult<i32> {
    let target = resolve_target(args.path.as_deref(), args.scratch)?;
    let page = resolve_page(&target, args.page.as_deref())?;
    let page_index = target
        .pages()
        .iter()
        .position(|candidate| candidate.slug == page.slug)
        .unwrap_or(0);
    let state = ViewerState::from_target(target, page_index);
    let mut spec =
        AppSpec::without_init("SoliDraw", (DEFAULT_VIEWPORT[0], DEFAULT_VIEWPORT[1]), view);
    spec.setup = Some(setup);
    spec.poll = Some(poll);
    rune::App::new(spec)
        .with_state(state)
        .args(Vec::<String>::new())
        .run();
    Ok(0)
}

fn setup(s: &mut ViewerState, waker: Waker) {
    let entry = s.pages[s.active_page].entry.clone();
    let files = discover_watched_files(s.engine.project_root(), &entry);
    s.watch = Some(FileWatch::start(&files, waker));
}

/// Poll hook driven by the Rune runtime (also used by headless tests).
pub fn poll(s: &mut ViewerState, time: f64, tx: &mut Tx) -> bool {
    let reloaded = poll_files(s, tx);
    let ticked = poll_timers(s, tx);
    let toasted = poll_toast(s, tx);
    let settled = poll_zoom_settle(s, time, tx);
    reloaded || ticked || toasted || settled
}

fn poll_zoom_settle(s: &mut ViewerState, time: f64, tx: &mut Tx) -> bool {
    let Some(due) = s.zoom_settle_at else {
        return false;
    };
    if time < due {
        return false;
    }
    s.zoom_settle_at = None;
    tx.cancel_wake(ZOOM_SETTLE_WAKE);
    if s.camera.settle_scale() {
        if s.pointer_inside && s.marquee.is_none() && !s.inspect {
            s.refresh_hover_after_camera_changed();
        }
        tx.instant();
        true
    } else {
        false
    }
}

fn poll_toast(s: &mut ViewerState, tx: &mut Tx) -> bool {
    let expired = s
        .toast
        .as_ref()
        .is_some_and(|toast| Instant::now() >= toast.expires_at);
    if expired {
        s.toast = None;
        tx.cancel_wake(TOAST_WAKE);
        tx.instant();
    }
    expired
}

/// Run scene timers that are due in real time and wake again for the next one.
fn poll_timers(s: &mut ViewerState, tx: &mut Tx) -> bool {
    let Some(delay) = s.engine.next_timer_delay() else {
        tx.cancel_wake(TIMER_WAKE);
        return false;
    };
    let delay = Duration::try_from_secs_f64(delay / 1000.0).unwrap_or(Duration::MAX);
    let elapsed = s.timers_synced.elapsed();
    if elapsed < delay {
        tx.wake_after_key(TIMER_WAKE, delay - elapsed);
        return false;
    }
    let changed = s.sync_timers();
    if changed {
        tx.instant();
    }
    match s.engine.next_timer_delay() {
        Some(delay) => tx.wake_after_key(
            TIMER_WAKE,
            Duration::try_from_secs_f64(delay / 1000.0).unwrap_or(Duration::MAX),
        ),
        None => tx.cancel_wake(TIMER_WAKE),
    }
    changed
}

fn poll_files(s: &mut ViewerState, tx: &mut Tx) -> bool {
    let mut paths = Vec::new();
    while let Some(path) = s.watch.as_ref().and_then(FileWatch::take_ready) {
        paths.push(path);
    }
    if paths.is_empty() {
        return false;
    }
    let changed = s.reload_from_disk();
    if changed {
        tx.instant();
    }
    changed
}

impl ViewerState {
    fn from_target(target: Target, page_index: usize) -> Self {
        let project_root = target.root().map(Path::to_path_buf);
        let single_file = matches!(&target, Target::File { .. });
        let pages = target.pages().to_vec();
        let engine = match &target {
            Target::Project { root, .. } => QuickJsEngine::with_project_root(root),
            Target::File { .. } => QuickJsEngine::new(),
        };
        let mut state = Self {
            pages,
            active_page: page_index,
            engine,
            layouts: LayoutEngine::new(),
            scene: SceneGraph::new(),
            layout: LayoutResult::default(),
            theme: Theme::Light,
            camera: ViewerCamera::new(DEFAULT_VIEWPORT),
            selection_nodes: BTreeSet::new(),
            selection: BTreeSet::new(),
            selected_parts: Vec::new(),
            inspect: false,
            marquee: None,
            error: None,
            sticky_error: false,
            assets: RefCell::new(HashMap::new()),
            mermaid: RefCell::new(MermaidCache::new()),
            grid_tiles: RefCell::new(HashMap::new()),
            diagnostics: Vec::new(),
            watch: None,
            interaction: Interaction::Idle,
            space_down: false,
            hovered: None,
            hover_target: None,
            pointer_inside: false,
            hover_at: [0.0, 0.0],
            context_menu: None,
            toast: None,
            project_root,
            single_file,
            console_logs: Vec::new(),
            reported_errors: Vec::new(),
            timers_synced: Instant::now(),
            zoom_settle_at: None,
        };
        state.active_page = page_index.min(state.pages.len().saturating_sub(1));
        state.load_initial_page();
        state
    }

    /// Construct a viewer state from a path (a `.tsx` file or project directory), mainly for
    /// headless tests and embedding.
    pub fn from_path(path: &Path, page: Option<&str>) -> Result<Self, String> {
        let target = resolve_target(Some(path), false).map_err(app_error_text)?;
        let page_ref = resolve_page(&target, page).map_err(app_error_text)?;
        let page_index = target
            .pages()
            .iter()
            .position(|candidate| candidate.slug == page_ref.slug)
            .unwrap_or(0);
        Ok(Self::from_target(target, page_index))
    }

    fn load_initial_page(&mut self) {
        let Some(page) = self.pages.get(self.active_page).cloned() else {
            return;
        };
        match self.engine.load_scene(&page.entry) {
            Ok(()) => {
                self.timers_synced = Instant::now();
                if self.refresh_scene_and_layout() {
                    self.error = None;
                    self.sticky_error = false;
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                    self.mermaid.borrow_mut().clear();
                    let mut tx = Tx::default();
                    self.camera
                        .fit_rect(drawn_bounds(&self.scene, &self.layout), &mut tx);
                } else {
                    self.sticky_error = true;
                }
            }
            Err(error) => {
                self.error = Some(format_js_error(error));
                self.sticky_error = true;
            }
        }
    }

    /// Solve layout for the engine's current scene and publish the matching scene snapshot.
    /// On layout failure the previous scene/layout stay visible and an error banner is raised.
    fn refresh_scene_and_layout(&mut self) -> bool {
        let result = {
            let scene = self.engine.scene();
            let layout = self.layouts.layout(&scene);
            layout.map(|layout| ((*scene).clone(), layout))
        };
        match result {
            Ok((scene, layout)) => {
                self.scene = scene;
                self.layout = layout;
                self.mermaid.borrow_mut().prune(&self.scene);
                self.diagnostics = diagnose(&self.scene, &self.layout)
                    .iter()
                    .cloned()
                    .collect();
                self.selection_nodes
                    .retain(|id| self.scene.is_attached(*id));
                let live_parts: Vec<bool> = self
                    .selected_parts
                    .iter()
                    .map(|selected| {
                        self.scene.is_attached(selected.node)
                            && self
                                .scene
                                .node(selected.node)
                                .is_some_and(|node| node.kind() == ElementKind::Mermaid)
                            && self.mermaid_parts(selected.node).is_some_and(|parts| {
                                parts.iter().any(|part| {
                                    part.kind == selected.part.kind && part.id == selected.part.id
                                })
                            })
                    })
                    .collect();
                let mut live_parts = live_parts.into_iter();
                self.selected_parts
                    .retain(|_| live_parts.next().unwrap_or(false));
                self.sync_selection_locs();
                true
            }
            Err(error) => {
                self.error = Some(format!("layout error: {error}"));
                false
            }
        }
    }

    fn refresh_diagnostics(&mut self) {
        self.console_logs = self.engine.console_logs();
        self.reported_errors = self.engine.reported_errors();
    }

    fn refresh_watch(&mut self) {
        let Some(page) = self.pages.get(self.active_page) else {
            return;
        };
        let files = discover_watched_files(self.engine.project_root(), &page.entry);
        if let Some(watch) = &mut self.watch {
            watch.replace_files(&files);
        }
    }

    /// Current displayed scene graph (last successfully laid-out frame).
    pub fn scene(&self) -> &SceneGraph {
        &self.scene
    }

    /// Current solved layout.
    pub fn layout(&self) -> &LayoutResult {
        &self.layout
    }

    /// Current camera.
    pub fn camera(&self) -> &ViewerCamera {
        &self.camera
    }

    /// Set the camera directly and publish its live bindings (without a transaction).
    pub fn set_camera(&mut self, scale: f32, pan: [f32; 2]) {
        self.camera.set_view(scale, pan);
    }

    /// Currently selected source locations.
    pub fn selected(&self) -> &BTreeSet<SourceLoc> {
        &self.selection
    }

    /// Banner error currently shown over the last good frame.
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    /// Active page index.
    pub fn active_page(&self) -> usize {
        self.active_page
    }

    /// Page slugs in tab order.
    pub fn page_slugs(&self) -> Vec<String> {
        self.pages.iter().map(|page| page.slug.clone()).collect()
    }

    /// Public element id -> attached scene node id.
    pub fn node_by_public_id(&self, id: &str) -> Option<NodeId> {
        self.scene.node_by_id(id)
    }

    /// Hit-test a viewport point against boxes and routed arrows (at any zoom/pan).
    pub fn hit_test_screen(&self, at: [f32; 2]) -> Option<NodeId> {
        let world = self.camera.point_at_screen(at);
        hit_test_world(
            &self.scene,
            &self.layout,
            world,
            arrow_tolerance_world(self),
        )
    }

    /// Cached Pele semantic sub-element hit boxes for a `<mermaid>` node, in
    /// the diagram's SVG user-space coordinates.
    pub fn mermaid_parts(&self, node: NodeId) -> Option<Vec<MermaidPart>> {
        let node_ref = self.scene.node(node)?;
        if node_ref.kind() != ElementKind::Mermaid {
            return None;
        }
        let data = node_ref.mermaid()?;
        if node_ref.mermaid_error().is_some() {
            return None;
        }
        let css = node_ref
            .prop(&PropName::Css)
            .and_then(PropValue::as_str)
            .unwrap_or("");
        self.mermaid.borrow_mut().parts(node, data, self.theme, css)
    }

    /// Resolve the Pele sub-element under a screen point, if it lies inside a
    /// rendered `<mermaid>` node. Parts are ordered leaf-first.
    pub fn mermaid_part_at_screen(&self, at: [f32; 2]) -> Option<(NodeId, MermaidPart)> {
        let world = self.camera.point_at_screen(at);
        self.mermaid_part_at_world(world)
    }

    /// Resolve the Pele sub-element under a world point.
    pub fn mermaid_part_at_world(&self, world: Point) -> Option<(NodeId, MermaidPart)> {
        let id = hit_test_world(
            &self.scene,
            &self.layout,
            world,
            arrow_tolerance_world(self),
        )?;
        let node = self.scene.node(id)?;
        if node.kind() != ElementKind::Mermaid {
            return None;
        }
        let data = node.mermaid()?;
        let (view_w, view_h) = data.intrinsic_size()?;
        let entry = self.layout.get(id)?;
        let local = Turn::of(&self.scene, &self.layout, id).undo_point(world);
        if !entry.rect.contains(local) {
            return None;
        }
        // Respect frame/table clipping of ancestor containers.
        let mut ancestor = self.scene.parent(id);
        while let Some(container) = ancestor {
            let container_node = self.scene.node(container)?;
            if matches!(
                container_node.kind(),
                ElementKind::Frame | ElementKind::Table
            ) {
                let container_entry = self.layout.get(container)?;
                let point = Turn::of(&self.scene, &self.layout, container).undo_point(world);
                if !container_entry.rect.contains(point) {
                    return None;
                }
            }
            ancestor = self.scene.parent(container);
        }
        let rect = entry.rect;
        let scale = (rect.w / view_w).min(rect.h / view_h);
        if !scale.is_finite() || scale <= 0.0 {
            return None;
        }
        let offset_x = rect.x + (rect.w - view_w * scale) * 0.5;
        let offset_y = rect.y + (rect.h - view_h * scale) * 0.5;
        let q = Point::new((local.x - offset_x) / scale, (local.y - offset_y) / scale);
        if q.x < 0.0 || q.y < 0.0 || q.x > view_w || q.y > view_h {
            return None;
        }
        let css = node
            .prop(&PropName::Css)
            .and_then(PropValue::as_str)
            .unwrap_or("");
        let parts = self.mermaid.borrow_mut().parts(id, data, self.theme, css)?;
        parts
            .into_iter()
            .find(|part| part.rect.contains(q))
            .map(|part| (id, part))
    }

    /// Reload the active page from disk, preserving camera and selection; failures keep the last
    /// good scene/layout and surface a banner error.
    pub fn reload_from_disk(&mut self) -> bool {
        let Some(page) = self.pages.get(self.active_page).cloned() else {
            return false;
        };
        self.context_menu = None;
        let result = self.engine.reload_scene(&page.entry);
        match result {
            Ok(_ops) => {
                self.timers_synced = Instant::now();
                if self.refresh_scene_and_layout() {
                    self.error = None;
                    self.sticky_error = false;
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                    self.mermaid.borrow_mut().clear();
                } else {
                    self.sticky_error = true;
                }
                // Refresh even after a failed reload so newly added broken imports in other
                // directories become watched and can recover.
                self.refresh_watch();
                true
            }
            Err(error) => {
                self.error = Some(format_js_error(error));
                self.sticky_error = true;
                self.refresh_watch();
                true
            }
        }
    }

    /// Switch page tabs; failure keeps the previous good scene and shows an error banner.
    pub fn switch_page(&mut self, index: usize) -> bool {
        if index >= self.pages.len() || index == self.active_page {
            return false;
        }
        let entry = self.pages[index].entry.clone();
        match self.engine.load_scene(&entry) {
            Ok(()) => {
                self.timers_synced = Instant::now();
                self.hovered = None;
                self.hover_target = None;
                self.context_menu = None;
                if self.refresh_scene_and_layout() {
                    self.active_page = index;
                    self.error = None;
                    self.sticky_error = false;
                    self.clear_selection();
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                    self.mermaid.borrow_mut().clear();
                } else {
                    self.sticky_error = true;
                }
                self.refresh_watch();
                true
            }
            Err(error) => {
                self.error = Some(format_js_error(error));
                self.sticky_error = true;
                self.refresh_watch();
                true
            }
        }
    }

    fn fit_view(&mut self, tx: &mut Tx) -> bool {
        self.cancel_zoom_settle(tx);
        self.camera
            .fit_rect(drawn_bounds(&self.scene, &self.layout), tx)
    }

    fn zoom_to_selection(&mut self, tx: &mut Tx) -> bool {
        let Some(bounds) = self.selection_world_bounds() else {
            return false;
        };
        self.cancel_zoom_settle(tx);
        self.camera.fit_rect(bounds, tx);
        true
    }

    fn zoom_to_actual_size(&mut self, tx: &mut Tx) -> bool {
        self.cancel_zoom_settle(tx);
        self.camera.zoom_to(1.0, tx)
    }

    fn arm_zoom_settle(&mut self, tx: &mut Tx) {
        let pending = (self.camera.settled_scale() - self.camera.scale()).abs() > f32::EPSILON;
        if !pending && self.zoom_settle_at.is_none() {
            return;
        }
        self.zoom_settle_at = Some(tx.clock() + ZOOM_SETTLE_DELAY.as_secs_f64());
        tx.wake_after_key(ZOOM_SETTLE_WAKE, ZOOM_SETTLE_DELAY);
    }

    fn finish_zoom_settle(&mut self, tx: &mut Tx) -> bool {
        self.cancel_zoom_settle(tx);
        self.camera.settle_scale()
    }

    fn cancel_zoom_settle(&mut self, tx: &mut Tx) {
        if self.zoom_settle_at.take().is_some() {
            tx.cancel_wake(ZOOM_SETTLE_WAKE);
        }
    }

    fn toggle_theme(&mut self, tx: &mut Tx) {
        self.theme = match self.theme {
            Theme::Light => Theme::Dark,
            Theme::Dark => Theme::Light,
        };
        self.assets.borrow_mut().clear();
        tx.instant();
    }

    fn sync_selection_locs(&mut self) {
        self.selection.clear();
        for id in &self.selection_nodes {
            if let Some(source) = self.scene.node(*id).and_then(Node::source) {
                self.selection.insert(source.loc.clone());
            }
        }
    }

    fn clear_selection(&mut self) {
        self.selection_nodes.clear();
        self.selection.clear();
        self.selected_parts.clear();
    }

    fn select_target_ref(&mut self, target: &TargetRef, additive: bool) -> bool {
        let Some(node) = self.scene.node(target.node) else {
            return false;
        };
        if node.source().is_none() {
            return false;
        }
        if let Some(part) = &target.part {
            let selected = SelectedPart {
                node: target.node,
                part: part.clone(),
            };
            if additive {
                if let Some(index) = self
                    .selected_parts
                    .iter()
                    .position(|item| *item == selected)
                {
                    self.selected_parts.remove(index);
                } else {
                    self.selected_parts.push(selected);
                }
            } else {
                self.clear_selection();
                self.selected_parts.push(selected);
            }
            return true;
        }
        if additive {
            if !self.selection_nodes.remove(&target.node) {
                self.selection_nodes.insert(target.node);
            }
        } else {
            self.clear_selection();
            self.selection_nodes.insert(target.node);
        }
        self.sync_selection_locs();
        true
    }

    fn is_interactive(&self, node: NodeId) -> bool {
        [
            "click",
            "dblclick",
            "pointerdown",
            "pointerup",
            "dragstart",
            "drag",
            "dragend",
        ]
        .iter()
        .any(|event| self.handles_event(node, event))
    }

    fn copy_text(&mut self, text: String, tx: &mut Tx) {
        let display = if text.contains('\n') {
            format!("Copied {} references", text.lines().count())
        } else {
            format!("Copied: {text}")
        };
        self.toast = Some(Toast {
            message: display,
            expires_at: Instant::now() + TOAST_DURATION,
        });
        tx.copy(text);
        tx.wake_after_key(TOAST_WAKE, TOAST_DURATION);
        tx.instant();
    }

    fn copy_selected_or_hovered(&mut self, tx: &mut Tx) -> bool {
        let refs = if !self.selection_nodes.is_empty() || !self.selected_parts.is_empty() {
            self.selected_references()
        } else if self.pointer_inside {
            self.target_at_screen(self.hover_at)
                .and_then(|target| self.compact_ref_for_target(&target))
                .into_iter()
                .collect()
        } else {
            Vec::new()
        };
        if refs.is_empty() {
            return false;
        }
        self.copy_text(refs.join("\n"), tx);
        true
    }

    fn copy_target_reference(&mut self, target: &TargetRef, tx: &mut Tx) {
        if let Some(text) = self.compact_ref_for_target(target) {
            self.copy_text(text, tx);
        }
    }

    fn copy_target_file_line(&mut self, target: &TargetRef, tx: &mut Tx) {
        if let Some(text) = self.file_line_for_target(target) {
            self.copy_text(text, tx);
        }
    }

    fn copy_target_selector(&mut self, target: &TargetRef, tx: &mut Tx) {
        if let Some(text) = self.selector_for_target(target) {
            self.copy_text(text, tx);
        }
    }

    fn zoom_to_target(&mut self, target: &TargetRef, tx: &mut Tx) {
        let Some(rect) = self.target_world_rect(target) else {
            return;
        };
        let viewport = self.camera.viewport();
        let pad = 48.0_f32.min(viewport[0] * 0.25).min(viewport[1] * 0.25);
        let avail_w = (viewport[0] - pad * 2.0).max(1.0);
        let avail_h = (viewport[1] - pad * 2.0).max(1.0);
        let fit = (avail_w / rect.w.max(1.0) as f32)
            .min(avail_h / rect.h.max(1.0) as f32)
            .min(2.0);
        let center = rect.center();
        let scale = fit.clamp(camera::MIN_SCALE, camera::MAX_SCALE);
        let pan = [
            viewport[0] * 0.5 - center.x as f32 * scale,
            viewport[1] * 0.5 - center.y as f32 * scale,
        ];
        if self.camera.scale() != scale || self.camera.pan() != pan {
            self.cancel_zoom_settle(tx);
            self.camera.set_view(scale, pan);
            if self.inspect {
                self.hover_target = self.target_at_screen(self.hover_at);
            }
            tx.instant();
        }
    }

    /// Bring the scene's timer clock up to real time, running what is due.
    /// Returns whether the display changed.
    fn sync_timers(&mut self) -> bool {
        let elapsed = self.timers_synced.elapsed();
        self.timers_synced = Instant::now();
        if self.engine.next_timer_delay().is_none() {
            return false;
        }
        let before = self.engine.scene().revision();
        let result = self.engine.advance_time(elapsed.as_secs_f64() * 1000.0);
        let changed = self.engine.scene().revision() != before;
        if changed {
            self.refresh_scene_and_layout();
        }
        match result {
            Ok(()) => changed,
            Err(error) => {
                if !self.sticky_error {
                    self.error = Some(format_js_error(error));
                }
                true
            }
        }
    }

    /// Whether `node` or an ancestor handles `event` (a lowercase DOM event name).
    fn handles_event(&self, node: NodeId, event: &str) -> bool {
        std::iter::successors(Some(node), |id| self.scene.parent(*id))
            .filter_map(|id| self.scene.node(id))
            .any(|node| {
                node.props().iter().any(|(name, value)| {
                    let name = name.as_str().to_ascii_lowercase().replace(':', "");
                    value.is_handler() && name.strip_prefix("on") == Some(event)
                })
            })
    }

    /// Move the hover to `target`, sending out/leave to what the pointer left and over/enter
    /// to what it reached. Returns whether the scene changed.
    fn update_hover(&mut self, target: Option<NodeId>, at: [f32; 2]) -> bool {
        if self.hovered == target {
            return false;
        }
        let ancestry = |node: Option<NodeId>| -> Vec<NodeId> {
            std::iter::successors(node, |id| self.scene.parent(*id)).collect()
        };
        let left = ancestry(self.hovered);
        let reached = ancestry(target);
        let mut events = Vec::new();
        events.extend(self.hovered.map(|node| (node, "pointerout")));
        events.extend(
            left.iter()
                .filter(|node| !reached.contains(node))
                .map(|node| (*node, "pointerleave")),
        );
        events.extend(target.map(|node| (node, "pointerover")));
        events.extend(
            reached
                .iter()
                .rev()
                .filter(|node| !left.contains(node))
                .map(|node| (*node, "pointerenter")),
        );
        self.hovered = target;
        let mut changed = false;
        for (node, event) in events {
            changed |= self.dispatch_if_handled(node, event, at, 0, 0, rune::Mods::NONE);
        }
        changed
    }

    fn dispatch_if_handled(
        &mut self,
        node: NodeId,
        event: &str,
        screen: [f32; 2],
        button: i32,
        buttons: i32,
        mods: rune::Mods,
    ) -> bool {
        self.handles_event(node, event)
            && self.dispatch_node_event(node, event, screen, button, buttons, mods)
    }

    fn dispatch_node_event(
        &mut self,
        node_id: NodeId,
        event: &str,
        screen: [f32; 2],
        button: i32,
        buttons: i32,
        mods: rune::Mods,
    ) -> bool {
        self.dispatch_node_event_outcome(node_id, event, screen, button, buttons, mods)
            .changed
    }

    fn dispatch_node_event_outcome(
        &mut self,
        node_id: NodeId,
        event: &str,
        screen: [f32; 2],
        button: i32,
        buttons: i32,
        mods: rune::Mods,
    ) -> NodeDispatch {
        // Timers the handler starts must count from now, not from the last sync.
        let ticked = self.sync_timers();
        let world = self.camera.screen_to_world(screen);
        let payload = serde_json::json!({
            "nodeId": node_id.raw(),
            "x": world[0],
            "y": world[1],
            "clientX": screen[0],
            "clientY": screen[1],
            "altKey": mods.alt,
            "ctrlKey": mods.ctrl,
            "metaKey": mods.cmd,
            "shiftKey": mods.shift,
            "button": button,
            "buttons": buttons,
            "pointerId": 1,
        });
        let before = self.engine.scene().revision();
        let result =
            self.engine
                .dispatch_event_outcome(node_id, event, EventPayload::from_json(payload));
        let after = self.engine.scene().revision();
        match result {
            Ok(outcome) => {
                let changed = if after != before {
                    if self.refresh_scene_and_layout() && !self.sticky_error {
                        self.error = None;
                    }
                    true
                } else {
                    ticked
                };
                NodeDispatch {
                    changed,
                    default_prevented: outcome.default_prevented,
                }
            }
            Err(error) => {
                if after != before {
                    self.refresh_scene_and_layout();
                }
                if !self.sticky_error {
                    self.error = Some(format_js_error(error));
                }
                NodeDispatch {
                    changed: true,
                    default_prevented: false,
                }
            }
        }
    }

    fn refresh_hover_after_camera_changed(&mut self) -> bool {
        let at = self.hover_at;
        let target = self.target_at_screen(at);
        let hit = self.hit_test_screen(at);
        let target_changed = self.hover_target != target;
        self.hover_target = target;
        if self.inspect {
            target_changed
        } else {
            self.update_hover(hit, at)
        }
    }

    fn refresh_hover_after_camera(&mut self, tx: &mut Tx) {
        if self.refresh_hover_after_camera_changed() {
            tx.instant();
        }
    }

    fn camera_action_done(&mut self, tx: &mut Tx) {
        self.cancel_zoom_settle(tx);
        if self.marquee.is_some() {
            sync_marquee_after_camera(self);
            tx.instant();
        }
        let had_menu = self.context_menu.take().is_some();
        if self.inspect || had_menu {
            self.refresh_hover_after_camera(tx);
            tx.instant();
        } else if self.pointer_inside && self.marquee.is_none() {
            self.refresh_hover_after_camera(tx);
        }
    }

    fn toggle_inspect(&mut self, tx: &mut Tx) {
        self.inspect = !self.inspect;
        self.context_menu = None;
        if self.inspect {
            if self.update_hover(None, self.hover_at) {
                tx.instant();
            }
            self.hover_target = self.target_at_screen(self.hover_at);
        } else {
            let target = self.target_at_screen(self.hover_at);
            let node = target.as_ref().map(|target| target.node);
            self.hover_target = target;
            if self.update_hover(node, self.hover_at) {
                tx.instant();
            }
        }
        tx.instant();
    }
}

fn app_error_text(error: AppError) -> String {
    match error {
        AppError::Usage(message) => message,
        AppError::Runtime(error) => format!("{error:#}"),
    }
}

fn format_js_error(error: JsError) -> String {
    match error {
        JsError::Js { message, stack } => match stack {
            Some(stack) if !stack.trim().is_empty() => format!("{message}\n{stack}"),
            _ => message,
        },
        other => other.to_string(),
    }
}

fn rune_color(color: solidraw_core::Rgba) -> Color {
    Color::srgba_u8(color.r, color.g, color.b, color.a)
}

/// Rune view: unscaled clipped viewport + live-transformed world layer + canvas-first chrome.
pub fn view(s: &ViewerState, cx: &mut Cx<ViewerState>) -> El {
    let (window_w, window_h) = cx.window_size();
    s.camera.set_viewport([window_w, window_h]);
    let tokens = s.theme.tokens();

    let mut world_children = render_world(s, &s.scene);
    let zoom = s.camera.settled_scale().max(0.01);
    if s.inspect
        && let Some(target) = &s.hover_target
        && let Some(rect) = s.target_world_rect(target)
    {
        world_children.push(
            el().key("inspect-highlight")
                .absolute(rect.x as f32, rect.y as f32)
                .size(rect.w.max(1.0) as f32, rect.h.max(1.0) as f32)
                .radius((4.0 / zoom).min(12.0))
                .fill(rune_color(tokens.selection).alpha(0.05))
                .border(1.5, rune_color(tokens.selection))
                .non_scaling_strokes(true),
        );
    }
    if s.inspect {
        let warning = rune_color(tokens.palette.orange.solid).alpha(0.9);
        for (index, diagnostic) in s.diagnostics.iter().enumerate() {
            if diagnostic.severity != Severity::Warning
                || !matches!(
                    diagnostic.code,
                    DiagnosticCode::OverlappingNodes
                        | DiagnosticCode::ClippedText
                        | DiagnosticCode::FrameOverflow
                )
            {
                continue;
            }
            let Some(rect) = diagnostic.bounds else {
                continue;
            };
            world_children.push(
                el().key(format!("inspect-warning-{index}"))
                    .absolute(rect.x as f32, rect.y as f32)
                    .size(rect.w.max(1.0) as f32, rect.h.max(1.0) as f32)
                    .radius((4.0 / zoom).min(12.0))
                    .border(1.2, warning)
                    .border_dash(5.0, 4.0)
                    .non_scaling_strokes(true),
            );
        }
    }
    for (index, rect) in s.selected_part_world_rects().iter().enumerate() {
        world_children.push(
            el().key(format!("selected-part-{index}"))
                .absolute(rect.x as f32, rect.y as f32)
                .size(rect.w.max(1.0) as f32, rect.h.max(1.0) as f32)
                .radius((4.0 / zoom).min(12.0))
                .border(2.0, rune_color(tokens.selection))
                .non_scaling_strokes(true),
        );
    }

    if let Some(marquee) = &s.marquee {
        let rect = Rect::from_corners(marquee.start_world, marquee.current_world);
        let selection = rune_color(tokens.selection);
        world_children.push(
            el().key("marquee")
                .absolute(rect.x as f32, rect.y as f32)
                .size(rect.w.max(0.0) as f32, rect.h.max(0.0) as f32)
                .radius((2.0 / zoom).min(12.0))
                .fill(selection.alpha(0.16))
                .border(1.0, selection)
                .non_scaling_strokes(true),
        );
    }

    let world = el()
        .key("world")
        .absolute(0.0, 0.0)
        .size(1.0, 1.0)
        .origin(0.0, 0.0)
        .live_offset(&s.camera.live_offset)
        .live_scale(&s.camera.live_scale)
        .instant_changes()
        .children(world_children);

    let grid = build_dot_grid(s, tokens, window_w, window_h);
    let canvas_cursor = if matches!(s.interaction, Interaction::Pan { .. }) {
        Cursor::Grabbing
    } else if s.space_down {
        Cursor::Grab
    } else {
        Cursor::Default
    };
    let viewport = el()
        .key("canvas-viewport")
        .w_full()
        .h_full()
        .clip_soft(0.0)
        .fill(rune_color(tokens.canvas))
        .focusable(true)
        .cursor(canvas_cursor)
        .pointer_buttons([PointerButton::Middle])
        .on_drag(canvas_drag)
        .on_wheel(canvas_wheel)
        .on_magnify(canvas_magnify)
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .on_focus_lost(canvas_focus_lost)
        .on_pointer_move_local(canvas_pointer_move)
        .on_hover_change(canvas_hover_change)
        .on_secondary_press_local(canvas_context_menu)
        .child(grid)
        .child(world);

    let mut root = el()
        .key("viewer-root")
        .w_full()
        .h_full()
        .fill(rune_color(tokens.canvas))
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .key_layer(canvas_key)
        .key_layer_up(canvas_key_up)
        .on_window_focus(canvas_window_focus)
        .child(viewport);

    if let Some(switcher) = build_page_switcher(s, tokens) {
        root = root.child(switcher);
    }
    root = root.child(build_controls(s, tokens, window_h));
    if let Some(label) = build_inspect_label(s, tokens, window_w, window_h) {
        root = root.child(label);
    }

    if let Some(error) = &s.error {
        let red = tokens.palette.red;
        let top = if s.pages.len() > 1 { 58.0 } else { 12.0 };
        root = root.child(
            col()
                .key("error-banner")
                .absolute(12.0, top)
                .w(640.0_f32.min((window_w - 24.0).max(120.0)))
                .px(12.0)
                .py(9.0)
                .gap(2.0)
                .radius(10.0)
                .fill(rune_color(red.soft))
                .border(1.0, rune_color(red.solid))
                .shadow(4.0, 14.0, shadow_color(tokens))
                .on_press(|s: &mut ViewerState, tx: &mut Tx| {
                    if s.context_menu.is_some() {
                        s.context_menu = None;
                        tx.instant();
                    }
                })
                .wheel_passes_below()
                .child(
                    text(format!("Scene error: {error}"))
                        .key("error-text")
                        .wrap()
                        .font(TextStyle::new(12.0, 500.0))
                        .color(rune_color(red.text)),
                ),
        );
    }
    if let Some(menu) = build_context_menu(s, tokens, window_w, window_h) {
        root = root.child(menu);
    }
    if let Some(toast) = build_toast(s, tokens, window_w, window_h) {
        root = root.child(toast);
    }
    root
}

fn shadow_color(tokens: &'static ThemeTokens) -> Color {
    let alpha = if tokens.canvas.r < 64 { 120 } else { 30 };
    Color::srgba_u8(0, 0, 0, alpha)
}

fn grid_levels(scale: f32) -> (f32, f32, f32) {
    let scale = f64::from(scale.max(0.01));
    let raw = f64::from(GRID_TARGET_PX) / scale;
    let world_step = 2.0_f64.powf(raw.log2().floor());
    let fine = (world_step * scale).clamp(16.0, 32.0) as f32;
    let coarse = fine * 2.0;
    let weight = ((fine - 16.0) / 16.0).clamp(0.0, 1.0);
    (fine, coarse, weight)
}

fn grid_tile_pixels(s: &ViewerState, spacing: f32) -> Pixels {
    let rounded = spacing.round().max(4.0) as u32;
    let dim = (rounded + 1) & !1;
    let dim = dim.clamp(4, 64);
    let mut cache = s.grid_tiles.borrow_mut();
    cache
        .entry(dim)
        .or_insert_with(|| {
            let mut rgba = vec![255u8; (dim * dim * 4) as usize];
            let center = dim as f32 * 0.5;
            for y in 0..dim {
                for x in 0..dim {
                    let dx = x as f32 + 0.5 - center;
                    let dy = y as f32 + 0.5 - center;
                    let radius = dx.hypot(dy);
                    let alpha = if radius <= 0.9 {
                        255
                    } else if radius <= 1.55 {
                        74
                    } else if radius <= 2.1 {
                        22
                    } else {
                        0
                    };
                    let index = ((y * dim + x) * 4 + 3) as usize;
                    rgba[index] = alpha;
                }
            }
            Pixels::from_rgba(dim, dim, rgba)
        })
        .clone()
}

fn build_dot_grid(
    s: &ViewerState,
    tokens: &'static ThemeTokens,
    window_w: f32,
    window_h: f32,
) -> El {
    let (fine, coarse, weight) = grid_levels(s.camera.settled_scale());
    s.camera.set_grid_spacing(fine, coarse);
    let base = rune_color(tokens.muted);
    let mut grid = el()
        .key("dot-grid")
        .absolute(0.0, 0.0)
        .size(window_w, window_h);
    if weight > 0.01 {
        let tile = grid_tile_pixels(s, fine);
        grid = grid.child(
            el().key("dot-grid-fine")
                .absolute(-fine, -fine)
                .size(window_w + fine * 2.0, window_h + fine * 2.0)
                .live_offset(&s.camera.live_grid_fine_offset)
                .pixels_tile(&tile, [fine, fine])
                .pixels_tint(base.alpha(0.32 * weight))
                .image_filter(ImageFilter::Nearest),
        );
    }
    let coarse_weight = 1.0 - weight;
    if coarse_weight > 0.01 {
        let tile = grid_tile_pixels(s, coarse);
        grid = grid.child(
            el().key("dot-grid-coarse")
                .absolute(-coarse, -coarse)
                .size(window_w + coarse * 2.0, window_h + coarse * 2.0)
                .live_offset(&s.camera.live_grid_coarse_offset)
                .pixels_tile(&tile, [coarse, coarse])
                .pixels_tint(base.alpha(0.32 * coarse_weight))
                .image_filter(ImageFilter::Nearest),
        );
    }
    grid
}

fn build_inspect_label(
    s: &ViewerState,
    tokens: &'static ThemeTokens,
    window_w: f32,
    window_h: f32,
) -> Option<El> {
    if !s.inspect {
        return None;
    }
    let target = s.hover_target.as_ref()?;
    let label = s.inspect_label_for_target(target)?;
    let rect = s.target_world_rect(target)?;
    let pan = s.camera.pan();
    let [screen_x, screen_y, _, screen_h] = s.camera.world_rect_to_screen(rect);
    let approximate_width =
        (label.chars().count() as f32 * 6.3 + 18.0).clamp(60.0, (window_w - 16.0).max(60.0));
    let left = screen_x.clamp(8.0, (window_w - approximate_width - 8.0).max(8.0));
    let top = if screen_y > 32.0 {
        screen_y - 28.0
    } else {
        (screen_y + screen_h + 6.0).min((window_h - 34.0).max(8.0))
    };
    let layer = el()
        .key("inspect-label-layer")
        .absolute(0.0, 0.0)
        .size(1.0, 1.0)
        .origin(0.0, 0.0)
        .live_offset(&s.camera.live_offset)
        .child(
            row()
                .absolute(left - pan[0], top - pan[1])
                .px(8.0)
                .py(4.0)
                .radius(6.0)
                .fill(rune_color(tokens.surface))
                .border(1.0, rune_color(tokens.border))
                .shadow(3.0, 10.0, shadow_color(tokens))
                .items_center()
                .child(
                    text(label)
                        .key("inspect-label")
                        .font(TextStyle::new(11.5, 500.0))
                        .color(rune_color(tokens.text)),
                ),
        );
    Some(layer)
}

fn hud_button(
    key: impl Into<String>,
    label: impl Into<String>,
    active: bool,
    tokens: &'static ThemeTokens,
) -> El {
    let key = key.into();
    let label = label.into();
    let fill = if active {
        rune_color(tokens.selection).alpha(0.16)
    } else {
        Color::TRANSPARENT
    };
    let border = if active {
        rune_color(tokens.selection).alpha(0.35)
    } else {
        Color::TRANSPARENT
    };
    el().key(key)
        .role("button")
        .label(label.clone())
        .px(8.0)
        .h(26.0)
        .center()
        .radius(7.0)
        .fill(fill)
        .border(1.0, border)
        .hover(rune_color(tokens.grid))
        .focusable(true)
        .keyboard_focus_only()
        .cursor(Cursor::Pointer)
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .child(
            text(label)
                .font(TextStyle::new(12.0, 500.0))
                .color(rune_color(tokens.text)),
        )
}

fn build_page_switcher(s: &ViewerState, tokens: &'static ThemeTokens) -> Option<El> {
    if s.pages.len() <= 1 {
        return None;
    }
    let mut pill = row()
        .key("page-switcher")
        .absolute(12.0, 12.0)
        .padding(4.0)
        .gap(3.0)
        .radius(999.0)
        .fill(rune_color(tokens.surface))
        .border(1.0, rune_color(tokens.border))
        .shadow(4.0, 12.0, shadow_color(tokens))
        .items_center()
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            if s.context_menu.is_some() {
                s.context_menu = None;
                tx.instant();
            }
        })
        .wheel_passes_below();
    for (index, page) in s.pages.iter().enumerate() {
        let label = page.name.clone().unwrap_or_else(|| page.slug.clone());
        let active = index == s.active_page;
        let button = hud_button(format!("page-tab-{index}"), label, active, tokens).on_press(
            move |s: &mut ViewerState, tx: &mut Tx| {
                s.context_menu = None;
                if s.switch_page(index) && s.active_page == index {
                    s.fit_view(tx);
                    tx.instant();
                }
            },
        );
        pill = pill.child(button);
    }
    Some(pill)
}

fn build_controls(s: &ViewerState, tokens: &'static ThemeTokens, window_h: f32) -> El {
    let pill = row()
        .key("viewer-controls")
        .absolute(12.0, (window_h - 48.0).max(12.0))
        .padding(4.0)
        .gap(2.0)
        .radius(999.0)
        .fill(rune_color(tokens.surface))
        .border(1.0, rune_color(tokens.border))
        .shadow(4.0, 12.0, shadow_color(tokens))
        .items_center()
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            if s.context_menu.is_some() {
                s.context_menu = None;
                tx.instant();
            }
        })
        .wheel_passes_below();

    let zoom_out = hud_button("zoom-out", "−", false, tokens)
        .label("Zoom out")
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            s.camera.zoom_by(1.0 / ZOOM_KEY_STEP, tx);
            s.camera_action_done(tx);
        });
    let zoom_indicator = text(format!("{:.0}%", s.camera.settled_scale() * 100.0))
        .key("zoom-indicator")
        .px(5.0)
        .w(44.0)
        .font(TextStyle::new(12.0, 600.0))
        .color(rune_color(tokens.muted))
        .live_text(&s.camera.live_zoom_label);
    let zoom_in = hud_button("zoom-in", "+", false, tokens)
        .label("Zoom in")
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            s.camera.zoom_by(ZOOM_KEY_STEP, tx);
            s.camera_action_done(tx);
        });
    let fit = hud_button("fit-view", "Fit", false, tokens)
        .label("Fit view (⇧1)")
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            s.fit_view(tx);
            s.camera_action_done(tx);
        });
    let theme_label = match s.theme {
        Theme::Light => "Dark",
        Theme::Dark => "Light",
    };
    let theme_button = hud_button("theme-toggle", theme_label, false, tokens)
        .label("Toggle theme")
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            s.context_menu = None;
            s.toggle_theme(tx);
        });
    let inspect_button = hud_button("inspect-toggle", "Inspect", s.inspect, tokens)
        .label("Inspect (I)")
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            s.toggle_inspect(tx);
        });

    pill.child(zoom_out)
        .child(zoom_indicator)
        .child(zoom_in)
        .child(fit)
        .child(theme_button)
        .child(inspect_button)
}

fn context_menu_item(
    key: &'static str,
    label: &'static str,
    shortcut: Option<&'static str>,
    tokens: &'static ThemeTokens,
    action: impl Fn(&mut ViewerState, &mut Tx) + 'static,
) -> El {
    let mut item = row()
        .key(key)
        .role("menuitem")
        .label(label)
        .w_full()
        .h(30.0)
        .px(10.0)
        .gap(8.0)
        .items_center()
        .radius(7.0)
        .hover(rune_color(tokens.grid))
        .focusable(true)
        .keyboard_focus_only()
        .cursor(Cursor::Pointer)
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .on_press(move |s: &mut ViewerState, tx: &mut Tx| {
            action(s, tx);
        })
        .wheel_passes_below()
        .child(
            text(label.to_owned())
                .grow(1.0)
                .font(TextStyle::new(12.0, 500.0))
                .color(rune_color(tokens.text)),
        );
    if let Some(shortcut) = shortcut {
        item = item.child(
            text(shortcut.to_owned())
                .font(TextStyle::new(11.0, 400.0))
                .color(rune_color(tokens.muted)),
        );
    }
    item
}

fn build_context_menu(
    s: &ViewerState,
    tokens: &'static ThemeTokens,
    window_w: f32,
    window_h: f32,
) -> Option<El> {
    let menu = s.context_menu.as_ref()?;
    let node = s.scene.node(menu.target.node)?;
    let width = 228.0;
    let rows = 3 + usize::from(node.public_id().is_some());
    let height = 12.0 + rows as f32 * 32.0;
    let left = menu.at[0].clamp(8.0, (window_w - width - 8.0).max(8.0));
    let top = menu.at[1].clamp(8.0, (window_h - height - 8.0).max(8.0));
    let mut menu_el = col()
        .key("context-menu")
        .role("menu")
        .label("Element reference picker")
        .absolute(left, top)
        .w(width)
        .padding(6.0)
        .gap(2.0)
        .radius(10.0)
        .fill(rune_color(tokens.surface))
        .border(1.0, rune_color(tokens.border))
        .shadow(8.0, 24.0, shadow_color(tokens))
        .on_press(|_: &mut ViewerState| {})
        .wheel_passes_below();

    let copy_ref = context_menu_item(
        "context-copy-reference",
        "Copy reference",
        Some("⌘L"),
        tokens,
        |s, tx| {
            let target = s.context_menu.as_ref().map(|menu| menu.target.clone());
            s.context_menu = None;
            if let Some(target) = target {
                s.copy_target_reference(&target, tx);
            }
            tx.instant();
        },
    );
    let copy_file_line = context_menu_item(
        "context-copy-file-line",
        "Copy file:line",
        None,
        tokens,
        |s, tx| {
            let target = s.context_menu.as_ref().map(|menu| menu.target.clone());
            s.context_menu = None;
            if let Some(target) = target {
                s.copy_target_file_line(&target, tx);
            }
            tx.instant();
        },
    );
    menu_el = menu_el.child(copy_ref).child(copy_file_line);
    if node.public_id().is_some() {
        let copy_selector = context_menu_item(
            "context-copy-selector",
            "Copy selector",
            None,
            tokens,
            |s, tx| {
                let target = s.context_menu.as_ref().map(|menu| menu.target.clone());
                s.context_menu = None;
                if let Some(target) = target {
                    s.copy_target_selector(&target, tx);
                }
                tx.instant();
            },
        );
        menu_el = menu_el.child(copy_selector);
    }
    let zoom = context_menu_item(
        "context-zoom-element",
        "Zoom to element",
        None,
        tokens,
        |s, tx| {
            let target = s.context_menu.as_ref().map(|menu| menu.target.clone());
            s.context_menu = None;
            if let Some(target) = target {
                s.zoom_to_target(&target, tx);
            }
            tx.instant();
        },
    );
    Some(menu_el.child(zoom))
}

fn build_toast(
    s: &ViewerState,
    tokens: &'static ThemeTokens,
    window_w: f32,
    window_h: f32,
) -> Option<El> {
    let toast = s.toast.as_ref()?;
    let width = (toast.message.chars().count() as f32 * 6.4 + 26.0)
        .clamp(96.0, (window_w - 24.0).max(96.0));
    let left = ((window_w - width) * 0.5).max(12.0);
    let top = (window_h - 54.0).max(12.0);
    Some(
        row()
            .key("copy-toast")
            .absolute(left, top)
            .h(32.0)
            .px(12.0)
            .gap(6.0)
            .radius(999.0)
            .fill(rune_color(tokens.surface))
            .border(1.0, rune_color(tokens.border))
            .shadow(4.0, 12.0, shadow_color(tokens))
            .items_center()
            .wheel_passes_below()
            .child(
                text(toast.message.clone())
                    .key("copy-toast-text")
                    .font(TextStyle::new(12.0, 500.0))
                    .color(rune_color(tokens.text)),
            ),
    )
}

fn sync_marquee_after_camera(s: &mut ViewerState) {
    let world = s.camera.point_at_screen(s.hover_at);
    if let Some(marquee) = &mut s.marquee {
        marquee.current_world = world;
    }
    if let Interaction::Marquee { current_world, .. } = &mut s.interaction {
        *current_world = world;
    }
}

fn finish_camera_wheel(
    s: &mut ViewerState,
    change: CameraChange,
    anchor: [f32; 2],
    had_menu: bool,
    marquee: bool,
    live: bool,
    tx: &mut Tx,
) {
    let live_zoom = matches!(change, CameraChange::ZoomLive(_));
    if marquee && !live_zoom {
        sync_marquee_after_camera(s);
    }
    let mut commit = had_menu || s.inspect || (marquee && !live_zoom);
    match change {
        CameraChange::ZoomCommit(changed) => {
            commit |= changed;
            commit |= s.finish_zoom_settle(tx);
        }
        CameraChange::ZoomLive(_) => s.arm_zoom_settle(tx),
        CameraChange::Pan(_) => {}
    }
    let anchor_matches_hover = live_zoom && anchor == s.hover_at;
    if had_menu
        || s.inspect
        || (change.changed() && s.pointer_inside && !marquee && !anchor_matches_hover)
    {
        commit |= s.refresh_hover_after_camera_changed();
    }
    if commit || !live {
        tx.instant();
    } else {
        tx.live_only();
    }
}

fn canvas_wheel(s: &mut ViewerState, event: WheelEvent, tx: &mut Tx) -> bool {
    let had_menu = s.context_menu.take().is_some();
    let marquee = s.marquee.is_some();
    let live = !s.inspect && !had_menu;
    let change = s.camera.wheel_change(event, live);
    finish_camera_wheel(
        s,
        change,
        [event.x, event.y],
        had_menu,
        marquee,
        live,
        tx,
    );
    true
}

fn canvas_magnify(s: &mut ViewerState, event: MagnifyEvent, tx: &mut Tx) -> bool {
    let had_menu = s.context_menu.take().is_some();
    let marquee = s.marquee.is_some();
    let live = !s.inspect && !had_menu;
    let change = s.camera.magnify_change(event, live);
    finish_camera_wheel(
        s,
        change,
        [event.x, event.y],
        had_menu,
        marquee,
        live,
        tx,
    );
    true
}

fn clear_space_down(s: &mut ViewerState, tx: &mut Tx) {
    if s.space_down {
        s.space_down = false;
        tx.instant();
    }
}

fn canvas_focus_lost(s: &mut ViewerState, tx: &mut Tx) {
    clear_space_down(s, tx);
}

fn canvas_window_focus(s: &mut ViewerState, focused: bool, tx: &mut Tx) {
    if !focused {
        clear_space_down(s, tx);
    }
}

fn is_space(event: &KeyEvent) -> bool {
    matches!(&event.key, Key::Text(text) if text == " ")
}

fn is_unmodified(event: &KeyEvent) -> bool {
    !event.mods.alt && !event.mods.ctrl && !event.mods.logo && !event.mods.cmd
}

fn is_reference_shortcut(event: &KeyEvent) -> bool {
    match &event.key {
        Key::Command('l') | Key::Command('L') => true,
        Key::Text(text) => {
            text.eq_ignore_ascii_case("l") && (event.mods.cmd || event.mods.ctrl || event.mods.logo)
        }
        _ => false,
    }
}

fn zoom_in(s: &mut ViewerState, tx: &mut Tx) {
    s.camera.zoom_by(ZOOM_KEY_STEP, tx);
    s.camera_action_done(tx);
}

fn zoom_out(s: &mut ViewerState, tx: &mut Tx) {
    s.camera.zoom_by(1.0 / ZOOM_KEY_STEP, tx);
    s.camera_action_done(tx);
}

fn canvas_key(s: &mut ViewerState, event: &KeyEvent, tx: &mut Tx) -> bool {
    if is_space(event) {
        if is_unmodified(event) {
            if !s.space_down {
                s.space_down = true;
                tx.instant();
            }
            return true;
        }
        return false;
    }
    if is_reference_shortcut(event) {
        if !tx.key_repeat() {
            s.copy_selected_or_hovered(tx);
        }
        return true;
    }
    if event.key == Key::Escape {
        if s.context_menu.is_some() {
            s.context_menu = None;
            tx.instant();
            return true;
        }
        if s.inspect {
            s.toggle_inspect(tx);
            return true;
        }
        return false;
    }
    if event.mods.alt {
        return false;
    }
    let command = event.mods.cmd || event.mods.ctrl;
    match &event.key {
        Key::Command(c) => match *c {
            '0' => {
                s.zoom_to_actual_size(tx);
                s.camera_action_done(tx);
                return true;
            }
            '+' | '=' => {
                zoom_in(s, tx);
                return true;
            }
            '-' | '_' => {
                zoom_out(s, tx);
                return true;
            }
            _ => {}
        },
        Key::Text(text) => {
            if command {
                match text.as_str() {
                    "0" | ")" => {
                        s.zoom_to_actual_size(tx);
                        s.camera_action_done(tx);
                        return true;
                    }
                    "+" | "=" => {
                        zoom_in(s, tx);
                        return true;
                    }
                    "-" | "_" => {
                        zoom_out(s, tx);
                        return true;
                    }
                    _ => {}
                }
            } else if !event.mods.logo {
                if event.mods.shift {
                    let shifted_digit = if let Some(base) = tx.key_base() {
                        matches!(base, '0' | '1' | '2').then_some(base)
                    } else {
                        match text.as_str() {
                            "1" | "!" => Some('1'),
                            "0" | ")" => Some('0'),
                            "2" | "@" => Some('2'),
                            _ => None,
                        }
                    };
                    match shifted_digit {
                        Some('1') => {
                            s.fit_view(tx);
                            s.camera_action_done(tx);
                            return true;
                        }
                        Some('0') => {
                            s.zoom_to_actual_size(tx);
                            s.camera_action_done(tx);
                            return true;
                        }
                        Some('2') => {
                            if s.zoom_to_selection(tx) {
                                s.camera_action_done(tx);
                            }
                            return true;
                        }
                        _ => {}
                    }
                }
                match text.as_str() {
                    "+" | "=" => {
                        zoom_in(s, tx);
                        return true;
                    }
                    "-" | "_" => {
                        zoom_out(s, tx);
                        return true;
                    }
                    "i" | "I" if !tx.key_repeat() => {
                        s.toggle_inspect(tx);
                        return true;
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    false
}

fn canvas_key_up(s: &mut ViewerState, event: &KeyEvent, tx: &mut Tx) -> bool {
    if is_space(event) {
        clear_space_down(s, tx);
        return true;
    }
    false
}

fn canvas_pointer_move(s: &mut ViewerState, event: PointerEvent, tx: &mut Tx) {
    let at = [event.window_x, event.window_y];
    s.pointer_inside = true;
    if event.pressing {
        s.hover_at = at;
        return;
    }
    let target = s.target_at_screen(at);
    let hit = s.hit_test_screen(at);
    s.hover_at = at;
    let hover_target_changed = s.hover_target != target;
    s.hover_target = target;
    if s.inspect {
        if hover_target_changed {
            tx.instant();
        }
        return;
    }
    if s.update_hover(hit, at) {
        tx.instant();
    }
    if let Some(target) = hit {
        let changed = s.dispatch_node_event(target, "pointermove", at, 0, 0, rune::Mods::NONE);
        if changed {
            tx.instant();
        }
    }
}

/// Leaving the canvas ends the hover: no pointer move reports it.
fn canvas_hover_change(s: &mut ViewerState, inside: bool, tx: &mut Tx) {
    s.pointer_inside = inside;
    if inside {
        return;
    }
    let had_target = s.hover_target.take().is_some();
    let hover_changed = if s.inspect {
        false
    } else {
        s.update_hover(None, s.hover_at)
    };
    if hover_changed || (s.inspect && had_target) {
        tx.instant();
    }
}

fn canvas_context_menu(s: &mut ViewerState, event: PointerEvent, tx: &mut Tx) {
    let at = [event.window_x, event.window_y];
    s.context_menu = None;
    let Some(raw_hit) = s.hit_test_screen(at) else {
        tx.instant();
        return;
    };
    if s.handles_event(raw_hit, "contextmenu") {
        let outcome = s.dispatch_node_event_outcome(raw_hit, "contextmenu", at, 2, 0, tx.mods());
        if outcome.default_prevented {
            tx.instant();
            return;
        }
    }
    let Some(target) = s.target_at_screen(at) else {
        tx.instant();
        return;
    };
    s.context_menu = Some(ContextMenu { at, target });
    tx.instant();
}

fn canvas_drag(s: &mut ViewerState, drag: &mut Drag, tx: &mut Tx) {
    let at = [drag.window[0], drag.window[1]];
    let mods = drag.press_mods();
    match drag.phase {
        Phase::Down => {
            tx.focus("canvas-viewport", false);
            let button = tx.button();
            let pan_gesture = button == PointerButton::Middle
                || (button == PointerButton::Primary && s.space_down);
            if s.context_menu.is_some() {
                if button == PointerButton::Primary && !pan_gesture {
                    s.context_menu = None;
                    tx.instant();
                    return;
                }
                s.context_menu = None;
                tx.instant();
            }
            if pan_gesture {
                s.interaction = Interaction::Pan {
                    before: s.camera.pan(),
                    last: at,
                    moved: false,
                    live_only: !s.inspect,
                };
                tx.instant();
                return;
            }
            if button != PointerButton::Primary {
                return;
            }
            if let Some(raw_hit) = s.hit_test_screen(at) {
                let target = s.target_at_screen(at);
                let interactive = s.is_interactive(raw_hit);
                if let Some(target) = target.as_ref()
                    && (s.inspect || !interactive)
                    && s.select_target_ref(target, mods.shift)
                {
                    tx.instant();
                }
                let silent = s.inspect;
                if !silent {
                    let changed = s.dispatch_node_event(raw_hit, "pointerdown", at, 0, 1, mods);
                    if changed {
                        tx.instant();
                    }
                }
                s.interaction = Interaction::Node {
                    target: raw_hit,
                    start: at,
                    moved: false,
                    silent,
                };
            } else {
                let world = s.camera.point_at_screen(at);
                s.marquee = Some(Marquee {
                    start_world: world,
                    current_world: world,
                });
                s.interaction = Interaction::Marquee {
                    start: at,
                    start_world: world,
                    current_world: world,
                    moved: false,
                    additive: mods.shift,
                    clicks: drag.clicks,
                };
                tx.instant();
            }
        }
        Phase::Move => {
            let mut interaction = std::mem::replace(&mut s.interaction, Interaction::Idle);
            match &mut interaction {
                Interaction::Pan {
                    last,
                    moved,
                    live_only,
                    ..
                } => {
                    let delta = [at[0] - last[0], at[1] - last[1]];
                    *last = at;
                    if delta != [0.0, 0.0] {
                        s.hover_at = at;
                        s.camera.pan_by(delta, tx, *live_only);
                        if s.inspect {
                            s.refresh_hover_after_camera(tx);
                        }
                        *moved = true;
                    }
                }
                Interaction::Node {
                    target,
                    start,
                    moved,
                    silent,
                } => {
                    if !*silent {
                        let target = *target;
                        let started =
                            !*moved && (at[0] - start[0]).hypot(at[1] - start[1]) > DRAG_SLOP_PX;
                        if started {
                            *moved = true;
                            if s.dispatch_if_handled(target, "dragstart", *start, 0, 1, mods) {
                                tx.instant();
                            }
                        }
                        let changed = s.dispatch_node_event(target, "pointermove", at, 0, 1, mods);
                        if changed {
                            tx.instant();
                        }
                        if *moved && s.dispatch_if_handled(target, "drag", at, 0, 1, mods) {
                            tx.instant();
                        }
                    }
                }
                Interaction::Marquee {
                    start,
                    current_world,
                    moved,
                    ..
                } => {
                    let world = s.camera.point_at_screen(at);
                    *current_world = world;
                    if (at[0] - start[0]).hypot(at[1] - start[1]) > 3.0 {
                        *moved = true;
                    }
                    if let Some(marquee) = &mut s.marquee {
                        marquee.current_world = world;
                    }
                    tx.instant();
                }
                Interaction::Idle => {}
            }
            s.interaction = interaction;
        }
        Phase::Up => {
            let interaction = std::mem::replace(&mut s.interaction, Interaction::Idle);
            match interaction {
                Interaction::Pan { before, moved, .. } => {
                    if drag.cancelled() {
                        let current = s.camera.pan();
                        s.camera.pan_by(
                            [before[0] - current[0], before[1] - current[1]],
                            tx,
                            false,
                        );
                    } else if !moved && drag.clicks == 2 {
                        s.fit_view(tx);
                    }
                    tx.instant();
                }
                Interaction::Node {
                    target,
                    moved,
                    silent,
                    ..
                } => {
                    if silent {
                        return;
                    }
                    let released = if drag.cancelled() {
                        "pointercancel"
                    } else {
                        "pointerup"
                    };
                    let changed = s.dispatch_node_event(target, released, at, 0, 0, mods);
                    if changed {
                        tx.instant();
                    }
                    if moved && s.dispatch_if_handled(target, "dragend", at, 0, 0, mods) {
                        tx.instant();
                    }
                    if !drag.cancelled() && !moved {
                        let changed = s.dispatch_node_event(target, "click", at, 0, 0, mods);
                        if changed {
                            tx.instant();
                        }
                        if drag.clicks == 2
                            && s.dispatch_if_handled(target, "dblclick", at, 0, 0, mods)
                        {
                            tx.instant();
                        }
                    }
                }
                Interaction::Marquee {
                    start_world,
                    moved,
                    additive,
                    clicks,
                    ..
                } => {
                    let end_world = s.camera.point_at_screen(at);
                    let moved = moved || drag.dx.abs() > 3.0 || drag.dy.abs() > 3.0;
                    if drag.cancelled() {
                        // leave selection as it was
                    } else if moved {
                        let rect = Rect::from_corners(start_world, end_world);
                        let hits = marquee_hit(&s.scene, &s.layout, rect);
                        if !additive {
                            s.clear_selection();
                        }
                        s.selection_nodes.extend(hits);
                        s.sync_selection_locs();
                    } else if clicks == 2 {
                        s.fit_view(tx);
                    } else if !additive {
                        s.clear_selection();
                    }
                    s.marquee = None;
                    tx.instant();
                }
                Interaction::Idle => {}
            }
        }
    }
}

// Keep constants exported for tests / documentation.
#[allow(dead_code)]
const _HIT_TOLERANCE: f64 = ARROW_HIT_TOLERANCE_PX;
#[allow(dead_code)]
const _FIT_PADDING: f32 = FIT_PADDING;

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicU64, Ordering},
        },
        thread,
        time::{Duration, Instant},
    };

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

    struct TempProject {
        root: PathBuf,
    }

    impl TempProject {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "solidraw-viewer-unit-{name}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            fs::write(
                root.join("package.json"),
                r#"{"name":"viewer-unit","private":true,"type":"module"}"#,
            )
            .unwrap();
            let vendor = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../solidraw-js/tests/fixtures/vendor");
            copy_dir(&vendor, &root.join("node_modules"));
            Self { root }
        }

        fn write(&self, relative: &str, contents: &str) -> PathBuf {
            let path = self.root.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, contents).unwrap();
            path
        }
    }

    impl Drop for TempProject {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn wait_for_reload(state: &mut ViewerState, limit: Duration) -> usize {
        let deadline = Instant::now() + limit;
        let mut reloads = 0;
        while Instant::now() < deadline && reloads == 0 {
            thread::sleep(Duration::from_millis(5));
            let mut tx = Tx::default();
            if poll(state, 0.0, &mut tx) {
                reloads += 1;
            }
        }
        reloads
    }

    #[test]
    fn watcher_poll_reloads_one_edit_once_and_reads_do_not_loop() {
        let project = TempProject::new("poll");
        let scene_one = "export default function Scene() { return <row id=\"r\"><text id=\"t\">One</text></row>; }";
        let scene_two = "export default function Scene() { return <row id=\"r\"><text id=\"t\">Two</text></row>; }";
        let entry = project.write("scene.tsx", scene_one);
        let mut state = ViewerState::from_path(&entry, None).expect("viewer state");
        assert_eq!(state.error(), None);
        let waker: Waker = Arc::new(|| {});
        setup(&mut state, waker);

        project.write("scene.tsx", scene_two);
        assert_eq!(
            wait_for_reload(&mut state, Duration::from_secs(3)),
            1,
            "one save should produce one polled reload"
        );
        {
            let scene = state.scene();
            let id = scene.node_by_id("t").expect("text node");
            assert_eq!(scene.text_content(id), "Two");
        }

        // Reading the file triggers notify Access events on Linux; they must not reload.
        let _ = fs::read_to_string(&entry).unwrap();
        let mut extra = 0;
        for _ in 0..20 {
            thread::sleep(Duration::from_millis(10));
            let mut tx = Tx::default();
            if poll(&mut state, 0.0, &mut tx) {
                extra += 1;
            }
        }
        assert_eq!(
            extra, 0,
            "file reads/self reloads must not start a reload loop"
        );
    }

    #[test]
    fn watcher_recovers_from_a_broken_import_fixed_on_disk() {
        let project = TempProject::new("broken-import");
        let entry = project.write(
            "scene.tsx",
            r#"
import { Card } from "./lib/Card";
export default function Scene() { return <row id="r"><Card /></row>; }
"#,
        );
        let card = project.write("lib/Card.tsx", "export function Card( {");
        let mut state = ViewerState::from_path(&entry, None).expect("viewer state");
        assert!(
            state.error().is_some(),
            "broken import should show an error banner"
        );
        let waker: Waker = Arc::new(|| {});
        setup(&mut state, waker);

        project.write(
            "lib/Card.tsx",
            r#"export function Card() { return <text id="card-label">Card ok</text>; }"#,
        );
        assert_eq!(
            wait_for_reload(&mut state, Duration::from_secs(3)),
            1,
            "fixing the broken imported file should trigger a reload"
        );
        assert_eq!(
            state.error(),
            None,
            "error banner should clear after recovery"
        );
        let _ = card;
        {
            let scene = state.scene();
            let id = scene.node_by_id("card-label").expect("card text");
            assert_eq!(scene.text_content(id), "Card ok");
        }
    }

    #[test]
    fn scene_timers_fire_in_real_time_and_count_from_the_event() {
        let project = TempProject::new("timers");
        let entry = project.write(
            "scene.tsx",
            r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [done, setDone] = createSignal("no");
  return <box id="b" w={80} h={40} onClick={() => setTimeout(() => setDone("yes"), 150)}>{done()}</box>;
}
"#,
        );
        let mut state = ViewerState::from_path(&entry, None).expect("viewer state");
        let text = |state: &ViewerState| {
            let node = state.node_by_public_id("b").unwrap();
            state.scene().text_content(node)
        };
        // Idle time before the click must not count towards its timer.
        thread::sleep(Duration::from_millis(200));
        let node = state.node_by_public_id("b").unwrap();
        state.dispatch_node_event(node, "click", [0.0, 0.0], 0, 0, rune::Mods::NONE);
        assert!(!poll(&mut state, 0.0, &mut Tx::default()));
        assert_eq!(text(&state), "no");
        thread::sleep(Duration::from_millis(200));
        assert!(poll(&mut state, 0.0, &mut Tx::default()));
        assert_eq!(text(&state), "yes");
        assert_eq!(state.engine.next_timer_delay(), None);
    }

    #[test]
    fn timers_fire_while_a_gesture_is_in_progress() {
        let project = TempProject::new("timers-gesture");
        let entry = project.write(
            "scene.tsx",
            r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [done, setDone] = createSignal("no");
  return <box id="b" w={80} h={40} onClick={() => setTimeout(() => setDone("yes"), 20)}>{done()}</box>;
}
"#,
        );
        let mut state = ViewerState::from_path(&entry, None).expect("viewer state");
        let node = state.node_by_public_id("b").unwrap();
        state.interaction = Interaction::Node {
            target: node,
            start: [0.0, 0.0],
            moved: false,
            silent: false,
        };
        state.dispatch_node_event(node, "click", [0.0, 0.0], 0, 0, rune::Mods::NONE);
        thread::sleep(Duration::from_millis(80));
        assert!(poll(&mut state, 0.0, &mut Tx::default()));
        let text = {
            let scene = state.scene();
            let node = scene.node_by_id("b").expect("box b");
            scene.text_content(node)
        };
        assert_eq!(text, "yes");
    }
}
