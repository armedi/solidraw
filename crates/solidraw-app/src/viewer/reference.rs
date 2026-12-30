//! Compact inline references and pointer-to-element target resolution.

use std::collections::HashSet;
use std::path::Path;

use solidraw_core::{ElementKind, Node, NodeId, Point, Rect, SourceLoc};
use solidraw_export::{MermaidPart, MermaidPartKind};
use solidraw_layout::Turn;

use super::ViewerState;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PartRef {
    pub kind: MermaidPartKind,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TargetRef {
    pub node: NodeId,
    pub part: Option<PartRef>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SelectedPart {
    pub node: NodeId,
    pub part: PartRef,
}

pub(super) fn mermaid_kind_str(kind: MermaidPartKind) -> &'static str {
    match kind {
        MermaidPartKind::Node => "node",
        MermaidPartKind::Cluster => "cluster",
        MermaidPartKind::Edge => "edge",
        MermaidPartKind::Note => "note",
    }
}

fn node_open_tag(node: &Node) -> String {
    let tag = node.kind().as_str();
    match node.public_id() {
        Some(id) => format!("<{tag} id=\"{id}\">"),
        None => format!("<{tag}>"),
    }
}

impl ViewerState {
    /// Resolve the element (and Mermaid sub-element, if any) under a screen point.
    pub(super) fn target_at_screen(&self, at: [f32; 2]) -> Option<TargetRef> {
        if let Some((node, part)) = self.mermaid_part_at_screen(at) {
            return Some(TargetRef {
                node,
                part: Some(PartRef {
                    kind: part.kind,
                    id: part.id,
                }),
            });
        }
        let world = self.camera.point_at_screen(at);
        let hit = self.hit_test_screen(at)?;
        let hit = self.refine_table_target(hit, world);
        Some(TargetRef {
            node: hit,
            part: None,
        })
    }

    fn layout_contains(&self, id: NodeId, world: Point) -> bool {
        self.layout.get(id).is_some_and(|entry| {
            entry
                .rect
                .contains(Turn::of(&self.scene, &self.layout, id).undo_point(world))
        })
    }

    fn cell_child_at(&self, tr: NodeId, world: Point) -> Option<NodeId> {
        self.scene
            .node(tr)?
            .children()
            .iter()
            .rev()
            .copied()
            .find(|child| self.layout_contains(*child, world))
    }

    /// A table cell is the direct child of a `<tr>`. Hit-testing can land on a
    /// leaf inside the cell or on the structural row when a layout-only cell
    /// (`<row>`/`<col>`) is under the pointer, so resolve back to the cell.
    fn refine_table_target(&self, node: NodeId, world: Point) -> NodeId {
        let mut current = node;
        while let Some(parent) = self.scene.parent(current) {
            let parent_kind = self.scene.node(parent).map(Node::kind);
            if parent_kind == Some(ElementKind::Tr) {
                return current;
            }
            if parent_kind == Some(ElementKind::Table)
                && self.scene.node(current).map(Node::kind) == Some(ElementKind::Tr)
                && let Some(cell) = self.cell_child_at(current, world)
            {
                return cell;
            }
            current = parent;
        }
        let kind = self.scene.node(node).map(Node::kind);
        if kind == Some(ElementKind::Tr) {
            if let Some(cell) = self.cell_child_at(node, world) {
                return cell;
            }
        } else if kind == Some(ElementKind::Table) {
            let rows = self
                .scene
                .node(node)
                .map(|table| table.children().to_vec())
                .unwrap_or_default();
            for row in rows {
                if self.scene.node(row).map(Node::kind) == Some(ElementKind::Tr)
                    && self.layout_contains(row, world)
                {
                    return self.cell_child_at(row, world).unwrap_or(row);
                }
            }
        }
        node
    }

    fn real_loc_for_node(&self, node: NodeId) -> Option<SourceLoc> {
        std::iter::successors(Some(node), |id| self.scene.parent(*id))
            .filter_map(|id| {
                self.scene
                    .node(id)?
                    .source()
                    .map(|source| source.loc.clone())
            })
            .find(|loc| !loc.file.is_empty() && loc.file != "runtime")
    }

    pub(super) fn reference_path(&self, loc: &SourceLoc) -> String {
        let raw = loc.file.replace('\\', "/");
        if raw.is_empty() || raw == "runtime" {
            return raw;
        }
        let path = Path::new(&raw);
        if path.is_absolute() {
            if let Some(root) = self.project_root.as_deref()
                && let Ok(relative) = path.strip_prefix(root)
            {
                return relative.to_string_lossy().replace('\\', "/");
            }
            if self.single_file
                && let Some(name) = path.file_name()
            {
                return name.to_string_lossy().into_owned();
            }
        }
        if self.single_file
            && let Some(page) = self.pages.get(self.active_page)
        {
            let root = self.engine.project_root();
            let parent = page.entry.parent();
            if let (Some(root), Some(parent)) = (root, parent) {
                let candidate = root.join(&raw);
                if let Ok(relative) = candidate.strip_prefix(parent) {
                    let rendered = relative.to_string_lossy().replace('\\', "/");
                    if !rendered.is_empty() {
                        return rendered;
                    }
                }
            }
            if let Some(name) = page.entry.file_name() {
                return name.to_string_lossy().into_owned();
            }
        }
        raw
    }

    fn format_node_ref(&self, node: &Node) -> Option<String> {
        let loc = self.real_loc_for_node(node.id())?;
        let path = self.reference_path(&loc);
        Some(format!("{path}:{} ({})", loc.line, node_open_tag(node)))
    }

    fn format_part_ref(&self, node: &Node, part: &PartRef) -> Option<String> {
        let loc = self.real_loc_for_node(node.id())?;
        let path = self.reference_path(&loc);
        let outer = match node.public_id() {
            Some(id) => format!("<mermaid id=\"{id}\">"),
            None => "<mermaid>".to_owned(),
        };
        Some(format!(
            "{path}:{} ({outer}, {} \"{}\")",
            loc.line,
            mermaid_kind_str(part.kind),
            part.id
        ))
    }

    pub(super) fn compact_ref_for_target(&self, target: &TargetRef) -> Option<String> {
        let node = self.scene.node(target.node)?;
        match &target.part {
            Some(part) => self.format_part_ref(node, part),
            None => self.format_node_ref(node),
        }
    }

    pub(super) fn file_line_for_target(&self, target: &TargetRef) -> Option<String> {
        let loc = self.real_loc_for_node(target.node)?;
        Some(format!("{}:{}", self.reference_path(&loc), loc.line))
    }

    pub(super) fn selector_for_target(&self, target: &TargetRef) -> Option<String> {
        let id = self.scene.node(target.node)?.public_id()?;
        let slug = self.pages.get(self.active_page)?.slug.clone();
        Some(format!("{slug}#{id}"))
    }

    pub(super) fn inspect_label_for_target(&self, target: &TargetRef) -> Option<String> {
        let node = self.scene.node(target.node)?;
        let header = match &target.part {
            Some(part) => format!("{} \"{}\"", mermaid_kind_str(part.kind), part.id),
            None => node_open_tag(node),
        };
        let loc = self.real_loc_for_node(target.node)?;
        let path = self.reference_path(&loc);
        Some(format!("{header} · {path}:{}", loc.line))
    }

    /// Compact references for the current selection in document order.
    pub(super) fn selected_references(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for id in self.scene.descendants(NodeId::ROOT) {
            let Some(node) = self.scene.node(id) else {
                continue;
            };
            if self.selection_nodes.contains(&id)
                && let Some(text) = self.format_node_ref(node)
                && seen.insert(text.clone())
            {
                out.push(text);
            }
            for selected in &self.selected_parts {
                if selected.node == id
                    && let Some(text) = self.format_part_ref(node, &selected.part)
                    && seen.insert(text.clone())
                {
                    out.push(text);
                }
            }
        }
        out
    }

    fn mermaid_part_world_rect(&self, node_id: NodeId, part: &MermaidPart) -> Option<Rect> {
        let node = self.scene.node(node_id)?;
        let data = node.mermaid()?;
        let (view_w, view_h) = data.intrinsic_size()?;
        let entry = self.layout.get(node_id)?;
        let rect = entry.rect;
        let scale = (rect.w / view_w).min(rect.h / view_h);
        if !scale.is_finite() || scale <= 0.0 {
            return None;
        }
        let offset_x = rect.x + (rect.w - view_w * scale) * 0.5;
        let offset_y = rect.y + (rect.h - view_h * scale) * 0.5;
        let local = Rect {
            x: offset_x + part.rect.x * scale,
            y: offset_y + part.rect.y * scale,
            w: part.rect.w * scale,
            h: part.rect.h * scale,
        };
        Some(Turn::of(&self.scene, &self.layout, node_id).bounds(local))
    }

    /// World-space bounds of a node or Mermaid sub-element, as drawn.
    pub(super) fn target_world_rect(&self, target: &TargetRef) -> Option<Rect> {
        if let Some(part) = &target.part {
            let parts = self.mermaid_parts(target.node)?;
            let found = parts
                .iter()
                .find(|candidate| candidate.kind == part.kind && candidate.id == part.id)?;
            return self.mermaid_part_world_rect(target.node, found);
        }
        let rect = self
            .layout
            .get(target.node)
            .map(|entry| entry.rect)
            .or_else(|| self.layout.arrow(target.node).map(|arrow| arrow.bounds()))?;
        Some(Turn::of(&self.scene, &self.layout, target.node).bounds(rect))
    }

    pub(super) fn selected_part_world_rects(&self) -> Vec<Rect> {
        let mut rects = Vec::new();
        for selected in &self.selected_parts {
            let Some(parts) = self.mermaid_parts(selected.node) else {
                continue;
            };
            let Some(part) = parts.iter().find(|candidate| {
                candidate.kind == selected.part.kind && candidate.id == selected.part.id
            }) else {
                continue;
            };
            if let Some(rect) = self.mermaid_part_world_rect(selected.node, part) {
                rects.push(rect);
            }
        }
        rects
    }
}
