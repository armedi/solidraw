use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use oxc_allocator::Allocator;
use oxc_parser::Source;
use oxc_span::SourceType;
use solidraw_tsx::{GraphOptions, ModuleId, ModuleKind, TsxError, prepare_module_graph};

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let mut path = std::env::temp_dir();
        path.push(format!("solidraw-tsx-{name}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn write(&self, relative: &str, content: &str) -> PathBuf {
        let path = self.0.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn graph_options(root: &Path) -> GraphOptions {
    let mut virtual_modules = BTreeMap::new();
    virtual_modules.insert(
        "solidraw:runtime".to_owned(),
        r#"
import { Show } from "solid-js";
export const runtimeShow = Show;
export const createElement = (tag, props, loc) => ({ tag, props, loc });
export const createTextNode = (text) => ({ text });
export const insertNode = () => {};
export const insert = () => {};
export const spread = () => {};
export const setProp = () => {};
export const mergeProps = (...args) => args[0] || {};
export const effect = () => {};
export const memo = (fn) => fn;
export const createComponent = (comp, props) => ({ comp, props });
export const ref = () => {};
export const applyRef = () => {};
"#
        .to_owned(),
    );
    GraphOptions {
        project_root: root.to_path_buf(),
        runtime_module: "solidraw:runtime".to_owned(),
        virtual_modules,
        externals: BTreeSet::new(),
    }
}

fn project() -> TempDir {
    let dir = TempDir::new("graph");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write(
        "tsconfig.json",
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
    );
    dir.write("src/data.json", r#"{"ok":true}"#);
    dir.write("src/alias.ts", "export const alias = 1;\n");
    dir.write(
        "src/card.tsx",
        r#"export const Card = (props: { title: string; data: unknown }) => (
  <box>{props.title}</box>
);"#,
    );
    dir.write(
        "src/cycle-a.ts",
        r#"import { b } from "./cycle-b";
export const a = 1;
export const useB = () => b;"#,
    );
    dir.write(
        "src/cycle-b.ts",
        r#"import { a } from "./cycle-a";
export const b = 2;
export const useA = () => a;"#,
    );
    dir.write(
        "src/entry.tsx",
        r#"import { Card } from "./card";
import { label } from "pkg-cond";
import data from "./data.json";
import { Show } from "solid-js";
import { add } from "cjs-utils";
import { a } from "./cycle-a";
import { alias } from "@/alias";

export const total = add(1, 2);
export const aliasValue = alias;
export const cycleValue = a;
export default () => (
  <Show when={label()} fallback={<text>loading</text>}>
    <Card title={label()} data={data} />
  </Show>
);"#,
    );

    dir.write(
        "node_modules/pkg-cond/package.json",
        r#"{
            "name": "pkg-cond",
            "exports": {
                ".": {
                    "node": "./dist/server.js",
                    "browser": "./dist/browser.js",
                    "default": "./dist/default.js"
                }
            }
        }"#,
    );
    for file in ["server", "browser", "default"] {
        dir.write(
            &format!("node_modules/pkg-cond/dist/{file}.js"),
            &format!("export const label = () => \"{file}\";\n"),
        );
    }

    dir.write(
        "node_modules/solid-js/package.json",
        r#"{
            "name": "solid-js",
            "type": "module",
            "exports": {
                ".": {
                    "node": "./dist/server.js",
                    "browser": "./dist/browser.js",
                    "default": "./dist/default.js"
                }
            }
        }"#,
    );
    for file in ["server", "browser", "default"] {
        dir.write(
            &format!("node_modules/solid-js/dist/{file}.js"),
            "export const Show = (props) => null;\nexport const For = () => null;\n",
        );
    }

    dir.write(
        "node_modules/cjs-utils/package.json",
        r#"{"name":"cjs-utils","main":"index.js","exports":{".":"./index.js"}}"#,
    );
    dir.write(
        "node_modules/cjs-utils/index.js",
        r#"exports.add = function (a, b) { return a + b; };
exports.class = "reserved";
module.exports.version = "1";
"#,
    );
    dir
}

