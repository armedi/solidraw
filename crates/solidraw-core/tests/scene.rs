use std::collections::BTreeMap;

use solidraw_core::{
    ElementKind, HandlerRef, InstanceKey, NodeId, PropName, PropValue, SceneError, SceneGraph,
    SceneSnapshot, SourceLoc, StructuralKey,
};

fn loc(file: &str, line: u32) -> SourceLoc {
    SourceLoc::new(file, line, 2, line * 10, line * 10 + 5)
}

fn key(file: &str, line: u32) -> StructuralKey {
    StructuralKey::new(loc(file, line))
}

fn graph_with_children() -> (SceneGraph, Vec<NodeId>) {
    let mut graph = SceneGraph::new();
    let a = graph
        .create_element(ElementKind::Box, Some(key("pages/a.tsx", 1)))
        .unwrap();
    let b = graph
        .create_element(ElementKind::Text, Some(key("pages/a.tsx", 2)))
        .unwrap();
    let c = graph
        .create_element(ElementKind::Col, Some(key("pages/a.tsx", 3)))
        .unwrap();
    graph.insert_before(NodeId::ROOT, a, None).unwrap();
    graph.insert_before(NodeId::ROOT, b, None).unwrap();
    graph.insert_before(NodeId::ROOT, c, None).unwrap();
    (graph, vec![a, b, c])
}

#[test]
fn create_element_and_text_are_detached_until_inserted() {
    let mut graph = SceneGraph::new();
    assert_eq!(graph.node_count(), 1);
    assert_eq!(graph.next_id(), NodeId(1));

    let element = graph
        .create_element(ElementKind::Box, Some(key("pages/home.tsx", 4)))
        .unwrap();
    assert_eq!(element, NodeId(1));
    assert_eq!(graph.next_id(), NodeId(2));
    assert_eq!(graph.node(element).unwrap().kind(), ElementKind::Box);
    assert_eq!(
        graph.node(element).unwrap().source(),
        Some(&key("pages/home.tsx", 4))
    );
    assert_eq!(graph.parent(element), None);
    assert!(!graph.is_attached(element));

    let text = graph.create_text("hello").unwrap();
    assert_eq!(graph.node(text).unwrap().kind(), ElementKind::TextNode);
    assert_eq!(graph.node(text).unwrap().text(), Some("hello"));
    assert!(!graph.is_attached(text));

    assert_eq!(
        graph.create_element(ElementKind::Root, None),
        Err(SceneError::InvalidKind(ElementKind::Root))
    );
    assert_eq!(
        graph.create_element(ElementKind::TextNode, None),
        Err(SceneError::InvalidKind(ElementKind::TextNode))
    );
}

#[test]
fn element_kind_intrinsics_and_tags() {
    for kind in ElementKind::INTRINSICS {
        assert_eq!(ElementKind::from_tag(kind.as_str()), Some(*kind));
        assert!(kind.is_intrinsic());
    }
    assert_eq!(ElementKind::from_tag("Box"), None);
    assert_eq!(ElementKind::from_tag("#root"), None);
    assert_eq!(ElementKind::from_tag("geo"), None);
    assert_eq!(ElementKind::from_tag("stack"), None);
    assert_eq!(ElementKind::Root.as_str(), "#root");
    assert_eq!(ElementKind::TextNode.as_str(), "#text");
    for kind in ElementKind::LAYOUT_CONTAINERS {
        assert!(kind.is_layout_container());
    }
    assert!(!ElementKind::Box.is_layout_container());
    assert!(!ElementKind::TextNode.is_intrinsic());
}

