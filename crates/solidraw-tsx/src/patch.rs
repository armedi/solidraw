//! Format-preserving byte-span TSX patching.
//!
//! The patcher is deliberately source-first: it parses TSX with `oxc_parser` to
//! resolve exact JSX byte spans, plans surgical byte-range replacements against
//! the original source, and never pretty-prints the file. Unrelated bytes,
//! comments, imports, and formatting therefore survive untouched. A post-patch
//! parse verifies the result can never become syntactically invalid TSX.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_parser::{ParseOptions, Source};
use oxc_span::{GetSpan, Span};
use oxc_syntax::operator::UnaryOperator;
use serde::{Deserialize, Serialize};
use solidraw_core::{ElementKind, SourceLoc};
use thiserror::Error;

use crate::transform::{render_diagnostics, source_type_for};

/// A literal value written by [`PatchOp::SetLiteralProp`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PropPatchValue {
    /// JS `null`.
    Null,
    /// A boolean literal.
    Bool(bool),
    /// A finite numeric literal.
    Number(f64),
    /// A string literal.
    String(String),
    /// An array of literal values.
    Array(Vec<PropPatchValue>),
    /// An object of literal values.
    Object(BTreeMap<String, PropPatchValue>),
}

impl From<bool> for PropPatchValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<f64> for PropPatchValue {
    fn from(value: f64) -> Self {
        Self::Number(value)
    }
}

impl From<f32> for PropPatchValue {
    fn from(value: f32) -> Self {
        Self::Number(f64::from(value))
    }
}

macro_rules! prop_patch_int {
    ($($ty:ty),* $(,)?) => {
        $(
            impl From<$ty> for PropPatchValue {
                fn from(value: $ty) -> Self {
                    Self::Number(value as f64)
                }
            }
        )*
    };
}

prop_patch_int!(i8, i16, i32, i64, isize, u8, u16, u32, u64, usize);

impl From<&str> for PropPatchValue {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

impl From<String> for PropPatchValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<Vec<PropPatchValue>> for PropPatchValue {
    fn from(value: Vec<PropPatchValue>) -> Self {
        Self::Array(value)
    }
}

impl From<BTreeMap<String, PropPatchValue>> for PropPatchValue {
    fn from(value: BTreeMap<String, PropPatchValue>) -> Self {
        Self::Object(value)
    }
}

/// One semantic canvas edit that can be translated into a surgical TSX patch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PatchOp {
    /// Reorder literal JSX child elements inside a layout container.
    ReorderChild {
        /// The container element's source span.
        container: SourceLoc,
        /// Current index among literal child elements.
        from_index: usize,
        /// Final index among literal child elements.
        to_index: usize,
    },
    /// Insert or update a literal JSX prop on an element.
    SetLiteralProp {
        /// The target element's source span.
        target: SourceLoc,
        /// Prop name.
        name: String,
        /// Literal prop value.
        value: PropPatchValue,
    },
    /// Remove a prop from a literal JSX element.
    RemoveProp {
        /// The target element's source span.
        target: SourceLoc,
        /// Prop name.
        name: String,
    },
    /// Move a literal JSX node into a `<canvas>` with explicit `x`/`y`.
    DetachToCanvas {
        /// The node to move.
        target: SourceLoc,
        /// Destination `<canvas>` element.
        canvas: SourceLoc,
        /// Explicit absolute x coordinate.
        x: f64,
        /// Explicit absolute y coordinate.
        y: f64,
    },
    /// Replace the literal text children of a text-bearing element.
    SetTextContent {
        /// The target element's source span.
        target: SourceLoc,
        /// New literal text.
        text: String,
    },
    /// Insert a new literal JSX child into a container.
    InsertChild {
        /// Parent element's source span.
        parent: SourceLoc,
        /// Child element index, or `None` to append.
        index: Option<usize>,
        /// JSX source for the new child.
        jsx: String,
    },
    /// Remove a literal JSX node.
    DeleteNode {
        /// The target element's source span.
        target: SourceLoc,
    },
}

/// Errors returned while planning or applying a source patch.
#[derive(Clone, Debug, PartialEq, Error)]
pub enum PatchError {
    /// The input TSX could not be parsed.
    #[error("failed to parse {file}: {message}")]
    Parse {
        /// File name, for diagnostics.
        file: String,
        /// Rendered oxc diagnostics.
        message: String,
    },
    /// No JSX element matched the requested source span.
    #[error("no JSX element at {0:?}")]
    TargetNotFound(SourceLoc),
    /// The target or one of its values is code-owned/dynamic.
    #[error("dynamic expression at {loc:?}: {reason}")]
    DynamicExpression {
        /// Location associated with the refusal.
        loc: SourceLoc,
        /// Human-readable reason.
        reason: String,
    },
    /// The target exists but is not valid for this operation.
    #[error("invalid patch target at {loc:?}: {reason}")]
    InvalidTarget {
        /// Location associated with the refusal.
        loc: SourceLoc,
        /// Human-readable reason.
        reason: String,
    },
    /// A child index was outside the container's child list.
    #[error("child index {index} out of bounds for {len} children")]
    IndexOutOfBounds {
        /// Requested index.
        index: usize,
        /// Available child count.
        len: usize,
    },
    /// A prop name or value could not be represented as a literal.
    #[error("invalid value for `{name}`: {reason}")]
    InvalidValue {
        /// Prop name.
        name: String,
        /// Human-readable reason.
        reason: String,
    },
    /// Inserted JSX was malformed or not a single literal element.
    #[error("invalid JSX: {message}")]
    InvalidJsx {
        /// Parser or validation error.
        message: String,
    },
    /// Two planned byte edits overlapped in an unsafe way.
    #[error("conflicting edits {first:?} and {second:?}")]
    ConflictingEdits {
        /// First byte range.
        first: (u32, u32),
        /// Second byte range.
        second: (u32, u32),
    },
    /// The patched output failed the post-condition parse check.
    #[error("patched TSX failed verification: {message}")]
    PostCondition {
        /// Parser diagnostics.
        message: String,
    },
}

/// Input accepted by the patch entry points: a single op, a slice, a `Vec`,
/// or an array of ops, by value or by reference.
pub trait ApplyPatchInput {
    /// Borrow the operations as a slice.
    fn patch_ops(&self) -> &[PatchOp];
}

impl ApplyPatchInput for PatchOp {
    fn patch_ops(&self) -> &[PatchOp] {
        std::slice::from_ref(self)
    }
}

impl ApplyPatchInput for [PatchOp] {
    fn patch_ops(&self) -> &[PatchOp] {
        self
    }
}

impl ApplyPatchInput for Vec<PatchOp> {
    fn patch_ops(&self) -> &[PatchOp] {
        self
    }
}

impl<const N: usize> ApplyPatchInput for [PatchOp; N] {
    fn patch_ops(&self) -> &[PatchOp] {
        self
    }
}

impl<T: ApplyPatchInput + ?Sized> ApplyPatchInput for &T {
    fn patch_ops(&self) -> &[PatchOp] {
        (**self).patch_ops()
    }
}

/// Apply one or more patch operations to TSX source.
pub fn apply_patch(source: &str, input: impl ApplyPatchInput) -> Result<String, PatchError> {
    apply_patches(source, input)
}

/// Apply a batch of patch operations whose `SourceLoc`s all refer to the
/// original source passed in.
pub fn apply_patches(source: &str, input: impl ApplyPatchInput) -> Result<String, PatchError> {
    let ops = input.patch_ops();
    if ops.is_empty() {
        return Ok(source.to_owned());
    }
    let file = ops
        .iter()
        .find_map(|op| op.primary_loc().map(|loc| loc.file.clone()))
        .filter(|file| !file.is_empty())
        .unwrap_or_else(|| "input.tsx".to_owned());
    let context = PatchContext::new(source, file.clone())?;
    let mut edits = Vec::new();
    for op in ops {
        edits.extend(context.plan(op)?);
    }
    let normalized = normalize_edits(edits)?;
    let mut output = source.to_owned();
    for edit in normalized {
        if edit.start > edit.end
            || edit.end > output.len()
            || !output.is_char_boundary(edit.start)
            || !output.is_char_boundary(edit.end)
        {
            return Err(PatchError::PostCondition {
                message: format!("invalid edit range {}..{}", edit.start, edit.end),
            });
        }
        output.replace_range(edit.start..edit.end, &edit.replacement);
    }
    verify_tsx(&output, &file)?;
    Ok(output)
}

/// Alias for [`apply_patches`].
pub fn apply_patch_ops(source: &str, input: impl ApplyPatchInput) -> Result<String, PatchError> {
    apply_patches(source, input)
}

