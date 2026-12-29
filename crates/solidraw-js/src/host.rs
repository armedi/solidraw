//! Native host functions and per-session state for the embedded runtime.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use rquickjs::{Ctx, Exception, Function, Object, Persistent, Value};
use solidraw_core::{
    ElementKind, HandlerRef, NodeId, PropValue, SceneError, SceneGraph, StructuralKey,
};

use crate::convert;

/// One captured JavaScript event handler.
pub(crate) struct HandlerEntry {
    pub id: u32,
    pub func: Persistent<Function<'static>>,
}

/// Bidirectional map between Rust [`NodeId`] values and opaque JS handles.
///
/// JavaScript never sees a raw numeric `NodeId`; every host node wrapper holds
/// a session-local handle from this table. Reloading can therefore install a
/// fresh handle table over preserved node ids without touching JS objects.
#[derive(Default)]
pub(crate) struct HandleTable {
    pub next_handle: u32,
    pub to_node: HashMap<u32, NodeId>,
    pub to_handle: HashMap<NodeId, u32>,
}

impl HandleTable {
    pub(crate) fn new() -> Self {
        Self {
            next_handle: 1,
            to_node: HashMap::new(),
            to_handle: HashMap::new(),
        }
    }

    pub(crate) fn handle_for(&mut self, node: NodeId) -> u32 {
        if let Some(handle) = self.to_handle.get(&node) {
            return *handle;
        }
        let handle = self.next_handle;
        self.next_handle = self.next_handle.saturating_add(1);
        self.to_handle.insert(node, handle);
        self.to_node.insert(handle, node);
        handle
    }

    pub(crate) fn node_for(&self, handle: u32) -> Option<NodeId> {
        self.to_node.get(&handle).copied()
    }

    pub(crate) fn insert(&mut self, handle: u32, node: NodeId) {
        self.to_node.insert(handle, node);
        self.to_handle.insert(node, handle);
        if handle >= self.next_handle {
            self.next_handle = handle.saturating_add(1);
        }
    }
}

/// Mutable state shared between host closures and the engine.
pub(crate) struct HostState {
    pub graph: SceneGraph,
    pub handles: HandleTable,
    pub handlers: HashMap<(NodeId, String), HandlerEntry>,
    pub next_handler_id: u32,
    pub logs: Vec<String>,
    pub reported_errors: Vec<String>,
}

impl HostState {
    pub(crate) fn new() -> Self {
        Self {
            graph: SceneGraph::new(),
            handles: HandleTable::new(),
            handlers: HashMap::new(),
            next_handler_id: 1,
            logs: Vec::new(),
            reported_errors: Vec::new(),
        }
    }

    pub(crate) fn alloc_handler_id(&mut self) -> u32 {
        let id = self.next_handler_id;
        self.next_handler_id = self.next_handler_id.wrapping_add(1);
        id
    }

    pub(crate) fn remove_handler_for(&mut self, node: NodeId, name: &str) {
        let is_handler = matches!(
            self.graph.node(node).and_then(|node| node.prop_named(name)),
            Some(PropValue::Handler(_))
        );
        if is_handler {
            self.handlers.remove(&(node, name.to_owned()));
        }
    }

    pub(crate) fn handler_prop_for_event(
        &self,
        node: NodeId,
        event: &str,
    ) -> Option<(String, u32)> {
        let node = self.graph.node(node)?;
        let lower = event.to_ascii_lowercase();
        let event = if lower.starts_with("on") {
            lower
        } else {
            format!("on{lower}")
        };
        for (name, value) in node.props() {
            if let PropValue::Handler(handler) = value
                && name.as_str().to_ascii_lowercase().replace(':', "") == event.replace(':', "")
            {
                return Some((name.as_str().to_owned(), handler.id));
            }
        }
        None
    }
}

fn is_event_prop(name: &str) -> bool {
    name.starts_with("on") && name.len() > 2
}

fn throw_scene_error(ctx: &Ctx<'_>, error: SceneError) -> rquickjs::Error {
    Exception::throw_message(ctx, &format!("solidraw scene error: {error}"))
}

fn unknown_handle(ctx: &Ctx<'_>, handle: u32) -> rquickjs::Error {
    Exception::throw_message(ctx, &format!("solidraw: unknown node handle {handle}"))
}

