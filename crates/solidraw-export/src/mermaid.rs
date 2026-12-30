//! Pure-Rust Mermaid / Pele SVG CSS cascade inliner and semantic hit indexer.
//!
//! Mermaid diagrams produced by Pele rely on browser CSS features that
//! `usvg`/`resvg` do not evaluate: CSS custom properties (`var(--pele-*)`),
//! inherited colour schemes, and modern selectors. This module computes the
//! cascade in Rust and bakes the resulting presentation attributes onto the
//! SVG elements so the same document rasterizes identically in light and dark
//! themes without a browser or JavaScript runtime.
//!
//! It also correlates Pele's semantic classes (`pele-node`, `pele-cluster`,
//! `pele-edge`, `pele-note`) with their transformed `usvg` geometry to expose
//! SVG-space hit boxes for the Rune viewer.

use std::collections::{HashMap, HashSet};

use solidraw_core::{Rect, Theme};

use crate::ExportError;

/// Semantic Pele sub-element kind indexed by [`extract_mermaid_parts`].
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum MermaidPartKind {
    Node,
    Cluster,
    Edge,
    Note,
}

/// One semantic Pele sub-element and its SVG-space bounding box.
#[derive(Clone, Debug, PartialEq)]
pub struct MermaidPart {
    pub kind: MermaidPartKind,
    pub id: String,
    pub label: Option<String>,
    pub rect: Rect,
}

/// Inline Pele's theme variables and all CSS into explicit presentation
/// attributes on an SVG document.
///
/// `author_css` is applied after any `<style>` blocks already embedded in the
/// SVG. All `<style>` elements and `style` attributes are consumed and removed
/// from the returned document.
pub fn inline_mermaid_svg(
    svg: &str,
    theme: Theme,
    author_css: &str,
) -> Result<String, ExportError> {
    inline(svg, theme, author_css)
}

/// Alias for [`inline_mermaid_svg`] using the CSS-oriented name.
pub fn inline_mermaid_css(
    svg: &str,
    theme: Theme,
    author_css: &str,
) -> Result<String, ExportError> {
    inline(svg, theme, author_css)
}

