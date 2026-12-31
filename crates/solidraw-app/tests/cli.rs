use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

use serde_json::Value;

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(name: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("solidraw-cli-{name}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn join(&self, relative: impl AsRef<Path>) -> PathBuf {
        self.path.join(relative)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_solidraw")
}

fn vendor_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../solidraw-js/tests/fixtures/vendor")
}

fn copy_dir(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

struct Env {
    home: PathBuf,
    tmp: PathBuf,
}

impl Env {
    fn new(root: &Path) -> Self {
        let home = root.join("home");
        let tmp = home.join("tmp");
        fs::create_dir_all(&tmp).unwrap();
        fs::create_dir_all(home.join("empty-path")).unwrap();
        Self { home, tmp }
    }

    fn command(&self, cwd: &Path, args: &[&str]) -> Command {
        let mut command = Command::new(binary());
        command.current_dir(cwd);
        command.args(args);
        command.env_clear();
        command.env("HOME", &self.home);
        command.env("TMPDIR", &self.tmp);
        command.env("PATH", self.home.join("empty-path"));
        command.env("NODE_PATH", "");
        command.env("NODE_OPTIONS", "");
        command.env("BUN_INSTALL", "");
        command.env("npm_config_user_agent", "");
        command
    }

    fn run(&self, cwd: &Path, args: &[&str]) -> Output {
        self.command(cwd, args)
            .output()
            .expect("spawn solidraw binary")
    }

    fn ok(&self, cwd: &Path, args: &[&str]) -> Output {
        let output = self.run(cwd, args);
        assert_success(&output, args);
        output
    }
}

fn assert_success(output: &Output, args: &[&str]) {
    assert!(
        output.status.success(),
        "solidraw {:?} failed with {:?}\nstdout:\n{}\nstderr:\n{}",
        args,
        output.status.code(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn init_scratch_with_vendor(env: &Env, root: &Path) -> PathBuf {
    env.ok(root, &["init", "--scratch"]);
    let scratch = env.home.join(".solidraw").join("scratchpad");
    copy_dir(&vendor_dir(), &scratch.join("node_modules"));
    scratch
}

fn create_project(root: &Path) {
    fs::create_dir_all(root.join("pages")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"fixture","private":true,"type":"module"}"#,
    )
    .unwrap();
    copy_dir(&vendor_dir(), &root.join("node_modules"));
}

fn png_dimensions(bytes: &[u8]) -> (u32, u32) {
    let decoder = png::Decoder::new(Cursor::new(bytes));
    let reader = decoder.read_info().expect("valid PNG header");
    let info = reader.info();
    (info.width, info.height)
}

fn write_test_png(path: &Path) {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, 2, 2);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[255u8; 16]).unwrap();
    }
    fs::write(path, bytes).unwrap();
}