#[test]
fn props_typed_round_trip_and_finite_validation() {
    let mut graph = SceneGraph::new();
    let id = graph.create_element(ElementKind::Box, None).unwrap();
    let before = graph.revision();

    assert!(graph.set_prop(id, "x", 10.0).unwrap());
    assert!(graph.revision() > before);
    assert_eq!(
        graph.node(id).unwrap().prop(&PropName::X),
        Some(&PropValue::Number(10.0))
    );
    assert_eq!(
        graph
            .node(id)
            .unwrap()
            .prop_named("x")
            .and_then(PropValue::as_f64),
        Some(10.0)
    );
    assert!(
        !graph
            .set_prop(id, PropName::X, PropValue::Number(10.0))
            .unwrap()
    );
    assert!(graph.set_prop(id, "title", "Hello").unwrap());
    assert_eq!(
        graph
            .node(id)
            .unwrap()
            .prop_named("title")
            .unwrap()
            .as_str(),
        Some("Hello")
    );
    assert!(graph.set_prop(id, "wrap", true).unwrap());
    assert!(graph.set_prop(id, "fill", "blue").unwrap());
    assert!(graph.set_prop(id, "opacity", PropValue::Null).unwrap());
    assert!(
        graph
            .set_prop(id, "bend", PropValue::from(HandlerRef::new(7)))
            .unwrap()
    );
    assert_eq!(
        graph
            .node(id)
            .unwrap()
            .prop_named("bend")
            .unwrap()
            .as_handler(),
        Some(&HandlerRef::new(7))
    );

    let mut object = BTreeMap::new();
    object.insert("nested".to_owned(), PropValue::Number(1.5));
    object.insert(
        "list".to_owned(),
        PropValue::Array(vec![PropValue::Bool(true)]),
    );
    assert!(
        graph
            .set_prop(id, "meta", PropValue::Object(object.clone()))
            .unwrap()
    );
    assert_eq!(
        graph
            .node(id)
            .unwrap()
            .prop_named("meta")
            .unwrap()
            .as_object(),
        Some(&object)
    );

    let revision = graph.revision();
    assert_eq!(
        graph.set_prop(id, "x", f64::NAN),
        Err(SceneError::NonFiniteNumber {
            node: id,
            prop: "x".to_owned(),
        })
    );
    assert_eq!(graph.revision(), revision);
    let mut nested = BTreeMap::new();
    nested.insert(
        "bad".to_owned(),
        PropValue::Array(vec![PropValue::Number(f64::INFINITY)]),
    );
    assert!(matches!(
        graph.set_prop(id, "meta", PropValue::Object(nested)),
        Err(SceneError::NonFiniteNumber { .. })
    ));
    assert_eq!(graph.revision(), revision);

    assert!(graph.remove_prop(id, "x").unwrap());
    assert!(!graph.remove_prop(id, "x").unwrap());
    assert_eq!(graph.node(id).unwrap().prop_named("x"), None);
    assert_eq!(
        serde_json::from_str::<PropValue>("null").unwrap(),
        PropValue::Null
    );
    assert_eq!(serde_json::to_string(&PropValue::Null).unwrap(), "null");
    let handler: PropValue = serde_json::from_str("{\"$handler\": 9}").unwrap();
    assert_eq!(handler, PropValue::Handler(HandlerRef::new(9)));
    assert_eq!(
        PropValue::from(serde_json::json!({"$handler": 7})),
        PropValue::Handler(HandlerRef::new(7))
    );
    assert!(matches!(
        PropValue::from(serde_json::json!({"$handler": 7, "extra": 1})),
        PropValue::Object(_)
    ));
    assert_eq!(
        PropValue::from(serde_json::json!({"nested": [{"$handler": 8}]})),
        PropValue::from(BTreeMap::from([(
            "nested".to_owned(),
            PropValue::Array(vec![PropValue::Handler(HandlerRef::new(8))]),
        )]))
    );
    assert_eq!(
        graph.set_prop(NodeId(999), "x", 1.0),
        Err(SceneError::UnknownNode(NodeId(999)))
    );
}

#[test]
fn prop_name_known_and_other_are_stable() {
    assert_eq!(PropName::from("anchor"), PropName::Anchor);
    assert_eq!(PropName::from("anchor").as_str(), "anchor");
    assert_eq!(PropName::from("fromPort"), PropName::FromPort);
    assert_eq!(PropName::from("onClick").as_str(), "onClick");
    assert!(matches!(PropName::from("data-foo"), PropName::Other(_)));
    let json = serde_json::to_string(&PropName::ColSpan).unwrap();
    assert_eq!(json, "\"colSpan\"");
    assert_eq!(
        serde_json::to_string(&PropName::RowSpan).unwrap(),
        "\"rowSpan\""
    );
    for name in ["columns", "striped", "borders", "footer", "section"] {
        let prop = PropName::parse(name);
        assert_eq!(prop.as_str(), name);
        assert!(!matches!(prop, PropName::Other(_)));
    }
    let parsed: PropName = serde_json::from_str("\"data-tip\"").unwrap();
    assert_eq!(parsed.as_str(), "data-tip");
}

