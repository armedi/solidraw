//! Page-local id resolution shared by layout, arrow routing and diagnostics.

use std::collections::{BTreeMap, HashMap};
use std::fmt;

use solidraw_core::{ElementKind, NodeId, Point, PropName, PropValue, SceneGraph};

/// Why an `<arrow from/to>` or `<note anchor>` value has no usable target.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ReferenceIssue {
    Missing,
    MalformedEndpoint,
    MalformedAnchor,
    MalformedWaypoints,
    UnknownId(String),
    /// Arrows have no box, so nothing can attach to them.
    ArrowTarget(String),
    /// A note anchored to itself or to its own content.
    SelfAnchor(String),
    /// Notes anchored to each other in a loop.
    AnchorCycle(String),
}

impl fmt::Display for ReferenceIssue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => f.write_str("is missing"),
            Self::MalformedEndpoint => f.write_str("is neither an element id nor an [x, y] point"),
            Self::MalformedAnchor => f.write_str("must be a public element id"),
            Self::MalformedWaypoints => f.write_str("must be a list of [x, y] points"),
            Self::UnknownId(id) => write!(f, "refers to unknown id \"{id}\""),
            Self::ArrowTarget(id) => write!(f, "refers to \"{id}\", which is an arrow"),
            Self::SelfAnchor(id) => write!(f, "refers to \"{id}\", which is part of the note"),
            Self::AnchorCycle(id) => {
                write!(f, "refers to \"{id}\", which is anchored back to this note")
            }
        }
    }
}

/// A resolved arrow endpoint.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Endpoint {
    Node(NodeId),
    /// A point in the coordinate space of the arrow's parent.
    Point(Point),
}

/// Resolved page-local references of one scene graph.
#[derive(Debug, Default)]
pub(crate) struct References {
    /// First attached node, in document order, for every public id.
    ids: HashMap<String, NodeId>,
    /// Notes taken out of normal layout, with the node each is anchored to.
    anchors: BTreeMap<NodeId, NodeId>,
    anchor_issues: BTreeMap<NodeId, ReferenceIssue>,
}

impl References {
    pub(crate) fn new(graph: &SceneGraph) -> Self {
        let mut references = Self::default();
        let mut notes = Vec::new();
        for id in graph.descendants(NodeId::ROOT).skip(1) {
            let Some(node) = graph.node(id) else { continue };
            if let Some(public_id) = node.public_id() {
                references.ids.entry(public_id.to_owned()).or_insert(id);
            }
            if node.kind() == ElementKind::Note {
                notes.push(id);
            }
        }
        for note in notes {
            let anchor = graph.node(note).and_then(|n| n.prop(&PropName::Anchor));
            let resolved = match anchor {
                None | Some(PropValue::Null) => Err(ReferenceIssue::Missing),
                Some(PropValue::String(id)) => references.anchor_target(graph, note, id),
                Some(_) => Err(ReferenceIssue::MalformedAnchor),
            };
            match resolved {
                Ok(target) => {
                    references.anchors.insert(note, target);
                }
                Err(issue) => {
                    references.anchor_issues.insert(note, issue);
                }
            }
        }
        references.break_anchor_cycles(graph);
        references
    }

    fn lookup(&self, graph: &SceneGraph, id: &str) -> Result<NodeId, ReferenceIssue> {
        let target = *self
            .ids
            .get(id)
            .ok_or_else(|| ReferenceIssue::UnknownId(id.to_owned()))?;
        let in_arrow = ancestors_or_self(graph, target)
            .any(|n| graph.node(n).map(|n| n.kind()) == Some(ElementKind::Arrow));
        if in_arrow {
            return Err(ReferenceIssue::ArrowTarget(id.to_owned()));
        }
        Ok(target)
    }

    fn anchor_target(
        &self,
        graph: &SceneGraph,
        note: NodeId,
        id: &str,
    ) -> Result<NodeId, ReferenceIssue> {
        let target = self.lookup(graph, id)?;
        if ancestors_or_self(graph, target).any(|n| n == note) {
            return Err(ReferenceIssue::SelfAnchor(id.to_owned()));
        }
        Ok(target)
    }

