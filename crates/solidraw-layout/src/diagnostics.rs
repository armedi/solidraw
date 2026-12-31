//! Structured problems in a solved scene, for `solidraw check`.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::{Deserialize, Serialize};
use solidraw_core::{ElementKind, NodeId, PropName, PropValue, Rect, SceneGraph, SourceLoc};

use crate::arrows::outline;
use crate::references::{References, ancestors_or_self, common_ancestor};
use crate::result::LayoutResult;
use crate::style::has_explicit_size;
use crate::turn::Turn;

/// Overhang and overlap up to this many pixels is rounding, not a problem.
const TOLERANCE: f64 = 0.5;

/// Attribute that marks an overlap as intended. On a `<canvas>` it covers all
/// of the canvas's content, elsewhere the element and its content. It is a
/// `data-*` attribute so that TSX accepts it on every element.
const OVERLAY_ATTRIBUTE: &str = "data-overlay";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    /// The scene is not what its source says: something is missing.
    Error,
    /// Everything is drawn, but probably not as intended.
    Warning,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticCode {
    /// The public `id` is already used by an earlier element.
    DuplicateId,
    /// An arrow `from`/`to` or note `anchor` has no usable target.
    UnresolvedReference,
    /// Two unrelated elements cover each other.
    OverlappingNodes,
    /// Text extends past the box it belongs to.
    ClippedText,
    /// Content extends past a `<frame>` with an explicit size.
    FrameOverflow,
    /// A `<mermaid>` diagram source is empty or Pele rejected it.
    MermaidError,
}

impl DiagnosticCode {
    pub fn severity(self) -> Severity {
        match self {
            Self::DuplicateId | Self::UnresolvedReference | Self::MermaidError => Severity::Error,
            Self::OverlappingNodes | Self::ClippedText | Self::FrameOverflow => Severity::Warning,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LayoutDiagnostic {
    pub severity: Severity,
    pub code: DiagnosticCode,
    /// The element to change.
    pub node_id: NodeId,
    /// The other element involved: the overlapped node, the frame that is
    /// escaped, or the first user of a duplicate id.
    pub related_node_id: Option<NodeId>,
    /// Props of `node_id` that cause the problem, when specific ones do.
    pub fields: Vec<PropName>,
    pub source_loc: Option<SourceLoc>,
    pub message: String,
    /// The affected area in scene coordinates, when the node has geometry.
    pub bounds: Option<Rect>,
}

/// Diagnostics in document order of the element to change.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LayoutDiagnostics {
    pub diagnostics: Vec<LayoutDiagnostic>,
}

impl LayoutDiagnostics {
    pub fn is_empty(&self) -> bool {
        self.diagnostics.is_empty()
    }

    pub fn has_errors(&self) -> bool {
        self.iter().any(|d| d.severity == Severity::Error)
    }

    pub fn iter(&self) -> impl Iterator<Item = &LayoutDiagnostic> {
        self.diagnostics.iter()
    }
}

/// Report problems in `layout`, which must be the solved layout of `graph`.
pub fn diagnose(graph: &SceneGraph, layout: &LayoutResult) -> LayoutDiagnostics {
    let order: Vec<NodeId> = graph.descendants(NodeId::ROOT).skip(1).collect();
    let mut check = Check {
        graph,
        layout,
        found: Vec::new(),
    };
    check.duplicate_ids(&order);
    check.references(&order);
    check.mermaid_errors(&order);
    check.overlaps(&order);
    check.clipped_text(&order);
    check.frame_overflow(&order);

    let rank: HashMap<NodeId, usize> = order.iter().enumerate().map(|(i, n)| (*n, i)).collect();
    let mut diagnostics = check.found;
    // Stable, so entries that tie keep the document order they were found in.
    diagnostics.sort_by_key(|d| (rank.get(&d.node_id).copied(), d.code));
    LayoutDiagnostics { diagnostics }
}

struct Check<'a> {
    graph: &'a SceneGraph,
    layout: &'a LayoutResult,
    found: Vec<LayoutDiagnostic>,
}

impl Check<'_> {
    fn report(
        &mut self,
        code: DiagnosticCode,
        node_id: NodeId,
        related_node_id: Option<NodeId>,
        fields: Vec<PropName>,
        message: String,
        bounds: Option<Rect>,
    ) {
        self.found.push(LayoutDiagnostic {
            severity: code.severity(),
            code,
            node_id,
            related_node_id,
            fields,
            source_loc: self
                .graph
                .node(node_id)
                .and_then(|node| node.source())
                .map(|source| source.loc.clone()),
            message,
            bounds,
        });
    }

