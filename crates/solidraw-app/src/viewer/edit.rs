//! Interactive canvas editing: gesture handling, semantic TSX writeback, undo/redo,
//! inline text editing, and edit overlays.

use std::{
    collections::hash_map::DefaultHasher,
    collections::{BTreeMap, BTreeSet},
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
};

use rune::{
    Anim, AnimExt, Color, Curve, Easing, El, Key, KeyEvent, Mods, TextEdit, TextStyle, Tx, el,
    text_input,
};
use solidraw_core::{
    CubicBezier, ElementKind, NodeId, Path as ScenePath, PathSegment, Point, PropName, PropValue,
    Rect, SourceLoc, ThemeTokens,
};
use solidraw_layout::Turn;
use solidraw_tsx::{PatchError, PatchOp, PropPatchValue, apply_patch, generate_readable_id};

use super::{ViewerState, rune_color, turn::Place};

pub(super) const HANDLE_SCREEN_PX: f64 = 9.0;
const HANDLE_HIT_PX: f64 = 9.0;
pub(super) const DRAG_SLOP_PX: f32 = 3.0;
const TOAST_SECONDS: f32 = 2.0;

pub(super) struct InlineEditState {
    pub node: NodeId,
    pub loc: SourceLoc,
    pub public_id: Option<String>,
    /// Prop the text was loaded from (`label`/`title`); `None` means literal children.
    pub prop: Option<String>,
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

    fn invalidate(&mut self) {
        self.entries.clear();
        self.cursor = 0;
    }
}

/// A layout rectangle and the turn it is drawn with.
#[derive(Clone, Copy)]
pub(super) struct DrawnRect {
    rect: Rect,
    turn: Turn,
}

impl DrawnRect {
    fn place(&self, element: El) -> El {
        let rect = self.rect;
        self.turn.place(
            element,
            Rect::new(rect.x, rect.y, rect.w.max(1.0), rect.h.max(1.0)),
        )
    }
}