#[test]
fn text_mutation_and_text_content() {
    let mut graph = SceneGraph::new();
    let box_id = graph.create_element(ElementKind::Text, None).unwrap();
    let text = graph.create_text("hello").unwrap();
    let more = graph.create_text(" world").unwrap();
    graph.insert_before(box_id, text, None).unwrap();
    graph.insert_before(box_id, more, None).unwrap();
    assert_eq!(graph.text_content(box_id), "hello world");
    assert_eq!(graph.text_content(text), "hello");
    assert_eq!(graph.text_content(NodeId(999)), "");

    assert!(graph.replace_text(text, "hi").unwrap());
    assert!(!graph.replace_text(text, "hi").unwrap());
    assert_eq!(graph.node(text).unwrap().text(), Some("hi"));
    assert_eq!(
        graph.replace_text(box_id, "nope"),
        Err(SceneError::NotText(box_id))
    );
    assert_eq!(
        graph.replace_text(NodeId(999), "nope"),
        Err(SceneError::UnknownNode(NodeId(999)))
    );
}

#[test]
fn parent_child_ordering_and_insert_before_anchors() {
    let (mut graph, ids) = graph_with_children();
    let (a, b, c) = (ids[0], ids[1], ids[2]);
    assert_eq!(graph.root().children(), &[a, b, c]);
    assert_eq!(graph.parent(a), Some(NodeId::ROOT));
    assert_eq!(graph.first_child(NodeId::ROOT), Some(a));
    assert_eq!(graph.next_sibling(a), Some(b));
    assert_eq!(graph.next_sibling(c), None);

    // Insert at the front.
    let d = graph.create_element(ElementKind::Frame, None).unwrap();
    assert!(graph.insert_before(NodeId::ROOT, d, Some(a)).unwrap());
    assert_eq!(graph.root().children(), &[d, a, b, c]);

    // Move forward (c before a).
    assert!(graph.insert_before(NodeId::ROOT, c, Some(a)).unwrap());
    assert_eq!(graph.root().children(), &[d, c, a, b]);

    // Move backward (d after b).
    assert!(graph.insert_before(NodeId::ROOT, d, None).unwrap());
    assert_eq!(graph.root().children(), &[c, a, b, d]);

    // Re-parent into a detached subtree, then attach it.
    let container = graph.create_element(ElementKind::Col, None).unwrap();
    assert!(graph.insert_before(container, a, None).unwrap());
    assert_eq!(graph.node(container).unwrap().children(), &[a]);
    assert_eq!(graph.parent(a), Some(container));
    assert!(!graph.is_attached(container));
    assert!(!graph.is_attached(a));
    assert!(
        graph
            .insert_before(NodeId::ROOT, container, Some(c))
            .unwrap()
    );
    assert_eq!(graph.root().children(), &[container, c, b, d]);
    assert!(graph.is_attached(container));
    assert!(graph.is_attached(a));
}

