use solidraw_core::{
    ElementKind, InstanceKey, NodeId, SceneError, SceneGraph, SceneOp, SourceLoc, StructuralKey,
    diff,
};

fn loc(line: u32, start: u32, end: u32) -> SourceLoc {
    SourceLoc::new("pages/home.tsx", line, 0, start, end)
}

fn key(line: u32, start: u32, end: u32) -> StructuralKey {
    StructuralKey::new(loc(line, start, end))
}

fn build_tree() -> SceneGraph {
    let mut graph = SceneGraph::new();
    let row = graph
        .create_element(ElementKind::Row, Some(key(1, 0, 20)))
        .unwrap();
    graph.set_prop(row, "id", "main").unwrap();
    graph.set_prop(row, "gap", 8).unwrap();

    let title = graph.create_text("Title").unwrap();
    let box_id = graph
        .create_element(ElementKind::Box, Some(key(2, 20, 40)))
        .unwrap();
    graph.set_prop(box_id, "id", "card").unwrap();
    graph.set_prop(box_id, "shape", "pill").unwrap();

    graph.insert_before(row, title, None).unwrap();
    graph.insert_before(row, box_id, None).unwrap();
    graph.insert_before(NodeId::ROOT, row, None).unwrap();
    graph
}

fn assert_diff_roundtrip(old: &SceneGraph, new: &SceneGraph) -> Vec<SceneOp> {
    let ops = diff(old, new).unwrap();
    let mut applied = old.clone();
    applied.apply_all(ops.clone()).unwrap();
    assert_eq!(applied.snapshot(), new.snapshot());
    assert_eq!(diff(&applied, new).unwrap(), Vec::<SceneOp>::new());
    assert_eq!(diff(old, new).unwrap(), ops, "diff must be deterministic");
    ops
}

#[test]
fn identical_graphs_have_empty_diff() {
    let graph = build_tree();
    assert!(assert_diff_roundtrip(&graph, &graph).is_empty());
}

#[test]
fn prop_changes_emit_set_and_remove_in_deterministic_order() {
    let old = build_tree();
    let mut new = old.clone();
    let row = new.node_by_id("main").unwrap();
    new.set_prop(row, "gap", 16).unwrap();
    new.remove_prop(row, "title").unwrap();
    new.set_prop(row, "justify", "between").unwrap();

    let ops = assert_diff_roundtrip(&old, &new);
    assert_eq!(
        ops,
        vec![
            SceneOp::SetProp {
                id: row,
                name: "gap".into(),
                value: 16.0.into(),
            },
            SceneOp::SetProp {
                id: row,
                name: "justify".into(),
                value: "between".into(),
            },
        ]
    );

    let mut with_title = old.clone();
    with_title.set_prop(row, "title", "R").unwrap();
    let removed = diff(&with_title, &old).unwrap();
    assert_eq!(
        removed,
        vec![SceneOp::RemoveProp {
            id: row,
            name: "title".into(),
        }]
    );
}

#[test]
fn shifted_source_locations_preserve_node_ids() {
    let old = build_tree();
    let mut new = old.clone();
    let row = new.node_by_id("main").unwrap();
    let box_id = new.node_by_id("card").unwrap();
    // Simulate a source edit inserting lines above the entire scene.
    new.set_source(row, Some(key(11, 100, 120))).unwrap();
    new.set_source(box_id, Some(key(12, 120, 140))).unwrap();
    // The text node has no structural key but is matched in order.
    let old_children = old.node(NodeId::ROOT).unwrap().children().to_vec();
    let box_children = old.node(row).unwrap().children().to_vec();

    let ops = assert_diff_roundtrip(&old, &new);
    assert_eq!(ops.len(), 2);
    assert!(ops.iter().all(|op| matches!(op, SceneOp::SetSource { .. })));
    let applied = {
        let mut graph = old.clone();
        graph.apply_all(ops).unwrap();
        graph
    };
    assert_eq!(applied.root().children(), &old_children);
    assert_eq!(applied.node(row).unwrap().children(), &box_children);
}