/// Alias for [`apply_patches`].
pub fn patch_tsx(source: &str, input: impl ApplyPatchInput) -> Result<String, PatchError> {
    apply_patches(source, input)
}

/// Apply a batch of patch operations inside the `patch` module namespace.
pub fn apply(source: &str, input: impl ApplyPatchInput) -> Result<String, PatchError> {
    apply_patches(source, input)
}

/// Generate a readable, file-unique `id` candidate for a base label.
///
/// The returned id is a lowercase slug and is checked against literal
/// `id`/`from`/`to` values already present in `source`, returning the first
/// unused `base`, `base-2`, `base-3`, … candidate.
pub fn generate_readable_id(source: &str, base: &str) -> String {
    let context = match PatchContext::new(source, "input.tsx".to_owned()) {
        Ok(context) => context,
        Err(_) => return slugify(base, "node"),
    };
    let base = slugify(base, "node");
    context.unique_id(&base)
}

impl PatchOp {
    fn primary_loc(&self) -> Option<&SourceLoc> {
        match self {
            PatchOp::ReorderChild { container, .. } => Some(container),
            PatchOp::SetLiteralProp { target, .. }
            | PatchOp::RemoveProp { target, .. }
            | PatchOp::SetTextContent { target, .. }
            | PatchOp::DeleteNode { target } => Some(target),
            PatchOp::DetachToCanvas { target, .. } => Some(target),
            PatchOp::InsertChild { parent, .. } => Some(parent),
        }
    }
}

// ---------------------------------------------------------------------------
// Parsed source index
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct AttrInfo {
    span: Span,
    name: Option<String>,
    value: AttrValue,
}

#[derive(Clone, Debug)]
enum AttrValue {
    Bare,
    Quoted {
        span: Span,
        string_value: Option<String>,
    },
    Container {
        expr_span: Span,
        literal: bool,
        string_value: Option<String>,
    },
    Jsx,
}

#[derive(Clone, Debug)]
enum ChildKind {
    Text(Span),
    Comment(Span),
    Expr { span: Span, literal: bool },
    Element(Span),
    Fragment(Span),
    Spread(Span),
}

impl ChildKind {
    fn span(&self) -> Span {
        match self {
            ChildKind::Text(span)
            | ChildKind::Comment(span)
            | ChildKind::Fragment(span)
            | ChildKind::Spread(span) => *span,
            ChildKind::Expr { span, .. } => *span,
            ChildKind::Element(span) => *span,
        }
    }
}

#[derive(Clone, Debug)]
struct ElementInfo {
    span: Span,
    tag: Option<ElementKind>,
    name: String,
    open_span: Span,
    close_span: Option<Span>,
    head_end: u32,
    attrs: Vec<AttrInfo>,
    children: Vec<ChildKind>,
    parent: Option<usize>,
    dynamic_context: bool,
}

#[derive(Clone, Debug)]
struct Index {
    elements: Vec<ElementInfo>,
    span_map: HashMap<(u32, u32), usize>,
    ids: BTreeSet<String>,
}

impl Index {
    fn lookup_span(&self, span: Span) -> Option<usize> {
        self.span_map.get(&(span.start, span.end)).copied()
    }

    fn direct_element_children(&self, idx: usize) -> Vec<(Span, usize)> {
        let mut result = Vec::new();
        for child in &self.elements[idx].children {
            if let ChildKind::Element(span) = child
                && let Some(child_idx) = self.lookup_span(*span)
            {
                result.push((*span, child_idx));
            }
        }
        result
    }

    fn subtree_has_dynamic_children(&self, idx: usize) -> bool {
        for child in &self.elements[idx].children {
            match child {
                ChildKind::Text(_) | ChildKind::Comment(_) => {}
                ChildKind::Expr { literal, .. } => {
                    if !literal {
                        return true;
                    }
                }
                ChildKind::Fragment(_) | ChildKind::Spread(_) => return true,
                ChildKind::Element(span) => {
                    if let Some(child_idx) = self.lookup_span(*span) {
                        let el = &self.elements[child_idx];
                        if el.tag.is_none() || self.subtree_has_dynamic_children(child_idx) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }
}

struct IndexBuilder {
    elements: Vec<ElementInfo>,
    stack: Vec<usize>,
    expr_depth: usize,
    component_depth: usize,
}

impl<'a> Visit<'a> for IndexBuilder {
    fn visit_jsx_element(&mut self, el: &JSXElement<'a>) {
        let idx = self.elements.len();
        let parent = self.stack.last().copied();
        let dynamic_context = self.expr_depth > 0 || self.component_depth > 0;
        let opening = &el.opening_element;
        let (tag, name, name_span) = tag_info(&opening.name);
        let head_end = opening
            .type_arguments
            .as_ref()
            .map(|args| args.span.end)
            .unwrap_or(name_span.end);
        let attrs = opening
            .attributes
            .iter()
            .map(|item| match item {
                JSXAttributeItem::SpreadAttribute(spread) => AttrInfo {
                    span: spread.span,
                    name: None,
                    value: AttrValue::Bare,
                },
                JSXAttributeItem::Attribute(attr) => {
                    let name = match &attr.name {
                        JSXAttributeName::Identifier(ident) => Some(ident.name.as_str().to_owned()),
                        JSXAttributeName::NamespacedName(ns) => Some(format!(
                            "{}:{}",
                            ns.namespace.name.as_str(),
                            ns.name.name.as_str()
                        )),
                    };
                    let value = match &attr.value {
                        None => AttrValue::Bare,
                        Some(JSXAttributeValue::StringLiteral(lit)) => AttrValue::Quoted {
                            span: lit.span,
                            string_value: lit.value.as_str().map(ToOwned::to_owned),
                        },
                        Some(JSXAttributeValue::ExpressionContainer(container)) => {
                            match container.expression.as_expression() {
                                Some(expr) => AttrValue::Container {
                                    expr_span: expr.span(),
                                    literal: is_literal_expression(expr),
                                    string_value: string_literal_value(expr),
                                },
                                None => AttrValue::Container {
                                    expr_span: container.span,
                                    literal: false,
                                    string_value: None,
                                },
                            }
                        }
                        Some(JSXAttributeValue::Element(_))
                        | Some(JSXAttributeValue::Fragment(_)) => AttrValue::Jsx,
                    };
                    AttrInfo {
                        span: attr.span,
                        name,
                        value,
                    }
                }
            })
            .collect();
        let children = el
            .children
            .iter()
            .map(|child| match child {
                JSXChild::Text(text) => ChildKind::Text(text.span),
                JSXChild::ExpressionContainer(container) => {
                    match container.expression.as_expression() {
                        Some(expr) => ChildKind::Expr {
                            span: container.span,
                            literal: is_literal_expression(expr),
                        },
                        None => ChildKind::Comment(container.span),
                    }
                }
                JSXChild::Element(element) => ChildKind::Element(element.span),
                JSXChild::Fragment(fragment) => ChildKind::Fragment(fragment.span),
                JSXChild::Spread(spread) => ChildKind::Spread(spread.span),
            })
            .collect();
        let close_span = el.closing_element.as_ref().map(|closing| closing.span);
        self.elements.push(ElementInfo {
            span: el.span,
            tag,
            name,
            open_span: opening.span,
            close_span,
            head_end,
            attrs,
            children,
            parent,
            dynamic_context,
        });
        self.stack.push(idx);
        let is_component = tag.is_none();
        if is_component {
            self.component_depth += 1;
        }
        walk::walk_jsx_element(self, el);
        if is_component {
            self.component_depth -= 1;
        }
        self.stack.pop();
    }

    fn visit_jsx_expression_container(&mut self, container: &JSXExpressionContainer<'a>) {
        if container.expression.is_expression() {
            self.expr_depth += 1;
            walk::walk_jsx_expression_container(self, container);
            self.expr_depth -= 1;
        } else {
            walk::walk_jsx_expression_container(self, container);
        }
    }
}

fn tag_info(name: &JSXElementName<'_>) -> (Option<ElementKind>, String, Span) {
    match name {
        JSXElementName::Identifier(ident) => {
            let text = ident.name.as_str().to_owned();
            (ElementKind::from_tag(&text), text, ident.span)
        }
        JSXElementName::IdentifierReference(ident) => {
            let text = ident.name.as_str().to_owned();
            (ElementKind::from_tag(&text), text, ident.span)
        }
        JSXElementName::NamespacedName(namespaced) => {
            let text = format!(
                "{}:{}",
                namespaced.namespace.name.as_str(),
                namespaced.name.name.as_str()
            );
            (None, text, namespaced.span)
        }
        JSXElementName::MemberExpression(member) => (None, "Component".to_owned(), member.span),
        JSXElementName::ThisExpression(this) => (None, "this".to_owned(), this.span),
    }
}

fn string_literal_value(expr: &Expression<'_>) -> Option<String> {
    match expr {
        Expression::StringLiteral(lit) => lit.value.as_str().map(ToOwned::to_owned),
        Expression::TemplateLiteral(template)
            if template.expressions.is_empty() && template.quasis.len() == 1 =>
        {
            template.quasis[0]
                .value
                .cooked
                .as_ref()
                .and_then(|value| value.as_str().map(ToOwned::to_owned))
        }
        _ => None,
    }
}

fn is_literal_expression(expr: &Expression<'_>) -> bool {
    match expr {
        Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::StringLiteral(_) => true,
        Expression::TemplateLiteral(template) => template.expressions.is_empty(),
        Expression::UnaryExpression(unary) => {
            matches!(
                unary.operator,
                UnaryOperator::UnaryNegation | UnaryOperator::UnaryPlus
            ) && matches!(unary.argument, Expression::NumericLiteral(_))
        }
        Expression::ArrayExpression(array) => array
            .elements
            .iter()
            .all(|element| element.as_expression().is_some_and(is_literal_expression)),
        Expression::ObjectExpression(object) => object.properties.iter().all(|property| {
            let ObjectPropertyKind::ObjectProperty(property) = property else {
                return false;
            };
            if property.shorthand {
                return false;
            }
            let key_is_static = matches!(
                property.key,
                PropertyKey::StaticIdentifier(_)
                    | PropertyKey::StaticStringLiteral(_)
                    | PropertyKey::StaticNumericLiteral(_)
            );
            key_is_static && is_literal_expression(&property.value)
        }),
        Expression::ParenthesizedExpression(paren) => is_literal_expression(&paren.expression),
        Expression::TSAsExpression(as_expr) => is_literal_expression(&as_expr.expression),
        Expression::TSSatisfiesExpression(satisfies) => {
            is_literal_expression(&satisfies.expression)
        }
        Expression::TSNonNullExpression(non_null) => is_literal_expression(&non_null.expression),
        Expression::TSTypeAssertion(assertion) => is_literal_expression(&assertion.expression),
        _ => false,
    }
}

fn build_index(source: &str, file: &str) -> Result<Index, PatchError> {
    let allocator = Allocator::default();
    let source_type = source_type_for(file);
    let parsed =
        Source::from_str(source, source_type, &allocator).parse_with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        });
    if !parsed.diagnostics.is_empty() {
        return Err(PatchError::Parse {
            file: file.to_owned(),
            message: render_diagnostics(parsed.diagnostics, source),
        });
    }
    let mut builder = IndexBuilder {
        elements: Vec::new(),
        stack: Vec::new(),
        expr_depth: 0,
        component_depth: 0,
    };
    builder.visit_program(&parsed.program);
    let mut span_map = HashMap::new();
    for (idx, element) in builder.elements.iter().enumerate() {
        span_map.insert((element.span.start, element.span.end), idx);
    }
    let mut ids = BTreeSet::new();
    for element in &builder.elements {
        for attr in &element.attrs {
            let Some(name) = attr.name.as_deref() else {
                continue;
            };
            if !matches!(name, "id" | "from" | "to") {
                continue;
            }
            let value = match &attr.value {
                AttrValue::Quoted { string_value, .. }
                | AttrValue::Container { string_value, .. } => string_value.clone(),
                _ => None,
            };
            if let Some(value) = value {
                ids.insert(value);
            }
        }
    }
    Ok(Index {
        elements: builder.elements,
        span_map,
        ids,
    })
}

// ---------------------------------------------------------------------------
// Planning context and edits
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Edit {
    start: usize,
    end: usize,
    replacement: String,
}

struct PatchContext<'s> {
    source: &'s str,
    index: Index,
}

impl<'s> PatchContext<'s> {
    fn new(source: &'s str, file: String) -> Result<Self, PatchError> {
        let index = build_index(source, &file)?;
        let _ = file;
        Ok(Self { source, index })
    }