pub(super) enum DragOverlay {
    DropSlot { rect: DrawnRect, horizontal: bool },
    DetachTarget { rect: DrawnRect },
    ArrowSnap { rect: DrawnRect },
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
            ResizeDir::E
                | ResizeDir::W
                | ResizeDir::Ne
                | ResizeDir::Nw
                | ResizeDir::Se
                | ResizeDir::Sw
        )
    }

    fn affects_height(self) -> bool {
        matches!(
            self,
            ResizeDir::N
                | ResizeDir::S
                | ResizeDir::Ne
                | ResizeDir::Nw
                | ResizeDir::Se
                | ResizeDir::Sw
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

fn resize_handles_for(rect: Rect, scale: f32) -> Vec<ResizeDir> {
    let min_px = HANDLE_HIT_PX * 2.0;
    let w_px = rect.w * f64::from(scale);
    let h_px = rect.h * f64::from(scale);
    let can_w = w_px > min_px;
    let can_h = h_px > min_px;
    ALL_RESIZE_HANDLES
        .into_iter()
        .filter(|dir| {
            let needs_w = dir.affects_width();
            let needs_h = dir.affects_height();
            (!needs_w || can_w) && (!needs_h || can_h)
        })
        .collect()
}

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
    start_screen: [f32; 2],
    moved: bool,
    start_world: Point,
    start_w: f64,
    start_h: f64,
    current_w: f64,
    current_h: f64,
    canvas_child: bool,
    /// The turn the node is drawn with, and the part of it that is its own.
    turn: Turn,
    own_turn: Turn,
    start_x: f64,
    start_y: f64,
    orig_x: Option<f64>,
    orig_y: Option<f64>,
    current_x: Option<f64>,
    current_y: Option<f64>,
}

pub(super) struct GapDragState {
    pub container: NodeId,
    pub loc: SourceLoc,
    horizontal: bool,
    start_screen: [f32; 2],
    moved: bool,
    start_world: Point,
    turn: Turn,
    start_gap: f64,
    current_gap: f64,
}

pub(super) struct ArrowDragState {
    pub arrow: NodeId,
    pub loc: SourceLoc,
    pub which: ArrowHandleKind,
    start_screen: [f32; 2],
    moved: bool,
    /// Where the pointer last was.
    pointer: Point,
    pub target_box: Option<NodeId>,
    pub target_point: Option<(f64, f64)>,
    pub missing_id: bool,
    pub bent: bool,
    pub waypoint_mode: bool,
    /// Waypoints in the parent's coordinates: the authored ones, with the dragged one applied.
    waypoints: Vec<(f64, f64)>,
    /// Which of `waypoints` the bend handle moves.
    waypoint_index: usize,
    orig_prop: Option<PropValue>,
}

pub(super) struct NodeDragEdit {
    pub node: NodeId,
    pub loc: Option<SourceLoc>,
    pub parent: Option<NodeId>,
    pub parent_loc: Option<SourceLoc>,
    pub parent_kind: Option<ElementKind>,
    pub parent_rect: Option<Rect>,
    /// The turn the parent is drawn with: sibling rectangles and offsets are inside it.
    parent_turn: Turn,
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

impl NodeDragEdit {
    pub(super) fn update_live_mods(&mut self, mods: Mods) {
        self.alt_held = self.alt_held || mods.alt || mods.cmd || mods.ctrl;
    }
}

#[derive(Clone)]
struct SiblingInfo {
    node: NodeId,
    element_index: usize,
    rect: Option<Rect>,
}

pub(super) enum NodeDragMode {
    Undecided,
    Nudge { delta: Point },
    Reorder { target_index: usize },
    Detach { canvas: NodeId, delta: Point },
    CanvasMove { delta: Point },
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

fn target_index_for_boundary(
    remaining_all: &[&SiblingInfo],
    ordered_rects: &[&SiblingInfo],
    pos: usize,
) -> Option<usize> {
    if ordered_rects.is_empty() {
        return None;
    }
    if pos == 0 {
        let first = ordered_rects[0].node;
        Some(
            remaining_all
                .iter()
                .position(|sibling| sibling.node == first)
                .unwrap_or(0),
        )
    } else if pos >= ordered_rects.len() {
        Some(remaining_all.len())
    } else {
        let next = ordered_rects[pos].node;
        Some(
            remaining_all
                .iter()
                .position(|sibling| sibling.node == next)
                .unwrap_or(pos),
        )
    }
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

fn point_prop(value: &PropValue) -> Option<Point> {
    let (x, y) = match value {
        PropValue::Object(fields) => (fields.get("x")?.as_f64()?, fields.get("y")?.as_f64()?),
        PropValue::Array(values) => match values.as_slice() {
            [x, y] => (x.as_f64()?, y.as_f64()?),
            _ => return None,
        },
        _ => return None,
    };
    Some(Point::new(x, y))
}

fn segment_distance(a: Point, b: Point, point: Point) -> f64 {
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let length_sq = dx * dx + dy * dy;
    if length_sq <= 1e-9 {
        return point_distance(a, point);
    }
    let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / length_sq;
    point_distance(a.lerp(b, t.clamp(0.0, 1.0)), point)
}

/// Pick the waypoint that a bend handle at `handle` moves, inserting one on the nearest leg
/// when none of several is under the handle. All points share one coordinate space.
fn grab_waypoint(
    waypoints: &mut Vec<Point>,
    start: Point,
    end: Point,
    handle: Point,
    tolerance: f64,
) -> usize {
    if waypoints.len() == 1 {
        return 0;
    }
    if let Some(index) = waypoints
        .iter()
        .position(|point| point_distance(*point, handle) <= tolerance)
    {
        return index;
    }
    let corners: Vec<Point> = std::iter::once(start)
        .chain(waypoints.iter().copied())
        .chain(std::iter::once(end))
        .collect();
    let index = corners
        .windows(2)
        .map(|leg| segment_distance(leg[0], leg[1], handle))
        .enumerate()
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .map_or(0, |(index, _)| index);
    waypoints.insert(index, handle);
    index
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
        ElementKind::Box
            | ElementKind::Text
            | ElementKind::Note
            | ElementKind::Th
            | ElementKind::Td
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
                if let Some(source) =
                    self.scene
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
        let next = self.toast_seq.get().wrapping_add(1).max(1);
        self.toast_seq.set(next);
    }

    pub(super) fn reconcile_inline_edit(&mut self) {
        let Some(editor) = self.inline_edit.as_ref() else {
            return;
        };
        let public_id = editor.public_id.clone();
        let loc = editor.loc.clone();
        let found = public_id
            .and_then(|id| {
                let node_id = self.scene.node_by_id(&id)?;
                let node = self.scene.node(node_id)?;
                Some((node_id, node.source()?.loc.clone()))
            })
            .or_else(|| {
                self.scene.nodes().find_map(|node| {
                    let source = node.source()?;
                    (source.loc == loc).then(|| (node.id(), source.loc.clone()))
                })
            });
        match found {
            Some((node_id, new_loc)) => {
                if let Some(editor) = self.inline_edit.as_mut() {
                    editor.node = node_id;
                    editor.loc = new_loc;
                }
            }
            None => self.inline_edit = None,
        }
    }

    pub(super) fn clear_inline_edit(&mut self) {
        self.inline_edit = None;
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
            tx.animated();
            return false;
        };
        let source = match fs::read_to_string(&path) {
            Ok(source) => source,
            Err(error) => {
                self.restore_after_failed_edit();
                self.show_toast(format!("Edit not written: {error}"));
                tx.animated();
                return false;
            }
        };
        if self.engine.is_loaded_source(&path, &source) == Some(false) {
            // The spans in `ops` belong to another revision and could hit a different element.
            self.restore_after_failed_edit();
            self.reload_from_disk();
            self.show_toast("Edit not written: the file changed on disk");
            tx.animated();
            return false;
        }
        let output = match apply_patch(&source, &ops) {
            Ok(output) => output,
            Err(error) => {
                self.restore_after_failed_edit();
                self.show_toast(patch_error_message(&error));
                tx.animated();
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
            tx.animated();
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
        let current = match fs::read_to_string(&entry.path) {
            Ok(current) => current,
            Err(error) => {
                self.show_toast(format!("Undo refused: cannot read file ({error})"));
                self.history.invalidate();
                tx.animated();
                return false;
            }
        };
        if current != entry.after {
            self.show_toast("Undo refused: the file changed on disk");
            self.history.invalidate();
            tx.animated();
            return false;
        }
        let snapshot = self.selection_snapshot();
        if let Err(error) = fs::write(&entry.path, &entry.before) {
            self.show_toast(format!("Undo failed: {error}"));
            tx.animated();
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
        let current = match fs::read_to_string(&entry.path) {
            Ok(current) => current,
            Err(error) => {
                self.show_toast(format!("Redo refused: cannot read file ({error})"));
                self.history.invalidate();
                tx.animated();
                return false;
            }
        };
        if current != entry.before {
            self.show_toast("Redo refused: the file changed on disk");
            self.history.invalidate();
            tx.animated();
            return false;
        }
        let snapshot = self.selection_snapshot();
        if let Err(error) = fs::write(&entry.path, &entry.after) {
            self.show_toast(format!("Redo failed: {error}"));
            tx.animated();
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
            .find(|node| node.source().is_some_and(|source| &source.loc == loc))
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

    fn turn_of(&self, id: NodeId) -> Turn {
        Turn::of(&self.scene, &self.layout, id)
    }

    /// Where the inline editor of `node` goes. It stays upright, centered on a turned node.
    pub(super) fn inline_edit_rect(&self, node: NodeId) -> Rect {
        let Some(rect) = self.layout.get(node).map(|entry| entry.rect) else {
            return Rect::new(0.0, 0.0, 160.0, 28.0);
        };
        let turn = self.turn_of(node);
        if turn.is_none() {
            return rect;
        }
        let center = turn.point(rect.center());
        Rect::new(
            center.x - rect.w * 0.5,
            center.y - rect.h * 0.5,
            rect.w,
            rect.h,
        )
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
                if matches!(
                    child_node.kind(),
                    ElementKind::Arrow | ElementKind::TextNode
                ) {
                    continue;
                }
                if let Some(entry) = self.layout.get(*child) {
                    rects.push((*child, entry.rect));
                }
            }
            let turn = self.turn_of(id);
            for (index, pair) in rects.windows(2).enumerate() {
                let (_, a) = pair[0];
                let (_, b) = pair[1];
                let horizontal =
                    horizontal_mode.unwrap_or_else(|| (b.x - a.x).abs() >= (b.y - a.y).abs());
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
                    center: turn.point(center),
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

    fn is_descendant_of(&self, node: NodeId, ancestor: NodeId) -> bool {
        let mut cursor = Some(node);
        while let Some(current) = cursor {
            if current == ancestor {
                return true;
            }
            cursor = self.scene.parent(current);
        }
        false
    }

    pub(super) fn hit_edit_handle(&self, at_screen: [f32; 2]) -> Option<EditHandle> {
        let world = self.camera.point_at_screen(at_screen);
        let tol = self.handle_tol();
        let mut best: Option<(f64, EditHandle)> = None;

        if let Some(selected) = self.selected_single_node()
            && let Some(node) = self.scene.node(selected)
        {
            let turn = self.turn_of(selected);
            if node.kind() == ElementKind::Arrow
                && let Some((start, end, mid)) = self.arrow_handle_points(selected)
            {
                for (which, point) in [
                    (ArrowHandleKind::From, start),
                    (ArrowHandleKind::To, end),
                    (ArrowHandleKind::Bend, mid),
                ] {
                    let dist = point_distance(turn.point(point), world);
                    if dist <= tol && best.as_ref().is_none_or(|(current, _)| dist < *current) {
                        best = Some((
                            dist,
                            EditHandle::Arrow {
                                arrow: selected,
                                which,
                            },
                        ));
                    }
                }
            }
            if is_resizable_kind(node.kind())
                && let Some(entry) = self.layout.get(selected)
            {
                for dir in resize_handles_for(entry.rect, self.camera.scale()) {
                    let point = turn.point(dir.point(entry.rect));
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
            && self.is_descendant_of(hit, *container)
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
        let canvas_child = self
            .scene
            .parent(node)
            .and_then(|parent| self.scene.node(parent))
            .is_some_and(|parent| parent.kind() == ElementKind::Canvas);
        Some(ResizeDragState {
            node,
            loc,
            dir,
            start_screen: at_screen,
            moved: false,
            start_world: self.camera.point_at_screen(at_screen),
            start_w: rect.w,
            start_h: rect.h,
            current_w: rect.w,
            current_h: rect.h,
            canvas_child,
            turn: self.turn_of(node),
            own_turn: Turn::own(&self.scene, &self.layout, node),
            start_x: rect.x,
            start_y: rect.y,
            orig_x: prop_number(node_ref, &PropName::X),
            orig_y: prop_number(node_ref, &PropName::Y),
            current_x: None,
            current_y: None,
        })
    }

    pub(super) fn update_resize(
        &mut self,
        state: &mut ResizeDragState,
        at_screen: [f32; 2],
    ) -> bool {
        if !state.moved {
            let dx = at_screen[0] - state.start_screen[0];
            let dy = at_screen[1] - state.start_screen[1];
            if dx * dx + dy * dy <= DRAG_SLOP_PX * DRAG_SLOP_PX {
                return false;
            }
            state.moved = true;
        }
        let world = self.camera.point_at_screen(at_screen);
        // The size grows along the node's own sides.
        let Point { x: dx, y: dy } = state.turn.undo_vector(Point::new(
            world.x - state.start_world.x,
            world.y - state.start_world.y,
        ));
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
        // Follow the clamped size, so the opposite edge stays where it is.
        let (next_x, next_y) = if !state.canvas_child {
            (None, None)
        } else if state.own_turn.is_none() {
            (
                (state.dir.sign_x() < 0.0)
                    .then(|| round_tenth(state.orig_x.unwrap_or(0.0) + state.start_w - w)),
                (state.dir.sign_y() < 0.0)
                    .then(|| round_tenth(state.orig_y.unwrap_or(0.0) + state.start_h - h)),
            )
        } else {
            // The node turns about its center, which moves half of the growth along the turned
            // side.
            let grown = |affected: bool, now: f64, start: f64| {
                if affected { now - start } else { 0.0 }
            };
            let dw = grown(state.dir.affects_width(), w, state.start_w);
            let dh = grown(state.dir.affects_height(), h, state.start_h);
            let center = state.own_turn.vector(Point::new(
                state.dir.sign_x() * dw * 0.5,
                state.dir.sign_y() * dh * 0.5,
            ));
            (
                Some(round_tenth(
                    state.orig_x.unwrap_or(0.0) + center.x - dw * 0.5,
                )),
                Some(round_tenth(
                    state.orig_y.unwrap_or(0.0) + center.y - dh * 0.5,
                )),
            )
        };
        let unchanged = (w - state.current_w).abs() < 1e-6
            && (h - state.current_h).abs() < 1e-6
            && (next_x.is_none()
                || (next_x.unwrap() - state.current_x.unwrap_or(f64::NAN)).abs() < 1e-6)
            && (next_y.is_none()
                || (next_y.unwrap() - state.current_y.unwrap_or(f64::NAN)).abs() < 1e-6);
        if unchanged {
            return false;
        }
        state.current_w = w;
        state.current_h = h;
        if state.dir.affects_width() {
            let _ = self
                .scene
                .set_prop(state.node, PropName::W, PropValue::Number(w));
        }
        if state.dir.affects_height() {
            let _ = self
                .scene
                .set_prop(state.node, PropName::H, PropValue::Number(h));
        }
        if let Some(x) = next_x {
            state.current_x = Some(x);
            let _ = self
                .scene
                .set_prop(state.node, PropName::X, PropValue::Number(x));
        }
        if let Some(y) = next_y {
            state.current_y = Some(y);
            let _ = self
                .scene
                .set_prop(state.node, PropName::Y, PropValue::Number(y));
        }
        self.reflow_preview();
        true
    }

    pub(super) fn finish_resize(&mut self, state: ResizeDragState, tx: &mut Tx) {
        if !state.moved {
            self.restore_after_failed_edit();
            return;
        }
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
        if state.canvas_child {
            if let Some(x) = state.current_x {
                let original = state.orig_x.unwrap_or(state.start_x);
                if (x - original).abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: state.loc.clone(),
                        name: "x".to_owned(),
                        value: PropPatchValue::Number(x),
                    });
                }
            }
            if let Some(y) = state.current_y {
                let original = state.orig_y.unwrap_or(state.start_y);
                if (y - original).abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: state.loc.clone(),
                        name: "y".to_owned(),
                        value: PropPatchValue::Number(y),
                    });
                }
            }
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
            start_screen: at_screen,
            moved: false,
            start_world: self.camera.point_at_screen(at_screen),
            turn: self.turn_of(container),
            start_gap,
            current_gap: start_gap,
        })
    }

    pub(super) fn update_gap(&mut self, state: &mut GapDragState, at_screen: [f32; 2]) -> bool {
        if !state.moved {
            let dx = at_screen[0] - state.start_screen[0];
            let dy = at_screen[1] - state.start_screen[1];
            if dx * dx + dy * dy <= DRAG_SLOP_PX * DRAG_SLOP_PX {
                return false;
            }
            state.moved = true;
        }
        let world = self.camera.point_at_screen(at_screen);
        let delta = state.turn.undo_vector(Point::new(
            world.x - state.start_world.x,
            world.y - state.start_world.y,
        ));
        let delta = if state.horizontal { delta.x } else { delta.y };
        let next = round_tenth((state.start_gap + delta).max(0.0));
        if (next - state.current_gap).abs() < 1e-6 {
            return false;
        }
        state.current_gap = next;
        let _ = self
            .scene
            .set_prop(state.container, PropName::Gap, PropValue::Number(next));
        self.reflow_preview();
        true
    }

    pub(super) fn finish_gap(&mut self, state: GapDragState, tx: &mut Tx) {
        if !state.moved || (state.current_gap - state.start_gap).abs() <= 1e-6 {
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
        at_screen: [f32; 2],
    ) -> Option<ArrowDragState> {
        let node = self.scene.node(arrow)?;
        let loc = node.source()?.loc.clone();
        let prop = match which {
            ArrowHandleKind::From => PropName::From,
            ArrowHandleKind::To => PropName::To,
            ArrowHandleKind::Bend => PropName::Bend,
        };
        let route = node.prop(&PropName::Route).and_then(PropValue::as_str);
        let has_waypoints = node.prop(&PropName::Waypoints).is_some();
        let waypoint_mode =
            which == ArrowHandleKind::Bend && !(route == Some("curve") && !has_waypoints);
        let mut waypoint_index = 0;
        let mut waypoints = Vec::new();
        if waypoint_mode {
            let origin = self.arrow_origin(arrow);
            // Kept as authored: only the waypoint being dragged gets new numbers.
            waypoints = node
                .prop(&PropName::Waypoints)
                .and_then(PropValue::as_array)
                .unwrap_or_default()
                .iter()
                .filter_map(point_prop)
                .collect();
            let mut in_scene: Vec<Point> = waypoints
                .iter()
                .map(|point| Point::new(point.x + origin.x, point.y + origin.y))
                .collect();
            let (start, end, mid) = self.arrow_handle_points(arrow)?;
            waypoint_index = grab_waypoint(&mut in_scene, start, end, mid, self.handle_tol());
            if in_scene.len() > waypoints.len() {
                let added = in_scene[waypoint_index];
                waypoints.insert(
                    waypoint_index,
                    Point::new(
                        round_tenth(added.x - origin.x),
                        round_tenth(added.y - origin.y),
                    ),
                );
            }
        }
        Some(ArrowDragState {
            arrow,
            loc,
            which,
            start_screen: at_screen,
            moved: false,
            pointer: self.camera.point_at_screen(at_screen),
            target_box: None,
            target_point: None,
            missing_id: false,
            bent: false,
            waypoint_mode,
            waypoints: waypoints.iter().map(|point| (point.x, point.y)).collect(),
            waypoint_index,
            orig_prop: node.prop(&prop).cloned(),
        })
    }

    /// Scene position of the coordinates an arrow's points are authored in.
    fn arrow_origin(&self, arrow: NodeId) -> Point {
        self.scene
            .parent(arrow)
            .and_then(|parent| self.layout.get(parent))
            .map(|entry| Point::new(entry.content_rect.x, entry.content_rect.y))
            .unwrap_or_default()
    }

    /// The element an arrow end dropped on `id` binds to: `id`, or the closest box, note or
    /// table around it that has a public id.
    fn arrow_target_for(&self, id: NodeId) -> NodeId {
        std::iter::successors(Some(id), |id| self.scene.parent(*id))
            .map_while(|id| self.scene.node(id))
            .take_while(|node| {
                node.id() == id
                    || matches!(
                        node.kind(),
                        ElementKind::Box
                            | ElementKind::Note
                            | ElementKind::Text
                            | ElementKind::Table
                            | ElementKind::Thead
                            | ElementKind::Tbody
                            | ElementKind::Tr
                            | ElementKind::Th
                            | ElementKind::Td
                    )
            })
            .find(|node| node.public_id().is_some_and(|id| !id.is_empty()))
            .map_or(id, |node| node.id())
    }

    fn box_at_world(&self, world: Point) -> Option<(NodeId, String, DrawnRect)> {
        for id in self
            .scene
            .descendants(NodeId::ROOT)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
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
            let Some(rect) = self.layout.get(id).map(|entry| entry.rect) else {
                continue;
            };
            if rect.contains(self.turn_of(id).undo_point(world)) {
                let target = self.arrow_target_for(id);
                let rect = DrawnRect {
                    rect: self.layout.get(target).map_or(rect, |entry| entry.rect),
                    turn: self.turn_of(target),
                };
                let public_id = self
                    .scene
                    .node(target)
                    .and_then(|node| node.public_id())
                    .unwrap_or_default()
                    .to_owned();
                return Some((target, public_id, rect));
            }
        }
        None
    }

    /// Apply an edit that puts a point of `arrow` at `world`. An arrow with a rotation of its own
    /// turns about the middle of its path, which the edit moves, so repeat until it settles.
    fn follow_pointer(
        &mut self,
        arrow: NodeId,
        world: Point,
        mut edit: impl FnMut(&mut Self, Point) -> bool,
    ) -> bool {
        let mut local = self.turn_of(arrow).undo_point(world);
        let mut changed = false;
        for _ in 0..32 {
            changed |= edit(self, local);
            let next = self.turn_of(arrow).undo_point(world);
            if point_distance(next, local) < 0.02 {
                break;
            }
            local = next;
        }
        changed
    }

    pub(super) fn update_arrow_drag(
        &mut self,
        state: &mut ArrowDragState,
        at_screen: [f32; 2],
    ) -> bool {
        if !state.moved {
            let dx = at_screen[0] - state.start_screen[0];
            let dy = at_screen[1] - state.start_screen[1];
            if dx * dx + dy * dy <= DRAG_SLOP_PX * DRAG_SLOP_PX {
                return false;
            }
            state.moved = true;
        }
        let world = self.camera.point_at_screen(at_screen);
        state.pointer = world;
        // The arrow's points are authored inside the turn it is drawn with.
        let local = self.turn_of(state.arrow).undo_point(world);
        match state.which {
            ArrowHandleKind::From | ArrowHandleKind::To => {
                let prop_name = if state.which == ArrowHandleKind::From {
                    PropName::From
                } else {
                    PropName::To
                };
                match self.box_at_world(world) {
                    Some((target_id, public_id, rect)) if !public_id.is_empty() => {
                        state.missing_id = false;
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
                    }
                    Some((_id, _empty, _rect)) => {
                        state.missing_id = true;
                        state.target_box = None;
                        state.target_point = None;
                        match &state.orig_prop {
                            Some(orig) => {
                                let _ = self.scene.set_prop(state.arrow, prop_name, orig.clone());
                            }
                            None => {
                                let _ = self.scene.remove_prop(state.arrow, prop_name);
                            }
                        }
                        self.reflow_preview();
                        self.drag_overlay = None;
                        true
                    }
                    None => {
                        state.missing_id = false;
                        let changed = state.target_box.is_some()
                            || state.target_point.is_some()
                            || self.drag_overlay.is_some();
                        state.target_box = None;
                        state.target_point = Some((local.x, local.y));
                        match &state.orig_prop {
                            Some(orig) => {
                                let _ = self.scene.set_prop(state.arrow, prop_name, orig.clone());
                            }
                            None => {
                                let _ = self.scene.remove_prop(state.arrow, prop_name);
                            }
                        }
                        self.reflow_preview();
                        self.drag_overlay = None;
                        changed
                    }
                }
            }
            ArrowHandleKind::Bend => self.follow_pointer(state.arrow, world, |s, local| {
                if state.waypoint_mode {
                    let origin = s.arrow_origin(state.arrow);
                    state.waypoints[state.waypoint_index] = (
                        round_tenth(local.x - origin.x),
                        round_tenth(local.y - origin.y),
                    );
                    state.bent = true;
                    let points = state
                        .waypoints
                        .iter()
                        .map(|(x, y)| {
                            PropValue::Object(BTreeMap::from([
                                ("x".to_owned(), PropValue::Number(*x)),
                                ("y".to_owned(), PropValue::Number(*y)),
                            ]))
                        })
                        .collect();
                    let _ = s.scene.set_prop(
                        state.arrow,
                        PropName::Waypoints,
                        PropValue::Array(points),
                    );
                    s.reflow_preview();
                    true
                } else {
                    let Some((start, end, _mid)) = s.arrow_handle_points(state.arrow) else {
                        return false;
                    };
                    let bend = round_tenth(bend_from_pointer(start, end, local));
                    state.bent = true;
                    let _ = s
                        .scene
                        .set_prop(state.arrow, PropName::Bend, PropValue::Number(bend));
                    s.reflow_preview();
                    true
                }
            }),
        }
    }

    pub(super) fn finish_arrow_drag(&mut self, state: ArrowDragState, tx: &mut Tx) {
        if !state.moved {
            self.restore_after_failed_edit();
            return;
        }
        if state.which == ArrowHandleKind::Bend && state.waypoint_mode {
            if !state.bent {
                self.restore_after_failed_edit();
                return;
            }
            let points = state
                .waypoints
                .iter()
                .map(|(x, y)| {
                    PropPatchValue::Object(BTreeMap::from([
                        ("x".to_owned(), PropPatchValue::Number(*x)),
                        ("y".to_owned(), PropPatchValue::Number(*y)),
                    ]))
                })
                .collect();
            self.apply_ops(
                vec![PatchOp::SetLiteralProp {
                    target: state.loc,
                    name: "waypoints".to_owned(),
                    value: PropPatchValue::Array(points),
                }],
                tx,
            );
            return;
        }
        if state.missing_id {
            self.show_toast("Arrow endpoint target needs an id");
            self.restore_after_failed_edit();
            tx.animated();
            return;
        }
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
                } else if let Some((mut x, mut y)) = state.target_point {
                    if !Turn::own(&self.scene, &self.layout, state.arrow).is_none() {
                        let origin = self.arrow_origin(state.arrow);
                        let end = if state.which == ArrowHandleKind::From {
                            PropName::From
                        } else {
                            PropName::To
                        };
                        self.follow_pointer(state.arrow, state.pointer, |s, local| {
                            (x, y) = (local.x, local.y);
                            let point = PropValue::Object(BTreeMap::from([
                                ("x".to_owned(), PropValue::Number(x - origin.x)),
                                ("y".to_owned(), PropValue::Number(y - origin.y)),
                            ]));
                            let _ = s.scene.set_prop(state.arrow, end.clone(), point);
                            s.reflow_preview();
                            true
                        });
                    }
                    let parent = self.scene.parent(state.arrow);
                    let origin = parent
                        .and_then(|parent| self.layout.get(parent))
                        .map(|entry| entry.content_rect)
                        .unwrap_or(Rect::new(0.0, 0.0, 0.0, 0.0));
                    let mut map = BTreeMap::new();
                    map.insert(
                        "x".to_owned(),
                        PropPatchValue::Number(round_tenth(x - origin.x)),
                    );
                    map.insert(
                        "y".to_owned(),
                        PropPatchValue::Number(round_tenth(y - origin.y)),
                    );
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
        let parent_kind = parent
            .and_then(|parent| self.scene.node(parent))
            .map(|node| node.kind());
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
            parent_turn: self.turn_of(parent_id),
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

    fn canvas_at_world(&self, world: Point) -> Option<(NodeId, DrawnRect)> {
        for id in self
            .scene
            .descendants(NodeId::ROOT)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if node.kind() != ElementKind::Canvas {
                continue;
            }
            let turn = self.turn_of(id);
            if let Some(entry) = self.layout.get(id)
                && entry.rect.contains(turn.undo_point(world))
            {
                let rect = entry.rect;
                return Some((id, DrawnRect { rect, turn }));
            }
        }
        None
    }

    fn detach_canvas_for(&self, edit: &NodeDragEdit, world: Point) -> Option<(NodeId, DrawnRect)> {
        let drawn = |id: NodeId, rect: Rect| DrawnRect {
            rect,
            turn: self.turn_of(id),
        };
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
                    return Some((parent, drawn(parent, entry.rect)));
                }
                cursor = self.scene.parent(parent);
            }
            for id in self.scene.descendants(NodeId::ROOT) {
                if let Some(node) = self.scene.node(id)
                    && node.kind() == ElementKind::Canvas
                    && let Some(entry) = self.layout.get(id)
                {
                    return Some((id, drawn(id, entry.rect)));
                }
            }
        }
        None
    }

    fn reorder_target_for(&self, edit: &NodeDragEdit, world: Point) -> Option<(usize, Rect, bool)> {
        let parent_kind = edit.parent_kind?;
        match parent_kind {
            ElementKind::Row => self.reorder_target_1d(edit, world, true),
            ElementKind::Col => self.reorder_target_1d(edit, world, false),
            ElementKind::Grid => self.reorder_target_grid(edit, world),
            _ => None,
        }
    }

    fn reorder_target_1d(
        &self,
        edit: &NodeDragEdit,
        world: Point,
        horizontal: bool,
    ) -> Option<(usize, Rect, bool)> {
        let remaining_all: Vec<&SiblingInfo> = edit
            .siblings
            .iter()
            .filter(|sibling| sibling.node != edit.node)
            .collect();
        if remaining_all.is_empty() {
            return None;
        }
        let ordered: Vec<&SiblingInfo> = remaining_all
            .iter()
            .copied()
            .filter(|sibling| sibling.rect.is_some())
            .collect();
        if ordered.is_empty() {
            return None;
        }
        let from_index = edit.from_index.unwrap_or(0);
        let mut pos = 0usize;
        for sibling in &ordered {
            let rect = sibling.rect.unwrap();
            let mid = if horizontal {
                rect.x + rect.w * 0.5
            } else {
                rect.y + rect.h * 0.5
            };
            let pointer = if horizontal { world.x } else { world.y };
            let passed = pointer > mid || (pointer == mid && from_index < sibling.element_index);
            if passed {
                pos += 1;
            }
        }
        let target_index = target_index_for_boundary(&remaining_all, &ordered, pos)?;
        let parent_rect = edit.parent_rect.unwrap_or(edit.start_rect);
        let thickness = (4.0 / f64::from(self.camera.scale().max(0.15))).max(2.0);
        let slot_rect = if horizontal {
            let x = if pos == 0 {
                ordered[0].rect.unwrap().x - thickness
            } else if pos >= ordered.len() {
                ordered[pos - 1].rect.unwrap().right()
            } else {
                (ordered[pos - 1].rect.unwrap().right() + ordered[pos].rect.unwrap().x) * 0.5
            };
            let min_y = ordered
                .iter()
                .filter_map(|s| s.rect.map(|r| r.y))
                .fold(f64::INFINITY, f64::min);
            let max_y = ordered
                .iter()
                .filter_map(|s| s.rect.map(|r| r.bottom()))
                .fold(f64::NEG_INFINITY, f64::max);
            let y = min_y.min(parent_rect.y);
            let h = (max_y.max(parent_rect.bottom()) - y).max(1.0);
            Rect::new(x, y, thickness, h)
        } else {
            let y = if pos == 0 {
                ordered[0].rect.unwrap().y - thickness
            } else if pos >= ordered.len() {
                ordered[pos - 1].rect.unwrap().bottom()
            } else {
                (ordered[pos - 1].rect.unwrap().bottom() + ordered[pos].rect.unwrap().y) * 0.5
            };
            let min_x = ordered
                .iter()
                .filter_map(|s| s.rect.map(|r| r.x))
                .fold(f64::INFINITY, f64::min);
            let max_x = ordered
                .iter()
                .filter_map(|s| s.rect.map(|r| r.right()))
                .fold(f64::NEG_INFINITY, f64::max);
            let x = min_x.min(parent_rect.x);
            let w = (max_x.max(parent_rect.right()) - x).max(1.0);
            Rect::new(x, y, w, thickness)
        };
        Some((target_index, slot_rect, horizontal))
    }

    fn reorder_target_grid(
        &self,
        edit: &NodeDragEdit,
        world: Point,
    ) -> Option<(usize, Rect, bool)> {
        // Small movements inside the dragged cell stay a relative dx/dy nudge.
        if edit.start_rect.contains(world) {
            return None;
        }
        let remaining_all: Vec<&SiblingInfo> = edit
            .siblings
            .iter()
            .filter(|sibling| sibling.node != edit.node)
            .collect();
        let mut rect_siblings: Vec<&SiblingInfo> = remaining_all
            .iter()
            .copied()
            .filter(|sibling| sibling.rect.is_some())
            .collect();
        if rect_siblings.is_empty() {
            return None;
        }
        let center_y = |sibling: &SiblingInfo| {
            let r = sibling.rect.unwrap();
            r.y + r.h * 0.5
        };
        rect_siblings.sort_by(|a, b| {
            center_y(a)
                .total_cmp(&center_y(b))
                .then_with(|| a.rect.unwrap().x.total_cmp(&b.rect.unwrap().x))
        });
        let min_h = rect_siblings
            .iter()
            .map(|s| s.rect.unwrap().h)
            .fold(f64::INFINITY, f64::min);
        let row_tol = (min_h * 0.4).max(4.0);
        let mut rows: Vec<Vec<&SiblingInfo>> = Vec::new();
        for sibling in rect_siblings {
            let cy = center_y(sibling);
            if let Some(row) = rows.last_mut()
                && (cy - center_y(row[0])).abs() <= row_tol
            {
                row.push(sibling);
            } else {
                rows.push(vec![sibling]);
            }
        }
        for row in &mut rows {
            row.sort_by(|a, b| a.rect.unwrap().x.total_cmp(&b.rect.unwrap().x));
        }
        let ordered: Vec<&SiblingInfo> = rows.iter().flatten().copied().collect();
        let mut target_row = rows.len() - 1;
        let mut best_dist = f64::INFINITY;
        for (index, row) in rows.iter().enumerate() {
            let top = row
                .iter()
                .map(|s| s.rect.unwrap().y)
                .fold(f64::INFINITY, f64::min);
            let bottom = row
                .iter()
                .map(|s| s.rect.unwrap().bottom())
                .fold(f64::NEG_INFINITY, f64::max);
            if world.y >= top && world.y <= bottom {
                target_row = index;
                break;
            }
            let center = (top + bottom) * 0.5;
            let dist = (world.y - center).abs();
            if dist < best_dist {
                best_dist = dist;
                target_row = index;
            }
        }
        let from_index = edit.from_index.unwrap_or(0);
        let passed_before: usize = rows[..target_row].iter().map(Vec::len).sum();
        let mut pos_in_row = 0usize;
        for sibling in &rows[target_row] {
            let rect = sibling.rect.unwrap();
            let mid = rect.x + rect.w * 0.5;
            if world.x > mid || (world.x == mid && from_index < sibling.element_index) {
                pos_in_row += 1;
            }
        }
        let pos = (passed_before + pos_in_row).min(ordered.len());
        let target_index = target_index_for_boundary(&remaining_all, &ordered, pos)?;
        let thickness = (4.0 / f64::from(self.camera.scale().max(0.15))).max(2.0);
        let slot_rect = if pos < ordered.len() {
            let rect = ordered[pos].rect.unwrap();
            let same_row =
                pos > 0 && (center_y(ordered[pos - 1]) - center_y(ordered[pos])).abs() <= row_tol;
            if same_row {
                Rect::new(rect.x - thickness, rect.y, thickness, rect.h)
            } else {
                Rect::new(rect.x, rect.y - thickness, rect.w, thickness)
            }
        } else {
            let rect = ordered.last()?.rect?;
            Rect::new(rect.right(), rect.y, thickness, rect.h)
        };
        Some((target_index, slot_rect, true))
    }

    pub(super) fn update_node_drag(
        &mut self,
        edit: &mut NodeDragEdit,
        at_screen: [f32; 2],
    ) -> bool {
        let dx_screen = at_screen[0] - edit.start_screen[0];
        let dy_screen = at_screen[1] - edit.start_screen[1];
        if dx_screen.hypot(dy_screen) <= DRAG_SLOP_PX {
            if matches!(edit.mode, NodeDragMode::Undecided) {
                return false;
            }
            // Dragged back to where it started: drop the preview so releasing saves nothing.
            self.reset_preview_props(edit);
            self.reflow_preview();
            edit.mode = NodeDragMode::Undecided;
            self.drag_overlay = None;
            return true;
        }
        let world = self.camera.point_at_screen(at_screen);
        // Offsets, positions and sibling rectangles are all inside the parent's turn.
        let local = edit.parent_turn.undo_point(world);
        let delta = edit.parent_turn.undo_vector(Point::new(
            world.x - edit.start_world.x,
            world.y - edit.start_world.y,
        ));
        let parent_kind = edit.parent_kind;
        let parent_is_layout = parent_kind.is_some_and(ElementKind::is_layout_container);

        let detach_candidate = if parent_is_layout
            && parent_kind != Some(ElementKind::Canvas)
            && (edit.alt_held || edit.parent_rect.is_none_or(|rect| !rect.contains(local)))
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

        if let Some((target_index, slot_rect, horizontal)) = self.reorder_target_for(edit, local) {
            let from_index = edit.from_index;
            if from_index.is_some_and(|from| from != target_index) {
                self.reset_preview_props(edit);
                self.reflow_preview();
                edit.mode = NodeDragMode::Reorder { target_index };
                self.drag_overlay = Some(DragOverlay::DropSlot {
                    rect: DrawnRect {
                        rect: slot_rect,
                        turn: edit.parent_turn,
                    },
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

    pub(super) fn finish_node_drag(&mut self, edit: NodeDragEdit, tx: &mut Tx) {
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
                        value: PropPatchValue::Number(round_tenth(
                            edit.orig_dx.unwrap_or(0.0) + dx,
                        )),
                    });
                }
                if dy.abs() > 1e-6 {
                    ops.push(PatchOp::SetLiteralProp {
                        target: loc.clone(),
                        name: "dy".to_owned(),
                        value: PropPatchValue::Number(round_tenth(
                            edit.orig_dy.unwrap_or(0.0) + dy,
                        )),
                    });
                }
                if ops.is_empty() {
                    self.restore_after_failed_edit();
                    return;
                }
                self.apply_ops(ops, tx);
            }
            NodeDragMode::Reorder { target_index } => {
                let (Some(container), Some(from_index)) =
                    (edit.parent_loc.clone(), edit.from_index)
                else {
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
                // Keep the center where it is drawn, going from one parent's turn to the other's.
                let center = edit.start_rect.center();
                let drawn = edit
                    .parent_turn
                    .point(Point::new(center.x + delta.x, center.y + delta.y));
                let center = self.turn_of(canvas).undo_point(drawn);
                let x = round_tenth(center.x - edit.start_rect.w * 0.5 - origin.x);
                let y = round_tenth(center.y - edit.start_rect.h * 0.5 - origin.y);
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
        let mut prop = None;
        let mut text = self.scene.text_content(node);
        if text.is_empty() {
            if let Some(label) = node_ref.prop(&PropName::Label).and_then(PropValue::as_str) {
                text = label.to_owned();
                prop = Some("label".to_owned());
            } else if let Some(title) = node_ref.prop(&PropName::Title).and_then(PropValue::as_str)
            {
                text = title.to_owned();
                prop = Some("title".to_owned());
            }
        }
        let mut text_edit = TextEdit::new(text);
        let len = text_edit.text.len();
        text_edit.set_selection(0, len);
        self.inline_edit = Some(InlineEditState {
            node,
            loc,
            public_id: node_ref.public_id().map(str::to_owned),
            prop,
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
        let op = match editor.prop {
            Some(name) => PatchOp::SetLiteralProp {
                target: editor.loc,
                name,
                value: PropPatchValue::String(text),
            },
            None => PatchOp::SetTextContent {
                target: editor.loc,
                text,
            },
        };
        self.apply_ops(vec![op], tx);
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
        let mut grouped: BTreeMap<String, Vec<SourceLoc>> = BTreeMap::new();
        for node in nodes {
            let Some(loc) = self
                .scene
                .node(node)
                .and_then(|node| node.source().map(|source| source.loc.clone()))
            else {
                continue;
            };
            grouped.entry(loc.file.clone()).or_default().push(loc);
        }
        if grouped.is_empty() {
            return false;
        }
        let mut changed = false;
        for (_, locs) in grouped {
            let mut ops = Vec::new();
            for loc in locs {
                ops.push(PatchOp::RemoveProp {
                    target: loc.clone(),
                    name: "dx".to_owned(),
                });
                ops.push(PatchOp::RemoveProp {
                    target: loc,
                    name: "dy".to_owned(),
                });
            }
            changed |= self.apply_ops(ops, tx);
        }
        changed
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

    fn arrow_bind_candidate(node: &solidraw_core::Node) -> Option<String> {
        if matches!(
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
        ) {
            return None;
        }
        node.public_id().map(str::to_owned)
    }

    fn arrow_bind_endpoints(&self) -> Option<(String, String)> {
        let all_candidates: Vec<String> = self
            .scene
            .descendants(NodeId::ROOT)
            .filter_map(|id| self.scene.node(id))
            .filter_map(Self::arrow_bind_candidate)
            .collect();
        let selected_candidates: Vec<String> = self
            .selected_nodes()
            .into_iter()
            .filter_map(|id| self.scene.node(id))
            .filter_map(Self::arrow_bind_candidate)
            .collect();
        if let Some(first) = selected_candidates.first() {
            let second = selected_candidates
                .get(1)
                .cloned()
                .or_else(|| all_candidates.iter().find(|id| *id != first).cloned())
                .unwrap_or_else(|| first.clone());
            return Some((first.clone(), second));
        }
        let first = all_candidates.first()?.clone();
        let second = all_candidates
            .get(1)
            .cloned()
            .unwrap_or_else(|| first.clone());
        Some((first, second))
    }

    pub(super) fn insert_toolbar_node(&mut self, kind: ElementKind, tx: &mut Tx) -> bool {
        let Some(parent_loc) = self.insert_parent() else {
            self.show_toast("Add node failed: no layout container in the scene");
            tx.animated();
            return false;
        };
        let jsx = match kind {
            ElementKind::Box => "<box w={120} h={80} />".to_owned(),
            ElementKind::Note => "<note title=\"Note\">New note</note>".to_owned(),
            ElementKind::Frame => "<frame title=\"Frame\" w={240} h={160} />".to_owned(),
            ElementKind::Arrow => {
                let Some((from, to)) = self.arrow_bind_endpoints() else {
                    self.show_toast("Add arrow failed: no nodes to bind");
                    tx.animated();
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

fn overlay_handle_el(key: String, center: Point, size: f64, fill: Color, border: Color) -> El {
    el().key(key)
        .absolute(
            (center.x - size * 0.5) as f32,
            (center.y - size * 0.5) as f32,
        )
        .size(size as f32, size as f32)
        .radius((size * 0.25) as f32)
        .fill(fill)
        .border(1.0, border)
}

pub(super) fn render_world_overlays(s: &ViewerState, tokens: &'static ThemeTokens) -> Vec<El> {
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
        let turn = s.turn_of(selected);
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
                        turn.point(point),
                        size * 1.1,
                        selection,
                        surface,
                    ));
                }
            }
        } else if is_resizable_kind(node.kind())
            && let Some(entry) = s.layout.get(selected)
        {
            for dir in resize_handles_for(entry.rect, s.camera.scale()) {
                out.push(overlay_handle_el(
                    format!("resize-handle-{}-{}", dir.as_str(), selected.raw()),
                    turn.point(dir.point(entry.rect)),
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
                    rect.place(el().key("drop-slot"))
                        .radius(2.0)
                        .fill(selection)
                        .border(1.0, surface),
                );
            }
            DragOverlay::DetachTarget { rect } => {
                out.push(
                    rect.place(el().key("detach-target"))
                        .radius(4.0)
                        .fill(selection.alpha(0.08))
                        .border(2.0, selection),
                );
            }
            DragOverlay::ArrowSnap { rect } => {
                out.push(
                    rect.place(el().key("arrow-snap"))
                        .radius(4.0)
                        .fill(selection.alpha(0.08))
                        .border(2.0, selection),
                );
            }
        }
    }

    if let Some(editor) = &s.inline_edit {
        let rect = s.inline_edit_rect(editor.node);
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
            .on_input_key(
                |s: &mut ViewerState, event: &KeyEvent, tx: &mut Tx| match event.key {
                    Key::Enter => {
                        s.commit_inline_edit(tx);
                        true
                    }
                    Key::Escape => {
                        s.cancel_inline_edit(tx);
                        true
                    }
                    _ => false,
                },
            );
        out.push(input);
    }

    let _ = border;
    out
}

pub(super) fn render_toast_timer(s: &ViewerState) -> El {
    let seq = s.toast_seq.get();
    let active = s.toast.is_some();
    let opacity = if active {
        if seq % 2 == 0 { 0.05 } else { 0.1 }
    } else {
        0.02
    };
    let motion = if active {
        Curve::tween(TOAST_SECONDS, Easing::LINEAR).completion(seq)
    } else {
        Anim::INSTANT
    };
    el().key("toast-timer")
        .absolute(0.0, 0.0)
        .size(0.5, 0.5)
        .opacity(opacity)
        .opacity_motion(motion)
        .on_anim_complete(|s: &mut ViewerState, token, finished, tx: &mut Tx| {
            if finished && token == s.toast_seq.get() && s.toast.is_some() {
                s.toast = None;
                tx.instant();
            }
        })
}

pub(super) fn render_toast(s: &ViewerState, tokens: &'static ThemeTokens) -> Option<El> {
    let toast = s.toast.as_ref()?;
    let yellow = tokens.palette.yellow;
    Some(
        el().key("toast")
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