/// Extract semantic Pele sub-element hit boxes from an inlined SVG.
///
/// Bounds are in the SVG's own user-space coordinates (`0..width`, `0..height`)
/// and include all ancestor and element transforms. Parts are ordered
/// leaf-first (deepest DOM elements first) so a hit test that returns the first
/// containing rectangle prefers a node over its enclosing cluster.
pub fn extract_mermaid_parts(inlined_svg: &str) -> Vec<MermaidPart> {
    extract_parts(inlined_svg).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// SVG DOM arena
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
enum DomKind {
    Document,
    Element,
    Text,
    Comment,
    ProcessingInstruction(String),
}

#[derive(Clone, Debug)]
struct DomNode {
    kind: DomKind,
    tag: String,
    attrs: Vec<(String, String)>,
    children: Vec<usize>,
    parent: Option<usize>,
    text: String,
    depth: usize,
    removed: bool,
}

impl DomNode {
    fn is_element(&self) -> bool {
        self.kind == DomKind::Element
    }

    fn local_tag(&self) -> &str {
        self.tag.rsplit(':').next().unwrap_or(&self.tag)
    }

    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn attr_ci(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn set_attr(&mut self, name: &str, value: String) {
        if let Some((_, current)) = self
            .attrs
            .iter_mut()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
        {
            *current = value;
        } else {
            self.attrs.push((name.to_owned(), value));
        }
    }

    fn remove_attr(&mut self, name: &str) {
        self.attrs
            .retain(|(key, _)| !key.eq_ignore_ascii_case(name));
    }

    fn classes(&self) -> impl Iterator<Item = &str> {
        self.attr("class")
            .into_iter()
            .flat_map(|value| value.split_whitespace())
    }

    fn has_class(&self, class: &str) -> bool {
        self.classes().any(|candidate| candidate == class)
    }
}

#[derive(Clone, Debug, Default)]
struct Dom {
    nodes: Vec<DomNode>,
    root_element: Option<usize>,
}

impl Dom {
    fn element_parent(&self, index: usize) -> Option<usize> {
        let mut current = self.nodes.get(index)?.parent;
        while let Some(parent) = current {
            let node = &self.nodes[parent];
            if node.is_element() {
                return Some(parent);
            }
            current = node.parent;
        }
        None
    }

    fn prev_element_sibling(&self, index: usize) -> Option<usize> {
        let node = self.nodes.get(index)?;
        let parent = node.parent?;
        let siblings = &self.nodes[parent].children;
        let position = siblings.iter().position(|child| *child == index)?;
        siblings[..position]
            .iter()
            .rev()
            .copied()
            .find(|child| self.nodes[*child].is_element())
    }

    fn element_position(&self, index: usize) -> Option<(usize, usize)> {
        let node = self.nodes.get(index)?;
        let parent = node.parent?;
        let mut total = 0usize;
        let mut current_position = None;
        for child in &self.nodes[parent].children {
            if self.nodes[*child].is_element() {
                total += 1;
                if *child == index {
                    current_position = Some(total);
                }
            }
        }
        current_position.map(|position| (position, total))
    }

    fn is_root(&self, index: usize) -> bool {
        self.root_element == Some(index)
    }
}

fn parse_dom(xml: &str) -> Result<Dom, String> {
    let document = roxmltree::Document::parse(xml).map_err(|error| error.to_string())?;
    let mut dom = Dom::default();
    let root = build_dom_node(&document.root(), xml, None, 0, &mut dom)?;
    let mut current = Some(root);
    while let Some(index) = current {
        if dom.nodes[index].is_element() {
            dom.root_element = Some(index);
            break;
        }
        current = dom.nodes[index].children.first().copied();
    }
    if dom.root_element.is_none() {
        dom.root_element = dom.nodes.iter().position(|node| node.is_element());
    }
    Ok(dom)
}

fn build_dom_node(
    node: &roxmltree::Node<'_, '_>,
    xml: &str,
    parent: Option<usize>,
    depth: usize,
    dom: &mut Dom,
) -> Result<usize, String> {
    let kind = if node.is_element() {
        DomKind::Element
    } else if node.is_text() {
        DomKind::Text
    } else if node.is_comment() {
        DomKind::Comment
    } else if node.is_pi() {
        let target = node.pi().map(|pi| pi.target.to_owned()).unwrap_or_default();
        DomKind::ProcessingInstruction(target)
    } else {
        DomKind::Document
    };

    let tag = if node.is_element() {
        raw_element_tag(xml, node)
    } else {
        String::new()
    };

    let mut attrs = Vec::new();
    if node.is_element() {
        for attr in node.attributes() {
            let name = xml
                .get(attr.range_qname())
                .unwrap_or(attr.name())
                .to_owned();
            attrs.push((name, attr.value().to_owned()));
        }
        // roxmltree does not expose `xmlns` declarations through
        // `attributes()`. Re-emit the declarations owned by this element so
        // prefixes remain valid in the serialized SVG.
        let parent_namespaces: Vec<(Option<String>, String)> = node
            .parent_element()
            .map(|element| {
                element
                    .namespaces()
                    .map(|ns| (ns.name().map(str::to_owned), ns.uri().to_owned()))
                    .collect()
            })
            .unwrap_or_default();
        for ns in node.namespaces() {
            let key = (ns.name().map(str::to_owned), ns.uri().to_owned());
            if parent_namespaces.iter().any(|parent_ns| parent_ns == &key) {
                continue;
            }
            let attr_name = match ns.name() {
                Some(prefix) => format!("xmlns:{prefix}"),
                None => "xmlns".to_owned(),
            };
            attrs.push((attr_name, ns.uri().to_owned()));
        }
    }

    let text = if node.is_text() || node.is_comment() {
        node.text().unwrap_or("").to_owned()
    } else if node.is_pi() {
        node.pi()
            .map(|pi| pi.value.unwrap_or("").to_owned())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let index = dom.nodes.len();
    let node_depth = if node.is_element() { depth + 1 } else { depth };
    dom.nodes.push(DomNode {
        kind,
        tag,
        attrs,
        children: Vec::new(),
        parent,
        text,
        depth: node_depth,
        removed: false,
    });

    let mut children = Vec::new();
    for child in node.children() {
        let child_depth = if node.is_element() { depth + 1 } else { depth };
        children.push(build_dom_node(&child, xml, Some(index), child_depth, dom)?);
    }
    dom.nodes[index].children = children;
    Ok(index)
}

fn raw_element_tag(xml: &str, node: &roxmltree::Node<'_, '_>) -> String {
    let range = node.range();
    let raw = xml.get(range).unwrap_or("");
    let rest = raw.strip_prefix('<').unwrap_or(raw);
    rest.chars()
        .take_while(|ch| !ch.is_whitespace() && *ch != '>' && *ch != '/')
        .collect()
}

fn serialize_dom(dom: &Dom) -> String {
    let mut out = String::new();
    if let Some(root) = dom
        .nodes
        .iter()
        .position(|node| node.kind == DomKind::Document)
    {
        for child in &dom.nodes[root].children {
            write_dom_node(&mut out, dom, *child);
        }
    } else if let Some(root) = dom.root_element {
        write_dom_node(&mut out, dom, root);
    }
    out
}

fn write_dom_node(out: &mut String, dom: &Dom, index: usize) {
    let node = &dom.nodes[index];
    if node.removed {
        return;
    }
    match &node.kind {
        DomKind::Document => {
            for child in &node.children {
                write_dom_node(out, dom, *child);
            }
        }
        DomKind::Element => {
            out.push('<');
            out.push_str(&node.tag);
            for (name, value) in &node.attrs {
                out.push(' ');
                out.push_str(name);
                out.push_str("=\"");
                escape_xml_attr(value, out);
                out.push('"');
            }
            if node.children.is_empty() {
                out.push_str("/>");
            } else {
                out.push('>');
                for child in &node.children {
                    write_dom_node(out, dom, *child);
                }
                out.push_str("</");
                out.push_str(&node.tag);
                out.push('>');
            }
        }
        DomKind::Text => escape_xml_text(&node.text, out),
        DomKind::Comment => {
            out.push_str("<!--");
            out.push_str(&node.text);
            out.push_str("-->");
        }
        DomKind::ProcessingInstruction(target) => {
            out.push_str("<?");
            out.push_str(target);
            if !node.text.is_empty() {
                out.push(' ');
                out.push_str(&node.text);
            }
            out.push_str("?>");
        }
    }
}

fn escape_xml_attr(value: &str, out: &mut String) {
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn escape_xml_text(value: &str, out: &mut String) {
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
}

// ---------------------------------------------------------------------------
// CSS sanitization and scanning
// ---------------------------------------------------------------------------

const GLOBAL_AT_RULES: &[&str] = &[
    "keyframes",
    "-webkit-keyframes",
    "-moz-keyframes",
    "-o-keyframes",
    "property",
    "font-face",
    "counter-style",
    "font-feature-values",
    "font-palette-values",
    "color-profile",
    "position-try",
    "view-transition",
];

fn is_css_whitespace(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0c')
}

fn is_css_ident_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch as u32 > 0x7f
}

fn is_hex_digit(ch: char) -> bool {
    ch.is_ascii_hexdigit()
}

fn read_css_name(chars: &[char], start: usize) -> (String, usize) {
    let mut name = String::new();
    let mut i = start;
    while i < chars.len() {
        let ch = chars[i];
        if is_css_ident_char(ch) {
            name.push(ch);
            i += 1;
            continue;
        }
        if ch != '\\' {
            break;
        }
        let mut j = i + 1;
        if j < chars.len() && is_hex_digit(chars[j]) {
            let mut hex = String::new();
            while hex.len() < 6 && j < chars.len() && is_hex_digit(chars[j]) {
                hex.push(chars[j]);
                j += 1;
            }
            if j < chars.len() && is_css_whitespace(chars[j]) {
                j += 1;
            }
            let code = u32::from_str_radix(&hex, 16).unwrap_or(0xfffd);
            if code == 0 || code > 0x10ffff {
                name.push('\u{fffd}');
            } else if let Some(decoded) = char::from_u32(code) {
                name.push(decoded);
            } else {
                name.push('\u{fffd}');
            }
        } else if j < chars.len() && chars[j] != '\n' && chars[j] != '\r' && chars[j] != '\x0c' {
            name.push(chars[j]);
            j += 1;
        } else {
            break;
        }
        i = j;
    }
    (name, i)
}

fn normalize_css_newlines(input: &str) -> Vec<char> {
    let mut out = Vec::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\x0c' => out.push('\n'),
            other => out.push(other),
        }
    }
    out
}

/// Balance braces, terminate dangling strings/comments/URLs, neutralize stray
/// closing braces, and strip document-global at-rules. The result is always
/// safe to scan by the rule parser.
fn sanitize_css(input: &str) -> String {
    let css = normalize_css_newlines(input);
    let mut out = String::new();
    let mut depth = 0usize;
    #[derive(Copy, Clone, PartialEq)]
    enum State {
        Code,
        Single,
        Double,
        Comment,
        Url,
    }
    let mut state = State::Code;
    let mut skipping = false;
    let mut skip_depth = 0usize;
    let mut i = 0usize;

    while i < css.len() {
        let ch = css[i];
        let next = css.get(i + 1).copied();
        let emit = |out: &mut String, value: char| {
            if !skipping {
                out.push(value);
            }
        };

        match state {
            State::Comment => {
                if ch == '*' && next == Some('/') {
                    i += 2;
                    state = State::Code;
                    if !skipping {
                        out.push(' ');
                    }
                } else {
                    i += 1;
                }
                continue;
            }
            State::Single | State::Double => {
                let quote = if state == State::Single { '\'' } else { '"' };
                if ch == '\\' {
                    if let Some(next_ch) = next {
                        emit(&mut out, ch);
                        emit(&mut out, next_ch);
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                emit(&mut out, ch);
                if ch == quote || ch == '\n' {
                    state = State::Code;
                }
                i += 1;
                continue;
            }
            State::Url => {
                if ch == '\\' {
                    if let Some(next_ch) = next {
                        emit(&mut out, ch);
                        emit(&mut out, next_ch);
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                emit(&mut out, ch);
                if ch == ')' {
                    state = State::Code;
                }
                i += 1;
                continue;
            }
            State::Code => {}
        }

        if ch == '/' && next == Some('*') {
            i += 2;
            state = State::Comment;
            continue;
        }
        if ch == '"' || ch == '\'' {
            emit(&mut out, ch);
            state = if ch == '"' {
                State::Double
            } else {
                State::Single
            };
            i += 1;
            continue;
        }

        let prev = i.checked_sub(1).and_then(|idx| css.get(idx)).copied();
        let can_start_url = !prev
            .is_some_and(|prev_ch| is_css_ident_char(prev_ch) || prev_ch == '#' || prev_ch == '@');
        if can_start_url && matches!(ch, 'u' | 'U' | '\\') {
            let (name, end) = read_css_name(&css, i);
            if name.eq_ignore_ascii_case("url") && css.get(end) == Some(&'(') {
                for ch in &css[i..=end] {
                    emit(&mut out, *ch);
                }
                i = end + 1;
                let mut after = i;
                while after < css.len() && is_css_whitespace(css[after]) {
                    after += 1;
                }
                let next_non_space = css.get(after).copied();
                if next_non_space != Some('\'')
                    && next_non_space != Some('"')
                    && next_non_space != Some(')')
                {
                    state = State::Url;
                }
                continue;
            }
        }

        if ch == '\\' {
            if let Some(next_ch) = next {
                emit(&mut out, ch);
                emit(&mut out, next_ch);
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        if skipping {
            if ch == ';' && skip_depth == 0 {
                skipping = false;
                out.push(' ');
            } else if ch == '{' {
                skip_depth += 1;
            } else if ch == '}' {
                if skip_depth == 0 {
                    skipping = false;
                    out.push(' ');
                } else {
                    skip_depth -= 1;
                    if skip_depth == 0 {
                        skipping = false;
                        out.push(' ');
                    }
                }
            }
            i += 1;
            continue;
        }

        if ch == '@' {
            let (name, end) = read_css_name(&css, i + 1);
            if GLOBAL_AT_RULES
                .iter()
                .any(|global| global.eq_ignore_ascii_case(&name))
            {
                out.push(' ');
                skipping = true;
                skip_depth = 0;
                i = end;
                continue;
            }
        }

        if ch == '{' {
            depth += 1;
            out.push(ch);
        } else if ch == '}' {
            if depth > 0 {
                depth -= 1;
                out.push(ch);
            } else {
                out.push(' ');
            }
        } else {
            out.push(ch);
        }
        i += 1;
    }

    if !skipping {
        match state {
            State::Single => out.push('\''),
            State::Double => out.push('"'),
            State::Comment => out.push_str("*/"),
            State::Url => out.push(')'),
            State::Code => {}
        }
        for _ in 0..depth {
            out.push('}');
        }
    }
    out
}

#[derive(Copy, Clone, PartialEq, Eq)]
enum ScanState {
    Code,
    Single,
    Double,
    Url,
}

/// If `chars[i..]` begins an unquoted `url(...)` token, return
/// `(index_after_open_paren, is_unquoted)`. Quoted URLs stay in code state.
fn url_token_start(chars: &[char], i: usize) -> Option<(usize, bool)> {
    let ch = *chars.get(i)?;
    if !matches!(ch, 'u' | 'U' | '\\') {
        return None;
    }
    if i > 0 {
        let prev = chars[i - 1];
        if is_css_ident_char(prev) || prev == '#' || prev == '@' {
            return None;
        }
    }
    let (name, end) = read_css_name(chars, i);
    if !name.eq_ignore_ascii_case("url") || chars.get(end).copied() != Some('(') {
        return None;
    }
    let after_open = end + 1;
    let mut after = after_open;
    while after < chars.len() && is_css_whitespace(chars[after]) {
        after += 1;
    }
    let next_non_space = chars.get(after).copied();
    let unquoted =
        next_non_space != Some('\'') && next_non_space != Some('"') && next_non_space != Some(')');
    Some((after_open, unquoted))
}

fn find_block_end(chars: &[char], open: usize, end: usize) -> usize {
    let mut depth = 1usize;
    let mut state = ScanState::Code;
    let mut i = open + 1;
    while i < end {
        let ch = chars[i];
        match state {
            ScanState::Code => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == '"' {
                    state = ScanState::Double;
                    i += 1;
                    continue;
                }
                if ch == '\'' {
                    state = ScanState::Single;
                    i += 1;
                    continue;
                }
                if let Some((after_open, unquoted)) = url_token_start(chars, i) {
                    i = after_open;
                    if unquoted {
                        state = ScanState::Url;
                    }
                    continue;
                }
                if ch == '{' {
                    depth += 1;
                } else if ch == '}' {
                    depth -= 1;
                    if depth == 0 {
                        return i;
                    }
                }
                i += 1;
            }
            ScanState::Single | ScanState::Double => {
                let quote = if state == ScanState::Single {
                    '\''
                } else {
                    '"'
                };
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == quote || ch == '\n' {
                    state = ScanState::Code;
                }
                i += 1;
            }
            ScanState::Url => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == ')' {
                    state = ScanState::Code;
                }
                i += 1;
            }
        }
    }
    end
}

struct DelimiterHit {
    pos: usize,
    ch: Option<char>,
}

fn scan_top_level(chars: &[char], start: usize, end: usize, stops: &[char]) -> DelimiterHit {
    let mut state = ScanState::Code;
    let mut paren = 0usize;
    let mut bracket = 0usize;
    let mut i = start;
    while i < end {
        let ch = chars[i];
        match state {
            ScanState::Code => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == '"' {
                    state = ScanState::Double;
                    i += 1;
                    continue;
                }
                if ch == '\'' {
                    state = ScanState::Single;
                    i += 1;
                    continue;
                }
                if let Some((after_open, unquoted)) = url_token_start(chars, i) {
                    i = after_open;
                    if unquoted {
                        state = ScanState::Url;
                    }
                    continue;
                }
                match ch {
                    '(' => paren += 1,
                    ')' => paren = paren.saturating_sub(1),
                    '[' => bracket += 1,
                    ']' => bracket = bracket.saturating_sub(1),
                    _ => {}
                }
                if paren == 0 && bracket == 0 && stops.contains(&ch) {
                    return DelimiterHit {
                        pos: i,
                        ch: Some(ch),
                    };
                }
                i += 1;
            }
            ScanState::Single | ScanState::Double => {
                let quote = if state == ScanState::Single {
                    '\''
                } else {
                    '"'
                };
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == quote || ch == '\n' {
                    state = ScanState::Code;
                }
                i += 1;
            }
            ScanState::Url => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == ')' {
                    state = ScanState::Code;
                }
                i += 1;
            }
        }
    }
    DelimiterHit { pos: end, ch: None }
}

// ---------------------------------------------------------------------------
// CSS rule and declaration parsing
// ---------------------------------------------------------------------------

const PRESENTATION_PROPS: &[&str] = &[
    "fill",
    "stroke",
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "color",
    "font-size",
    "font-weight",
    "font-family",
    "font-style",
    "text-anchor",
    "dominant-baseline",
    "letter-spacing",
    "display",
    "visibility",
    "rx",
    "ry",
    "stop-color",
    "stop-opacity",
    "fill-rule",
    "clip-rule",
    "text-decoration",
    "word-spacing",
    "font-variant",
    "alignment-baseline",
    "baseline-shift",
    "paint-order",
];

fn is_presentation_prop(name: &str) -> bool {
    PRESENTATION_PROPS.contains(&name)
}

fn is_supported_prop(name: &str) -> bool {
    name.starts_with("--") || name == "font" || is_presentation_prop(name)
}

#[derive(Clone, Debug)]
struct RawDecl {
    name: String,
    value: String,
    important: bool,
    order: usize,
}

#[derive(Clone, Debug, Default)]
struct RawRule {
    selector: String,
    declarations: Vec<RawDecl>,
}

fn parse_rules_into(css: &str, rules: &mut Vec<RawRule>, next_order: &mut usize, theme: Theme) {
    let sanitized = sanitize_css(css);
    if sanitized.trim().is_empty() {
        return;
    }
    let chars: Vec<char> = sanitized.chars().collect();
    parse_rule_list(&chars, 0, chars.len(), rules, next_order, theme, 0);
}

fn media_matches(prelude: &str, theme: Theme) -> bool {
    let lower = prelude.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    for query in lower.split(',') {
        let query = query.trim();
        if query.is_empty() {
            continue;
        }
        let negated = query.starts_with("not ");
        if query.contains("prefers-color-scheme") {
            // Any other parenthesized media feature is unsupported and must
            // prevent the query from activating.
            let mut rest = query;
            while let Some(open) = rest.find('(') {
                let after = &rest[open + 1..];
                let Some(close) = after.find(')') else {
                    return false;
                };
                let feature = &after[..close];
                if !feature.contains("prefers-color-scheme") {
                    return false;
                }
                rest = &after[close + 1..];
            }
            let mentions_dark = query.contains("dark");
            let mentions_light = query.contains("light");
            let mut matches = if mentions_dark && !mentions_light {
                theme == Theme::Dark
            } else if mentions_light && !mentions_dark {
                theme == Theme::Light
            } else {
                false
            };
            if negated {
                matches = !matches;
            }
            if matches {
                return true;
            }
            continue;
        }
        if negated {
            continue;
        }
        if query == "print" || query.starts_with("print ") || query.contains("print") {
            continue;
        }
        // Simple unconditional screen/all queries. Queries that mention a
        // feature we cannot evaluate are skipped rather than activated.
        if query.contains('(') {
            continue;
        }
        if query == "all"
            || query == "screen"
            || query == "only screen"
            || query.starts_with("screen and ")
            || query.starts_with("all and ")
            || query.starts_with("only all")
        {
            return true;
        }
    }
    false
}

fn parse_rule_list(
    chars: &[char],
    start: usize,
    end: usize,
    rules: &mut Vec<RawRule>,
    next_order: &mut usize,
    theme: Theme,
    depth: usize,
) {
    if depth > 64 {
        return;
    }
    let mut i = start;
    while i < end {
        while i < end && is_css_whitespace(chars[i]) {
            i += 1;
        }
        if i >= end {
            break;
        }
        if chars[i] == '}' {
            i += 1;
            continue;
        }
        if chars[i] == '@' {
            let (name, after_name) = read_css_name(chars, i + 1);
            let hit = scan_top_level(chars, after_name, end, &['{', ';', '}']);
            match hit.ch {
                Some(';') => {
                    i = hit.pos + 1;
                    continue;
                }
                Some('{') => {
                    let close = find_block_end(chars, hit.pos, end);
                    let lower = name.to_ascii_lowercase();
                    let prelude: String = chars[after_name..hit.pos].iter().collect();
                    let grouping = match lower.as_str() {
                        "media" => media_matches(&prelude, theme),
                        "layer" => true,
                        _ => false,
                    };
                    if grouping && hit.pos + 1 < close {
                        parse_rule_list(
                            chars,
                            hit.pos + 1,
                            close,
                            rules,
                            next_order,
                            theme,
                            depth + 1,
                        );
                    }
                    i = if close < end { close + 1 } else { end };
                    continue;
                }
                Some('}') => {
                    i = hit.pos + 1;
                    continue;
                }
                _ => break,
            }
        }

        let hit = scan_top_level(chars, i, end, &['{', '}']);
        match hit.ch {
            Some('{') => {
                let selector: String = chars[i..hit.pos].iter().collect();
                let close = find_block_end(chars, hit.pos, end);
                let block_end = close.min(end);
                if hit.pos < block_end {
                    let declarations =
                        parse_declarations(&chars[hit.pos + 1..block_end], next_order);
                    if !selector.trim().is_empty() && !declarations.is_empty() {
                        rules.push(RawRule {
                            selector,
                            declarations,
                        });
                    }
                }
                i = if close < end { close + 1 } else { end };
            }
            Some('}') => {
                i = hit.pos + 1;
            }
            _ => break,
        }
    }
}

fn parse_declarations(chars: &[char], next_order: &mut usize) -> Vec<RawDecl> {
    let mut declarations = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut paren = 0usize;
    let mut state = ScanState::Code;

    while i <= chars.len() {
        let at_end = i == chars.len();
        let ch = if at_end { ';' } else { chars[i] };
        match state {
            ScanState::Code => {
                if !at_end && ch == '\\' {
                    i += 2;
                    continue;
                }
                if !at_end && ch == '"' {
                    state = ScanState::Double;
                    i += 1;
                    continue;
                }
                if !at_end && ch == '\'' {
                    state = ScanState::Single;
                    i += 1;
                    continue;
                }
                if !at_end && let Some((after_open, unquoted)) = url_token_start(chars, i) {
                    i = after_open;
                    if unquoted {
                        state = ScanState::Url;
                    } else {
                        // The next iteration enters string state if quoted.
                    }
                    continue;
                }
                if !at_end {
                    match ch {
                        '(' => paren += 1,
                        ')' => paren = paren.saturating_sub(1),
                        _ => {}
                    }
                }
                if at_end || (ch == ';' && paren == 0) {
                    if let Some(decl) = parse_one_declaration(&chars[start..i], next_order) {
                        declarations.push(decl);
                    }
                    if at_end {
                        break;
                    }
                    i += 1;
                    start = i;
                    continue;
                }
                i += 1;
            }
            ScanState::Single | ScanState::Double => {
                let quote = if state == ScanState::Single {
                    '\''
                } else {
                    '"'
                };
                if at_end {
                    break;
                }
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == quote || ch == '\n' {
                    state = ScanState::Code;
                }
                i += 1;
            }
            ScanState::Url => {
                if at_end {
                    break;
                }
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == ')' {
                    state = ScanState::Code;
                }
                i += 1;
            }
        }
    }
    declarations
}

fn parse_one_declaration(chars: &[char], next_order: &mut usize) -> Option<RawDecl> {
    let text: String = chars.iter().collect();
    let text = text.trim();
    if text.is_empty() {
        return None;
    }

    // Find the first top-level colon.
    let chars: Vec<char> = text.chars().collect();
    let mut colon = None;
    let mut paren = 0usize;
    let mut state = ScanState::Code;
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        match state {
            ScanState::Code => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == '"' {
                    state = ScanState::Double;
                    i += 1;
                    continue;
                }
                if ch == '\'' {
                    state = ScanState::Single;
                    i += 1;
                    continue;
                }
                if let Some((after_open, unquoted)) = url_token_start(&chars, i) {
                    i = after_open;
                    if unquoted {
                        state = ScanState::Url;
                    }
                    continue;
                }
                match ch {
                    '(' => paren += 1,
                    ')' => paren = paren.saturating_sub(1),
                    ':' if paren == 0 => {
                        colon = Some(i);
                        break;
                    }
                    _ => {}
                }
                i += 1;
            }
            ScanState::Single | ScanState::Double => {
                let quote = if state == ScanState::Single {
                    '\''
                } else {
                    '"'
                };
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == quote || ch == '\n' {
                    state = ScanState::Code;
                }
                i += 1;
            }
            ScanState::Url => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == ')' {
                    state = ScanState::Code;
                }
                i += 1;
            }
        }
    }
    let colon = colon?;
    let name_raw: String = chars[..colon].iter().collect();
    let name_raw = name_raw.trim();
    if name_raw.is_empty() {
        return None;
    }
    let name = if name_raw.starts_with("--") {
        name_raw.to_owned()
    } else {
        name_raw.to_ascii_lowercase()
    };
    let mut value: String = chars[colon + 1..].iter().collect();
    value = value.trim().to_owned();

    let mut important = false;
    let trimmed = value.trim_end();
    if trimmed.len() >= "important".len() {
        let split = trimmed.len() - "important".len();
        if trimmed
            .as_bytes()
            .get(split..)
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b"important"))
        {
            let before = trimmed.get(..split).unwrap_or("").trim_end();
            if let Some(before_bang) = before.strip_suffix('!') {
                important = true;
                value = before_bang.trim().to_owned();
            }
        }
    }
    if value.is_empty() && !name.starts_with("--") {
        return None;
    }
    if !name.starts_with("--") && !is_valid_literal_property_value(&name, &value) {
        return None;
    }
    let order = *next_order;
    *next_order += 1;
    Some(RawDecl {
        name,
        value,
        important,
        order,
    })
}

