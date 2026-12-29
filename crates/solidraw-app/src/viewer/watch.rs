//! File-watcher live reload with a ~20 ms debounce, watching the entry and its resolved local
//! module-graph imports.

use std::{
    collections::{BTreeSet, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use rune::Waker;
use solidraw_tsx::{GraphOptions, prepare_module_graph};

pub const DEBOUNCE_MS: u64 = 20;

/// Shared debounce and wake state between watcher callbacks and the UI poll.
pub struct ReloadSignals {
    seq: AtomicU64,
    last_event: Mutex<Instant>,
    pending_paths: Mutex<BTreeSet<PathBuf>>,
    ready_paths: Mutex<BTreeSet<PathBuf>>,
    scheduled: AtomicBool,
    waker: Waker,
}

impl ReloadSignals {
    fn new(waker: Waker) -> Self {
        Self {
            seq: AtomicU64::new(0),
            last_event: Mutex::new(Instant::now()),
            pending_paths: Mutex::new(BTreeSet::new()),
            ready_paths: Mutex::new(BTreeSet::new()),
            scheduled: AtomicBool::new(false),
            waker,
        }
    }

    /// Record a matching disk change and make sure one debounce worker is pending.
    pub fn changed(self: &Arc<Self>, path: PathBuf) {
        self.seq.fetch_add(1, Ordering::AcqRel);
        *self
            .last_event
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Instant::now();
        self.pending_paths
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(path);
        Self::schedule(self.clone());
    }

    fn schedule(self: Arc<Self>) {
        if self.scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        std::thread::spawn(move || {
            let signals = self;
            loop {
                let seq = signals.seq.load(Ordering::Acquire);
                std::thread::sleep(Duration::from_millis(5));
                let elapsed = signals
                    .last_event
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .elapsed();
                if elapsed < Duration::from_millis(DEBOUNCE_MS) {
                    continue;
                }
                if signals.seq.load(Ordering::Acquire) != seq {
                    continue;
                }
                let paths = {
                    let mut pending = signals
                        .pending_paths
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    std::mem::take(&mut *pending)
                };
                {
                    let mut ready = signals
                        .ready_paths
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    ready.extend(paths);
                }
                if signals.seq.load(Ordering::Acquire) != seq {
                    continue;
                }
                signals.scheduled.store(false, Ordering::Release);
                if signals.seq.load(Ordering::Acquire) != seq {
                    Self::schedule(signals.clone());
                }
                (signals.waker)();
                return;
            }
        });
    }

    /// Take one debounced path once quiet, if any.
    pub fn take_ready(&self) -> Option<PathBuf> {
        self.ready_paths
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .pop_first()
    }
}

/// A live file watcher installed in the viewer state.
pub struct FileWatch {
    watcher: Option<RecommendedWatcher>,
    watched: Arc<Mutex<HashSet<PathBuf>>>,
    signals: Arc<ReloadSignals>,
}

impl FileWatch {
    pub fn start(files: &[PathBuf], waker: Waker) -> Self {
        let watched = Arc::new(Mutex::new(files.iter().map(|path| normalize_path(path)).collect()));
        let signals = Arc::new(ReloadSignals::new(waker));
        let mut watch = Self {
            watcher: None,
            watched,
            signals,
        };
        watch.rebuild();
        watch
    }

    /// Replace the watched file set (after reload finds new/removed local imports).
    pub fn replace_files(&mut self, files: &[PathBuf]) {
        {
            let mut watched = self
                .watched
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            watched.clear();
            watched.extend(files.iter().map(|path| normalize_path(path)));
        }
        self.rebuild();
    }

    fn rebuild(&mut self) {
        self.watcher = None;
        self.watcher = create_watcher(self.watched.clone(), self.signals.clone());
    }

    pub fn take_ready(&self) -> Option<PathBuf> {
        self.signals.take_ready()
    }
}

fn create_watcher(
    watched: Arc<Mutex<HashSet<PathBuf>>>,
    signals: Arc<ReloadSignals>,
) -> Option<RecommendedWatcher> {
    let callback_watched = watched.clone();
    let callback_signals = signals;
    let mut watcher = notify::recommended_watcher(
        move |result: notify::Result<notify::Event>| {
            let Ok(event) = result else {
                return;
            };
            // Reads/open events arrive as Access on Linux and would otherwise make our own
            // reload reads trigger an endless watch-reload loop.
            if !matches!(
                event.kind,
                EventKind::Create(_)
                    | EventKind::Modify(_)
                    | EventKind::Remove(_)
                    | EventKind::Any
            ) {
                return;
            }
            for path in &event.paths {
                let normalized = normalize_path(path);
                if is_in_node_modules(&normalized) {
                    continue;
                }
                let matched = {
                    let watched = callback_watched
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    watched.contains(path)
                        || watched.contains(&normalized)
                        || (is_source_file(&normalized)
                            && watched.iter().any(|known| {
                                known.parent() == normalized.parent()
                            }))
                };
                if matched {
                    callback_signals.changed(normalized);
                    break;
                }
            }
        },
    )
    .ok()?;

    let parents: BTreeSet<PathBuf> = {
        let watched = watched
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        watched
            .iter()
            .filter_map(|path| path.parent().map(Path::to_path_buf))
            .collect()
    };
    for parent in parents {
        if parent.is_dir() {
            let _ = watcher.watch(&parent, RecursiveMode::NonRecursive);
        }
    }
    Some(watcher)
}

fn normalize_path(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    fs::canonicalize(&absolute).unwrap_or(absolute)
}

fn is_in_node_modules(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::Normal(part) if part == "node_modules"))
}

