//! `solidraw open`: an infinite-canvas Rune desktop viewer over SoliDraw v2 scenes.

mod camera;
mod hit;
mod render;
mod turn;
mod watch;

use std::{
    cell::RefCell,
    collections::{BTreeSet, HashMap},
    path::Path,
    time::{Duration, Instant},
};

use rune::{
    AppSpec, Color, Cursor, Cx, Drag, El, Key, KeyEvent, MagnifyEvent, Phase, PointerButton,
    PointerEvent, TextStyle, Tx, WakeKey, Waker, WheelEvent, col, el, row, text,
};
use solidraw_core::{
    ElementKind, NodeId, Point, PropName, PropValue, Rect, SceneGraph, SourceLoc, Theme,
    ThemeTokens,
};
use solidraw_export::MermaidPart;
use solidraw_js::{EventPayload, JsError, QuickJsEngine};
use solidraw_layout::{LayoutEngine, LayoutResult, Turn};

use crate::{
    cli::OpenArgs,
    error::{AppError, AppResult},
    project::{Page, Target, resolve_page, resolve_target},
};

use camera::FIT_PADDING;
pub use camera::ViewerCamera;
use hit::{ARROW_HIT_TOLERANCE_PX, hit_test_world, marquee_hit};
use render::{AssetCache, MermaidCache, arrow_tolerance_world, render_world};
use turn::drawn_bounds;
use watch::{FileWatch, discover_watched_files};

const DEFAULT_VIEWPORT: [f32; 2] = [1280.0, 800.0];
const ZOOM_KEY_STEP: f32 = std::f32::consts::SQRT_2;
const TIMER_WAKE: WakeKey = WakeKey::new(1);
const DRAG_SLOP_PX: f32 = 3.0;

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
    selection: BTreeSet<SourceLoc>,
    marquee: Option<Marquee>,
    error: Option<String>,
    assets: AssetCache,
    mermaid: RefCell<MermaidCache>,
    watch: Option<FileWatch>,
    interaction: Interaction,
    space_down: bool,
    hovered: Option<NodeId>,
    /// Where the pointer last was over the canvas.
    hover_at: [f32; 2],
    console_logs: Vec<String>,
    reported_errors: Vec<String>,
    /// When the scene's timer clock was last brought up to real time.
    timers_synced: Instant,
}

struct Marquee {
    start_world: Point,
    current_world: Point,
}

#[derive(Default)]
enum Interaction {
    #[default]
    Idle,
    Pan {
        before: [f32; 2],
        last: [f32; 2],
        moved: bool,
    },
    Node {
        target: NodeId,
        start: [f32; 2],
        moved: bool,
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

fn poll(s: &mut ViewerState, _time: f64, tx: &mut Tx) -> bool {
    let reloaded = poll_files(s, tx);
    let ticked = poll_timers(s, tx);
    reloaded || ticked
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
            selection: BTreeSet::new(),
            marquee: None,
            error: None,
            assets: RefCell::new(HashMap::new()),
            mermaid: RefCell::new(MermaidCache::new()),
            watch: None,
            interaction: Interaction::Idle,
            space_down: false,
            hovered: None,
            hover_at: [0.0, 0.0],
            console_logs: Vec::new(),
            reported_errors: Vec::new(),
            timers_synced: Instant::now(),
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
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                    self.mermaid.borrow_mut().clear();
                    let mut tx = Tx::default();
                    self.camera
                        .fit_rect(drawn_bounds(&self.scene, &self.layout), &mut tx);
                }
            }
            Err(error) => {
                self.error = Some(format_js_error(error));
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
        // Reloading keeps node ids but moves source spans, which the selection is made of.
        let selected = self.selected_node_ids();
        let result = self.engine.reload_scene(&page.entry);
        match result {
            Ok(_ops) => {
                self.timers_synced = Instant::now();
                if self.refresh_scene_and_layout() {
                    self.error = None;
                    self.selection = selected
                        .iter()
                        .filter_map(|id| Some(self.scene.node(*id)?.source()?.loc.clone()))
                        .collect();
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                    self.mermaid.borrow_mut().clear();
                }
                // Refresh even after a failed reload so newly added broken imports in other
                // directories become watched and can recover.
                self.refresh_watch();
                true
            }
            Err(error) => {
                self.error = Some(format_js_error(error));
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
                if self.refresh_scene_and_layout() {
                    self.active_page = index;
                    self.error = None;
                    self.selection.clear();
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                    self.mermaid.borrow_mut().clear();
                }
                self.refresh_watch();
                true
            }
            Err(error) => {
                self.error = Some(format_js_error(error));
                self.refresh_watch();
                true
            }
        }
    }