    fn kind(&self, id: NodeId) -> ElementKind {
        self.graph.node(id).map_or(ElementKind::Root, |n| n.kind())
    }

    fn rect(&self, id: NodeId) -> Option<Rect> {
        self.layout.get(id).map(|layout| layout.rect)
    }

    fn turn(&self, id: NodeId) -> Turn {
        Turn::of(self.graph, self.layout, id)
    }

    /// Upright bounds of an element as drawn.
    fn drawn(&self, id: NodeId) -> Option<Rect> {
        self.extents(id, self.turn(id))
    }

    /// Upright bounds of an element moved by `turn`. A turned circle takes less
    /// room than its turned box.
    fn extents(&self, id: NodeId, turn: Turn) -> Option<Rect> {
        let layout = self.layout.get(id)?;
        if turn.is_none() {
            return Some(layout.rect);
        }
        Rect::from_points(outline(layout).into_iter().map(|point| turn.point(point)))
    }

    /// Bounds of an element as seen from inside `viewer`.
    fn seen_from(&self, viewer: NodeId, id: NodeId) -> Option<Rect> {
        self.extents(id, self.turn(id).relative_to(self.turn(viewer)))
    }

    /// Whether `inner` is drawn within `outer`.
    fn covers(&self, outer: NodeId, inner: NodeId) -> bool {
        match (self.rect(outer), self.seen_from(outer, inner)) {
            (Some(rect), Some(content)) => contains(&rect, &content),
            _ => false,
        }
    }

    /// `<box id="api">`, or `<box>` without a public id.
    fn name(&self, id: NodeId) -> String {
        let kind = self.kind(id);
        match self.graph.node(id).and_then(|node| node.public_id()) {
            Some(public_id) => format!("<{kind} id=\"{public_id}\">"),
            None => format!("<{kind}>"),
        }
    }

    fn duplicate_ids(&mut self, order: &[NodeId]) {
        let mut first: BTreeMap<&str, NodeId> = BTreeMap::new();
        for id in order {
            let Some(public_id) = self.graph.node(*id).and_then(|node| node.public_id()) else {
                continue;
            };
            let Some(original) = first.get(public_id).copied() else {
                first.insert(public_id, *id);
                continue;
            };
            let message = format!(
                "id \"{public_id}\" is already used by an earlier <{}>; references resolve to that one",
                self.kind(original)
            );
            let bounds = self.drawn(*id).or_else(|| {
                let arrow = self.layout.arrow(*id)?;
                Some(self.turn(*id).bounds(arrow.bounds()))
            });
            self.report(
                DiagnosticCode::DuplicateId,
                *id,
                Some(original),
                vec![PropName::Id],
                message,
                bounds,
            );
        }
    }

    fn references(&mut self, order: &[NodeId]) {
        let references = References::new(self.graph);
        for id in order {
            let issues: Vec<(PropName, String)> = match self.kind(*id) {
                ElementKind::Arrow => {
                    let mut issues: Vec<(PropName, String)> = [PropName::From, PropName::To]
                        .into_iter()
                        .filter_map(|prop| {
                            let issue = references.endpoint(self.graph, *id, &prop).err()?;
                            Some((prop, issue.to_string()))
                        })
                        .collect();
                    if let Err(issue) = references.waypoints_valid(self.graph, *id) {
                        issues.push((PropName::Waypoints, issue.to_string()));
                    }
                    issues
                }
                ElementKind::Note => references
                    .anchor_issue(*id)
                    .map(|issue| (PropName::Anchor, issue.to_string()))
                    .into_iter()
                    .collect(),
                _ => continue,
            };
            for (prop, issue) in issues {
                let message = format!("`{prop}` of {} {issue}", self.name(*id));
                self.report(
                    DiagnosticCode::UnresolvedReference,
                    *id,
                    None,
                    vec![prop],
                    message,
                    self.drawn(*id),
                );
            }
        }
    }

