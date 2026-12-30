mod support;

use solidraw_core::{ElementKind, NodeId, SceneGraph};
use solidraw_js::{DOM_FREE_MESSAGE, QuickJsEngine};
use std::{
    fs,
    path::{Path, PathBuf},
};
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
import { createSignal } from "solid-js";
export default function Scene() {
  const encoded = new TextEncoder().encode("héllo");
  const decoded = new TextDecoder().decode(encoded);
  const partial = new TextEncoder().encodeInto("é", new Uint8Array(1));
  const fits = new TextEncoder().encodeInto("é", new Uint8Array(2));
  const url = new URL("https://example.com/a/b?x=1#frag");
  const mutable = new URL("https://example.com/a?x=1");
  mutable.searchParams.set("x", "2");
  mutable.searchParams.append("y", "3");
  const [microtaskRan, setMicrotaskRan] = createSignal(false);
  const [timerRan, setTimerRan] = createSignal(false);
  queueMicrotask(() => setMicrotaskRan(true));
  setTimeout(() => setTimerRan(true), 0);
  const summary = `${decoded}|${Array.from(encoded).join(".")}|${url.hostname}|${url.pathname}|${url.search}|${url.hash}`;
  const extra = `${partial.read};${partial.written};${fits.read};${fits.written}|${mutable.href}`;
  console.log("computed", summary);
  return (
    <row>
      <text id="summary">{summary}</text>
      <text id="extra">{extra}</text>
      <text id="microtask">{String(microtaskRan())}</text>
      <text id="timer">{String(timerRan())}</text>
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
    assert_eq!(
        scene.text_content(scene.node_by_id("extra").unwrap()),
        "0;0;1;2|https://example.com/a?x=2&y=3"
    );
    assert_eq!(
        scene.text_content(scene.node_by_id("microtask").unwrap()),
        "true"
    );
    assert_eq!(
        scene.text_content(scene.node_by_id("timer").unwrap()),
        "true"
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

#[test]
fn cyclic_props_are_rejected_without_overflow() {
    let project = FixtureProject::new("cycle");
    project.write(
        "scene.tsx",
        r#"
export default function Scene() {
  const value = {};
  value.self = value;
  return <row><box data={value} /></row>;
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    let error = engine.load_scene(project.entry()).unwrap_err();
    assert!(error.to_string().contains("cyclic"), "{error}");
}

#[test]
fn leaked_scene_guard_does_not_abort_on_drop() {
    let project = FixtureProject::new("leaked-guard");
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let add = engine.scene().node_by_id("add").unwrap();
    engine.dispatch_event(add, "click", ()).unwrap();
    std::mem::forget(engine.scene());
    drop(engine);
}

#[test]
fn reactive_updates_reclaim_permanently_discarded_nodes_and_handlers() {
    let project = FixtureProject::new("reclaim");
    project.write(
        "scene.tsx",
        r#"
import { createSignal, For } from "solid-js";
export default function Scene() {
  const [count, setCount] = createSignal(0);
  const [items, setItems] = createSignal(["item-0"]);
  const next = () => {
    setCount((value) => value + 1);
    setItems([`item-${count()}`]);
  };
  return (
    <row>
      <text id="count">{count()}</text>
      <For each={items()}>
        {(item) => (
          <box class="item" onClick={() => {}}>
            <text>{item}</text>
          </box>
        )}
      </For>
      <box id="btn" onClick={next}><text>go</text></box>
    </row>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let baseline_nodes = engine.scene().node_count();
    let baseline_elements = attached_elements(&engine.scene()).len();
    for _ in 0..30 {
        let btn = engine.scene().node_by_id("btn").unwrap();
        engine.dispatch_event(btn, "click", ()).unwrap();
    }
    let scene = engine.scene();
    assert_eq!(attached_elements(&scene).len(), baseline_elements);
    assert_eq!(scene.text_content(scene.node_by_id("count").unwrap()), "30");
    assert!(
        scene.node_count() < baseline_nodes + 30,
        "graph retained discarded nodes: baseline={baseline_nodes} now={}",
        scene.node_count()
    );
    let handler_nodes = scene
        .nodes()
        .filter(|node| node.props().values().any(|value| value.is_handler()))
        .count();
    assert!(
        handler_nodes <= 2,
        "graph retained stale handler-bearing nodes: {handler_nodes}"
    );
}

fn relative_path(from: &Path, to: &Path) -> PathBuf {
    let from = fs::canonicalize(from).unwrap();
    let to = fs::canonicalize(to).unwrap();
    let from_parts: Vec<_> = from.components().collect();
    let to_parts: Vec<_> = to.components().collect();
    let mut common = 0;
    while common < from_parts.len()
        && common < to_parts.len()
        && from_parts[common] == to_parts[common]
    {
        common += 1;
    }
    let mut result = PathBuf::new();
    for _ in common..from_parts.len() {
        result.push("..");
    }
    for component in &to_parts[common..] {
        result.push(component.as_os_str());
    }
    result
}

#[test]
fn configured_relative_root_and_cross_project_inference_work() {
    let project = FixtureProject::new("relative-root");
    let cwd = std::env::current_dir().unwrap();
    let relative_root = relative_path(&cwd, project.path());
    let mut engine = QuickJsEngine::with_project_root(relative_root);
    engine.load_scene("scene.tsx").unwrap();
    assert!(engine.scene().node_by_id("root").is_some());

    let first = FixtureProject::new("cross-a");
    let second = FixtureProject::new("cross-b");
    let mut engine = QuickJsEngine::new();
    engine.load_scene(first.entry()).unwrap();
    let add_first = engine.scene().node_by_id("add").unwrap();
    engine.dispatch_event(add_first, "click", ()).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("count").unwrap()),
        "Count: 3"
    );

    engine.load_scene(second.entry()).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("count").unwrap()),
        "Count: 2"
    );
    let add_second = engine.scene().node_by_id("add").unwrap();
    engine.dispatch_event(add_second, "click", ()).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("count").unwrap()),
        "Count: 3"
    );
}

#[test]
fn timer_clock_and_microtask_task_ordering_are_correct() {
    let project = FixtureProject::new("timers");
    project.write(
        "scene.tsx",
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [log, setLog] = createSignal("");
  const [late, setLate] = createSignal("");
  const [slow, setSlow] = createSignal("");
  const click = () => {
    setLog((value) => value + "s");
    Promise.resolve().then(() => setLog((value) => value + "p"));
    queueMicrotask(() => setLog((value) => value + "q"));
    setTimeout(() => setLog((value) => value + "t"), 0);
    Promise.resolve().then(() => {
      setTimeout(() => setLate("late"), 0);
    });
    setTimeout(() => setSlow("done"), 10);
  };
  return (
    <row>
      <text id="log">{log()}</text>
      <text id="late">{late()}</text>
      <text id="slow">{slow()}</text>
      <box id="btn" onClick={click}><text>go</text></box>
    </row>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let btn = engine.scene().node_by_id("btn").unwrap();
    engine.dispatch_event(btn, "click", ()).unwrap();
    {
        let scene = engine.scene();
        assert_eq!(scene.text_content(scene.node_by_id("log").unwrap()), "spqt");
        assert_eq!(
            scene.text_content(scene.node_by_id("late").unwrap()),
            "late"
        );
        assert_eq!(scene.text_content(scene.node_by_id("slow").unwrap()), "");
    }
    engine.advance_time(5.0).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("slow").unwrap()),
        ""
    );
    engine.advance_time(5.0).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("slow").unwrap()),
        "done"
    );
}