    fn element_at(&self, loc: &SourceLoc) -> Result<usize, PatchError> {
        let start = loc.start_byte as usize;
        let end = loc.end_byte as usize;
        if start > end || end > self.source.len() {
            return Err(PatchError::TargetNotFound(loc.clone()));
        }
        self.index
            .span_map
            .get(&(loc.start_byte, loc.end_byte))
            .copied()
            .ok_or_else(|| PatchError::TargetNotFound(loc.clone()))
    }

    fn editable_element(&self, loc: &SourceLoc) -> Result<usize, PatchError> {
        let idx = self.element_at(loc)?;
        let element = &self.index.elements[idx];
        if element.tag.is_none() {
            return Err(PatchError::DynamicExpression {
                loc: loc.clone(),
                reason: format!("`<{}>` is a component or dynamic node", element.name),
            });
        }
        if element.dynamic_context {
            return Err(PatchError::DynamicExpression {
                loc: loc.clone(),
                reason: "element is inside a dynamic expression or component child".to_owned(),
            });
        }
        Ok(idx)
    }

    fn unique_id(&self, base: &str) -> String {
        let mut candidate = base.to_owned();
        if !self.index.ids.contains(&candidate) {
            return candidate;
        }
        let mut suffix = 2usize;
        loop {
            candidate = format!("{base}-{suffix}");
            if !self.index.ids.contains(&candidate) {
                return candidate;
            }
            suffix += 1;
        }
    }

    fn plan(&self, op: &PatchOp) -> Result<Vec<Edit>, PatchError> {
        match op {
            PatchOp::ReorderChild {
                container,
                from_index,
                to_index,
            } => self.plan_reorder(container, *from_index, *to_index),
            PatchOp::SetLiteralProp {
                target,
                name,
                value,
            } => {
                let idx = self.editable_element(target)?;
                validate_prop_name(name)?;
                self.set_prop_edits(idx, name, value, target)
            }
            PatchOp::RemoveProp { target, name } => {
                let idx = self.editable_element(target)?;
                validate_prop_name(name)?;
                self.remove_prop_edits(idx, name, target)
            }
            PatchOp::DetachToCanvas {
                target,
                canvas,
                x,
                y,
            } => self.plan_detach(target, canvas, *x, *y),
            PatchOp::SetTextContent { target, text } => self.plan_text(target, text),
            PatchOp::InsertChild { parent, index, jsx } => self.plan_insert(parent, *index, jsx),
            PatchOp::DeleteNode { target } => self.plan_delete(target),
        }
    }

