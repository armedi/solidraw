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
    let mut ops = old.diff(fresh)?;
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
            let op = SceneOp::DestroyNode { id };
            candidate.apply(op.clone())?;
            ops.push(op);
        }
    }

    let fresh_detached: Vec<NodeId> = fresh
        .node_ids()
        .filter(|id| *id != NodeId::ROOT && !fresh.is_attached(*id) && fresh.parent(*id).is_none())
        .collect();
    for id in fresh_detached {
        recreate_subtree(fresh, id, &mut candidate, &mut map, &mut ops)?;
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
    ops: &mut Vec<SceneOp>,
) -> Result<NodeId, SceneError> {
    let node = fresh
        .node(fresh_id)
        .ok_or(SceneError::UnknownNode(fresh_id))?;
    let live_id = if node.kind() == ElementKind::TextNode {
        let id = candidate.next_id();
        let op = SceneOp::CreateText {
            id,
            text: node.text().unwrap_or("").to_owned(),
        };
        candidate.apply(op.clone())?;
        ops.push(op);
        if let Some(source) = node.source() {
            let op = SceneOp::SetSource {
                id,
                source: Some(source.clone()),
            };
            candidate.apply(op.clone())?;
            ops.push(op);
        }
        id
    } else {
        let id = candidate.next_id();
        let op = SceneOp::CreateElement {
            id,
            kind: node.kind(),
            source: node.source().cloned(),
        };
        candidate.apply(op.clone())?;
        ops.push(op);
        id
    };
    for (name, value) in node.props() {
        let op = SceneOp::SetProp {
            id: live_id,
            name: name.clone(),
            value: value.clone(),
        };
        candidate.apply(op.clone())?;
        ops.push(op);
    }
    map.insert(fresh_id, live_id);
    for child in node.children() {
        let child_id = recreate_subtree(fresh, *child, candidate, map, ops)?;
        let op = SceneOp::InsertBefore {
            parent: live_id,
            child: child_id,
            anchor: None,
        };
        candidate.apply(op.clone())?;
        ops.push(op);
    }
    Ok(live_id)
}