#[test]
fn prepares_graph_with_resolved_imports_jsx_locations_and_cjs_wrapper() {
    let dir = project();
    let opts = graph_options(&dir.0);
    let graph = prepare_module_graph(Path::new("src/entry.tsx"), &opts).unwrap();

    let entry_id = ModuleId::from("src/entry.tsx");
    assert_eq!(graph.entry, entry_id);
    let entry = graph.get(&entry_id).expect("entry module");
    assert_eq!(entry.kind, ModuleKind::Esm);
    assert!(
        entry.code.contains("__rt.createElement(\"text\""),
        "{}",
        entry.code
    );
    assert!(entry.code.contains("\"src/entry.tsx:"), "{}", entry.code);
    assert!(
        entry.code.contains("__rt.createComponent(Show"),
        "{}",
        entry.code
    );

    assert_eq!(
        graph.resolve(&entry_id, "./card"),
        Some(&ModuleId::from("src/card.tsx"))
    );
    assert_eq!(
        graph.resolve(&entry_id, "pkg-cond"),
        Some(&ModuleId::from("node_modules/pkg-cond/dist/browser.js"))
    );
    assert_eq!(
        graph.resolve(&entry_id, "solid-js"),
        Some(&ModuleId::from("node_modules/solid-js/dist/browser.js"))
    );
    assert_eq!(
        graph.resolve(&entry_id, "./data.json"),
        Some(&ModuleId::from("src/data.json"))
    );
    assert_eq!(
        graph.resolve(&entry_id, "@/alias"),
        Some(&ModuleId::from("src/alias.ts")),
        "imports: {:?}",
        entry.imports
    );
    assert_eq!(
        graph.resolve(&entry_id, "solidraw:runtime"),
        Some(&ModuleId::from("solidraw:runtime"))
    );

    let card = graph.get(&ModuleId::from("src/card.tsx")).unwrap();
    assert!(card.code.contains("\"src/card.tsx:"), "{}", card.code);
    assert!(
        card.code.contains("__rt.createElement(\"box\""),
        "{}",
        card.code
    );

    let json = graph.get(&ModuleId::from("src/data.json")).unwrap();
    assert_eq!(json.kind, ModuleKind::Json);
    assert!(json.code.contains("export default"), "{}", json.code);
    assert!(json.code.contains("\"ok\":true"), "{}", json.code);

    let runtime = graph.get(&ModuleId::from("solidraw:runtime")).unwrap();
    assert_eq!(runtime.kind, ModuleKind::Virtual);
    assert!(runtime.code.contains("createElement"), "{}", runtime.code);
    assert_eq!(
        runtime.imports.get("solid-js"),
        Some(&ModuleId::from("node_modules/solid-js/dist/browser.js")),
        "{:?}",
        runtime.imports
    );

    // Cycles and shared modules appear once.
    let cycle_a = graph.get(&ModuleId::from("src/cycle-a.ts")).unwrap();
    let cycle_b = graph.get(&ModuleId::from("src/cycle-b.ts")).unwrap();
    assert_eq!(
        cycle_a.imports.get("./cycle-b"),
        Some(&ModuleId::from("src/cycle-b.ts"))
    );
    assert_eq!(
        cycle_b.imports.get("./cycle-a"),
        Some(&ModuleId::from("src/cycle-a.ts"))
    );
    assert_eq!(
        graph
            .modules
            .keys()
            .filter(|id| id.as_str() == "src/cycle-a.ts")
            .count(),
        1
    );

    // The node condition is excluded: browser build was selected everywhere.
    assert!(
        graph
            .modules
            .keys()
            .all(|id| !id.as_str().ends_with("/dist/server.js")),
        "{:?}",
        graph.modules.keys().collect::<Vec<_>>()
    );

    // CJS package is wrapped as an ESM facade plus a lazy CJS body.
    let cjs_primary_id = ModuleId::from("node_modules/cjs-utils/index.js");
    let cjs_primary = graph.get(&cjs_primary_id).unwrap();
    assert_eq!(cjs_primary.kind, ModuleKind::CommonJs);
    assert!(
        cjs_primary.code.contains("__cjsRequire"),
        "{}",
        cjs_primary.code
    );
    assert!(
        cjs_primary.code.contains("export default"),
        "{}",
        cjs_primary.code
    );
    assert!(cjs_primary.code.contains("as add"), "{}", cjs_primary.code);

    let lazy_id = ModuleId::from("node_modules/cjs-utils/index.js?cjs");
    let lazy = graph.get(&lazy_id).unwrap();
    assert_eq!(lazy.kind, ModuleKind::CommonJs);
    assert!(
        lazy.code.contains("export function __cjsRequire"),
        "{}",
        lazy.code
    );
    assert!(lazy.code.contains("exports.add"), "{}", lazy.code);
    assert!(
        lazy.code.contains("module.exports.version"),
        "{}",
        lazy.code
    );

    assert_eq!(graph.resolve(&entry_id, "cjs-utils"), Some(&cjs_primary_id));
}