    fn plan_reorder(
        &self,
        container_loc: &SourceLoc,
        from_index: usize,
        to_index: usize,
    ) -> Result<Vec<Edit>, PatchError> {
        let container_idx = self.editable_element(container_loc)?;
        let container = &self.index.elements[container_idx];
        let tag = container.tag.expect("intrinsic checked");
        if !tag.is_layout_container() {
            return Err(PatchError::InvalidTarget {
                loc: container_loc.clone(),
                reason: format!("`<{tag}>` is not a layout container"),
            });
        }
        let Some(close_span) = container.close_span else {
            return Err(PatchError::IndexOutOfBounds {
                index: from_index,
                len: 0,
            });
        };
        let elements = self.index.direct_element_children(container_idx);
        for (_, idx) in &elements {
            let child = &self.index.elements[*idx];
            if child.tag.is_none() || self.index.subtree_has_dynamic_children(*idx) {
                return Err(PatchError::DynamicExpression {
                    loc: container_loc.clone(),
                    reason: format!(
                        "container has dynamic child `<{}>`; reordering is unsafe",
                        child.name
                    ),
                });
            }
        }
        for child in &container.children {
            match child {
                ChildKind::Expr { literal, .. } if *literal => {}
                ChildKind::Expr { .. } => {
                    return Err(PatchError::DynamicExpression {
                        loc: container_loc.clone(),
                        reason: "container has a dynamic expression child".to_owned(),
                    });
                }
                ChildKind::Fragment(_) | ChildKind::Spread(_) => {
                    return Err(PatchError::DynamicExpression {
                        loc: container_loc.clone(),
                        reason: "container has a fragment or spread child".to_owned(),
                    });
                }
                ChildKind::Text(span)
                    if !self.source[span.start as usize..span.end as usize]
                        .trim()
                        .is_empty() =>
                {
                    return Err(PatchError::InvalidTarget {
                        loc: container_loc.clone(),
                        reason: "container has significant raw text children".to_owned(),
                    });
                }
                _ => {}
            }
        }
        let len = elements.len();
        if from_index >= len {
            return Err(PatchError::IndexOutOfBounds {
                index: from_index,
                len,
            });
        }
        if to_index >= len {
            return Err(PatchError::IndexOutOfBounds {
                index: to_index,
                len,
            });
        }
        if from_index == to_index {
            return Ok(Vec::new());
        }
        let inner_start = container.open_span.end as usize;
        let inner_end = close_span.start as usize;
        if inner_start > inner_end || inner_end > self.source.len() || elements.is_empty() {
            return Err(PatchError::InvalidTarget {
                loc: container_loc.clone(),
                reason: "container has malformed child spans".to_owned(),
            });
        }
        let mut units = Vec::with_capacity(len);
        for (span, _) in &elements {
            let mut start = span.start as usize;
            let mut end = span.end as usize;
            let line_start = line_start_before(self.source, start);
            if line_start >= inner_start && all_horiz_ws(&self.source[line_start..start]) {
                start = line_start;
            }
            // Attach contiguous leading comments that are immediately above the
            // element (without a blank line separating them).
            if let Some(child_pos) = container
                .children
                .iter()
                .position(|child| matches!(child, ChildKind::Element(s) if *s == *span))
            {
                let mut cursor = child_pos;
                while cursor > 0 {
                    let prev = &container.children[cursor - 1];
                    match prev {
                        ChildKind::Comment(comment_span) => {
                            let c_start = comment_span.start as usize;
                            let c_end = comment_span.end as usize;
                            let gap = &self.source[c_end..start];
                            if gap.matches('\n').count() <= 1 && all_whitespace(gap) {
                                let c_line_start = line_start_before(self.source, c_start);
                                if c_line_start >= inner_start
                                    && all_horiz_ws(&self.source[c_line_start..c_start])
                                {
                                    start = c_line_start;
                                } else {
                                    start = c_start;
                                }
                                cursor -= 1;
                            } else {
                                break;
                            }
                        }
                        ChildKind::Text(text_span) => {
                            let raw =
                                &self.source[text_span.start as usize..text_span.end as usize];
                            let gap_newlines = raw.matches('\n').count();
                            if raw.chars().all(char::is_whitespace) && gap_newlines <= 1 {
                                cursor -= 1;
                            } else {
                                break;
                            }
                        }
                        _ => break,
                    }
                }
            }
            // Attach a trailing same-line comment to the element.
            if let Some(span_idx) = container
                .children
                .iter()
                .position(|child| matches!(child, ChildKind::Element(s) if *s == *span))
            {
                let mut cursor = span_idx + 1;
                while cursor < container.children.len() {
                    match &container.children[cursor] {
                        ChildKind::Comment(comment_span) => {
                            let c_start = comment_span.start as usize;
                            let between = &self.source[end..c_start];
                            if all_horiz_ws(between) && c_start <= line_end_at(self.source, end) {
                                end = comment_span.end as usize;
                                cursor += 1;
                            } else {
                                break;
                            }
                        }
                        ChildKind::Text(text_span) => {
                            let raw =
                                &self.source[text_span.start as usize..text_span.end as usize];
                            if raw.contains('\n') {
                                break;
                            }
                            cursor += 1;
                        }
                        _ => break,
                    }
                }
            }
            units.push((start, end));
        }
        for window in units.windows(2) {
            if window[0].1 > window[1].0 {
                return Err(PatchError::InvalidTarget {
                    loc: container_loc.clone(),
                    reason: "overlapping child comment ranges".to_owned(),
                });
            }
        }
        let mut blocks: Vec<&str> = units
            .iter()
            .map(|(start, end)| &self.source[*start..*end])
            .collect();
        let separators: Vec<&str> = units
            .windows(2)
            .map(|window| &self.source[window[0].1..window[1].0])
            .collect();
        let prefix = &self.source[inner_start..units[0].0];
        let suffix = &self.source[units[units.len() - 1].1..inner_end];
        let moved = blocks.remove(from_index);
        blocks.insert(to_index, moved);
        let mut rebuilt = String::with_capacity(inner_end - inner_start);
        rebuilt.push_str(prefix);
        for (index, block) in blocks.iter().enumerate() {
            if index > 0 {
                rebuilt.push_str(separators[index - 1]);
            }
            rebuilt.push_str(block);
        }
        rebuilt.push_str(suffix);
        Ok(vec![Edit {
            start: inner_start,
            end: inner_end,
            replacement: rebuilt,
        }])
    }

    fn plan_delete(&self, target_loc: &SourceLoc) -> Result<Vec<Edit>, PatchError> {
        let idx = self.editable_element(target_loc)?;
        let element = &self.index.elements[idx];
        if element.parent.is_none() {
            return Err(PatchError::InvalidTarget {
                loc: target_loc.clone(),
                reason: "cannot delete a root JSX element".to_owned(),
            });
        }
        if self.index.subtree_has_dynamic_children(idx) {
            return Err(PatchError::DynamicExpression {
                loc: target_loc.clone(),
                reason: "cannot delete a node with dynamic children".to_owned(),
            });
        }
        Ok(vec![self.deletion_edit(element.span)])
    }

    fn deletion_edit(&self, span: Span) -> Edit {
        let start = span.start as usize;
        let end = span.end as usize;
        let ls = line_start_before(self.source, start);
        let le = line_end_at(self.source, end);
        let line_before = &self.source[ls..start];
        let after_end = if end <= le { &self.source[end..le] } else { "" };
        if ls <= start
            && all_horiz_ws(line_before)
            && all_horiz_ws(after_end)
            && (end == self.source.len() || le >= end)
        {
            let mut delete_end = if le < self.source.len() { le + 1 } else { le };
            // If deleting a line joins two blank lines, collapse one of them.
            if ls > 0 && delete_end < self.source.len() {
                let prev_line_end = ls - 1;
                let prev_line_start = line_start_before(self.source, prev_line_end);
                let prev_line = self.source[prev_line_start..prev_line_end].trim_end_matches('\r');
                let next_line_end = line_end_at(self.source, delete_end);
                let next_line = self.source[delete_end..next_line_end].trim_end_matches('\r');
                if all_horiz_ws(prev_line) && all_horiz_ws(next_line) {
                    delete_end = if next_line_end < self.source.len() {
                        next_line_end + 1
                    } else {
                        next_line_end
                    };
                }
            }
            return Edit {
                start: ls,
                end: delete_end,
                replacement: String::new(),
            };
        }
        let mut delete_start = start;
        let mut delete_end = end;
        let before_ws =
            delete_start > 0 && matches!(self.source.as_bytes()[delete_start - 1], b' ' | b'\t');
        let after_ws = delete_end < self.source.len()
            && matches!(self.source.as_bytes()[delete_end], b' ' | b'\t');
        if after_ws && (before_ws || delete_end < self.source.len()) {
            while delete_end < self.source.len()
                && matches!(self.source.as_bytes()[delete_end], b' ' | b'\t')
            {
                delete_end += 1;
            }
        } else if before_ws && !after_ws {
            while delete_start > 0
                && matches!(self.source.as_bytes()[delete_start - 1], b' ' | b'\t')
            {
                delete_start -= 1;
            }
        }
        Edit {
            start: delete_start,
            end: delete_end,
            replacement: String::new(),
        }
    }

    fn plan_insert(
        &self,
        parent_loc: &SourceLoc,
        index: Option<usize>,
        jsx: &str,
    ) -> Result<Vec<Edit>, PatchError> {
        let parent_idx = self.editable_element(parent_loc)?;
        let parent = &self.index.elements[parent_idx];
        let tag = parent.tag.expect("intrinsic checked");
        let parent_allowed = tag.is_layout_container()
            || matches!(
                tag,
                ElementKind::Table | ElementKind::Thead | ElementKind::Tbody | ElementKind::Tr
            );
        if !parent_allowed {
            return Err(PatchError::InvalidTarget {
                loc: parent_loc.clone(),
                reason: format!("cannot insert element children into `<{tag}>`"),
            });
        }
        let validated = validate_jsx_snippet(jsx)?;
        let jsx_with_id = self.ensure_snippet_id(&validated);
        self.insert_snippet_edits(parent_loc, parent_idx, index, &jsx_with_id)
    }

    fn ensure_snippet_id(&self, jsx: &str) -> String {
        let Some(root_info) = inspect_jsx_root(jsx) else {
            return jsx.to_owned();
        };
        if root_info.has_id {
            return jsx.to_owned();
        }
        let base = if let Some(title) = root_info.title.as_deref() {
            slugify(title, &root_info.tag)
        } else if let Some(label) = root_info.label.as_deref() {
            slugify(label, &root_info.tag)
        } else if let Some(text) = root_info.text.as_deref() {
            slugify(text, &root_info.tag)
        } else {
            slugify(&root_info.tag, "node")
        };
        let mut candidate = self.unique_id(&base);
        if base == root_info.tag {
            // Plain tag names get a readable numeric suffix (`box-1`, `note-1`).
            let mut suffix = 1usize;
            loop {
                let name = format!("{base}-{suffix}");
                if !self.index.ids.contains(&name) {
                    candidate = name;
                    break;
                }
                suffix += 1;
            }
        }
        let attr = format!(" id=\"{candidate}\"");
        let insert_at = root_info.opening_insert_at;
        let mut out = String::with_capacity(jsx.len() + attr.len());
        out.push_str(&jsx[..insert_at]);
        out.push_str(&attr);
        out.push_str(&jsx[insert_at..]);
        out
    }

