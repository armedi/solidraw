//! Target, page and element resolution.

use std::{
    collections::BTreeMap,
    fs,
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, anyhow};
use solidraw_core::{PageEntry, PagesMeta, order_pages, page_slug};
use solidraw_tsx::{page_name, pages_meta};

use crate::error::{AppError, AppResult};

/// One discovered or directly supplied scene page.
#[derive(Clone, Debug)]
pub struct Page {
    pub slug: String,
    pub name: Option<String>,
    pub module_path: String,
    pub entry: PathBuf,
}

/// What a command was pointed at.
#[derive(Clone, Debug)]
pub enum Target {
    File { page: Page },
    Project { root: PathBuf, pages: Vec<Page> },
}

impl Target {
    pub fn pages(&self) -> &[Page] {
        match self {
            Target::File { page } => std::slice::from_ref(page),
            Target::Project { pages, .. } => pages,
        }
    }

    pub fn root(&self) -> Option<&Path> {
        match self {
            Target::File { .. } => None,
            Target::Project { root, .. } => Some(root),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ElementSelector {
    pub page_slug: Option<String>,
    pub id: String,
}

pub fn home_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(home));
    }
    if let Some(home) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(home));
    }
    #[allow(deprecated)]
    std::env::home_dir()
}

pub fn scratch_dir() -> AppResult<PathBuf> {
    let home = home_dir().ok_or_else(|| {
        AppError::runtime(anyhow!(
            "cannot locate the home directory for --scratch (HOME is not set)"
        ))
    })?;
    Ok(home.join(".solidraw").join("scratchpad"))
}

pub fn resolve_target(path: Option<&Path>, scratch: bool) -> AppResult<Target> {
    if scratch {
        let root = scratch_dir()?;
        if !root.join("package.json").is_file() {
            return Err(AppError::runtime(anyhow!(
                "scratchpad {} is not initialized; run `solidraw init --scratch`",
                root.display()
            )));
        }
        let root = fs::canonicalize(&root)
            .with_context(|| format!("cannot resolve scratchpad {}", root.display()))?;
        let (root, pages_dir) = locate_project_dir(&root)?;
        let pages = discover_pages(&root, &pages_dir)?;
        return Ok(Target::Project { root, pages });
    }

    let cwd = std::env::current_dir()?;
    match path {
        Some(path) => {
            let absolute = absolute_path(&cwd, path);
            let metadata = fs::metadata(&absolute)
                .with_context(|| format!("path `{}` does not exist", path.display()))?;
            if metadata.is_dir() {
                let root = fs::canonicalize(&absolute)
                    .with_context(|| format!("cannot resolve {}", absolute.display()))?;
                let (root, pages_dir) = locate_project_dir(&root)?;
                let pages = discover_pages(&root, &pages_dir)?;
                Ok(Target::Project { root, pages })
            } else {
                let entry = fs::canonicalize(&absolute)
                    .with_context(|| format!("cannot resolve {}", absolute.display()))?;
                Ok(Target::File {
                    page: single_page(entry)?,
                })
            }
        }
        None => {
            let root = if cwd.join(".solidraw").is_dir() {
                cwd.join(".solidraw")
            } else {
                cwd
            };
            let root = fs::canonicalize(&root)?;
            let (root, pages_dir) = locate_project_dir(&root)?;
            let pages = discover_pages(&root, &pages_dir)?;
            Ok(Target::Project { root, pages })
        }
    }
}

fn absolute_path(cwd: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    }
}

fn locate_project_dir(dir: &Path) -> AppResult<(PathBuf, PathBuf)> {
    let pages = dir.join("pages");
    if pages.is_dir() {
        return Ok((dir.to_path_buf(), pages));
    }
    if dir.file_name().and_then(|name| name.to_str()) == Some("pages") {
        let root = dir
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| dir.to_path_buf());
        let root = fs::canonicalize(&root).unwrap_or(root);
        return Ok((root, dir.to_path_buf()));
    }
    Err(AppError::runtime(anyhow!(
        "no pages/ directory found in {}; pass a project directory or a single .tsx file",
        dir.display()
    )))
}

