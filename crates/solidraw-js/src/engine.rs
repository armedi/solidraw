//! Thin engine trait and QuickJS-backed implementation.

use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
};

use rquickjs::{Function, Object, Value};
use solidraw_core::{NodeId, SceneGraph, SceneOp};
use solidraw_tsx::{GraphOptions, ModuleGraph, prepare_module_graph_with_runtime};

use crate::{
    error::JsError,
    host::HandleTable,
    loader::{ModuleTable, RUNTIME_ID},
    mermaid::{MermaidRenderer, resolve_mermaids},
    reload::merge_graph,
    session::{Session, finalize_session, js_error, settle_ctx},
};

const RUNTIME_SOURCE: &str = include_str!("runtime.js");

/// Thin abstraction over an in-process JavaScript engine that renders SolidJS
/// scenes into a [`SceneGraph`].
///
/// Only pure Rust types appear in the trait so another engine (for example V8)
/// can replace QuickJS without changing callers.
pub trait JsEngine {
    /// Transform, load and initially render a scene entry module.
    fn load_scene(&mut self, entry_path: &Path) -> Result<(), JsError>;

    /// Re-resolve the scene after source edits, applying a structural diff to
    /// the existing scene graph so preserved node ids survive.
    fn reload_scene(&mut self, entry_path: &Path) -> Result<Vec<SceneOp>, JsError>;

    /// Dispatch a host event into JS handlers on `node_id` and flush effects.
    fn dispatch_event(
        &mut self,
        node_id: NodeId,
        event: &str,
        payload: EventPayload,
    ) -> Result<(), JsError>;

    /// Borrow the current scene graph.
    fn scene(&self) -> std::cell::Ref<'_, SceneGraph>;
}

/// What an event dispatch observed after JS handlers ran.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EventOutcome {
    /// Whether a handler called `event.preventDefault()`.
    pub default_prevented: bool,
    /// Whether a handler stopped bubbling with `event.stopPropagation()`.
    pub propagation_stopped: bool,
}

/// JSON-like data passed to a JS event handler.
#[derive(Clone, Debug, PartialEq)]
pub struct EventPayload(pub serde_json::Value);

impl Default for EventPayload {
    fn default() -> Self {
        Self(serde_json::json!({}))
    }
}

impl EventPayload {
    /// Create an empty payload object.
    pub fn new() -> Self {
        Self::default()
    }

    /// Wrap a JSON value (must be an object for dispatch).
    pub fn from_json(value: serde_json::Value) -> Self {
        Self(value)
    }

    /// Borrow the underlying JSON value.
    pub fn as_json(&self) -> &serde_json::Value {
        &self.0
    }
}

impl From<()> for EventPayload {
    fn from(_: ()) -> Self {
        Self::default()
    }
}

impl From<serde_json::Value> for EventPayload {
    fn from(value: serde_json::Value) -> Self {
        Self(value)
    }
}

impl From<&serde_json::Value> for EventPayload {
    fn from(value: &serde_json::Value) -> Self {
        Self(value.clone())
    }
}

impl From<Option<serde_json::Value>> for EventPayload {
    fn from(value: Option<serde_json::Value>) -> Self {
        Self(value.unwrap_or_else(|| serde_json::json!({})))
    }
}

impl From<solidraw_core::PropValue> for EventPayload {
    fn from(value: solidraw_core::PropValue) -> Self {
        Self(serde_json::to_value(value).unwrap_or_else(|_| serde_json::json!({})))
    }
}

/// Embedded QuickJS-NG engine implementation backed by `rquickjs`.
pub struct QuickJsEngine {
    project_root: Option<PathBuf>,
    last_root: Option<PathBuf>,
    last_entry: Option<PathBuf>,
    session: Option<Session>,
    mermaid: MermaidRenderer,
    empty_scene: RefCell<SceneGraph>,
}

impl Default for QuickJsEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl QuickJsEngine {
    /// Create an engine that infers the project root from the entry path.
    pub fn new() -> Self {
        Self {
            project_root: None,
            last_root: None,
            last_entry: None,
            session: None,
            mermaid: MermaidRenderer::new(),
            empty_scene: RefCell::new(SceneGraph::new()),
        }
    }

