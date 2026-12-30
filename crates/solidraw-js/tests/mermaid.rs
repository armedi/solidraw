mod support;

use std::{env, fs, path::PathBuf, process::Command};

use solidraw_core::{ElementKind, NodeId};
use solidraw_js::QuickJsEngine;
use support::FixtureProject;

const DIAGRAMS_SCENE: &str = r##"
export default function Scene() {
  return (
    <col id="page" gap={12}>
      <mermaid id="flow" css=":scope { --pele-accent: #e03131; }">{`flowchart LR
  subgraph G[Group]
    A[API] -->|calls| B{Ok?}
  end
  B --> C[(DB)]`}</mermaid>
      <mermaid id="seq">{`sequenceDiagram
  participant A
  A->>B: hi
  Note over A,B: note text
  B-->>A: yo`}</mermaid>
      <mermaid id="class">{`classDiagram
  class Animal
  class Duck
  Animal <|-- Duck
  note for Duck "quacks"`}</mermaid>
      <mermaid id="state">{`stateDiagram-v2
  [*] --> Idle
  Idle --> Running: go`}</mermaid>
      <mermaid id="er">{`erDiagram
  CUSTOMER ||--o{ ORDER : places`}</mermaid>
      <mermaid id="gantt">{`gantt
  dateFormat YYYY-MM-DD
  section Build
    a :a1, 2024-03-09, 3d
    b :after a1, 2d`}</mermaid>
    </col>
  );
}
"##;

#[test]
fn renders_flowchart_sequence_class_state_er_and_gantt_deterministically() {
    let project = FixtureProject::new("mermaid-diagrams");
    project.write("scene.tsx", DIAGRAMS_SCENE);
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let first = {
        let scene = engine.scene();
        render_all(&scene, &["flow", "seq", "class", "state", "er", "gantt"])
    };
    for (id, (svg, width, height)) in [
        ("flow", &first[0]),
        ("seq", &first[1]),
        ("class", &first[2]),
        ("state", &first[3]),
        ("er", &first[4]),
        ("gantt", &first[5]),
    ] {
        assert!(width.is_finite() && *width > 0.0, "{id} width {width}");
        assert!(height.is_finite() && *height > 0.0, "{id} height {height}");
        assert!(svg.starts_with("<svg"), "{id} missing svg root");
        assert!(
            svg.contains("pele-node") || svg.contains("pele-series") || svg.contains("pele"),
            "{id} missing Pele classes"
        );
    }
    assert!(first[0].0.contains("pele-cluster"));
    assert!(first[1].0.contains("pele-edge"));
    assert!(first[2].0.contains("data-id=\"Duck\""));
    assert!(first[5].0.contains("pele") && first[5].2 > first[5].1 * 0.1);

    // A fresh process/engine produces byte-identical output for every diagram.
    let mut second_engine = QuickJsEngine::new();
    second_engine.load_scene(project.entry()).unwrap();
    let second = {
        let scene = second_engine.scene();
        render_all(&scene, &["flow", "seq", "class", "state", "er", "gantt"])
    };
    assert_eq!(first, second, "Pele output must be deterministic");
}

fn render_all(scene: &solidraw_core::SceneGraph, ids: &[&str]) -> Vec<(String, f64, f64)> {
    let mut out = Vec::new();
    for id in ids {
        let node_id = scene
            .node_by_id(id)
            .unwrap_or_else(|| panic!("missing {id}"));
        let node = scene.node(node_id).unwrap();
        assert_eq!(node.kind(), ElementKind::Mermaid);
        assert_eq!(node.mermaid_error(), None, "{id}");
        let data = node.mermaid().expect("resolved mermaid data");
        assert!(data.is_ready(), "{id}: {:?}", node.mermaid_error());
        out.push((data.svg.clone(), data.width, data.height));
    }
    out
}

