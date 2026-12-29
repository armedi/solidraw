mod support;

use solidraw_core::{ElementKind, NodeId, SceneGraph};
use solidraw_js::{DOM_FREE_MESSAGE, QuickJsEngine};
use std::fs;
use support::FixtureProject;

fn attached_elements(scene: &SceneGraph) -> Vec<NodeId> {
    scene
        .descendants(NodeId::ROOT)
        .filter(|id| *id != NodeId::ROOT)
        .filter(|id| {
            let kind = scene.node(*id).unwrap().kind();
            kind != ElementKind::TextNode
        })
        .collect()
}

fn assert_exact_element_sources(scene: &SceneGraph, project: &FixtureProject) {
    let mut checked = 0usize;
    for id in scene.descendants(NodeId::ROOT) {
        if id == NodeId::ROOT {
            continue;
        }
        let node = scene.node(id).unwrap();
        let kind = node.kind();
        if kind == ElementKind::TextNode {
            continue;
        }
        let source = node
            .source()
            .unwrap_or_else(|| panic!("element {id} ({kind:?}) lacks SourceLoc"));
        let loc = &source.loc;
        assert!(
            !loc.file.starts_with('/'),
            "source file should be project-relative: {loc:?}"
        );
        let text = fs::read_to_string(project.path().join(&loc.file))
            .unwrap_or_else(|error| panic!("reading {} for {loc:?}: {error}", loc.file));
        let start = loc.start_byte as usize;
        let end = loc.end_byte as usize;
        assert!(start < end && end <= text.len(), "bad span {loc:?}");
        let prefix = &text[..start];
        let line = prefix.bytes().filter(|byte| *byte == b'\n').count() as u32 + 1;
        let line_start = prefix.rfind('\n').map(|index| index + 1).unwrap_or(0);
        let col = (start - line_start) as u32;
        assert_eq!(loc.line, line, "line mismatch for {loc:?}");
        assert_eq!(loc.col, col, "col mismatch for {loc:?}");
        let slice = &text[start..end];
        assert!(
            slice.starts_with(&format!("<{}", kind.as_str())),
            "span does not point at <{}_ for {loc:?}: {slice:?}",
            kind.as_str()
        );
        checked += 1;
    }
    assert!(checked > 0, "expected at least one intrinsic element");
}

#[test]
fn renders_real_solidjs_fixture_in_process() {
    let project = FixtureProject::new("render");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();

    let scene = engine.scene();
    let root = scene.node_by_id("root").expect("root row");
    assert_eq!(scene.node(root).unwrap().kind(), ElementKind::Row);
    assert_eq!(
        scene
            .node_by_id("add")
            .map(|id| scene.node(id).unwrap().kind()),
        Some(ElementKind::Box)
    );
    assert!(scene.node_by_id("footer").is_some());
    assert_eq!(
        scene.text_content(scene.node_by_id("count").unwrap()),
        "Count: 2"
    );
    // <For> + local Card.tsx + clsx all rendered.
    let labels: Vec<String> = scene
        .nodes()
        .filter(|node| {
            node.prop_named("class").and_then(|value| value.as_str()) == Some("card__label")
        })
        .map(|node| scene.text_content(node.id()))
        .collect();
    assert_eq!(labels, vec!["ALPHA", "BETA"]);
    assert_eq!(
        scene
            .node(root)
            .unwrap()
            .prop_named("class")
            .and_then(|value| value.as_str()),
        Some("panel")
    );
    assert_exact_element_sources(&scene, &project);
}

#[test]
fn dispatch_event_click_mutates_scene_in_place() {
    let project = FixtureProject::new("click");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();

    let (add, before_elements, footer, root) = {
        let scene = engine.scene();
        let add = scene.node_by_id("add").expect("add button");
        let footer = scene.node_by_id("footer").expect("footer");
        let root = scene.node_by_id("root").expect("root");
        let before = attached_elements(&scene);
        assert!(scene.node(add).unwrap().prop_named("onClick").is_some());
        (add, before, footer, root)
    };

    engine
        .dispatch_event(add, "click", ())
        .expect("click handler dispatches");

    let scene = engine.scene();
    assert_eq!(
        scene.text_content(scene.node_by_id("count").unwrap()),
        "Count: 3"
    );
    assert_eq!(
        scene
            .node(root)
            .unwrap()
            .prop_named("class")
            .and_then(|value| value.as_str()),
        Some("panel panel--wide")
    );
    // Every pre-existing element survives with the same id (no remount).
    for id in &before_elements {
        assert!(scene.node(*id).is_some(), "element {id} disappeared");
        assert!(scene.is_attached(*id), "element {id} was detached");
    }
    assert!(scene.node(footer).is_some());
    assert!(scene.is_attached(footer));

    // New Card item and its source span from Card.tsx are present.
    let label_texts: Vec<String> = scene
        .nodes()
        .filter(|node| {
            node.prop_named("class").and_then(|value| value.as_str()) == Some("card__label")
        })
        .map(|node| scene.text_content(node.id()))
        .collect();
    assert_eq!(label_texts, vec!["ALPHA", "BETA", "ITEM-1"]);
    assert!(scene.nodes().any(|node| {
        node.source()
            .is_some_and(|source| source.file() == "Card.tsx")
    }));
    assert_exact_element_sources(&scene, &project);
}

