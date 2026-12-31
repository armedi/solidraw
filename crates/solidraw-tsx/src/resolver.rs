//! `oxc_resolver` configuration for SoliDraw projects.

use std::path::{Component, Path, PathBuf};

use oxc_resolver::{ModuleType, ResolveError, ResolveOptions, Resolver, TsconfigDiscovery};

use crate::error::TsxError;

/// High-level module kind used by the prepared module graph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModuleKind {
    /// ECMAScript module (or TS/TSX source transformed into ESM).
    Esm,
    /// CommonJS module wrapped as an ESM facade by the graph builder.
    CommonJs,
    /// JSON module exported as a default value.
    Json,
    /// Virtual module supplied by the host (such as the runtime).
    Virtual,
}

/// A resolved module on disk.
#[derive(Clone, Debug)]
pub struct ResolvedModule {
    /// Canonical path to the resolved file.
    pub path: PathBuf,
    /// Own package name from the nearest `package.json`, when present.
    pub package: Option<String>,
    /// Preliminary module kind inferred from the extension/resolver metadata.
    pub kind: ModuleKind,
}

/// Project-aware module resolver backed by `oxc_resolver`.
pub struct ModuleResolver {
    project_root: PathBuf,
    project: Resolver,
    package: Resolver,
    builtin: Resolver,
}

impl ModuleResolver {
    /// Create a resolver rooted at a project directory.
    ///
    /// Conditions are `browser`, `import`, `module`, `default` — explicitly
    /// excluding `node` so packages such as `solid-js@2` resolve their client
    /// build, not their server build.
    pub fn new(project_root: &Path) -> Result<Self, TsxError> {
        let root = std::fs::canonicalize(project_root).map_err(|source| TsxError::Io {
            path: project_root.display().to_string(),
            source,
        })?;
        let project = Resolver::new(project_options());
        let package = Resolver::new(package_options());
        let builtin = Resolver::new(builtin_options());
        Ok(Self {
            project_root: root,
            project,
            package,
            builtin,
        })
    }

    /// Canonical project root.
    pub fn project_root(&self) -> &Path {
        &self.project_root
    }

    /// Resolve a specifier imported from `importer`.
    pub fn resolve(&self, importer: &Path, specifier: &str) -> Result<ResolvedModule, TsxError> {
        let importer_abs = self.absolutize(importer);
        let importer_canon = std::fs::canonicalize(&importer_abs).unwrap_or(importer_abs);
        let resolver = if is_in_node_modules(&importer_canon) {
            &self.package
        } else {
            &self.project
        };

        match resolver.resolve_file(&importer_canon, specifier) {
            Ok(resolution) => {
                let path = std::fs::canonicalize(resolution.path())
                    .unwrap_or_else(|_| resolution.path().to_path_buf());
                let package = resolution
                    .package_json()
                    .and_then(|pkg| pkg.name())
                    .map(str::to_owned);
                let kind = infer_kind(&path, resolution.module_type());
                Ok(ResolvedModule {
                    path,
                    package,
                    kind,
                })
            }
            Err(error) => {
                // Retry with builtin detection only after normal resolution
                // fails, so an npm package named like a builtin still wins.
                if matches!(
                    self.builtin.resolve_file(&importer_canon, specifier),
                    Err(ResolveError::Builtin { .. })
                ) {
                    return Err(TsxError::NodeBuiltin {
                        specifier: specifier.to_owned(),
                        importer: self.display_path(&importer_canon),
                    });
                }
                if let ResolveError::Builtin { .. } = error {
                    return Err(TsxError::NodeBuiltin {
                        specifier: specifier.to_owned(),
                        importer: self.display_path(&importer_canon),
                    });
                }
                Err(TsxError::Resolve {
                    specifier: specifier.to_owned(),
                    importer: self.display_path(&importer_canon),
                    message: error.to_string(),
                })
            }
        }
    }

