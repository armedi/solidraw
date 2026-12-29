//! Structural merge of a freshly rendered scene graph into the prior graph.

use std::collections::HashMap;

use solidraw_core::{ElementKind, NodeId, SceneError, SceneGraph, SceneOp};

use crate::error::JsError;

/// Result of structurally merging a freshly rendered graph into the prior one.
pub(crate) struct MergeResult {
    pub ops: Vec<SceneOp>,
    pub graph: SceneGraph,
    pub fresh_to_live: HashMap<NodeId, NodeId>,
}

/// Apply the structural diff from `old` to `fresh` onto a clone of `old`,
/// preserving existing node ids wherever possible.
///
/// The returned map covers every node id in `fresh` (attached and detached).
pub(crate) fn merge_graph(old: &SceneGraph, fresh: &SceneGraph) -> Result<MergeResult, JsError> {
    let ops = old.diff(fresh)?;
    let mut candidate = old.clone();
    candidate.apply_all(ops.iter().cloned())?;

    let mut map = HashMap::new();
    map_attached(fresh, &candidate, NodeId::ROOT, NodeId::ROOT, &mut map)?;

    let detached: Vec<NodeId> = candidate
        .node_ids()
        .filter(|id| {
            *id != NodeId::ROOT && !candidate.is_attached(*id) && candidate.parent(*id).is_none()
        })
        .collect();
    for id in detached {
        if candidate.node(id).is_some() {
            candidate.destroy_node(id)?;
        }
    }

    let fresh_detached: Vec<NodeId> = fresh
        .node_ids()
        .filter(|id| *id != NodeId::ROOT && !fresh.is_attached(*id) && fresh.parent(*id).is_none())
        .collect();
    for id in fresh_detached {
        recreate_subtree(fresh, id, &mut candidate, &mut map)?;
    }

    Ok(MergeResult {
        ops,
        graph: candidate,
        fresh_to_live: map,
    })
}

fn map_attached(
    fresh: &SceneGraph,
    candidate: &SceneGraph,
    fresh_id: NodeId,
    live_id: NodeId,
    map: &mut HashMap<NodeId, NodeId>,
) -> Result<(), JsError> {
    let fresh_node = fresh
        .node(fresh_id)
        .ok_or_else(|| JsError::ReloadAlign(format!("missing fresh node {fresh_id}")))?;
    let live_node = candidate
        .node(live_id)
        .ok_or_else(|| JsError::ReloadAlign(format!("missing merged node {live_id}")))?;
    if fresh_node.kind() != live_node.kind() {
        return Err(JsError::ReloadAlign(format!(
            "node kind mismatch at {fresh_id}: fresh={:?} merged={:?}",
            fresh_node.kind(),
            live_node.kind()
        )));
    }
    map.insert(fresh_id, live_id);
    let fresh_children = fresh_node.children();
    let live_children = live_node.children();
    if fresh_children.len() != live_children.len() {
        return Err(JsError::ReloadAlign(format!(
            "child count mismatch at {fresh_id}: fresh={} merged={}",
            fresh_children.len(),
            live_children.len()
        )));
    }
    for (fresh_child, live_child) in fresh_children.iter().zip(live_children.iter()) {
        map_attached(fresh, candidate, *fresh_child, *live_child, map)?;
    }
    Ok(())
}

fn recreate_subtree(
    fresh: &SceneGraph,
    fresh_id: NodeId,
    candidate: &mut SceneGraph,
    map: &mut HashMap<NodeId, NodeId>,
) -> Result<NodeId, SceneError> {
    let node = fresh
        .node(fresh_id)
        .ok_or(SceneError::UnknownNode(fresh_id))?;
    let live_id = if node.kind() == ElementKind::TextNode {
        let id = candidate.create_text(node.text().unwrap_or(""))?;
        if let Some(source) = node.source() {
            candidate.set_source(id, Some(source.clone()))?;
        }
        id
    } else {
        candidate.create_element(node.kind(), node.source().cloned())?
    };
    for (name, value) in node.props() {
        candidate.set_prop(live_id, name.clone(), value.clone())?;
    }
    map.insert(fresh_id, live_id);
    for child in node.children() {
        let child_id = recreate_subtree(fresh, *child, candidate, map)?;
        candidate.insert_before(live_id, child_id, None)?;
    }
    Ok(live_id)
}
