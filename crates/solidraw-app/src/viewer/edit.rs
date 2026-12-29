//! Interactive canvas editing: gesture handling, semantic TSX writeback, undo/redo,
//! inline text editing, and edit overlays.

use std::{
    collections::{BTreeMap, BTreeSet},
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
};

use rune::{
    Color, El, Key, KeyEvent, Mods, TextStyle, TextEdit, Tx, el, text_input,
};
use solidraw_core::{
    CubicBezier, ElementKind, NodeId, Path as ScenePath, PathSegment, Point, PropName, PropValue,
    Rect, SourceLoc, ThemeTokens,
};
use solidraw_tsx::{PatchError, PatchOp, PropPatchValue, apply_patch, generate_readable_id};

use super::{ViewerState, rune_color};

pub(super) const HANDLE_SCREEN_PX: f64 = 9.0;
const HANDLE_HIT_PX: f64 = 9.0;
const DRAG_SLOP_PX: f32 = 3.0;

pub(super) struct InlineEditState {
    pub node: NodeId,
    pub loc: SourceLoc,
    pub text_edit: TextEdit,
}

#[derive(Clone)]
struct HistoryEntry {
    path: PathBuf,
    before: String,
    after: String,
}

#[derive(Default)]
pub(super) struct EditHistory {
    entries: Vec<HistoryEntry>,
    cursor: usize,
}

impl EditHistory {
    fn push(&mut self, entry: HistoryEntry) {
        self.entries.truncate(self.cursor);
        self.entries.push(entry);
        self.cursor = self.entries.len();
    }

    fn can_undo(&self) -> bool {
        self.cursor > 0
    }

    fn can_redo(&self) -> bool {
        self.cursor < self.entries.len()
    }
}

pub(super) enum DragOverlay {
    DropSlot { rect: Rect, horizontal: bool },
    DetachTarget { rect: Rect },
    ArrowSnap { rect: Rect },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ResizeDir {
    N,
    S,
    E,
    W,
    Ne,
    Nw,
    Se,
    Sw,
}

impl ResizeDir {
    fn as_str(self) -> &'static str {
        match self {
            ResizeDir::N => "n",
            ResizeDir::S => "s",
            ResizeDir::E => "e",
            ResizeDir::W => "w",
            ResizeDir::Ne => "ne",
            ResizeDir::Nw => "nw",
            ResizeDir::Se => "se",
            ResizeDir::Sw => "sw",
        }
    }

    fn point(self, rect: Rect) -> Point {
        let cx = rect.x + rect.w * 0.5;
        let cy = rect.y + rect.h * 0.5;
        match self {
            ResizeDir::N => Point::new(cx, rect.y),
            ResizeDir::S => Point::new(cx, rect.bottom()),
            ResizeDir::E => Point::new(rect.right(), cy),
            ResizeDir::W => Point::new(rect.x, cy),
            ResizeDir::Ne => Point::new(rect.right(), rect.y),
            ResizeDir::Nw => Point::new(rect.x, rect.y),
            ResizeDir::Se => Point::new(rect.right(), rect.bottom()),
            ResizeDir::Sw => Point::new(rect.x, rect.bottom()),
        }
    }

    fn affects_width(self) -> bool {
        matches!(
            self,
            ResizeDir::E | ResizeDir::W | ResizeDir::Ne | ResizeDir::Nw | ResizeDir::Se | ResizeDir::Sw
        )
    }

    fn affects_height(self) -> bool {
        matches!(
            self,
            ResizeDir::N | ResizeDir::S | ResizeDir::Ne | ResizeDir::Nw | ResizeDir::Se | ResizeDir::Sw
        )
    }

    fn sign_x(self) -> f64 {
        match self {
            ResizeDir::E | ResizeDir::Ne | ResizeDir::Se => 1.0,
            ResizeDir::W | ResizeDir::Nw | ResizeDir::Sw => -1.0,
            _ => 0.0,
        }
    }

    fn sign_y(self) -> f64 {
        match self {
            ResizeDir::S | ResizeDir::Se | ResizeDir::Sw => 1.0,
            ResizeDir::N | ResizeDir::Ne | ResizeDir::Nw => -1.0,
            _ => 0.0,
        }
    }
}

const ALL_RESIZE_HANDLES: [ResizeDir; 8] = [
    ResizeDir::Nw,
    ResizeDir::N,
    ResizeDir::Ne,
    ResizeDir::E,
    ResizeDir::Se,
    ResizeDir::S,
    ResizeDir::Sw,
    ResizeDir::W,
];