fn discover_pages(root: &Path, pages_dir: &Path) -> AppResult<Vec<Page>> {
    let mut entries = Vec::new();
    let mut by_slug: BTreeMap<String, String> = BTreeMap::new();

    let mut dir_entries: Vec<_> = fs::read_dir(pages_dir)
        .with_context(|| format!("cannot read {}", pages_dir.display()))?
        .collect::<std::io::Result<Vec<_>>>()?;
    dir_entries.sort_by_key(|entry| entry.file_name());

    for dir_entry in dir_entries {
        let name = dir_entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = dir_entry.path();
        if path.is_file() {
            let module_path = format!("pages/{name}");
            let Some(slug) = page_slug(&module_path).map(str::to_owned) else {
                continue;
            };
            let display_name = read_page_name(&path, &module_path);
            push_page(
                &mut entries,
                &mut by_slug,
                root,
                slug,
                display_name,
                module_path,
            )?;
        } else if path.is_dir() {
            for extension in ["tsx", "jsx"] {
                let candidate = path.join(format!("index.{extension}"));
                if !candidate.is_file() {
                    continue;
                }
                let module_path = format!("pages/{name}/index.{extension}");
                let Some(slug) = page_slug(&module_path).map(str::to_owned) else {
                    continue;
                };
                let display_name = read_page_name(&candidate, &module_path);
                push_page(
                    &mut entries,
                    &mut by_slug,
                    root,
                    slug,
                    display_name,
                    module_path,
                )?;
            }
        }
    }

    let meta_path = pages_dir.join("_meta.ts");
    let meta = if meta_path.is_file() {
        match fs::read_to_string(&meta_path) {
            Ok(source) => match pages_meta(&source, "pages/_meta.ts") {
                Ok(Some(meta)) => meta,
                Ok(None) => {
                    eprintln!(
                        "solidraw: warning: pages/_meta.ts order is not a static string array; using natural page order"
                    );
                    PagesMeta::default()
                }
                Err(error) => {
                    eprintln!(
                        "solidraw: warning: could not parse pages/_meta.ts ({error}); using natural page order"
                    );
                    PagesMeta::default()
                }
            },
            Err(error) => {
                eprintln!(
                    "solidraw: warning: could not read pages/_meta.ts ({error}); using natural page order"
                );
                PagesMeta::default()
            }
        }
    } else {
        PagesMeta::default()
    };

    let ordered = order_pages(&entries, &meta);
    Ok(ordered
        .into_iter()
        .map(|entry| Page {
            entry: root.join(path_from_posix(&entry.module_path)),
            slug: entry.slug,
            name: entry.name,
            module_path: entry.module_path,
        })
        .collect())
}

fn push_page(
    entries: &mut Vec<PageEntry>,
    by_slug: &mut BTreeMap<String, String>,
    root: &Path,
    slug: String,
    name: Option<String>,
    module_path: String,
) -> AppResult<()> {
    if let Some(existing) = by_slug.insert(slug.clone(), module_path.clone()) {
        return Err(AppError::runtime(anyhow!(
            "duplicate page slug `{slug}`: `{}` and `{module_path}` both map to it",
            existing
        )));
    }
    // Keep the path relative metadata as a normalized posix path.
    let _ = root;
    entries.push(PageEntry {
        slug,
        name,
        module_path,
    });
    Ok(())
}

fn read_page_name(path: &Path, module_path: &str) -> Option<String> {
    let source = fs::read_to_string(path).ok()?;
    page_name(&source, module_path)
        .ok()
        .flatten()
        .filter(|name| !name.is_empty())
}

fn single_page(entry: PathBuf) -> AppResult<Page> {
    let module_path = relative_page_path(&entry).unwrap_or_else(|| {
        entry
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "scene.tsx".to_owned())
    });
    let slug = page_slug(&module_path)
        .map(str::to_owned)
        .or_else(|| {
            entry
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "scene".to_owned());
    let name = read_page_name(&entry, &module_path);
    Ok(Page {
        slug,
        name,
        module_path,
        entry,
    })
}