fn is_css_wide_keyword(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "inherit" | "initial" | "unset" | "revert" | "revert-layer"
    )
}

fn is_valid_literal_property_value(name: &str, value: &str) -> bool {
    if !is_presentation_prop(name) && name != "font" {
        return true;
    }
    let lower = value.to_ascii_lowercase();
    if lower.contains("var(") || is_css_wide_keyword(value) {
        return true;
    }
    if name == "font" {
        return !expanded_font_longhands(value.trim()).is_empty();
    }
    is_valid_property_value(name, value)
}

fn is_valid_color(value: &str, allow_none_paint: bool) -> bool {
    let trimmed = value.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("color-mix(") {
        return true;
    }
    if allow_none_paint && matches!(lower.as_str(), "none" | "context-fill" | "context-stroke") {
        return true;
    }
    if matches!(lower.as_str(), "currentcolor" | "transparent") {
        return true;
    }
    if !allow_none_paint && lower == "none" {
        return false;
    }
    trimmed.parse::<svgtypes::Color>().is_ok()
}

fn is_valid_length_token(token: &str, allow_auto: bool) -> bool {
    let lower = token.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    if allow_auto && lower == "auto" {
        return true;
    }
    if lower.starts_with("calc(")
        || lower.starts_with("min(")
        || lower.starts_with("max(")
        || lower.starts_with("clamp(")
    {
        return true;
    }
    if let Ok(number) = lower.parse::<f64>() {
        return number.is_finite();
    }
    const UNITS: &[&str] = &[
        "px", "em", "rem", "ex", "ch", "vw", "vh", "vmin", "vmax", "cm", "mm", "in", "pt", "pc",
        "q", "%",
    ];
    for unit in UNITS {
        if let Some(number_part) = lower.strip_suffix(unit) {
            return number_part
                .parse::<f64>()
                .is_ok_and(|number| number.is_finite());
        }
    }
    false
}

fn is_valid_number_or_percentage(value: &str) -> bool {
    let trimmed = value.trim();
    let number_part = trimmed.strip_suffix('%').unwrap_or(trimmed);
    number_part
        .parse::<f64>()
        .is_ok_and(|number| number.is_finite())
}

fn is_valid_font_size(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "xx-small"
            | "x-small"
            | "small"
            | "medium"
            | "large"
            | "x-large"
            | "xx-large"
            | "xxx-large"
            | "smaller"
            | "larger"
    ) {
        return true;
    }
    is_valid_length_token(value, false)
}

fn is_valid_font_weight(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    if matches!(lower.as_str(), "normal" | "bold" | "bolder" | "lighter") {
        return true;
    }
    lower
        .parse::<f64>()
        .is_ok_and(|number| number.is_finite() && (1.0..=1000.0).contains(&number))
}

fn is_valid_dasharray(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    if lower == "none" {
        return true;
    }
    let mut count = 0usize;
    for token in lower.split(|ch: char| ch.is_whitespace() || ch == ',') {
        if token.is_empty() {
            continue;
        }
        if !is_valid_length_token(token, false) {
            return false;
        }
        count += 1;
    }
    count > 0
}

fn is_valid_property_value(name: &str, value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }
    if is_css_wide_keyword(trimmed) {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("var(") {
        return true;
    }
    match name {
        "fill" | "stroke" => lower.starts_with("url(") || is_valid_color(trimmed, true),
        "color" | "stop-color" => is_valid_color(trimmed, false),
        "opacity" | "fill-opacity" | "stroke-opacity" | "stop-opacity" => {
            is_valid_number_or_percentage(trimmed)
        }
        "stroke-width" => {
            matches!(lower.as_str(), "thin" | "medium" | "thick")
                || is_valid_length_token(trimmed, false)
        }
        "stroke-dasharray" => is_valid_dasharray(trimmed),
        "stroke-dashoffset" | "rx" | "ry" => {
            is_valid_length_token(trimmed, name == "rx" || name == "ry")
        }
        "stroke-linecap" => matches!(lower.as_str(), "butt" | "round" | "square"),
        "stroke-linejoin" => {
            matches!(
                lower.as_str(),
                "miter" | "round" | "bevel" | "miter-clip" | "arcs"
            )
        }
        "stroke-miterlimit" => lower
            .parse::<f64>()
            .is_ok_and(|number| number.is_finite() && number >= 1.0),
        "font-size" => is_valid_font_size(trimmed),
        "font-weight" => is_valid_font_weight(trimmed),
        "font-family" => !trimmed.is_empty(),
        "font-style" => {
            matches!(lower.as_str(), "normal" | "italic") || lower.starts_with("oblique")
        }
        "font-variant" => {
            lower == "normal"
                || lower.split_whitespace().all(|part| {
                    matches!(
                        part,
                        "small-caps"
                            | "all-small-caps"
                            | "petite-caps"
                            | "all-petite-caps"
                            | "unicase"
                            | "titling-caps"
                            | "normal"
                    )
                })
        }
        "text-anchor" => matches!(lower.as_str(), "start" | "middle" | "end"),
        "dominant-baseline" => matches!(
            lower.as_str(),
            "auto"
                | "alphabetic"
                | "ideographic"
                | "middle"
                | "central"
                | "mathematical"
                | "hanging"
                | "text-before-edge"
                | "text-after-edge"
                | "use-script"
                | "no-change"
                | "reset-size"
        ),
        "alignment-baseline" => matches!(
            lower.as_str(),
            "auto"
                | "baseline"
                | "middle"
                | "before-edge"
                | "after-edge"
                | "text-before-edge"
                | "text-after-edge"
                | "central"
                | "mathematical"
                | "ideographic"
                | "alphabetic"
                | "hanging"
        ),
        "baseline-shift" => {
            matches!(lower.as_str(), "baseline" | "sub" | "super")
                || is_valid_length_token(trimmed, false)
        }
        "display" => matches!(
            lower.as_str(),
            "none"
                | "inline"
                | "block"
                | "contents"
                | "flex"
                | "inline-flex"
                | "grid"
                | "inline-grid"
                | "table"
                | "inline-table"
                | "table-row-group"
                | "table-header-group"
                | "table-footer-group"
                | "table-row"
                | "table-cell"
                | "table-column-group"
                | "table-column"
                | "table-caption"
                | "list-item"
                | "flow-root"
        ),
        "visibility" => matches!(lower.as_str(), "visible" | "hidden" | "collapse"),
        "fill-rule" | "clip-rule" => matches!(lower.as_str(), "nonzero" | "evenodd"),
        "letter-spacing" | "word-spacing" => {
            lower == "normal" || is_valid_length_token(trimmed, false)
        }
        "text-decoration" => {
            lower == "none"
                || lower.split_whitespace().all(|part| {
                    matches!(
                        part,
                        "underline" | "overline" | "line-through" | "blink" | "none"
                    )
                })
        }
        "paint-order" => {
            lower == "normal"
                || lower
                    .split_whitespace()
                    .all(|part| matches!(part, "fill" | "stroke" | "markers"))
        }
        "font" => !expanded_font_longhands(trimmed).is_empty(),
        _ => true,
    }
}

// ---------------------------------------------------------------------------
// Selector parsing and matching
// ---------------------------------------------------------------------------

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
struct Specificity {
    ids: u32,
    classes: u32,
    types: u32,
}

impl Specificity {
    fn add(self, other: Self) -> Self {
        Self {
            ids: self.ids + other.ids,
            classes: self.classes + other.classes,
            types: self.types + other.types,
        }
    }
}

#[derive(Clone, Debug)]
enum AttrOp {
    Exists,
    Equals,
    Includes,
    DashMatch,
    Prefix,
    Suffix,
    Substring,
}

#[derive(Clone, Debug)]
struct AttrSelector {
    name: String,
    op: AttrOp,
    value: String,
    case_insensitive: bool,
}

#[derive(Clone, Debug)]
enum Pseudo {
    Scope,
    FirstChild,
    LastChild,
    OnlyChild,
    FirstOfType,
    LastOfType,
    OnlyOfType,
    Root,
    Empty,
    Not(Vec<ComplexSelector>),
    Is(Vec<ComplexSelector>),
    Where(Vec<ComplexSelector>),
    NthChild(i32, i32),
    NthLastChild(i32, i32),
    Never,
}