#[test]
fn end_to_end_init_check_export_scratch_isolated() {
    let temp = TempDir::new("e2e");
    let env = Env::new(temp.path());
    let scratch = init_scratch_with_vendor(&env, temp.path());

    let package: Value =
        serde_json::from_str(&fs::read_to_string(scratch.join("package.json")).unwrap()).unwrap();
    assert!(package["dependencies"]["solid-js"].is_string());
    assert!(package["dependencies"]["@solidjs/universal"].is_string());
    assert!(scratch.join("tsconfig.json").is_file());
    assert_eq!(
        fs::read_to_string(scratch.join("solidraw-jsx.d.ts")).unwrap(),
        solidraw_core::jsx_dts()
    );
    let starter = fs::read_to_string(scratch.join("pages/index.tsx")).unwrap();
    for tag in ["<frame", "<mermaid", "<box", "<text"] {
        assert!(starter.contains(tag), "starter missing {tag}:\n{starter}");
    }

    let check = env.ok(temp.path(), &["check", "--scratch", "--json"]);
    let report: Value = serde_json::from_str(&stdout(&check)).unwrap();
    assert_eq!(report["ok"], true, "{report}");
    assert_eq!(report["summary"]["pages"], 1);
    assert_eq!(report["summary"]["errors"], 0);
    assert_eq!(report["summary"]["warnings"], 0);
    assert_eq!(report["diagnostics"].as_array().unwrap().len(), 0);
    assert_eq!(report["pages"][0]["slug"], "index");
    assert_eq!(report["pages"][0]["name"], "Overview");
    assert!(report["pages"][0]["bounds"]["w"].as_f64().unwrap() > 0.0);
    assert!(report["bounds"]["h"].as_f64().unwrap() > 0.0);

    let out = temp.join("out");
    let svg_path = out.join("index.svg");
    env.ok(
        temp.path(),
        &[
            "export",
            "--scratch",
            "--format",
            "svg",
            "--out",
            svg_path.to_str().unwrap(),
        ],
    );
    let svg = fs::read_to_string(&svg_path).unwrap();
    let document = roxmltree::Document::parse(&svg).expect("valid SVG document");
    assert_eq!(document.root_element().tag_name().name(), "svg");
    assert!(svg.contains("<text") || svg.contains("<path"));

    let png_path = out.join("index.png");
    env.ok(
        temp.path(),
        &[
            "export",
            "--scratch",
            "--format",
            "png",
            "--out",
            png_path.to_str().unwrap(),
        ],
    );
    let png_bytes = fs::read(&png_path).unwrap();
    assert_eq!(&png_bytes[..8], b"\x89PNG\r\n\x1a\n");
    let (width, height) = png_dimensions(&png_bytes);
    assert!(width > 0 && height > 0);

    let scaled_path = out.join("scaled.png");
    env.ok(
        temp.path(),
        &[
            "export",
            "--scratch",
            "--format",
            "png",
            "--scale",
            "2",
            "--out",
            scaled_path.to_str().unwrap(),
        ],
    );
    let (scaled_width, scaled_height) = png_dimensions(&fs::read(&scaled_path).unwrap());
    assert_eq!(scaled_width, width * 2);
    assert_eq!(scaled_height, height * 2);

    let element_path = out.join("summary.svg");
    env.ok(
        temp.path(),
        &[
            "export",
            "--scratch",
            "--element",
            "index#summary",
            "--format",
            "svg",
            "--out",
            element_path.to_str().unwrap(),
        ],
    );
    let element_svg = fs::read_to_string(&element_path).unwrap();
    let element_doc = roxmltree::Document::parse(&element_svg).expect("valid element SVG");
    assert_eq!(element_doc.root_element().tag_name().name(), "svg");

    let single_path = out.join("single.svg");
    env.ok(
        temp.path(),
        &[
            "export",
            scratch.join("pages/index.tsx").to_str().unwrap(),
            "--format",
            "svg",
            "--out",
            single_path.to_str().unwrap(),
        ],
    );
    roxmltree::Document::parse(&fs::read_to_string(&single_path).unwrap()).unwrap();

    if cfg!(not(debug_assertions)) {
        let mut best = Duration::from_secs(60);
        for _ in 0..5 {
            let started = Instant::now();
            env.ok(temp.path(), &["check", "--scratch", "--json"]);
            best = best.min(started.elapsed());
        }
        assert!(
            best < Duration::from_millis(250),
            "warm release check took {best:?}"
        );
    }
}