#[test]
fn insert_before_noop_and_error_semantics_are_atomic() {
    let (mut graph, ids) = graph_with_children();
    let (a, b, c) = (ids[0], ids[1], ids[2]);

    let before = graph.snapshot();
    let revision = graph.revision();

    // Already first.
    assert!(!graph.insert_before(NodeId::ROOT, a, Some(b)).unwrap());
    // Already last.
    assert!(!graph.insert_before(NodeId::ROOT, c, None).unwrap());
    // anchor == child is a no-op.
    assert!(!graph.insert_before(NodeId::ROOT, b, Some(b)).unwrap());
    assert_eq!(graph.revision(), revision);
    assert_eq!(graph.snapshot(), before);

    let detached = graph.create_element(ElementKind::Box, None).unwrap();
    let other_parent = graph.create_element(ElementKind::Col, None).unwrap();
    let detached_child = graph.create_element(ElementKind::Box, None).unwrap();
    graph
        .insert_before(other_parent, detached_child, None)
        .unwrap();
    let revision = graph.revision();
    let snapshot = graph.snapshot();

    assert_eq!(
        graph.insert_before(NodeId(999), a, None),
        Err(SceneError::UnknownNode(NodeId(999)))
    );
    assert_eq!(
        graph.insert_before(NodeId::ROOT, NodeId(999), None),
        Err(SceneError::UnknownNode(NodeId(999)))
    );
    assert_eq!(
        graph.insert_before(NodeId::ROOT, NodeId::ROOT, None),
        Err(SceneError::RootImmutable)
    );
    assert_eq!(
        graph.insert_before(NodeId::ROOT, a, Some(detached)),
        Err(SceneError::AnchorNotChild {
            parent: NodeId::ROOT,
            anchor: detached,
        })
    );
    assert_eq!(
        graph.insert_before(NodeId::ROOT, a, Some(NodeId(999))),
        Err(SceneError::UnknownNode(NodeId(999)))
    );
    // Detached anchor child when attaching from elsewhere is still valid only
    // if it is a child of the target parent.
    assert_eq!(
        graph.insert_before(NodeId::ROOT, a, Some(detached_child)),
        Err(SceneError::AnchorNotChild {
            parent: NodeId::ROOT,
            anchor: detached_child,
        })
    );
    assert_eq!(graph.revision(), revision);
    assert_eq!(graph.snapshot(), snapshot);

    // Cycle checks on a separate graph so the atomicity assertions above stay
    // isolated.
    let (mut cycle_graph, cycle_ids) = graph_with_children();
    let (cycle_a, cycle_b, _cycle_c) = (cycle_ids[0], cycle_ids[1], cycle_ids[2]);
    let inner = cycle_graph.create_text("x").unwrap();
    cycle_graph.insert_before(cycle_b, inner, None).unwrap();
    cycle_graph.insert_before(cycle_a, cycle_b, None).unwrap();
    assert_eq!(
        cycle_graph.insert_before(cycle_b, cycle_a, None),
        Err(SceneError::Cycle {
            parent: cycle_b,
            child: cycle_a,
        })
    );
}

#[test]
fn text_nodes_cannot_have_children() {
    let (mut graph, ids) = graph_with_children();
    let text = graph.create_text("leaf").unwrap();
    let box_id = graph.create_element(ElementKind::Box, None).unwrap();
    assert_eq!(
        graph.insert_before(text, box_id, None),
        Err(SceneError::CannotHaveChildren(text))
    );
    assert_eq!(graph.root().children(), &ids);
}

#[test]
fn remove_node_retains_subtree_and_destroy_frees_it() {
    let mut graph = SceneGraph::new();
    let parent = graph.create_element(ElementKind::Col, None).unwrap();
    let child = graph.create_text("cached").unwrap();
    graph.insert_before(parent, child, None).unwrap();
    graph.insert_before(NodeId::ROOT, parent, None).unwrap();

    assert!(graph.remove_node(parent).unwrap());
    assert!(!graph.remove_node(parent).unwrap());
    assert!(!graph.is_attached(parent));
    assert!(!graph.is_attached(child));
    assert_eq!(graph.node(parent).unwrap().children(), &[child]);
    assert_eq!(graph.node(child).unwrap().text(), Some("cached"));

    // Reinsertion preserves the cached subtree.
    assert!(graph.insert_before(NodeId::ROOT, parent, None).unwrap());
    assert!(graph.is_attached(parent));
    assert!(graph.is_attached(child));
    assert_eq!(graph.root().children(), &[parent]);

    assert_eq!(
        graph.remove_node(NodeId::ROOT),
        Err(SceneError::RootImmutable)
    );
    assert_eq!(
        graph.remove_node(NodeId(999)),
        Err(SceneError::UnknownNode(NodeId(999)))
    );

    let before = graph.revision();
    assert_eq!(graph.destroy_node(parent).unwrap(), 2);
    assert!(graph.revision() > before);
    assert!(graph.node(parent).is_none());
    assert!(graph.node(child).is_none());
    assert_eq!(graph.root().children(), &[]);

    let detached = graph.create_element(ElementKind::Box, None).unwrap();
    let nested = graph.create_element(ElementKind::Box, None).unwrap();
    graph.insert_before(detached, nested, None).unwrap();
    assert_eq!(graph.destroy_node(detached).unwrap(), 2);
    assert_eq!(
        graph.destroy_node(NodeId::ROOT),
        Err(SceneError::RootImmutable)
    );
    assert_eq!(
        graph.destroy_node(NodeId(999)),
        Err(SceneError::UnknownNode(NodeId(999)))
    );
}

