use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

use solidraw_tsx::{ModuleResolver, TsxError};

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

fn fixture() -> (TempDir, PathBuf) {
    let dir = TempDir::new("resolver");
    dir.write("package.json", r#"{"name":"app","type":"module"}"#);
    dir.write(
        "tsconfig.json",
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
    );
    let entry = dir.write("src/entry.tsx", "export const entry = true;\n");
    dir.write("src/card.tsx", "export const Card = () => null;\n");
    dir.write("src/legacy.ts", "export const legacy = 1;\n");
    dir.write(
        "node_modules/pkg-cond/package.json",
        r#"{
            "name": "pkg-cond",
            "exports": {
                ".": {
                    "node": "./dist/server.js",
                    "browser": "./dist/browser.js",
                    "import": "./dist/import.js",
                    "module": "./dist/module.js",
                    "default": "./dist/default.js"
                }
            }
        }"#,
    );
    for file in ["server", "browser", "import", "module", "default"] {
        dir.write(
            &format!("node_modules/pkg-cond/dist/{file}.js"),
            &format!("export const kind = \"{file}\";\n"),
        );
    }
    dir.write(
        "node_modules/pkg-import/package.json",
        r#"{
            "name": "pkg-import",
            "exports": {
                ".": {
                    "node": "./server.js",
                    "import": "./import.js",
                    "default": "./default.js"
                }
            }
        }"#,
    );
    for file in ["server", "import", "default"] {
        dir.write(
            &format!("node_modules/pkg-import/{file}.js"),
            &format!("export const kind = \"{file}\";\n"),
        );
    }
    dir.write(
        "node_modules/pkg-default/package.json",
        r#"{
            "name": "pkg-default",
            "exports": {
                ".": {
                    "node": "./server.js",
                    "default": "./default.js"
                }
            }
        }"#,
    );
    for file in ["server", "default"] {
        dir.write(
            &format!("node_modules/pkg-default/{file}.js"),
            &format!("export const kind = \"{file}\";\n"),
        );
    }
    (dir, entry)
}

#[test]
fn resolves_local_tsx_extension_alias_and_tsconfig_paths() {
    let (_dir, entry) = fixture();
    let resolver = ModuleResolver::new(entry.parent().unwrap().parent().unwrap()).unwrap();

    let card = resolver.resolve(&entry, "./card").unwrap().path;
    assert_eq!(card, fs::canonicalize(_dir.0.join("src/card.tsx")).unwrap());

    let legacy = resolver.resolve(&entry, "./legacy.js").unwrap().path;
    assert_eq!(
        legacy,
        fs::canonicalize(_dir.0.join("src/legacy.ts")).unwrap()
    );

    let aliased = resolver.resolve(&entry, "@/card").unwrap().path;
    assert_eq!(
        aliased,
        fs::canonicalize(_dir.0.join("src/card.tsx")).unwrap()
    );
}

#[test]
fn resolves_package_exports_without_node_condition() {
    let (_dir, entry) = fixture();
    let resolver = ModuleResolver::new(entry.parent().unwrap().parent().unwrap()).unwrap();

    let conditional = resolver.resolve(&entry, "pkg-cond").unwrap();
    assert_eq!(conditional.package.as_deref(), Some("pkg-cond"));
    assert!(
        conditional
            .path
            .ends_with("node_modules/pkg-cond/dist/browser.js")
    );
    assert!(!conditional.path.ends_with("server.js"));

    let imported = resolver.resolve(&entry, "pkg-import").unwrap();
    assert!(imported.path.ends_with("node_modules/pkg-import/import.js"));

    let defaulted = resolver.resolve(&entry, "pkg-default").unwrap();
    assert!(
        defaulted
            .path
            .ends_with("node_modules/pkg-default/default.js")
    );
}

#[test]
fn reports_builtins_and_missing_modules() {
    let (_dir, entry) = fixture();
    let resolver = ModuleResolver::new(entry.parent().unwrap().parent().unwrap()).unwrap();

    let error = resolver.resolve(&entry, "fs").unwrap_err();
    assert!(matches!(error, TsxError::NodeBuiltin { .. }), "{error:?}");
    assert!(error.to_string().contains("`fs`"));

    let error = resolver.resolve(&entry, "definitely-missing").unwrap_err();
    assert!(matches!(error, TsxError::Resolve { .. }), "{error:?}");
    assert!(error.to_string().contains("definitely-missing"));
}