#[test]
fn gantt_is_deterministic_across_timezones() {
    let project = FixtureProject::new("mermaid-tz");
    project.write(
        "scene.tsx",
        r##"
export default function Scene() {
  return (
    <col gap={8}>
      <mermaid id="gantt">{`gantt
dateFormat YYYY-MM-DD
axisFormat %Y-%m-%d %H:%M
section Build
a :a1, 2024-03-09, 3d
b :after a1, 2d`}</mermaid>
      <mermaid id="gantt-slash">{`gantt
dateFormat MM/DD/YYYY
section Build
a :a1, 03/09/2024, 3d
b :after a1, 2d`}</mermaid>
      <mermaid id="gantt-fraction">{`gantt
dateFormat YYYY-MM-DD HH:mm:ss.SSS
section Build
a :a1, 2024-03-09 03:00:00.123, 3d
b :after a1, 2d`}</mermaid>
    </col>
  );
}
"##,
    );
    let entry = project.entry();
    if let (Ok(entry_var), Ok(out_var)) = (
        env::var("SOLIDRAW_MERMAID_TZ_ENTRY"),
        env::var("SOLIDRAW_MERMAID_TZ_OUT"),
    ) {
        let mut engine = QuickJsEngine::new();
        engine.load_scene(PathBuf::from(entry_var)).unwrap();
        let scene = engine.scene();
        let mut combined = String::new();
        for id in ["gantt", "gantt-slash", "gantt-fraction"] {
            let node = scene
                .node_by_id(id)
                .unwrap_or_else(|| panic!("missing {id}"));
            let resolved = scene.node(node).unwrap();
            assert_eq!(resolved.mermaid_error(), None, "{id}");
            let data = resolved.mermaid().expect("resolved gantt");
            assert!(data.is_ready(), "{id}");
            combined.push_str(&data.svg);
            combined.push_str("\n---\n");
        }
        fs::write(out_var, combined).unwrap();
        return;
    }

    let exe = env::current_exe().unwrap();
    let mut outputs = Vec::new();
    for (tz, file) in [("UTC", "utc.svg"), ("America/New_York", "ny.svg")] {
        let out = project.path().join(file);
        let status = Command::new(&exe)
            .arg("--exact")
            .arg("gantt_is_deterministic_across_timezones")
            .arg("--nocapture")
            .env("SOLIDRAW_MERMAID_TZ_ENTRY", &entry)
            .env("SOLIDRAW_MERMAID_TZ_OUT", &out)
            .env("TZ", tz)
            .status()
            .expect("spawn timezone child");
        assert!(status.success(), "timezone child {tz} failed");
        outputs.push(fs::read(&out).unwrap());
    }
    assert_eq!(outputs[0], outputs[1], "gantt output differs across TZ");
}

const ERRORS_SCENE: &str = r##"
export default function Scene() {
  return (
    <col gap={12}>
      <mermaid id="empty" />
      <mermaid id="bad">{`flowchart LR
  A -->`}</mermaid>
      <mermaid id="indented">{`
    ---
    title: Normalized
    ---
    flowchart LR
      A --> B
  `}</mermaid>
    </col>
  );
}
"##;

#[test]
fn reports_empty_and_syntax_errors_and_normalizes_indented_frontmatter() {
    let project = FixtureProject::new("mermaid-errors");
    project.write("scene.tsx", ERRORS_SCENE);
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let scene = engine.scene();
    let empty_node = scene.node(scene.node_by_id("empty").unwrap()).unwrap();
    assert_eq!(empty_node.mermaid(), None);
    assert_eq!(empty_node.mermaid_error(), Some("Mermaid source is empty."));

    let bad_node = scene.node(scene.node_by_id("bad").unwrap()).unwrap();
    assert_eq!(bad_node.mermaid(), None);
    let message = bad_node.mermaid_error().unwrap();
    assert!(
        message.contains("Parse error")
            || message.contains("Syntax error")
            || message.contains("No diagram type"),
        "unexpected Pele error: {message}"
    );

    let indented_node = scene.node(scene.node_by_id("indented").unwrap()).unwrap();
    assert_eq!(
        indented_node.mermaid_error(),
        None,
        "indented frontmatter should normalize"
    );
    let indented = indented_node.mermaid().unwrap();
    assert!(indented.is_ready());
    assert!(indented.svg.contains("Normalized"));
}