#[derive(Clone, Debug)]
enum SimpleSelector {
    Universal,
    Type(String),
    Class(String),
    Id(String),
    Attribute(AttrSelector),
    Pseudo(Pseudo),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Combinator {
    Descendant,
    Child,
    Adjacent,
    Sibling,
}

#[derive(Clone, Debug)]
struct CompoundSelector {
    simples: Vec<SimpleSelector>,
    specificity: Specificity,
}

#[derive(Clone, Debug)]
struct ComplexSelector {
    parts: Vec<CompoundSelector>,
    combinators: Vec<Combinator>,
    specificity: Specificity,
}

struct SelParser {
    chars: Vec<char>,
    pos: usize,
    depth: usize,
}

impl SelParser {
    fn new(input: &str, depth: usize) -> Self {
        Self {
            chars: input.chars().collect(),
            pos: 0,
            depth,
        }
    }

    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn eat(&mut self, expected: char) -> bool {
        if self.peek() == Some(expected) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn skip_ws(&mut self) -> bool {
        let start = self.pos;
        while self.peek().is_some_and(is_css_whitespace) {
            self.pos += 1;
        }
        self.pos > start
    }

    fn parse_ident(&mut self) -> Option<String> {
        let mut out = String::new();
        while let Some(ch) = self.peek() {
            if is_css_ident_char(ch) {
                out.push(ch);
                self.pos += 1;
                continue;
            }
            if ch != '\\' {
                break;
            }
            self.pos += 1;
            let next = self.peek()?;
            if is_hex_digit(next) {
                let mut hex = String::new();
                while hex.len() < 6 && self.peek().is_some_and(is_hex_digit) {
                    hex.push(self.peek().unwrap_or('0'));
                    self.pos += 1;
                }
                if self.peek().is_some_and(is_css_whitespace) {
                    self.pos += 1;
                }
                let code = u32::from_str_radix(&hex, 16).unwrap_or(0xfffd);
                out.push(
                    char::from_u32(code)
                        .filter(|_| code != 0)
                        .unwrap_or('\u{fffd}'),
                );
            } else if next == '\n' || next == '\r' || next == '\x0c' {
                break;
            } else {
                out.push(next);
                self.pos += 1;
            }
        }
        if out.is_empty() { None } else { Some(out) }
    }

    fn parse_string(&mut self) -> Option<String> {
        let quote = self.peek()?;
        if quote != '"' && quote != '\'' {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        while let Some(ch) = self.peek() {
            if ch == quote {
                self.pos += 1;
                return Some(out);
            }
            if ch == '\\' {
                self.pos += 1;
                let next = self.peek()?;
                if is_hex_digit(next) {
                    let mut hex = String::new();
                    while hex.len() < 6 && self.peek().is_some_and(is_hex_digit) {
                        hex.push(self.peek().unwrap_or('0'));
                        self.pos += 1;
                    }
                    if self.peek().is_some_and(is_css_whitespace) {
                        self.pos += 1;
                    }
                    let code = u32::from_str_radix(&hex, 16).unwrap_or(0xfffd);
                    out.push(
                        char::from_u32(code)
                            .filter(|_| code != 0)
                            .unwrap_or('\u{fffd}'),
                    );
                } else if next == '\n' {
                    self.pos += 1;
                } else {
                    out.push(next);
                    self.pos += 1;
                }
                continue;
            }
            if ch == '\n' {
                return Some(out);
            }
            out.push(ch);
            self.pos += 1;
        }
        Some(out)
    }

    fn consume_parens(&mut self) -> Option<String> {
        if !self.eat('(') {
            return Some(String::new());
        }
        let mut depth = 1usize;
        let mut out = String::new();
        while let Some(ch) = self.peek() {
            self.pos += 1;
            if ch == '\\' {
                out.push(ch);
                if let Some(next) = self.peek() {
                    out.push(next);
                    self.pos += 1;
                }
                continue;
            }
            if ch == '"' || ch == '\'' {
                out.push(ch);
                let quote = ch;
                while let Some(inner) = self.peek() {
                    self.pos += 1;
                    out.push(inner);
                    if inner == '\\' {
                        if let Some(next) = self.peek() {
                            out.push(next);
                            self.pos += 1;
                        }
                    } else if inner == quote {
                        break;
                    }
                }
                continue;
            }
            if ch == '(' {
                depth += 1;
                out.push(ch);
            } else if ch == ')' {
                depth -= 1;
                if depth == 0 {
                    return Some(out);
                }
                out.push(ch);
            } else {
                out.push(ch);
            }
        }
        Some(out)
    }

    fn parse_attribute(&mut self) -> Option<SimpleSelector> {
        if !self.eat('[') {
            return None;
        }
        self.skip_ws();
        let mut name = String::new();
        while let Some(ch) = self.peek() {
            if is_css_whitespace(ch)
                || ch == ']'
                || ch == '='
                || ch == '~'
                || ch == '^'
                || ch == '$'
                || ch == '*'
                || (ch == '|' && self.chars.get(self.pos + 1) == Some(&'='))
            {
                break;
            }
            if ch == '\\' {
                self.pos += 1;
                if let Some(next) = self.peek() {
                    name.push(next);
                    self.pos += 1;
                }
                continue;
            }
            name.push(ch);
            self.pos += 1;
        }
        if name.is_empty() {
            return None;
        }
        self.skip_ws();
        if self.eat(']') {
            return Some(SimpleSelector::Attribute(AttrSelector {
                name,
                op: AttrOp::Exists,
                value: String::new(),
                case_insensitive: false,
            }));
        }
        let op = if self.eat('=') {
            AttrOp::Equals
        } else if self.eat('~') && self.eat('=') {
            AttrOp::Includes
        } else if self.eat('|') && self.eat('=') {
            AttrOp::DashMatch
        } else if self.eat('^') && self.eat('=') {
            AttrOp::Prefix
        } else if self.eat('$') && self.eat('=') {
            AttrOp::Suffix
        } else if self.eat('*') && self.eat('=') {
            AttrOp::Substring
        } else {
            return None;
        };
        self.skip_ws();
        let value = match self.peek()? {
            '"' | '\'' => self.parse_string()?,
            _ => {
                let mut value = String::new();
                while let Some(ch) = self.peek() {
                    if is_css_whitespace(ch) || ch == ']' {
                        break;
                    }
                    if ch == '\\' {
                        self.pos += 1;
                        if let Some(next) = self.peek() {
                            value.push(next);
                            self.pos += 1;
                        }
                        continue;
                    }
                    value.push(ch);
                    self.pos += 1;
                }
                value
            }
        };
        self.skip_ws();
        let mut case_insensitive = false;
        if let Some(flag) = self.peek() {
            if flag == 'i' || flag == 'I' {
                case_insensitive = true;
                self.pos += 1;
                self.skip_ws();
            } else if flag == 's' || flag == 'S' {
                self.pos += 1;
                self.skip_ws();
            }
        }
        if !self.eat(']') {
            return None;
        }
        Some(SimpleSelector::Attribute(AttrSelector {
            name,
            op,
            value,
            case_insensitive,
        }))
    }

    fn parse_pseudo(&mut self) -> Option<SimpleSelector> {
        if !self.eat(':') {
            return None;
        }
        // Pseudo-elements never match an SVG element in our static bake.
        if self.eat(':') {
            let _ = self.parse_ident();
            if self.peek() == Some('(') {
                let _ = self.consume_parens();
            }
            return Some(SimpleSelector::Pseudo(Pseudo::Never));
        }
        let name = self.parse_ident()?.to_ascii_lowercase();
        if self.peek() == Some('(') {
            let content = self.consume_parens()?;
            let pseudo = match name.as_str() {
                "not" => match parse_selector_list_depth(&content, self.depth + 1) {
                    Some(list) if !list.is_empty() => Pseudo::Not(list),
                    _ => Pseudo::Never,
                },
                "is" => match parse_selector_list_depth(&content, self.depth + 1) {
                    Some(list) if !list.is_empty() => Pseudo::Is(list),
                    _ => Pseudo::Never,
                },
                "where" => match parse_selector_list_depth(&content, self.depth + 1) {
                    Some(list) if !list.is_empty() => Pseudo::Where(list),
                    _ => Pseudo::Never,
                },
                "nth-child" => parse_nth_pseudo(&content, false),
                "nth-last-child" => parse_nth_pseudo(&content, true),
                _ => Pseudo::Never,
            };
            return Some(SimpleSelector::Pseudo(pseudo));
        }
        let pseudo = match name.as_str() {
            "scope" => Pseudo::Scope,
            "first-child" => Pseudo::FirstChild,
            "last-child" => Pseudo::LastChild,
            "only-child" => Pseudo::OnlyChild,
            "first-of-type" => Pseudo::FirstOfType,
            "last-of-type" => Pseudo::LastOfType,
            "only-of-type" => Pseudo::OnlyOfType,
            "root" => Pseudo::Root,
            "empty" => Pseudo::Empty,
            _ => Pseudo::Never,
        };
        Some(SimpleSelector::Pseudo(pseudo))
    }

    fn parse_compound(&mut self) -> Option<CompoundSelector> {
        let mut simples = Vec::new();
        let mut specificity = Specificity::default();
        while let Some(ch) = self.peek() {
            if is_css_whitespace(ch) || matches!(ch, ',' | '>' | '+' | '~') {
                break;
            }
            match ch {
                '*' => {
                    self.pos += 1;
                    simples.push(SimpleSelector::Universal);
                }
                '.' => {
                    self.pos += 1;
                    let class = self.parse_ident()?;
                    specificity.classes += 1;
                    simples.push(SimpleSelector::Class(class));
                }
                '#' => {
                    self.pos += 1;
                    let id = self.parse_ident()?;
                    specificity.ids += 1;
                    simples.push(SimpleSelector::Id(id));
                }
                '[' => {
                    let attr = self.parse_attribute()?;
                    specificity.classes += 1;
                    simples.push(attr);
                }
                ':' => {
                    let pseudo_selector = self.parse_pseudo()?;
                    if let SimpleSelector::Pseudo(pseudo) = &pseudo_selector {
                        match pseudo {
                            Pseudo::Where(_) => {}
                            Pseudo::Not(list) | Pseudo::Is(list) => {
                                let max = list
                                    .iter()
                                    .map(|selector| selector.specificity)
                                    .max()
                                    .unwrap_or_default();
                                specificity = specificity.add(max);
                            }
                            Pseudo::Never => {}
                            _ => specificity.classes += 1,
                        }
                    }
                    simples.push(pseudo_selector);
                }
                _ => {
                    if simples
                        .iter()
                        .any(|simple| matches!(simple, SimpleSelector::Type(_)))
                    {
                        return None;
                    }
                    let tag = self.parse_ident()?;
                    specificity.types += 1;
                    simples.push(SimpleSelector::Type(tag));
                }
            }
        }
        if simples.is_empty() {
            None
        } else {
            Some(CompoundSelector {
                simples,
                specificity,
            })
        }
    }

    fn parse_complex(&mut self) -> Option<ComplexSelector> {
        self.skip_ws();
        let first = self.parse_compound()?;
        let mut parts = vec![first];
        let mut combinators = Vec::new();
        let mut specificity = parts[0].specificity;
        loop {
            let had_ws = self.skip_ws();
            let Some(ch) = self.peek() else { break };
            if ch == ',' {
                break;
            }
            let combinator = if matches!(ch, '>' | '+' | '~') {
                self.pos += 1;
                self.skip_ws();
                match ch {
                    '>' => Combinator::Child,
                    '+' => Combinator::Adjacent,
                    '~' => Combinator::Sibling,
                    _ => unreachable!(),
                }
            } else if had_ws {
                Combinator::Descendant
            } else {
                return None;
            };
            let next = self.parse_compound()?;
            specificity = specificity.add(next.specificity);
            parts.push(next);
            combinators.push(combinator);
        }
        Some(ComplexSelector {
            parts,
            combinators,
            specificity,
        })
    }
}

fn parse_selector_list(input: &str) -> Option<Vec<ComplexSelector>> {
    parse_selector_list_depth(input, 0)
}

fn parse_selector_list_depth(input: &str, depth: usize) -> Option<Vec<ComplexSelector>> {
    if depth > 32 {
        return None;
    }
    let mut parser = SelParser::new(input, depth);
    let mut selectors = Vec::new();
    loop {
        parser.skip_ws();
        if parser.peek().is_none() {
            break;
        }
        let complex = parser.parse_complex()?;
        selectors.push(complex);
        parser.skip_ws();
        if parser.peek() == Some(',') {
            parser.pos += 1;
            continue;
        }
        if parser.peek().is_some() {
            return None;
        }
        break;
    }
    if selectors.is_empty() {
        None
    } else {
        Some(selectors)
    }
}

fn parse_nth_pseudo(content: &str, from_last: bool) -> Pseudo {
    let lowered = content.to_ascii_lowercase();
    let lowered = lowered
        .split_once(" of ")
        .map(|(nth, _)| nth.to_owned())
        .unwrap_or(lowered);
    let compact: String = lowered.chars().filter(|ch| !ch.is_whitespace()).collect();
    let parsed = if compact == "odd" {
        Some((2, 1))
    } else if compact == "even" {
        Some((2, 0))
    } else if let Some(n_pos) = compact.find('n') {
        let a_part = &compact[..n_pos];
        let b_part = &compact[n_pos + 1..];
        let a = match a_part {
            "" | "+" => Some(1),
            "-" => Some(-1),
            other => other.parse::<i32>().ok(),
        };
        let b = if b_part.is_empty() {
            Some(0)
        } else {
            b_part.parse::<i32>().ok()
        };
        match (a, b) {
            (Some(a), Some(b)) => Some((a, b)),
            _ => None,
        }
    } else {
        compact.parse::<i32>().ok().map(|b| (0, b))
    };
    match parsed {
        Some((a, b)) if from_last => Pseudo::NthLastChild(a, b),
        Some((a, b)) => Pseudo::NthChild(a, b),
        None => Pseudo::Never,
    }
}

fn nth_matches(index: usize, a: i32, b: i32) -> bool {
    let index = index as i64;
    let a = i64::from(a);
    let b = i64::from(b);
    if a == 0 {
        return index == b;
    }
    let diff = index - b;
    if diff % a != 0 {
        return false;
    }
    diff / a >= 0
}

fn match_complex_selector(
    dom: &Dom,
    node: usize,
    selector: &ComplexSelector,
    scope: Option<usize>,
) -> bool {
    match_complex_from(dom, node, selector, selector.parts.len() - 1, scope)
}

fn match_complex_from(
    dom: &Dom,
    node: usize,
    selector: &ComplexSelector,
    part_index: usize,
    scope: Option<usize>,
) -> bool {
    if !match_compound(dom, node, &selector.parts[part_index], scope) {
        return false;
    }
    if part_index == 0 {
        return true;
    }
    let combinator = selector.combinators[part_index - 1];
    match combinator {
        Combinator::Child => dom
            .element_parent(node)
            .is_some_and(|parent| match_complex_from(dom, parent, selector, part_index - 1, scope)),
        Combinator::Descendant => {
            let mut current = dom.element_parent(node);
            while let Some(parent) = current {
                if match_complex_from(dom, parent, selector, part_index - 1, scope) {
                    return true;
                }
                current = dom.element_parent(parent);
            }
            false
        }
        Combinator::Adjacent => dom.prev_element_sibling(node).is_some_and(|sibling| {
            match_complex_from(dom, sibling, selector, part_index - 1, scope)
        }),
        Combinator::Sibling => {
            let mut current = dom.prev_element_sibling(node);
            while let Some(sibling) = current {
                if match_complex_from(dom, sibling, selector, part_index - 1, scope) {
                    return true;
                }
                current = dom.prev_element_sibling(sibling);
            }
            false
        }
    }
}

fn match_compound(
    dom: &Dom,
    node: usize,
    compound: &CompoundSelector,
    scope: Option<usize>,
) -> bool {
    let Some(element) = dom.nodes.get(node) else {
        return false;
    };
    if !element.is_element() {
        return false;
    }
    compound
        .simples
        .iter()
        .all(|simple| match_simple(dom, node, simple, scope))
}

fn match_simple(dom: &Dom, node: usize, simple: &SimpleSelector, scope: Option<usize>) -> bool {
    let element = &dom.nodes[node];
    match simple {
        SimpleSelector::Universal => true,
        SimpleSelector::Type(tag) => {
            element.local_tag().eq_ignore_ascii_case(tag) || element.tag.eq_ignore_ascii_case(tag)
        }
        SimpleSelector::Class(class) => {
            element.has_class(class) || (class == "pele" && dom.is_root(node))
        }
        SimpleSelector::Id(id) => element.attr("id") == Some(id),
        SimpleSelector::Attribute(attr) => match_attribute(element, attr),
        SimpleSelector::Pseudo(pseudo) => match_pseudo(dom, node, pseudo, scope),
    }
}

fn match_attribute(element: &DomNode, selector: &AttrSelector) -> bool {
    let Some(actual) = element.attr_ci(&selector.name) else {
        return false;
    };
    if matches!(selector.op, AttrOp::Exists) {
        return true;
    }
    let (actual, expected) = if selector.case_insensitive {
        (
            actual.to_ascii_lowercase(),
            selector.value.to_ascii_lowercase(),
        )
    } else {
        (actual.to_owned(), selector.value.clone())
    };
    match selector.op {
        AttrOp::Exists => true,
        AttrOp::Equals => actual == expected,
        AttrOp::Includes => {
            !expected.is_empty() && actual.split_whitespace().any(|part| part == expected)
        }
        AttrOp::DashMatch => {
            actual == expected
                || actual
                    .strip_prefix(&expected)
                    .is_some_and(|rest| rest.starts_with('-'))
        }
        AttrOp::Prefix => !expected.is_empty() && actual.starts_with(&expected),
        AttrOp::Suffix => !expected.is_empty() && actual.ends_with(&expected),
        AttrOp::Substring => !expected.is_empty() && actual.contains(&expected),
    }
}

fn type_position(dom: &Dom, node: usize) -> Option<(usize, usize, usize)> {
    let current = dom.nodes.get(node)?;
    if !current.is_element() {
        return None;
    }
    let parent = current.parent?;
    let tag = current.local_tag();
    let mut total = 0usize;
    let mut current_position = None;
    let mut before = 0usize;
    for child in &dom.nodes[parent].children {
        let sibling = &dom.nodes[*child];
        if sibling.is_element() && sibling.local_tag().eq_ignore_ascii_case(tag) {
            total += 1;
            if *child == node {
                current_position = Some(total);
            } else if current_position.is_none() {
                before += 1;
            }
        }
    }
    current_position.map(|position| (position, total, before))
}

fn match_pseudo(dom: &Dom, node: usize, pseudo: &Pseudo, scope: Option<usize>) -> bool {
    match pseudo {
        Pseudo::Scope => scope == Some(node),
        Pseudo::Root => dom.is_root(node),
        Pseudo::FirstChild => dom.element_position(node).is_some_and(|(pos, _)| pos == 1),
        Pseudo::LastChild => dom
            .element_position(node)
            .is_some_and(|(pos, total)| pos == total),
        Pseudo::OnlyChild => dom
            .element_position(node)
            .is_some_and(|(_, total)| total == 1),
        Pseudo::FirstOfType => type_position(dom, node).is_some_and(|(pos, _, _)| pos == 1),
        Pseudo::LastOfType => type_position(dom, node).is_some_and(|(pos, total, _)| pos == total),
        Pseudo::OnlyOfType => type_position(dom, node).is_some_and(|(_, total, _)| total == 1),
        Pseudo::Empty => dom.nodes[node].children.iter().all(|child| {
            let child_node = &dom.nodes[*child];
            match child_node.kind {
                DomKind::Element => false,
                DomKind::Text => child_node.text.is_empty(),
                _ => true,
            }
        }),
        Pseudo::Not(list) => !list
            .iter()
            .any(|selector| match_complex_selector(dom, node, selector, scope)),
        Pseudo::Is(list) | Pseudo::Where(list) => list
            .iter()
            .any(|selector| match_complex_selector(dom, node, selector, scope)),
        Pseudo::NthChild(a, b) => dom
            .element_position(node)
            .is_some_and(|(position, _)| nth_matches(position, *a, *b)),
        Pseudo::NthLastChild(a, b) => dom
            .element_position(node)
            .is_some_and(|(position, total)| nth_matches(total - position + 1, *a, *b)),
        Pseudo::Never => false,
    }
}

// ---------------------------------------------------------------------------
// Themes, custom properties, and var() substitution
// ---------------------------------------------------------------------------

fn theme_variables(theme: Theme) -> HashMap<String, String> {
    let tokens = theme.tokens();
    let mut vars = HashMap::new();
    let mut set = |name: &str, value: String| {
        vars.insert(name.to_owned(), value);
    };
    set("--pele-bg", tokens.canvas.to_hex());
    set("--pele-fg", tokens.text.to_hex());
    set("--pele-fg-on-light", "#1f1f1f".to_owned());
    set("--pele-fg-on-dark", "#ffffff".to_owned());
    set("--pele-muted", tokens.muted.to_hex());
    set("--pele-line", tokens.text.to_hex());
    set("--pele-surface", tokens.surface.to_hex());
    set("--pele-surface-alt", tokens.palette.gray.soft.to_hex());
    set("--pele-border", tokens.border.to_hex());
    set("--pele-accent", tokens.accent.to_hex());
    set("--pele-critical", tokens.palette.red.solid.to_hex());
    set("--pele-error", tokens.palette.red.solid.to_hex());
    set("--pele-font", "Liberation Sans".to_owned());
    set("--pele-font-mono", "Liberation Mono".to_owned());
    let series = [
        tokens.palette.blue.solid,
        tokens.palette.orange.solid,
        tokens.palette.green.solid,
        tokens.palette.red.solid,
        tokens.palette.teal.solid,
        tokens.palette.yellow.solid,
        tokens.palette.violet.solid,
        tokens.palette.pink.solid,
    ];
    for (index, color) in series.iter().enumerate() {
        set(&format!("--pele-series-{}", index + 1), color.to_hex());
    }
    set("--pele-title-weight", "bold".to_owned());
    set("--pele-heading-weight", "bold".to_owned());
    set("--pele-bold-weight", "bold".to_owned());
    set("--pele-radius", "4px".to_owned());
    vars
}

#[derive(Clone, Debug)]
enum LookupResult {
    Value(String),
    Missing,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum VarError {
    Missing,
    Cycle,
}

fn split_var_content(content: &[char]) -> (String, Option<String>) {
    let mut split = None;
    let mut paren_depth = 0usize;
    let mut state = ScanState::Code;
    let mut j = 0usize;
    while j < content.len() {
        let inner = content[j];
        match state {
            ScanState::Code => {
                if inner == '\\' {
                    j += 2;
                    continue;
                }
                if inner == '"' {
                    state = ScanState::Double;
                    j += 1;
                    continue;
                }
                if inner == '\'' {
                    state = ScanState::Single;
                    j += 1;
                    continue;
                }
                if inner == '(' {
                    paren_depth += 1;
                } else if inner == ')' {
                    paren_depth = paren_depth.saturating_sub(1);
                } else if inner == ',' && paren_depth == 0 {
                    split = Some(j);
                    break;
                }
                j += 1;
            }
            ScanState::Single | ScanState::Double => {
                let quote = if state == ScanState::Single {
                    '\''
                } else {
                    '"'
                };
                if inner == '\\' {
                    j += 2;
                    continue;
                }
                if inner == quote || inner == '\n' {
                    state = ScanState::Code;
                }
                j += 1;
            }
            ScanState::Url => j += 1,
        }
    }
    let name_part = match split {
        Some(comma) => &content[..comma],
        None => content,
    };
    let name: String = name_part.iter().collect();
    let fallback = split.map(|comma| content[comma + 1..].iter().collect::<String>());
    (name.trim().to_owned(), fallback)
}

fn collect_var_references(input: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let quote = ch;
            i += 1;
            while i < chars.len() {
                let inner = chars[i];
                i += 1;
                if inner == '\\' {
                    if i < chars.len() {
                        i += 1;
                    }
                } else if inner == quote || inner == '\n' {
                    break;
                }
            }
            continue;
        }
        if ch == '\\' && i + 1 < chars.len() {
            i += 2;
            continue;
        }
        let is_var = (ch == 'v' || ch == 'V')
            && i + 3 < chars.len()
            && chars[i + 1].eq_ignore_ascii_case(&'a')
            && chars[i + 2].eq_ignore_ascii_case(&'r')
            && chars[i + 3] == '(';
        if is_var {
            let open = i + 3;
            if let Some(close) = find_matching_paren(&chars, open) {
                let content = &chars[open + 1..close];
                let (name, fallback) = split_var_content(content);
                if name.starts_with("--") {
                    out.push(name);
                }
                if let Some(fallback) = fallback {
                    collect_var_references(&fallback, out);
                }
                i = close + 1;
                continue;
            }
        }
        i += 1;
    }
}

fn find_cycle_members(new_raw: &HashMap<String, String>) -> HashSet<String> {
    let mut edges: HashMap<String, Vec<String>> = HashMap::new();
    for (name, raw) in new_raw {
        let mut refs = Vec::new();
        collect_var_references(raw, &mut refs);
        let mut filtered: Vec<String> = refs
            .into_iter()
            .filter(|reference| new_raw.contains_key(reference))
            .collect();
        filtered.sort();
        filtered.dedup();
        edges.insert(name.clone(), filtered);
    }
    let mut invalid: HashSet<String> = HashSet::new();
    for start in new_raw.keys() {
        let mut seen: HashSet<String> = HashSet::new();
        let mut stack: Vec<String> = edges.get(start).cloned().unwrap_or_default();
        while let Some(current) = stack.pop() {
            if &current == start {
                invalid.insert(start.clone());
                break;
            }
            if seen.insert(current.clone())
                && let Some(next) = edges.get(&current)
            {
                for reference in next {
                    if !seen.contains(reference) {
                        stack.push(reference.clone());
                    }
                }
            }
        }
    }
    invalid
}

struct CustomResolver<'a> {
    new_raw: &'a HashMap<String, String>,
    parent: &'a HashMap<String, String>,
    cycle_members: HashSet<String>,
    cache: HashMap<String, Option<String>>,
    visiting: Vec<String>,
}

impl CustomResolver<'_> {
    fn resolve(&mut self, name: &str) -> LookupResult {
        if !self.new_raw.contains_key(name) {
            return match self.parent.get(name) {
                Some(value) => LookupResult::Value(value.clone()),
                None => LookupResult::Missing,
            };
        }
        if self.cycle_members.contains(name) {
            return LookupResult::Missing;
        }
        if let Some(cached) = self.cache.get(name) {
            return match cached {
                Some(value) => LookupResult::Value(value.clone()),
                None => LookupResult::Missing,
            };
        }
        if self.visiting.len() >= 64 {
            self.cache.insert(name.to_owned(), None);
            return LookupResult::Missing;
        }
        let raw = self.new_raw.get(name).cloned().unwrap_or_default();
        let lower = raw.trim().to_ascii_lowercase();
        if matches!(lower.as_str(), "inherit" | "unset" | "revert") {
            let inherited = self.parent.get(name).cloned();
            self.cache.insert(name.to_owned(), inherited.clone());
            return match inherited {
                Some(value) => LookupResult::Value(value),
                None => LookupResult::Missing,
            };
        }
        if lower == "initial" {
            self.cache.insert(name.to_owned(), None);
            return LookupResult::Missing;
        }
        self.visiting.push(name.to_owned());
        let result = substitute_vars(&raw, &mut |variable| self.resolve(variable));
        self.visiting.pop();
        match result {
            Ok(value) => {
                let value = value.trim().to_owned();
                self.cache.insert(name.to_owned(), Some(value.clone()));
                LookupResult::Value(value)
            }
            Err(_) => {
                self.cache.insert(name.to_owned(), None);
                LookupResult::Missing
            }
        }
    }
}