    fn mermaid_errors(&mut self, order: &[NodeId]) {
        for id in order {
            let Some(node) = self.graph.node(*id) else {
                continue;
            };
            if node.kind() != ElementKind::Mermaid {
                continue;
            }
            let message = match (node.mermaid_error(), node.mermaid()) {
                (Some(error), _) => Some(error.to_owned()),
                (None, Some(_)) => None,
                (None, None) if self.graph.text_content(*id).trim().is_empty() => {
                    Some("Mermaid source is empty.".to_owned())
                }
                (None, None) => None,
            };
            let Some(message) = message else {
                continue;
            };
            let text = format!("{}: {message}", self.name(*id));
            self.report(
                DiagnosticCode::MermaidError,
                *id,
                None,
                Vec::new(),
                text,
                self.drawn(*id),
            );
        }
    }

    /// Whether an element draws something that an overlap would hide. Bare
    /// layout containers do not, and table parts belong to their table.
    fn is_drawn(&self, id: NodeId) -> bool {
        match self.kind(id) {
            ElementKind::Box
            | ElementKind::Text
            | ElementKind::Table
            | ElementKind::Note
            | ElementKind::Frame
            | ElementKind::Svg
            | ElementKind::Mermaid
            | ElementKind::Image => true,
            ElementKind::Row | ElementKind::Col | ElementKind::Grid => false,
            ElementKind::Canvas => self.graph.node(id).is_some_and(|node| {
                [PropName::Fill, PropName::Stroke].iter().any(|prop| {
                    node.prop(prop)
                        .and_then(PropValue::as_str)
                        .is_some_and(|color| color != "transparent")
                })
            }),
            _ => false,
        }
    }

    fn is_marked_overlay(&self, id: NodeId) -> bool {
        self.graph
            .node(id)
            .and_then(|node| node.prop_named(OVERLAY_ATTRIBUTE))
            .is_some_and(|value| {
                !matches!(value, PropValue::Null | PropValue::Bool(false))
                    && value.as_str() != Some("false")
            })
    }

    fn overlaps(&mut self, order: &[NodeId]) {
        let rank: HashMap<NodeId, usize> = order.iter().enumerate().map(|(i, n)| (*n, i)).collect();
        let mut drawn: Vec<(NodeId, Rect)> = order
            .iter()
            .filter(|id| self.is_drawn(**id))
            .filter_map(|id| Some((*id, self.drawn(*id)?)))
            .collect();
        let turns: HashMap<NodeId, Turn> =
            drawn.iter().map(|(id, _)| (*id, self.turn(*id))).collect();
        drawn.sort_by(|a, b| a.1.x.total_cmp(&b.1.x));

        // Pairs as (earlier, later) in document order.
        let mut pairs: BTreeMap<(usize, usize), (NodeId, NodeId, Rect)> = BTreeMap::new();
        for (index, (a, a_rect)) in drawn.iter().enumerate() {
            for (b, b_rect) in &drawn[index + 1..] {
                if b_rect.x >= a_rect.right() - TOLERANCE {
                    break;
                }
                let shared = intersection(a_rect, b_rect);
                if shared.w <= TOLERANCE || shared.h <= TOLERANCE {
                    continue;
                }
                // The bounds of a slanted element reach past what is drawn.
                let apart = |viewer: NodeId, other: NodeId| {
                    let seen = self.extents(other, turns[&other].relative_to(turns[&viewer]));
                    match (self.rect(viewer), seen) {
                        (Some(rect), Some(seen)) => {
                            let shared = intersection(&rect, &seen);
                            shared.w <= TOLERANCE || shared.h <= TOLERANCE
                        }
                        _ => true,
                    }
                };
                if !(turns[a].is_none() && turns[b].is_none()) && (apart(*a, *b) || apart(*b, *a)) {
                    continue;
                }
                let (first, second) = if rank[a] < rank[b] {
                    (*a, *b)
                } else {
                    (*b, *a)
                };
                if !self.is_intended(first, second) {
                    pairs.insert((rank[&first], rank[&second]), (first, second, shared));
                }
            }
        }

        // Two overlapping boxes also overlap each other's content; keep only
        // the outermost pair.
        let reported: BTreeSet<(NodeId, NodeId)> =
            pairs.values().map(|(a, b, _)| (*a, *b)).collect();
        for (a, b, shared) in pairs.into_values() {
            let nested = ancestors_or_self(self.graph, a).any(|outer_a| {
                ancestors_or_self(self.graph, b).any(|outer_b| {
                    (outer_a, outer_b) != (a, b) && reported.contains(&(outer_a, outer_b))
                })
            });
            if nested {
                continue;
            }
            let message = format!("{} overlaps {}", self.name(b), self.name(a));
            self.report(
                DiagnosticCode::OverlappingNodes,
                b,
                Some(a),
                Vec::new(),
                message,
                Some(shared),
            );
        }
    }