    fn fit_view(&mut self, tx: &mut Tx) -> bool {
        self.camera
            .fit_rect(drawn_bounds(&self.scene, &self.layout), tx)
    }

    fn toggle_theme(&mut self, tx: &mut Tx) {
        self.theme = match self.theme {
            Theme::Light => Theme::Dark,
            Theme::Dark => Theme::Light,
        };
        self.assets.borrow_mut().clear();
        tx.instant();
    }

    fn select_target(&mut self, id: NodeId, additive: bool) -> bool {
        let source = self
            .scene
            .node(id)
            .and_then(|node| node.source().map(|source| source.loc.clone()));
        let Some(source) = source else {
            return false;
        };
        if additive {
            if self.selection.contains(&source) {
                self.selection.remove(&source);
            } else {
                self.selection.insert(source);
            }
        } else {
            self.selection.clear();
            self.selection.insert(source);
        }
        true
    }

    fn selected_node_ids(&self) -> Vec<NodeId> {
        self.scene
            .nodes()
            .filter(|node| {
                node.source()
                    .is_some_and(|source| self.selection.contains(&source.loc))
            })
            .map(|node| node.id())
            .collect()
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
                self.error = Some(format_js_error(error));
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
        let result = self
            .engine
            .dispatch_event(node_id, event, EventPayload::from_json(payload));
        let after = self.engine.scene().revision();
        match result {
            Ok(()) => {
                if after != before {
                    if self.refresh_scene_and_layout() {
                        self.error = None;
                    }
                    true
                } else {
                    ticked
                }
            }
            Err(error) => {
                if after != before {
                    self.refresh_scene_and_layout();
                }
                self.error = Some(format_js_error(error));
                true
            }
        }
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

/// Rune view: unscaled clipped viewport + live-transformed world layer + canvas-first HUD.
pub fn view(s: &ViewerState, cx: &mut Cx<ViewerState>) -> El {
    let (window_w, window_h) = cx.window_size();
    s.camera.set_viewport([window_w, window_h]);
    let tokens = s.theme.tokens();

    let world_children = render_world(s, &s.scene);

    let world = el()
        .key("world")
        .absolute(0.0, 0.0)
        .size(1.0, 1.0)
        .origin(0.0, 0.0)
        .live_offset(&s.camera.live_offset)
        .live_scale(&s.camera.live_scale)
        .instant_changes()
        .children(world_children);

    let mut viewport = el()
        .key("canvas-viewport")
        .w_full()
        .h_full()
        .clip_soft(0.0)
        .fill(rune_color(tokens.canvas))
        .focusable(true)
        .pointer_buttons([PointerButton::Middle])
        .on_drag(canvas_drag)
        .on_wheel(canvas_wheel)
        .on_magnify(canvas_magnify)
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .on_pointer_move_local(canvas_pointer_move)
        .on_hover_change(canvas_hover_change)
        .on_secondary_press_local(canvas_context_menu)
        .child(world);

    if let Some(marquee) = &s.marquee {
        let rect = Rect::from_corners(marquee.start_world, marquee.current_world);
        let screen = s.camera.world_rect_to_screen(rect);
        let selection = rune_color(tokens.selection);
        // The marquee is in viewport (screen) space: keep it outside the scaled world layer.
        viewport = viewport.child(
            el().key("marquee")
                .absolute(screen[0], screen[1])
                .size(screen[2].max(0.0), screen[3].max(0.0))
                .radius(2.0)
                .fill(selection.alpha(0.16))
                .border(1.0, selection),
        );
    }

    let mut root = el()
        .key("viewer-root")
        .w_full()
        .h_full()
        .fill(rune_color(tokens.canvas))
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .child(viewport)
        .child(build_hud(s, tokens));

    if let Some(error) = &s.error {
        let red = tokens.palette.red;
        root = root.child(
            col()
                .key("error-banner")
                .absolute(12.0, 58.0)
                .w(640.0)
                .px(10.0)
                .py(8.0)
                .gap(2.0)
                .radius(6.0)
                .fill(rune_color(red.soft))
                .border(1.0, rune_color(red.solid))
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
    root
}

fn hud_button(key: String, label: String, active: bool, tokens: &'static ThemeTokens) -> El {
    let fill = if active {
        rune_color(tokens.selection).alpha(0.16)
    } else {
        rune_color(tokens.surface)
    };
    el().key(key)
        .role("button")
        .label(label.clone())
        .px(8.0)
        .h(26.0)
        .center()
        .radius(5.0)
        .fill(fill)
        .border(1.0, rune_color(tokens.border))
        .focusable(true)
        .cursor(Cursor::Pointer)
        .on_key(canvas_key)
        .on_key_up(canvas_key_up)
        .child(
            text(label)
                .font(TextStyle::new(12.0, 500.0))
                .color(rune_color(tokens.text)),
        )
}

fn build_hud(s: &ViewerState, tokens: &'static ThemeTokens) -> El {
    let mut hud = row()
        .key("hud")
        .absolute(12.0, 12.0)
        .padding(6.0)
        .gap(6.0)
        .radius(8.0)
        .fill(rune_color(tokens.surface))
        .border(1.0, rune_color(tokens.border))
        .items_center()
        .wheel_passes_below();

    if s.pages.len() > 1 {
        for (index, page) in s.pages.iter().enumerate() {
            let label = page.name.clone().unwrap_or_else(|| page.slug.clone());
            let active = index == s.active_page;
            let button = hud_button(format!("page-tab-{index}"), label, active, tokens).on_press(
                move |s: &mut ViewerState, tx: &mut Tx| {
                    if s.switch_page(index) && s.active_page == index {
                        s.fit_view(tx);
                        tx.instant();
                    }
                },
            );
            hud = hud.child(button);
        }
    }

    let fit = hud_button("fit-view".to_owned(), "Fit".to_owned(), false, tokens)
        .label("Fit view")
        .on_press(|s: &mut ViewerState, tx: &mut Tx| {
            s.fit_view(tx);
        });
    hud = hud.child(fit);

    hud = hud.child(
        text(format!("{:.0}%", s.camera.scale() * 100.0))
            .key("zoom-indicator")
            .px(6.0)
            .font(TextStyle::new(12.0, 500.0))
            .color(rune_color(tokens.muted)),
    );

    let theme_label = match s.theme {
        Theme::Light => "Dark",
        Theme::Dark => "Light",
    };
    let theme_button = hud_button(
        "theme-toggle".to_owned(),
        theme_label.to_owned(),
        false,
        tokens,
    )
    .label("Toggle theme")
    .on_press(|s: &mut ViewerState, tx: &mut Tx| s.toggle_theme(tx));
    hud.child(theme_button)
}

fn canvas_wheel(s: &mut ViewerState, event: WheelEvent, tx: &mut Tx) -> bool {
    s.camera.handle_wheel(event, tx)
}

fn canvas_magnify(s: &mut ViewerState, event: MagnifyEvent, tx: &mut Tx) -> bool {
    s.camera.handle_magnify(event, tx)
}

fn is_space(event: &KeyEvent) -> bool {
    matches!(&event.key, Key::Text(text) if text == " ")
}

fn canvas_key(s: &mut ViewerState, event: &KeyEvent, tx: &mut Tx) -> bool {
    if is_space(event) {
        s.space_down = true;
        return true;
    }
    let plain = !event.mods.alt && !event.mods.ctrl && !event.mods.logo && !event.mods.cmd;
    if plain {
        match &event.key {
            Key::Text(value) if !event.mods.cmd => match value.as_str() {
                "0" | "1" => {
                    s.fit_view(tx);
                    return true;
                }
                "+" | "=" => {
                    s.camera.zoom_by(ZOOM_KEY_STEP, tx);
                    return true;
                }
                "-" | "_" => {
                    s.camera.zoom_by(1.0 / ZOOM_KEY_STEP, tx);
                    return true;
                }
                _ => {}
            },
            Key::Command('0') | Key::Command('1') => {
                s.fit_view(tx);
                return true;
            }
            Key::Command('=') | Key::Command('+') => {
                s.camera.zoom_by(ZOOM_KEY_STEP, tx);
                return true;
            }
            Key::Command('-') => {
                s.camera.zoom_by(1.0 / ZOOM_KEY_STEP, tx);
                return true;
            }
            _ => {}
        }
    }
    false
}

fn canvas_key_up(s: &mut ViewerState, event: &KeyEvent, _tx: &mut Tx) -> bool {
    if is_space(event) {
        s.space_down = false;
        return true;
    }
    false
}

fn canvas_pointer_move(s: &mut ViewerState, event: PointerEvent, tx: &mut Tx) {
    if event.pressing {
        return;
    }
    let at = [event.window_x, event.window_y];
    let hit = s.hit_test_screen(at);
    s.hover_at = at;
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
    if !inside && s.update_hover(None, s.hover_at) {
        tx.instant();
    }
}

fn canvas_context_menu(s: &mut ViewerState, event: PointerEvent, tx: &mut Tx) {
    let at = [event.window_x, event.window_y];
    if let Some(target) = s.hit_test_screen(at)
        && s.dispatch_if_handled(target, "contextmenu", at, 2, 0, tx.mods())
    {
        tx.instant();
    }
}

fn canvas_drag(s: &mut ViewerState, drag: &mut Drag, tx: &mut Tx) {
    let at = [drag.window[0], drag.window[1]];
    let mods = drag.press_mods();
    match drag.phase {
        Phase::Down => {
            tx.focus("canvas-viewport", false);
            let button = tx.button();
            if button == PointerButton::Middle || (button == PointerButton::Primary && s.space_down)
            {
                s.interaction = Interaction::Pan {
                    before: s.camera.pan(),
                    last: at,
                    moved: false,
                };
                return;
            }
            if button != PointerButton::Primary {
                return;
            }
            if let Some(target) = s.hit_test_screen(at) {
                if s.select_target(target, mods.shift) {
                    tx.instant();
                }
                let changed = s.dispatch_node_event(target, "pointerdown", at, 0, 1, mods);
                if changed {
                    tx.instant();
                }
                s.interaction = Interaction::Node {
                    target,
                    start: at,
                    moved: false,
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
                Interaction::Pan { last, moved, .. } => {
                    let delta = [at[0] - last[0], at[1] - last[1]];
                    *last = at;
                    if delta != [0.0, 0.0] {
                        s.camera.pan_by(delta, tx, true);
                        *moved = true;
                    }
                }
                Interaction::Node {
                    target,
                    start,
                    moved,
                } => {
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
                }
                Interaction::Node { target, moved, .. } => {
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
                        if additive {
                            s.selection.extend(hits);
                        } else {
                            s.selection = hits;
                        }
                    } else if clicks == 2 {
                        s.fit_view(tx);
                    } else if !additive {
                        s.selection.clear();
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