#[test]
fn child_insert_remove_reorder_and_cleanup() {
    let old = build_tree();
    let row = old.node_by_id("main").unwrap();
    let old_children = old.node(row).unwrap().children().to_vec();
    let title = old_children[0];
    let box_id = old_children[1];

    // Remove box, prepend text, append arrow with nested text.
    let mut new = old.clone();
    let new_row = new.node_by_id("main").unwrap();
    new.destroy_node(box_id).unwrap();
    let intro = new.create_text("Intro").unwrap();
    new.insert_before(new_row, intro, Some(title)).unwrap();
    let arrow = new
        .create_element(ElementKind::Arrow, Some(key(20, 300, 340)))
        .unwrap();
    new.set_prop(arrow, "from", "main").unwrap();
    new.set_prop(arrow, "to", "card").unwrap();
    let arrow_label = new.create_text("flow").unwrap();
    new.insert_before(arrow, arrow_label, None).unwrap();
    new.insert_before(new_row, arrow, None).unwrap();

    let ops = assert_diff_roundtrip(&old, &new);
    assert!(
        ops.iter()
            .any(|op| matches!(op, SceneOp::DestroyNode { id } if *id == box_id))
    );
    assert!(
        ops.iter()
            .any(|op| matches!(op, SceneOp::CreateElement { .. }))
    );
    assert!(
        ops.iter()
            .any(|op| matches!(op, SceneOp::InsertBefore { .. }))
    );

    // Reorder the same children using insert_before.
    let mut reordered = new.clone();
    let arrow = reordered
        .node(new_row)
        .unwrap()
        .children()
        .iter()
        .copied()
        .find(|id| reordered.node(*id).unwrap().kind() == ElementKind::Arrow)
        .unwrap();
    reordered
        .insert_before(new_row, arrow, Some(intro))
        .unwrap();
    let ops = assert_diff_roundtrip(&new, &reordered);
    assert!(!ops.iter().any(|op| matches!(
        op,
        SceneOp::CreateElement { .. } | SceneOp::DestroyNode { .. }
    )));
}

#[test]
fn matching_uses_public_ids_then_structural_keys_then_order() {
    let mut old = SceneGraph::new();
    let a = old
        .create_element(ElementKind::Box, Some(key(1, 0, 10)))
        .unwrap();
    old.set_prop(a, "id", "alpha").unwrap();
    let b = old
        .create_element(ElementKind::Box, Some(key(2, 10, 20)))
        .unwrap();
    let c = old.create_element(ElementKind::Box, None).unwrap();
    old.insert_before(NodeId::ROOT, a, None).unwrap();
    old.insert_before(NodeId::ROOT, b, None).unwrap();
    old.insert_before(NodeId::ROOT, c, None).unwrap();

    // Match by public id even with a new structural key, and by key for b
    // even if its position moved.
    let mut new = SceneGraph::new();
    let c_new = new.create_element(ElementKind::Box, None).unwrap();
    let b_new = new
        .create_element(ElementKind::Box, Some(key(2, 10, 20)))
        .unwrap();
    let a_new = new
        .create_element(ElementKind::Box, Some(key(1, 50, 60)))
        .unwrap();
    new.set_prop(a_new, "id", "alpha").unwrap();
    new.insert_before(NodeId::ROOT, c_new, None).unwrap();
    new.insert_before(NodeId::ROOT, b_new, None).unwrap();
    new.insert_before(NodeId::ROOT, a_new, None).unwrap();

    let ops = assert_diff_roundtrip(&old, &new);
    assert!(!ops.iter().any(|op| matches!(
        op,
        SceneOp::CreateElement { .. } | SceneOp::DestroyNode { .. }
    )));
    let mut applied = old.clone();
    applied.apply_all(ops).unwrap();
    assert_eq!(applied.root().children(), &[c, b, a]);
}

#[test]
fn text_node_changes_replace_text_in_place() {
    let mut old = SceneGraph::new();
    let text = old.create_text("before").unwrap();
    old.insert_before(NodeId::ROOT, text, None).unwrap();
    let mut new = old.clone();
    new.replace_text(text, "after").unwrap();
    let ops = assert_diff_roundtrip(&old, &new);
    assert_eq!(
        ops,
        vec![SceneOp::ReplaceText {
            id: text,
            text: "after".to_owned(),
        }]
    );
}