#[test]
fn show_toggle_and_bubbling_click_work() {
    let project = FixtureProject::new("toggle");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();

    let (toggle, add_text_child, footer) = {
        let scene = engine.scene();
        let toggle = scene.node_by_id("toggle").unwrap();
        let add = scene.node_by_id("add").unwrap();
        let add_text_child = scene.first_child(add).unwrap();
        let footer = scene.node_by_id("footer").unwrap();
        (toggle, add_text_child, footer)
    };

    // Dispatch on a child text node and let the event bubble to #add.
    engine
        .dispatch_event(
            add_text_child,
            "click",
            serde_json::json!({"clientX": 12.5, "clientY": 9.0}),
        )
        .unwrap();
    {
        let scene = engine.scene();
        assert_eq!(
            scene.text_content(scene.node_by_id("count").unwrap()),
            "Count: 3"
        );
    }

    // Dispatch on the child text of #toggle too.
    let toggle_child = engine.scene().first_child(toggle).unwrap();
    engine.dispatch_event(toggle_child, "click", ()).unwrap();
    let scene = engine.scene();
    assert!(scene.node(footer).is_none() || !scene.is_attached(footer));
    assert!(scene.node_by_id("empty").is_some());
    assert_eq!(
        scene.text_content(scene.node_by_id("empty").unwrap()),
        "No footer"
    );
}

#[test]
fn dom_globals_throw_explicit_dom_free_error() {
    for global in ["window", "document"] {
        let project = FixtureProject::new(&format!("dom-{global}"));
        project.write(
            "scene.tsx",
            &format!(
                "export default function Scene() {{\n  const value = {global};\n  return <row><text>{{String(value)}}</text></row>;\n}}\n"
            ),
        );
        let mut engine = QuickJsEngine::new();
        let error = engine
            .load_scene(project.entry())
            .expect_err("DOM global should throw");
        let message = error.to_string();
        assert!(
            message.contains(DOM_FREE_MESSAGE),
            "{global} error did not contain the DOM-free message: {message}"
        );
    }
}

