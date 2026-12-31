mod support;

use std::{env, fs, process::Command};

use solidraw_core::NodeId;
use solidraw_js::QuickJsEngine;
use support::FixtureProject;

#[test]
fn works_with_isolated_empty_path_child() {
    if env::var_os("SOLIDRAW_JS_ISOLATED_CHILD").is_some() {
        let project = FixtureProject::new("isolated-child");
        let mut engine = QuickJsEngine::new();
        engine.load_scene(project.entry()).unwrap();
        let add = engine.scene().node_by_id("add").unwrap();
        engine.dispatch_event(add, "click", ()).unwrap();
        let scene = engine.scene();
        assert_eq!(
            scene.text_content(scene.node_by_id("count").unwrap()),
            "Count: 3"
        );
        assert!(scene.node(NodeId::ROOT).is_some());
        return;
    }

    let executable = env::current_exe().unwrap();
    let temp = env::temp_dir().join(format!("solidraw-js-isolated-env-{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp);
    fs::create_dir_all(&temp).unwrap();

    let status = Command::new(executable)
        .arg("--exact")
        .arg("works_with_isolated_empty_path_child")
        .arg("--nocapture")
        .env("SOLIDRAW_JS_ISOLATED_CHILD", "1")
        .env("PATH", &temp)
        .env("HOME", &temp)
        .env("TMPDIR", &temp)
        .env("NODE_PATH", "")
        .env("NODE_OPTIONS", "")
        .env("BUN_INSTALL", "")
        .env("npm_config_user_agent", "")
        .status()
        .expect("spawn isolated child test");
    let _ = fs::remove_dir_all(&temp);
    assert!(
        status.success(),
        "isolated child run failed (PATH contained no node/bun/vite)"
    );
}