#[test]
fn clear_resets_tree_without_reusing_ids() {
    let (mut graph, _ids) = graph_with_children();
    graph.set_prop(NodeId::ROOT, "title", "root").unwrap();
    let detached = graph.create_element(ElementKind::Box, None).unwrap();
    let next_before = graph.next_id();
    graph.clear();

    assert_eq!(graph.root().children(), &[]);
    assert_eq!(graph.root().props().len(), 0);
    assert_eq!(graph.node_count(), 1);
    assert!(graph.node(detached).is_none());
    assert_eq!(graph.next_id(), next_before);
    let fresh = graph.create_element(ElementKind::Box, None).unwrap();
    assert_eq!(fresh, next_before);

    graph.clear();
    let revision = graph.revision();
    graph.clear();
    graph.clear();
    assert_eq!(graph.revision(), revision);
}

#[test]
fn structural_key_lookup_returns_all_matches_in_document_order() {
    let mut graph = SceneGraph::new();
    let shared_loc = loc("pages/home.tsx", 10);
    let key_a = StructuralKey::new(shared_loc.clone());
    let key_b = StructuralKey::with_instance(shared_loc.clone(), InstanceKey::Index(1));
    let key_c =
        StructuralKey::with_instance(shared_loc.clone(), InstanceKey::Key("row-2".to_owned()));

    let first = graph
        .create_element(ElementKind::Box, Some(key_a.clone()))
        .unwrap();
    let second = graph
        .create_element(ElementKind::Box, Some(key_a.clone()))
        .unwrap();
    let keyed = graph
        .create_element(ElementKind::Box, Some(key_b.clone()))
        .unwrap();
    let keyed_explicit = graph
        .create_element(ElementKind::Box, Some(key_c.clone()))
        .unwrap();
    let detached = graph
        .create_element(ElementKind::Box, Some(key_a.clone()))
        .unwrap();
    graph.insert_before(NodeId::ROOT, first, None).unwrap();
    graph.insert_before(NodeId::ROOT, second, None).unwrap();
    graph.insert_before(NodeId::ROOT, keyed, None).unwrap();
    graph
        .insert_before(NodeId::ROOT, keyed_explicit, None)
        .unwrap();

    assert_eq!(graph.nodes_by_key(&key_a), vec![first, second]);
    assert_eq!(graph.nodes_by_key(&key_b), vec![keyed]);
    assert_eq!(graph.nodes_by_key(&key_c), vec![keyed_explicit]);
    assert!(
        graph
            .nodes_by_key(&StructuralKey::new(loc("pages/other.tsx", 1)))
            .is_empty()
    );
    assert!(graph.nodes_by_key(&key_a).iter().all(|id| *id != detached));

    // Source keys can be updated and cleared.
    let new_key = key("pages/home.tsx", 99);
    assert!(graph.set_source(detached, Some(new_key.clone())).unwrap());
    assert!(!graph.set_source(detached, Some(new_key.clone())).unwrap());
    graph.insert_before(NodeId::ROOT, detached, None).unwrap();
    assert_eq!(graph.nodes_by_key(&new_key), vec![detached]);
    assert!(graph.set_source(detached, None).unwrap());
    assert!(graph.nodes_by_key(&new_key).is_empty());
}

#[test]
fn public_id_lookup_and_duplicates() {
    let mut graph = SceneGraph::new();
    let first = graph.create_element(ElementKind::Box, None).unwrap();
    let second = graph.create_element(ElementKind::Box, None).unwrap();
    let nested = graph.create_element(ElementKind::Text, None).unwrap();
    let detached = graph.create_element(ElementKind::Box, None).unwrap();
    let non_string = graph.create_element(ElementKind::Box, None).unwrap();
    let empty = graph.create_element(ElementKind::Box, None).unwrap();
    graph.set_prop(first, "id", "hero").unwrap();
    graph.set_prop(second, "id", "hero").unwrap();
    graph.set_prop(nested, "id", "label").unwrap();
    graph.set_prop(detached, "id", "hero").unwrap();
    graph.set_prop(non_string, "id", 42.0).unwrap();
    graph.set_prop(empty, "id", "").unwrap();
    graph.insert_before(first, nested, None).unwrap();
    graph.insert_before(NodeId::ROOT, first, None).unwrap();
    graph.insert_before(NodeId::ROOT, second, None).unwrap();
    graph.insert_before(NodeId::ROOT, non_string, None).unwrap();
    graph.insert_before(NodeId::ROOT, empty, None).unwrap();

    assert_eq!(graph.node_by_id("hero"), Some(first));
    assert_eq!(graph.nodes_by_id("hero"), vec![first, second]);
    assert_eq!(graph.node_by_id("label"), Some(nested));
    assert_eq!(graph.node_by_id(""), None);
    assert_eq!(graph.node_by_id("missing"), None);
    assert_eq!(graph.nodes_by_id("42"), vec![]);

    graph.set_prop(first, "id", "renamed").unwrap();
    assert_eq!(graph.node_by_id("hero"), Some(second));
    graph.remove_prop(second, "id").unwrap();
    assert_eq!(graph.node_by_id("hero"), None);
}

