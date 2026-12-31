//! The retained scene graph and its universal mutation protocol.

use std::collections::BTreeMap;

use thiserror::Error;

use crate::kind::{ElementKind, NodeId};
use crate::mermaid::MermaidData;
use crate::op::SceneOp;
use crate::props::{PropName, Props};
use crate::source::StructuralKey;
use crate::value::PropValue;

/// Errors returned by [`SceneGraph`] mutations and lookups.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum SceneError {
    #[error("unknown node {0}")]
    UnknownNode(NodeId),
    #[error("node {0} already exists or its id was already consumed")]
    NodeExists(NodeId),
    #[error("invalid element kind {0}")]
    InvalidKind(ElementKind),
    #[error("node {0} is not a text node")]
    NotText(NodeId),
    #[error("node {0} is not a mermaid node")]
    NotMermaid(NodeId),
    #[error("mermaid node {0} has invalid intrinsic size")]
    InvalidMermaidSize(NodeId),
    #[error("the root node cannot be inserted, removed or destroyed")]
    RootImmutable,
    #[error("node {0} cannot have children")]
    CannotHaveChildren(NodeId),
    #[error("anchor {anchor} is not a child of parent {parent}")]
    AnchorNotChild { parent: NodeId, anchor: NodeId },
    #[error("cannot insert node {child} into itself or its descendant {parent}")]
    Cycle { parent: NodeId, child: NodeId },
    #[error("non-finite number in prop `{prop}` on node {node}")]
    NonFiniteNumber { node: NodeId, prop: String },
    #[error("node id space exhausted")]
    IdSpaceExhausted,
}

/// A node in a [`SceneGraph`].
#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    id: NodeId,
    kind: ElementKind,
    parent: Option<NodeId>,
    children: Vec<NodeId>,
    props: Props,
    text: Option<String>,
    source: Option<StructuralKey>,
    mermaid: Option<MermaidData>,
    mermaid_error: Option<String>,
}

impl Node {
    pub fn id(&self) -> NodeId {
        self.id
    }

    pub fn kind(&self) -> ElementKind {
        self.kind
    }

    pub fn parent(&self) -> Option<NodeId> {
        self.parent
    }

    pub fn children(&self) -> &[NodeId] {
        &self.children
    }

    pub fn props(&self) -> &Props {
        &self.props
    }

    pub fn prop(&self, name: &PropName) -> Option<&PropValue> {
        self.props.get(name)
    }

    pub fn prop_named(&self, name: &str) -> Option<&PropValue> {
        self.prop(&PropName::parse(name))
    }

    /// Text payload for [`ElementKind::TextNode`] nodes.
    pub fn text(&self) -> Option<&str> {
        self.text.as_deref()
    }

    pub fn source(&self) -> Option<&StructuralKey> {
        self.source.as_ref()
    }

    /// Resolved raw Pele result for [`ElementKind::Mermaid`] nodes.
    pub fn mermaid(&self) -> Option<&MermaidData> {
        self.mermaid.as_ref()
    }

    /// Alias for [`Node::mermaid`].
    pub fn mermaid_data(&self) -> Option<&MermaidData> {
        self.mermaid.as_ref()
    }

    /// Exact render error for a failed [`ElementKind::Mermaid`] node.
    pub fn mermaid_error(&self) -> Option<&str> {
        self.mermaid_error.as_deref()
    }

    /// Resolved success or exact render error for a Mermaid node.
    pub fn mermaid_result(&self) -> Option<Result<&MermaidData, &str>> {
        if let Some(error) = self.mermaid_error() {
            Some(Err(error))
        } else {
            self.mermaid().map(Ok)
        }
    }

    /// The public, page-local `id` prop when it is a non-empty string.
    pub fn public_id(&self) -> Option<&str> {
        self.prop(&PropName::Id)
            .and_then(PropValue::as_str)
            .filter(|value| !value.is_empty())
    }
}

