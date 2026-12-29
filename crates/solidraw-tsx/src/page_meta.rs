//! Static readers for page metadata without executing JavaScript.
//!
//! Page modules may export a string literal `name`, and `pages/_meta.ts` may
//! default-export a literal `{ order: [...] }`. Both are read from the Oxc AST
//! so listing and ordering pages never runs project code.

use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_parser::{ParseOptions, Source};
use solidraw_core::PagesMeta;

use crate::error::TsxError;
use crate::transform::{render_diagnostics, source_type_for};

fn parse<'a>(
    source: &'a str,
    file: &str,
    allocator: &'a Allocator,
) -> Result<oxc_ast::ast::Program<'a>, TsxError> {
    let parsed = Source::from_str(source, source_type_for(file), allocator).parse_with_options(
        ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        },
    );
    if !parsed.diagnostics.is_empty() {
        let message = render_diagnostics(parsed.diagnostics, source);
        return Err(TsxError::parse(file, message));
    }
    Ok(parsed.program)
}

/// Read `export const name = "..."` from a page module.
///
/// Returns `Ok(None)` when the page has no static string `name`. TypeScript
/// assertions (`as`, `satisfies`) and parentheses are unwrapped.
pub fn page_name(source: &str, file: &str) -> Result<Option<String>, TsxError> {
    let allocator = Allocator::default();
    let program = parse(source, file, &allocator)?;
    for statement in &program.body {
        let Statement::ExportDeclaration(export) = statement else {
            continue;
        };
        let Declaration::VariableDeclaration(declaration) = &export.declaration else {
            continue;
        };
        for declarator in &declaration.declarations {
            let BindingPattern::BindingIdentifier(identifier) = &declarator.id else {
                continue;
            };
            if identifier.name != "name" {
                continue;
            }
            if let Some(init) = &declarator.init
                && let Some(value) = static_string(init)
            {
                return Ok(Some(value));
            }
        }
    }
    Ok(None)
}

/// Read `export default { order: [...] }` from `pages/_meta.ts`.
///
/// Returns `Ok(Some(meta))` for a static object (with or without `order`), and
/// `Ok(None)` when the default export or its `order` value is not static.
pub fn pages_meta(source: &str, file: &str) -> Result<Option<PagesMeta>, TsxError> {
    let allocator = Allocator::default();
    let program = parse(source, file, &allocator)?;
    for statement in &program.body {
        let Statement::ExportDefaultDeclaration(export) = statement else {
            continue;
        };
        let Some(expression) = export.declaration.as_expression() else {
            return Ok(None);
        };
        let Expression::ObjectExpression(object) = unwrap(expression) else {
            return Ok(None);
        };
        let mut meta = PagesMeta::default();
        for property in &object.properties {
            let ObjectPropertyKind::ObjectProperty(property) = property else {
                continue;
            };
            let key = match &property.key {
                PropertyKey::StaticIdentifier(identifier) => identifier.name.as_str(),
                PropertyKey::StaticStringLiteral(literal) => literal.value.as_str().unwrap_or(""),
                _ => continue,
            };
            if key != "order" {
                continue;
            }
            let Expression::ArrayExpression(array) = unwrap(&property.value) else {
                return Ok(None);
            };
            let mut order = Vec::with_capacity(array.elements.len());
            for element in &array.elements {
                let Some(element) = element.as_expression() else {
                    return Ok(None);
                };
                let Some(slug) = static_string(element) else {
                    return Ok(None);
                };
                order.push(slug);
            }
            meta.order = Some(order);
        }
        return Ok(Some(meta));
    }
    Ok(None)
}

fn unwrap<'a, 'b>(mut expression: &'b Expression<'a>) -> &'b Expression<'a> {
    loop {
        expression = match expression {
            Expression::ParenthesizedExpression(inner) => &inner.expression,
            Expression::TSAsExpression(inner) => &inner.expression,
            Expression::TSSatisfiesExpression(inner) => &inner.expression,
            Expression::TSTypeAssertion(inner) => &inner.expression,
            Expression::TSNonNullExpression(inner) => &inner.expression,
            _ => return expression,
        };
    }
}

fn static_string(expression: &Expression<'_>) -> Option<String> {
    match unwrap(expression) {
        Expression::StringLiteral(literal) => literal.value.as_str().map(ToOwned::to_owned),
        Expression::TemplateLiteral(template)
            if template.expressions.is_empty() && template.quasis.len() == 1 =>
        {
            template.quasis[0]
                .value
                .cooked
                .as_ref()
                .and_then(|value| value.as_str().map(ToOwned::to_owned))
                .or_else(|| Some(template.quasis[0].value.raw.as_str().to_owned()))
        }
        _ => None,
    }
}