fn relative_page_path(path: &Path) -> Option<String> {
    let components: Vec<Component<'_>> = path.components().collect();
    let pages_index = components
        .iter()
        .rposition(|component| matches!(component, Component::Normal(part) if *part == "pages"))?;
    let parts: Vec<String> = components[pages_index..]
        .iter()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect();
    let candidate = parts.join("/");
    if page_slug(&candidate).is_some() {
        Some(candidate)
    } else {
        None
    }
}

fn path_from_posix(path: &str) -> PathBuf {
    path.split('/').collect()
}

pub fn resolve_page<'a>(target: &'a Target, selector: Option<&str>) -> AppResult<&'a Page> {
    let pages = target.pages();
    if pages.is_empty() {
        return Err(AppError::runtime(anyhow!(
            "no pages found; add pages/<slug>.tsx or pass a single .tsx file"
        )));
    }
    let Some(raw) = selector else {
        return Ok(&pages[0]);
    };
    if let Some(page) = pages.iter().find(|page| page.slug == raw) {
        return Ok(page);
    }
    let name_matches: Vec<&Page> = pages
        .iter()
        .filter(|page| page.name.as_deref() == Some(raw))
        .collect();
    if name_matches.len() > 1 {
        let slugs: Vec<&str> = name_matches.iter().map(|page| page.slug.as_str()).collect();
        return Err(AppError::usage(format!(
            "page name `{raw}` is shared by several pages: {}",
            slugs.join(", ")
        )));
    }
    if let Some(page) = name_matches.first() {
        return Ok(page);
    }
    if raw.chars().all(|ch| ch.is_ascii_digit())
        && let Ok(index) = raw.parse::<usize>()
        && let Some(page) = pages.get(index)
    {
        return Ok(page);
    }
    let available: Vec<&str> = pages.iter().map(|page| page.slug.as_str()).collect();
    Err(AppError::usage(format!(
        "page `{raw}` not found; available pages: {}",
        available.join(", ")
    )))
}

pub fn parse_element_selector(raw: &str) -> AppResult<ElementSelector> {
    if raw.is_empty() {
        return Err(AppError::usage("element selector is empty"));
    }
    if let Some((page_slug, id)) = raw.split_once('#') {
        if page_slug.is_empty() {
            return Err(AppError::usage(format!(
                "invalid element selector `{raw}`: the page slug before `#` is empty"
            )));
        }
        if id.is_empty() {
            return Err(AppError::usage(format!(
                "invalid element selector `{raw}`: the element id after `#` is empty"
            )));
        }
        if id == "*" {
            return Err(AppError::usage(
                "wildcard element selection (`<slug>#*`) is not supported; select one element id",
            ));
        }
        Ok(ElementSelector {
            page_slug: Some(page_slug.to_owned()),
            id: id.to_owned(),
        })
    } else {
        if raw == "*" {
            return Err(AppError::usage(
                "wildcard element selection (`*`) is not supported; select one element id",
            ));
        }
        Ok(ElementSelector {
            page_slug: None,
            id: raw.to_owned(),
        })
    }
}

pub fn resolve_export_selection<'a>(
    target: &'a Target,
    page_selector: Option<&str>,
    element_selector: Option<&str>,
) -> AppResult<(&'a Page, Option<String>)> {
    let Some(element_raw) = element_selector else {
        let page = resolve_page(target, page_selector)?;
        return Ok((page, None));
    };
    let element = parse_element_selector(element_raw)?;
    if let Some(qualified) = element.page_slug.as_deref() {
        let page = target
            .pages()
            .iter()
            .find(|page| page.slug == qualified)
            .ok_or_else(|| {
                let available: Vec<&str> = target
                    .pages()
                    .iter()
                    .map(|page| page.slug.as_str())
                    .collect();
                AppError::usage(format!(
                    "unknown page slug `{qualified}` in element selector `{element_raw}`; available pages: {}",
                    available.join(", ")
                ))
            })?;
        if let Some(selected) = page_selector {
            let explicit = resolve_page(target, Some(selected))?;
            if explicit.slug != page.slug {
                return Err(AppError::usage(format!(
                    "--page `{selected}` conflicts with element selector page `{}`",
                    page.slug
                )));
            }
        }
        Ok((page, Some(element.id)))
    } else {
        let page = resolve_page(target, page_selector)?;
        Ok((page, Some(element.id)))
    }
}