    /// Create an engine rooted at a project directory.
    pub fn with_project_root(project_root: impl Into<PathBuf>) -> Self {
        Self {
            project_root: Some(project_root.into()),
            last_root: None,
            last_entry: None,
            session: None,
            mermaid: MermaidRenderer::new(),
            empty_scene: RefCell::new(SceneGraph::new()),
        }
    }

    /// The configured project root, or the root inferred for the active scene.
    pub fn project_root(&self) -> Option<&Path> {
        self.project_root.as_deref().or(self.last_root.as_deref())
    }

    /// Load and render a scene entry module.
    pub fn load_scene(&mut self, entry_path: impl AsRef<Path>) -> Result<(), JsError> {
        self.load_scene_impl(entry_path.as_ref())
    }

    /// Re-render a scene, structurally diffing it into the existing graph.
    pub fn reload_scene(&mut self, entry_path: impl AsRef<Path>) -> Result<Vec<SceneOp>, JsError> {
        self.reload_scene_impl(entry_path.as_ref())
    }

    /// Dispatch an event to handlers on `node_id` (bubbling to ancestors).
    pub fn dispatch_event(
        &mut self,
        node_id: NodeId,
        event: &str,
        payload: impl Into<EventPayload>,
    ) -> Result<(), JsError> {
        let payload = payload.into();
        self.dispatch_event_impl(node_id, event, &payload)
            .map(|_| ())
    }

    /// Dispatch an event and report what its handlers did (for example whether
    /// `event.preventDefault()` suppressed a default action).
    pub fn dispatch_event_outcome(
        &mut self,
        node_id: NodeId,
        event: &str,
        payload: impl Into<EventPayload>,
    ) -> Result<EventOutcome, JsError> {
        let payload = payload.into();
        self.dispatch_event_impl(node_id, event, &payload)
    }