    /// Resolve a specifier using an importing file path.
    pub fn resolve_file(
        &self,
        importer: &Path,
        specifier: &str,
    ) -> Result<ResolvedModule, TsxError> {
        self.resolve(importer, specifier)
    }

    fn absolutize(&self, path: &Path) -> PathBuf {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.project_root.join(path)
        }
    }

    fn display_path(&self, path: &Path) -> String {
        relative_posix(&self.project_root, path).unwrap_or_else(|| path.display().to_string())
    }
}

fn conditions() -> Vec<String> {
    ["browser", "import", "module", "default"]
        .into_iter()
        .map(str::to_owned)
        .collect()
}

fn common_options() -> ResolveOptions {
    ResolveOptions {
        condition_names: conditions(),
        main_fields: vec!["module".to_owned(), "main".to_owned()],
        tsconfig: Some(TsconfigDiscovery::Auto),
        module_type: true,
        node_path: false,
        symlinks: true,
        allow_package_exports_in_directory_resolve: true,
        ..ResolveOptions::default()
    }
}

fn project_options() -> ResolveOptions {
    ResolveOptions {
        extensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".json"]
            .into_iter()
            .map(str::to_owned)
            .collect(),
        extension_alias: vec![
            (
                ".js".to_owned(),
                vec![".ts".to_owned(), ".tsx".to_owned(), ".js".to_owned()],
            ),
            (
                ".jsx".to_owned(),
                vec![".tsx".to_owned(), ".jsx".to_owned()],
            ),
            (
                ".mjs".to_owned(),
                vec![".mts".to_owned(), ".mjs".to_owned()],
            ),
            (
                ".cjs".to_owned(),
                vec![".cts".to_owned(), ".cjs".to_owned()],
            ),
        ],
        ..common_options()
    }
}

fn package_options() -> ResolveOptions {
    let mut options = common_options();
    options.extensions = [".jsx", ".js", ".mjs", ".cjs", ".json"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    options.tsconfig = None;
    options
}

fn builtin_options() -> ResolveOptions {
    let mut options = common_options();
    options.builtin_modules = true;
    options
}

fn infer_kind(path: &Path, module_type: Option<ModuleType>) -> ModuleKind {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
    {
        "json" => ModuleKind::Json,
        "cjs" | "cts" => ModuleKind::CommonJs,
        "tsx" | "ts" | "mts" | "jsx" | "mjs" => ModuleKind::Esm,
        "js" => match module_type {
            Some(ModuleType::CommonJs) => ModuleKind::CommonJs,
            _ => ModuleKind::Esm,
        },
        _ => match module_type {
            Some(ModuleType::Json) => ModuleKind::Json,
            Some(ModuleType::CommonJs) => ModuleKind::CommonJs,
            _ => ModuleKind::Esm,
        },
    }
}

pub(crate) fn is_in_node_modules(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::Normal(part) if part == "node_modules"))
}

/// Render `path` relative to `root` with `/` separators, including `..` for
/// files outside the root. Returns `None` when no relative path exists.
pub(crate) fn relative_posix(root: &Path, path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    if let Ok(relative) = path.strip_prefix(root) {
        for component in relative.components() {
            match component {
                Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
                Component::ParentDir => parts.push("..".to_owned()),
                Component::CurDir => {}
                Component::RootDir | Component::Prefix(_) => return None,
            }
        }
        return Some(parts.join("/"));
    }
    let root_components: Vec<_> = root.components().collect();
    let path_components: Vec<_> = path.components().collect();
    let mut common = 0;
    while common < root_components.len()
        && common < path_components.len()
        && root_components[common] == path_components[common]
    {
        common += 1;
    }
    for component in &root_components[common..] {
        match component {
            Component::Normal(_) => parts.push("..".to_owned()),
            Component::RootDir | Component::Prefix(_) => return None,
            _ => {}
        }
    }
    for component in &path_components[common..] {
        match component {
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            Component::ParentDir => parts.push("..".to_owned()),
            Component::RootDir | Component::Prefix(_) => return None,
            Component::CurDir => {}
        }
    }
    Some(parts.join("/"))
}
