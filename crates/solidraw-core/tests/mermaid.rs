use solidraw_core::{ElementKind, MermaidData, NodeId, PropName, SceneError, SceneGraph};

#[test]
fn mermaid_data_and_props_are_first_class_core_types() {
    assert_eq!(ElementKind::from_tag("mermaid"), Some(ElementKind::Mermaid));
    assert_eq!(ElementKind::Mermaid.as_str(), "mermaid");
    assert!(ElementKind::INTRINSICS.contains(&ElementKind::Mermaid));
    assert!(ElementKind::Mermaid.is_intrinsic());
    assert!(!ElementKind::Mermaid.is_layout_only());
    assert_eq!(PropName::parse("css"), PropName::Css);
    assert_eq!(PropName::Css.as_str(), "css");

    let ready = MermaidData::rendered("<svg/>", 120.0, 80.0);
    assert!(ready.is_ready());
    assert_eq!(ready.intrinsic_size(), Some((120.0, 80.0)));
    assert_eq!(ready.svg, "<svg/>");
    assert!(!MermaidData::new("<svg/>", 0.0, 80.0).is_ready());
    assert_eq!(
        MermaidData::new("<svg/>", f64::NAN, 80.0).intrinsic_size(),
        None
    );
}

#[test]
fn set_mermaid_is_validated_derived_state_and_absent_from_snapshots() {
    let mut graph = SceneGraph::new();
    let mermaid = graph.create_element(ElementKind::Mermaid, None).unwrap();
    let box_id = graph.create_element(ElementKind::Box, None).unwrap();
    graph.insert_before(NodeId::ROOT, mermaid, None).unwrap();
    graph.insert_before(NodeId::ROOT, box_id, None).unwrap();

    let before = graph.revision();
    let data = MermaidData::rendered("<svg xmlns=\"http://www.w3.org/2000/svg\"/>", 40.0, 30.0);
    assert!(graph.set_mermaid(mermaid, Some(data.clone())).unwrap());
    assert!(graph.revision() > before);
    assert_eq!(graph.node(mermaid).unwrap().mermaid(), Some(&data));
    assert_eq!(graph.node(mermaid).unwrap().mermaid_data(), Some(&data));
    // Re-setting the same resolved data does not bump the revision.
    let revision = graph.revision();
    assert!(!graph.set_mermaid(mermaid, Some(data.clone())).unwrap());
    assert_eq!(graph.revision(), revision);

    let snapshot = graph.snapshot();
    let cloned = graph.clone();
    assert_eq!(cloned.node(mermaid).unwrap().mermaid(), Some(&data));
    assert_eq!(
        SceneGraph::from_snapshot(snapshot)
            .unwrap()
            .node(mermaid)
            .unwrap()
            .mermaid(),
        None
    );

    assert!(matches!(
        graph.set_mermaid(box_id, Some(data)),
        Err(SceneError::NotMermaid(_))
    ));
    assert!(matches!(
        graph.set_mermaid(
            mermaid,
            Some(MermaidData::rendered("<svg/>", f64::NAN, 10.0))
        ),
        Err(SceneError::InvalidMermaidSize(_))
    ));
    assert!(
        graph
            .set_mermaid_error(mermaid, Some("bad".to_owned()))
            .unwrap()
    );
    assert_eq!(graph.node(mermaid).unwrap().mermaid(), None);
    assert_eq!(graph.node(mermaid).unwrap().mermaid_error(), Some("bad"));
    assert_eq!(
        graph.node(mermaid).unwrap().mermaid_result(),
        Some(Err("bad"))
    );
}