fn is_source_file(path: &Path) -> bool {
    let Some(extension) = path.extension().and_then(|extension| extension.to_str()) else {
        return false;
    };
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "tsx" | "ts" | "jsx" | "js" | "mjs" | "cjs" | "mts" | "cts" | "json"
    )
}

fn collect_local_sources(dir: &Path, out: &mut BTreeSet<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || name == "node_modules" || name == "target" {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() {
            collect_local_sources(&path, out);
        } else if file_type.is_file() && is_source_file(&path) {
            out.insert(normalize_path(&path));
        }
    }
}

fn infer_root(entry: &Path) -> PathBuf {
    let mut directory = entry.parent();
    while let Some(dir) = directory {
        if dir.join("package.json").is_file() || dir.join("node_modules").is_dir() {
            return dir.to_path_buf();
        }
        directory = dir.parent();
    }
    entry
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Collect the entry `.tsx` plus all resolved local files from `solidraw-tsx`'s module graph.
/// Files under `node_modules` and virtual ids are excluded.
pub fn discover_watched_files(project_root: Option<&Path>, entry: &Path) -> Vec<PathBuf> {
    let entry = normalize_path(entry);
    let root = project_root
        .map(normalize_path)
        .unwrap_or_else(|| infer_root(&entry));
    let mut files = BTreeSet::new();
    files.insert(entry.clone());
    match prepare_module_graph(&entry, &GraphOptions::new(root.clone())) {
        Ok(graph) => {
            for module in graph.modules.values() {
                if let Some(path) = &module.path {
                    let path = normalize_path(path);
                    if !is_in_node_modules(&path) {
                        files.insert(path);
                    }
                }
            }
        }
        Err(_) => {
            // A broken import/syntax error prevents building the module graph. Fall back to
            // every local source file under the project root so fixing the broken file still
            // triggers live reload.
            collect_local_sources(&root, &mut files);
        }
    }
    files.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    struct TempProject {
        root: PathBuf,
    }

    impl TempProject {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "solidraw-watch-{name}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            fs::write(root.join("package.json"), r#"{"name":"watch","private":true,"type":"module"}"#)
                .unwrap();
            Self { root }
        }

        fn write(&self, relative: &str, text: &str) -> PathBuf {
            let path = self.root.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, text).unwrap();
            path
        }
    }

    impl Drop for TempProject {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn discovers_entry_and_local_imported_files() {
        let project = TempProject::new("discover");
        let entry = project.write(
            "scene.tsx",
            r#"
import { Card } from "./Card";
export default function Scene() { return <row><Card /></row>; }
"#,
        );
        project.write(
            "Card.tsx",
            r#"export function Card() { return <box id="card" label="card" />; }"#,
        );
        let files = discover_watched_files(Some(&project.root), &entry);
        assert!(files.iter().any(|path| path.ends_with("scene.tsx")));
        assert!(files.iter().any(|path| path.ends_with("Card.tsx")));
        assert_eq!(files.len(), 2, "unexpected watched files: {files:?}");
    }

    #[test]
    fn debounces_file_changes_and_wakes() {
        let project = TempProject::new("debounce");
        let entry = project.write("scene.tsx", "old");
        let woken = Arc::new(AtomicBool::new(false));
        let flag = woken.clone();
        let waker: Waker = Arc::new(move || flag.store(true, Ordering::Release));
        let watch = FileWatch::start(std::slice::from_ref(&entry), waker);
        fs::write(&entry, "new").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut ready = None;
        while Instant::now() < deadline {
            if let Some(path) = watch.take_ready() {
                ready = Some(path);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(ready.is_some(), "watch should deliver a debounced change");
        assert!(woken.load(Ordering::Acquire), "watch should wake the UI");

        // Reading the file (or our own reload) opens it and must not trigger another change.
        std::thread::sleep(Duration::from_millis(80));
        let _ = fs::read_to_string(&entry).unwrap();
        let quiet_deadline = Instant::now() + Duration::from_millis(180);
        while Instant::now() < quiet_deadline {
            assert!(
                watch.take_ready().is_none(),
                "one write should yield one debounced change and reads must not loop"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn falls_back_to_local_sources_when_a_broken_import_prevents_graph_build() {
        let project = TempProject::new("broken-import");
        let entry = project.write(
            "scene.tsx",
            r#"
import { Card } from "./lib/Card";
export default function Scene() { return <row><Card /></row>; }
"#,
        );
        let card = project.write("lib/Card.tsx", "export function Card( {");
        let files = discover_watched_files(Some(&project.root), &entry);
        assert!(files.iter().any(|path| path.ends_with("scene.tsx")));
        assert!(
            files.iter().any(|path| path.ends_with("lib/Card.tsx")),
            "fallback should watch broken local imports: {files:?}"
        );
        assert!(files.contains(&normalize_path(&card)));
    }

    #[test]
    fn debounce_collects_multiple_changed_paths() {
        let project = TempProject::new("multi");
        let one = project.write("one.tsx", "old");
        let two = project.write("two.tsx", "old");
        let woken = Arc::new(AtomicBool::new(false));
        let flag = woken.clone();
        let waker: Waker = Arc::new(move || flag.store(true, Ordering::Release));
        let watch = FileWatch::start(&[one.clone(), two.clone()], waker);
        fs::write(&one, "new-one").unwrap();
        fs::write(&two, "new-two").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut ready = BTreeSet::new();
        while Instant::now() < deadline && ready.len() < 2 {
            if let Some(path) = watch.take_ready() {
                ready.insert(normalize_path(&path));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(ready.contains(&normalize_path(&one)), "missing {one:?} from {ready:?}");
        assert!(ready.contains(&normalize_path(&two)), "missing {two:?} from {ready:?}");
        assert!(woken.load(Ordering::Acquire));
    }
}