#[test]
fn snapshot_round_trip_and_from_snapshot_validation() {
    let mut graph = SceneGraph::new();
    graph
        .set_source(NodeId::ROOT, Some(key("pages/home.tsx", 0)))
        .unwrap();
    graph.set_prop(NodeId::ROOT, "title", "root").unwrap();
    let row = graph
        .create_element(ElementKind::Row, Some(key("pages/home.tsx", 3)))
        .unwrap();
    graph.set_prop(row, "gap", 12).unwrap();
    graph.set_prop(row, "ratio", 90.28571428571429_f64).unwrap();
    let text = graph.create_text("hello").unwrap();
    let note = graph
        .create_element(ElementKind::Note, Some(key("pages/home.tsx", 5)))
        .unwrap();
    graph.set_prop(note, "anchor", "root").unwrap();
    graph.insert_before(row, text, None).unwrap();
    graph.insert_before(row, note, None).unwrap();
    graph.insert_before(NodeId::ROOT, row, None).unwrap();

    let snapshot = graph.snapshot();
    let json = serde_json::to_string(&snapshot).unwrap();
    let parsed: SceneSnapshot = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed, snapshot);

    let rebuilt = SceneGraph::from_snapshot(snapshot.clone()).unwrap();
    assert_eq!(rebuilt.snapshot(), snapshot);
    assert_eq!(rebuilt.text_content(rebuilt.root().children()[0]), "hello");
    assert!(solidraw_core::diff(&rebuilt, &graph).unwrap().is_empty());

    let mut bad = snapshot;
    bad.kind = ElementKind::Box;
    assert!(matches!(
        SceneGraph::from_snapshot(bad),
        Err(SceneError::InvalidKind(ElementKind::Box))
    ));
}

#[test]
fn rectangle_geometry_helpers() {
    use solidraw_core::{Point, Rect};

    let rect = Rect::new(10.0, 20.0, 100.0, 50.0);
    assert_eq!(rect.right(), 110.0);
    assert_eq!(rect.bottom(), 70.0);
    assert_eq!(rect.center(), Point::new(60.0, 45.0));
    assert!(rect.contains(Point::new(10.0, 20.0)));
    assert!(rect.contains(Point::new(60.0, 45.0)));
    assert!(!rect.contains(Point::new(9.0, 20.0)));
    assert_eq!(rect.distance_to_point(Point::new(60.0, 45.0)), 0.0);
    assert_eq!(rect.distance_to_point(Point::new(113.0, 74.0)), 5.0);
    assert_eq!(
        Rect::from_corners(Point::new(110.0, 70.0), Point::new(10.0, 20.0)),
        rect
    );
    assert_eq!(
        Rect::from_points([Point::new(1.0, 5.0), Point::new(3.0, 2.0)]),
        Some(Rect::new(1.0, 2.0, 2.0, 3.0))
    );
    assert!(rect.intersects(&Rect::new(100.0, 60.0, 20.0, 20.0)));
    assert!(!rect.intersects(&Rect::new(111.0, 20.0, 5.0, 5.0)));
    assert_eq!(
        rect.union(&Rect::new(0.0, 0.0, 5.0, 5.0)),
        Rect::new(0.0, 0.0, 110.0, 70.0)
    );
    assert_eq!(rect.inflate(5.0), Rect::new(5.0, 15.0, 110.0, 60.0));
    assert_eq!(
        Rect::new(0.0, 0.0, 2.0, 2.0).inflate(-5.0),
        Rect::new(5.0, 5.0, 0.0, 0.0)
    );
}