    fn insert_snippet_edits(
        &self,
        parent_loc: &SourceLoc,
        parent_idx: usize,
        index: Option<usize>,
        jsx: &str,
    ) -> Result<Vec<Edit>, PatchError> {
        let parent = &self.index.elements[parent_idx];
        let eol = eol_for(self.source);
        let parent_indent = line_indent_at_line(self.source, parent.span.start as usize);
        let unit = detect_indent_unit(self.source, &parent_indent);
        let elements = self.index.direct_element_children(parent_idx);
        let has_dynamic_sibling = parent.children.iter().any(|child| match child {
            ChildKind::Text(span) => !self.source[span.start as usize..span.end as usize]
                .trim()
                .is_empty(),
            ChildKind::Comment(_) => false,
            ChildKind::Expr { literal, .. } => !*literal,
            ChildKind::Fragment(_) | ChildKind::Spread(_) => true,
            ChildKind::Element(span) => self
                .index
                .lookup_span(*span)
                .is_some_and(|idx| self.index.elements[idx].tag.is_none()),
        });
        let target_pos = match index {
            Some(requested) => {
                if requested > elements.len() {
                    return Err(PatchError::IndexOutOfBounds {
                        index: requested,
                        len: elements.len(),
                    });
                }
                if has_dynamic_sibling && requested < elements.len() {
                    return Err(PatchError::DynamicExpression {
                        loc: parent_loc.clone(),
                        reason: "cannot index around dynamic sibling children".to_owned(),
                    });
                }
                Some(requested)
            }
            None => None,
        };

        // Self-closing parent: expand `<tag ... />` into `<tag ...>...children...</tag>`.
        if parent.close_span.is_none() {
            let anchor = parent
                .attrs
                .last()
                .map(|attr| attr.span.end as usize)
                .unwrap_or(parent.head_end as usize);
            let child_indent = format!("{parent_indent}{unit}");
            let snippet = reindent_snippet(jsx, &child_indent, eol);
            let inner = format!("{eol}{snippet}{eol}{parent_indent}");
            let replacement = format!(">{inner}</{}>", parent.name);
            return Ok(vec![Edit {
                start: anchor,
                end: parent.open_span.end as usize,
                replacement,
            }]);
        }

        let open_end = parent.open_span.end as usize;
        let close_start = parent.close_span.expect("checked").start as usize;
        let inner = &self.source[open_end..close_start];
        let multiline = inner.contains('\n');

        if multiline {
            if let Some(requested) = target_pos
                && requested < elements.len()
            {
                let target_span = elements[requested].0;
                let target_start = target_span.start as usize;
                let ls = line_start_before(self.source, target_start);
                if ls >= open_end && all_horiz_ws(&self.source[ls..target_start]) {
                    let indent = self.source[ls..target_start].to_owned();
                    let snippet = reindent_snippet(jsx, &indent, eol);
                    return Ok(vec![Edit {
                        start: ls,
                        end: ls,
                        replacement: format!("{snippet}{eol}"),
                    }]);
                }
                return Ok(vec![Edit {
                    start: target_start,
                    end: target_start,
                    replacement: format!("{jsx} "),
                }]);
            }
            if let Some((last_end, last_start)) = self.last_non_whitespace_child_end(parent_idx) {
                let ls = line_start_before(self.source, last_start);
                let indent = if ls >= open_end && all_horiz_ws(&self.source[ls..last_start]) {
                    self.source[ls..last_start].to_owned()
                } else {
                    format!("{parent_indent}{unit}")
                };
                let snippet = reindent_snippet(jsx, &indent, eol);
                return Ok(vec![Edit {
                    start: last_end,
                    end: last_end,
                    replacement: format!("{eol}{snippet}"),
                }]);
            }
            // Empty multiline container.
            let closing_indent = line_indent_at_line(self.source, close_start);
            let child_indent = format!("{closing_indent}{unit}");
            let snippet = reindent_snippet(jsx, &child_indent, eol);
            let replacement = format!("{eol}{snippet}{eol}{closing_indent}");
            return Ok(vec![Edit {
                start: open_end,
                end: close_start,
                replacement,
            }]);
        }

        // Inline container.
        if let Some(requested) = target_pos
            && requested < elements.len()
        {
            let target_start = elements[requested].0.start as usize;
            let snippet = jsx.trim();
            return Ok(vec![Edit {
                start: target_start,
                end: target_start,
                replacement: format!("{snippet} "),
            }]);
        }
        if let Some((last_end, _)) = self.last_non_whitespace_child_end(parent_idx) {
            let snippet = jsx.trim();
            return Ok(vec![Edit {
                start: last_end,
                end: last_end,
                replacement: format!(" {snippet}"),
            }]);
        }
        Ok(vec![Edit {
            start: open_end,
            end: open_end,
            replacement: jsx.trim().to_owned(),
        }])
    }

    fn last_non_whitespace_child_end(&self, idx: usize) -> Option<(usize, usize)> {
        let element = &self.index.elements[idx];
        for child in element.children.iter().rev() {
            match child {
                ChildKind::Text(span) => {
                    if self.source[span.start as usize..span.end as usize]
                        .trim()
                        .is_empty()
                    {
                        continue;
                    }
                    return Some((span.end as usize, span.start as usize));
                }
                ChildKind::Comment(_)
                | ChildKind::Expr { .. }
                | ChildKind::Element(_)
                | ChildKind::Fragment(_)
                | ChildKind::Spread(_) => {
                    let span = child.span();
                    return Some((span.end as usize, span.start as usize));
                }
            }
        }
        None
    }

    fn set_prop_edits(
        &self,
        idx: usize,
        name: &str,
        value: &PropPatchValue,
        loc: &SourceLoc,
    ) -> Result<Vec<Edit>, PatchError> {
        validate_value(name, value)?;
        let element = &self.index.elements[idx];
        let existing_index = element
            .attrs
            .iter()
            .rposition(|attr| attr.name.as_deref() == Some(name));
        let last_spread = element.attrs.iter().rposition(|attr| attr.name.is_none());
        if let Some(existing_index) = existing_index {
            if last_spread.is_some_and(|spread| spread > existing_index) {
                return Err(PatchError::DynamicExpression {
                    loc: loc.clone(),
                    reason: format!("spread after `{name}` makes it dynamic"),
                });
            }
            let attr = &element.attrs[existing_index];
            match &attr.value {
                AttrValue::Bare => {
                    if matches!(value, PropPatchValue::Bool(true)) {
                        return Ok(Vec::new());
                    }
                    let rendered = format!("={}", render_expr_value(value)?);
                    Ok(vec![Edit {
                        start: attr.span.end as usize,
                        end: attr.span.end as usize,
                        replacement: rendered,
                    }])
                }
                AttrValue::Quoted { span, .. } => {
                    let quote = self.quote_char(*span);
                    let replacement = match value {
                        PropPatchValue::String(text) if safe_jsx_attr_string(text, quote) => {
                            format!("{quote}{text}{quote}")
                        }
                        PropPatchValue::String(text) => {
                            format!(
                                "{{{}}}",
                                serde_json::to_string(text).map_err(|err| {
                                    PatchError::InvalidValue {
                                        name: name.to_owned(),
                                        reason: err.to_string(),
                                    }
                                })?
                            )
                        }
                        other => format!("{{{}}}", render_expr_value(other)?),
                    };
                    Ok(vec![Edit {
                        start: span.start as usize,
                        end: span.end as usize,
                        replacement,
                    }])
                }
                AttrValue::Container {
                    expr_span, literal, ..
                } => {
                    if !*literal {
                        return Err(PatchError::DynamicExpression {
                            loc: loc.clone(),
                            reason: format!("prop `{name}` has a non-literal expression"),
                        });
                    }
                    let replacement = render_expr_value(value)?;
                    Ok(vec![Edit {
                        start: expr_span.start as usize,
                        end: expr_span.end as usize,
                        replacement,
                    }])
                }
                AttrValue::Jsx => Err(PatchError::DynamicExpression {
                    loc: loc.clone(),
                    reason: format!("prop `{name}` is a JSX expression"),
                }),
            }
        } else {
            if last_spread.is_some() {
                return Err(PatchError::DynamicExpression {
                    loc: loc.clone(),
                    reason: format!("spread attribute may define `{name}`"),
                });
            }
            let attr_text = format_attr(name, value)?;
            let (anchor, multiline_attr) = match element.attrs.last() {
                Some(attr) => {
                    let ls = line_start_before(self.source, attr.span.start as usize);
                    let own_line = ls >= element.open_span.start as usize
                        && all_horiz_ws(&self.source[ls..attr.span.start as usize])
                        && !self.source[attr.span.start as usize..attr.span.end as usize]
                            .trim()
                            .is_empty();
                    (attr.span.end as usize, own_line)
                }
                None => (element.head_end as usize, false),
            };
            if multiline_attr {
                let last_attr = element.attrs.last().expect("checked");
                let indent = line_indent_at_line(self.source, last_attr.span.start as usize);
                let eol = eol_for(self.source);
                Ok(vec![Edit {
                    start: anchor,
                    end: anchor,
                    replacement: format!("{eol}{indent}{attr_text}"),
                }])
            } else {
                Ok(vec![Edit {
                    start: anchor,
                    end: anchor,
                    replacement: format!(" {attr_text}"),
                }])
            }
        }
    }

