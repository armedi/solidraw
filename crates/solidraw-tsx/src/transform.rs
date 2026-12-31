//! TSX parsing, TypeScript stripping, JSX lowering, and code generation.

use std::{borrow::Cow, collections::BTreeSet, path::Path};

use oxc_allocator::Allocator;
use oxc_ast::{ast::*, builder::AstBuilder};
use oxc_ast_visit::{Visit, VisitMut, walk};
use oxc_codegen::Codegen;
use oxc_parser::{ParseOptions, Source};
use oxc_semantic::SemanticBuilder;
use oxc_span::{SourceType, Span};
use oxc_transformer::{
    JsxOptions, TransformOptions as OxcTransformOptions, Transformer, TypeScriptOptions,
};

use crate::{error::TsxError, jsx::JsxLowering, loc::LineIndex};

/// Options for [`transform_tsx`].
#[derive(Clone, Debug)]
pub struct TransformOptions {
    /// Project-relative file name (using `/` separators), stamped into
    /// intrinsic element `SourceLoc` values.
    pub file: String,
    /// Module specifier used for the generated namespace runtime import.
    ///
    /// Defaults to `solidraw:runtime`.
    pub runtime_module: String,
}

impl TransformOptions {
    /// Create options for a file with the default runtime module.
    pub fn new(file: impl Into<String>) -> Self {
        Self {
            file: file.into(),
            runtime_module: "solidraw:runtime".to_owned(),
        }
    }
}

/// How an import request reaches its target module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportKind {
    /// A static `import` or `export ... from` declaration.
    Static,
    /// A dynamic `import()` expression with a literal specifier.
    Dynamic,
}

/// Import and re-export requests observed in a transformed module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportRequest {
    /// The original module specifier.
    pub specifier: String,
    /// Static or dynamic import.
    pub kind: ImportKind,
    /// Requested export names (`"default"` for default imports, `"*"` for
    /// namespace imports, imported names for named imports/re-exports).
    pub names: Vec<String>,
}

/// Result of transforming one TSX/TS/JSX/JS module.
#[derive(Clone, Debug)]
pub struct TransformOutput {
    /// Generated JavaScript source.
    pub code: String,
    /// Imports/re-exports collected after TypeScript type-only imports have
    /// been stripped.
    pub imports: Vec<ImportRequest>,
    /// Whether any JSX was lowered (and thus the runtime import was added).
    pub has_jsx: bool,
    /// The generated runtime namespace binding name, when JSX was lowered.
    pub runtime_name: Option<String>,
}

/// Transform TSX/TS/JSX/JS source into JavaScript targeting the Solid-universal
/// runtime.
///
/// TypeScript types are stripped with `oxc_transformer` before the custom JSX
/// lowering pass runs, while JSX spans still reference the original source
/// bytes. Intrinsic elements are stamped with
/// `<file>:<line>:<col>:<start>:<end>` using those original spans.
pub fn transform_tsx(source: &str, opts: &TransformOptions) -> Result<TransformOutput, TsxError> {
    let allocator = Allocator::default();
    let source_type = source_type_for(&opts.file);
    let parsed =
        Source::from_str(source, source_type, &allocator).parse_with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        });
    if !parsed.diagnostics.is_empty() {
        let message = render_diagnostics(parsed.diagnostics, source);
        return Err(TsxError::parse(&opts.file, message));
    }
    let mut program = parsed.program;

    let semantic = SemanticBuilder::new_compiler()
        .with_check_syntax_error(true)
        .with_enum_eval(true)
        .build(&program);
    if !semantic.diagnostics.is_empty() {
        let message = render_diagnostics(semantic.diagnostics, source);
        return Err(TsxError::parse(&opts.file, message));
    }
    let scoping = semantic.semantic.into_scoping();

    let options = OxcTransformOptions {
        jsx: JsxOptions::disable(),
        typescript: TypeScriptOptions {
            jsx_pragma: Cow::Borrowed("__rt"),
            jsx_pragma_frag: Cow::Borrowed("__rt"),
            ..TypeScriptOptions::default()
        },
        ..OxcTransformOptions::default()
    };
    let transformed = Transformer::new(&allocator, Path::new(&opts.file), &options)
        .build_with_scoping(scoping, &mut program);
    if !transformed.diagnostics.is_empty() {
        let message = render_diagnostics(transformed.diagnostics, source);
        return Err(TsxError::parse(&opts.file, message));
    }
    let scoping = transformed.scoping;
    let runtime_name = choose_runtime_name(&program, &scoping);

    let lines = LineIndex::new(source);
    let lowering = {
        let builder = AstBuilder::from_program(&allocator, &program);
        let mut lowering = JsxLowering::new(
            builder,
            &opts.file,
            source,
            &lines,
            &scoping,
            runtime_name.clone(),
        );
        lowering.visit_program(&mut program);
        lowering.finish()
    };
    let (has_jsx, jsx_error) = lowering;
    if let Some(error) = jsx_error {
        return Err(error);
    }

    let mut collector = ImportCollector {
        imports: Vec::new(),
        invalid_dynamic_import: None,
    };
    collector.visit_program(&program);
    if let Some(span) = collector.invalid_dynamic_import {
        return Err(TsxError::jsx(
            &opts.file,
            format!(
                "non-literal dynamic import is not supported (bytes {}..{})",
                span.start, span.end
            ),
        ));
    }

    let hashbang = program
        .hashbang
        .take()
        .map(|hashbang| format!("#!{}", hashbang.value.as_str()));
    let mut code = Codegen::new().build(&program).code;
    if has_jsx {
        let runtime = serde_json::to_string(&opts.runtime_module)
            .unwrap_or_else(|_| "\"solidraw:runtime\"".to_owned());
        code = format!("import * as {runtime_name} from {runtime};\n{code}");
    }
    if let Some(hashbang) = hashbang {
        code = format!("{hashbang}\n{code}");
    }

    Ok(TransformOutput {
        code,
        imports: collector.imports,
        has_jsx,
        runtime_name: has_jsx.then_some(runtime_name),
    })
}