#[test]
fn explicit_key_conflicts_and_instance_disambiguators() {
    let mut old = SceneGraph::new();
    let first = old
        .create_element(ElementKind::Note, Some(key(4, 0, 10)))
        .unwrap();
    old.set_prop(first, "id", "left").unwrap();
    old.insert_before(NodeId::ROOT, first, None).unwrap();

    // Public ids conflict and explicit instance keys conflict, so this pair
    // must not be matched in the fallback pass.
    let mut new = SceneGraph::new();
    let second = new
        .create_element(
            ElementKind::Note,
            Some(StructuralKey::with_instance(
                loc(4, 0, 10),
                InstanceKey::Key("b".to_owned()),
            )),
        )
        .unwrap();
    new.set_prop(second, "id", "right").unwrap();
    new.insert_before(NodeId::ROOT, second, None).unwrap();

    let ops = diff(&old, &new).unwrap();
    assert!(
        ops.iter()
            .any(|op| matches!(op, SceneOp::DestroyNode { .. }))
    );
    assert!(
        ops.iter()
            .any(|op| matches!(op, SceneOp::CreateElement { .. }))
    );
    assert_diff_roundtrip(&old, &new);
    assert_eq!(
        serde_json::to_string(&InstanceKey::Key("b".to_owned())).unwrap(),
        "\"b\""
    );
    assert_eq!(serde_json::to_string(&InstanceKey::Index(3)).unwrap(), "3");

    // Explicit instance keys disambiguate duplicate source locations.
    let duplicated =
        StructuralKey::with_instance(loc(6, 0, 10), InstanceKey::Key("row-1".to_owned()));
    let mut graph = SceneGraph::new();
    let a = graph
        .create_element(ElementKind::Row, Some(duplicated.clone()))
        .unwrap();
    let b = graph
        .create_element(ElementKind::Row, Some(duplicated))
        .unwrap();
    graph.insert_before(NodeId::ROOT, a, None).unwrap();
    graph.insert_before(NodeId::ROOT, b, None).unwrap();
    assert_eq!(
        graph.nodes_by_key(graph.node(a).unwrap().source().unwrap()),
        vec![a, b]
    );

    // Two different explicit instance keys with no public ids still conflict.
    let mut old_keys = SceneGraph::new();
    let old_keyed = old_keys
        .create_element(
            ElementKind::Note,
            Some(StructuralKey::with_instance(
                loc(7, 0, 10),
                InstanceKey::Key("a".to_owned()),
            )),
        )
        .unwrap();
    old_keys
        .insert_before(NodeId::ROOT, old_keyed, None)
        .unwrap();
    let mut new_keys = SceneGraph::new();
    let new_keyed = new_keys
        .create_element(
            ElementKind::Note,
            Some(StructuralKey::with_instance(
                loc(7, 0, 10),
                InstanceKey::Key("b".to_owned()),
            )),
        )
        .unwrap();
    new_keys
        .insert_before(NodeId::ROOT, new_keyed, None)
        .unwrap();
    let key_ops = diff(&old_keys, &new_keys).unwrap();
    assert!(
        key_ops
            .iter()
            .any(|op| matches!(op, SceneOp::DestroyNode { id } if *id == old_keyed))
    );
    assert!(
        key_ops
            .iter()
            .any(|op| matches!(op, SceneOp::CreateElement { .. }))
    );
    assert_diff_roundtrip(&old_keys, &new_keys);
}

#[test]
fn scene_ops_serde_json_round_trip() {
    let ops = vec![
        SceneOp::CreateElement {
            id: NodeId(5),
            kind: ElementKind::Row,
            source: Some(key(1, 0, 20)),
        },
        SceneOp::CreateText {
            id: NodeId(6),
            text: "hi".to_owned(),
        },
        SceneOp::SetSource {
            id: NodeId(5),
            source: None,
        },
        SceneOp::SetProp {
            id: NodeId(5),
            name: "wrap".into(),
            value: true.into(),
        },
        SceneOp::RemoveProp {
            id: NodeId(5),
            name: "gap".into(),
        },
        SceneOp::ReplaceText {
            id: NodeId(6),
            text: "bye".to_owned(),
        },
        SceneOp::InsertBefore {
            parent: NodeId::ROOT,
            child: NodeId(5),
            anchor: None,
        },
        SceneOp::RemoveNode { id: NodeId(5) },
        SceneOp::DestroyNode { id: NodeId(6) },
        SceneOp::Clear,
    ];
    for op in &ops {
        let json = serde_json::to_value(op).unwrap();
        let parsed: SceneOp = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(&parsed, op);
        assert!(json.get("op").is_some());
    }
    let json = serde_json::to_value(&ops[0]).unwrap();
    assert_eq!(json["op"], "createElement");
    assert_eq!(json["kind"], "row");
    assert_eq!(json["source"]["loc"]["line"], 1);
    let handler = SceneOp::SetProp {
        id: NodeId(5),
        name: "onClick".into(),
        value: solidraw_core::PropValue::Handler(solidraw_core::HandlerRef::new(3)),
    };
    let json = serde_json::to_value(&handler).unwrap();
    assert_eq!(json["value"]["$handler"], 3);
    let parsed: SceneOp = serde_json::from_value(json).unwrap();
    assert_eq!(parsed, handler);
}

