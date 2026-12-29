//! Scenes written as JSON: `["tag", {props}, child, ...]`, strings are text.
#![allow(dead_code)]

use serde_json::Value;
use solidraw_core::{ElementKind, NodeId, PropValue, Rect, SceneGraph, SourceLoc, StructuralKey};
use solidraw_layout::{LayoutEngine, LayoutResult, RoutedArrow};

pub struct Scene {
    pub graph: SceneGraph,
    pub result: LayoutResult,
}

pub fn build(roots: &Value) -> SceneGraph {
    let mut graph = SceneGraph::new();
    for root in roots.as_array().expect("a list of roots") {
        insert(&mut graph, NodeId::ROOT, root);
    }
    graph
}

pub fn scene(roots: Value) -> Scene {
    let graph = build(&roots);
    let result = LayoutEngine::new().layout(&graph).unwrap();
    Scene { graph, result }
}

fn insert(graph: &mut SceneGraph, parent: NodeId, value: &Value) {
    let id = match value {
        Value::String(text) => graph.create_text(text.as_str()).unwrap(),
        Value::Array(parts) => {
            let kind = ElementKind::from_tag(parts[0].as_str().unwrap()).unwrap();
            // Distinct, predictable source locations.
            let line = graph.next_id().raw();
            let loc = SourceLoc::new("pages/test.tsx", line, 0, 0, 0);
            let id = graph
                .create_element(kind, Some(StructuralKey::new(loc)))
                .unwrap();
            for (name, prop) in parts[1].as_object().unwrap() {
                graph
                    .set_prop(id, name.as_str(), PropValue::from(prop))
                    .unwrap();
            }
            for child in &parts[2..] {
                insert(graph, id, child);
            }
            id
        }
        other => panic!("not an element: {other}"),
    };
    graph.insert_before(parent, id, None).unwrap();
}

impl Scene {
    pub fn id(&self, public_id: &str) -> NodeId {
        self.graph
            .node_by_id(public_id)
            .unwrap_or_else(|| panic!("no node {public_id}"))
    }

    pub fn rect(&self, public_id: &str) -> Rect {
        self.result
            .get(self.id(public_id))
            .unwrap_or_else(|| panic!("no layout for {public_id}"))
            .rect
    }

    pub fn arrow(&self, public_id: &str) -> &RoutedArrow {
        self.result
            .arrow(self.id(public_id))
            .unwrap_or_else(|| panic!("no route for {public_id}"))
    }
}

/// Whether two rectangles share area.
pub fn overlap(a: &Rect, b: &Rect) -> bool {
    let w = a.right().min(b.right()) - a.x.max(b.x);
    let h = a.bottom().min(b.bottom()) - a.y.max(b.y);
    w > 0.01 && h > 0.01
}