#[test]
fn sandbox_globals_are_available_and_console_captured() {
    let project = FixtureProject::new("globals");
    project.write(
        "scene.tsx",
        r#"
export default function Scene() {
  const encoded = new TextEncoder().encode("héllo");
  const decoded = new TextDecoder().decode(encoded);
  const url = new URL("https://example.com/a/b?x=1#frag");
  let microtaskRan = false;
  queueMicrotask(() => { microtaskRan = true; });
  setTimeout(() => {}, 0);
  const summary = `${decoded}|${Array.from(encoded).join(".")}|${url.hostname}|${url.pathname}|${url.search}|${url.hash}`;
  console.log("computed", summary);
  return (
    <row>
      <text id="summary">{summary}</text>
      <text id="microtask">{String(microtaskRan)}</text>
    </row>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let scene = engine.scene();
    let summary = scene.text_content(scene.node_by_id("summary").unwrap());
    assert_eq!(
        summary,
        "héllo|104.195.169.108.108.111|example.com|/a/b|?x=1|#frag"
    );
    let logs = engine.console_logs();
    assert!(
        logs.iter()
            .any(|line| line.contains("computed") && line.contains("héllo")),
        "console logs: {logs:?}"
    );
}

fn write_scene_with_footer(project: &FixtureProject, label: &str) {
    let source = fs::read_to_string(project.path().join("scene.tsx")).unwrap();
    let marker = "id=\"footer\"";
    let attr = source.find(marker).expect("footer element in fixture");
    let open = source[attr..]
        .find('>')
        .map(|offset| attr + offset + 1)
        .expect("footer opening tag end");
    let close = source[open..]
        .find("</text>")
        .map(|offset| open + offset)
        .expect("footer closing tag");
    let updated = format!("{}{}{}", &source[..open], label, &source[close..]);
    project.write("scene.tsx", &updated);
}

#[test]
fn reload_scene_picks_up_modified_tsx_and_preserves_ids() {
    let project = FixtureProject::new("reload");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();

    let (root, add, footer, before_elements) = {
        let scene = engine.scene();
        (
            scene.node_by_id("root").unwrap(),
            scene.node_by_id("add").unwrap(),
            scene.node_by_id("footer").unwrap(),
            attached_elements(&scene),
        )
    };

    write_scene_with_footer(&project, "Updated footer");
    let card_source = fs::read_to_string(project.path().join("Card.tsx")).unwrap();
    project.write(
        "Card.tsx",
        &card_source.replace("card__body", "card__body-v2"),
    );

    let ops = engine.reload_scene(&entry).unwrap();
    assert!(!ops.is_empty(), "modified TSX should produce diff ops");
    {
        let scene = engine.scene();
        assert_eq!(scene.node_by_id("root"), Some(root));
        assert_eq!(scene.node_by_id("add"), Some(add));
        assert_eq!(scene.node_by_id("footer"), Some(footer));
        assert_eq!(
            scene.text_content(scene.node_by_id("footer").unwrap()),
            "Updated footer"
        );
        assert!(
            scene
                .nodes()
                .any(|node| node.prop_named("class").and_then(|v| v.as_str())
                    == Some("card__body-v2"))
        );
        for id in &before_elements {
            assert!(scene.node(*id).is_some());
            assert!(scene.is_attached(*id));
        }
        assert_exact_element_sources(&scene, &project);
    }

    // Events dispatched after reload still mutate the preserved graph in place.
    engine.dispatch_event(add, "click", ()).unwrap();
    {
        let scene = engine.scene();
        assert_eq!(
            scene.text_content(scene.node_by_id("count").unwrap()),
            "Count: 3"
        );
        assert_eq!(scene.node_by_id("root"), Some(root));
        assert_eq!(scene.node_by_id("add"), Some(add));
        assert!(
            scene
                .nodes()
                .any(|node| scene.text_content(node.id()) == "ITEM-1")
        );
        assert_exact_element_sources(&scene, &project);
    }

    // The Show fallback marker was recreated on reload with a remapped handle;
    // toggling still works through the fresh handler table.
    let toggle = engine.scene().node_by_id("toggle").unwrap();
    engine.dispatch_event(toggle, "click", ()).unwrap();
    {
        let scene = engine.scene();
        assert!(scene.node(footer).is_none() || !scene.is_attached(footer));
        assert_eq!(
            scene.text_content(scene.node_by_id("empty").unwrap()),
            "No footer"
        );
    }
}

#[test]
fn supports_commonjs_and_json_modules_in_process() {
    let project = FixtureProject::new("cjs-json");
    project.write(
        "node_modules/cjs-util/package.json",
        r#"{"name":"cjs-util","main":"index.js"}"#,
    );
    project.write(
        "node_modules/cjs-util/index.js",
        r#"exports.suffix = function (value) { return value + "!"; };
exports.answer = 42;
"#,
    );
    project.write("data.json", r#"{"label":"json-label"}"#);
    project.write(
        "scene.tsx",
        r#"
import { suffix, answer } from "cjs-util";
import data from "./data.json";
export default function Scene() {
  return (
    <row>
      <text id="result">{suffix(data.label)} {String(answer)}</text>
    </row>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let scene = engine.scene();
    assert_eq!(
        scene.text_content(scene.node_by_id("result").unwrap()),
        "json-label! 42"
    );
}

#[test]
fn works_through_dyn_js_engine_trait() {
    use solidraw_js::{EventPayload, JsEngine};
    let project = FixtureProject::new("dyn-trait");
    let entry = project.entry();
    let mut engine: Box<dyn JsEngine> = Box::new(QuickJsEngine::new());
    engine.load_scene(&entry).unwrap();
    let add = engine.scene().node_by_id("add").unwrap();
    engine
        .dispatch_event(add, "click", EventPayload::new())
        .unwrap();
    {
        let scene = engine.scene();
        assert_eq!(
            scene.text_content(scene.node_by_id("count").unwrap()),
            "Count: 3"
        );
    }
    let ops = engine.reload_scene(&entry).unwrap();
    assert!(ops.is_empty(), "unchanged reload should skip work");
}

#[test]
fn reload_failure_keeps_previous_scene_and_handlers_alive() {
    let project = FixtureProject::new("reload-fail");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();
    let add = engine.scene().node_by_id("add").unwrap();

    project.write(
        "scene.tsx",
        "export default function Scene() { const = ; }\n",
    );
    let error = engine.reload_scene(&entry).expect_err("syntax error");
    assert!(matches!(error, solidraw_js::JsError::Tsx(_)), "{error}");

    // Old runtime and scene still work.
    engine.dispatch_event(add, "click", ()).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("count").unwrap()),
        "Count: 3"
    );

    project.write(
        "scene.tsx",
        "export default function Scene() { throw new Error(\"render boom\"); return <row><text /></row>; }\n",
    );
    let error = engine.reload_scene(&entry).expect_err("runtime error");
    assert!(error.to_string().contains("render boom"), "{error}");
    engine.dispatch_event(add, "click", ()).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("count").unwrap()),
        "Count: 4"
    );
}

#[test]
fn repeated_reloads_and_drop_do_not_abort_runtime() {
    let project = FixtureProject::new("reload-many");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();
    let root = engine.scene().node_by_id("root").unwrap();
    for index in 0..4 {
        write_scene_with_footer(&project, &format!("Footer iteration {index}"));
        engine.reload_scene(&entry).unwrap();
        assert_eq!(engine.scene().node_by_id("root"), Some(root));
        assert_eq!(
            engine
                .scene()
                .text_content(engine.scene().node_by_id("footer").unwrap()),
            format!("Footer iteration {index}")
        );
    }
    drop(engine);
}