#[test]
fn check_reports_errors_and_warnings_with_exit_codes() {
    let temp = TempDir::new("diagnostics");
    let root = temp.join("project");
    create_project(&root);
    fs::write(
        root.join("pages/index.tsx"),
        r#"
export default function Page() {
  return <box id="ok">OK</box>;
}
"#,
    )
    .unwrap();
    fs::write(
        root.join("pages/bad.tsx"),
        r#"
export default function Bad() {
  return (
    <canvas>
      <box id="a" x={0} y={0} w={100} h={60}><text>first</text></box>
      <box id="b" x={40} y={0} w={100} h={60}><text>second</text></box>
      <arrow from="a" to="ghost" />
    </canvas>
  );
}
"#,
    )
    .unwrap();
    fs::write(
        root.join("pages/warn.tsx"),
        r#"
export default function Warn() {
  return (
    <canvas>
      <box id="a" x={0} y={0} w={100} h={60}><text>first</text></box>
      <box id="b" x={40} y={0} w={100} h={60}><text>second</text></box>
    </canvas>
  );
}
"#,
    )
    .unwrap();

    let output = env_run_project(&temp, &root, &["check", "--json"]);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    let report: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(report["ok"], false);
    assert!(report["summary"]["errors"].as_u64().unwrap() >= 1);
    assert!(report["summary"]["warnings"].as_u64().unwrap() >= 1);
    let diagnostics = report["diagnostics"].as_array().unwrap();
    let unresolved = diagnostics
        .iter()
        .find(|item| item["code"] == "unresolved_reference")
        .expect("unresolved arrow diagnostic");
    assert_eq!(unresolved["severity"], "error");
    assert_eq!(unresolved["fields"][0], "to");
    assert_eq!(unresolved["source_loc"]["file"], "pages/bad.tsx");
    let overlap = diagnostics
        .iter()
        .find(|item| item["code"] == "overlapping_nodes")
        .expect("overlap diagnostic");
    assert_eq!(overlap["severity"], "warning");
    assert_eq!(overlap["element_id"], "b");
    assert_eq!(overlap["related_element_id"], "a");
    assert!(overlap["bounds"]["w"].as_f64().unwrap() > 0.0);

    let warn = env_run_project(&temp, &root, &["check", "--page", "warn", "--json"]);
    assert_eq!(warn.status.code(), Some(0), "{}", stderr(&warn));
    let warn_report: Value = serde_json::from_str(&stdout(&warn)).unwrap();
    assert_eq!(warn_report["ok"], true);
    assert_eq!(warn_report["summary"]["errors"], 0);
    assert_eq!(warn_report["summary"]["warnings"], 1);

    let human = env_run_project(&temp, &root, &["check", "--page", "warn"]);
    assert_eq!(human.status.code(), Some(0));
    let text = stdout(&human);
    assert!(text.contains("overlapping_nodes"), "{text}");
    assert!(text.contains("bounds"), "{text}");
}

fn env_run_project(temp: &TempDir, root: &Path, args: &[&str]) -> Output {
    let env = Env::new(temp.path());
    env.run(root, args)
}

#[test]
fn check_surfaces_load_and_runtime_failures_per_page() {
    let temp = TempDir::new("failures");
    let root = temp.join("project");
    create_project(&root);
    fs::write(
        root.join("pages/index.tsx"),
        r#"export default function Page() { return <box id="ok">OK</box>; }"#,
    )
    .unwrap();
    fs::write(
        root.join("pages/throws.tsx"),
        r#"export default function Page() { throw new Error("boom"); }"#,
    )
    .unwrap();
    fs::write(
        root.join("pages/rejects.tsx"),
        r#"
export default function Page() {
  Promise.reject(new Error("reject boom"));
  return <box id="ok">OK</box>;
}
"#,
    )
    .unwrap();

    let output = env_run_project(&temp, &root, &["check", "--json"]);
    assert_eq!(output.status.code(), Some(1));
    let report: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(report["ok"], false);
    let pages = report["pages"].as_array().unwrap();
    let throwing = pages.iter().find(|page| page["slug"] == "throws").unwrap();
    assert_eq!(throwing["errors"][0]["kind"], "load");
    assert!(
        throwing["errors"][0]["message"]
            .as_str()
            .unwrap()
            .contains("boom")
    );
    let rejecting = pages.iter().find(|page| page["slug"] == "rejects").unwrap();
    assert_eq!(rejecting["errors"][0]["kind"], "runtime");
    assert!(
        rejecting["errors"][0]["message"]
            .as_str()
            .unwrap()
            .contains("reject boom")
    );
    let good = pages.iter().find(|page| page["slug"] == "index").unwrap();
    assert_eq!(good["errors"].as_array().unwrap().len(), 0);
}