/// The mutable scene tree.
///
/// Nodes not attached to [`NodeId::ROOT`] are kept alive in a detached state
/// so Solid-style reconciliation can build subtrees and insert or cache them
/// later. Use [`SceneGraph::destroy_node`] to reclaim a detached subtree.
#[derive(Clone, Debug)]
pub struct SceneGraph {
    nodes: BTreeMap<NodeId, Node>,
    next_id: u32,
    revision: u64,
}

impl Default for SceneGraph {
    fn default() -> Self {
        Self::new()
    }
}

impl SceneGraph {
    pub fn new() -> Self {
        let root = Node {
            id: NodeId::ROOT,
            kind: ElementKind::Root,
            parent: None,
            children: Vec::new(),
            props: Props::new(),
            text: None,
            source: None,
            mermaid: None,
            mermaid_error: None,
        };
        let mut nodes = BTreeMap::new();
        nodes.insert(NodeId::ROOT, root);
        Self {
            nodes,
            next_id: 1,
            revision: 0,
        }
    }

    /// Monotonic mutation counter, bumped only when a mutation changes state.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// The next id that [`SceneGraph::create_element`] / `create_text` will use.
    pub fn next_id(&self) -> NodeId {
        NodeId(self.next_id)
    }

    pub fn root(&self) -> &Node {
        self.nodes
            .get(&NodeId::ROOT)
            .expect("every scene graph has a root")
    }

    pub fn node(&self, id: NodeId) -> Option<&Node> {
        self.nodes.get(&id)
    }

