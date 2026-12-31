//! Deterministic structural diffing between two scene graphs.

use std::collections::BTreeSet;

use crate::kind::{ElementKind, NodeId};
use crate::op::SceneOp;
use crate::props::PropName;
use crate::scene::{Node, SceneError, SceneGraph};
use crate::source::InstanceKey;

/// Compute a deterministic sequence of ops that transforms `old` into `new`.
///
/// Matched nodes keep their ids in `old`. New nodes are allocated from
/// `old.next_id()`. Nodes are matched per parent, by kind, in this order:
/// equal public `id`, equal structural source key, then remaining document
/// order when public ids and explicit instance keys do not conflict.
pub fn diff(old: &SceneGraph, new: &SceneGraph) -> Result<Vec<SceneOp>, SceneError> {
    let mut ops = Vec::new();
    let mut next_id = old.next_id().raw();
    sync_node(old, new, NodeId::ROOT, NodeId::ROOT, &mut ops, &mut next_id)?;
    Ok(ops)
}

fn alloc_id(next_id: &mut u32) -> Result<NodeId, SceneError> {
    if *next_id == u32::MAX {
        return Err(SceneError::IdSpaceExhausted);
    }
    let id = NodeId(*next_id);
    *next_id += 1;
    Ok(id)
}

fn public_ids_conflict(old_node: &Node, new_node: &Node) -> bool {
    match (old_node.public_id(), new_node.public_id()) {
        (Some(old_id), Some(new_id)) => old_id != new_id,
        _ => false,
    }
}

fn explicit_key(node: &Node) -> Option<&str> {
    match node.source().and_then(|source| source.instance.as_ref()) {
        Some(InstanceKey::Key(key)) => Some(key.as_str()),
        _ => None,
    }
}

fn instance_keys_conflict(old_node: &Node, new_node: &Node) -> bool {
    match (explicit_key(old_node), explicit_key(new_node)) {
        (Some(old_key), Some(new_key)) => old_key != new_key,
        _ => false,
    }
}

fn compatible(old_node: &Node, new_node: &Node) -> bool {
    !public_ids_conflict(old_node, new_node) && !instance_keys_conflict(old_node, new_node)
}

fn sync_node(
    old: &SceneGraph,
    new: &SceneGraph,
    old_id: NodeId,
    new_id: NodeId,
    ops: &mut Vec<SceneOp>,
    next_id: &mut u32,
) -> Result<(), SceneError> {
    let old_node = old.node(old_id).ok_or(SceneError::UnknownNode(old_id))?;
    let new_node = new.node(new_id).ok_or(SceneError::UnknownNode(new_id))?;

    if old_node.source() != new_node.source() {
        ops.push(SceneOp::SetSource {
            id: old_id,
            source: new_node.source().cloned(),
        });
    }

    let mut prop_names: BTreeSet<PropName> = old_node.props().keys().cloned().collect();
    prop_names.extend(new_node.props().keys().cloned());
    for name in prop_names {
        let old_value = old_node.props().get(&name);
        let new_value = new_node.props().get(&name);
        match (old_value, new_value) {
            (_, None) => ops.push(SceneOp::RemoveProp { id: old_id, name }),
            (old_value, Some(new_value)) if old_value != Some(new_value) => {
                ops.push(SceneOp::SetProp {
                    id: old_id,
                    name,
                    value: new_value.clone(),
                });
            }
            _ => {}
        }
    }

    if new_node.kind() == ElementKind::TextNode {
        let old_text = old_node.text().unwrap_or("");
        let new_text = new_node.text().unwrap_or("");
        if old_text != new_text {
            ops.push(SceneOp::ReplaceText {
                id: old_id,
                text: new_text.to_owned(),
            });
        }
    }

    sync_children(
        old,
        new,
        old_id,
        old_node.children(),
        new_node.children(),
        ops,
        next_id,
    )
}