#[test]
fn rejects_dynamic_require_in_commonjs_package_with_structured_error() {
    let dir = TempDir::new("cjs-error");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write(
        "src/entry.ts",
        "import { bad } from \"badpkg\";\nexport const x = bad;\n",
    );
    dir.write("node_modules/badpkg/package.json", r#"{"name":"badpkg"}"#);
    dir.write(
        "node_modules/badpkg/index.js",
        "module.exports = require(name);\n",
    );
    let opts = graph_options(&dir.0);
    let error = prepare_module_graph(Path::new("src/entry.ts"), &opts).unwrap_err();
    match error {
        TsxError::UnsupportedCommonJs {
            package,
            path,
            reason,
            ..
        } => {
            assert_eq!(package.as_deref(), Some("badpkg"));
            assert!(path.contains("node_modules/badpkg/index.js"), "{path}");
            assert!(reason.contains("string literal"), "{reason}");
        }
        other => panic!("expected UnsupportedCommonJs, got {other:?}"),
    }
}

#[test]
fn absent_or_external_runtime_is_treated_as_host_provided() {
    let dir = TempDir::new("host-runtime");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write("src/entry.tsx", "export default () => <box />;\n");

    let opts = GraphOptions {
        project_root: dir.0.clone(),
        runtime_module: "solidraw:runtime".to_owned(),
        virtual_modules: BTreeMap::new(),
        externals: BTreeSet::new(),
    };
    let graph = prepare_module_graph(Path::new("src/entry.tsx"), &opts).unwrap();
    let entry_id = ModuleId::from("src/entry.tsx");
    let entry = graph.get(&entry_id).unwrap();
    assert!(
        entry
            .code
            .contains("import * as __rt from \"solidraw:runtime\""),
        "{}",
        entry.code
    );
    assert!(!entry.imports.contains_key("solidraw:runtime"));
    assert!(
        !graph
            .modules
            .contains_key(&ModuleId::from("solidraw:runtime"))
    );

    let mut opts = opts;
    opts.virtual_modules.insert(
        "solidraw:runtime".to_owned(),
        "export const createElement = () => ({});".to_owned(),
    );
    opts.externals.insert("solidraw:runtime".to_owned());
    let graph = prepare_module_graph(Path::new("src/entry.tsx"), &opts).unwrap();
    assert!(
        !graph
            .modules
            .contains_key(&ModuleId::from("solidraw:runtime"))
    );
    assert!(
        !graph
            .get(&entry_id)
            .unwrap()
            .imports
            .contains_key("solidraw:runtime")
    );
}

#[test]
fn commonjs_wrapper_handles_hashbang_jsx_dynamic_import_and_cjs_cache_clear() {
    let dir = TempDir::new("cjs-jsx");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write(
        "src/entry.ts",
        "import pkg from \"pkg-jsx-cjs\";\nexport const value = pkg;\n",
    );
    dir.write(
        "node_modules/pkg-jsx-cjs/package.json",
        r#"{"name":"pkg-jsx-cjs","main":"index.cjs","exports":{".":"./index.cjs"}}"#,
    );
    dir.write(
        "node_modules/pkg-jsx-cjs/index.cjs",
        r#"#!/usr/bin/env node
module.exports = <box />;
import("./lazy.js").then(() => {});
module.exports.nested = function (require) { return require(name); };
"#,
    );
    dir.write("node_modules/pkg-jsx-cjs/lazy.js", "module.exports = 1;\n");
    dir.write(
        "node_modules/solid-js/package.json",
        r#"{"name":"solid-js","type":"module","exports":{".":{"browser":"./browser.js","default":"./default.js"}}}"#,
    );
    dir.write(
        "node_modules/solid-js/browser.js",
        "export const Show = () => null;\n",
    );
    dir.write(
        "node_modules/solid-js/default.js",
        "export const Show = () => null;\n",
    );

    let opts = graph_options(&dir.0);
    let graph = prepare_module_graph(Path::new("src/entry.ts"), &opts).unwrap();
    let lazy_id = ModuleId::from("node_modules/pkg-jsx-cjs/index.cjs?cjs");
    let lazy = graph.get(&lazy_id).unwrap();
    assert!(!lazy.code.contains("#!"), "{}", lazy.code);
    assert!(lazy.code.contains("catch (error)"), "{}", lazy.code);
    assert!(lazy.code.contains("_m = undefined;"), "{}", lazy.code);
    assert!(
        lazy.code
            .contains("const __rt = require(\"solidraw:runtime\")"),
        "{}",
        lazy.code
    );
    assert!(lazy.code.contains("import(\"./lazy.js\")"), "{}", lazy.code);
    assert!(lazy.imports.contains_key("./lazy.js"), "{:?}", lazy.imports);
    assert!(
        lazy.imports.contains_key("solidraw:runtime"),
        "{:?}",
        lazy.imports
    );
    for module in graph.modules.values() {
        let allocator = Allocator::default();
        let parsed =
            Source::from_str(&module.code, SourceType::mjs().with_jsx(false), &allocator).parse();
        assert!(
            parsed.diagnostics.is_empty(),
            "module {} failed to parse:\n{}\n{:?}",
            module.id,
            module.code,
            parsed.diagnostics
        );
    }
}

#[test]
fn rejects_module_require_and_free_require_in_esm() {
    let dir = TempDir::new("bad-require");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write(
        "src/entry.ts",
        "import pkg from \"bad-require-pkg\";\nexport const value = pkg;\n",
    );
    dir.write(
        "node_modules/bad-require-pkg/package.json",
        r#"{"name":"bad-require-pkg","main":"index.js"}"#,
    );
    dir.write(
        "node_modules/bad-require-pkg/index.js",
        "module.exports = module.require(name);\n",
    );
    let opts = graph_options(&dir.0);
    let error = prepare_module_graph(Path::new("src/entry.ts"), &opts).unwrap_err();
    match error {
        TsxError::UnsupportedCommonJs {
            package, reason, ..
        } => {
            assert_eq!(package.as_deref(), Some("bad-require-pkg"));
            assert!(reason.contains("module.require"), "{reason}");
        }
        other => panic!("expected UnsupportedCommonJs, got {other:?}"),
    }

    let dir = TempDir::new("esm-require");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write(
        "src/entry.ts",
        "const name = \"./x\";\nexport const value = require(name);\n",
    );
    let opts = graph_options(&dir.0);
    let error = prepare_module_graph(Path::new("src/entry.ts"), &opts).unwrap_err();
    match error {
        TsxError::UnsupportedCommonJs { reason, .. } => {
            assert!(
                reason.contains("require is not supported in ESM"),
                "{reason}"
            );
        }
        other => panic!("expected UnsupportedCommonJs, got {other:?}"),
    }
}