fn find_matching_paren(chars: &[char], open: usize) -> Option<usize> {
    let mut depth = 1usize;
    let mut i = open + 1;
    let mut state = ScanState::Code;
    while i < chars.len() {
        let ch = chars[i];
        match state {
            ScanState::Code => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == '"' {
                    state = ScanState::Double;
                    i += 1;
                    continue;
                }
                if ch == '\'' {
                    state = ScanState::Single;
                    i += 1;
                    continue;
                }
                if ch == '(' {
                    depth += 1;
                } else if ch == ')' {
                    depth -= 1;
                    if depth == 0 {
                        return Some(i);
                    }
                }
                i += 1;
            }
            ScanState::Single | ScanState::Double => {
                let quote = if state == ScanState::Single {
                    '\''
                } else {
                    '"'
                };
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == quote || ch == '\n' {
                    state = ScanState::Code;
                }
                i += 1;
            }
            ScanState::Url => {
                if ch == '\\' {
                    i += 2;
                    continue;
                }
                if ch == ')' {
                    state = ScanState::Code;
                }
                i += 1;
            }
        }
    }
    None
}

const MAX_VAR_OUTPUT: usize = 65_536;
const MAX_VAR_DEPTH: usize = 64;

fn substitute_vars(
    input: &str,
    lookup: &mut dyn FnMut(&str) -> LookupResult,
) -> Result<String, VarError> {
    substitute_vars_depth(input, lookup, 0)
}