#[test]
fn measures_non_ascii_labels_with_bundled_liberation_fonts() {
    let project = FixtureProject::new("mermaid-cyrillic");
    project.write(
        "scene.tsx",
        r##"
export default function Scene() {
  return (
    <mermaid id="cyrillic">{`flowchart LR
  label[Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш Ш] --> done[Done]`}</mermaid>
  );
}
"##,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let scene = engine.scene();
    let node = scene.node_by_id("cyrillic").unwrap();
    let resolved = scene.node(node).unwrap();
    assert_eq!(resolved.mermaid_error(), None);
    let data = resolved.mermaid().unwrap();
    assert!(data.is_ready());
    let node_marker = "data-id=\"label\"";
    let index = data.svg.find(node_marker).expect("label node in svg");
    let end = data.svg[index..].find("</g>").unwrap() + index;
    let fragment = &data.svg[index..end];
    assert!(fragment.contains("<rect"), "flowchart node rect missing");
    // The node must be wide enough for the bundled Liberation Sans glyphs
    // instead of the narrow non-ASCII DOM-free fallback.
    let width = fragment
        .split("width=\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .and_then(|value| value.parse::<f64>().ok())
        .expect("node rect width");
    assert!(width > 170.0, "Cyrillic node unexpectedly narrow: {width}");
}

const REACTIVE_SCENE: &str = r##"
import { createSignal } from "solid-js";

export default function Scene() {
  const [source, setSource] = createSignal("flowchart LR\n  A[One] --> B[Two]");
  const change = () => setSource("flowchart LR\n  A[Changed] --> C[Third]");
  return (
    <col gap={12}>
      <box id="toggle" w={80} h={40} onClick={change}>Go</box>
      <mermaid id="live">{source()}</mermaid>
    </col>
  );
}
"##;

#[test]
fn signal_updates_and_reloads_re_resolve_mermaid() {
    let project = FixtureProject::new("mermaid-reactive");
    project.write("scene.tsx", REACTIVE_SCENE);
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let (toggle, before) = {
        let scene = engine.scene();
        let toggle = scene.node_by_id("toggle").unwrap();
        let live = scene.node_by_id("live").unwrap();
        let svg = scene.node(live).unwrap().mermaid().unwrap().svg.clone();
        (toggle, svg)
    };
    assert!(before.contains("One") && before.contains("Two"));
    engine.dispatch_event(toggle, "click", ()).unwrap();
    let after = {
        let scene = engine.scene();
        let live = scene.node_by_id("live").unwrap();
        scene.node(live).unwrap().mermaid().unwrap().svg.clone()
    };
    assert_ne!(before, after);
    assert!(after.contains("Changed") && after.contains("Third"));

    project.write(
        "scene.tsx",
        r##"
export default function Scene() {
  return <mermaid id="live">{`flowchart LR
  A[Reloaded] --> D[Fourth]`}</mermaid>;
}
"##,
    );
    let ops = engine.reload_scene(project.entry()).unwrap();
    assert!(!ops.is_empty());
    let reloaded = {
        let scene = engine.scene();
        let live = scene.node_by_id("live").unwrap();
        scene.node(live).unwrap().mermaid().unwrap().svg.clone()
    };
    assert!(reloaded.contains("Reloaded") && reloaded.contains("Fourth"));
}

#[test]
fn scenes_do_not_see_pele_global_and_dom_free_globals_still_throw() {
    let project = FixtureProject::new("mermaid-isolation");
    project.write(
        "scene.tsx",
        r##"
export default function Scene() {
  return (
    <col gap={8}>
      <text id="leak">{typeof globalThis.pele === "undefined" ? "hidden" : "visible"}</text>
      <mermaid id="diagram">{`flowchart LR
  A --> B`}</mermaid>
    </col>
  );
}
"##,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    {
        let scene = engine.scene();
        let leak = scene.node_by_id("leak").unwrap();
        assert_eq!(scene.text_content(leak), "hidden");
        let diagram = scene.node_by_id("diagram").unwrap();
        assert!(scene.node(diagram).unwrap().mermaid().unwrap().is_ready());
    }
    project.write(
        "scene.tsx",
        r##"
export default function Scene() {
  return <text id="dom">{String(window)}</text>;
}
"##,
    );
    let error = engine.reload_scene(project.entry()).unwrap_err();
    assert!(
        error.to_string().contains(solidraw_js::DOM_FREE_MESSAGE),
        "unexpected error: {error}"
    );
    assert!(engine.scene().node(NodeId::ROOT).is_some());
}