pub(super) enum EditHandle {
    Resize {
        node: NodeId,
        dir: ResizeDir,
    },
    Gap {
        container: NodeId,
        index: usize,
        horizontal: bool,
    },
    Arrow {
        arrow: NodeId,
        which: ArrowHandleKind,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ArrowHandleKind {
    From,
    To,
    Bend,
}

pub(super) struct GapHandleInfo {
    container: NodeId,
    index: usize,
    horizontal: bool,
    center: Point,
}

pub(super) struct ResizeDragState {
    pub node: NodeId,
    pub loc: SourceLoc,
    pub dir: ResizeDir,
    start_world: Point,
    start_w: f64,
    start_h: f64,
    current_w: f64,
    current_h: f64,
}

pub(super) struct GapDragState {
    pub container: NodeId,
    pub loc: SourceLoc,
    horizontal: bool,
    start_world: Point,
    start_gap: f64,
    current_gap: f64,
}

pub(super) struct ArrowDragState {
    pub arrow: NodeId,
    pub loc: SourceLoc,
    pub which: ArrowHandleKind,
    pub target_box: Option<NodeId>,
    pub target_point: Option<(f64, f64)>,
    pub bent: bool,
    orig_prop: Option<PropValue>,
}

pub(super) struct NodeDragEdit {
    pub node: NodeId,
    pub loc: Option<SourceLoc>,
    pub parent: Option<NodeId>,
    pub parent_loc: Option<SourceLoc>,
    pub parent_kind: Option<ElementKind>,
    pub parent_rect: Option<Rect>,
    pub start_rect: Rect,
    pub start_world: Point,
    pub start_screen: [f32; 2],
    orig_dx: Option<f64>,
    orig_dy: Option<f64>,
    orig_x: Option<f64>,
    orig_y: Option<f64>,
    siblings: Vec<SiblingInfo>,
    from_index: Option<usize>,
    pub mode: NodeDragMode,
    alt_held: bool,
}

#[derive(Clone)]
struct SiblingInfo {
    node: NodeId,
    element_index: usize,
    rect: Option<Rect>,
}

pub(super) enum NodeDragMode {
    Undecided,
    Nudge {
        delta: Point,
    },
    Reorder {
        target_index: usize,
    },
    Detach {
        canvas: NodeId,
        delta: Point,
    },
    CanvasMove {
        delta: Point,
    },
}

#[derive(Clone)]
struct SelectionSnapshot {
    locs: Vec<SourceLoc>,
    public_ids: Vec<String>,
}

fn normalize_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    fs::canonicalize(&absolute).unwrap_or(absolute)
}

fn content_hash(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn round_tenth(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    (value * 10.0).round() / 10.0
}

fn prop_number(node: &solidraw_core::Node, name: &PropName) -> Option<f64> {
    match node.prop(name)? {
        PropValue::Number(value) if value.is_finite() => Some(*value),
        PropValue::String(text) => text.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

fn op_loc(op: &PatchOp) -> Option<&SourceLoc> {
    match op {
        PatchOp::ReorderChild { container, .. } => Some(container),
        PatchOp::SetLiteralProp { target, .. }
        | PatchOp::RemoveProp { target, .. }
        | PatchOp::SetTextContent { target, .. }
        | PatchOp::DeleteNode { target } => Some(target),
        PatchOp::DetachToCanvas { target, .. } => Some(target),
        PatchOp::InsertChild { parent, .. } => Some(parent),
    }
}

fn patch_error_message(error: &PatchError) -> String {
    match error {
        PatchError::DynamicExpression { reason, .. } => {
            format!("Edit not written: generated by a dynamic expression ({reason})")
        }
        PatchError::InvalidTarget { reason, .. } => format!("Edit not written: {reason}"),
        PatchError::InvalidValue { name, reason } => {
            format!("Edit not written: invalid `{name}` ({reason})")
        }
        other => format!("Edit not written: {other}"),
    }
}

fn point_distance(a: Point, b: Point) -> f64 {
    ((a.x - b.x).powi(2) + (a.y - b.y).powi(2)).sqrt()
}

fn path_end(path: &ScenePath) -> Option<Point> {
    match path.segments.last()? {
        PathSegment::Line { to } | PathSegment::Cubic { to, .. } => Some(*to),
    }
}

fn path_midpoint(path: &ScenePath) -> Point {
    if path.segments.len() == 1 {
        return match path.segments[0] {
            PathSegment::Line { to } => path.start.lerp(to, 0.5),
            PathSegment::Cubic { c1, c2, to } => {
                CubicBezier::new(path.start, c1, c2, to).point_at(0.5)
            }
        };
    }
    let mut samples = vec![path.start];
    let mut current = path.start;
    for segment in &path.segments {
        match *segment {
            PathSegment::Line { to } => {
                samples.push(to);
                current = to;
            }
            PathSegment::Cubic { c1, c2, to } => {
                let curve = CubicBezier::new(current, c1, c2, to);
                for step in 1..=16 {
                    samples.push(curve.point_at(step as f64 / 16.0));
                }
                current = to;
            }
        }
    }
    let total: f64 = samples
        .windows(2)
        .map(|pair| point_distance(pair[0], pair[1]))
        .sum();
    if total <= 1e-9 {
        return path.start;
    }
    let mut remaining = total * 0.5;
    for pair in samples.windows(2) {
        let step = point_distance(pair[0], pair[1]);
        if step >= remaining && step > 1e-9 {
            return pair[0].lerp(pair[1], remaining / step);
        }
        remaining -= step;
    }
    *samples.last().unwrap_or(&path.start)
}

fn bend_from_pointer(start: Point, end: Point, pointer: Point) -> f64 {
    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let length = (dx * dx + dy * dy).sqrt();
    if length <= 1e-9 {
        return 0.0;
    }
    let mid = Point::new((start.x + end.x) * 0.5, (start.y + end.y) * 0.5);
    // Positive bend displaces the middle along (-dy, dx) (right of travel).
    let perp_x = -dy / length;
    let perp_y = dx / length;
    (pointer.x - mid.x) * perp_x + (pointer.y - mid.y) * perp_y
}

fn is_resizable_kind(kind: ElementKind) -> bool {
    matches!(
        kind,
        ElementKind::Box
            | ElementKind::Text
            | ElementKind::Note
            | ElementKind::Frame
            | ElementKind::Table
            | ElementKind::Th
            | ElementKind::Td
            | ElementKind::Svg
            | ElementKind::Image
    )
}

fn is_text_editable_kind(kind: ElementKind) -> bool {
    matches!(
        kind,
        ElementKind::Box | ElementKind::Text | ElementKind::Note | ElementKind::Th | ElementKind::Td
    )
}

impl ViewerState {
    fn source_path_for(&self, loc: &SourceLoc) -> Option<PathBuf> {
        let path = if Path::new(&loc.file).is_absolute() {
            PathBuf::from(&loc.file)
        } else {
            let root = self.engine.project_root()?;
            root.join(loc.file.split('/').collect::<PathBuf>())
        };
        if path.exists() {
            return Some(normalize_path(&path));
        }
        self.pages
            .get(self.active_page)
            .filter(|page| loc.file == page.module_path)
            .map(|page| normalize_path(&page.entry))
    }

    fn note_self_write(&mut self, path: &Path, bytes: &[u8]) {
        self.self_writes
            .insert(normalize_path(path), content_hash(bytes));
    }

    pub(super) fn is_self_write_echo(&mut self, path: &Path) -> bool {
        let normalized = normalize_path(path);
        if let Some(expected) = self.self_writes.get(&normalized).copied() {
            let actual = fs::read(&normalized).ok().map(|bytes| content_hash(&bytes));
            if actual == Some(expected) {
                return true;
            }
            self.self_writes.remove(&normalized);
        }
        false
    }

    fn selection_snapshot(&self) -> SelectionSnapshot {
        let mut public_ids = Vec::new();
        for loc in &self.selection {
            if let Some(node) = self
                .scene
                .nodes()
                .find(|node| node.source().is_some_and(|source| &source.loc == loc))
                && let Some(id) = node.public_id()
            {
                public_ids.push(id.to_owned());
            }
        }
        SelectionSnapshot {
            locs: self.selection.iter().cloned().collect(),
            public_ids,
        }
    }

    fn restore_selection(&mut self, snapshot: &SelectionSnapshot) {
        let mut next = BTreeSet::new();
        for loc in &snapshot.locs {
            if let Some(node) = self
                .scene
                .nodes()
                .find(|node| node.source().is_some_and(|source| source.loc == *loc))
                && let Some(source) = node.source()
            {
                next.insert(source.loc.clone());
            }
        }
        for id in &snapshot.public_ids {
            if let Some(id) = self.scene.node_by_id(id)
                && let Some(source) = self.scene.node(id).and_then(|node| node.source())
            {
                next.insert(source.loc.clone());
            }
        }
        if next.is_empty() {
            for loc in &snapshot.locs {
                if let Some(source) = self
                    .scene
                    .nodes()
                    .filter_map(|node| node.source())
                    .find(|source| {
                        source.loc.file == loc.file && source.loc.start_byte == loc.start_byte
                    })
                {
                    next.insert(source.loc.clone());
                }
            }
        }
        self.selection = next;
    }

    fn restore_after_failed_edit(&mut self) {
        let _ = self.refresh_scene_and_layout();
        self.drag_overlay = None;
    }

    pub(super) fn show_toast(&mut self, message: impl Into<String>) {
        self.toast = Some(message.into());
    }

    fn reload_after_write(&mut self, selection: &SelectionSnapshot) {
        let Some(page) = self.pages.get(self.active_page).cloned() else {
            return;
        };
        match self.engine.reload_scene(&page.entry) {
            Ok(_) => {
                if self.refresh_scene_and_layout() {
                    self.error = None;
                    self.refresh_diagnostics();
                    self.assets.borrow_mut().clear();
                }
            }
            Err(error) => {
                self.error = Some(super::format_js_error(error));
                let _ = self.refresh_scene_and_layout();
                self.refresh_diagnostics();
                self.assets.borrow_mut().clear();
            }
        }
        self.refresh_watch();
        self.restore_selection(selection);
    }

    /// Apply a batch of semantic patch operations to the file named by their source locations.
    pub(super) fn apply_ops(&mut self, ops: Vec<PatchOp>, tx: &mut Tx) -> bool {
        if ops.is_empty() {
            return false;
        }
        let Some(loc) = ops.first().and_then(op_loc) else {
            return false;
        };
        let Some(path) = self.source_path_for(loc) else {
            self.restore_after_failed_edit();
            self.show_toast("Edit not written: source file not found");
            tx.instant();
            return false;
        };
        let source = match fs::read_to_string(&path) {
            Ok(source) => source,
            Err(error) => {
                self.restore_after_failed_edit();
                self.show_toast(format!("Edit not written: {error}"));
                tx.instant();
                return false;
            }
        };
        let output = match apply_patch(&source, &ops) {
            Ok(output) => output,
            Err(error) => {
                self.restore_after_failed_edit();
                self.show_toast(patch_error_message(&error));
                tx.instant();
                return false;
            }
        };
        if output == source {
            self.restore_after_failed_edit();
            tx.instant();
            return false;
        }
        let snapshot = self.selection_snapshot();
        if let Err(error) = fs::write(&path, &output) {
            self.restore_after_failed_edit();
            self.show_toast(format!("Edit not written: {error}"));
            tx.instant();
            return false;
        }
        self.note_self_write(&path, output.as_bytes());
        self.history.push(HistoryEntry {
            path,
            before: source,
            after: output,
        });
        self.reload_after_write(&snapshot);
        self.toast = None;
        self.drag_overlay = None;
        tx.instant();
        true
    }

    /// Public convenience wrapper for tests and embedding.
    pub fn apply_patch_ops(&mut self, ops: Vec<PatchOp>) -> bool {
        let mut tx = Tx::default();
        self.apply_ops(ops, &mut tx)
    }

    pub(super) fn undo_with_tx(&mut self, tx: &mut Tx) -> bool {
        if !self.history.can_undo() {
            return false;
        }
        let index = self.history.cursor - 1;
        let entry = self.history.entries[index].clone();
        let snapshot = self.selection_snapshot();
        if let Err(error) = fs::write(&entry.path, &entry.before) {
            self.show_toast(format!("Undo failed: {error}"));
            tx.instant();
            return false;
        }
        self.history.cursor = index;
        self.note_self_write(&entry.path, entry.before.as_bytes());
        self.reload_after_write(&snapshot);
        self.toast = None;
        tx.instant();
        true
    }

    pub(super) fn redo_with_tx(&mut self, tx: &mut Tx) -> bool {
        if !self.history.can_redo() {
            return false;
        }
        let index = self.history.cursor;
        let entry = self.history.entries[index].clone();
        let snapshot = self.selection_snapshot();
        if let Err(error) = fs::write(&entry.path, &entry.after) {
            self.show_toast(format!("Redo failed: {error}"));
            tx.instant();
            return false;
        }
        self.history.cursor = index + 1;
        self.note_self_write(&entry.path, entry.after.as_bytes());
        self.reload_after_write(&snapshot);
        self.toast = None;
        tx.instant();
        true
    }

    pub fn can_undo(&self) -> bool {
        self.history.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.history.can_redo()
    }

    pub fn undo(&mut self) -> bool {
        let mut tx = Tx::default();
        self.undo_with_tx(&mut tx)
    }

    pub fn redo(&mut self) -> bool {
        let mut tx = Tx::default();
        self.redo_with_tx(&mut tx)
    }

    pub fn toast(&self) -> Option<&str> {
        self.toast.as_deref()
    }

    fn selected_single_node(&self) -> Option<NodeId> {
        if self.selection.len() != 1 {
            return None;
        }
        let loc = self.selection.iter().next()?;
        self.scene
            .nodes()
            .find(|node| {
                node.source()
                    .is_some_and(|source| &source.loc == loc)
            })
            .map(|node| node.id())
    }

    fn selected_nodes(&self) -> Vec<NodeId> {
        let mut out = Vec::new();
        for loc in &self.selection {
            if let Some(node) = self
                .scene
                .nodes()
                .find(|node| node.source().is_some_and(|source| &source.loc == loc))
            {
                out.push(node.id());
            }
        }
        out
    }

    fn handle_tol(&self) -> f64 {
        HANDLE_HIT_PX / f64::from(self.camera.scale().max(0.15))
    }

    fn gap_handles(&self) -> Vec<GapHandleInfo> {
        let mut out = Vec::new();
        for id in self.scene.descendants(NodeId::ROOT) {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            let horizontal_mode = match node.kind() {
                ElementKind::Row => Some(true),
                ElementKind::Col => Some(false),
                ElementKind::Grid => None,
                _ => continue,
            };
            let mut rects: Vec<(NodeId, Rect)> = Vec::new();
            for child in node.children() {
                let Some(child_node) = self.scene.node(*child) else {
                    continue;
                };
                if matches!(child_node.kind(), ElementKind::Arrow | ElementKind::TextNode) {
                    continue;
                }
                if let Some(entry) = self.layout.get(*child) {
                    rects.push((*child, entry.rect));
                }
            }
            for (index, pair) in rects.windows(2).enumerate() {
                let (_, a) = pair[0];
                let (_, b) = pair[1];
                let horizontal = horizontal_mode.unwrap_or_else(|| {
                    (b.x - a.x).abs() >= (b.y - a.y).abs()
                });
                let center = if horizontal {
                    Point::new(
                        (a.right() + b.x) * 0.5,
                        ((a.y + a.h * 0.5) + (b.y + b.h * 0.5)) * 0.5,
                    )
                } else {
                    Point::new(
                        ((a.x + a.w * 0.5) + (b.x + b.w * 0.5)) * 0.5,
                        (a.bottom() + b.y) * 0.5,
                    )
                };
                out.push(GapHandleInfo {
                    container: id,
                    index,
                    horizontal,
                    center,
                });
            }
        }
        out
    }

    fn arrow_handle_points(&self, arrow: NodeId) -> Option<(Point, Point, Point)> {
        let routed = self.layout.arrow(arrow)?;
        let start = routed.path.start;
        let end = path_end(&routed.path)?;
        let mid = path_midpoint(&routed.path);
        Some((start, end, mid))
    }

    pub(super) fn hit_edit_handle(&self, at_screen: [f32; 2]) -> Option<EditHandle> {
        let world = self.camera.point_at_screen(at_screen);
        let tol = self.handle_tol();
        let mut best: Option<(f64, EditHandle)> = None;

        if let Some(selected) = self.selected_single_node()
            && let Some(node) = self.scene.node(selected)
        {
            if node.kind() == ElementKind::Arrow
                && let Some((start, end, mid)) = self.arrow_handle_points(selected)
            {
                for (which, point) in [
                    (ArrowHandleKind::From, start),
                    (ArrowHandleKind::To, end),
                    (ArrowHandleKind::Bend, mid),
                ] {
                    let dist = point_distance(point, world);
                    if dist <= tol && best.as_ref().is_none_or(|(current, _)| dist < *current) {
                        best = Some((dist, EditHandle::Arrow { arrow: selected, which }));
                    }
                }
            }
            if is_resizable_kind(node.kind())
                && let Some(entry) = self.layout.get(selected)
            {
                for dir in ALL_RESIZE_HANDLES {
                    let point = dir.point(entry.rect);
                    let dist = point_distance(point, world);
                    if dist <= tol && best.as_ref().is_none_or(|(current, _)| dist < *current) {
                        best = Some((
                            dist,
                            EditHandle::Resize {
                                node: selected,
                                dir,
                            },
                        ));
                    }
                }
            }
        }

        for handle in self.gap_handles() {
            let dist = point_distance(handle.center, world);
            if dist <= tol && best.as_ref().is_none_or(|(current, _)| dist < *current) {
                best = Some((
                    dist,
                    EditHandle::Gap {
                        container: handle.container,
                        index: handle.index,
                        horizontal: handle.horizontal,
                    },
                ));
            }
        }
        let result = best.map(|(_, handle)| handle);
        if let Some(EditHandle::Gap { container, .. }) = &result
            && let Some(hit) = self.hit_test_screen(at_screen)
            && hit != *container
        {
            return None;
        }
        result
    }

    pub(super) fn begin_resize(
        &mut self,
        node: NodeId,
        dir: ResizeDir,
        at_screen: [f32; 2],
    ) -> Option<ResizeDragState> {
        let node_ref = self.scene.node(node)?;
        let loc = node_ref.source()?.loc.clone();
        let rect = self.layout.get(node)?.rect;
        Some(ResizeDragState {
            node,
            loc,
            dir,
            start_world: self.camera.point_at_screen(at_screen),
            start_w: rect.w,
            start_h: rect.h,
            current_w: rect.w,
            current_h: rect.h,
        })
    }

    pub(super) fn update_resize(&mut self, state: &mut ResizeDragState, at_screen: [f32; 2]) -> bool {
        let world = self.camera.point_at_screen(at_screen);
        let dx = world.x - state.start_world.x;
        let dy = world.y - state.start_world.y;
        let mut w = state.start_w;
        let mut h = state.start_h;
        if state.dir.affects_width() {
            w = (state.start_w + state.dir.sign_x() * dx).max(1.0);
        }
        if state.dir.affects_height() {
            h = (state.start_h + state.dir.sign_y() * dy).max(1.0);
        }
        let w = round_tenth(w);
        let h = round_tenth(h);
        if (w - state.current_w).abs() < 1e-6 && (h - state.current_h).abs() < 1e-6 {
            return false;
        }
        state.current_w = w;
        state.current_h = h;
        if state.dir.affects_width() {
            let _ = self.scene.set_prop(state.node, PropName::W, PropValue::Number(w));
        }
        if state.dir.affects_height() {
            let _ = self.scene.set_prop(state.node, PropName::H, PropValue::Number(h));
        }
        self.reflow_preview();
        true
    }

    pub(super) fn finish_resize(&mut self, state: ResizeDragState, tx: &mut Tx) {
        let mut ops = Vec::new();
        if state.dir.affects_width() && (state.current_w - state.start_w).abs() > 1e-6 {
            ops.push(PatchOp::SetLiteralProp {
                target: state.loc.clone(),
                name: "w".to_owned(),
                value: PropPatchValue::Number(state.current_w),
            });
        }
        if state.dir.affects_height() && (state.current_h - state.start_h).abs() > 1e-6 {
            ops.push(PatchOp::SetLiteralProp {
                target: state.loc.clone(),
                name: "h".to_owned(),
                value: PropPatchValue::Number(state.current_h),
            });
        }
        if ops.is_empty() {
            self.restore_after_failed_edit();
            return;
        }
        self.apply_ops(ops, tx);
    }

    pub(super) fn cancel_preview(&mut self, tx: &mut Tx) {
        self.restore_after_failed_edit();
        tx.instant();
    }

    pub(super) fn begin_gap(
        &mut self,
        container: NodeId,
        _index: usize,
        horizontal: bool,
        at_screen: [f32; 2],
    ) -> Option<GapDragState> {
        let node = self.scene.node(container)?;
        let loc = node.source()?.loc.clone();
        let start_gap = prop_number(node, &PropName::Gap).unwrap_or(0.0);
        Some(GapDragState {
            container,
            loc,
            horizontal,
            start_world: self.camera.point_at_screen(at_screen),
            start_gap,
            current_gap: start_gap,
        })
    }

    pub(super) fn update_gap(&mut self, state: &mut GapDragState, at_screen: [f32; 2]) -> bool {
        let world = self.camera.point_at_screen(at_screen);
        let delta = if state.horizontal {
            world.x - state.start_world.x
        } else {
            world.y - state.start_world.y
        };
        let next = round_tenth((state.start_gap + delta).max(0.0));
        if (next - state.current_gap).abs() < 1e-6 {
            return false;
        }
        state.current_gap = next;
        let _ = self.scene.set_prop(
            state.container,
            PropName::Gap,
            PropValue::Number(next),
        );
        self.reflow_preview();
        true
    }

    pub(super) fn finish_gap(&mut self, state: GapDragState, tx: &mut Tx) {
        if (state.current_gap - state.start_gap).abs() <= 1e-6 {
            self.restore_after_failed_edit();
            return;
        }
        self.apply_ops(
            vec![PatchOp::SetLiteralProp {
                target: state.loc,
                name: "gap".to_owned(),
                value: PropPatchValue::Number(state.current_gap),
            }],
            tx,
        );
    }

    pub(super) fn begin_arrow_drag(
        &mut self,
        arrow: NodeId,
        which: ArrowHandleKind,
        _at_screen: [f32; 2],
    ) -> Option<ArrowDragState> {
        let node = self.scene.node(arrow)?;
        let loc = node.source()?.loc.clone();
        let prop = match which {
            ArrowHandleKind::From => PropName::From,
            ArrowHandleKind::To => PropName::To,
            ArrowHandleKind::Bend => PropName::Bend,
        };
        Some(ArrowDragState {
            arrow,
            loc,
            which,
            target_box: None,
            target_point: None,
            bent: false,
            orig_prop: node.prop(&prop).cloned(),
        })
    }

    fn box_at_world(&self, world: Point) -> Option<(NodeId, String, Rect)> {
        for id in self.scene.descendants(NodeId::ROOT).collect::<Vec<_>>().into_iter().rev() {
            if id == NodeId::ROOT {
                continue;
            }
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if !matches!(
                node.kind(),
                ElementKind::Box
                    | ElementKind::Text
                    | ElementKind::Note
                    | ElementKind::Frame
                    | ElementKind::Table
                    | ElementKind::Th
                    | ElementKind::Td
            ) {
                continue;
            }
            let Some(public_id) = node.public_id() else {
                continue;
            };
            let Some(rect) = self.layout.get(id).map(|entry| entry.rect) else {
                continue;
            };
            if rect.contains(world) {
                return Some((id, public_id.to_owned(), rect));
            }
        }
        None
    }

    pub(super) fn update_arrow_drag(&mut self, state: &mut ArrowDragState, at_screen: [f32; 2]) -> bool {
        let world = self.camera.point_at_screen(at_screen);
        match state.which {
            ArrowHandleKind::From | ArrowHandleKind::To => {
                let prop_name = if state.which == ArrowHandleKind::From {
                    PropName::From
                } else {
                    PropName::To
                };
                let hit = self.box_at_world(world);
                if let Some((target_id, public_id, rect)) = hit {
                    let changed = state.target_box != Some(target_id);
                    state.target_box = Some(target_id);
                    state.target_point = None;
                    if changed || self.scene.node_by_id(&public_id) != Some(target_id) {
                        let _ = self.scene.set_prop(
                            state.arrow,
                            prop_name,
                            PropValue::String(public_id),
                        );
                        self.reflow_preview();
                    }
                    self.drag_overlay = Some(DragOverlay::ArrowSnap { rect });
                    changed
                } else {
                    let changed = state.target_box.is_some()
                        || state.target_point.is_some()
                        || self.drag_overlay.is_some();
                    state.target_box = None;
                    state.target_point = Some((world.x, world.y));
                    if let Some(orig) = &state.orig_prop {
                        let _ = self.scene.set_prop(state.arrow, prop_name, orig.clone());
                    }
                    self.reflow_preview();
                    self.drag_overlay = None;
                    changed
                }
            }
            ArrowHandleKind::Bend => {
                let Some((start, end, _mid)) = self.arrow_handle_points(state.arrow) else {
                    return false;
                };
                let bend = round_tenth(bend_from_pointer(start, end, world));
                state.bent = true;
                let _ = self.scene.set_prop(
                    state.arrow,
                    PropName::Bend,
                    PropValue::Number(bend),
                );
                self.reflow_preview();
                true
            }
        }
    }

    pub(super) fn finish_arrow_drag(&mut self, state: ArrowDragState, tx: &mut Tx) {
        let prop_name = match state.which {
            ArrowHandleKind::From => "from",
            ArrowHandleKind::To => "to",
            ArrowHandleKind::Bend => "bend",
        };
        let value = match state.which {
            ArrowHandleKind::From | ArrowHandleKind::To => {
                if let Some(target_id) = state.target_box {
                    let Some(public_id) = self
                        .scene
                        .node(target_id)
                        .and_then(|node| node.public_id())
                        .map(str::to_owned)
                    else {
                        self.restore_after_failed_edit();
                        return;
                    };
                    PropPatchValue::String(public_id)
                } else if let Some((x, y)) = state.target_point {
                    let parent = self.scene.parent(state.arrow);
                    let origin = parent
                        .and_then(|parent| self.layout.get(parent))
                        .map(|entry| entry.content_rect)
                        .unwrap_or(Rect::new(0.0, 0.0, 0.0, 0.0));
                    let mut map = BTreeMap::new();
                    map.insert("x".to_owned(), PropPatchValue::Number(round_tenth(x - origin.x)));
                    map.insert("y".to_owned(), PropPatchValue::Number(round_tenth(y - origin.y)));
                    PropPatchValue::Object(map)
                } else {
                    self.restore_after_failed_edit();
                    return;
                }
            }
            ArrowHandleKind::Bend => {
                if !state.bent {
                    self.restore_after_failed_edit();
                    return;
                }
                let bend = self
                    .scene
                    .node(state.arrow)
                    .and_then(|node| prop_number(node, &PropName::Bend))
                    .unwrap_or(0.0);
                PropPatchValue::Number(round_tenth(bend))
            }
        };
        self.apply_ops(
            vec![PatchOp::SetLiteralProp {
                target: state.loc,
                name: prop_name.to_owned(),
                value,
            }],
            tx,
        );
    }

    fn node_has_pointer_drag_handlers(&self, id: NodeId) -> bool {
        self.scene.node(id).is_some_and(|node| {
            node.props().iter().any(|(name, value)| {
                let lower = name.as_str().to_ascii_lowercase();
                value.is_handler()
                    && (lower.starts_with("onpointer") || lower.starts_with("ondrag"))
            })
        })
    }

    pub(super) fn begin_node_drag(
        &mut self,
        node: NodeId,
        at_screen: [f32; 2],
        mods: Mods,
    ) -> Option<NodeDragEdit> {
        let node_ref = self.scene.node(node)?;
        let loc = node_ref.source().map(|source| source.loc.clone());
        let parent = self.scene.parent(node);
        let parent_kind = parent.and_then(|parent| self.scene.node(parent)).map(|node| node.kind());
        let parent_is_layout = parent_kind.is_some_and(ElementKind::is_layout_container);
        if !parent_is_layout || self.node_has_pointer_drag_handlers(node) {
            return None;
        }
        let start_rect = self.layout.get(node)?.rect;
        let parent_id = parent?;
        let parent_node = self.scene.node(parent_id)?;
        let parent_loc = parent_node.source().map(|source| source.loc.clone());
        let parent_rect = self.layout.get(parent_id).map(|entry| entry.rect);
        let start_world = self.camera.point_at_screen(at_screen);

        let mut siblings = Vec::new();
        let mut element_index = 0usize;
        let mut from_index = None;
        for child in parent_node.children() {
            let Some(child_node) = self.scene.node(*child) else {
                continue;
            };
            if child_node.kind() == ElementKind::TextNode {
                continue;
            }
            if *child == node {
                from_index = Some(element_index);
            }
            let rect = self.layout.get(*child).map(|entry| entry.rect);
            siblings.push(SiblingInfo {
                node: *child,
                element_index,
                rect,
            });
            element_index += 1;
        }

        Some(NodeDragEdit {
            node,
            loc,
            parent: Some(parent_id),
            parent_loc,
            parent_kind,
            parent_rect,
            start_rect,
            start_world,
            start_screen: at_screen,
            orig_dx: prop_number(node_ref, &PropName::Dx),
            orig_dy: prop_number(node_ref, &PropName::Dy),
            orig_x: prop_number(node_ref, &PropName::X),
            orig_y: prop_number(node_ref, &PropName::Y),
            siblings,
            from_index,
            mode: NodeDragMode::Undecided,
            alt_held: mods.alt || mods.cmd || mods.ctrl,
        })
    }

    fn reset_preview_props(&mut self, edit: &NodeDragEdit) {
        for (name, original) in [
            (PropName::Dx, edit.orig_dx),
            (PropName::Dy, edit.orig_dy),
            (PropName::X, edit.orig_x),
            (PropName::Y, edit.orig_y),
        ] {
            match original {
                Some(value) => {
                    let _ = self
                        .scene
                        .set_prop(edit.node, name, PropValue::Number(value));
                }
                None => {
                    let _ = self.scene.remove_prop(edit.node, name);
                }
            }
        }
    }

    fn reflow_preview(&mut self) {
        if let Ok(layout) = self.layouts.layout(&self.scene) {
            self.layout = layout;
        }
    }

    fn canvas_at_world(&self, world: Point) -> Option<(NodeId, Rect)> {
        for id in self.scene.descendants(NodeId::ROOT).collect::<Vec<_>>().into_iter().rev() {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if node.kind() != ElementKind::Canvas {
                continue;
            }
            if let Some(entry) = self.layout.get(id)
                && entry.rect.contains(world)
            {
                return Some((id, entry.rect));
            }
        }
        None
    }

    fn detach_canvas_for(&self, edit: &NodeDragEdit, world: Point) -> Option<(NodeId, Rect)> {
        if let Some((canvas, rect)) = self.canvas_at_world(world) {
            return Some((canvas, rect));
        }
        // Fall back to a canvas ancestor or the first canvas in the scene when using the modifier.
        if edit.alt_held {
            let mut cursor = edit.parent;
            while let Some(parent) = cursor {
                let node = self.scene.node(parent)?;
                if node.kind() == ElementKind::Canvas
                    && let Some(entry) = self.layout.get(parent)
                {
                    return Some((parent, entry.rect));
                }
                cursor = self.scene.parent(parent);
            }
            for id in self.scene.descendants(NodeId::ROOT) {
                if let Some(node) = self.scene.node(id)
                    && node.kind() == ElementKind::Canvas
                    && let Some(entry) = self.layout.get(id)
                {
                    return Some((id, entry.rect));
                }
            }
        }
        None
    }

    fn reorder_target_for(
        &self,
        edit: &NodeDragEdit,
        world: Point,
    ) -> Option<(usize, Rect, bool)> {
        let parent_kind = edit.parent_kind?;
        let horizontal = match parent_kind {
            ElementKind::Row => true,
            ElementKind::Col => false,
            ElementKind::Grid => {
                // Decide by whether the sibling row is horizontal around the pointer.
                true
            }
            _ => return None,
        };
        let remaining_all: Vec<&SiblingInfo> = edit
            .siblings
            .iter()
            .filter(|sibling| sibling.node != edit.node)
            .collect();
        if remaining_all.is_empty() {
            return None;
        }
        let remaining: Vec<&SiblingInfo> = remaining_all
            .iter()
            .copied()
            .filter(|sibling| sibling.rect.is_some())
            .collect();
        if remaining.is_empty() {
            return None;
        }
        let from_index = edit.from_index.unwrap_or(0);
        let mut pos = 0usize;
        for sibling in &remaining_all {
            if let Some(rect) = sibling.rect {
                let mid = if horizontal {
                    rect.x + rect.w * 0.5
                } else {
                    rect.y + rect.h * 0.5
                };
                let pointer = if horizontal { world.x } else { world.y };
                let passed = pointer > mid
                    || (pointer == mid && from_index < sibling.element_index);
                if passed {
                    pos += 1;
                }
            }
        }
        let target_index = pos;
        let parent_rect = edit.parent_rect.unwrap_or(edit.start_rect);
        let thickness = (4.0 / f64::from(self.camera.scale().max(0.15))).max(2.0);
        let slot_rect = if horizontal {
            let x = if pos == 0 {
                remaining[0].rect.unwrap().x - thickness
            } else if pos >= remaining.len() {
                remaining[pos - 1].rect.unwrap().right()
            } else {
                (remaining[pos - 1].rect.unwrap().right() + remaining[pos].rect.unwrap().x) * 0.5
            };
            let min_y = remaining
                .iter()
                .filter_map(|s| s.rect.map(|r| r.y))
                .fold(f64::INFINITY, f64::min);
            let max_y = remaining
                .iter()
                .filter_map(|s| s.rect.map(|r| r.bottom()))
                .fold(f64::NEG_INFINITY, f64::max);
            let y = min_y.min(parent_rect.y);
            let h = (max_y.max(parent_rect.bottom()) - y).max(1.0);
            Rect::new(x, y, thickness, h)
        } else {
            let y = if pos == 0 {
                remaining[0].rect.unwrap().y - thickness
            } else if pos >= remaining.len() {
                remaining[pos - 1].rect.unwrap().bottom()
            } else {
                (remaining[pos - 1].rect.unwrap().bottom() + remaining[pos].rect.unwrap().y) * 0.5
            };
            let min_x = remaining
                .iter()
                .filter_map(|s| s.rect.map(|r| r.x))
                .fold(f64::INFINITY, f64::min);
            let max_x = remaining
                .iter()
                .filter_map(|s| s.rect.map(|r| r.right()))
                .fold(f64::NEG_INFINITY, f64::max);
            let x = min_x.min(parent_rect.x);
            let w = (max_x.max(parent_rect.right()) - x).max(1.0);
            Rect::new(x, y, w, thickness)
        };
        Some((target_index, slot_rect, horizontal))
    }

    pub(super) fn update_node_drag(&mut self, edit: &mut NodeDragEdit, at_screen: [f32; 2]) -> bool {
        let dx_screen = at_screen[0] - edit.start_screen[0];
        let dy_screen = at_screen[1] - edit.start_screen[1];
        if (dx_screen * dx_screen + dy_screen * dy_screen).sqrt() <= DRAG_SLOP_PX {
            return false;
        }
        let world = self.camera.point_at_screen(at_screen);
        let delta = Point::new(world.x - edit.start_world.x, world.y - edit.start_world.y);
        let parent_kind = edit.parent_kind;
        let parent_is_layout = parent_kind.is_some_and(ElementKind::is_layout_container);

        let detach_candidate = if parent_is_layout
            && parent_kind != Some(ElementKind::Canvas)
            && (edit.alt_held
                || edit
                    .parent_rect
                    .is_none_or(|rect| !rect.contains(world)))
        {
            self.detach_canvas_for(edit, world)
        } else {
            None
        };

        if let Some((canvas, rect)) = detach_candidate {
            // Preview by offsetting the node inside its layout, and highlight the canvas target.
            self.reset_preview_props(edit);
            let _ = self.scene.set_prop(
                edit.node,
                PropName::Dx,
                PropValue::Number(edit.orig_dx.unwrap_or(0.0) + delta.x),
            );
            let _ = self.scene.set_prop(
                edit.node,
                PropName::Dy,
                PropValue::Number(edit.orig_dy.unwrap_or(0.0) + delta.y),
            );
            self.reflow_preview();
            edit.mode = NodeDragMode::Detach { canvas, delta };
            self.drag_overlay = Some(DragOverlay::DetachTarget { rect });
            return true;
        }

        if parent_kind == Some(ElementKind::Canvas) {
            self.reset_preview_props(edit);
            let _ = self.scene.set_prop(
                edit.node,
                PropName::X,
                PropValue::Number(edit.orig_x.unwrap_or(0.0) + delta.x),
            );
            let _ = self.scene.set_prop(
                edit.node,
                PropName::Y,
                PropValue::Number(edit.orig_y.unwrap_or(0.0) + delta.y),
            );
            self.reflow_preview();
            edit.mode = NodeDragMode::CanvasMove { delta };
            self.drag_overlay = None;
            return true;
        }

        if let Some((target_index, slot_rect, horizontal)) = self.reorder_target_for(edit, world) {
            let from_index = edit.from_index;
            if from_index.is_some_and(|from| from != target_index) {
                self.reset_preview_props(edit);
                self.reflow_preview();
                edit.mode = NodeDragMode::Reorder { target_index };
                self.drag_overlay = Some(DragOverlay::DropSlot {
                    rect: slot_rect,
                    horizontal,
                });
                return true;
            }
        }

        self.reset_preview_props(edit);
        let _ = self.scene.set_prop(
            edit.node,
            PropName::Dx,
            PropValue::Number(edit.orig_dx.unwrap_or(0.0) + delta.x),
        );
        let _ = self.scene.set_prop(
            edit.node,
            PropName::Dy,
            PropValue::Number(edit.orig_dy.unwrap_or(0.0) + delta.y),
        );
        self.reflow_preview();
        edit.mode = NodeDragMode::Nudge { delta };
        self.drag_overlay = None;
        true
    }

    pub(super) fn finish_node_drag(
        &mut self,
        edit: NodeDragEdit,
        at_screen: [f32; 2],
        tx: &mut Tx,
    ) {
        let world = self.camera.point_at_screen(at_screen);
        let _delta = Point::new(world.x - edit.start_world.x, world.y - edit.start_world.y);
        match edit.mode {
            NodeDragMode::Undecided => {
                self.restore_after_failed_edit();
            }
            NodeDragMode::Nudge { delta } => {
                let Some(loc) = edit.loc.clone() else {
                    self.restore_after_failed_edit();
                    return;
                };
                let mut ops = Vec::new();
                let dx = round_tenth(delta.x);
                let dy = round_tenth(delta.y);
                if dx.abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: loc.clone(),
                        name: "dx".to_owned(),
                        value: PropPatchValue::Number(round_tenth(edit.orig_dx.unwrap_or(0.0) + dx)),
                    });
                }
                if dy.abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: loc.clone(),
                        name: "dy".to_owned(),
                        value: PropPatchValue::Number(round_tenth(edit.orig_dy.unwrap_or(0.0) + dy)),
                    });
                }
                if ops.is_empty() {
                    self.restore_after_failed_edit();
                    return;
                }
                self.apply_ops(ops, tx);
            }
            NodeDragMode::Reorder { target_index } => {
                let (Some(container), Some(from_index)) = (edit.parent_loc.clone(), edit.from_index) else {
                    self.restore_after_failed_edit();
                    return;
                };
                if from_index == target_index {
                    self.restore_after_failed_edit();
                    return;
                }
                self.apply_ops(
                    vec![PatchOp::ReorderChild {
                        container,
                        from_index,
                        to_index: target_index,
                    }],
                    tx,
                );
            }
            NodeDragMode::Detach { canvas, delta } => {
                let (Some(loc), Some(canvas_loc), Some(parent)) = (
                    edit.loc.clone(),
                    self.scene
                        .node(canvas)
                        .and_then(|node| node.source().map(|source| source.loc.clone())),
                    edit.parent,
                ) else {
                    self.restore_after_failed_edit();
                    return;
                };
                let _ = parent;
                let origin = self
                    .layout
                    .get(canvas)
                    .map(|entry| entry.content_rect)
                    .unwrap_or(Rect::new(0.0, 0.0, 0.0, 0.0));
                let target_x = edit.start_rect.x + delta.x;
                let target_y = edit.start_rect.y + delta.y;
                let x = round_tenth(target_x - origin.x);
                let y = round_tenth(target_y - origin.y);
                self.apply_ops(
                    vec![PatchOp::DetachToCanvas {
                        target: loc,
                        canvas: canvas_loc,
                        x,
                        y,
                    }],
                    tx,
                );
            }
            NodeDragMode::CanvasMove { delta } => {
                let Some(loc) = edit.loc.clone() else {
                    self.restore_after_failed_edit();
                    return;
                };
                let mut ops = Vec::new();
                let dx = round_tenth(delta.x);
                let dy = round_tenth(delta.y);
                if dx.abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: loc.clone(),
                        name: "x".to_owned(),
                        value: PropPatchValue::Number(round_tenth(edit.orig_x.unwrap_or(0.0) + dx)),
                    });
                }
                if dy.abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: loc,
                        name: "y".to_owned(),
                        value: PropPatchValue::Number(round_tenth(edit.orig_y.unwrap_or(0.0) + dy)),
                    });
                }
                if ops.is_empty() {
                    self.restore_after_failed_edit();
                    return;
                }
                self.apply_ops(ops, tx);
            }
        }
    }

    pub(super) fn open_inline_edit(&mut self, node: NodeId, tx: &mut Tx) -> bool {
        let Some(node_ref) = self.scene.node(node).cloned() else {
            return false;
        };
        if !is_text_editable_kind(node_ref.kind()) {
            return false;
        }
        let Some(loc) = node_ref.source().map(|source| source.loc.clone()) else {
            return false;
        };
        if self.inline_edit.is_some() {
            self.commit_inline_edit(tx);
        }
        let mut text = self.scene.text_content(node);
        if text.is_empty() {
            if let Some(label) = node_ref.prop(&PropName::Label).and_then(PropValue::as_str) {
                text = label.to_owned();
            } else if let Some(title) = node_ref.prop(&PropName::Title).and_then(PropValue::as_str) {
                text = title.to_owned();
            }
        }
        let mut text_edit = TextEdit::new(text);
        let len = text_edit.text.len();
        text_edit.set_selection(0, len);
        self.inline_edit = Some(InlineEditState {
            node,
            loc,
            text_edit,
        });
        tx.focus_when_shown("inline-text-input", true);
        tx.instant();
        true
    }

    pub(super) fn commit_inline_edit(&mut self, tx: &mut Tx) {
        let Some(editor) = self.inline_edit.take() else {
            return;
        };
        let text = editor.text_edit.text.clone();
        self.apply_ops(
            vec![PatchOp::SetTextContent {
                target: editor.loc,
                text,
            }],
            tx,
        );
        tx.focus("canvas-viewport", false);
        tx.instant();
    }

    pub(super) fn cancel_inline_edit(&mut self, tx: &mut Tx) {
        if self.inline_edit.take().is_some() {
            tx.focus("canvas-viewport", false);
            tx.instant();
        }
    }

    pub(super) fn reset_selected_offsets(&mut self, tx: &mut Tx) -> bool {
        let nodes = self.selected_nodes();
        let mut ops = Vec::new();
        for node in nodes {
            let Some(loc) = self
                .scene
                .node(node)
                .and_then(|node| node.source().map(|source| source.loc.clone()))
            else {
                continue;
            };
            ops.push(PatchOp::RemoveProp {
                target: loc.clone(),
                name: "dx".to_owned(),
            });
            ops.push(PatchOp::RemoveProp {
                target: loc,
                name: "dy".to_owned(),
            });
        }
        if ops.is_empty() {
            return false;
        }
        self.apply_ops(ops, tx)
    }

    pub(super) fn delete_selected(&mut self, tx: &mut Tx) -> bool {
        let nodes = self.selected_nodes();
        let mut grouped: BTreeMap<String, Vec<SourceLoc>> = BTreeMap::new();
        for node in nodes {
            let Some(node_ref) = self.scene.node(node) else {
                continue;
            };
            let Some(loc) = node_ref.source().map(|source| source.loc.clone()) else {
                continue;
            };
            grouped.entry(loc.file.clone()).or_default().push(loc);
        }
        let mut changed = false;
        for (_, locs) in grouped {
            let ops = locs
                .into_iter()
                .map(|target| PatchOp::DeleteNode { target })
                .collect();
            changed |= self.apply_ops(ops, tx);
        }
        changed
    }

    fn insert_parent(&self) -> Option<SourceLoc> {
        for id in self.selected_nodes() {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if node.kind().is_layout_container()
                && let Some(loc) = node.source().map(|source| source.loc.clone())
            {
                return Some(loc);
            }
            if let Some(parent) = self.scene.parent(id)
                && let Some(parent_node) = self.scene.node(parent)
                && parent_node.kind().is_layout_container()
                && let Some(loc) = parent_node.source().map(|source| source.loc.clone())
            {
                return Some(loc);
            }
        }
        for id in self.scene.descendants(NodeId::ROOT) {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if node.kind().is_layout_container()
                && let Some(loc) = node.source().map(|source| source.loc.clone())
            {
                return Some(loc);
            }
        }
        None
    }

    fn arrow_bind_endpoints(&self) -> Option<(String, String)> {
        let mut candidates: Vec<String> = Vec::new();
        for id in self.selected_nodes() {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if !matches!(
                node.kind(),
                ElementKind::Arrow
                    | ElementKind::Root
                    | ElementKind::TextNode
                    | ElementKind::Row
                    | ElementKind::Col
                    | ElementKind::Grid
                    | ElementKind::Flow
                    | ElementKind::Canvas
                    | ElementKind::Frame
                    | ElementKind::Table
            ) && let Some(public_id) = node.public_id()
            {
                candidates.push(public_id.to_owned());
            }
        }
        if candidates.len() < 2 {
            candidates.clear();
            for id in self.scene.descendants(NodeId::ROOT) {
                let Some(node) = self.scene.node(id) else {
                    continue;
                };
                if !matches!(
                    node.kind(),
                    ElementKind::Arrow
                        | ElementKind::Root
                        | ElementKind::TextNode
                        | ElementKind::Row
                        | ElementKind::Col
                        | ElementKind::Grid
                        | ElementKind::Flow
                        | ElementKind::Canvas
                        | ElementKind::Frame
                        | ElementKind::Table
                ) && let Some(public_id) = node.public_id()
                {
                    candidates.push(public_id.to_owned());
                }
            }
        }
        let first = candidates.first()?.clone();
        let second = candidates.get(1).cloned().unwrap_or_else(|| first.clone());
        Some((first, second))
    }

    pub(super) fn insert_toolbar_node(&mut self, kind: ElementKind, tx: &mut Tx) -> bool {
        let Some(parent_loc) = self.insert_parent() else {
            self.show_toast("Add node failed: no layout container in the scene");
            tx.instant();
            return false;
        };
        let jsx = match kind {
            ElementKind::Box => "<box w={120} h={80} />".to_owned(),
            ElementKind::Note => "<note title=\"Note\">New note</note>".to_owned(),
            ElementKind::Frame => "<frame title=\"Frame\" w={240} h={160} />".to_owned(),
            ElementKind::Arrow => {
                let Some((from, to)) = self.arrow_bind_endpoints() else {
                    self.show_toast("Add arrow failed: no nodes to bind");
                    tx.instant();
                    return false;
                };
                let source = self
                    .source_path_for(&parent_loc)
                    .and_then(|path| fs::read_to_string(path).ok())
                    .unwrap_or_default();
                let id = generate_readable_id(&source, &format!("{from}-to-{to}"));
                format!("<arrow id=\"{id}\" from=\"{from}\" to=\"{to}\" />")
            }
            _ => return false,
        };
        self.apply_ops(
            vec![PatchOp::InsertChild {
                parent: parent_loc,
                index: None,
                jsx,
            }],
            tx,
        )
    }
}