fn substitute_vars_depth(
    input: &str,
    lookup: &mut dyn FnMut(&str) -> LookupResult,
    depth: usize,
) -> Result<String, VarError> {
    if depth > MAX_VAR_DEPTH {
        return Err(VarError::Cycle);
    }
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let quote = ch;
            out.push(ch);
            i += 1;
            while i < chars.len() {
                let inner = chars[i];
                out.push(inner);
                i += 1;
                if inner == '\\' {
                    if i < chars.len() {
                        out.push(chars[i]);
                        i += 1;
                    }
                } else if inner == quote || inner == '\n' {
                    break;
                }
            }
            continue;
        }
        if ch == '\\' && i + 1 < chars.len() {
            out.push(ch);
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        let is_var = (ch == 'v' || ch == 'V')
            && i + 3 < chars.len()
            && chars[i + 1].eq_ignore_ascii_case(&'a')
            && chars[i + 2].eq_ignore_ascii_case(&'r')
            && chars[i + 3] == '(';
        if is_var {
            let open = i + 3;
            let Some(close) = find_matching_paren(&chars, open) else {
                return Err(VarError::Missing);
            };
            let content = &chars[open + 1..close];
            let mut split = None;
            let mut paren_depth = 0usize;
            let mut inner_state = ScanState::Code;
            let mut j = 0usize;
            while j < content.len() {
                let inner = content[j];
                match inner_state {
                    ScanState::Code => {
                        if inner == '\\' {
                            j += 2;
                            continue;
                        }
                        if inner == '"' {
                            inner_state = ScanState::Double;
                            j += 1;
                            continue;
                        }
                        if inner == '\'' {
                            inner_state = ScanState::Single;
                            j += 1;
                            continue;
                        }
                        if inner == '(' {
                            paren_depth += 1;
                        } else if inner == ')' {
                            paren_depth = paren_depth.saturating_sub(1);
                        } else if inner == ',' && paren_depth == 0 {
                            split = Some(j);
                            break;
                        }
                        j += 1;
                    }
                    ScanState::Single | ScanState::Double => {
                        let quote = if inner_state == ScanState::Single {
                            '\''
                        } else {
                            '"'
                        };
                        if inner == '\\' {
                            j += 2;
                            continue;
                        }
                        if inner == quote || inner == '\n' {
                            inner_state = ScanState::Code;
                        }
                        j += 1;
                    }
                    ScanState::Url => j += 1,
                }
            }
            let name_part = match split {
                Some(comma) => &content[..comma],
                None => content,
            };
            let name: String = name_part.iter().collect();
            let name = name.trim();
            if !name.starts_with("--") {
                return Err(VarError::Missing);
            }
            match lookup(name) {
                LookupResult::Value(value) => out.push_str(&value),
                LookupResult::Missing => {
                    let Some(comma) = split else {
                        return Err(VarError::Missing);
                    };
                    let fallback: String = content[comma + 1..].iter().collect();
                    let value = substitute_vars_depth(fallback.trim(), lookup, depth + 1)?;
                    out.push_str(&value);
                }
            }
            if out.len() > MAX_VAR_OUTPUT {
                return Err(VarError::Missing);
            }
            i = close + 1;
            continue;
        }
        out.push(ch);
        if out.len() > MAX_VAR_OUTPUT {
            return Err(VarError::Missing);
        }
        i += 1;
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Cascade evaluation and attribute baking
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Candidate {
    value: String,
    important: bool,
    inline: bool,
    spec: Specificity,
    order: usize,
}

fn candidate_wins(candidate: &Candidate, current: &Candidate) -> bool {
    candidate
        .important
        .cmp(&current.important)
        .then_with(|| candidate.inline.cmp(&current.inline))
        .then_with(|| candidate.spec.cmp(&current.spec))
        .then_with(|| candidate.order.cmp(&current.order))
        == std::cmp::Ordering::Greater
}

fn consider_candidate(map: &mut HashMap<String, Candidate>, name: String, candidate: Candidate) {
    match map.get(&name) {
        Some(current) if !candidate_wins(&candidate, current) => {}
        _ => {
            map.insert(name, candidate);
        }
    }
}

#[derive(Clone, Debug)]
struct CompiledDeclaration {
    name: String,
    value: String,
    important: bool,
    order: usize,
}

#[derive(Clone, Debug)]
struct CompiledRule {
    selectors: Vec<ComplexSelector>,
    declarations: Vec<CompiledDeclaration>,
}

fn collect_style_texts(dom: &mut Dom) -> Vec<String> {
    let style_indices: Vec<usize> = dom
        .nodes
        .iter()
        .enumerate()
        .filter(|(_, node)| node.is_element() && node.local_tag().eq_ignore_ascii_case("style"))
        .map(|(index, _)| index)
        .collect();
    let mut texts = Vec::new();
    for index in style_indices {
        let mut text = String::new();
        collect_text(dom, index, &mut text);
        texts.push(text);
        // Keep the element in the tree while selectors are matched: a
        // `<style>` sibling still counts for `:first-child`, `+`, etc. It is
        // omitted from the serialized output instead.
        dom.nodes[index].removed = true;
    }
    texts
}

fn collect_text(dom: &Dom, index: usize, out: &mut String) {
    let node = &dom.nodes[index];
    match node.kind {
        DomKind::Text => out.push_str(&node.text),
        _ => {
            for child in &node.children {
                collect_text(dom, *child, out);
            }
        }
    }
}

fn compile_rules(
    style_texts: &[String],
    author_css: &str,
    theme: Theme,
) -> (Vec<CompiledRule>, usize) {
    let mut raw_rules = Vec::new();
    let mut next_order = 1usize;
    for style in style_texts {
        parse_rules_into(style, &mut raw_rules, &mut next_order, theme);
    }
    parse_rules_into(author_css, &mut raw_rules, &mut next_order, theme);

    let mut compiled = Vec::new();
    for raw in raw_rules {
        let Some(selectors) = parse_selector_list(&raw.selector) else {
            continue;
        };
        let declarations: Vec<CompiledDeclaration> = raw
            .declarations
            .into_iter()
            .filter(|decl| is_supported_prop(&decl.name))
            .map(|decl| CompiledDeclaration {
                name: decl.name,
                value: decl.value,
                important: decl.important,
                order: decl.order,
            })
            .collect();
        if !declarations.is_empty() {
            compiled.push(CompiledRule {
                selectors,
                declarations,
            });
        }
    }
    (compiled, next_order)
}

#[derive(Clone, Debug, Default)]
struct ComputedElement {
    props: HashMap<String, String>,
    remaining_style: Option<String>,
}

fn add_virtual_scope(dom: &mut Dom) -> Option<usize> {
    let root = dom.root_element?;
    let parent = dom.nodes[root].parent?;
    let wrapper = dom.nodes.len();
    let root_depth = dom.nodes[root].depth;
    dom.nodes.push(DomNode {
        kind: DomKind::Element,
        tag: String::new(),
        attrs: Vec::new(),
        children: vec![root],
        parent: Some(parent),
        text: String::new(),
        depth: root_depth.saturating_sub(1),
        removed: false,
    });
    if let Some(slot) = dom.nodes[parent]
        .children
        .iter_mut()
        .find(|child| **child == root)
    {
        *slot = wrapper;
        dom.nodes[root].parent = Some(wrapper);
        Some(wrapper)
    } else {
        dom.nodes.pop();
        None
    }
}

fn remove_virtual_scope(dom: &mut Dom, wrapper: usize, root: usize) {
    let parent = dom.nodes[wrapper].parent;
    dom.nodes[wrapper].removed = true;
    if let Some(parent) = parent {
        if let Some(slot) = dom.nodes[parent]
            .children
            .iter_mut()
            .find(|child| **child == wrapper)
        {
            *slot = root;
        }
        dom.nodes[root].parent = Some(parent);
    }
}

fn is_inherited_property(name: &str) -> bool {
    matches!(
        name,
        "fill"
            | "stroke"
            | "stroke-width"
            | "stroke-dasharray"
            | "stroke-dashoffset"
            | "stroke-linecap"
            | "stroke-linejoin"
            | "stroke-miterlimit"
            | "fill-opacity"
            | "stroke-opacity"
            | "color"
            | "font-size"
            | "font-weight"
            | "font-family"
            | "font-style"
            | "font-variant"
            | "text-anchor"
            | "dominant-baseline"
            | "alignment-baseline"
            | "baseline-shift"
            | "letter-spacing"
            | "word-spacing"
            | "text-decoration"
            | "fill-rule"
            | "clip-rule"
            | "visibility"
            | "stop-color"
            | "stop-opacity"
            | "paint-order"
    )
}

fn initial_value_for_property(name: &str) -> Option<&'static str> {
    match name {
        "fill" => Some("black"),
        "stroke" => Some("none"),
        "stroke-width" => Some("1"),
        "stroke-dasharray" => Some("none"),
        "stroke-dashoffset" => Some("0"),
        "stroke-linecap" => Some("butt"),
        "stroke-linejoin" => Some("miter"),
        "stroke-miterlimit" => Some("4"),
        "opacity" => Some("1"),
        "fill-opacity" => Some("1"),
        "stroke-opacity" => Some("1"),
        "stop-opacity" => Some("1"),
        "color" => Some("black"),
        "font-size" => Some("16px"),
        "font-weight" => Some("normal"),
        "font-family" => Some("sans-serif"),
        "font-style" => Some("normal"),
        "font-variant" => Some("normal"),
        "text-anchor" => Some("start"),
        "dominant-baseline" => Some("auto"),
        "alignment-baseline" => Some("auto"),
        "baseline-shift" => Some("baseline"),
        "letter-spacing" => Some("normal"),
        "word-spacing" => Some("normal"),
        "text-decoration" => Some("none"),
        "display" => Some("inline"),
        "visibility" => Some("visible"),
        "rx" => Some("0"),
        "ry" => Some("0"),
        "stop-color" => Some("black"),
        "fill-rule" => Some("nonzero"),
        "clip-rule" => Some("nonzero"),
        "paint-order" => Some("normal"),
        _ => None,
    }
}