#[test]
fn page_discovery_order_meta_and_element_selection() {
    let temp = TempDir::new("pages");
    let root = temp.join("project");
    create_project(&root);
    fs::write(
        root.join("pages/alpha.tsx"),
        r#"export const name = "Alpha"; export default function Page() { return <box id="a" w={140} h={40}>ALPHA</box>; }"#,
    )
    .unwrap();
    fs::write(
        root.join("pages/zeta.tsx"),
        r#"export const name = "Zeta"; export default function Page() { return <box id="z" w={180} h={70}>ZETA</box>; }"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("pages/folder")).unwrap();
    fs::write(
        root.join("pages/folder/index.tsx"),
        r#"export const name = "Folder"; export default function Page() { return <box id="f" w={140} h={40}>FOLDER</box>; }"#,
    )
    .unwrap();
    fs::write(
        root.join("pages/_meta.ts"),
        r#"export default { order: ["zeta", "folder"] } satisfies PagesMeta;"#,
    )
    .unwrap();

    let check = env_run_project(&temp, &root, &["check", "--json"]);
    assert_eq!(check.status.code(), Some(0), "{}", stderr(&check));
    let report: Value = serde_json::from_str(&stdout(&check)).unwrap();
    let slugs: Vec<&str> = report["pages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|page| page["slug"].as_str().unwrap())
        .collect();
    assert_eq!(slugs, ["zeta", "folder", "alpha"]);
    assert_eq!(report["pages"][0]["name"], "Zeta");

    let out = temp.join("out");
    let default_svg = out.join("default.svg");
    env_run_project(
        &temp,
        &root,
        &[
            "export",
            "--format",
            "svg",
            "--out",
            default_svg.to_str().unwrap(),
        ],
    );
    let default_text = fs::read_to_string(&default_svg).unwrap();
    assert!(default_text.contains("ZETA"), "{default_text}");
    assert!(!default_text.contains("ALPHA"));

    let alpha_svg = out.join("alpha.svg");
    env_run_project(
        &temp,
        &root,
        &[
            "export",
            "--page",
            "alpha",
            "--format",
            "svg",
            "--out",
            alpha_svg.to_str().unwrap(),
        ],
    );
    assert!(fs::read_to_string(&alpha_svg).unwrap().contains("ALPHA"));

    let element_svg = out.join("element.svg");
    let output = env_run_project(
        &temp,
        &root,
        &[
            "export",
            "--element",
            "alpha#a",
            "--out",
            element_svg.to_str().unwrap(),
        ],
    );
    assert_success(&output, &["export"]);
    roxmltree::Document::parse(&fs::read_to_string(&element_svg).unwrap()).unwrap();

    let conflict = env_run_project(
        &temp,
        &root,
        &["export", "--page", "zeta", "--element", "alpha#a"],
    );
    assert_eq!(conflict.status.code(), Some(2));
    assert!(stderr(&conflict).contains("conflicts"));

    let unknown = env_run_project(&temp, &root, &["check", "--page", "nope"]);
    assert_eq!(unknown.status.code(), Some(2));
    assert!(stderr(&unknown).contains("zeta"));

    let missing_element = env_run_project(
        &temp,
        &root,
        &["export", "--page", "alpha", "--element", "ghost"],
    );
    assert_eq!(missing_element.status.code(), Some(1));
    assert!(stderr(&missing_element).contains("unknown element id"));
}

#[test]
fn duplicate_page_slug_is_reported() {
    let temp = TempDir::new("duplicate");
    let root = temp.join("project");
    create_project(&root);
    fs::write(
        root.join("pages/dup.tsx"),
        r#"export default function Page() { return <box id="a">A</box>; }"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("pages/dup")).unwrap();
    fs::write(
        root.join("pages/dup/index.tsx"),
        r#"export default function Page() { return <box id="b">B</box>; }"#,
    )
    .unwrap();
    let output = env_run_project(&temp, &root, &["check"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr(&output).contains("duplicate page slug"));
}

#[test]
fn init_refuses_to_overwrite_and_scratch_requires_init() {
    let temp = TempDir::new("init");
    let env = Env::new(temp.path());
    let target = temp.join("fresh");
    env.ok(temp.path(), &["init", target.to_str().unwrap()]);
    let original = fs::read_to_string(target.join("pages/index.tsx")).unwrap();
    let second = env.run(temp.path(), &["init", target.to_str().unwrap()]);
    assert_eq!(second.status.code(), Some(1));
    assert!(stderr(&second).contains("refusing to overwrite"));
    assert_eq!(
        fs::read_to_string(target.join("pages/index.tsx")).unwrap(),
        original
    );

    let missing = env.run(temp.path(), &["check", "--scratch"]);
    assert_eq!(missing.status.code(), Some(1));
    assert!(stderr(&missing).contains("solidraw init --scratch"));
}

#[test]
fn export_resolves_relative_assets_from_project_root() {
    let temp = TempDir::new("assets");
    let root = temp.join("project");
    create_project(&root);
    write_test_png(&root.join("pages/pixel.png"));
    fs::write(
        root.join("pages/index.tsx"),
        r#"
export default function Page() {
  return <row gap={8}><image id="pixel" src="pixel.png" w={20} h={20} /></row>;
}
"#,
    )
    .unwrap();
    let elsewhere = temp.join("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    let out = temp.join("asset.svg");
    let env = Env::new(temp.path());
    let output = env.run(
        &elsewhere,
        &[
            "export",
            root.to_str().unwrap(),
            "--format",
            "svg",
            "--out",
            out.to_str().unwrap(),
        ],
    );
    assert_success(&output, &["export"]);
    let svg = fs::read_to_string(&out).unwrap();
    assert!(
        svg.contains("data:image/png;base64,"),
        "image asset was not embedded:\n{svg}"
    );
}

#[test]
fn skill_prints_manual_and_example_checks_clean() {
    let temp = TempDir::new("skill");
    let env = Env::new(temp.path());
    let output = env.ok(temp.path(), &["skill"]);
    let manual = stdout(&output);
    assert!(manual.contains("solidraw check"));
    assert!(manual.contains("solidraw export"));
    assert!(manual.contains("pages/_meta.ts"));
    let skill_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills/solidraw/SKILL.md");
    assert_eq!(
        manual,
        fs::read_to_string(&skill_path).unwrap(),
        "`solidraw skill` output drifted from skills/solidraw/SKILL.md"
    );

    let start = manual
        .find("```tsx\nexport const name = \"Overview\";\n\nexport default function")
        .expect("canonical TSX example in manual");
    let body_start = start + "```tsx\n".len();
    let end = manual[body_start..].find("```").unwrap() + body_start;
    let example = &manual[body_start..end];

    let root = temp.join("project");
    create_project(&root);
    fs::write(root.join("pages/index.tsx"), example).unwrap();
    let check = env.run(&root, &["check", "--json"]);
    assert_success(&check, &["check", "--json"]);
    let report: Value = serde_json::from_str(&stdout(&check)).unwrap();
    assert_eq!(report["ok"], true);
    assert_eq!(report["summary"]["errors"], 0);
    assert_eq!(report["summary"]["warnings"], 0);
}

#[test]
fn open_help_is_available() {
    let temp = TempDir::new("open");
    let env = Env::new(temp.path());
    let output = env.run(temp.path(), &["open", "--help"]);
    assert_success(&output, &["open", "--help"]);
    let help_text = stdout(&output);
    assert!(help_text.contains("desktop canvas viewer"));
    assert!(help_text.contains("--page"));
}

fn copy_examples(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name == "node_modules" || name == "dist" {
            continue;
        }
        let target = destination.join(name);
        if entry.file_type().unwrap().is_dir() {
            copy_examples(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn collect_tsx_files(root: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(root).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name == "node_modules" || name == "dist" {
            continue;
        }
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            collect_tsx_files(&path, out);
        } else if path.extension().and_then(|extension| extension.to_str()) == Some("tsx") {
            out.push(path);
        }
    }
}

#[test]
fn every_example_checks_with_zero_errors() {
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    let mut example_files = Vec::new();
    collect_tsx_files(&examples, &mut example_files);
    example_files.sort();
    assert!(
        example_files.len() >= 3,
        "expected at least three example scenes, found {}",
        example_files.len()
    );

    let temp = TempDir::new("examples-check");
    let env = Env::new(temp.path());
    let root = temp.join("examples");
    copy_examples(&examples, &root);
    copy_dir(&vendor_dir(), &root.join("node_modules"));

    for source in &example_files {
        let relative = source.strip_prefix(&examples).unwrap();
        let copied = root.join(relative);
        let path_text = copied.to_str().unwrap();
        let check = env.run(&root, &["check", path_text, "--json"]);
        assert_success(&check, &["check", path_text, "--json"]);
        let report: Value = serde_json::from_str(&stdout(&check)).unwrap();
        assert_eq!(report["ok"], true, "{relative:?}: {report}");
        assert_eq!(report["summary"]["errors"], 0, "{relative:?}: {report}");
    }
}

#[test]
fn examples_check_and_export_cleanly_with_matching_typings() {
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples");
    assert_eq!(
        fs::read_to_string(examples.join("solidraw-jsx.d.ts")).unwrap(),
        solidraw_core::jsx_dts(),
        "examples/solidraw-jsx.d.ts must match the bundled jsx.d.ts"
    );

    let temp = TempDir::new("examples");
    let env = Env::new(temp.path());
    let root = temp.join("examples");
    copy_examples(&examples, &root);
    copy_dir(&vendor_dir(), &root.join("node_modules"));

    let mut scenes = 0usize;
    for entry in fs::read_dir(&root).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("tsx") {
            continue;
        }
        scenes += 1;
        let name = path.file_stem().unwrap().to_string_lossy().into_owned();
        let path_text = path.to_str().unwrap().to_owned();

        let check = env.run(&root, &["check", &path_text, "--json"]);
        assert_success(&check, &["check", &path_text, "--json"]);
        let report: Value = serde_json::from_str(&stdout(&check)).unwrap();
        assert_eq!(report["ok"], true, "{name}: {report}");
        assert_eq!(report["summary"]["errors"], 0, "{name}: {report}");
        assert_eq!(report["summary"]["warnings"], 0, "{name}: {report}");
        assert_eq!(report["diagnostics"].as_array().unwrap().len(), 0);
        assert!(
            report["bounds"]["w"].as_f64().unwrap() > 0.0,
            "{name}: {report}"
        );
        assert!(
            report["bounds"]["h"].as_f64().unwrap() > 0.0,
            "{name}: {report}"
        );

        let svg_path = temp.join(format!("{name}.svg"));
        let svg_text = svg_path.to_str().unwrap().to_owned();
        let svg = env.run(
            &root,
            &["export", &path_text, "--format", "svg", "--out", &svg_text],
        );
        assert_success(&svg, &["export", &path_text, "--format", "svg"]);
        roxmltree::Document::parse(&fs::read_to_string(&svg_path).unwrap())
            .unwrap_or_else(|error| panic!("{name}: invalid SVG: {error}"));

        let png_path = temp.join(format!("{name}.png"));
        let png_text = png_path.to_str().unwrap().to_owned();
        let png = env.run(
            &root,
            &["export", &path_text, "--format", "png", "--out", &png_text],
        );
        assert_success(&png, &["export", &path_text, "--format", "png"]);
        let bytes = fs::read(&png_path).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n", "{name}: invalid PNG");
        let (width, height) = png_dimensions(&bytes);
        assert!(width > 0 && height > 0, "{name}: empty PNG");
    }
    assert!(
        scenes >= 3,
        "expected at least three example scenes, found {scenes}"
    );
}

#[test]
fn mermaid_check_and_export_work_in_light_and_dark_with_author_css() {
    let temp = TempDir::new("mermaid-export");
    let root = temp.join("project");
    create_project(&root);
    fs::write(
        root.join("pages/index.tsx"),
        r##"
export default function Page() {
  return (
    <col id="page" gap={12}>
      <mermaid
        id="arch"
        css={`:scope { --pele-accent: #e03131; } .pele-node[data-id="api"] rect { fill: #abcdef; stroke: var(--pele-accent); }`}
      >{`flowchart LR
  api[API] --> db[(DB)]`}</mermaid>
    </col>
  );
}
"##,
    )
    .unwrap();

    let check = env_run_project(&temp, &root, &["check", "--json"]);
    assert_eq!(check.status.code(), Some(0), "{}", stderr(&check));
    let report: Value = serde_json::from_str(&stdout(&check)).unwrap();
    assert_eq!(report["ok"], true, "{report}");
    assert_eq!(report["summary"]["errors"], 0, "{report}");
    assert_eq!(report["summary"]["warnings"], 0, "{report}");
    assert_eq!(report["diagnostics"].as_array().unwrap().len(), 0);
    assert!(report["bounds"]["w"].as_f64().unwrap() > 0.0);
    assert!(report["bounds"]["h"].as_f64().unwrap() > 0.0);

    let light_svg_path = temp.join("light.svg");
    let dark_svg_path = temp.join("dark.svg");
    env_ok_project(
        &temp,
        &root,
        &[
            "export",
            "--theme",
            "light",
            "--format",
            "svg",
            "--out",
            light_svg_path.to_str().unwrap(),
        ],
    );
    env_ok_project(
        &temp,
        &root,
        &[
            "export",
            "--theme",
            "dark",
            "--format",
            "svg",
            "--out",
            dark_svg_path.to_str().unwrap(),
        ],
    );
    let light_svg = fs::read_to_string(&light_svg_path).unwrap();
    let dark_svg = fs::read_to_string(&dark_svg_path).unwrap();
    roxmltree::Document::parse(&light_svg).expect("valid light SVG");
    roxmltree::Document::parse(&dark_svg).expect("valid dark SVG");
    assert_ne!(light_svg, dark_svg, "light and dark Mermaid exports differ");
    for svg in [&light_svg, &dark_svg] {
        assert!(!svg.contains("var("), "unresolved var() in export");
        assert!(!svg.contains("<style"), "style tag left in export");
    }
    assert!(
        light_svg.contains("#abcdef"),
        "author fill override missing"
    );
    assert!(
        light_svg.contains("#e03131"),
        "author accent override missing"
    );

    for (name, theme) in [("light.png", "light"), ("dark.png", "dark")] {
        let png_path = temp.join(name);
        env_ok_project(
            &temp,
            &root,
            &[
                "export",
                "--theme",
                theme,
                "--format",
                "png",
                "--out",
                png_path.to_str().unwrap(),
            ],
        );
        let bytes = fs::read(&png_path).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        let (width, height) = png_dimensions(&bytes);
        assert!(width > 0 && height > 0);
        assert!(bytes.len() > 100);
    }
}

fn env_ok_project(temp: &TempDir, root: &Path, args: &[&str]) {
    let env = Env::new(temp.path());
    let output = env.run(root, args);
    assert_success(&output, args);
}

#[test]
fn mermaid_check_reports_mermaid_error_with_source_location() {
    let temp = TempDir::new("mermaid-errors");
    let root = temp.join("project");
    create_project(&root);
    fs::write(
        root.join("pages/index.tsx"),
        r##"
export default function Page() {
  return (
    <col gap={12}>
      <mermaid id="broken">{`flowchart LR
  A -->`}</mermaid>
      <mermaid id="empty" />
    </col>
  );
}
"##,
    )
    .unwrap();

    let output = env_run_project(&temp, &root, &["check", "--json"]);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    let report: Value = serde_json::from_str(&stdout(&output)).unwrap();
    assert_eq!(report["ok"], false, "{report}");
    assert!(
        report["summary"]["errors"].as_u64().unwrap() >= 1,
        "{report}"
    );
    let diagnostics = report["diagnostics"].as_array().unwrap();
    let broken = diagnostics
        .iter()
        .find(|item| item["code"] == "mermaid_error" && item["element_id"] == "broken")
        .unwrap_or_else(|| panic!("missing broken mermaid diagnostic: {report}"));
    assert_eq!(broken["severity"], "error");
    assert_eq!(broken["source_loc"]["file"], "pages/index.tsx");
    assert_eq!(broken["source_loc"]["line"], 5);
    let message = broken["message"].as_str().unwrap();
    assert!(
        message.contains("Parse error") || message.contains("Syntax error"),
        "unexpected message: {message}"
    );
    let empty = diagnostics
        .iter()
        .find(|item| item["code"] == "mermaid_error" && item["element_id"] == "empty")
        .expect("missing empty mermaid diagnostic");
    assert_eq!(empty["severity"], "error");
    assert!(empty["message"].as_str().unwrap().contains("empty"));
}