    fn quote_char(&self, span: Span) -> char {
        self.source[span.start as usize..]
            .chars()
            .next()
            .filter(|quote| *quote == '\'' || *quote == '"')
            .unwrap_or('"')
    }

    fn remove_prop_edits(
        &self,
        idx: usize,
        name: &str,
        loc: &SourceLoc,
    ) -> Result<Vec<Edit>, PatchError> {
        let element = &self.index.elements[idx];
        if element.attrs.iter().any(|attr| attr.name.is_none()) {
            return Err(PatchError::DynamicExpression {
                loc: loc.clone(),
                reason: format!("spread attribute may define `{name}`"),
            });
        }
        let mut edits = Vec::new();
        for (attr_index, attr) in element.attrs.iter().enumerate() {
            if attr.name.as_deref() != Some(name) {
                continue;
            }
            match &attr.value {
                AttrValue::Bare | AttrValue::Quoted { .. } => {}
                AttrValue::Container { literal, .. } => {
                    if !*literal {
                        return Err(PatchError::DynamicExpression {
                            loc: loc.clone(),
                            reason: format!("prop `{name}` has a non-literal expression"),
                        });
                    }
                }
                AttrValue::Jsx => {
                    return Err(PatchError::DynamicExpression {
                        loc: loc.clone(),
                        reason: format!("prop `{name}` is a JSX expression"),
                    });
                }
            }
            let start = attr.span.start as usize;
            let end = attr.span.end as usize;
            let prev_end = if attr_index == 0 {
                element.head_end as usize
            } else {
                element.attrs[attr_index - 1].span.end as usize
            };
            let gap = self.source.get(prev_end..start).unwrap_or("");
            if !gap.is_empty() && all_whitespace(gap) {
                edits.push(Edit {
                    start: prev_end,
                    end,
                    replacement: String::new(),
                });
            } else {
                let mut delete_start = start;
                let mut delete_end = end;
                // Remove horizontal whitespace on the right first, but never a
                // newline that could turn a `//` comment into a line comment.
                while delete_end < self.source.len()
                    && matches!(self.source.as_bytes()[delete_end], b' ' | b'\t')
                {
                    delete_end += 1;
                }
                if delete_start == delete_end {
                    while delete_start > 0
                        && matches!(self.source.as_bytes()[delete_start - 1], b' ' | b'\t')
                    {
                        delete_start -= 1;
                    }
                }
                edits.push(Edit {
                    start: delete_start,
                    end: delete_end,
                    replacement: String::new(),
                });
            }
        }
        Ok(edits)
    }

    fn plan_text(&self, target_loc: &SourceLoc, text: &str) -> Result<Vec<Edit>, PatchError> {
        let idx = self.editable_element(target_loc)?;
        let element = &self.index.elements[idx];
        let tag = element.tag.expect("intrinsic checked");
        if !matches!(
            tag,
            ElementKind::Box
                | ElementKind::Text
                | ElementKind::Note
                | ElementKind::Th
                | ElementKind::Td
        ) {
            return Err(PatchError::InvalidTarget {
                loc: target_loc.clone(),
                reason: format!("`<{tag}>` does not hold literal text children"),
            });
        }
        if element
            .attrs
            .iter()
            .any(|attr| attr.name.as_deref() == Some("children"))
        {
            return Err(PatchError::InvalidTarget {
                loc: target_loc.clone(),
                reason: "element has a `children` prop".to_owned(),
            });
        }
        for child in &element.children {
            match child {
                ChildKind::Text(_) | ChildKind::Comment(_) => {}
                ChildKind::Expr { literal, .. } => {
                    if !*literal {
                        return Err(PatchError::DynamicExpression {
                            loc: target_loc.clone(),
                            reason: "text children contain a dynamic expression".to_owned(),
                        });
                    }
                }
                ChildKind::Element(span) => {
                    let child_idx = self.index.lookup_span(*span).expect("indexed child");
                    let child_obj = &self.index.elements[child_idx];
                    if child_obj.tag.is_none() {
                        return Err(PatchError::DynamicExpression {
                            loc: target_loc.clone(),
                            reason: format!("text children contain dynamic `<{}>`", child_obj.name),
                        });
                    }
                    return Err(PatchError::InvalidTarget {
                        loc: target_loc.clone(),
                        reason: format!("text children contain nested `<{}>`", child_obj.name),
                    });
                }
                ChildKind::Fragment(_) | ChildKind::Spread(_) => {
                    return Err(PatchError::DynamicExpression {
                        loc: target_loc.clone(),
                        reason: "text children contain a fragment or spread".to_owned(),
                    });
                }
            }
        }
        let formatted = format_text_child(text);
        if element.close_span.is_none() {
            if formatted.is_empty() {
                return Ok(Vec::new());
            }
            let anchor = element
                .attrs
                .last()
                .map(|attr| attr.span.end as usize)
                .unwrap_or(element.head_end as usize);
            let replacement = format!(">{formatted}</{}>", element.name);
            return Ok(vec![Edit {
                start: anchor,
                end: element.open_span.end as usize,
                replacement,
            }]);
        }
        let open_end = element.open_span.end as usize;
        let close_start = element.close_span.expect("checked").start as usize;
        let has_comments = element
            .children
            .iter()
            .any(|child| matches!(child, ChildKind::Comment(_)));
        if has_comments {
            let mut edits = Vec::new();
            let mut wrote = false;
            for child in &element.children {
                match child {
                    ChildKind::Comment(_) => {}
                    ChildKind::Text(span) => {
                        let raw = &self.source[span.start as usize..span.end as usize];
                        if raw.trim().is_empty() {
                            continue;
                        }
                        let replacement = if !wrote {
                            wrote = true;
                            framed_text(
                                self.source,
                                span.start as usize,
                                span.end as usize,
                                &formatted,
                            )
                        } else {
                            String::new()
                        };
                        edits.push(Edit {
                            start: span.start as usize,
                            end: span.end as usize,
                            replacement,
                        });
                    }
                    ChildKind::Expr { span, .. } => {
                        let replacement = if !wrote {
                            wrote = true;
                            formatted.clone()
                        } else {
                            String::new()
                        };
                        edits.push(Edit {
                            start: span.start as usize,
                            end: span.end as usize,
                            replacement,
                        });
                    }
                    _ => {}
                }
            }
            if !wrote {
                edits.push(Edit {
                    start: open_end,
                    end: open_end,
                    replacement: formatted,
                });
            }
            return Ok(edits);
        }
        let inner = &self.source[open_end..close_start];
        let replacement = if inner.contains('\n') {
            framed_text(self.source, open_end, close_start, &formatted)
        } else {
            formatted
        };
        Ok(vec![Edit {
            start: open_end,
            end: close_start,
            replacement,
        }])
    }