fn apply_set_property<'js>(
    ctx: &Ctx<'js>,
    state: &Rc<RefCell<HostState>>,
    handle: u32,
    name: String,
    value: Value<'js>,
) -> rquickjs::Result<()> {
    let node = {
        let st = state.borrow();
        st.handles
            .node_for(handle)
            .ok_or_else(|| unknown_handle(ctx, handle))?
    };

    if value.is_undefined() {
        let mut st = state.borrow_mut();
        st.remove_handler_for(node, &name);
        st.graph
            .remove_prop(node, name)
            .map_err(|error| throw_scene_error(ctx, error))?;
        return Ok(());
    }

    if is_event_prop(&name) && value.is_function() {
        let function = value.as_function().cloned().ok_or_else(|| {
            Exception::throw_type(ctx, "solidraw: expected event handler function")
        })?;
        let persistent: Persistent<Function<'static>> = Persistent::save(ctx, function);
        let existing = {
            let st = state.borrow();
            match st.graph.node(node).and_then(|node| node.prop_named(&name)) {
                Some(PropValue::Handler(handler)) => Some(handler.id),
                _ => None,
            }
        };
        let mut st = state.borrow_mut();
        let id = existing.unwrap_or_else(|| st.alloc_handler_id());
        st.handlers.insert(
            (node, name.clone()),
            HandlerEntry {
                id,
                func: persistent,
            },
        );
        st.graph
            .set_prop(node, name, PropValue::Handler(HandlerRef::new(id)))
            .map_err(|error| throw_scene_error(ctx, error))?;
        return Ok(());
    }

    let prop_value = convert::js_to_prop_value(ctx, &value)?;
    let mut st = state.borrow_mut();
    st.remove_handler_for(node, &name);
    st.graph
        .set_prop(node, name, prop_value)
        .map_err(|error| throw_scene_error(ctx, error))?;
    Ok(())
}

