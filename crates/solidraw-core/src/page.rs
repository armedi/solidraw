//! Page module conventions shared with the TSX loader and CLI.
//!
//! Pages live at `pages/<slug>.tsx` or `pages/<slug>/index.tsx`, optionally
//! labeled with `export const name = "..."`, and ordered by
//! `pages/_meta.ts` (`export default { order: [...] }`). Public page-local `id`
//! props are used for `--element` selection.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

/// Shape of the default export of `pages/_meta.ts`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PagesMeta {
    /// Page slugs in display order. Unknown and duplicate entries are ignored.
    pub order: Option<Vec<String>>,
}

/// A discovered page module.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageEntry {
    /// Slug from the file or folder name.
    pub slug: String,
    /// Value of `export const name`, when present.
    pub name: Option<String>,
    /// Project-relative module path (`pages/foo.tsx` or `pages/foo/index.tsx`).
    pub module_path: String,
}

impl PageEntry {
    /// Display label: `export const name` when present, otherwise the slug.
    pub fn display_name(&self) -> &str {
        self.name.as_deref().unwrap_or(&self.slug)
    }
}

/// Extract a page slug from a project-relative module path.
///
/// Accepts only `pages/<slug>.tsx` (or `.jsx`) and `pages/<slug>/index.tsx`
/// (or `.jsx`). Hidden files, `_meta.ts` and deeper nesting are rejected.
pub fn page_slug(path: &str) -> Option<&str> {
    let path = path.strip_prefix("./").unwrap_or(path);
    let rest = path.strip_prefix("pages/")?;
    if rest.starts_with('.') || rest.contains("/.") {
        return None;
    }
    for extension in [".tsx", ".jsx"] {
        if let Some(stem) = rest.strip_suffix(extension)
            && is_valid_slug(stem)
        {
            return Some(stem);
        }
    }
    for suffix in ["/index.tsx", "/index.jsx"] {
        if let Some(slug) = rest.strip_suffix(suffix)
            && is_valid_slug(slug)
        {
            return Some(slug);
        }
    }
    None
}

fn is_valid_slug(slug: &str) -> bool {
    !(slug == "_meta" || slug.is_empty() || slug.starts_with('.') || slug.contains('/'))
}

/// Case-insensitive natural comparison (`page2` before `page10`).
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let a_lower = a.to_lowercase();
    let b_lower = b.to_lowercase();
    let mut a_chars = a_lower.char_indices().peekable();
    let mut b_chars = b_lower.char_indices().peekable();

    while let (Some(&(a_start, a_char)), Some(&(b_start, b_char))) =
        (a_chars.peek(), b_chars.peek())
    {
        let a_digit = a_char.is_ascii_digit();
        let b_digit = b_char.is_ascii_digit();
        if a_digit && b_digit {
            let mut a_end = a_start;
            while let Some(&(index, ch)) = a_chars.peek() {
                if ch.is_ascii_digit() {
                    a_end = index + ch.len_utf8();
                    a_chars.next();
                } else {
                    break;
                }
            }
            let mut b_end = b_start;
            while let Some(&(index, ch)) = b_chars.peek() {
                if ch.is_ascii_digit() {
                    b_end = index + ch.len_utf8();
                    b_chars.next();
                } else {
                    break;
                }
            }
            let a_num = &a_lower[a_start..a_end];
            let b_num = &b_lower[b_start..b_end];
            let a_trimmed = a_num.trim_start_matches('0');
            let b_trimmed = b_num.trim_start_matches('0');
            let ordering = a_trimmed
                .len()
                .cmp(&b_trimmed.len())
                .then_with(|| a_trimmed.cmp(b_trimmed))
                .then_with(|| a_num.len().cmp(&b_num.len()));
            if ordering != Ordering::Equal {
                return ordering;
            }
        } else {
            if a_char != b_char {
                return a_char.cmp(&b_char);
            }
            a_chars.next();
            b_chars.next();
        }
    }

    a_chars
        .next()
        .map(|(_, ch)| ch)
        .cmp(&b_chars.next().map(|(_, ch)| ch))
        .then_with(|| a_lower.len().cmp(&b_lower.len()))
        .then_with(|| a.cmp(b))
}

/// Order page slugs using `_meta.ts` order first, then natural case-insensitive
/// order. Unknown and duplicate `order` entries are ignored.
pub fn order_slugs(slugs: &[String], meta: &PagesMeta) -> Vec<String> {
    let mut unique_slugs: Vec<&String> = Vec::with_capacity(slugs.len());
    for slug in slugs {
        if !unique_slugs.contains(&slug) {
            unique_slugs.push(slug);
        }
    }
    let mut ordered: Vec<String> = Vec::with_capacity(unique_slugs.len());
    if let Some(order) = &meta.order {
        for wanted in order {
            if ordered.iter().any(|slug| slug == wanted) {
                continue;
            }
            if let Some(found) = unique_slugs.iter().copied().find(|slug| *slug == wanted) {
                ordered.push(found.clone());
            }
        }
    }
    let mut remaining: Vec<String> = unique_slugs
        .iter()
        .copied()
        .filter(|slug| !ordered.iter().any(|ordered_slug| ordered_slug == *slug))
        .map(|slug| (*slug).clone())
        .collect();
    remaining.sort_by(|a, b| natural_cmp(a, b));
    ordered.extend(remaining);
    ordered
}

/// Order page entries by the same rules as [`order_slugs`]. Duplicate slugs
/// keep the first entry in input order.
pub fn order_pages(pages: &[PageEntry], meta: &PagesMeta) -> Vec<PageEntry> {
    let slugs: Vec<String> = pages.iter().map(|page| page.slug.clone()).collect();
    order_slugs(&slugs, meta)
        .into_iter()
        .filter_map(|slug| pages.iter().find(|page| page.slug == slug).cloned())
        .collect()
}
