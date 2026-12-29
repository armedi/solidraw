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

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rune::Waker;
use solidraw_tsx::{GraphOptions, prepare_module_graph};

pub const DEBOUNCE_MS: u64 = 20;

/// Shared debounce and wake state between watcher callbacks and the UI poll.
pub struct ReloadSignals {
    seq: AtomicU64,
    last_event: Mutex<Instant>,
    pending_path: Mutex<Option<PathBuf>>,
    ready_path: Mutex<Option<PathBuf>>,
    scheduled: AtomicBool,
    waker: Waker,
}

impl ReloadSignals {
    fn new(waker: Waker) -> Self {
        Self {
            seq: AtomicU64::new(0),
            last_event: Mutex::new(Instant::now()),
            pending_path: Mutex::new(None),
            ready_path: Mutex::new(None),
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
        *self
            .pending_path
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(path);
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
                let path = signals
                    .pending_path
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .clone();
                *signals
                    .ready_path
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = path;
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

    /// Take the debounced path once quiet, if any.
    pub fn take_ready(&self) -> Option<PathBuf> {
        self.ready_path
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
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
            for path in &event.paths {
                let normalized = normalize_path(path);
                let matched = {
                    let watched = callback_watched
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    watched.contains(path)
                        || watched.contains(&normalized)
                        || watched.iter().any(|known| {
                            known.file_name() == path.file_name()
                                && known.parent() == normalized.parent()
                        })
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
    if let Ok(graph) = prepare_module_graph(&entry, &GraphOptions::new(root)) {
        for module in graph.modules.values() {
            if let Some(path) = &module.path {
                let path = normalize_path(path);
                if !is_in_node_modules(&path) {
                    files.insert(path);
                }
            }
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
        let watch = FileWatch::start(&[entry.clone()], waker);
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
    }
}