    /// Return every note on an anchor cycle to normal layout. Each round only
    /// shrinks `anchors`, so this terminates.
    fn break_anchor_cycles(&mut self, graph: &SceneGraph) {
        loop {
            let on_cycle: Vec<NodeId> = self
                .anchors
                .keys()
                .copied()
                .filter(|note| {
                    let mut cursor = *note;
                    for _ in 0..self.anchors.len() {
                        match self.anchor_dependency(graph, cursor) {
                            Some(next) if next == *note => return true,
                            Some(next) => cursor = next,
                            None => return false,
                        }
                    }
                    false
                })
                .collect();
            if on_cycle.is_empty() {
                return;
            }
            for note in on_cycle {
                self.anchors.remove(&note);
                let id = graph
                    .node(note)
                    .and_then(|n| n.prop(&PropName::Anchor))
                    .and_then(PropValue::as_str)
                    .unwrap_or_default();
                self.anchor_issues
                    .insert(note, ReferenceIssue::AnchorCycle(id.to_owned()));
            }
        }
    }

    /// The anchored note that must be placed before `note` can be.
    pub(crate) fn anchor_dependency(&self, graph: &SceneGraph, note: NodeId) -> Option<NodeId> {
        ancestors_or_self(graph, *self.anchors.get(&note)?).find(|n| self.anchors.contains_key(n))
    }

    /// Notes positioned next to a target instead of by their parent.
    pub(crate) fn anchors(&self) -> &BTreeMap<NodeId, NodeId> {
        &self.anchors
    }

    pub(crate) fn anchor_issue(&self, note: NodeId) -> Option<&ReferenceIssue> {
        self.anchor_issues.get(&note)
    }

    /// Whether the parent container must not reserve space for `id`.
    pub(crate) fn is_out_of_flow(&self, graph: &SceneGraph, id: NodeId) -> bool {
        self.anchors.contains_key(&id)
            || graph.node(id).map(|n| n.kind()) == Some(ElementKind::Arrow)
    }

    /// Whether an arrow's `waypoints` prop is absent or a list of `[x, y]`
    /// points.
    pub(crate) fn waypoints_valid(
        &self,
        graph: &SceneGraph,
        arrow: NodeId,
    ) -> Result<(), ReferenceIssue> {
        match graph.node(arrow).and_then(|n| n.prop(&PropName::Waypoints)) {
            None | Some(PropValue::Null) => Ok(()),
            Some(PropValue::Array(values))
                if values.iter().all(|value| parse_point(value).is_some()) =>
            {
                Ok(())
            }
            Some(_) => Err(ReferenceIssue::MalformedWaypoints),
        }
    }

    /// Resolve the `from` or `to` prop of an arrow.
    pub(crate) fn endpoint(
        &self,
        graph: &SceneGraph,
        arrow: NodeId,
        prop: &PropName,
    ) -> Result<Endpoint, ReferenceIssue> {
        match graph.node(arrow).and_then(|n| n.prop(prop)) {
            None | Some(PropValue::Null) => Err(ReferenceIssue::Missing),
            Some(PropValue::String(id)) => self.lookup(graph, id).map(Endpoint::Node),
            Some(value) => parse_point(value)
                .map(Endpoint::Point)
                .ok_or(ReferenceIssue::MalformedEndpoint),
        }
    }
}

/// Parse an `[x, y]` tuple point.
pub(crate) fn parse_point(value: &PropValue) -> Option<Point> {
    let PropValue::Array(values) = value else {
        return None;
    };
    let [x, y] = values.as_slice() else {
        return None;
    };
    let (x, y) = (x.as_f64()?, y.as_f64()?);
    (x.is_finite() && y.is_finite()).then(|| Point::new(x, y))
}

/// `id`, its parent, and so on up to and including the root.
pub(crate) fn ancestors_or_self(
    graph: &SceneGraph,
    id: NodeId,
) -> impl Iterator<Item = NodeId> + '_ {
    std::iter::successors(Some(id), |id| graph.parent(*id))
}

/// The deepest node containing both `a` and `b`.
pub(crate) fn common_ancestor(graph: &SceneGraph, a: NodeId, b: NodeId) -> Option<NodeId> {
    let chain: Vec<NodeId> = ancestors_or_self(graph, a).collect();
    ancestors_or_self(graph, b).find(|n| chain.contains(n))
}
