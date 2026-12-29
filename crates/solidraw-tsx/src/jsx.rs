//! Solid-universal JSX lowering for the oxc AST.
//!
//! The lowering runs after oxc's TypeScript-only transform, so every span still
//! refers to the original TSX bytes. Each intrinsic element carries a
//! `<file>:<line>:<col>:<start>:<end>` location argument computed from those
//! original spans.

use oxc_allocator::{Allocator, ArenaBox, ArenaVec, CloneIn, GetAllocator, TakeIn};
use oxc_ast::{ast::*, builder::AstBuilder};
use oxc_ast_visit::{
    Visit, VisitMut,
    walk::walk_expression as walk_expression_visit,
    walk_mut::{walk_expression as walk_expression_mut, walk_jsx_expression_container},
};
use oxc_semantic::Scoping;
use oxc_span::{SPAN, Span};
use oxc_str::{Ident, JSStr, JSStrBuilder, Str};
use oxc_syntax::{
    identifier::is_identifier_name,
    operator::{AssignmentOperator, BinaryOperator, LogicalOperator, UnaryOperator},
    scope::{ScopeFlags, ScopeId},
};
use solidraw_core::{ElementKind, SourceLoc};

use crate::{
    error::TsxError,
    loc::{LineIndex, source_loc},
    text::{clean_jsx_text, decode_jsx_string},
};

/// Result of lowering one JSX element.
struct LoweredElement<'a> {
    expr: Expression<'a>,
    /// Intrinsic elements evaluate to a concrete node when the parent renders;
    /// component calls are treated as dynamic values for marker purposes.
    concrete: bool,
}