    /// Whether `a` and `b` may cover each other: one is inside the other in
    /// the scene tree, one is a backdrop behind the other on freely positioned
    /// ground, or the overlap is marked as an overlay.
    fn is_intended(&self, a: NodeId, b: NodeId) -> bool {
        let Some(common) = common_ancestor(self.graph, a, b) else {
            return false;
        };
        if common == a || common == b {
            return true;
        }
        let marked = [a, b].iter().any(|id| {
            ancestors_or_self(self.graph, *id)
                .take_while(|n| *n != common)
                .any(|n| self.is_marked_overlay(n))
        });
        if marked || self.is_marked_overlay(common) {
            return true;
        }
        let free = self.kind(common) == ElementKind::Canvas;
        free && (self.covers(a, b) || self.covers(b, a))
    }

    fn clipped_text(&mut self, order: &[NodeId]) {
        for id in order {
            if self.kind(*id) == ElementKind::Mermaid {
                continue;
            }
            let Some(layout) = self.layout.get(*id) else {
                continue;
            };
            let Some(text) = layout
                .text_lines
                .iter()
                .map(|line| line.rect)
                .reduce(|all, line| all.union(&line))
            else {
                continue;
            };
            // Text can fit its own node and still stick out of the pinned box
            // around it.
            let holder = ancestors_or_self(self.graph, *id)
                .skip(1)
                .find(|n| matches!(self.kind(*n), ElementKind::Box | ElementKind::Note));
            let overflowed = holder.filter(|holder| {
                self.rect(*holder).is_some_and(|rect| {
                    !contains(
                        &rect,
                        &self.turn(*id).relative_to(self.turn(*holder)).bounds(text),
                    )
                })
            });
            let message = match overflowed {
                _ if layout.clipped_text => format!("text does not fit in {}", self.name(*id)),
                Some(holder) => format!(
                    "text of {} extends past {}",
                    self.name(*id),
                    self.name(holder)
                ),
                None => continue,
            };
            let related = if layout.clipped_text {
                None
            } else {
                overflowed
            };
            self.report(
                DiagnosticCode::ClippedText,
                *id,
                related,
                Vec::new(),
                message,
                Some(self.turn(*id).bounds(text)),
            );
        }
    }

    fn frame_overflow(&mut self, order: &[NodeId]) {
        for frame in order {
            if !self.is_pinned_frame(*frame) {
                continue;
            }
            let (Some(node), Some(bounds)) = (self.graph.node(*frame), self.rect(*frame)) else {
                continue;
            };
            let mut stack: Vec<NodeId> = node.children().iter().rev().copied().collect();
            while let Some(id) = stack.pop() {
                let Some(child) = self.graph.node(id) else {
                    continue;
                };
                let Some(seen) = self.seen_from(*frame, id) else {
                    continue;
                };
                if child.kind() == ElementKind::TextNode {
                    continue;
                }
                if !contains(&bounds, &seen) {
                    let message = format!("{} extends past {}", self.name(id), self.name(*frame));
                    self.report(
                        DiagnosticCode::FrameOverflow,
                        id,
                        Some(*frame),
                        Vec::new(),
                        message,
                        self.drawn(id),
                    );
                } else if !self.is_pinned_frame(id) {
                    // Content can still stick out of a child that fits.
                    stack.extend(child.children().iter().rev().copied());
                }
            }
        }
    }

    fn is_pinned_frame(&self, id: NodeId) -> bool {
        self.graph.node(id).is_some_and(|node| {
            node.kind() == ElementKind::Frame
                && [PropName::W, PropName::H]
                    .iter()
                    .any(|prop| has_explicit_size(node.props(), prop))
        })
    }
}

fn intersection(a: &Rect, b: &Rect) -> Rect {
    let (x, y) = (a.x.max(b.x), a.y.max(b.y));
    Rect::new(
        x,
        y,
        (a.right().min(b.right()) - x).max(0.0),
        (a.bottom().min(b.bottom()) - y).max(0.0),
    )
}

fn contains(outer: &Rect, inner: &Rect) -> bool {
    inner.x >= outer.x - TOLERANCE
        && inner.y >= outer.y - TOLERANCE
        && inner.right() <= outer.right() + TOLERANCE
        && inner.bottom() <= outer.bottom() + TOLERANCE
}