fn inline(svg: &str, theme: Theme, author_css: &str) -> Result<String, ExportError> {
    let mut dom = parse_dom(svg).map_err(ExportError::SvgParse)?;
    let style_texts = collect_style_texts(&mut dom);
    let root_index = dom.root_element;
    let wrapper = add_virtual_scope(&mut dom);
    let original_len = wrapper.unwrap_or(dom.nodes.len());
    let (rules, mut next_inline_order) = compile_rules(&style_texts, author_css, theme);
    let scope = wrapper.or(root_index);
    let theme_base = theme_variables(theme);

    let mut computed_maps: Vec<HashMap<String, String>> = vec![HashMap::new(); dom.nodes.len()];
    let mut computed: Vec<Option<ComputedElement>> = vec![None; dom.nodes.len()];

    let mut order: Vec<usize> = Vec::with_capacity(dom.nodes.len());
    if let Some(wrapper) = wrapper {
        order.push(wrapper);
    }
    order.extend(0..original_len);

    for index in order {
        if !dom.nodes[index].is_element()
            || dom.nodes[index].removed
            || dom.nodes[index].local_tag().eq_ignore_ascii_case("style")
        {
            continue;
        }
        let parent_map = dom
            .element_parent(index)
            .map(|parent| computed_maps[parent].clone())
            .unwrap_or_else(|| theme_base.clone());

        let inline_decls = dom.nodes[index]
            .attr("style")
            .map(|style| {
                let sanitized = sanitize_css(style);
                let chars: Vec<char> = sanitized.chars().collect();
                parse_declarations(&chars, &mut next_inline_order)
            })
            .unwrap_or_default();

        let mut winners: HashMap<String, Candidate> = HashMap::new();

        // SVG presentation attributes are the lowest-priority author
        // declarations.
        for prop in PRESENTATION_PROPS {
            if let Some(value) = dom.nodes[index].attr(prop) {
                consider_candidate(
                    &mut winners,
                    (*prop).to_owned(),
                    Candidate {
                        value: value.to_owned(),
                        important: false,
                        inline: false,
                        spec: Specificity::default(),
                        order: 0,
                    },
                );
            }
        }

        for rule in &rules {
            let mut best_specificity: Option<Specificity> = None;
            for selector in &rule.selectors {
                if match_complex_selector(&dom, index, selector, scope)
                    && best_specificity.is_none_or(|best| selector.specificity > best)
                {
                    best_specificity = Some(selector.specificity);
                }
            }
            let Some(spec) = best_specificity else {
                continue;
            };
            for decl in &rule.declarations {
                consider_candidate(
                    &mut winners,
                    decl.name.clone(),
                    Candidate {
                        value: decl.value.clone(),
                        important: decl.important,
                        inline: false,
                        spec,
                        order: decl.order,
                    },
                );
            }
        }

        for decl in &inline_decls {
            if is_supported_prop(&decl.name) {
                consider_candidate(
                    &mut winners,
                    decl.name.clone(),
                    Candidate {
                        value: decl.value.clone(),
                        important: decl.important,
                        inline: true,
                        spec: Specificity::default(),
                        order: decl.order,
                    },
                );
            }
        }

        // Normal inherited properties from the virtual diagram wrapper
        // (`:scope { fill: ... }`) flow into the SVG root unless the root has
        // its own specified value. Custom properties already flow through the
        // parent custom-property map above.
        if Some(index) == root_index
            && let Some(wrapper) = wrapper
            && let Some(Some(wrapper_element)) = computed.get(wrapper)
        {
            for prop in PRESENTATION_PROPS {
                if !winners.contains_key(*prop)
                    && is_inherited_property(prop)
                    && let Some(value) = wrapper_element.props.get(*prop)
                {
                    consider_candidate(
                        &mut winners,
                        (*prop).to_owned(),
                        Candidate {
                            value: value.clone(),
                            important: false,
                            inline: false,
                            spec: Specificity::default(),
                            order: 0,
                        },
                    );
                }
            }
        }

        let mut new_raw: HashMap<String, String> = HashMap::new();
        for (name, candidate) in &winners {
            if name.starts_with("--") {
                new_raw.insert(name.clone(), candidate.value.clone());
            }
        }

        let mut resolver = CustomResolver {
            new_raw: &new_raw,
            parent: &parent_map,
            cycle_members: find_cycle_members(&new_raw),
            cache: HashMap::new(),
            visiting: Vec::new(),
        };

        let mut custom_map = parent_map.clone();
        let new_keys: Vec<String> = new_raw.keys().cloned().collect();
        for key in &new_keys {
            match resolver.resolve(key) {
                LookupResult::Value(value) => {
                    custom_map.insert(key.clone(), value);
                }
                LookupResult::Missing => {
                    custom_map.remove(key);
                }
            }
        }
        computed_maps[index] = custom_map;

        let mut effective_winners = winners.clone();
        if let Some(font_candidate) = winners.get("font").cloned()
            && let Ok(font_value) = substitute_vars(&font_candidate.value, &mut |variable| {
                resolver.resolve(variable)
            })
        {
            for (longhand, value) in expanded_font_longhands(font_value.trim()) {
                consider_candidate(
                    &mut effective_winners,
                    longhand.to_owned(),
                    Candidate {
                        value,
                        important: font_candidate.important,
                        inline: font_candidate.inline,
                        spec: font_candidate.spec,
                        order: font_candidate.order,
                    },
                );
            }
        }

        let mut props = HashMap::new();
        for (name, candidate) in &effective_winners {
            if name.starts_with("--") || name == "font" {
                continue;
            }
            if let Ok(resolved) =
                substitute_vars(&candidate.value, &mut |variable| resolver.resolve(variable))
            {
                let resolved = resolved.trim();
                if resolved.is_empty() {
                    continue;
                }
                let lower = resolved.to_ascii_lowercase();
                match lower.as_str() {
                    "inherit" => {
                        if !is_inherited_property(name) {
                            props.insert(name.clone(), "inherit".to_owned());
                        }
                    }
                    "unset" | "revert" | "revert-layer" => {}
                    "initial" => {
                        if let Some(initial) = initial_value_for_property(name) {
                            props.insert(name.clone(), initial.to_owned());
                        }
                    }
                    _ => {
                        if is_valid_property_value(name, resolved) {
                            props.insert(name.clone(), resolved.to_owned());
                        }
                    }
                }
            }
        }

        let mut remaining_style_parts = Vec::new();
        for decl in &inline_decls {
            if is_supported_prop(&decl.name) {
                continue;
            }
            if let Ok(resolved) =
                substitute_vars(&decl.value, &mut |variable| resolver.resolve(variable))
            {
                let resolved = resolved.trim();
                if !resolved.is_empty() {
                    remaining_style_parts.push(format!("{}:{}", decl.name, resolved));
                }
            }
        }
        let remaining_style = if remaining_style_parts.is_empty() {
            None
        } else {
            Some(remaining_style_parts.join(";"))
        };

        computed[index] = Some(ComputedElement {
            props,
            remaining_style,
        });
    }

    for index in 0..dom.nodes.len() {
        if !dom.nodes[index].is_element()
            || dom.nodes[index].removed
            || dom.nodes[index].local_tag().eq_ignore_ascii_case("style")
        {
            continue;
        }
        let Some(element) = computed[index].as_ref() else {
            continue;
        };
        for prop in PRESENTATION_PROPS {
            match element.props.get(*prop) {
                Some(value) => {
                    dom.nodes[index].set_attr(prop, value.clone());
                }
                None => {
                    dom.nodes[index].remove_attr(prop);
                }
            }
        }
        dom.nodes[index].remove_attr("style");
        if let Some(style) = &element.remaining_style {
            dom.nodes[index].set_attr("style", style.clone());
        }
    }

    if let (Some(wrapper), Some(root)) = (wrapper, root_index) {
        remove_virtual_scope(&mut dom, wrapper, root);
    }
    Ok(serialize_dom(&dom))
}

#[inline]
fn advance_escape(i: &mut usize, len: usize) {
    *i = (*i + 2).min(len);
}

// Helper used by font shorthand tokenization and size classification.
fn is_font_shorthand_size(token: &str) -> bool {
    let base = token.split('/').next().unwrap_or(token).trim();
    let lower = base.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "xx-small"
            | "x-small"
            | "small"
            | "medium"
            | "large"
            | "x-large"
            | "xx-large"
            | "xxx-large"
            | "smaller"
            | "larger"
    ) || lower.starts_with("calc(")
        || lower.starts_with("min(")
        || lower.starts_with("max(")
        || lower.starts_with("clamp(")
    {
        return true;
    }
    if lower == "0" {
        return true;
    }
    const UNITS: &[&str] = &[
        "px", "em", "rem", "ex", "ch", "vw", "vh", "vmin", "vmax", "cm", "mm", "in", "pt", "pc",
        "q", "%",
    ];
    UNITS.iter().any(|unit| {
        lower
            .strip_suffix(unit)
            .and_then(|number| number.parse::<f64>().ok())
            .is_some_and(|number| number.is_finite())
    })
}

/// Expand the `font` shorthand into the longhands usvg understands.
fn expanded_font_longhands(value: &str) -> Vec<(&'static str, String)> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = value.chars().collect();
    let len = chars.len();
    let mut i = 0usize;
    while i < len {
        while i < len && is_css_whitespace(chars[i]) {
            i += 1;
        }
        if i >= len {
            break;
        }
        let start = i;
        let mut state = ScanState::Code;
        while i < len {
            let ch = chars[i];
            match state {
                ScanState::Code => {
                    if ch == '\\' {
                        advance_escape(&mut i, len);
                        continue;
                    }
                    if ch == '"' {
                        state = ScanState::Double;
                        i += 1;
                        continue;
                    }
                    if ch == '\'' {
                        state = ScanState::Single;
                        i += 1;
                        continue;
                    }
                    if is_css_whitespace(ch) {
                        break;
                    }
                    i += 1;
                }
                ScanState::Single | ScanState::Double => {
                    let quote = if state == ScanState::Single {
                        '\''
                    } else {
                        '"'
                    };
                    if ch == '\\' {
                        advance_escape(&mut i, len);
                        continue;
                    }
                    if ch == quote || ch == '\n' {
                        state = ScanState::Code;
                    }
                    i += 1;
                }
                ScanState::Url => i += 1,
            }
        }
        let end = i.min(len);
        let token: String = chars[start..end].iter().collect();
        if !token.is_empty() {
            tokens.push(token);
        }
    }
    if tokens.is_empty() {
        return Vec::new();
    }

    let Some(size_index) = tokens
        .iter()
        .position(|token| is_font_shorthand_size(token))
    else {
        return Vec::new();
    };

    let mut longhands = Vec::new();
    let mut font_style = None;
    let mut font_weight = None;
    for token in &tokens[..size_index] {
        let lower = token.to_ascii_lowercase();
        if matches!(lower.as_str(), "italic" | "oblique") {
            font_style = Some(lower);
        } else if lower == "normal" {
            // Could be style, variant, weight or stretch; a later explicit
            // token determines the relevant longhand.
        } else if matches!(
            lower.as_str(),
            "bold"
                | "bolder"
                | "lighter"
                | "100"
                | "200"
                | "300"
                | "400"
                | "500"
                | "600"
                | "700"
                | "800"
                | "900"
        ) {
            font_weight = Some(lower);
        }
    }
    let size_token = tokens[size_index].clone();
    let size = size_token
        .split('/')
        .next()
        .unwrap_or(&size_token)
        .to_owned();
    if !size.is_empty() {
        longhands.push(("font-size", size));
    }
    let family = tokens[size_index + 1..].join(" ");
    if !family.is_empty() {
        longhands.push(("font-family", family));
    }
    if let Some(style) = font_style {
        longhands.push(("font-style", style));
    }
    if let Some(weight) = font_weight {
        longhands.push(("font-weight", weight));
    }
    longhands
}

// ---------------------------------------------------------------------------
// Semantic hit-box extraction
// ---------------------------------------------------------------------------

static PART_FONTS: std::sync::LazyLock<resvg::usvg::FontdbResolver> =
    std::sync::LazyLock::new(|| {
        resvg::usvg::FontdbResolver::new(|| {
            let mut db = resvg::usvg::fontdb::Database::new();
            for (_, bytes) in solidraw_layout::bundled_fonts() {
                db.load_font_data(bytes.to_vec());
            }
            db.set_sans_serif_family("Liberation Sans");
            db.set_serif_family("Liberation Sans");
            db.set_cursive_family("Liberation Sans");
            db.set_fantasy_family("Liberation Sans");
            db.set_monospace_family("Liberation Mono");
            db
        })
    });

#[derive(Clone)]
struct PartMeta {
    kind: MermaidPartKind,
    id: String,
    label: Option<String>,
    doc_index: usize,
}

fn semantic_kind(node: &DomNode) -> Option<MermaidPartKind> {
    // Class-diagram notes also carry `pele-node`; prefer the more specific
    // note kind before falling through to node.
    if node.has_class("pele-note") {
        Some(MermaidPartKind::Note)
    } else if node.has_class("pele-cluster") {
        Some(MermaidPartKind::Cluster)
    } else if node.has_class("pele-edge") {
        Some(MermaidPartKind::Edge)
    } else if node.has_class("pele-node") {
        Some(MermaidPartKind::Node)
    } else {
        None
    }
}