    fn plan_detach(
        &self,
        target_loc: &SourceLoc,
        canvas_loc: &SourceLoc,
        x: f64,
        y: f64,
    ) -> Result<Vec<Edit>, PatchError> {
        if !x.is_finite() || !y.is_finite() {
            return Err(PatchError::InvalidValue {
                name: "x/y".to_owned(),
                reason: "coordinates must be finite".to_owned(),
            });
        }
        let target_idx = self.editable_element(target_loc)?;
        let canvas_idx = self.element_at(canvas_loc)?;
        let canvas = &self.index.elements[canvas_idx];
        if canvas.tag != Some(ElementKind::Canvas) {
            return Err(PatchError::InvalidTarget {
                loc: canvas_loc.clone(),
                reason: "detach destination must be a `<canvas>` element".to_owned(),
            });
        }
        if canvas.dynamic_context {
            return Err(PatchError::DynamicExpression {
                loc: canvas_loc.clone(),
                reason: "detach destination is inside a dynamic expression".to_owned(),
            });
        }
        if target_idx == canvas_idx
            || (canvas.span.start >= self.index.elements[target_idx].span.start
                && canvas.span.end <= self.index.elements[target_idx].span.end)
        {
            return Err(PatchError::InvalidTarget {
                loc: canvas_loc.clone(),
                reason: "cannot move a node into itself or a descendant".to_owned(),
            });
        }
        let target = &self.index.elements[target_idx];
        if target.attrs.iter().any(|attr| attr.name.is_none()) {
            return Err(PatchError::DynamicExpression {
                loc: target_loc.clone(),
                reason: "cannot normalize x/y on an element with a spread attribute".to_owned(),
            });
        }
        if self.index.subtree_has_dynamic_children(target_idx) {
            return Err(PatchError::DynamicExpression {
                loc: target_loc.clone(),
                reason: "cannot detach a node with dynamic children".to_owned(),
            });
        }
        let mut prop_edits = Vec::new();
        prop_edits.extend(self.remove_prop_edits(target_idx, "dx", target_loc)?);
        prop_edits.extend(self.remove_prop_edits(target_idx, "dy", target_loc)?);
        prop_edits.extend(self.set_prop_edits(
            target_idx,
            "x",
            &PropPatchValue::Number(x),
            target_loc,
        )?);
        prop_edits.extend(self.set_prop_edits(
            target_idx,
            "y",
            &PropPatchValue::Number(y),
            target_loc,
        )?);

        let already_in_canvas = target.parent.is_some_and(|parent| parent == canvas_idx);
        if already_in_canvas {
            let mut edits = prop_edits;
            for edit in &mut edits {
                edit.start -= target.span.start as usize;
                edit.end -= target.span.start as usize;
            }
            // Apply relative edits to the element slice so we can splice it in
            // place as one replacement.
            let slice = &self.source[target.span.start as usize..target.span.end as usize];
            let local = normalize_edits(edits)?;
            let mut moved = slice.to_owned();
            for edit in local {
                moved.replace_range(edit.start..edit.end, &edit.replacement);
            }
            return Ok(vec![Edit {
                start: target.span.start as usize,
                end: target.span.end as usize,
                replacement: moved,
            }]);
        }

        // Build the moved node text from its original slice plus local prop edits.
        let slice_start = target.span.start as usize;
        let slice_end = target.span.end as usize;
        let slice = &self.source[slice_start..slice_end];
        let mut local_edits = Vec::new();
        for mut edit in prop_edits {
            edit.start -= slice_start;
            edit.end -= slice_start;
            local_edits.push(edit);
        }
        let local_edits = normalize_edits(local_edits)?;
        let mut moved = slice.to_owned();
        for edit in local_edits {
            moved.replace_range(edit.start..edit.end, &edit.replacement);
        }
        let delete_edit = self.deletion_edit(target.span);
        let insert_edits = self.insert_snippet_edits(canvas_loc, canvas_idx, None, &moved)?;
        let mut edits = Vec::with_capacity(1 + insert_edits.len());
        edits.push(delete_edit);
        edits.extend(insert_edits);
        Ok(edits)
    }
}

fn render_expr_value(value: &PropPatchValue) -> Result<String, PatchError> {
    match value {
        PropPatchValue::Null => Ok("null".to_owned()),
        PropPatchValue::Bool(value) => Ok(value.to_string()),
        PropPatchValue::Number(number) => format_number(*number, "value"),
        PropPatchValue::String(text) => {
            serde_json::to_string(text).map_err(|err| PatchError::InvalidValue {
                name: "value".to_owned(),
                reason: err.to_string(),
            })
        }
        PropPatchValue::Array(values) => {
            let mut parts = Vec::with_capacity(values.len());
            for value in values {
                parts.push(render_expr_value(value)?);
            }
            Ok(format!("[{}]", parts.join(", ")))
        }
        PropPatchValue::Object(values) => {
            if values.is_empty() {
                return Ok("{}".to_owned());
            }
            let mut parts = Vec::with_capacity(values.len());
            for (key, value) in values {
                let key = if is_js_identifier(key) {
                    key.clone()
                } else {
                    serde_json::to_string(key).map_err(|err| PatchError::InvalidValue {
                        name: key.clone(),
                        reason: err.to_string(),
                    })?
                };
                parts.push(format!("{key}: {}", render_expr_value(value)?));
            }
            Ok(format!("{{ {} }}", parts.join(", ")))
        }
    }
}

fn format_attr(name: &str, value: &PropPatchValue) -> Result<String, PatchError> {
    match value {
        PropPatchValue::String(text) if safe_jsx_attr_string(text, '"') => {
            Ok(format!("{name}=\"{text}\""))
        }
        PropPatchValue::String(text) => Ok(format!(
            "{name}={{{}}}",
            serde_json::to_string(text).map_err(|err| PatchError::InvalidValue {
                name: name.to_owned(),
                reason: err.to_string(),
            })?
        )),
        other => Ok(format!("{name}={{{}}}", render_expr_value(other)?)),
    }
}

fn validate_value(name: &str, value: &PropPatchValue) -> Result<(), PatchError> {
    match value {
        PropPatchValue::Number(number) => {
            if !number.is_finite() {
                return Err(PatchError::InvalidValue {
                    name: name.to_owned(),
                    reason: "number must be finite".to_owned(),
                });
            }
        }
        PropPatchValue::Array(values) => {
            for value in values {
                validate_value(name, value)?;
            }
        }
        PropPatchValue::Object(values) => {
            for value in values.values() {
                validate_value(name, value)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn format_number(value: f64, name: &str) -> Result<String, PatchError> {
    if !value.is_finite() {
        return Err(PatchError::InvalidValue {
            name: name.to_owned(),
            reason: "number must be finite".to_owned(),
        });
    }
    let value = if value == 0.0 { 0.0 } else { value };
    Ok(format!("{value}"))
}

fn validate_prop_name(name: &str) -> Result<(), PatchError> {
    if name.is_empty()
        || name.chars().any(|ch| {
            ch.is_whitespace() || matches!(ch, '{' | '}' | '=' | '<' | '>' | '/' | '"' | '\'' | '`')
        })
    {
        return Err(PatchError::InvalidValue {
            name: name.to_owned(),
            reason: "invalid JSX prop name".to_owned(),
        });
    }
    Ok(())
}

fn is_js_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_' || first == '$') {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

fn safe_jsx_attr_string(value: &str, quote: char) -> bool {
    !value
        .chars()
        .any(|ch| ch == quote || matches!(ch, '\\' | '\n' | '\r' | '{' | '}' | '<' | '>' | '&'))
}

fn safe_jsx_text(value: &str) -> bool {
    !value.is_empty()
        && value.len() < 400
        && value == value.trim()
        && !value
            .chars()
            .any(|ch| matches!(ch, '{' | '}' | '<' | '>' | '&' | '\n' | '\r'))
}

fn format_text_child(text: &str) -> String {
    if text.is_empty() {
        String::new()
    } else if safe_jsx_text(text) {
        text.to_owned()
    } else {
        format!(
            "{{{}}}",
            serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_owned())
        )
    }
}

fn framed_text(source: &str, inner_start: usize, inner_end: usize, formatted: &str) -> String {
    let inner = &source[inner_start..inner_end];
    if !inner.contains('\n') {
        return formatted.to_owned();
    }
    let lead_bytes = inner
        .as_bytes()
        .iter()
        .take_while(|byte| byte.is_ascii_whitespace())
        .count();
    let trail_bytes = inner
        .as_bytes()
        .iter()
        .rev()
        .take_while(|byte| byte.is_ascii_whitespace())
        .count();
    let lead_end = inner_start + lead_bytes;
    let trail_start = inner_end.saturating_sub(trail_bytes);
    if lead_end <= trail_start {
        let mut out = String::new();
        out.push_str(&source[inner_start..lead_end]);
        out.push_str(formatted);
        out.push_str(&source[trail_start..inner_end]);
        out
    } else {
        let eol = eol_for(source);
        let closing_indent = line_indent_at_line(source, inner_end);
        let unit = detect_indent_unit(source, &closing_indent);
        format!("{eol}{closing_indent}{unit}{formatted}{eol}{closing_indent}")
    }
}

// ---------------------------------------------------------------------------
// Inserted JSX validation and readable ids
// ---------------------------------------------------------------------------

struct JsxRootInfo {
    tag: String,
    has_id: bool,
    title: Option<String>,
    label: Option<String>,
    text: Option<String>,
    /// Byte offset in the snippet right after the last opening attribute (or
    /// tag name), suitable for appending an attribute.
    opening_insert_at: usize,
}

fn validate_jsx_snippet(jsx: &str) -> Result<String, PatchError> {
    let trimmed = jsx.trim();
    if trimmed.is_empty() {
        return Err(PatchError::InvalidJsx {
            message: "empty JSX snippet".to_owned(),
        });
    }
    let probe = format!("const __solidraw_probe = {trimmed};");
    let allocator = Allocator::default();
    let parsed = Source::from_str(&probe, oxc_span::SourceType::tsx(), &allocator).parse();
    if !parsed.diagnostics.is_empty() {
        return Err(PatchError::InvalidJsx {
            message: render_diagnostics(parsed.diagnostics, &probe),
        });
    }
    let valid = parsed.program.body.len() == 1
        && matches!(
            &parsed.program.body[0],
            Statement::VariableDeclaration(decl)
                if decl.declarations.len() == 1
                    && matches!(
                        decl.declarations[0].init,
                        Some(Expression::JSXElement(_))
                    )
        );
    if !valid {
        return Err(PatchError::InvalidJsx {
            message: "snippet must be exactly one JSX element".to_owned(),
        });
    }
    let root = inspect_jsx_root(trimmed).ok_or_else(|| PatchError::InvalidJsx {
        message: "snippet must have a literal intrinsic root element".to_owned(),
    })?;
    if ElementKind::from_tag(&root.tag).is_none() {
        return Err(PatchError::InvalidJsx {
            message: format!("`<{}>` is not a literal intrinsic element", root.tag),
        });
    }
    Ok(trimmed.to_owned())
}

fn inspect_jsx_root(jsx: &str) -> Option<JsxRootInfo> {
    let allocator = Allocator::default();
    let probe = format!("const __solidraw_probe = {jsx};");
    let parsed = Source::from_str(&probe, oxc_span::SourceType::tsx(), &allocator).parse();
    if !parsed.diagnostics.is_empty() {
        return None;
    }
    let Statement::VariableDeclaration(decl) = parsed.program.body.first()? else {
        return None;
    };
    let init = decl.declarations.first()?.init.as_ref()?;
    let Expression::JSXElement(element) = init else {
        return None;
    };
    let offset = "const __solidraw_probe = ".len();
    let opening = &element.opening_element;
    let (tag, has_id, title, label) = match &opening.name {
        JSXElementName::Identifier(ident) => {
            let tag = ident.name.as_str().to_owned();
            (tag, false, None, None)
        }
        JSXElementName::IdentifierReference(ident) => {
            let tag = ident.name.as_str().to_owned();
            (tag, false, None, None)
        }
        _ => return None,
    };
    let mut has_id = has_id;
    let mut title = title;
    let mut label = label;
    for item in &opening.attributes {
        if let JSXAttributeItem::Attribute(attr) = item {
            let name = match &attr.name {
                JSXAttributeName::Identifier(ident) => ident.name.as_str(),
                JSXAttributeName::NamespacedName(_) => "",
            };
            if name == "id" {
                has_id = true;
            }
            let value = match &attr.value {
                Some(JSXAttributeValue::StringLiteral(lit)) => {
                    lit.value.as_str().map(ToOwned::to_owned)
                }
                Some(JSXAttributeValue::ExpressionContainer(container)) => container
                    .expression
                    .as_expression()
                    .and_then(string_literal_value),
                _ => None,
            };
            if name == "title" {
                title = value;
            } else if name == "label" {
                label = value;
            }
        }
    }
    let mut text = None;
    for child in &element.children {
        if let JSXChild::Text(child_text) = child {
            let value = child_text.value.as_str().trim();
            if !value.is_empty() {
                text = Some(value.to_owned());
                break;
            }
        }
    }
    let insert_at = opening
        .attributes
        .last()
        .map(|item| match item {
            JSXAttributeItem::SpreadAttribute(spread) => spread.span.end,
            JSXAttributeItem::Attribute(attr) => attr.span.end,
        })
        .or_else(|| opening.type_arguments.as_ref().map(|args| args.span.end))
        .unwrap_or_else(|| match &opening.name {
            JSXElementName::Identifier(ident) => ident.span.end,
            JSXElementName::IdentifierReference(ident) => ident.span.end,
            _ => opening.name.span().end,
        });
    let insert_at = insert_at as usize - offset;
    Some(JsxRootInfo {
        tag,
        has_id,
        title,
        label,
        text,
        opening_insert_at: insert_at.min(jsx.len()),
    })
}

fn slugify(value: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let out = out.trim_matches('-').to_owned();
    if out.is_empty() {
        slugify(fallback, "node")
    } else {
        out
    }
}

// ---------------------------------------------------------------------------
// Edit normalization and verification
// ---------------------------------------------------------------------------

fn normalize_edits(edits: Vec<Edit>) -> Result<Vec<Edit>, PatchError> {
    let mut merged: Vec<Edit> = Vec::new();
    for edit in edits {
        if edit.start == edit.end
            && let Some(existing) = merged
                .iter_mut()
                .find(|existing| existing.start == edit.start && existing.end == edit.start)
        {
            existing.replacement.push_str(&edit.replacement);
            continue;
        }
        merged.push(edit);
    }
    for i in 0..merged.len() {
        for j in (i + 1)..merged.len() {
            let a = &merged[i];
            let b = &merged[j];
            let overlap = if a.start == a.end && b.start == b.end {
                false
            } else if a.start == a.end {
                b.start < a.start && a.start < b.end
            } else if b.start == b.end {
                a.start < b.start && b.start < a.end
            } else {
                a.start < b.end && b.start < a.end
            };
            if overlap {
                return Err(PatchError::ConflictingEdits {
                    first: (a.start as u32, a.end as u32),
                    second: (b.start as u32, b.end as u32),
                });
            }
        }
    }
    merged.sort_by(|a, b| b.start.cmp(&a.start).then(b.end.cmp(&a.end)));
    Ok(merged)
}

fn verify_tsx(source: &str, file: &str) -> Result<(), PatchError> {
    let allocator = Allocator::default();
    let source_type = source_type_for(file);
    let parsed =
        Source::from_str(source, source_type, &allocator).parse_with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        });
    if !parsed.diagnostics.is_empty() {
        let message = render_diagnostics(parsed.diagnostics, source);
        debug_assert!(false, "patch emitted invalid TSX: {message}");
        return Err(PatchError::PostCondition { message });
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Small source/trivia helpers
// ---------------------------------------------------------------------------

fn line_start_before(source: &str, pos: usize) -> usize {
    source[..pos].rfind('\n').map(|idx| idx + 1).unwrap_or(0)
}

fn line_end_at(source: &str, pos: usize) -> usize {
    source[pos..]
        .find('\n')
        .map(|idx| pos + idx)
        .unwrap_or(source.len())
}

fn line_indent_at_line(source: &str, pos: usize) -> String {
    let ls = line_start_before(source, pos);
    let le = line_end_at(source, pos);
    let line = &source[ls..le];
    let rest = line.trim_start_matches([' ', '\t']);
    line[..line.len() - rest.len()].to_owned()
}

fn all_horiz_ws(value: &str) -> bool {
    value.chars().all(|ch| ch == ' ' || ch == '\t')
}

fn all_whitespace(value: &str) -> bool {
    value.chars().all(char::is_whitespace)
}

fn eol_for(source: &str) -> &'static str {
    if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

fn detect_indent_unit(source: &str, parent_indent: &str) -> String {
    for line in source.lines() {
        let Some(rest) = line.strip_prefix(parent_indent) else {
            continue;
        };
        if rest.starts_with('\t') {
            return "\t".to_owned();
        }
        if rest.starts_with(' ') {
            let count = rest.chars().take_while(|ch| *ch == ' ').count();
            if count > 0 && rest[count..].starts_with('<') {
                return " ".repeat(count);
            }
        }
    }
    if parent_indent.starts_with('\t') || source.lines().any(|line| line.starts_with('\t')) {
        "\t".to_owned()
    } else {
        "  ".to_owned()
    }
}

fn reindent_snippet(jsx: &str, indent: &str, eol: &str) -> String {
    let trimmed = jsx.trim();
    let lines: Vec<&str> = trimmed
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    if lines.len() == 1 {
        return format!("{indent}{}", lines[0].trim_start());
    }
    let min_indent = lines[1..]
        .iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            line.chars()
                .take_while(|ch| *ch == ' ' || *ch == '\t')
                .count()
        })
        .min()
        .unwrap_or(0);
    let mut out = String::new();
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            out.push_str(eol);
        }
        out.push_str(indent);
        if index == 0 {
            out.push_str(line.trim_start());
        } else if line.trim().is_empty() {
            // Keep indentation minimal on blank lines.
        } else if min_indent > 0 && line.len() >= min_indent {
            out.push_str(&line[min_indent..]);
        } else {
            out.push_str(line);
        }
    }
    out
}