    pub fn nodes(&self) -> impl Iterator<Item = &Node> + '_ {
        self.nodes.values()
    }

    pub fn node_ids(&self) -> impl Iterator<Item = NodeId> + '_ {
        self.nodes.keys().copied()
    }

    /// Number of live nodes, including the root and any detached nodes.
    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    fn bump(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    fn allocate_id(&mut self) -> Result<NodeId, SceneError> {
        if self.next_id == u32::MAX {
            return Err(SceneError::IdSpaceExhausted);
        }
        let id = NodeId(self.next_id);
        self.next_id += 1;
        Ok(id)
    }

    /// Create a detached element node.
    pub fn create_element(
        &mut self,
        kind: ElementKind,
        source: Option<StructuralKey>,
    ) -> Result<NodeId, SceneError> {
        if !kind.is_intrinsic() {
            return Err(SceneError::InvalidKind(kind));
        }
        let id = self.allocate_id()?;
        let node = Node {
            id,
            kind,
            parent: None,
            children: Vec::new(),
            props: Props::new(),
            text: None,
            source,
            mermaid: None,
            mermaid_error: None,
        };
        self.nodes.insert(id, node);
        self.bump();
        Ok(id)
    }

    /// Create a detached text node. Empty text is allowed.
    pub fn create_text(&mut self, text: impl Into<String>) -> Result<NodeId, SceneError> {
        let id = self.allocate_id()?;
        let node = Node {
            id,
            kind: ElementKind::TextNode,
            parent: None,
            children: Vec::new(),
            props: Props::new(),
            text: Some(text.into()),
            source: None,
            mermaid: None,
            mermaid_error: None,
        };
        self.nodes.insert(id, node);
        self.bump();
        Ok(id)
    }

    fn validate_explicit_id(&self, id: NodeId) -> Result<(), SceneError> {
        if id.raw() == u32::MAX {
            return Err(SceneError::IdSpaceExhausted);
        }
        if id.raw() < self.next_id || self.nodes.contains_key(&id) {
            return Err(SceneError::NodeExists(id));
        }
        Ok(())
    }

    fn create_element_at(
        &mut self,
        id: NodeId,
        kind: ElementKind,
        source: Option<StructuralKey>,
    ) -> Result<(), SceneError> {
        if !kind.is_intrinsic() {
            return Err(SceneError::InvalidKind(kind));
        }
        self.validate_explicit_id(id)?;
        let node = Node {
            id,
            kind,
            parent: None,
            children: Vec::new(),
            props: Props::new(),
            text: None,
            source,
            mermaid: None,
            mermaid_error: None,
        };
        self.nodes.insert(id, node);
        self.next_id = id.raw() + 1;
        self.bump();
        Ok(())
    }

    fn create_text_at(&mut self, id: NodeId, text: String) -> Result<(), SceneError> {
        self.validate_explicit_id(id)?;
        let node = Node {
            id,
            kind: ElementKind::TextNode,
            parent: None,
            children: Vec::new(),
            props: Props::new(),
            text: Some(text),
            source: None,
            mermaid: None,
            mermaid_error: None,
        };
        self.nodes.insert(id, node);
        self.next_id = id.raw() + 1;
        self.bump();
        Ok(())
    }

    /// Set or clear the structural source key. Returns whether state changed.
    pub fn set_source(
        &mut self,
        id: NodeId,
        source: Option<StructuralKey>,
    ) -> Result<bool, SceneError> {
        let node = self.nodes.get_mut(&id).ok_or(SceneError::UnknownNode(id))?;
        if node.source == source {
            return Ok(false);
        }
        node.source = source;
        self.bump();
        Ok(true)
    }

    /// Set a prop. Rejects NaN/infinity recursively and returns whether the
    /// stored value changed.
    pub fn set_prop(
        &mut self,
        id: NodeId,
        name: impl Into<PropName>,
        value: impl Into<PropValue>,
    ) -> Result<bool, SceneError> {
        let name = name.into();
        let value = value.into();
        let node = self.nodes.get_mut(&id).ok_or(SceneError::UnknownNode(id))?;
        if !value.is_finite() {
            return Err(SceneError::NonFiniteNumber {
                node: id,
                prop: name.as_str().to_owned(),
            });
        }
        if node.props.get(&name) == Some(&value) {
            return Ok(false);
        }
        node.props.insert(name, value);
        self.bump();
        Ok(true)
    }

    /// Remove a prop. Returns whether a prop was present.
    pub fn remove_prop(
        &mut self,
        id: NodeId,
        name: impl Into<PropName>,
    ) -> Result<bool, SceneError> {
        let name = name.into();
        let node = self.nodes.get_mut(&id).ok_or(SceneError::UnknownNode(id))?;
        if node.props.remove(&name).is_none() {
            return Ok(false);
        }
        self.bump();
        Ok(true)
    }

    /// Replace the text of a text node.
    pub fn replace_text(
        &mut self,
        id: NodeId,
        text: impl Into<String>,
    ) -> Result<bool, SceneError> {
        let node = self.nodes.get_mut(&id).ok_or(SceneError::UnknownNode(id))?;
        if node.kind != ElementKind::TextNode {
            return Err(SceneError::NotText(id));
        }
        let text = text.into();
        if node.text.as_deref() == Some(text.as_str()) {
            return Ok(false);
        }
        node.text = Some(text);
        self.bump();
        Ok(true)
    }

    /// Set or clear the resolved raw Pele data on a [`ElementKind::Mermaid`]
    /// node. Returns whether the stored value changed.
    pub fn set_mermaid(
        &mut self,
        id: NodeId,
        value: Option<MermaidData>,
    ) -> Result<bool, SceneError> {
        let node = self.nodes.get_mut(&id).ok_or(SceneError::UnknownNode(id))?;
        if node.kind != ElementKind::Mermaid {
            return Err(SceneError::NotMermaid(id));
        }
        if let Some(data) = &value
            && (!data.width.is_finite()
                || !data.height.is_finite()
                || data.width <= 0.0
                || data.height <= 0.0)
        {
            return Err(SceneError::InvalidMermaidSize(id));
        }
        if node.mermaid == value && node.mermaid_error.is_none() {
            return Ok(false);
        }
        node.mermaid = value;
        node.mermaid_error = None;
        self.bump();
        Ok(true)
    }

    /// Set or clear the exact render error on a [`ElementKind::Mermaid`] node.
    pub fn set_mermaid_error(
        &mut self,
        id: NodeId,
        message: Option<String>,
    ) -> Result<bool, SceneError> {
        let node = self.nodes.get_mut(&id).ok_or(SceneError::UnknownNode(id))?;
        if node.kind != ElementKind::Mermaid {
            return Err(SceneError::NotMermaid(id));
        }
        if node.mermaid_error == message && (message.is_some() || node.mermaid.is_none()) {
            return Ok(false);
        }
        if message.is_some() {
            node.mermaid = None;
        }
        node.mermaid_error = message;
        self.bump();
        Ok(true)
    }

    /// Store the resolved success or error result for a Mermaid node.
    pub fn set_mermaid_result(
        &mut self,
        id: NodeId,
        result: Result<MermaidData, String>,
    ) -> Result<bool, SceneError> {
        match result {
            Ok(data) => self.set_mermaid(id, Some(data)),
            Err(message) => self.set_mermaid_error(id, Some(message)),
        }
    }

    /// Insert or move `child` under `parent`, immediately before `anchor`
    /// (or at the end when `anchor` is `None`).
    ///
    /// The whole operation is validated before any mutation. Inserting a child
    /// already in place at the requested position is a no-op.
    pub fn insert_before(
        &mut self,
        parent: NodeId,
        child: NodeId,
        anchor: Option<NodeId>,
    ) -> Result<bool, SceneError> {
        let parent_node = self
            .nodes
            .get(&parent)
            .ok_or(SceneError::UnknownNode(parent))?;
        if parent_node.kind == ElementKind::TextNode {
            return Err(SceneError::CannotHaveChildren(parent));
        }
        if child == NodeId::ROOT {
            return Err(SceneError::RootImmutable);
        }
        let child_node = self
            .nodes
            .get(&child)
            .ok_or(SceneError::UnknownNode(child))?;
        if child == parent {
            return Err(SceneError::Cycle { parent, child });
        }

        let mut cursor = Some(parent);
        while let Some(current) = cursor {
            if current == child {
                return Err(SceneError::Cycle { parent, child });
            }
            cursor = self.nodes.get(&current).and_then(Node::parent);
        }

        let old_parent = child_node.parent;
        let old_index = old_parent.and_then(|prev| {
            self.nodes.get(&prev).and_then(|node| {
                node.children
                    .iter()
                    .position(|candidate| *candidate == child)
            })
        });

        if let Some(anchor_id) = anchor {
            self.nodes
                .get(&anchor_id)
                .ok_or(SceneError::UnknownNode(anchor_id))?;
            if !self
                .nodes
                .get(&parent)
                .expect("parent exists")
                .children
                .contains(&anchor_id)
            {
                return Err(SceneError::AnchorNotChild {
                    parent,
                    anchor: anchor_id,
                });
            }
            if anchor_id == child {
                return Ok(false);
            }
        }

        if old_parent == Some(parent) {
            let old_position = old_index.expect("attached child has a position");
            let children = &self.nodes.get(&parent).expect("parent exists").children;
            let target_after_detach = match anchor {
                None => children.len() - 1,
                Some(anchor_id) => {
                    let anchor_position = children
                        .iter()
                        .position(|candidate| *candidate == anchor_id)
                        .expect("validated anchor child");
                    if anchor_position < old_position {
                        anchor_position
                    } else {
                        anchor_position - 1
                    }
                }
            };
            if target_after_detach == old_position {
                return Ok(false);
            }
        }

        if let Some(previous_parent) = old_parent {
            if let Some(previous) = self.nodes.get_mut(&previous_parent)
                && let Some(position) = previous
                    .children
                    .iter()
                    .position(|candidate| *candidate == child)
            {
                previous.children.remove(position);
            }
            self.nodes.get_mut(&child).expect("child exists").parent = None;
        }

        let insert_at = match anchor {
            None => self
                .nodes
                .get(&parent)
                .expect("parent exists")
                .children
                .len(),
            Some(anchor_id) => self
                .nodes
                .get(&parent)
                .expect("parent exists")
                .children
                .iter()
                .position(|candidate| *candidate == anchor_id)
                .expect("validated anchor child"),
        };
        self.nodes
            .get_mut(&parent)
            .expect("parent exists")
            .children
            .insert(insert_at, child);
        self.nodes.get_mut(&child).expect("child exists").parent = Some(parent);
        self.bump();
        Ok(true)
    }

    /// Detach a node (and its subtree) from its parent while retaining it in
    /// the graph so it can be reinserted. Detached nodes are not freed here.
    pub fn remove_node(&mut self, id: NodeId) -> Result<bool, SceneError> {
        if id == NodeId::ROOT {
            return Err(SceneError::RootImmutable);
        }
        let node = self.nodes.get(&id).ok_or(SceneError::UnknownNode(id))?;
        let Some(parent) = node.parent else {
            return Ok(false);
        };
        if let Some(parent_node) = self.nodes.get_mut(&parent)
            && let Some(position) = parent_node
                .children
                .iter()
                .position(|candidate| *candidate == id)
        {
            parent_node.children.remove(position);
        }
        self.nodes.get_mut(&id).expect("node exists").parent = None;
        self.bump();
        Ok(true)
    }

    /// Free a node and all of its descendants, attached or detached. Returns
    /// the number of removed nodes.
    pub fn destroy_node(&mut self, id: NodeId) -> Result<usize, SceneError> {
        if id == NodeId::ROOT {
            return Err(SceneError::RootImmutable);
        }
        let node = self.nodes.get(&id).ok_or(SceneError::UnknownNode(id))?;
        let parent = node.parent;
        let removed: Vec<NodeId> = self.descendants(id).collect();
        if let Some(parent) = parent
            && let Some(parent_node) = self.nodes.get_mut(&parent)
            && let Some(position) = parent_node
                .children
                .iter()
                .position(|candidate| *candidate == id)
        {
            parent_node.children.remove(position);
        }
        for node_id in &removed {
            self.nodes.remove(node_id);
        }
        self.bump();
        Ok(removed.len())
    }

    /// Remove every node except the root, clear root props/source, and keep the
    /// id counter monotonic so ids are never reused.
    pub fn clear(&mut self) {
        let mut changed = self.nodes.len() > 1;
        if let Some(root) = self.nodes.get_mut(&NodeId::ROOT) {
            if !root.children.is_empty() || !root.props.is_empty() || root.source.is_some() {
                changed = true;
            }
            root.children.clear();
            root.props.clear();
            root.source = None;
        }
        self.nodes.retain(|id, _| *id == NodeId::ROOT);
        if changed {
            self.bump();
        }
    }

    /// Apply one scene op atomically.
    pub fn apply(&mut self, op: SceneOp) -> Result<(), SceneError> {
        match op {
            SceneOp::CreateElement { id, kind, source } => self.create_element_at(id, kind, source),
            SceneOp::CreateText { id, text } => self.create_text_at(id, text),
            SceneOp::SetSource { id, source } => {
                self.set_source(id, source)?;
                Ok(())
            }
            SceneOp::SetProp { id, name, value } => {
                self.set_prop(id, name, value)?;
                Ok(())
            }
            SceneOp::RemoveProp { id, name } => {
                self.remove_prop(id, name)?;
                Ok(())
            }
            SceneOp::ReplaceText { id, text } => {
                self.replace_text(id, text)?;
                Ok(())
            }
            SceneOp::InsertBefore {
                parent,
                child,
                anchor,
            } => {
                self.insert_before(parent, child, anchor)?;
                Ok(())
            }
            SceneOp::RemoveNode { id } => {
                self.remove_node(id)?;
                Ok(())
            }
            SceneOp::DestroyNode { id } => {
                self.destroy_node(id)?;
                Ok(())
            }
            SceneOp::Clear => {
                self.clear();
                Ok(())
            }
        }
    }

    /// Apply a sequence of scene ops in order.
    pub fn apply_all<I>(&mut self, ops: I) -> Result<(), SceneError>
    where
        I: IntoIterator<Item = SceneOp>,
    {
        for op in ops {
            self.apply(op)?;
        }
        Ok(())
    }

    pub fn parent(&self, id: NodeId) -> Option<NodeId> {
        self.nodes.get(&id).and_then(Node::parent)
    }

    pub fn first_child(&self, id: NodeId) -> Option<NodeId> {
        self.nodes
            .get(&id)
            .and_then(|node| node.children.first().copied())
    }

    pub fn next_sibling(&self, id: NodeId) -> Option<NodeId> {
        let node = self.nodes.get(&id)?;
        let parent = node.parent?;
        let siblings = &self.nodes.get(&parent)?.children;
        let position = siblings.iter().position(|candidate| *candidate == id)?;
        siblings.get(position + 1).copied()
    }

    /// Whether `id` is reachable from the root. The root itself is attached.
    pub fn is_attached(&self, id: NodeId) -> bool {
        if !self.nodes.contains_key(&id) {
            return false;
        }
        if id == NodeId::ROOT {
            return true;
        }
        let mut cursor = self.nodes.get(&id).and_then(Node::parent);
        while let Some(current) = cursor {
            if current == NodeId::ROOT {
                return true;
            }
            cursor = self.nodes.get(&current).and_then(Node::parent);
        }
        false
    }

    fn collect_descendants(&self, id: NodeId, out: &mut Vec<NodeId>) {
        if !self.nodes.contains_key(&id) {
            return;
        }
        out.push(id);
        if let Some(node) = self.nodes.get(&id) {
            for child in &node.children {
                self.collect_descendants(*child, out);
            }
        }
    }

    /// Preorder iterator over `id` and its descendants, attached or not.
    pub fn descendants(&self, id: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        let mut out = Vec::new();
        self.collect_descendants(id, &mut out);
        out.into_iter()
    }

    /// First attached node whose public non-empty string `id` prop matches.
    pub fn node_by_id(&self, public_id: &str) -> Option<NodeId> {
        if public_id.is_empty() {
            return None;
        }
        self.attached_preorder().into_iter().find(|id| {
            self.nodes
                .get(id)
                .and_then(Node::public_id)
                .is_some_and(|candidate| candidate == public_id)
        })
    }

    /// All attached nodes whose public non-empty string `id` prop matches, in
    /// document order.
    pub fn nodes_by_id(&self, public_id: &str) -> Vec<NodeId> {
        if public_id.is_empty() {
            return Vec::new();
        }
        self.attached_preorder()
            .into_iter()
            .filter(|id| {
                self.nodes
                    .get(id)
                    .and_then(Node::public_id)
                    .is_some_and(|candidate| candidate == public_id)
            })
            .collect()
    }

    /// All attached nodes with the given structural key, in document order.
    /// Keys are not globally unique (reused components yield duplicates).
    pub fn nodes_by_key(&self, key: &StructuralKey) -> Vec<NodeId> {
        self.attached_preorder()
            .into_iter()
            .filter(|id| {
                self.nodes
                    .get(id)
                    .and_then(Node::source)
                    .is_some_and(|candidate| candidate == key)
            })
            .collect()
    }

    fn attached_preorder(&self) -> Vec<NodeId> {
        let mut out = Vec::new();
        self.collect_descendants(NodeId::ROOT, &mut out);
        out
    }

    /// Concatenated text content of a node's subtree (or its own text for a
    /// text node).
    pub fn text_content(&self, id: NodeId) -> String {
        let Some(node) = self.nodes.get(&id) else {
            return String::new();
        };
        if node.kind == ElementKind::TextNode {
            return node.text.clone().unwrap_or_default();
        }
        let mut out = String::new();
        for descendant in self.descendants(id) {
            if let Some(node) = self.nodes.get(&descendant)
                && node.kind == ElementKind::TextNode
                && let Some(text) = &node.text
            {
                out.push_str(text);
            }
        }
        out
    }

    /// Deterministic structural diff that transforms `self` into `next`.
    pub fn diff(&self, next: &SceneGraph) -> Result<Vec<SceneOp>, SceneError> {
        crate::diff::diff(self, next)
    }
}