    /// Borrow the current scene graph.
    pub fn scene(&self) -> std::cell::Ref<'_, SceneGraph> {
        if let Some(session) = self.session.as_ref() {
            std::cell::Ref::map(session.state.borrow(), |state| &state.graph)
        } else {
            std::cell::Ref::map(self.empty_scene.borrow(), |graph| graph)
        }
    }

    /// Messages emitted through the sandboxed JS `console`.
    pub fn console_logs(&self) -> Vec<String> {
        self.session
            .as_ref()
            .map(|session| session.state.borrow().logs.clone())
            .unwrap_or_default()
    }

    /// Errors reported via JS `reportError`.
    pub fn reported_errors(&self) -> Vec<String> {
        self.session
            .as_ref()
            .map(|session| session.state.borrow().reported_errors.clone())
            .unwrap_or_default()
    }

    /// Milliseconds on the timer clock until the next pending timer is due.
    pub fn next_timer_delay(&self) -> Option<f64> {
        let session = self.session.as_ref()?;
        let delay = session
            .with_context(|ctx| {
                let next: Function = ctx
                    .globals()
                    .get("__solidraw_next_timer_delay")
                    .map_err(|error| js_error(ctx, error))?;
                next.call::<_, f64>(())
                    .map_err(|error| js_error(ctx, error))
            })
            .ok()?;
        (delay >= 0.0).then_some(delay)
    }

    /// Advance the deterministic timer clock and drain due timers.
    pub fn advance_time(&mut self, milliseconds: f64) -> Result<(), JsError> {
        let session = self.session.as_ref().ok_or(JsError::NoScene)?;
        let result = session.with_context(|ctx| {
            let advance: Function = ctx
                .globals()
                .get("__solidraw_advance_clock")
                .map_err(|error| js_error(ctx, error))?;
            advance
                .call::<_, f64>((milliseconds,))
                .map_err(|error| js_error(ctx, error))?;
            settle_ctx(ctx)
        });
        finalize_session(&session.state);
        resolve_mermaids(&session.state, &mut self.mermaid)?;
        result
    }

    fn load_scene_impl(&mut self, entry_path: &Path) -> Result<(), JsError> {
        let (root, entry) = self.resolve_paths(entry_path)?;
        let graph = prepare_graph(&root, &entry)?;
        let table = ModuleTable::from_graph(&graph)?;
        let session = Session::create(table)?;
        resolve_mermaids(&session.state, &mut self.mermaid)?;
        let old = self.session.replace(session);
        drop(old);
        self.last_root = Some(root);
        self.last_entry = Some(entry_path.to_path_buf());
        Ok(())
    }

    fn reload_scene_impl(&mut self, entry_path: &Path) -> Result<Vec<SceneOp>, JsError> {
        if self.session.is_none() {
            self.load_scene_impl(entry_path)?;
            return Ok(Vec::new());
        }
        let (root, entry) = self.resolve_paths(entry_path)?;
        let graph = prepare_graph(&root, &entry)?;
        let table = ModuleTable::from_graph(&graph)?;

        let old_fingerprint = self
            .session
            .as_ref()
            .map(|session| session.fingerprint)
            .unwrap_or_default();
        if table.fingerprint == old_fingerprint {
            return Ok(Vec::new());
        }

        let new_session = Session::create(table)?;
        let old_state = self.session.as_ref().expect("checked above").state.clone();
        let fresh_state = new_session.state.clone();

        let (ops, candidate, fresh_to_live) = {
            let old_guard = old_state.borrow();
            let fresh_guard = fresh_state.borrow();
            let merged = merge_graph(&old_guard.graph, &fresh_guard.graph)?;
            (merged.ops, merged.graph, merged.fresh_to_live)
        };

        let old_logs = old_state.borrow().logs.clone();
        {
            let mut fresh_guard = fresh_state.borrow_mut();
            let fresh_handles = std::mem::replace(&mut fresh_guard.handles, HandleTable::new());
            let fresh_handlers = std::mem::take(&mut *fresh_guard.handlers.borrow_mut());

            let mut handles = HandleTable::new();
            for (handle, fresh_node) in &fresh_handles.to_node {
                let live_node = fresh_to_live.get(fresh_node).copied().ok_or_else(|| {
                    JsError::ReloadAlign(format!("fresh node {fresh_node} has no merged live node"))
                })?;
                handles.insert(*handle, live_node);
            }

            let mut handlers = HashMap::new();
            for ((fresh_node, name), entry) in fresh_handlers {
                let live_node = fresh_to_live.get(&fresh_node).copied().ok_or_else(|| {
                    JsError::ReloadAlign(format!(
                        "handler on fresh node {fresh_node} has no merged live node"
                    ))
                })?;
                handlers.insert((live_node, name), entry);
            }

            fresh_guard.graph = candidate;
            fresh_guard.handles = handles;
            *fresh_guard.handlers.borrow_mut() = handlers;
            let mut logs = old_logs;
            logs.extend(std::mem::take(&mut fresh_guard.logs));
            fresh_guard.logs = logs;
        }

        resolve_mermaids(&fresh_state, &mut self.mermaid)?;
        let old_session = self.session.replace(new_session);
        drop(old_session);
        self.last_root = Some(root);
        self.last_entry = Some(entry_path.to_path_buf());
        Ok(ops)
    }

    fn dispatch_event_impl(
        &mut self,
        node_id: NodeId,
        event: &str,
        payload: &EventPayload,
    ) -> Result<EventOutcome, JsError> {
        let session = self.session.as_ref().ok_or(JsError::NoScene)?;
        let payload_json = match &payload.0 {
            serde_json::Value::Object(_) => serde_json::to_string(&payload.0)
                .map_err(|error| JsError::Payload(error.to_string()))?,
            serde_json::Value::Null => "{}".to_owned(),
            _ => {
                return Err(JsError::Payload(
                    "event payload must be a JSON object".to_owned(),
                ));
            }
        };

        // As in the DOM, enter/leave are delivered to one element and do not bubble.
        let bubbles = !matches!(event, "pointerenter" | "pointerleave");
        let path = {
            let state = session.state.borrow();
            if state.graph.node(node_id).is_none() || !state.graph.is_attached(node_id) {
                return Ok(EventOutcome::default());
            }
            let mut path = Vec::new();
            let mut cursor = Some(node_id);
            while let Some(node) = cursor {
                path.push(node);
                cursor = state.graph.parent(node).filter(|_| bubbles);
            }
            path
        };

        let state = session.state.clone();
        let event_type = event.to_owned();
        let rejection_mark = state.borrow().unhandled_rejections.len();
        let result = session.with_context(|ctx| {
            let target_handle = {
                let mut st = state.borrow_mut();
                st.handles.handle_for(node_id)
            };
            let make_event: Function = ctx
                .globals()
                .get("__solidraw_make_event")
                .map_err(|error| js_error(ctx, error))?;
            let event_value: Object = make_event
                .call((event_type.as_str(), target_handle, payload_json.as_str()))
                .map_err(|error| js_error(ctx, error))?;
            let set_target: Function = ctx
                .globals()
                .get("__solidraw_set_event_target")
                .map_err(|error| js_error(ctx, error))?;

            let mut first_error: Option<JsError> = None;
            for ancestor in path {
                let handler = {
                    let st = state.borrow();
                    st.clone_handler_for_event(ancestor, &event_type)
                };
                let Some(persistent) = handler else {
                    continue;
                };
                let handle = {
                    let mut st = state.borrow_mut();
                    st.handles.handle_for(ancestor)
                };
                let _: Value = set_target
                    .call((event_value.clone(), handle, ancestor.raw()))
                    .map_err(|error| js_error(ctx, error))?;
                let restored = persistent
                    .restore(ctx)
                    .map_err(|error| js_error(ctx, error))?;
                let call_result = restored.call::<_, Value>((event_value.clone(),));
                if let Err(error) = call_result {
                    first_error = Some(js_error(ctx, error));
                    break;
                }
                let stopped: bool = event_value.get("propagationStopped").unwrap_or(false);
                if stopped {
                    break;
                }
            }

            let default_prevented: bool =
                event_value.get("defaultPrevented").unwrap_or(false);
            let propagation_stopped: bool =
                event_value.get("propagationStopped").unwrap_or(false);
            let settle_result = settle_ctx(ctx);
            finalize_session(&state);
            let new_rejections: Vec<String> = {
                let st = state.borrow();
                st.unhandled_rejections
                    .get(rejection_mark..)
                    .unwrap_or(&[])
                    .to_vec()
            };
            if let Some(error) = first_error {
                return Err(error);
            }
            if let Some(message) = new_rejections.into_iter().next() {
                return Err(JsError::Js {
                    message,
                    stack: None,
                });
            }
            settle_result?;
            Ok(EventOutcome {
                default_prevented,
                propagation_stopped,
            })
        });
        resolve_mermaids(&state, &mut self.mermaid)?;
        result
    }

    fn resolve_paths(&self, entry_path: &Path) -> Result<(PathBuf, PathBuf), JsError> {
        let cwd = std::env::current_dir()?;
        if let Some(root) = &self.project_root {
            let absolute_root = if root.is_absolute() {
                root.clone()
            } else {
                cwd.join(root)
            };
            let root = fs::canonicalize(&absolute_root).unwrap_or(absolute_root);
            let entry = if entry_path.is_absolute() {
                entry_path.to_path_buf()
            } else {
                root.join(entry_path)
            };
            return Ok((root, entry));
        }

        let absolute_entry = if entry_path.is_absolute() {
            entry_path.to_path_buf()
        } else {
            cwd.join(entry_path)
        };
        let canonical = fs::canonicalize(&absolute_entry).unwrap_or(absolute_entry);
        let mut directory = canonical.parent();
        while let Some(dir) = directory {
            if dir.join("package.json").is_file() || dir.join("node_modules").is_dir() {
                return Ok((dir.to_path_buf(), canonical));
            }
            directory = dir.parent();
        }
        let root = canonical
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Ok((root, canonical))
    }
}

impl JsEngine for QuickJsEngine {
    fn load_scene(&mut self, entry_path: &Path) -> Result<(), JsError> {
        self.load_scene_impl(entry_path)
    }

    fn reload_scene(&mut self, entry_path: &Path) -> Result<Vec<SceneOp>, JsError> {
        self.reload_scene_impl(entry_path)
    }

    fn dispatch_event(
        &mut self,
        node_id: NodeId,
        event: &str,
        payload: EventPayload,
    ) -> Result<(), JsError> {
        self.dispatch_event_impl(node_id, event, &payload)
            .map(|_| ())
    }

    fn scene(&self) -> std::cell::Ref<'_, SceneGraph> {
        QuickJsEngine::scene(self)
    }
}

fn prepare_graph(root: &Path, entry: &Path) -> Result<ModuleGraph, JsError> {
    let mut virtual_modules = BTreeMap::new();
    virtual_modules.insert(RUNTIME_ID.to_owned(), RUNTIME_SOURCE.to_owned());
    let options = GraphOptions {
        project_root: root.to_path_buf(),
        runtime_module: RUNTIME_ID.to_owned(),
        virtual_modules,
        externals: BTreeSet::new(),
    };
    Ok(prepare_module_graph_with_runtime(entry, &options)?)
}