fn overlay_handle_el(
    key: String,
    center: Point,
    size: f64,
    fill: Color,
    border: Color,
) -> El {
    el()
        .key(key)
        .absolute(
            (center.x - size * 0.5) as f32,
            (center.y - size * 0.5) as f32,
        )
        .size(size as f32, size as f32)
        .radius((size * 0.25) as f32)
        .fill(fill)
        .border(1.0, border)
}

pub(super) fn render_world_overlays(
    s: &ViewerState,
    tokens: &'static ThemeTokens,
) -> Vec<El> {
    let mut out = Vec::new();
    let scale = f64::from(s.camera.scale().max(0.15));
    let size = (HANDLE_SCREEN_PX / scale).max(3.0);
    let selection = rune_color(tokens.selection);
    let surface = rune_color(tokens.surface);
    let border = rune_color(tokens.border);

    // Gap handles for row/col/grid containers.
    for handle in s.gap_handles() {
        out.push(overlay_handle_el(
            format!("gap-handle-{}-{}", handle.container.raw(), handle.index),
            handle.center,
            size * 0.85,
            rune_color(tokens.muted).alpha(0.85),
            surface,
        ));
    }

    if let Some(selected) = s.selected_single_node()
        && let Some(node) = s.scene.node(selected)
    {
        if node.kind() == ElementKind::Arrow {
            if let Some((start, end, mid)) = s.arrow_handle_points(selected) {
                for (kind, point, label) in [
                    (ArrowHandleKind::From, start, "from"),
                    (ArrowHandleKind::To, end, "to"),
                    (ArrowHandleKind::Bend, mid, "bend"),
                ] {
                    let _ = kind;
                    out.push(overlay_handle_el(
                        format!("arrow-handle-{label}-{}", selected.raw()),
                        point,
                        size * 1.1,
                        selection,
                        surface,
                    ));
                }
            }
        } else if is_resizable_kind(node.kind())
            && let Some(entry) = s.layout.get(selected)
        {
            for dir in ALL_RESIZE_HANDLES {
                out.push(overlay_handle_el(
                    format!("resize-handle-{}-{}", dir.as_str(), selected.raw()),
                    dir.point(entry.rect),
                    size,
                    surface,
                    selection,
                ));
            }
        }
    }

    if let Some(overlay) = &s.drag_overlay {
        match overlay {
            DragOverlay::DropSlot { rect, horizontal } => {
                let _ = horizontal;
                out.push(
                    el()
                        .key("drop-slot")
                        .absolute(rect.x as f32, rect.y as f32)
                        .size(rect.w.max(1.0) as f32, rect.h.max(1.0) as f32)
                        .radius(2.0)
                        .fill(selection)
                        .border(1.0, surface),
                );
            }
            DragOverlay::DetachTarget { rect } => {
                out.push(
                    el()
                        .key("detach-target")
                        .absolute(rect.x as f32, rect.y as f32)
                        .size(rect.w.max(0.0) as f32, rect.h.max(0.0) as f32)
                        .radius(4.0)
                        .fill(selection.alpha(0.08))
                        .border(2.0, selection),
                );
            }
            DragOverlay::ArrowSnap { rect } => {
                out.push(
                    el()
                        .key("arrow-snap")
                        .absolute(rect.x as f32, rect.y as f32)
                        .size(rect.w.max(0.0) as f32, rect.h.max(0.0) as f32)
                        .radius(4.0)
                        .fill(selection.alpha(0.08))
                        .border(2.0, selection),
                );
            }
        }
    }

    if let Some(editor) = &s.inline_edit {
        let rect = s
            .layout
            .get(editor.node)
            .map(|entry| entry.rect)
            .unwrap_or_else(|| Rect::new(0.0, 0.0, 160.0, 28.0));
        let (font_size, weight) = s
            .layout
            .get(editor.node)
            .and_then(|entry| entry.text_lines.first())
            .map(|line| (line.font_size as f32, line.weight as f32))
            .unwrap_or((14.0, 400.0));
        let font = TextStyle::new(font_size.max(10.0), weight);
        let w = rect.w.max(160.0) as f32;
        let h = rect.h.max(28.0) as f32;
        let input = text_input(&editor.text_edit, font)
            .key("inline-text-input")
            .role("textbox")
            .absolute(rect.x as f32, rect.y as f32)
            .size(w, h)
            .single_line()
            .fill(surface)
            .border(2.0, selection)
            .radius(4.0)
            .color(rune_color(tokens.text))
            .on_edit_opt(|s: &mut ViewerState| {
                s.inline_edit.as_mut().map(|editor| &mut editor.text_edit)
            })
            .on_submit(|s: &mut ViewerState, tx: &mut Tx| s.commit_inline_edit(tx))
            .on_input_key(|s: &mut ViewerState, event: &KeyEvent, tx: &mut Tx| match event.key {
                Key::Enter => {
                    s.commit_inline_edit(tx);
                    true
                }
                Key::Escape => {
                    s.cancel_inline_edit(tx);
                    true
                }
                _ => false,
            });
        out.push(input);
    }

    let _ = border;
    out
}

pub(super) fn render_toast(s: &ViewerState, tokens: &'static ThemeTokens) -> Option<El> {
    let toast = s.toast.as_ref()?;
    let yellow = tokens.palette.yellow;
    Some(
        el()
            .key("toast")
            .absolute(12.0, 92.0)
            .px(12.0)
            .py(8.0)
            .radius(6.0)
            .fill(rune_color(yellow.soft))
            .border(1.0, rune_color(yellow.solid))
            .wheel_passes_below()
            .child(
                rune::text(toast.clone())
                    .key("toast-text")
                    .font(TextStyle::new(12.0, 500.0))
                    .color(rune_color(yellow.text)),
            ),
    )
}