/// Install the native host object at `globalThis.__solidraw_host`.
pub(crate) fn register_host<'js>(
    ctx: &Ctx<'js>,
    state: Rc<RefCell<HostState>>,
) -> rquickjs::Result<()> {
    let host = Object::new(ctx.clone())?;

    {
        let state = state.clone();
        host.set(
            "createElement",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, tag: String, location: String| -> rquickjs::Result<u32> {
                    let kind = ElementKind::from_tag(&tag).ok_or_else(|| {
                        Exception::throw_message(
                            &ctx,
                            &format!("solidraw: unknown intrinsic element tag `{tag}`"),
                        )
                    })?;
                    let loc = convert::parse_source_loc(&location)
                        .map_err(|error| Exception::throw_message(&ctx, &error.to_string()))?;
                    let mut st = state.borrow_mut();
                    let node = st
                        .graph
                        .create_element(kind, Some(StructuralKey::new(loc)))
                        .map_err(|error| throw_scene_error(&ctx, error))?;
                    Ok(st.handles.handle_for(node))
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "createTextNode",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, value: String| -> rquickjs::Result<u32> {
                    let mut st = state.borrow_mut();
                    let node = st
                        .graph
                        .create_text(value)
                        .map_err(|error| throw_scene_error(&ctx, error))?;
                    Ok(st.handles.handle_for(node))
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "rootNode",
            Function::new(ctx.clone(), move || -> rquickjs::Result<u32> {
                let mut st = state.borrow_mut();
                Ok(st.handles.handle_for(NodeId::ROOT))
            })?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "nodeId",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, handle: u32| -> rquickjs::Result<u32> {
                    let st = state.borrow();
                    let node = st
                        .handles
                        .node_for(handle)
                        .ok_or_else(|| unknown_handle(&ctx, handle))?;
                    Ok(node.raw())
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "replaceText",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, handle: u32, value: String| -> rquickjs::Result<()> {
                    let mut st = state.borrow_mut();
                    let node = st
                        .handles
                        .node_for(handle)
                        .ok_or_else(|| unknown_handle(&ctx, handle))?;
                    st.graph
                        .replace_text(node, value)
                        .map_err(|error| throw_scene_error(&ctx, error))?;
                    Ok(())
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "insertNode",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>,
                      parent_handle: u32,
                      node_handle: u32,
                      anchor: Value<'js>|
                      -> rquickjs::Result<()> {
                    let anchor_handle = if anchor.is_null() || anchor.is_undefined() {
                        None
                    } else {
                        Some(anchor.get::<u32>()?)
                    };
                    let mut st = state.borrow_mut();
                    let parent = st
                        .handles
                        .node_for(parent_handle)
                        .ok_or_else(|| unknown_handle(&ctx, parent_handle))?;
                    let node = st
                        .handles
                        .node_for(node_handle)
                        .ok_or_else(|| unknown_handle(&ctx, node_handle))?;
                    let anchor_node = match anchor_handle {
                        Some(handle) => Some(
                            st.handles
                                .node_for(handle)
                                .ok_or_else(|| unknown_handle(&ctx, handle))?,
                        ),
                        None => None,
                    };
                    st.graph
                        .insert_before(parent, node, anchor_node)
                        .map_err(|error| throw_scene_error(&ctx, error))?;
                    Ok(())
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "removeNode",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>,
                      parent_handle: u32,
                      node_handle: u32|
                      -> rquickjs::Result<()> {
                    let mut st = state.borrow_mut();
                    let parent = st
                        .handles
                        .node_for(parent_handle)
                        .ok_or_else(|| unknown_handle(&ctx, parent_handle))?;
                    let node = st
                        .handles
                        .node_for(node_handle)
                        .ok_or_else(|| unknown_handle(&ctx, node_handle))?;
                    if st.graph.parent(node) == Some(parent) {
                        st.graph
                            .remove_node(node)
                            .map_err(|error| throw_scene_error(&ctx, error))?;
                    }
                    Ok(())
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "setProperty",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>,
                      handle: u32,
                      name: String,
                      value: Value<'js>,
                      _prev: Value<'js>|
                      -> rquickjs::Result<()> {
                    apply_set_property(&ctx, &state, handle, name, value)
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "getParentNode",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, handle: u32| -> rquickjs::Result<Option<u32>> {
                    let mut st = state.borrow_mut();
                    let node = st
                        .handles
                        .node_for(handle)
                        .ok_or_else(|| unknown_handle(&ctx, handle))?;
                    let parent = st.graph.parent(node);
                    Ok(parent.map(|parent| st.handles.handle_for(parent)))
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "getFirstChild",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, handle: u32| -> rquickjs::Result<Option<u32>> {
                    let mut st = state.borrow_mut();
                    let node = st
                        .handles
                        .node_for(handle)
                        .ok_or_else(|| unknown_handle(&ctx, handle))?;
                    let child = st.graph.first_child(node);
                    Ok(child.map(|child| st.handles.handle_for(child)))
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "getNextSibling",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, handle: u32| -> rquickjs::Result<Option<u32>> {
                    let mut st = state.borrow_mut();
                    let node = st
                        .handles
                        .node_for(handle)
                        .ok_or_else(|| unknown_handle(&ctx, handle))?;
                    let sibling = st.graph.next_sibling(node);
                    Ok(sibling.map(|sibling| st.handles.handle_for(sibling)))
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "isTextNode",
            Function::new(
                ctx.clone(),
                move |ctx: Ctx<'js>, handle: u32| -> rquickjs::Result<bool> {
                    let st = state.borrow();
                    let node = st
                        .handles
                        .node_for(handle)
                        .ok_or_else(|| unknown_handle(&ctx, handle))?;
                    Ok(st
                        .graph
                        .node(node)
                        .is_some_and(|node| node.kind() == ElementKind::TextNode))
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "consoleLog",
            Function::new(
                ctx.clone(),
                move |level: String, message: String| -> rquickjs::Result<()> {
                    state.borrow_mut().logs.push(format!("[{level}] {message}"));
                    Ok(())
                },
            )?,
        )?;
    }

    {
        let state = state.clone();
        host.set(
            "reportError",
            Function::new(
                ctx.clone(),
                move |message: String| -> rquickjs::Result<()> {
                    state.borrow_mut().reported_errors.push(message);
                    Ok(())
                },
            )?,
        )?;
    }

    ctx.globals().set("__solidraw_host", host)?;
    Ok(())
}