fn normalize_label(text: &str) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        None
    } else {
        Some(collapsed)
    }
}

fn round_part_coord(value: f32) -> f64 {
    let rounded = (f64::from(value) * 10_000.0).round() / 10_000.0;
    if rounded == 0.0 { 0.0 } else { rounded }
}

fn parse_viewbox(value: &str) -> Option<(f64, f64, f64, f64)> {
    let numbers: Vec<f64> = value
        .split(|ch: char| ch.is_whitespace() || ch == ',')
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<f64>().ok())
        .collect();
    if numbers.len() == 4 && numbers[2] > 0.0 && numbers[3] > 0.0 {
        Some((numbers[0], numbers[1], numbers[2], numbers[3]))
    } else {
        None
    }
}

fn is_metadata_or_resource_tag(tag: &str) -> bool {
    matches!(
        tag,
        "defs"
            | "title"
            | "desc"
            | "metadata"
            | "style"
            | "symbol"
            | "clippath"
            | "mask"
            | "pattern"
            | "marker"
            | "lineargradient"
            | "radialgradient"
            | "filter"
    )
}

fn is_svg_shape_tag(tag: &str) -> bool {
    matches!(
        tag,
        "rect"
            | "path"
            | "circle"
            | "ellipse"
            | "line"
            | "polyline"
            | "polygon"
            | "text"
            | "image"
            | "use"
    )
}

fn compute_display_visibility(dom: &Dom) -> (Vec<bool>, Vec<bool>) {
    let len = dom.nodes.len();
    let mut display_none = vec![false; len];
    let mut visible = vec![true; len];
    for index in 0..len {
        let node = &dom.nodes[index];
        let parent_display_none = node
            .parent
            .is_some_and(|parent| display_none.get(parent).copied().unwrap_or(false));
        if !node.is_element() {
            display_none[index] = parent_display_none;
            visible[index] = node
                .parent
                .and_then(|parent| visible.get(parent).copied())
                .unwrap_or(true);
            continue;
        }
        let self_display_none = node
            .attr("display")
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("none"));
        display_none[index] = parent_display_none || self_display_none;
        let inherited_visibility = node
            .parent
            .and_then(|parent| visible.get(parent).copied())
            .unwrap_or(true);
        visible[index] = match node
            .attr("visibility")
            .map(|value| value.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("hidden" | "collapse") => false,
            Some("visible") => true,
            _ => inherited_visibility,
        };
    }
    (display_none, visible)
}

/// Remove hidden shape leaves (and hidden subtrees with no visible geometry)
/// from the extraction DOM so they cannot enlarge an ancestor semantic group's
/// usvg bounding box. Containers with an explicitly visible descendant stay.
fn prune_hidden_node(
    dom: &mut Dom,
    index: usize,
    display_none: &[bool],
    visible: &[bool],
) -> (bool, bool) {
    let node = &dom.nodes[index];
    if !node.is_element() {
        return (true, false);
    }
    let tag = node.local_tag().to_ascii_lowercase();
    if is_metadata_or_resource_tag(&tag) {
        return (true, false);
    }
    if display_none[index] {
        return (false, false);
    }
    let children = dom.nodes[index].children.clone();
    let mut kept_children = Vec::with_capacity(children.len());
    let mut has_visible_child = false;
    for child in children {
        let (keep, has_geometry) = prune_hidden_node(dom, child, display_none, visible);
        if keep {
            kept_children.push(child);
            has_visible_child |= has_geometry;
        }
    }
    dom.nodes[index].children = kept_children;
    if !visible[index] {
        if has_visible_child && !is_svg_shape_tag(&tag) {
            (true, true)
        } else {
            (false, false)
        }
    } else if is_svg_shape_tag(&tag) {
        (true, true)
    } else {
        (true, has_visible_child)
    }
}

fn wrap_root_contents(dom: &mut Dom, root: usize, wrapper_id: &str) -> Option<usize> {
    let wrapper = dom.nodes.len();
    let children = std::mem::take(&mut dom.nodes[root].children);
    let root_depth = dom.nodes[root].depth;
    dom.nodes.push(DomNode {
        kind: DomKind::Element,
        tag: "g".to_owned(),
        attrs: vec![("id".to_owned(), wrapper_id.to_owned())],
        children: children.clone(),
        parent: Some(root),
        text: String::new(),
        depth: root_depth + 1,
        removed: false,
    });
    for child in children {
        dom.nodes[child].parent = Some(wrapper);
    }
    dom.nodes[root].children = vec![wrapper];
    Some(wrapper)
}

fn wrap_dom_node(dom: &mut Dom, index: usize, wrapper_id: &str) -> Option<usize> {
    let parent = dom.nodes[index].parent?;
    let wrapper_index = dom.nodes.len();
    let element_depth = dom.nodes[index].depth;
    dom.nodes.push(DomNode {
        kind: DomKind::Element,
        tag: "g".to_owned(),
        attrs: vec![("id".to_owned(), wrapper_id.to_owned())],
        children: vec![index],
        parent: Some(parent),
        text: String::new(),
        depth: element_depth,
        removed: false,
    });
    let node_parent = dom.nodes[index].parent;
    dom.nodes[index].parent = Some(wrapper_index);
    if node_parent != Some(parent) {
        return None;
    }
    if let Some(child_slot) = dom.nodes[parent]
        .children
        .iter_mut()
        .find(|child| **child == index)
    {
        *child_slot = wrapper_index;
    }
    Some(wrapper_index)
}

fn extract_parts(inlined_svg: &str) -> Result<Vec<MermaidPart>, String> {
    let mut dom = parse_dom(inlined_svg)?;
    let initial_len = dom.nodes.len();
    let mut id_counts: HashMap<String, usize> = HashMap::new();
    for node in &dom.nodes {
        if node.is_element()
            && let Some(id) = node.attr("id")
        {
            *id_counts.entry(id.to_owned()).or_default() += 1;
        }
    }

    let (display_none, visible) = compute_display_visibility(&dom);
    if let Some(root) = dom.root_element {
        let _ = prune_hidden_node(&mut dom, root, &display_none, &visible);
    }

    // Edge labels live in sibling `g.pele-edge-label` groups keyed by the same
    // `data-id`, outside the edge's own geometry.
    let mut edge_labels: HashMap<String, String> = HashMap::new();
    for index in 0..initial_len {
        let node = &dom.nodes[index];
        if !node.is_element()
            || !node.has_class("pele-edge-label")
            || display_none[index]
            || !visible[index]
        {
            continue;
        }
        let id = node
            .attr("data-id")
            .filter(|value| !value.is_empty())
            .or_else(|| node.attr("id").filter(|value| !value.is_empty()));
        if let Some(id) = id.map(str::to_owned) {
            let mut text = String::new();
            collect_text(&dom, index, &mut text);
            if let Some(label) = normalize_label(&text) {
                edge_labels.entry(id).or_insert(label);
            }
        }
    }

    // Map the root's viewBox into extraction coordinates. usvg maps the
    // viewBox onto width/height; swap in the viewBox dimensions so bounds are
    // in SVG user units, then add the viewBox min-offset back later.
    let (offset_x, offset_y) = if let Some(root) = dom.root_element {
        if let Some(vb) = dom.nodes[root]
            .attr("viewBox")
            .or_else(|| dom.nodes[root].attr("viewbox"))
            .and_then(parse_viewbox)
        {
            dom.nodes[root].set_attr("width", format!("{}", vb.2));
            dom.nodes[root].set_attr("height", format!("{}", vb.3));
            (vb.0, vb.1)
        } else {
            (0.0, 0.0)
        }
    } else {
        (0.0, 0.0)
    };

    let mut used_ids: HashSet<String> = HashSet::new();
    let mut counter = 0usize;
    let mut meta_by_usvg_id: HashMap<String, PartMeta> = HashMap::new();

    for index in 0..initial_len {
        if !dom.nodes[index].is_element()
            || dom.nodes[index].removed
            || display_none[index]
            || !visible[index]
        {
            continue;
        }
        let Some(kind) = semantic_kind(&dom.nodes[index]) else {
            continue;
        };
        let id = dom.nodes[index]
            .attr("data-id")
            .filter(|value| !value.is_empty())
            .or_else(|| {
                dom.nodes[index]
                    .attr("id")
                    .filter(|value| !value.is_empty())
            })
            .map(str::to_owned);
        let Some(id) = id else {
            continue;
        };
        let edge_label = if kind == MermaidPartKind::Edge {
            edge_labels.get(&id).cloned()
        } else {
            None
        };
        let label = edge_label.or_else(|| {
            dom.nodes[index]
                .attr("data-label")
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    dom.nodes[index]
                        .attr("aria-label")
                        .filter(|value| !value.is_empty())
                })
                .map(str::to_owned)
                .or_else(|| {
                    let mut text = String::new();
                    collect_text(&dom, index, &mut text);
                    normalize_label(&text)
                })
        });

        // Wrap the semantic element in a unique `<g>` so usvg always preserves
        // an id for correlation without replacing an existing id that may be
        // referenced by `url(#...)` or `<use>`. The SVG root itself cannot be
        // wrapped, so wrap its contents instead (usvg ignores an id on `<svg>`).
        let usvg_id = loop {
            let candidate = format!("__solidraw_part_{counter}");
            counter += 1;
            if !id_counts.contains_key(&candidate) && !used_ids.contains(&candidate) {
                let wrapped = if dom.is_root(index) {
                    wrap_root_contents(&mut dom, index, &candidate).is_some()
                } else {
                    wrap_dom_node(&mut dom, index, &candidate).is_some()
                };
                if wrapped {
                    break candidate;
                }
            }
            if counter > initial_len + 1024 {
                break String::new();
            }
        };
        if usvg_id.is_empty() {
            continue;
        }
        used_ids.insert(usvg_id.clone());
        meta_by_usvg_id.insert(
            usvg_id,
            PartMeta {
                kind,
                id,
                label,
                doc_index: index,
            },
        );
    }

    if meta_by_usvg_id.is_empty() {
        return Ok(Vec::new());
    }

    let rewritten = serialize_dom(&dom);
    let options = resvg::usvg::Options {
        font_family: "Liberation Sans".to_owned(),
        ..resvg::usvg::Options::default()
    };
    let resolvers = resvg::usvg::Resolvers {
        font: &*PART_FONTS,
        image_href: resvg::usvg::ImageHrefResolver {
            resolve_data: resvg::usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    let tree = resvg::usvg::Tree::from_str(&rewritten, &options, &resolvers)
        .map_err(|error| error.to_string())?;

    let mut found: Vec<(PartMeta, Rect)> = Vec::new();
    collect_usvg_parts(tree.root(), &meta_by_usvg_id, &mut found);
    for (_, rect) in &mut found {
        rect.x += offset_x;
        rect.y += offset_y;
    }
    let rank = |kind: MermaidPartKind| match kind {
        MermaidPartKind::Node | MermaidPartKind::Note => 0u8,
        MermaidPartKind::Edge => 1u8,
        MermaidPartKind::Cluster => 2u8,
    };
    found.sort_by(|(a_meta, a_rect), (b_meta, b_rect)| {
        let rank_order = rank(a_meta.kind).cmp(&rank(b_meta.kind));
        if rank_order != std::cmp::Ordering::Equal {
            return rank_order;
        }
        if a_meta.kind == MermaidPartKind::Cluster {
            let a_area = a_rect.w * a_rect.h;
            let b_area = b_rect.w * b_rect.h;
            let area_order = a_area
                .partial_cmp(&b_area)
                .unwrap_or(std::cmp::Ordering::Equal);
            if area_order != std::cmp::Ordering::Equal {
                return area_order;
            }
        }
        b_meta.doc_index.cmp(&a_meta.doc_index)
    });
    Ok(found
        .into_iter()
        .map(|(meta, rect)| MermaidPart {
            kind: meta.kind,
            id: meta.id,
            label: meta.label,
            rect,
        })
        .collect())
}

fn collect_usvg_parts(
    group: &resvg::usvg::Group,
    meta: &HashMap<String, PartMeta>,
    out: &mut Vec<(PartMeta, Rect)>,
) {
    if let Some(found) = meta.get(group.id())
        && let Some(bbox) = group.abs_bounding_box()
    {
        out.push((
            found.clone(),
            Rect::new(
                round_part_coord(bbox.x()),
                round_part_coord(bbox.y()),
                round_part_coord(bbox.width()),
                round_part_coord(bbox.height()),
            ),
        ));
    }
    for child in group.children() {
        match child {
            resvg::usvg::Node::Group(child_group) => {
                collect_usvg_parts(child_group, meta, out);
            }
            other => {
                if let Some(found) = meta.get(other.id())
                    && let Some(bbox) = other.abs_bounding_box()
                {
                    out.push((
                        found.clone(),
                        Rect::new(
                            round_part_coord(bbox.x()),
                            round_part_coord(bbox.y()),
                            round_part_coord(bbox.width()),
                            round_part_coord(bbox.height()),
                        ),
                    ));
                }
            }
        }
    }
}