#[test]
fn jsx_free_scenes_load_and_report_dom_errors() {
    let project = FixtureProject::new("jsx-free");
    project.write(
        "scene.tsx",
        "export default function Scene() { return null; }\n",
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    assert!(engine.scene().descendants(NodeId::ROOT).count() <= 1);

    for global in ["window", "document"] {
        project.write(
            "scene.tsx",
            &format!("export default function Scene() {{ return {global}; }}\n"),
        );
        let error = engine.load_scene(project.entry()).unwrap_err();
        assert!(
            error.to_string().contains(DOM_FREE_MESSAGE),
            "JSX-free {global} error missing message: {error}"
        );
    }
}

#[test]
fn reload_ops_replay_to_the_engine_scene() {
    let project = FixtureProject::new("replay");
    let entry = project.entry();
    let mut engine = QuickJsEngine::new();
    engine.load_scene(&entry).unwrap();
    let toggle = engine.scene().node_by_id("toggle").unwrap();
    engine.dispatch_event(toggle, "click", ()).unwrap();
    let old_graph = engine.scene().clone();

    write_scene_with_footer(&project, "Replay footer");
    let ops = engine.reload_scene(&entry).unwrap();
    assert!(!ops.is_empty());

    let mut replay = old_graph;
    replay.apply_all(ops).unwrap();
    let actual = engine.scene();
    assert_eq!(replay.next_id(), actual.next_id());
    assert_eq!(
        replay.node_ids().collect::<Vec<_>>(),
        actual.node_ids().collect::<Vec<_>>()
    );
    for id in replay.node_ids() {
        assert_eq!(replay.node(id), actual.node(id), "node {id} mismatch");
    }
}

#[test]
fn async_handler_rejections_surface_through_dispatch_and_error_sink() {
    let project = FixtureProject::new("async-reject");
    project.write(
        "scene.tsx",
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [state, setState] = createSignal("idle");
  const fail = async () => {
    await Promise.resolve();
    return window.location.href;
  };
  const handled = () =>
    Promise.resolve()
      .then(() => {
        throw new Error("handled boom");
      })
      .catch(() => setState("handled"));
  return (
    <row>
      <text id="state">{state()}</text>
      <box id="fail" onClick={fail}><text>fail</text></box>
      <box id="handled" onClick={handled}><text>handled</text></box>
    </row>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let fail = engine.scene().node_by_id("fail").unwrap();
    let error = engine.dispatch_event(fail, "click", ()).unwrap_err();
    assert!(
        error.to_string().contains(DOM_FREE_MESSAGE),
        "async rejection was not surfaced: {error}"
    );
    assert!(
        engine
            .reported_errors()
            .iter()
            .any(|message| message.contains(DOM_FREE_MESSAGE))
    );
    let handled = engine.scene().node_by_id("handled").unwrap();
    engine.dispatch_event(handled, "click", ()).unwrap();
    assert_eq!(
        engine
            .scene()
            .text_content(engine.scene().node_by_id("state").unwrap()),
        "handled"
    );
}

fn text_of(engine: &QuickJsEngine, id: &str) -> String {
    let scene = engine.scene();
    scene.text_content(scene.node_by_id(id).expect("text id"))
}

#[test]
fn bound_handler_arrays_receive_their_data_and_the_event() {
    let project = FixtureProject::new("bound-handler");
    project.write(
        "scene.tsx",
        r#"
import { createSignal } from "solid-js";
export default function Scene() {
  const [picked, setPicked] = createSignal("none");
  const select = (data, event) => setPicked(`${data}:${event.type}`);
  return <row><box id="a" onClick={[select, "A"]} /><text id="out">{picked()}</text></row>;
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let a = engine.scene().node_by_id("a").unwrap();
    engine.dispatch_event(a, "click", ()).unwrap();
    assert_eq!(text_of(&engine, "out"), "A:click");
}

#[test]
fn a_retained_child_survives_its_collected_parent() {
    let project = FixtureProject::new("retained-child");
    project.write(
        "scene.tsx",
        r#"
import { createSignal, Show } from "solid-js";
export default function Scene() {
  const [open, setOpen] = createSignal(true);
  const child = <text id="child">hi</text>;
  return (
    <row>
      <box id="toggle" onClick={() => setOpen((value) => !value)} />
      <Show when={open()}><box id="parent">{child}</box></Show>
    </row>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let toggle = engine.scene().node_by_id("toggle").unwrap();
    for _ in 0..3 {
        engine.dispatch_event(toggle, "click", ()).unwrap();
        engine.dispatch_event(toggle, "pointermove", ()).unwrap();
        engine.dispatch_event(toggle, "click", ()).unwrap();
        let scene = engine.scene();
        let parent = scene.node_by_id("parent").expect("parent shown again");
        assert_eq!(scene.text_content(parent), "hi");
    }
}

#[test]
fn table_rows_from_for_and_show_are_reactive() {
    let project = FixtureProject::new("table-reactive");
    project.write(
        "scene.tsx",
        r#"
import { createSignal, For, Show } from "solid-js";
export default function Scene() {
  const [rows, setRows] = createSignal([
    { name: "Alpha", value: "1" },
    { name: "Beta", value: "2" },
  ]);
  return (
    <col>
      <box id="toggle" onClick={() => setRows([{ name: "Only", value: "9" }])} />
      <table
        id="table"
        columns={[{ label: "Name" }, { label: "Value", align: "end" }]}
      >
        <For each={rows()}>
          {(row) => (
            <tr>
              <text>{row.name}</text>
              <text>{row.value}</text>
            </tr>
          )}
        </For>
        <Show
          when={rows().length > 1}
          fallback={<tr><text colSpan={2}>Single row</text></tr>}
        >
          <tr footer><text colSpan={2}>Many rows</text></tr>
        </Show>
      </table>
    </col>
  );
}
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    let tr_count = |scene: &SceneGraph| {
        let table = scene.node_by_id("table").unwrap();
        scene
            .node(table)
            .unwrap()
            .children()
            .iter()
            .filter(|id| scene.node(**id).unwrap().kind() == ElementKind::Tr)
            .count()
    };
    {
        let scene = engine.scene();
        assert_eq!(tr_count(&scene), 3);
        assert!(
            scene
                .nodes()
                .any(|node| scene.text_content(node.id()) == "Many rows")
        );
        assert!(
            !scene
                .nodes()
                .any(|node| scene.text_content(node.id()) == "Single row")
        );
    }
    let toggle = engine.scene().node_by_id("toggle").unwrap();
    engine.dispatch_event(toggle, "click", ()).unwrap();
    {
        let scene = engine.scene();
        assert_eq!(tr_count(&scene), 2);
        assert!(
            scene
                .nodes()
                .any(|node| scene.text_content(node.id()) == "Single row")
        );
        assert!(
            scene
                .nodes()
                .any(|node| scene.text_content(node.id()) == "Only")
        );
        assert!(
            !scene
                .nodes()
                .any(|node| scene.text_content(node.id()) == "Many rows")
        );
        assert_exact_element_sources(&scene, &project);
    }
}

#[test]
fn packages_may_read_node_env_from_process() {
    let project = FixtureProject::new("node-env");
    project.write(
        "scene.tsx",
        r#"
const mode = process.env.NODE_ENV !== "production" ? "dev" : "prod";
export default function Scene() { return <text id="out">{mode}</text>; }
"#,
    );
    let mut engine = QuickJsEngine::new();
    engine.load_scene(project.entry()).unwrap();
    assert_eq!(text_of(&engine, "out"), "prod");
}