fn sync_children(
    old: &SceneGraph,
    new: &SceneGraph,
    parent_actual: NodeId,
    old_children: &[NodeId],
    new_children: &[NodeId],
    ops: &mut Vec<SceneOp>,
    next_id: &mut u32,
) -> Result<(), SceneError> {
    let mut matches: Vec<Option<NodeId>> = vec![None; new_children.len()];
    let mut used_old = vec![false; old_children.len()];

    // Pass 1: equal non-empty public `id`.
    for (new_index, new_child_id) in new_children.iter().enumerate() {
        let new_node = new
            .node(*new_child_id)
            .ok_or(SceneError::UnknownNode(*new_child_id))?;
        let Some(public_id) = new_node.public_id() else {
            continue;
        };
        for (old_index, old_child_id) in old_children.iter().enumerate() {
            if used_old[old_index] {
                continue;
            }
            let old_node = old
                .node(*old_child_id)
                .ok_or(SceneError::UnknownNode(*old_child_id))?;
            if old_node.kind() == new_node.kind() && old_node.public_id() == Some(public_id) {
                matches[new_index] = Some(*old_child_id);
                used_old[old_index] = true;
                break;
            }
        }
    }

    // Pass 2: equal structural source key.
    for (new_index, new_child_id) in new_children.iter().enumerate() {
        if matches[new_index].is_some() {
            continue;
        }
        let new_node = new
            .node(*new_child_id)
            .ok_or(SceneError::UnknownNode(*new_child_id))?;
        let Some(new_source) = new_node.source() else {
            continue;
        };
        for (old_index, old_child_id) in old_children.iter().enumerate() {
            if used_old[old_index] {
                continue;
            }
            let old_node = old
                .node(*old_child_id)
                .ok_or(SceneError::UnknownNode(*old_child_id))?;
            if old_node.kind() == new_node.kind() && old_node.source() == Some(new_source) {
                matches[new_index] = Some(*old_child_id);
                used_old[old_index] = true;
                break;
            }
        }
    }

    // Pass 3: remaining document order, respecting id/key conflicts.
    for (new_index, new_child_id) in new_children.iter().enumerate() {
        if matches[new_index].is_some() {
            continue;
        }
        let new_node = new
            .node(*new_child_id)
            .ok_or(SceneError::UnknownNode(*new_child_id))?;
        for (old_index, old_child_id) in old_children.iter().enumerate() {
            if used_old[old_index] {
                continue;
            }
            let old_node = old
                .node(*old_child_id)
                .ok_or(SceneError::UnknownNode(*old_child_id))?;
            if old_node.kind() == new_node.kind() && compatible(old_node, new_node) {
                matches[new_index] = Some(*old_child_id);
                used_old[old_index] = true;
                break;
            }
        }
    }

    // Remove unmatched old children.
    for (old_index, old_child_id) in old_children.iter().enumerate() {
        if !used_old[old_index] {
            ops.push(SceneOp::DestroyNode { id: *old_child_id });
        }
    }

    // Create unmatched new subtrees detached, or reuse matched ids.
    let mut actual_ids = vec![NodeId::ROOT; new_children.len()];
    for (new_index, new_child_id) in new_children.iter().enumerate() {
        if let Some(old_child_id) = matches[new_index] {
            actual_ids[new_index] = old_child_id;
        } else {
            actual_ids[new_index] = create_subtree(new, *new_child_id, ops, next_id)?;
        }
    }

    // Reconcile matched children recursively.
    for (new_index, new_child_id) in new_children.iter().enumerate() {
        if let Some(old_child_id) = matches[new_index] {
            sync_node(old, new, old_child_id, *new_child_id, ops, next_id)?;
        }
    }

    // Place children right-to-left against a simulated current order so each
    // emitted anchor is already attached in the target position.
    let mut simulated: Vec<NodeId> = old_children
        .iter()
        .enumerate()
        .filter(|(old_index, _)| used_old[*old_index])
        .map(|(_, old_child_id)| *old_child_id)
        .collect();
    let len = actual_ids.len();
    for index in (0..len).rev() {
        let child = actual_ids[index];
        let anchor = if index + 1 < len {
            Some(actual_ids[index + 1])
        } else {
            None
        };
        let satisfied = match anchor {
            None => simulated.last().copied() == Some(child),
            Some(anchor_id) => match (
                simulated.iter().position(|candidate| *candidate == child),
                simulated
                    .iter()
                    .position(|candidate| *candidate == anchor_id),
            ) {
                (Some(child_pos), Some(anchor_pos)) => child_pos + 1 == anchor_pos,
                _ => false,
            },
        };
        if satisfied {
            continue;
        }
        ops.push(SceneOp::InsertBefore {
            parent: parent_actual,
            child,
            anchor,
        });
        if let Some(position) = simulated.iter().position(|candidate| *candidate == child) {
            simulated.remove(position);
        }
        match anchor {
            None => simulated.push(child),
            Some(anchor_id) => {
                let position = simulated
                    .iter()
                    .position(|candidate| *candidate == anchor_id)
                    .expect("anchor already placed while walking right-to-left");
                simulated.insert(position, child);
            }
        }
    }

    Ok(())
}

fn create_subtree(
    new: &SceneGraph,
    new_id: NodeId,
    ops: &mut Vec<SceneOp>,
    next_id: &mut u32,
) -> Result<NodeId, SceneError> {
    let node = new.node(new_id).ok_or(SceneError::UnknownNode(new_id))?;
    if node.kind() == ElementKind::Root {
        return Err(SceneError::InvalidKind(node.kind()));
    }
    let id = alloc_id(next_id)?;
    if node.kind() == ElementKind::TextNode {
        ops.push(SceneOp::CreateText {
            id,
            text: node.text().unwrap_or("").to_owned(),
        });
        if node.source().is_some() {
            ops.push(SceneOp::SetSource {
                id,
                source: node.source().cloned(),
            });
        }
    } else {
        ops.push(SceneOp::CreateElement {
            id,
            kind: node.kind(),
            source: node.source().cloned(),
        });
    }
    for (name, value) in node.props() {
        ops.push(SceneOp::SetProp {
            id,
            name: name.clone(),
            value: value.clone(),
        });
    }
    for child in node.children() {
        let child_id = create_subtree(new, *child, ops, next_id)?;
        ops.push(SceneOp::InsertBefore {
            parent: id,
            child: child_id,
            anchor: None,
        });
    }
    Ok(id)
}