struct IdentifierCollector {
    names: BTreeSet<String>,
}

impl<'a> Visit<'a> for IdentifierCollector {
    fn visit_identifier_reference(&mut self, ident: &IdentifierReference<'a>) {
        self.names.insert(ident.name.as_str().to_owned());
    }

    fn visit_binding_identifier(&mut self, ident: &BindingIdentifier<'a>) {
        self.names.insert(ident.name.as_str().to_owned());
    }
}

fn choose_runtime_name(program: &Program<'_>, scoping: &oxc_semantic::Scoping) -> String {
    let mut used: BTreeSet<String> = scoping.symbol_names().map(str::to_owned).collect();
    let mut collector = IdentifierCollector {
        names: BTreeSet::new(),
    };
    collector.visit_program(program);
    used.extend(collector.names);
    if !used.contains("__rt") {
        return "__rt".to_owned();
    }
    let mut index = 1usize;
    loop {
        let candidate = format!("__rt${index}");
        if !used.contains(&candidate) {
            return candidate;
        }
        index += 1;
    }
}

pub(crate) fn render_diagnostics(
    diagnostics: oxc_diagnostics::Diagnostics,
    source: &str,
) -> String {
    diagnostics
        .into_iter()
        .map(|diagnostic| diagnostic.render_with_source_code(source))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn source_type_for(file: &str) -> SourceType {
    let extension = Path::new(file)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default();
    match extension {
        "tsx" => SourceType::tsx(),
        "ts" | "mts" | "cts" => SourceType::ts(),
        "jsx" => SourceType::jsx(),
        "js" | "mjs" | "cjs" => SourceType::mjs().with_jsx(true),
        _ => SourceType::tsx(),
    }
}

struct ImportCollector {
    imports: Vec<ImportRequest>,
    invalid_dynamic_import: Option<Span>,
}

impl ImportCollector {
    fn push(&mut self, specifier: String, kind: ImportKind, names: Vec<String>) {
        self.imports.push(ImportRequest {
            specifier,
            kind,
            names,
        });
    }
}

fn string_value(value: oxc_str::JSStr<'_>) -> String {
    value.as_str().map(ToOwned::to_owned).unwrap_or_default()
}

fn module_export_name(name: &ModuleExportName<'_>) -> String {
    match name {
        ModuleExportName::IdentifierName(ident) => ident.name.as_str().to_owned(),
        ModuleExportName::IdentifierReference(ident) => ident.name.as_str().to_owned(),
        ModuleExportName::StringLiteral(lit) => string_value(lit.value),
    }
}

impl<'a> Visit<'a> for ImportCollector {
    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        if decl.import_kind != ImportOrExportKind::Type {
            let mut names = Vec::new();
            if let Some(specifiers) = &decl.specifiers {
                for specifier in specifiers {
                    match specifier {
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(_) => {
                            names.push("default".to_owned());
                        }
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => {
                            names.push("*".to_owned());
                        }
                        ImportDeclarationSpecifier::ImportSpecifier(spec) => {
                            if spec.import_kind != ImportOrExportKind::Type {
                                names.push(module_export_name(&spec.imported));
                            }
                        }
                    }
                }
            }
            self.push(string_value(decl.source.value), ImportKind::Static, names);
        }
        walk::walk_import_declaration(self, decl);
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        if decl.export_kind != ImportOrExportKind::Type {
            let mut names = Vec::new();
            for specifier in &decl.specifiers {
                if specifier.export_kind != ImportOrExportKind::Type {
                    names.push(module_export_name(&specifier.local));
                }
            }
            self.push(string_value(decl.source.value), ImportKind::Static, names);
        }
        walk::walk_export_from_declaration(self, decl);
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        if decl.export_kind != ImportOrExportKind::Type {
            self.push(
                string_value(decl.source.value),
                ImportKind::Static,
                Vec::new(),
            );
        }
        walk::walk_export_all_declaration(self, decl);
    }

    fn visit_import_expression(&mut self, expr: &ImportExpression<'a>) {
        if let Expression::StringLiteral(lit) = &expr.source {
            self.push(string_value(lit.value), ImportKind::Dynamic, Vec::new());
        } else if self.invalid_dynamic_import.is_none() {
            self.invalid_dynamic_import = Some(expr.span);
        }
        walk::walk_import_expression(self, expr);
    }
}
