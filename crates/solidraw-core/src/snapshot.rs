//! ID-free snapshots for serialization and structural equality.

use serde::{Deserialize, Serialize};

use crate::kind::{ElementKind, NodeId};
use crate::props::{PropName, Props};
use crate::scene::{SceneError, SceneGraph};
use crate::source::StructuralKey;

/// A node tree without node ids or detachable state.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SceneSnapshot {
    pub kind: ElementKind,
    pub source: Option<StructuralKey>,
    pub props: Props,
    pub text: Option<String>,
    pub children: Vec<SceneSnapshot>,
}

impl SceneGraph {
    /// Snapshot of the attached tree rooted at [`NodeId::ROOT`].
    pub fn snapshot(&self) -> SceneSnapshot {
        self.snapshot_node(NodeId::ROOT)
    }

    fn snapshot_node(&self, id: NodeId) -> SceneSnapshot {
        let node = self.node(id).expect("snapshot traverses existing nodes");
        SceneSnapshot {
            kind: node.kind(),
            source: node.source().cloned(),
            props: node.props().clone(),
            text: node.text().map(ToOwned::to_owned),
            children: node
                .children()
                .iter()
                .map(|child| self.snapshot_node(*child))
                .collect(),
        }
    }

    /// Rebuild a graph from an ID-free snapshot.
    pub fn from_snapshot(snapshot: SceneSnapshot) -> Result<SceneGraph, SceneError> {
        if snapshot.kind != ElementKind::Root {
            return Err(SceneError::InvalidKind(snapshot.kind));
        }
        let mut graph = SceneGraph::new();
        graph.set_source(NodeId::ROOT, snapshot.source)?;
        for (name, value) in snapshot.props {
            graph.set_prop(NodeId::ROOT, name, value)?;
        }
        for child in snapshot.children {
            graph.insert_child_snapshot(NodeId::ROOT, child)?;
        }
        Ok(graph)
    }

    fn insert_child_snapshot(
        &mut self,
        parent: NodeId,
        snapshot: SceneSnapshot,
    ) -> Result<NodeId, SceneError> {
        if snapshot.kind == ElementKind::Root {
            return Err(SceneError::InvalidKind(snapshot.kind));
        }
        let id = if snapshot.kind == ElementKind::TextNode {
            let id = self.create_text(snapshot.text.unwrap_or_default())?;
            if snapshot.source.is_some() {
                self.set_source(id, snapshot.source)?;
            }
            id
        } else {
            self.create_element(snapshot.kind, snapshot.source)?
        };
        for (name, value) in snapshot.props {
            self.set_prop(id, name, value)?;
        }
        for child in snapshot.children {
            let child_id = self.insert_child_snapshot(id, child)?;
            self.insert_before(id, child_id, None)?;
        }
        self.insert_before(parent, id, None)?;
        Ok(id)
    }
}

/// Convenience helper used by tests and bridges to read a string prop.
pub fn prop_str(props: &Props, name: impl Into<PropName>) -> Option<&str> {
    props.get(&name.into()).and_then(|value| value.as_str())
}