enum ChildItem<'a> {
    Text(JSStr<'a>),
    Concrete(Expression<'a>),
    Component(Expression<'a>),
    Expr { expr: Expression<'a>, dynamic: bool },
}

enum PropEntry<'a> {
    Named { key: String, value: Expression<'a> },
    Spread(Expression<'a>),
    Ref(Expression<'a>),
}

struct RefCapture<'a> {
    decls: Vec<Statement<'a>>,
    read: Expression<'a>,
    target: AssignmentTarget<'a>,
}

/// Lowers every JSX element/fragment in a program, recording diagnostics
/// instead of panicking so callers receive a structured error at the end.
pub(crate) struct JsxLowering<'a, 's> {
    builder: AstBuilder<'a>,
    file: &'s str,
    source_text: &'s str,
    lines: &'s LineIndex,
    scoping: &'s Scoping,
    errors: Vec<TsxError>,
    has_jsx: bool,
    temp_counter: u32,
    scope_stack: Vec<ScopeId>,
    runtime_name: String,
}

impl<'a, 's> JsxLowering<'a, 's> {
    pub(crate) fn new(
        builder: AstBuilder<'a>,
        file: &'s str,
        source_text: &'s str,
        lines: &'s LineIndex,
        scoping: &'s Scoping,
        runtime_name: String,
    ) -> Self {
        Self {
            builder,
            file,
            source_text,
            lines,
            scoping,
            errors: Vec::new(),
            has_jsx: false,
            temp_counter: 0,
            scope_stack: Vec::new(),
            runtime_name,
        }
    }

    pub(crate) fn finish(self) -> (bool, Option<TsxError>) {
        let error = self.errors.into_iter().next();
        (self.has_jsx, error)
    }

    fn allocator(&self) -> &'a Allocator {
        self.builder.allocator()
    }

    fn arena_vec<T>(&self, items: Vec<T>) -> ArenaVec<'a, T> {
        ArenaVec::from_iter_in(items, &self.builder)
    }

    fn empty_vec<T>(&self) -> ArenaVec<'a, T> {
        ArenaVec::new_in(&self.builder)
    }

    fn ident(&self, name: &str) -> Expression<'a> {
        let name = Ident::from_str_in(name, &self.allocator());
        Expression::new_identifier(SPAN, name, &self.builder)
    }

    fn string(&self, value: &str) -> Expression<'a> {
        let value = Str::from_str_in(value, &self.allocator());
        Expression::new_string_literal(SPAN, value, None, &self.builder)
    }

    fn string_js(&self, value: JSStr<'a>) -> Expression<'a> {
        Expression::new_string_literal(SPAN, value, None, &self.builder)
    }

    fn null_expr(&self) -> Expression<'a> {
        Expression::new_null_literal(SPAN, &self.builder)
    }

    fn bool_expr(&self, value: bool) -> Expression<'a> {
        Expression::new_boolean_literal(SPAN, value, &self.builder)
    }

    fn member(&self, object: Expression<'a>, property: &str) -> Expression<'a> {
        let property = IdentifierName::new(
            SPAN,
            Ident::from_str_in(property, &self.allocator()),
            &self.builder,
        );
        Expression::new_static_member_expression(SPAN, object, property, false, &self.builder)
    }

    fn call(&self, callee: Expression<'a>, args: Vec<Expression<'a>>) -> Expression<'a> {
        let args = self.arena_vec(args.into_iter().map(Argument::from).collect());
        Expression::new_call_expression(SPAN, callee, None, args, false, &self.builder)
    }

    fn rt_call(&self, method: &str, args: Vec<Expression<'a>>) -> Expression<'a> {
        let rt = self.ident(&self.runtime_name);
        let callee = self.member(rt, method);
        self.call(callee, args)
    }

    fn fresh_name(&mut self, prefix: &str) -> String {
        loop {
            self.temp_counter += 1;
            let candidate = format!("{prefix}{}", self.temp_counter);
            if !self.source_text.contains(&candidate) {
                return candidate;
            }
        }
    }

    fn params(
        &self,
        names: &[&str],
        kind: FormalParameterKind,
    ) -> ArenaBox<'a, FormalParameters<'a>> {
        let params = names
            .iter()
            .map(|name| {
                FormalParameter::new(
                    SPAN,
                    self.empty_vec(),
                    BindingPattern::new_binding_identifier(
                        SPAN,
                        Ident::from_str_in(name, &self.allocator()),
                        &self.builder,
                    ),
                    None,
                    None,
                    false,
                    None,
                    false,
                    false,
                    &self.builder,
                )
            })
            .collect();
        FormalParameters::boxed(SPAN, kind, self.arena_vec(params), None, &self.builder)
    }

    fn arrow(&self, param_names: &[&str], body: Expression<'a>) -> Expression<'a> {
        let params = self.params(param_names, FormalParameterKind::ArrowFormalParameters);
        Expression::new_arrow_function_expression(
            SPAN,
            false,
            None,
            params,
            None,
            ArrowFunctionBody::from(body),
            &self.builder,
        )
    }

    fn arrow_block(&self, param_names: &[&str], statements: Vec<Statement<'a>>) -> Expression<'a> {
        let params = self.params(param_names, FormalParameterKind::ArrowFormalParameters);
        let body = ArrowFunctionBody::new_function_body(
            SPAN,
            self.empty_vec(),
            self.arena_vec(statements),
            &self.builder,
        );
        Expression::new_arrow_function_expression(
            SPAN,
            false,
            None,
            params,
            None,
            body,
            &self.builder,
        )
    }

    fn thunk(&self, expr: Expression<'a>) -> Expression<'a> {
        self.arrow(&[], expr)
    }

    fn function_method(
        &self,
        param_names: &[&str],
        statements: Vec<Statement<'a>>,
    ) -> ArenaBox<'a, Function<'a>> {
        let params = self.params(param_names, FormalParameterKind::FormalParameter);
        let body = FunctionBody::boxed(
            SPAN,
            self.empty_vec(),
            self.arena_vec(statements),
            &self.builder,
        );
        Function::boxed(
            SPAN,
            FunctionType::FunctionExpression,
            None,
            false,
            false,
            false,
            None,
            None,
            params,
            None,
            Some(body),
            &self.builder,
        )
    }

    fn property_key(&self, name: &str) -> PropertyKey<'a> {
        if is_identifier_name(name) && !name.contains('-') && !name.contains(':') {
            PropertyKey::new_static_identifier(
                SPAN,
                Ident::from_str_in(name, &self.allocator()),
                &self.builder,
            )
        } else {
            let value = Str::from_str_in(name, &self.allocator());
            PropertyKey::new_static_string_literal(SPAN, value, None, &self.builder)
        }
    }

    fn getter_property(&self, name: &str, value: Expression<'a>) -> ObjectPropertyKind<'a> {
        let body_stmt = Statement::new_return_statement(SPAN, Some(value), &self.builder);
        let function = self.function_method(&[], vec![body_stmt]);
        ObjectPropertyKind::new_method_property(
            SPAN,
            ObjectMethodKind::Get,
            self.property_key(name),
            function,
            &self.builder,
        )
    }

    fn static_property(
        &self,
        name: &str,
        value: Expression<'a>,
        dynamic: bool,
    ) -> ObjectPropertyKind<'a> {
        if dynamic {
            self.getter_property(name, value)
        } else {
            ObjectPropertyKind::new_object_property(
                SPAN,
                self.property_key(name),
                value,
                false,
                &self.builder,
            )
        }
    }

    fn object_expr(&self, properties: Vec<ObjectPropertyKind<'a>>) -> Expression<'a> {
        Expression::new_object_expression(SPAN, self.arena_vec(properties), &self.builder)
    }

    fn array_expr(&self, elements: Vec<Expression<'a>>) -> Expression<'a> {
        let elements = self.arena_vec(
            elements
                .into_iter()
                .map(ArrayExpressionElement::from)
                .collect(),
        );
        Expression::new_array_expression(SPAN, elements, &self.builder)
    }

    fn const_decl(&self, name: &str, init: Expression<'a>) -> Statement<'a> {
        let id = BindingPattern::new_binding_identifier(
            SPAN,
            Ident::from_str_in(name, &self.allocator()),
            &self.builder,
        );
        let declarator = VariableDeclarator::new(SPAN, id, None, Some(init), false, &self.builder);
        Statement::new_variable_declaration(
            SPAN,
            oxc_ast::ast::VariableDeclarationKind::Const,
            self.arena_vec(vec![declarator]),
            false,
            &self.builder,
        )
    }

    fn expression_statement(&self, expr: Expression<'a>) -> Statement<'a> {
        Statement::new_expression_statement(SPAN, expr, &self.builder)
    }

    fn loc_for_span(&self, span: Span) -> String {
        let loc: SourceLoc = source_loc(self.file, self.lines, span.start, span.end);
        crate::loc::format_source_loc(&loc)
    }

    fn current_scope(&self) -> ScopeId {
        self.scope_stack
            .last()
            .copied()
            .unwrap_or_else(|| self.scoping.root_scope_id())
    }

    fn is_assignable(&self, expr: &Expression<'a>) -> bool {
        match expr {
            Expression::Identifier(ident) => {
                let symbol_id = ident
                    .reference_id
                    .get()
                    .and_then(|rid| self.scoping.get_reference(rid).symbol_id())
                    .or_else(|| self.scoping.find_binding(self.current_scope(), ident.name));
                symbol_id.is_some_and(|symbol| {
                    let flags = self.scoping.symbol_flags(symbol);
                    flags.is_variable() && !flags.is_const_variable() && !flags.is_import()
                })
            }
            Expression::StaticMemberExpression(member) => !member.optional,
            Expression::ComputedMemberExpression(member) => !member.optional,
            Expression::PrivateFieldExpression(member) => !member.optional,
            _ => false,
        }
    }

    fn capture_ref_target(&mut self, expr: &Expression<'a>) -> Option<RefCapture<'a>> {
        match expr {
            Expression::Identifier(ident) => {
                let target = if let Some(rid) = ident.reference_id.get() {
                    AssignmentTarget::new_assignment_target_identifier_with_reference_id(
                        ident.span,
                        ident.name,
                        rid,
                        &self.builder,
                    )
                } else {
                    AssignmentTarget::new_assignment_target_identifier(
                        ident.span,
                        ident.name,
                        &self.builder,
                    )
                };
                let read = Expression::Identifier(ident.clone_in(self.allocator()));
                Some(RefCapture {
                    decls: Vec::new(),
                    read,
                    target,
                })
            }
            Expression::StaticMemberExpression(member) if !member.optional => {
                let object_name = self.fresh_name("_obj$");
                let object_decl =
                    self.const_decl(&object_name, member.object.clone_in(self.allocator()));
                let object_read = self.ident(&object_name);
                let object_target = self.ident(&object_name);
                let read = Expression::new_static_member_expression(
                    member.span,
                    object_read,
                    member.property.clone(),
                    false,
                    &self.builder,
                );
                let target =
                    AssignmentTarget::StaticMemberExpression(StaticMemberExpression::boxed(
                        member.span,
                        object_target,
                        member.property.clone(),
                        false,
                        &self.builder,
                    ));
                Some(RefCapture {
                    decls: vec![object_decl],
                    read,
                    target,
                })
            }
            Expression::ComputedMemberExpression(member) if !member.optional => {
                let object_name = self.fresh_name("_obj$");
                let key_name = self.fresh_name("_key$");
                let object_decl =
                    self.const_decl(&object_name, member.object.clone_in(self.allocator()));
                let key_decl =
                    self.const_decl(&key_name, member.expression.clone_in(self.allocator()));
                let read = Expression::new_computed_member_expression(
                    member.span,
                    self.ident(&object_name),
                    self.ident(&key_name),
                    false,
                    &self.builder,
                );
                let target =
                    AssignmentTarget::ComputedMemberExpression(ComputedMemberExpression::boxed(
                        member.span,
                        self.ident(&object_name),
                        self.ident(&key_name),
                        false,
                        &self.builder,
                    ));
                Some(RefCapture {
                    decls: vec![object_decl, key_decl],
                    read,
                    target,
                })
            }
            Expression::PrivateFieldExpression(member) if !member.optional => {
                let object_name = self.fresh_name("_obj$");
                let object_decl =
                    self.const_decl(&object_name, member.object.clone_in(self.allocator()));
                let read = Expression::new_private_field_expression(
                    member.span,
                    self.ident(&object_name),
                    member.field.clone(),
                    false,
                    &self.builder,
                );
                let target =
                    AssignmentTarget::PrivateFieldExpression(PrivateFieldExpression::boxed(
                        member.span,
                        self.ident(&object_name),
                        member.field.clone(),
                        false,
                        &self.builder,
                    ));
                Some(RefCapture {
                    decls: vec![object_decl],
                    read,
                    target,
                })
            }
            _ => None,
        }
    }

    fn ref_check_test(&self, ref_name: &str) -> Expression<'a> {
        let id = self.ident(ref_name);
        let typeof_ref = Expression::new_unary_expression(
            SPAN,
            UnaryOperator::Typeof,
            self.ident(ref_name),
            &self.builder,
        );
        let is_function = Expression::new_binary_expression(
            SPAN,
            typeof_ref,
            BinaryOperator::StrictEquality,
            self.string("function"),
            &self.builder,
        );
        let array_is_array = self.member(self.ident("Array"), "isArray");
        let array_call = self.call(array_is_array, vec![id]);
        Expression::new_logical_expression(
            SPAN,
            is_function,
            LogicalOperator::Or,
            array_call,
            &self.builder,
        )
    }

    fn intrinsic_ref_statements(
        &mut self,
        el_name: &str,
        ref_expr: Expression<'a>,
    ) -> Vec<Statement<'a>> {
        let el = self.ident(el_name);
        if self.is_assignable(&ref_expr) {
            let capture = self
                .capture_ref_target(&ref_expr)
                .expect("assignable ref target");
            let ref_name = self.fresh_name("_ref$");
            let decl = self.const_decl(&ref_name, capture.read);
            let test = self.ref_check_test(&ref_name);
            let call = self.rt_call(
                "ref",
                vec![
                    self.thunk(self.ident(&ref_name)),
                    el.clone_in(self.allocator()),
                ],
            );
            let assign = Expression::new_assignment_expression(
                SPAN,
                AssignmentOperator::Assign,
                capture.target,
                el,
                &self.builder,
            );
            let conditional =
                Expression::new_conditional_expression(SPAN, test, call, assign, &self.builder);
            let mut statements = capture.decls;
            statements.push(decl);
            statements.push(self.expression_statement(conditional));
            statements
        } else {
            let call = self.rt_call("ref", vec![self.thunk(ref_expr), el]);
            vec![self.expression_statement(call)]
        }
    }

    fn component_ref_property(&mut self, ref_expr: Expression<'a>) -> ObjectPropertyKind<'a> {
        if self.is_assignable(&ref_expr) {
            let capture = self
                .capture_ref_target(&ref_expr)
                .expect("assignable ref target");
            let ref_name = self.fresh_name("_ref$");
            let param_name = self.fresh_name("r$");
            let decl = self.const_decl(&ref_name, capture.read);
            let test = self.ref_check_test(&ref_name);
            let apply = self.rt_call(
                "applyRef",
                vec![self.ident(&ref_name), self.ident(&param_name)],
            );
            let assign = Expression::new_assignment_expression(
                SPAN,
                AssignmentOperator::Assign,
                capture.target,
                self.ident(&param_name),
                &self.builder,
            );
            let conditional =
                Expression::new_conditional_expression(SPAN, test, apply, assign, &self.builder);
            let mut body = capture.decls;
            body.push(decl);
            body.push(self.expression_statement(conditional));
            let function = self.function_method(&[&param_name], body);
            ObjectPropertyKind::new_method_property(
                SPAN,
                ObjectMethodKind::Method,
                self.property_key("ref"),
                function,
                &self.builder,
            )
        } else {
            self.static_property("ref", ref_expr, false)
        }
    }

    fn parse_attr_value(&mut self, value: JSXAttributeValue<'a>) -> Expression<'a> {
        match value {
            JSXAttributeValue::StringLiteral(lit) => {
                let lit = lit.unbox();
                let decoded = decode_jsx_string(lit.value, self.allocator());
                self.string_js(decoded)
            }
            JSXAttributeValue::ExpressionContainer(container) => {
                let container = container.unbox();
                if container.expression.is_expression() {
                    let mut expr = container.expression.into_expression();
                    self.check_forbidden_await_yield(&expr);
                    self.visit_expression(&mut expr);
                    expr
                } else {
                    self.bool_expr(true)
                }
            }
            JSXAttributeValue::Element(el) => self.lower_element(el.unbox()).expr,
            JSXAttributeValue::Fragment(frag) => self.lower_fragment(frag.unbox()),
        }
    }

    fn parse_attributes(
        &mut self,
        attributes: ArenaVec<'a, JSXAttributeItem<'a>>,
    ) -> Vec<PropEntry<'a>> {
        let mut entries = Vec::new();
        for item in attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(spread) => {
                    let mut expr = spread.unbox().argument;
                    self.check_forbidden_await_yield(&expr);
                    self.visit_expression(&mut expr);
                    entries.push(PropEntry::Spread(expr));
                }
                JSXAttributeItem::Attribute(attribute) => {
                    let attribute = attribute.unbox();
                    let key = match attribute.name {
                        JSXAttributeName::Identifier(ident) => ident.name.as_str().to_owned(),
                        JSXAttributeName::NamespacedName(namespaced) => format!(
                            "{}:{}",
                            namespaced.namespace.name.as_str(),
                            namespaced.name.name.as_str()
                        ),
                    };
                    let value = match attribute.value {
                        Some(value) => self.parse_attr_value(value),
                        None => self.bool_expr(true),
                    };
                    if key == "ref" {
                        entries.retain(|entry| !matches!(entry, PropEntry::Ref(_)));
                        entries.push(PropEntry::Ref(value));
                    } else {
                        entries.push(PropEntry::Named { key, value });
                    }
                }
            }
        }
        entries
    }

    fn lower_children(
        &mut self,
        children: ArenaVec<'a, JSXChild<'a>>,
    ) -> Result<Vec<ChildItem<'a>>, ()> {
        let mut items = Vec::new();
        for child in children {
            match child {
                JSXChild::Text(text) => {
                    let text = text.unbox();
                    if let Some(value) = clean_jsx_text(text.value, self.allocator())
                        && !value.is_empty()
                    {
                        items.push(ChildItem::Text(value));
                    }
                }
                JSXChild::ExpressionContainer(container) => {
                    let container = container.unbox();
                    if container.expression.is_expression() {
                        let mut expr = container.expression.into_expression();
                        self.check_forbidden_await_yield(&expr);
                        self.visit_expression(&mut expr);
                        if let Some(text) = self.static_text_expr(&expr) {
                            items.push(ChildItem::Text(text));
                        } else if self.is_dynamic(&expr) {
                            items.push(ChildItem::Expr {
                                expr,
                                dynamic: true,
                            });
                        } else {
                            items.push(ChildItem::Expr {
                                expr,
                                dynamic: false,
                            });
                        }
                    }
                }
                JSXChild::Element(el) => {
                    let lowered = self.lower_element(el.unbox());
                    if lowered.concrete {
                        items.push(ChildItem::Concrete(lowered.expr));
                    } else {
                        items.push(ChildItem::Component(lowered.expr));
                    }
                }
                JSXChild::Fragment(frag) => {
                    let nested = self.lower_children(frag.unbox().children)?;
                    items.extend(nested);
                }
                JSXChild::Spread(spread) => {
                    let spread = spread.unbox();
                    let mut expr = spread.expression;
                    self.check_forbidden_await_yield(&expr);
                    self.visit_expression(&mut expr);
                    self.errors
                        .push(TsxError::jsx(self.file, self.loc_for_span(spread.span)));
                    items.push(ChildItem::Expr {
                        expr,
                        dynamic: true,
                    });
                }
            }
        }
        Ok(self.merge_adjacent_text(items))
    }

    fn merge_adjacent_text(&self, items: Vec<ChildItem<'a>>) -> Vec<ChildItem<'a>> {
        let mut merged: Vec<ChildItem<'a>> = Vec::new();
        for item in items {
            match item {
                ChildItem::Text(text) => {
                    if let Some(ChildItem::Text(previous)) = merged.last_mut() {
                        let mut builder = JSStrBuilder::with_capacity_in(
                            previous.len() + text.len(),
                            &self.allocator(),
                        );
                        builder.push_js_str(*previous);
                        builder.push_js_str(text);
                        *previous = builder.into_js_str();
                    } else {
                        merged.push(ChildItem::Text(text));
                    }
                }
                other => merged.push(other),
            }
        }
        merged
    }

    fn static_text_expr(&self, expr: &Expression<'a>) -> Option<JSStr<'a>> {
        match expr {
            Expression::StringLiteral(lit) => Some(lit.value),
            Expression::TemplateLiteral(template) if template.expressions.is_empty() => {
                if template.quasis.len() == 1 {
                    template.quasis[0].value.cooked
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn is_dynamic(&self, expr: &Expression<'a>) -> bool {
        let mut checker = DynamicChecker { dynamic: false };
        checker.visit_expression(expr);
        checker.dynamic
    }

    fn check_forbidden_await_yield(&mut self, expr: &Expression<'a>) {
        let mut checker = ForbiddenAwaitYield { span: None };
        checker.visit_expression(expr);
        if let Some(span) = checker.span {
            self.errors.push(TsxError::jsx(
                self.file,
                format!(
                    "await/yield cannot be used directly in JSX at {}",
                    self.loc_for_span(span)
                ),
            ));
        }
    }

    fn lower_fragment(&mut self, frag: JSXFragment<'a>) -> Expression<'a> {
        self.has_jsx = true;
        let span = frag.span;
        let _ = span;
        let items = match self.lower_children(frag.children) {
            Ok(items) => items,
            Err(()) => return self.null_expr(),
        };

        if items.is_empty() {
            return self.array_expr(Vec::new());
        }
        if items.len() == 1 {
            return self.fragment_item_expr(items.into_iter().next().unwrap());
        }
        let exprs = items
            .into_iter()
            .map(|item| self.fragment_item_expr(item))
            .collect();
        self.array_expr(exprs)
    }

    fn fragment_item_expr(&self, item: ChildItem<'a>) -> Expression<'a> {
        match item {
            ChildItem::Text(value) => self.string_js(value),
            ChildItem::Concrete(expr) | ChildItem::Component(expr) => expr,
            ChildItem::Expr { expr, dynamic } => {
                if dynamic {
                    self.rt_call("memo", vec![self.thunk(expr)])
                } else {
                    expr
                }
            }
        }
    }

    fn lower_element(&mut self, element: JSXElement<'a>) -> LoweredElement<'a> {
        self.has_jsx = true;
        let span = element.span;
        let JSXOpeningElement {
            span: tag_span,
            name: tag_name,
            attributes,
            ..
        } = element.opening_element.unbox();

        // Lower children first so explicit `children` attributes know whether
        // JSX children are present.
        let mut child_items = self.lower_children(element.children).unwrap_or_default();

        // Collect attributes and handle explicit children.
        let parsed_entries = self.parse_attributes(attributes);
        let children_attr = parsed_entries
            .iter()
            .position(|entry| matches!(entry, PropEntry::Named { key, .. } if key == "children"));
        let is_component = match &tag_name {
            JSXElementName::Identifier(ident) => {
                let name = ident.name.as_str();
                if ElementKind::from_tag(name).is_some() {
                    false
                } else if name.chars().next().is_some_and(char::is_uppercase) {
                    true
                } else {
                    self.errors.push(TsxError::jsx(
                        self.file,
                        format!(
                            "unknown intrinsic tag `{name}` at {}",
                            self.loc_for_span(tag_span)
                        ),
                    ));
                    return LoweredElement {
                        expr: self.null_expr(),
                        concrete: false,
                    };
                }
            }
            JSXElementName::NamespacedName(namespaced) => {
                self.errors.push(TsxError::jsx(
                    self.file,
                    format!(
                        "namespaced JSX tag `{}:{}` is not supported at {}",
                        namespaced.namespace.name.as_str(),
                        namespaced.name.name.as_str(),
                        self.loc_for_span(namespaced.span)
                    ),
                ));
                return LoweredElement {
                    expr: self.null_expr(),
                    concrete: false,
                };
            }
            JSXElementName::IdentifierReference(_)
            | JSXElementName::MemberExpression(_)
            | JSXElementName::ThisExpression(_) => true,
        };

        let has_spread = parsed_entries
            .iter()
            .any(|entry| matches!(entry, PropEntry::Spread(_)));

        let mut entries = parsed_entries;
        if let Some(index) = children_attr
            && index < entries.len()
        {
            match (is_component, child_items.is_empty()) {
                // Explicit `children` on a component without nested JSX stays
                // in its attribute position so spread precedence is preserved.
                (true, true) => {}
                (true, false) => {
                    entries.remove(index);
                }
                (false, false) => {
                    entries.remove(index);
                }
                (false, true) => {
                    let removed = entries.remove(index);
                    if let PropEntry::Named { value, .. } = removed {
                        let dynamic = self.is_dynamic(&value);
                        child_items.push(ChildItem::Expr {
                            expr: value,
                            dynamic,
                        });
                    }
                }
            }
        }

        if is_component {
            self.lower_component(tag_name, span, entries, child_items, has_spread)
        } else {
            self.lower_intrinsic(tag_name, tag_span, span, entries, child_items, has_spread)
        }
    }

    fn tag_name_expression(&mut self, name: JSXElementName<'a>) -> Expression<'a> {
        match name {
            JSXElementName::Identifier(ident) => {
                let ident_name = Ident::from_str_in(ident.name.as_str(), &self.allocator());
                Expression::new_identifier(ident.span, ident_name, &self.builder)
            }
            JSXElementName::IdentifierReference(ident) => Expression::Identifier(ident),
            JSXElementName::MemberExpression(member) => self.jsx_member_expression(member),
            JSXElementName::ThisExpression(this) => Expression::ThisExpression(this),
            JSXElementName::NamespacedName(_) => self.null_expr(),
        }
    }

    fn jsx_member_expression(
        &self,
        member: ArenaBox<'a, JSXMemberExpression<'a>>,
    ) -> Expression<'a> {
        let JSXMemberExpression {
            span,
            object,
            property,
            ..
        } = member.unbox();
        let object = match object {
            JSXMemberExpressionObject::IdentifierReference(ident) => Expression::Identifier(ident),
            JSXMemberExpressionObject::MemberExpression(inner) => self.jsx_member_expression(inner),
            JSXMemberExpressionObject::ThisExpression(this) => Expression::ThisExpression(this),
        };
        let property = IdentifierName::new(
            property.span,
            Ident::from_str_in(property.name.as_str(), &self.allocator()),
            &self.builder,
        );
        Expression::new_static_member_expression(span, object, property, false, &self.builder)
    }

    #[allow(clippy::too_many_arguments)]
    fn lower_intrinsic(
        &mut self,
        tag_name: JSXElementName<'a>,
        tag_span: Span,
        span: Span,
        mut entries: Vec<PropEntry<'a>>,
        mut child_items: Vec<ChildItem<'a>>,
        has_spread: bool,
    ) -> LoweredElement<'a> {
        let tag = match tag_name {
            JSXElementName::Identifier(ident) => {
                let name = ident.name.as_str();
                ElementKind::from_tag(name).unwrap_or(ElementKind::Row)
            }
            _ => ElementKind::Row,
        };
        let tag_str = tag.as_str();
        let loc = self.loc_for_span(span);

        let ref_position = entries
            .iter()
            .position(|entry| matches!(entry, PropEntry::Ref(_)));
        let ref_expr = ref_position.map(|index| match entries.remove(index) {
            PropEntry::Ref(value) => value,
            _ => unreachable!(),
        });
        let spreads_before_ref = ref_position.is_some_and(|ref_index| {
            entries
                .iter()
                .enumerate()
                .all(|(index, entry)| !matches!(entry, PropEntry::Spread(_)) || index < ref_index)
        });

        // Getters generated for spread attributes introduce a new `this` and
        // `arguments` receiver, so capture lexical values when needed.
        let (self_name, args_name, used_self, used_args) = if has_spread {
            let mut usage = LexicalUsage::default();
            for entry in &entries {
                match entry {
                    PropEntry::Named { value, .. } => usage.visit_expression(value),
                    PropEntry::Spread(value) | PropEntry::Ref(value) => {
                        usage.visit_expression(value)
                    }
                }
            }
            let self_name = usage.used_self.then(|| self.fresh_name("_self$"));
            let args_name = usage.used_args.then(|| self.fresh_name("_args$"));
            let (used_self, used_args) = if usage.used_self || usage.used_args {
                let mut rewrite = LexicalRewriter {
                    builder: &self.builder,
                    self_name: self_name.clone().unwrap_or_default(),
                    args_name: args_name.clone().unwrap_or_default(),
                    used_self: false,
                    used_args: false,
                };
                for entry in &mut entries {
                    match entry {
                        PropEntry::Named { value, .. } => rewrite.visit_expression(value),
                        PropEntry::Spread(value) | PropEntry::Ref(value) => {
                            rewrite.visit_expression(value)
                        }
                    }
                }
                (rewrite.used_self, rewrite.used_args)
            } else {
                (false, false)
            };
            (self_name, args_name, used_self, used_args)
        } else {
            (None, None, false, false)
        };

        if !has_spread {
            // Last duplicate attribute wins.
            let mut last = std::collections::HashMap::new();
            for (index, entry) in entries.iter().enumerate() {
                if let PropEntry::Named { key, .. } = entry {
                    last.insert(key.clone(), index);
                }
            }
            entries = entries
                .into_iter()
                .enumerate()
                .filter(|(index, entry)| match entry {
                    PropEntry::Named { key, .. } => last.get(key) == Some(index),
                    PropEntry::Spread(_) | PropEntry::Ref(_) => true,
                })
                .map(|(_, entry)| entry)
                .collect();
        }

        let mut static_props = Vec::new();
        let mut dynamic_props: Vec<(String, Expression<'a>)> = Vec::new();
        let mut spread_props: Option<Expression<'a>> = None;

        if has_spread {
            let mut args = Vec::new();
            for entry in entries {
                match entry {
                    PropEntry::Spread(expr) => {
                        let arg = if self.is_dynamic(&expr) {
                            self.thunk(expr)
                        } else {
                            expr
                        };
                        args.push(arg);
                    }
                    PropEntry::Named { key, value } => {
                        let dynamic = self.is_dynamic(&value);
                        args.push(
                            self.object_expr(vec![self.static_property(&key, value, dynamic)]),
                        );
                    }
                    PropEntry::Ref(_) => {}
                }
            }
            spread_props = Some(self.rt_call("mergeProps", args));
        } else {
            for entry in entries {
                match entry {
                    PropEntry::Spread(_) | PropEntry::Ref(_) => {}
                    PropEntry::Named { key, value } => {
                        if self.is_dynamic(&value) {
                            dynamic_props.push((key, value));
                        } else {
                            static_props.push(ObjectPropertyKind::new_object_property(
                                SPAN,
                                self.property_key(&key),
                                value,
                                false,
                                &self.builder,
                            ));
                        }
                    }
                }
            }
        }

        let props_obj = self.object_expr(static_props);
        let create_args = vec![self.string(tag_str), props_obj, self.string(&loc)];
        let create_expr = self.rt_call("createElement", create_args);

        let has_children = !child_items.is_empty();
        let needs_iife = has_children
            || ref_expr.is_some()
            || spread_props.is_some()
            || !dynamic_props.is_empty();

        if !needs_iife {
            let _ = tag_span;
            return LoweredElement {
                expr: create_expr,
                concrete: true,
            };
        }

        let el_name = self.fresh_name("_el$");
        let mut statements = vec![self.const_decl(&el_name, create_expr)];

        // Emit concrete child nodes first, preserving their temp names for markers.
        let mut concrete_names: Vec<Option<String>> = vec![None; child_items.len()];
        for (index, item) in child_items.iter_mut().enumerate() {
            match item {
                ChildItem::Text(value) => {
                    let text_name = self.fresh_name("_el$");
                    let text_expr = self.rt_call("createTextNode", vec![self.string_js(*value)]);
                    statements.push(self.const_decl(&text_name, text_expr));
                    let insert = self.rt_call(
                        "insertNode",
                        vec![self.ident(&el_name), self.ident(&text_name)],
                    );
                    statements.push(self.expression_statement(insert));
                    concrete_names[index] = Some(text_name);
                }
                ChildItem::Concrete(expr) => {
                    let node_name = self.fresh_name("_el$");
                    let expr = std::mem::replace(expr, self.null_expr());
                    statements.push(self.const_decl(&node_name, expr));
                    let insert = self.rt_call(
                        "insertNode",
                        vec![self.ident(&el_name), self.ident(&node_name)],
                    );
                    statements.push(self.expression_statement(insert));
                    concrete_names[index] = Some(node_name);
                }
                ChildItem::Component(_) | ChildItem::Expr { .. } => {}
            }
        }

        // Then insert dynamic/component/static-expression children with a
        // marker pointing at the next concrete sibling.
        let mut deferred: Vec<(usize, ChildItem<'a>)> = Vec::new();
        for (index, item) in child_items.drain(..).enumerate() {
            match item {
                ChildItem::Text(_) | ChildItem::Concrete(_) => {}
                other => deferred.push((index, other)),
            }
        }
        for (index, item) in deferred {
            let marker = concrete_names[index + 1..]
                .iter()
                .find_map(|name| name.as_deref())
                .map(|name| self.ident(name))
                .unwrap_or_else(|| self.null_expr());
            let value = match item {
                ChildItem::Component(expr) => expr,
                ChildItem::Expr {
                    expr,
                    dynamic: false,
                } => expr,
                ChildItem::Expr {
                    expr,
                    dynamic: true,
                } => self.dynamic_child_accessor(expr),
                _ => continue,
            };
            let insert = self.rt_call("insert", vec![self.ident(&el_name), value, marker]);
            statements.push(self.expression_statement(insert));
        }

        let mut ref_statements = ref_expr.map(|expr| self.intrinsic_ref_statements(&el_name, expr));
        let mut spread_statement = spread_props.map(|spread| {
            let call = self.rt_call(
                "spread",
                vec![self.ident(&el_name), spread, self.bool_expr(has_children)],
            );
            self.expression_statement(call)
        });
        if spreads_before_ref {
            if let Some(statement) = spread_statement.take() {
                statements.push(statement);
            }
            if let Some(ref_statements) = ref_statements.take() {
                statements.extend(ref_statements);
            }
        } else {
            if let Some(ref_statements) = ref_statements.take() {
                statements.extend(ref_statements);
            }
            if let Some(statement) = spread_statement.take() {
                statements.push(statement);
            }
        }
        for (key, value) in dynamic_props {
            let thunk = self.thunk(value);
            let el = self.ident(&el_name);
            let set_prop = self.rt_call(
                "setProp",
                vec![
                    el.clone_in(self.allocator()),
                    self.string(&key),
                    self.ident("v"),
                    self.ident("p"),
                ],
            );
            let callback = self.arrow_block(&["v", "p"], vec![self.expression_statement(set_prop)]);
            let effect = self.rt_call("effect", vec![thunk, callback]);
            statements.push(self.expression_statement(effect));
        }
        statements.push(Statement::new_return_statement(
            SPAN,
            Some(self.ident(&el_name)),
            &self.builder,
        ));

        let mut param_names = Vec::new();
        let mut arg_exprs = Vec::new();
        if used_self {
            param_names.push(self_name.as_deref().unwrap_or("_self$"));
            arg_exprs.push(Expression::new_this_expression(SPAN, &self.builder));
        }
        if used_args {
            param_names.push(args_name.as_deref().unwrap_or("_args$"));
            arg_exprs.push(self.ident("arguments"));
        }
        let iife = self.arrow_block(&param_names, statements);
        let call = self.call(iife, arg_exprs);
        LoweredElement {
            expr: call,
            concrete: true,
        }
    }

    fn dynamic_child_accessor(&mut self, expr: Expression<'a>) -> Expression<'a> {
        // For dynamic conditionals, memoize the test outside the accessor so
        // switching branches does not rebuild the selected branch eagerly.
        match &expr {
            Expression::ConditionalExpression(cond) if self.is_dynamic(&cond.test) => {
                if self.is_dynamic(&cond.consequent) || self.is_dynamic(&cond.alternate) {
                    return self.memoized_conditional_accessor(expr);
                }
            }
            Expression::LogicalExpression(logical)
                if logical.operator == LogicalOperator::And
                    && self.is_dynamic(&logical.left)
                    && self.is_dynamic(&logical.right) =>
            {
                return self.memoized_and_accessor(expr);
            }
            _ => {}
        }
        self.thunk(expr)
    }

    fn memoized_conditional_accessor(&mut self, expr: Expression<'a>) -> Expression<'a> {
        let Expression::ConditionalExpression(cond) = expr else {
            return self.null_expr();
        };
        let ConditionalExpression {
            span,
            test,
            consequent,
            alternate,
            ..
        } = cond.unbox();
        let test_name = self.fresh_name("_c$");
        let mem_test = self.rt_call(
            "memo",
            vec![self.thunk(Expression::new_unary_expression(
                SPAN,
                UnaryOperator::LogicalNot,
                Expression::new_unary_expression(
                    SPAN,
                    UnaryOperator::LogicalNot,
                    test,
                    &self.builder,
                ),
                &self.builder,
            ))],
        );
        let decl = self.const_decl(&test_name, mem_test);
        let call_test = self.call(self.ident(&test_name), Vec::new());
        let conditional = Expression::new_conditional_expression(
            SPAN,
            call_test,
            consequent,
            alternate,
            &self.builder,
        );
        let return_accessor =
            Statement::new_return_statement(SPAN, Some(self.thunk(conditional)), &self.builder);
        let iife = self.arrow_block(&[], vec![decl, return_accessor]);
        let _ = span;
        self.call(iife, Vec::new())
    }

    fn memoized_and_accessor(&mut self, expr: Expression<'a>) -> Expression<'a> {
        let Expression::LogicalExpression(logical) = expr else {
            return self.null_expr();
        };
        let LogicalExpression {
            left, right, span, ..
        } = logical.unbox();
        let value_name = self.fresh_name("_c$");
        let test_name = self.fresh_name("_v$");
        let mem_value = self.rt_call("memo", vec![self.thunk(left)]);
        let value_decl = self.const_decl(&value_name, mem_value);
        let call_value = self.call(self.ident(&value_name), Vec::new());
        let mem_test = self.rt_call(
            "memo",
            vec![self.thunk(Expression::new_unary_expression(
                SPAN,
                UnaryOperator::LogicalNot,
                Expression::new_unary_expression(
                    SPAN,
                    UnaryOperator::LogicalNot,
                    call_value.clone_in(self.allocator()),
                    &self.builder,
                ),
                &self.builder,
            ))],
        );
        let test_decl = self.const_decl(&test_name, mem_test);
        let call_test = self.call(self.ident(&test_name), Vec::new());
        let conditional = Expression::new_conditional_expression(
            SPAN,
            call_test,
            right,
            self.call(self.ident(&value_name), Vec::new()),
            &self.builder,
        );
        let return_accessor =
            Statement::new_return_statement(SPAN, Some(self.thunk(conditional)), &self.builder);
        let iife = self.arrow_block(&[], vec![value_decl, test_decl, return_accessor]);
        let _ = span;
        self.call(iife, Vec::new())
    }

    fn lower_component(
        &mut self,
        tag_name: JSXElementName<'a>,
        span: Span,
        entries: Vec<PropEntry<'a>>,
        child_items: Vec<ChildItem<'a>>,
        has_spread: bool,
    ) -> LoweredElement<'a> {
        let tag_expr = self.tag_name_expression(tag_name);

        // Generated children prop.
        let mut child_entries = Vec::new();
        if !child_items.is_empty() {
            let child_value = self.component_children_value(child_items);
            child_entries.push(PropEntry::Named {
                key: "children".to_owned(),
                value: child_value,
            });
        }

        let mut entries = entries;
        let mut usage = LexicalUsage::default();
        for entry in &entries {
            match entry {
                PropEntry::Named { value, .. }
                | PropEntry::Spread(value)
                | PropEntry::Ref(value) => usage.visit_expression(value),
            }
        }
        for entry in &child_entries {
            if let PropEntry::Named { value, .. } = entry {
                usage.visit_expression(value);
            }
        }

        let self_name = usage.used_self.then(|| self.fresh_name("_self$"));
        let args_name = usage.used_args.then(|| self.fresh_name("_args$"));
        let (used_self, used_args) = if usage.used_self || usage.used_args {
            let mut rewrite = LexicalRewriter {
                builder: &self.builder,
                self_name: self_name.clone().unwrap_or_default(),
                args_name: args_name.clone().unwrap_or_default(),
                used_self: false,
                used_args: false,
            };
            for entry in &mut entries {
                match entry {
                    PropEntry::Named { value, .. }
                    | PropEntry::Spread(value)
                    | PropEntry::Ref(value) => rewrite.visit_expression(value),
                }
            }
            for entry in &mut child_entries {
                if let PropEntry::Named { value, .. } = entry {
                    rewrite.visit_expression(value);
                }
            }
            (rewrite.used_self, rewrite.used_args)
        } else {
            (false, false)
        };

        let mut ordered = entries;
        ordered.extend(child_entries);

        let props_obj = if has_spread {
            let mut args = Vec::new();
            for entry in ordered {
                match entry {
                    PropEntry::Spread(expr) => {
                        let arg = if self.is_dynamic(&expr) {
                            self.thunk(expr)
                        } else {
                            expr
                        };
                        args.push(arg);
                    }
                    PropEntry::Named { key, value } => {
                        let dynamic = self.is_dynamic(&value);
                        args.push(
                            self.object_expr(vec![self.static_property(&key, value, dynamic)]),
                        );
                    }
                    PropEntry::Ref(expr) => {
                        let property = self.component_ref_property(expr);
                        args.push(self.object_expr(vec![property]));
                    }
                }
            }
            self.rt_call("mergeProps", args)
        } else {
            let mut properties = Vec::new();
            for entry in ordered {
                match entry {
                    PropEntry::Spread(_) => {}
                    PropEntry::Named { key, value } => {
                        let dynamic = self.is_dynamic(&value);
                        properties.push(self.static_property(&key, value, dynamic));
                    }
                    PropEntry::Ref(expr) => {
                        properties.push(self.component_ref_property(expr));
                    }
                }
            }
            self.object_expr(properties)
        };

        let create = self.rt_call("createComponent", vec![tag_expr, props_obj]);
        if used_self || used_args {
            let mut param_names = Vec::new();
            let mut arg_exprs = Vec::new();
            if used_self {
                param_names.push(self_name.as_deref().unwrap_or("_self$"));
                arg_exprs.push(Expression::new_this_expression(SPAN, &self.builder));
            }
            if used_args {
                param_names.push(args_name.as_deref().unwrap_or("_args$"));
                arg_exprs.push(self.ident("arguments"));
            }
            let arrow = self.arrow(&param_names, create);
            let call = self.call(arrow, arg_exprs);
            let _ = span;
            LoweredElement {
                expr: call,
                concrete: false,
            }
        } else {
            let _ = span;
            LoweredElement {
                expr: create,
                concrete: false,
            }
        }
    }

    fn component_children_value(&self, items: Vec<ChildItem<'a>>) -> Expression<'a> {
        if items.len() == 1 {
            return match items.into_iter().next().unwrap() {
                ChildItem::Text(value) => self.string_js(value),
                ChildItem::Concrete(expr) | ChildItem::Component(expr) => expr,
                ChildItem::Expr { expr, .. } => expr,
            };
        }
        let exprs = items
            .into_iter()
            .map(|item| match item {
                ChildItem::Text(value) => self.string_js(value),
                ChildItem::Concrete(expr) | ChildItem::Component(expr) => expr,
                ChildItem::Expr { expr, dynamic } => {
                    if dynamic {
                        self.rt_call("memo", vec![self.thunk(expr)])
                    } else {
                        expr
                    }
                }
            })
            .collect();
        self.array_expr(exprs)
    }
}

impl<'a, 's> VisitMut<'a> for JsxLowering<'a, 's> {
    fn enter_scope(&mut self, _flags: ScopeFlags, scope_id: &std::cell::Cell<Option<ScopeId>>) {
        if let Some(id) = scope_id.get() {
            self.scope_stack.push(id);
        }
    }

    fn leave_scope(&mut self) {
        self.scope_stack.pop();
    }

    fn visit_expression(&mut self, expr: &mut Expression<'a>) {
        match expr {
            Expression::JSXElement(_) => {
                let old = expr.take_in(&self.builder);
                let Expression::JSXElement(element) = old else {
                    unreachable!();
                };
                let lowered = self.lower_element(element.unbox());
                *expr = lowered.expr;
                return;
            }
            Expression::JSXFragment(_) => {
                let old = expr.take_in(&self.builder);
                let Expression::JSXFragment(fragment) = old else {
                    unreachable!();
                };
                *expr = self.lower_fragment(fragment.unbox());
                return;
            }
            _ => {}
        }
        walk_expression_mut(self, expr);
    }

    fn visit_jsx_expression_container(&mut self, it: &mut JSXExpressionContainer<'a>) {
        walk_jsx_expression_container(self, it);
    }
}

struct DynamicChecker {
    dynamic: bool,
}

impl<'a> Visit<'a> for DynamicChecker {
    fn visit_function(&mut self, _it: &Function<'a>, _flags: ScopeFlags) {}

    fn visit_class(&mut self, _it: &Class<'a>) {}

    fn visit_expression(&mut self, expr: &Expression<'a>) {
        if self.dynamic {
            return;
        }
        match expr {
            Expression::CallExpression(_)
            | Expression::NewExpression(_)
            | Expression::ImportExpression(_)
            | Expression::AwaitExpression(_)
            | Expression::YieldExpression(_)
            | Expression::TaggedTemplateExpression(_)
            | Expression::ChainExpression(_)
            | Expression::StaticMemberExpression(_)
            | Expression::ComputedMemberExpression(_)
            | Expression::PrivateFieldExpression(_)
            | Expression::JSXElement(_)
            | Expression::JSXFragment(_) => {
                self.dynamic = true;
            }
            Expression::FunctionExpression(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::ClassExpression(_) => {}
            _ => walk_expression_visit(self, expr),
        }
    }
}

struct ForbiddenAwaitYield {
    span: Option<Span>,
}

impl<'a> Visit<'a> for ForbiddenAwaitYield {
    fn visit_function(&mut self, _it: &Function<'a>, _flags: ScopeFlags) {}

    fn visit_class(&mut self, _it: &Class<'a>) {}

    fn visit_expression(&mut self, expr: &Expression<'a>) {
        if self.span.is_some() {
            return;
        }
        match expr {
            Expression::AwaitExpression(await_expr) => {
                self.span = Some(await_expr.span);
            }
            Expression::YieldExpression(yield_expr) => {
                self.span = Some(yield_expr.span);
            }
            Expression::FunctionExpression(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::ClassExpression(_) => {}
            _ => walk_expression_visit(self, expr),
        }
    }
}

#[derive(Default)]
struct LexicalUsage {
    used_self: bool,
    used_args: bool,
}

impl<'a> Visit<'a> for LexicalUsage {
    fn visit_function(&mut self, _it: &Function<'a>, _flags: ScopeFlags) {}

    fn visit_class(&mut self, _it: &Class<'a>) {}

    fn visit_expression(&mut self, expr: &Expression<'a>) {
        match expr {
            Expression::ThisExpression(_) => self.used_self = true,
            Expression::Identifier(ident) if ident.name == "arguments" => self.used_args = true,
            Expression::JSXElement(_) | Expression::JSXFragment(_) => {}
            _ => walk_expression_visit(self, expr),
        }
    }
}

struct LexicalRewriter<'a, 'b> {
    builder: &'b AstBuilder<'a>,
    self_name: String,
    args_name: String,
    used_self: bool,
    used_args: bool,
}

impl<'a, 'b> VisitMut<'a> for LexicalRewriter<'a, 'b> {
    fn visit_function(&mut self, _it: &mut Function<'a>, _flags: ScopeFlags) {}

    fn visit_class(&mut self, _it: &mut Class<'a>) {}

    fn visit_expression(&mut self, expr: &mut Expression<'a>) {
        match expr {
            Expression::ThisExpression(_) => {
                self.used_self = true;
                let ident = Ident::from_str_in(&self.self_name, &self.builder.allocator());
                *expr = Expression::new_identifier(SPAN, ident, self.builder);
                return;
            }
            Expression::Identifier(ident) if ident.name == "arguments" => {
                self.used_args = true;
                let ident = Ident::from_str_in(&self.args_name, &self.builder.allocator());
                *expr = Expression::new_identifier(SPAN, ident, self.builder);
                return;
            }
            Expression::JSXElement(_) | Expression::JSXFragment(_) => return,
            _ => {}
        }
        walk_expression_mut(self, expr);
    }
}