#[test]
fn apply_rejects_reused_or_reserved_ids_and_updates_next_id() {
    let mut graph = SceneGraph::new();
    let existing = graph.create_element(ElementKind::Box, None).unwrap();
    assert_eq!(
        graph.apply(SceneOp::CreateElement {
            id: existing,
            kind: ElementKind::Box,
            source: None,
        }),
        Err(SceneError::NodeExists(existing))
    );
    assert_eq!(
        graph.apply(SceneOp::CreateElement {
            id: NodeId(u32::MAX),
            kind: ElementKind::Box,
            source: None,
        }),
        Err(SceneError::IdSpaceExhausted)
    );
    let future = NodeId(10);
    graph
        .apply(SceneOp::CreateElement {
            id: future,
            kind: ElementKind::Col,
            source: None,
        })
        .unwrap();
    assert_eq!(graph.next_id(), NodeId(11));
    assert_eq!(
        graph.apply(SceneOp::CreateText {
            id: NodeId(3),
            text: "old".to_owned(),
        }),
        Err(SceneError::NodeExists(NodeId(3)))
    );
    assert_eq!(
        graph.apply(SceneOp::CreateElement {
            id: NodeId(12),
            kind: ElementKind::Root,
            source: None,
        }),
        Err(SceneError::InvalidKind(ElementKind::Root))
    );
    assert_eq!(
        graph.apply(SceneOp::SetProp {
            id: future,
            name: "x".into(),
            value: f64::NAN.into(),
        }),
        Err(SceneError::NonFiniteNumber {
            node: future,
            prop: "x".to_owned(),
        })
    );
}

#[test]
fn randomized_diff_round_trips_deterministically() {
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> u32 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (self.0 >> 32) as u32
        }
        fn range(&mut self, max: usize) -> usize {
            (self.next() as usize) % max
        }
    }

    fn build_random(graph: &mut SceneGraph, rng: &mut Lcg, depth: usize, parent: NodeId) {
        let count = rng.range(4);
        let mut previous: Option<NodeId> = None;
        for index in 0..count {
            if rng.range(3) == 0 {
                let text = graph.create_text(format!("t{depth}-{index}")).unwrap();
                graph.insert_before(parent, text, previous).unwrap();
                previous = Some(text);
                continue;
            }
            let kinds = [
                ElementKind::Box,
                ElementKind::Row,
                ElementKind::Col,
                ElementKind::Frame,
                ElementKind::Note,
            ];
            let kind = kinds[rng.range(kinds.len())];
            let node = graph
                .create_element(
                    kind,
                    Some(StructuralKey::with_instance(
                        loc(depth as u32, index as u32, index as u32 + 5),
                        InstanceKey::Index(index as u32),
                    )),
                )
                .unwrap();
            if rng.range(2) == 0 {
                graph
                    .set_prop(node, "id", format!("n{depth}-{index}"))
                    .unwrap();
            }
            graph.set_prop(node, "x", (index as f64) * 4.0).unwrap();
            if depth < 2 {
                build_random(graph, rng, depth + 1, node);
            }
            graph.insert_before(parent, node, previous).unwrap();
            previous = Some(node);
        }
    }

    for seed in 0..20 {
        let mut rng = Lcg(seed);
        let mut old = SceneGraph::new();
        build_random(&mut old, &mut rng, 0, NodeId::ROOT);

        let mut new = SceneGraph::new();
        build_random(&mut new, &mut rng, 0, NodeId::ROOT);

        let ops = assert_diff_roundtrip(&old, &new);
        // Applying to a clone of old yields a graph with the same snapshot.
        let mut applied = old.clone();
        applied.apply_all(ops).unwrap();
        assert_eq!(applied.snapshot(), new.snapshot());
    }
}
