//! Prepared module graph for execution in `solidraw-js`.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt, fs,
    path::{Path, PathBuf},
};

use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_parser::{ParseOptions, Source};
use oxc_semantic::{Scoping, SemanticBuilder};
use oxc_span::{SourceType, Span};
use oxc_syntax::identifier::is_identifier_name;

use crate::{
    error::TsxError,
    resolver::{ModuleKind, ModuleResolver, relative_posix},
    transform::{
        ImportKind, ImportRequest, TransformOptions, TransformOutput, render_diagnostics,
        transform_tsx,
    },
};

/// Stable identifier of a module in a [`ModuleGraph`].
///
/// File modules use project-relative POSIX paths; lazy CommonJS bodies use
/// `<path>?cjs`; virtual modules use their specifier.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ModuleId(pub String);

impl ModuleId {
    /// Create a module id from a string.
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    /// Borrow the raw id text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ModuleId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<String> for ModuleId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for ModuleId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

/// Hash identifying one revision of a source file's text within this process.
pub fn source_hash(source: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    source.hash(&mut hasher);
    hasher.finish()
}

/// One transformed module ready to load into a JS runtime.
#[derive(Clone, Debug)]
pub struct PreparedModule {
    /// Module id.
    pub id: ModuleId,
    /// Project-relative file name (or virtual id), used in source locations.
    pub file: String,
    /// Absolute path on disk, if this is a file module.
    pub path: Option<PathBuf>,
    /// Owning npm package name, for files inside `node_modules`.
    pub package: Option<String>,
    /// Module kind.
    pub kind: ModuleKind,
    /// Transformed JavaScript source.
    pub code: String,
    /// [`source_hash`] of the original file text, if this is a file module.
    pub source_hash: Option<u64>,
    /// Resolved import specifier -> target module id.
    pub imports: BTreeMap<String, ModuleId>,
}

/// Complete module graph rooted at an entry module.
#[derive(Clone, Debug)]
pub struct ModuleGraph {
    /// Entry module id.
    pub entry: ModuleId,
    /// All prepared modules keyed by id.
    pub modules: BTreeMap<ModuleId, PreparedModule>,
}

impl ModuleGraph {
    /// Look up a prepared module.
    pub fn get(&self, id: &ModuleId) -> Option<&PreparedModule> {
        self.modules.get(id)
    }

    /// Resolve an import specifier from an already loaded module.
    pub fn resolve(&self, importer: &ModuleId, specifier: &str) -> Option<&ModuleId> {
        self.modules.get(importer)?.imports.get(specifier)
    }
}

/// Options for [`prepare_module_graph`].
#[derive(Clone, Debug)]
pub struct GraphOptions {
    /// Project root directory.
    pub project_root: PathBuf,
    /// Virtual runtime module specifier imported by generated JSX code.
    pub runtime_module: String,
    /// Virtual module sources keyed by specifier. Imports from virtual modules
    /// resolve relative to the project root.
    pub virtual_modules: BTreeMap<String, String>,
    /// Module specifiers treated as host-provided externals (left unmapped).
    pub externals: BTreeSet<String>,
}

impl Default for GraphOptions {
    fn default() -> Self {
        Self {
            project_root: PathBuf::from("."),
            runtime_module: "solidraw:runtime".to_owned(),
            virtual_modules: BTreeMap::new(),
            externals: BTreeSet::new(),
        }
    }
}

impl GraphOptions {
    /// Create graph options rooted at a project directory.
    pub fn new(project_root: impl Into<PathBuf>) -> Self {
        Self {
            project_root: project_root.into(),
            ..Self::default()
        }
    }
}

/// Transform an entry module and all of its reachable imports into a module
/// graph.
pub fn prepare_module_graph(entry: &Path, opts: &GraphOptions) -> Result<ModuleGraph, TsxError> {
    prepare_module_graph_inner(entry, opts, false)
}

/// Like [`prepare_module_graph`], but always includes the configured virtual
/// runtime module even when no transformed module contains JSX.
pub fn prepare_module_graph_with_runtime(
    entry: &Path,
    opts: &GraphOptions,
) -> Result<ModuleGraph, TsxError> {
    prepare_module_graph_inner(entry, opts, true)
}

fn prepare_module_graph_inner(
    entry: &Path,
    opts: &GraphOptions,
    include_runtime: bool,
) -> Result<ModuleGraph, TsxError> {
    let root = fs::canonicalize(&opts.project_root).map_err(|source| TsxError::Io {
        path: opts.project_root.display().to_string(),
        source,
    })?;
    let resolver = ModuleResolver::new(&root)?;
    let entry_abs = if entry.is_absolute() {
        entry.to_path_buf()
    } else {
        root.join(entry)
    };
    let entry_path = fs::canonicalize(&entry_abs).map_err(|source| TsxError::Io {
        path: entry_abs.display().to_string(),
        source,
    })?;

    let mut builder = GraphBuilder {
        root,
        opts: opts.clone(),
        resolver,
        modules: BTreeMap::new(),
        path_ids: HashMap::new(),
        virtual_ids: HashMap::new(),
        requested_names: HashMap::new(),
        facades: Vec::new(),
    };
    let entry_id = builder.ensure_file(&entry_path, None)?;
    if include_runtime {
        let _ = builder.runtime_target()?;
    }
    builder.finalize_facades()?;
    Ok(ModuleGraph {
        entry: entry_id,
        modules: builder.modules,
    })
}

struct FacadeInfo {
    primary_id: ModuleId,
    lazy_id: ModuleId,
    path: PathBuf,
    package: Option<String>,
    export_names: BTreeSet<String>,
}

struct GraphBuilder {
    root: PathBuf,
    opts: GraphOptions,
    resolver: ModuleResolver,
    modules: BTreeMap<ModuleId, PreparedModule>,
    path_ids: HashMap<PathBuf, ModuleId>,
    virtual_ids: HashMap<String, ModuleId>,
    requested_names: HashMap<ModuleId, BTreeSet<String>>,
    facades: Vec<FacadeInfo>,
}

impl GraphBuilder {
    fn virtual_importer(&self) -> PathBuf {
        self.root.join("__solidraw_virtual__.tsx")
    }

    fn ensure_file(
        &mut self,
        path: &Path,
        package_hint: Option<String>,
    ) -> Result<ModuleId, TsxError> {
        let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if let Some(id) = self.path_ids.get(&path) {
            return Ok(id.clone());
        }
        let file_id = relative_posix(&self.root, &path)
            .unwrap_or_else(|| path.to_string_lossy().replace('\\', "/"));
        let id = ModuleId(file_id.clone());
        self.path_ids.insert(path.clone(), id.clone());
        self.modules.insert(
            id.clone(),
            PreparedModule {
                id: id.clone(),
                file: file_id.clone(),
                path: Some(path.clone()),
                package: package_hint.clone(),
                kind: ModuleKind::Esm,
                code: String::new(),
                source_hash: None,
                imports: BTreeMap::new(),
            },
        );

        let source = fs::read_to_string(&path).map_err(|source| TsxError::Io {
            path: file_id.clone(),
            source,
        })?;
        if let Some(module) = self.modules.get_mut(&id) {
            module.source_hash = Some(source_hash(&source));
        }
        let extension = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default();
        if extension == "json" {
            let value: serde_json::Value =
                serde_json::from_str(&source).map_err(|error| TsxError::UnsupportedFile {
                    path: file_id.clone(),
                    message: format!("invalid JSON: {error}"),
                })?;
            let code = format!(
                "export default {};\n",
                serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned())
            );
            if let Some(module) = self.modules.get_mut(&id) {
                module.kind = ModuleKind::Json;
                module.code = code;
            }
            return Ok(id);
        }

        let output = transform_tsx(
            &source,
            &TransformOptions {
                file: file_id.clone(),
                runtime_module: self.opts.runtime_module.clone(),
            },
        )?;
        let package_type = nearest_package_type(&path);
        let kind = classify_module(&path, &output.code, package_type.as_deref(), &file_id)?;
        match kind {
            ModuleKind::CommonJs => {
                self.prepare_commonjs(&id, &path, package_hint, &output)?;
            }
            ModuleKind::Json => unreachable!("JSON handled above"),
            ModuleKind::Esm | ModuleKind::Virtual => {
                reject_esm_requires(&output.code, package_hint.clone(), &file_id)?;
                if let Some(module) = self.modules.get_mut(&id) {
                    module.kind = ModuleKind::Esm;
                    module.code = output.code.clone();
                }
                let imports = self.prepare_esm_imports(&path, &output)?;
                if let Some(module) = self.modules.get_mut(&id) {
                    module.code = output.code;
                    module.imports = imports;
                }
            }
        }
        Ok(id)
    }

    fn runtime_target(&mut self) -> Result<Option<ModuleId>, TsxError> {
        if self.opts.externals.contains(&self.opts.runtime_module)
            || !self
                .opts
                .virtual_modules
                .contains_key(&self.opts.runtime_module)
        {
            return Ok(None);
        }
        Ok(Some(self.ensure_virtual(self.opts.runtime_module.clone())?))
    }

    fn prepare_esm_imports(
        &mut self,
        importer_path: &Path,
        output: &TransformOutput,
    ) -> Result<BTreeMap<String, ModuleId>, TsxError> {
        let mut imports = BTreeMap::new();
        if output.has_jsx
            && let Some(runtime_id) = self.runtime_target()?
        {
            imports.insert(self.opts.runtime_module.clone(), runtime_id);
        }
        for request in &output.imports {
            if self.opts.externals.contains(&request.specifier) {
                continue;
            }
            let target_id = self.resolve_specifier(importer_path, &request.specifier)?;
            self.record_requested_names(&target_id, request);
            imports.insert(request.specifier.clone(), target_id);
        }
        Ok(imports)
    }

    fn record_requested_names(&mut self, target_id: &ModuleId, request: &ImportRequest) {
        let Some(module) = self.modules.get(target_id) else {
            return;
        };
        if module.kind != ModuleKind::CommonJs {
            return;
        }
        let entry = self.requested_names.entry(target_id.clone()).or_default();
        for name in &request.names {
            if name.is_empty() || name == "*" || name == "default" {
                continue;
            }
            entry.insert(name.clone());
        }
        if request.kind == ImportKind::Static && request.names.is_empty() {
            // Side-effect import or `export *`; nothing extra to request.
        }
    }

    fn resolve_specifier(
        &mut self,
        importer_path: &Path,
        specifier: &str,
    ) -> Result<ModuleId, TsxError> {
        if self.opts.virtual_modules.contains_key(specifier) {
            return self.ensure_virtual(specifier.to_owned());
        }
        let resolved = self.resolver.resolve(importer_path, specifier)?;
        self.ensure_file(&resolved.path, resolved.package)
    }

    fn ensure_virtual(&mut self, specifier: String) -> Result<ModuleId, TsxError> {
        if let Some(id) = self.virtual_ids.get(&specifier) {
            return Ok(id.clone());
        }
        let id = ModuleId(specifier.clone());
        self.virtual_ids.insert(specifier.clone(), id.clone());
        let source = self
            .opts
            .virtual_modules
            .get(&specifier)
            .cloned()
            .ok_or_else(|| TsxError::UnsupportedFile {
                path: specifier.clone(),
                message: "virtual module source was not provided".to_owned(),
            })?;
        self.modules.insert(
            id.clone(),
            PreparedModule {
                id: id.clone(),
                file: specifier.clone(),
                path: None,
                package: None,
                kind: ModuleKind::Virtual,
                code: String::new(),
                source_hash: None,
                imports: BTreeMap::new(),
            },
        );
        let output = transform_tsx(
            &source,
            &TransformOptions {
                file: specifier,
                runtime_module: self.opts.runtime_module.clone(),
            },
        )?;
        let importer = self.virtual_importer();
        let mut imports = BTreeMap::new();
        if output.has_jsx
            && let Some(runtime_id) = self.runtime_target()?
        {
            imports.insert(self.opts.runtime_module.clone(), runtime_id);
        }
        for request in &output.imports {
            if self.opts.externals.contains(&request.specifier) {
                continue;
            }
            let target_id = self.resolve_specifier(&importer, &request.specifier)?;
            self.record_requested_names(&target_id, request);
            imports.insert(request.specifier.clone(), target_id);
        }
        if let Some(module) = self.modules.get_mut(&id) {
            module.code = output.code;
            module.imports = imports;
        }
        Ok(id)
    }

    fn prepare_commonjs(
        &mut self,
        id: &ModuleId,
        path: &Path,
        package: Option<String>,
        output: &TransformOutput,
    ) -> Result<(), TsxError> {
        if let Some(module) = self.modules.get_mut(id) {
            module.kind = ModuleKind::CommonJs;
            module.package = package.clone();
        }
        let lazy_id = ModuleId(format!("{}?cjs", id.0));
        self.modules.insert(
            lazy_id.clone(),
            PreparedModule {
                id: lazy_id.clone(),
                file: lazy_id.0.clone(),
                path: Some(path.to_path_buf()),
                package: package.clone(),
                kind: ModuleKind::CommonJs,
                code: String::new(),
                source_hash: None,
                imports: BTreeMap::new(),
            },
        );

        let mut body = output.code.clone();
        if body.starts_with("#!") {
            body = body
                .find('\n')
                .map(|index| body[index + 1..].to_owned())
                .unwrap_or_default();
        }
        if output.has_jsx {
            let runtime_name = output.runtime_name.as_deref().unwrap_or("__rt");
            let runtime_spec = js_string(&self.opts.runtime_module);
            let import_line = format!("import * as {runtime_name} from {runtime_spec};\n");
            if let Some(rest) = body.strip_prefix(&import_line) {
                body = rest.to_owned();
            }
            let runtime_source = self
                .opts
                .virtual_modules
                .contains_key(&self.opts.runtime_module);
            if !runtime_source || self.opts.externals.contains(&self.opts.runtime_module) {
                return Err(TsxError::UnsupportedCommonJs {
                    package,
                    path: id.0.clone(),
                    reason: format!(
                        "JSX in CommonJS requires virtual runtime module `{}`",
                        self.opts.runtime_module
                    ),
                    loc: None,
                });
            }
            body = format!("const {runtime_name} = require({runtime_spec});\n{body}");
        }

        let scanned = scan_commonjs(&body, package.clone(), &id.0)?;
        let mut imports_map = BTreeMap::new();
        let mut import_lines = String::new();
        let mut switch_cases = String::new();
        for (index, specifier) in scanned.requires.into_iter().enumerate() {
            if self.opts.externals.contains(&specifier) {
                return Err(TsxError::UnsupportedCommonJs {
                    package,
                    path: id.0.clone(),
                    reason: format!("require of external module `{specifier}` is not supported"),
                    loc: None,
                });
            }
            let target_id = self.resolve_specifier(path, &specifier)?;
            let target_kind = self
                .modules
                .get(&target_id)
                .map(|module| module.kind)
                .unwrap_or(ModuleKind::Esm);
            let spec_literal = js_string(&specifier);
            if target_kind == ModuleKind::CommonJs {
                let target_lazy = ModuleId(format!("{}?cjs", target_id.0));
                imports_map.insert(specifier, target_lazy);
                let var = format!("_r{index}");
                import_lines.push_str(&format!(
                    "import {{ __cjsRequire as {var} }} from {spec_literal};\n"
                ));
                switch_cases.push_str(&format!("        case {spec_literal}: return {var}();\n"));
            } else if target_kind == ModuleKind::Json {
                imports_map.insert(specifier, target_id);
                let var = format!("_m{index}");
                import_lines.push_str(&format!("import {var} from {spec_literal};\n"));
                switch_cases.push_str(&format!("        case {spec_literal}: return {var};\n"));
            } else {
                imports_map.insert(specifier, target_id);
                let var = format!("_m{index}");
                import_lines.push_str(&format!("import * as {var} from {spec_literal};\n"));
                switch_cases.push_str(&format!("        case {spec_literal}: return {var};\n"));
            }
        }

        // Dynamic imports inside a CommonJS body are kept as-is and need a
        // graph edge so the host loader can resolve them.
        for request in &output.imports {
            if self.opts.externals.contains(&request.specifier)
                || imports_map.contains_key(&request.specifier)
            {
                continue;
            }
            let target_id = self.resolve_specifier(path, &request.specifier)?;
            self.record_requested_names(&target_id, request);
            imports_map.insert(request.specifier.clone(), target_id);
        }

        let wrapped = format!(
            "{import_lines}var _m;\nexport function __cjsRequire() {{\n  if (!_m) {{\n    _m = {{ exports: {{}} }};\n    try {{\n      (function (exports, require, module) {{\n{body}\n      }}).call(_m.exports, _m.exports, (s) => {{\n        switch (s) {{\n{switch_cases}          default: throw new Error(\"Unsupported require: \" + s);\n        }}\n      }}, _m);\n    }} catch (error) {{\n      _m = undefined;\n      throw error;\n    }}\n  }}\n  return _m.exports;\n}}\n"
        );
        if let Some(module) = self.modules.get_mut(&lazy_id) {
            module.code = wrapped;
            module.imports = imports_map;
        }
        self.facades.push(FacadeInfo {
            primary_id: id.clone(),
            lazy_id,
            path: path.to_path_buf(),
            package,
            export_names: scanned.export_names,
        });
        Ok(())
    }

    fn finalize_facades(&mut self) -> Result<(), TsxError> {
        let facades = std::mem::take(&mut self.facades);
        for facade in facades {
            let mut names = facade.export_names;
            if let Some(requested) = self.requested_names.get(&facade.primary_id) {
                names.extend(requested.iter().cloned());
            }
            names.remove("default");
            names.remove("*");

            let lazy_spec = js_string(&facade.lazy_id.0);
            let mut code = format!(
                "import {{ __cjsRequire }} from {lazy_spec};\nconst _x = __cjsRequire();\nexport default _x && _x.__esModule && \"default\" in _x ? _x.default : _x;\n"
            );
            for (index, name) in names.iter().enumerate() {
                let binding = format!("_e{index}");
                let key = js_string(name);
                if is_identifier_name(name) {
                    code.push_str(&format!(
                        "const {binding} = _x[{key}];\nexport {{ {binding} as {name} }};\n"
                    ));
                } else {
                    code.push_str(&format!(
                        "const {binding} = _x[{key}];\nexport {{ {binding} as {key} }};\n"
                    ));
                }
            }
            let mut imports = BTreeMap::new();
            imports.insert(facade.lazy_id.0.clone(), facade.lazy_id.clone());
            if let Some(module) = self.modules.get_mut(&facade.primary_id) {
                module.kind = ModuleKind::CommonJs;
                module.path = Some(facade.path);
                module.package = facade.package;
                module.code = code;
                module.imports = imports;
            }
        }
        Ok(())
    }
}

fn js_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

fn nearest_package_type(path: &Path) -> Option<String> {
    let mut directory = path.parent();
    while let Some(dir) = directory {
        let package_json = dir.join("package.json");
        if package_json.is_file() {
            let text = fs::read_to_string(package_json).ok()?;
            let value: serde_json::Value = serde_json::from_str(&text).ok()?;
            return Some(
                value
                    .get("type")
                    .and_then(|kind| kind.as_str())
                    .unwrap_or("commonjs")
                    .to_owned(),
            );
        }
        directory = dir.parent();
    }
    None
}

fn classify_module(
    path: &Path,
    code: &str,
    package_type: Option<&str>,
    file: &str,
) -> Result<ModuleKind, TsxError> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default();
    match extension {
        "json" => return Ok(ModuleKind::Json),
        "mjs" => return Ok(ModuleKind::Esm),
        "cjs" | "cts" => return Ok(ModuleKind::CommonJs),
        _ => {}
    }
    let allocator = Allocator::default();
    let parsed =
        Source::from_str(code, SourceType::mjs(), &allocator).parse_with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        });
    if !parsed.diagnostics.is_empty() {
        let message = render_diagnostics(parsed.diagnostics, code);
        return Err(TsxError::parse(file, message));
    }
    if has_esm_syntax(&parsed.program) {
        return Ok(ModuleKind::Esm);
    }
    if package_type == Some("module") {
        return Ok(ModuleKind::Esm);
    }
    let semantic = SemanticBuilder::new().build(&parsed.program);
    let scoping = semantic.semantic.into_scoping();
    let mut checker = CjsIdentifiers {
        scoping: &scoping,
        found: false,
    };
    checker.visit_program(&parsed.program);
    if checker.found {
        return Ok(ModuleKind::CommonJs);
    }
    Ok(ModuleKind::Esm)
}

fn has_esm_syntax(program: &Program<'_>) -> bool {
    program.body.iter().any(|statement| {
        matches!(
            statement,
            Statement::ImportDeclaration(_)
                | Statement::ExportAllDeclaration(_)
                | Statement::ExportDefaultDeclaration(_)
                | Statement::ExportDeclaration(_)
                | Statement::ExportNamedDeclaration(_)
                | Statement::ExportFromDeclaration(_)
        )
    })
}

struct CjsIdentifiers<'s> {
    scoping: &'s Scoping,
    found: bool,
}

impl<'a> Visit<'a> for CjsIdentifiers<'_> {
    fn visit_identifier_reference(&mut self, ident: &IdentifierReference<'a>) {
        if matches!(ident.name.as_str(), "module" | "exports" | "require")
            && is_free_identifier(self.scoping, ident)
        {
            self.found = true;
        }
    }
}

fn is_free_identifier(scoping: &Scoping, ident: &IdentifierReference<'_>) -> bool {
    if let Some(reference_id) = ident.reference_id.get() {
        scoping.get_reference(reference_id).symbol_id().is_none()
    } else {
        scoping
            .find_binding(scoping.root_scope_id(), ident.name)
            .is_none()
    }
}

fn reject_esm_requires(code: &str, package: Option<String>, file: &str) -> Result<(), TsxError> {
    let allocator = Allocator::default();
    let parsed =
        Source::from_str(code, SourceType::mjs(), &allocator).parse_with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        });
    if !parsed.diagnostics.is_empty() {
        let message = render_diagnostics(parsed.diagnostics, code);
        return Err(TsxError::parse(file, message));
    }
    let semantic = SemanticBuilder::new().build(&parsed.program);
    let scoping = semantic.semantic.into_scoping();
    let mut checker = FreeRequireChecker {
        scoping: &scoping,
        error: None,
    };
    checker.visit_program(&parsed.program);
    if let Some((reason, span)) = checker.error {
        return Err(TsxError::UnsupportedCommonJs {
            package,
            path: file.to_owned(),
            reason,
            loc: span.map(|span| format!("{file}:{}..{}", span.start, span.end)),
        });
    }
    Ok(())
}

struct FreeRequireChecker<'s> {
    scoping: &'s Scoping,
    error: Option<(String, Option<Span>)>,
}

impl<'a> Visit<'a> for FreeRequireChecker<'_> {
    fn visit_identifier_reference(&mut self, ident: &IdentifierReference<'a>) {
        if self.error.is_none()
            && ident.name == "require"
            && is_free_identifier(self.scoping, ident)
        {
            self.error = Some((
                "require is not supported in ESM modules".to_owned(),
                Some(ident.span),
            ));
        }
    }

    fn visit_static_member_expression(&mut self, member: &StaticMemberExpression<'a>) {
        if self.error.is_none()
            && let Expression::Identifier(object) = &member.object
            && object.name == "module"
            && member.property.name == "require"
            && is_free_identifier(self.scoping, object)
        {
            self.error = Some((
                "module.require is not supported in ESM modules".to_owned(),
                Some(member.span),
            ));
        }
        walk::walk_static_member_expression(self, member);
    }
}

struct CommonJsScan {
    requires: Vec<String>,
    export_names: BTreeSet<String>,
}

fn scan_commonjs(
    code: &str,
    package: Option<String>,
    file: &str,
) -> Result<CommonJsScan, TsxError> {
    let allocator = Allocator::default();
    let source_type = SourceType::mjs();
    let parsed = Source::from_str(code, source_type, &allocator).parse_with_options(ParseOptions {
        preserve_parens: false,
        ..ParseOptions::default()
    });
    if !parsed.diagnostics.is_empty() {
        let message = parsed
            .diagnostics
            .into_iter()
            .map(|diagnostic| diagnostic.render_with_source_code(code))
            .collect::<Vec<_>>()
            .join("\n");
        return Err(TsxError::UnsupportedCommonJs {
            package,
            path: file.to_owned(),
            reason: format!("failed to parse CommonJS module: {message}"),
            loc: None,
        });
    }
    let semantic = SemanticBuilder::new().build(&parsed.program);
    let scoping = semantic.semantic.into_scoping();
    let mut scanner = CjsScanner {
        scoping,
        requires: Vec::new(),
        seen_requires: HashSet::new(),
        export_names: BTreeSet::new(),
        error: None,
    };
    scanner.visit_program(&parsed.program);
    if let Some((reason, span)) = scanner.error {
        return Err(TsxError::UnsupportedCommonJs {
            package,
            path: file.to_owned(),
            reason,
            loc: span.map(|span| format!("{file}:{}..{}", span.start, span.end)),
        });
    }
    Ok(CommonJsScan {
        requires: scanner.requires,
        export_names: scanner.export_names,
    })
}

struct CjsScanner {
    scoping: Scoping,
    requires: Vec<String>,
    seen_requires: HashSet<String>,
    export_names: BTreeSet<String>,
    error: Option<(String, Option<Span>)>,
}

impl CjsScanner {
    fn set_error(&mut self, reason: impl Into<String>, span: Option<Span>) {
        if self.error.is_none() {
            self.error = Some((reason.into(), span));
        }
    }

    fn is_free(&self, ident: &IdentifierReference<'_>) -> bool {
        is_free_identifier(&self.scoping, ident)
    }

    fn add_export_name(&mut self, name: &str) {
        if name != "__esModule" && !name.is_empty() {
            self.export_names.insert(name.to_owned());
        }
    }

    fn collect_export_assignment(&mut self, left: &AssignmentTarget<'_>, right: &Expression<'_>) {
        match left {
            AssignmentTarget::StaticMemberExpression(member) => {
                if is_exports_object(&member.object) || is_module_exports(&member.object) {
                    self.add_export_name(member.property.name.as_str());
                } else if is_module(&member.object) && member.property.name == "exports" {
                    self.collect_object_exports(right);
                }
            }
            AssignmentTarget::ComputedMemberExpression(member) => {
                if is_exports_object(&member.object) || is_module_exports(&member.object) {
                    if let Expression::StringLiteral(lit) = &member.expression
                        && let Some(name) = lit.value.as_str()
                    {
                        self.add_export_name(name);
                    }
                } else if is_module(&member.object)
                    && let Expression::StringLiteral(lit) = &member.expression
                    && lit.value == "exports"
                {
                    self.collect_object_exports(right);
                }
            }
            _ => {}
        }
    }

    fn collect_object_exports(&mut self, right: &Expression<'_>) {
        let Expression::ObjectExpression(object) = right else {
            return;
        };
        for property in &object.properties {
            match property {
                ObjectPropertyKind::ObjectProperty(property) => {
                    if let Some(name) = property_key_name(&property.key) {
                        self.add_export_name(&name);
                    }
                }
                ObjectPropertyKind::MethodProperty(method) => {
                    if let Some(name) = property_key_name(&method.key) {
                        self.add_export_name(&name);
                    }
                }
                ObjectPropertyKind::SpreadProperty(_) => {}
            }
        }
    }
}

fn is_exports_object(expr: &Expression<'_>) -> bool {
    matches!(expr, Expression::Identifier(ident) if ident.name == "exports")
}

fn is_module(expr: &Expression<'_>) -> bool {
    matches!(expr, Expression::Identifier(ident) if ident.name == "module")
}

fn is_module_exports(expr: &Expression<'_>) -> bool {
    matches!(
        expr,
        Expression::StaticMemberExpression(member)
            if is_module(&member.object) && member.property.name == "exports"
    )
}

fn property_key_name(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(ident) => Some(ident.name.as_str().to_owned()),
        PropertyKey::StaticStringLiteral(lit) => lit.value.as_str().map(ToOwned::to_owned),
        _ => None,
    }
}

impl<'a> Visit<'a> for CjsScanner {
    fn visit_identifier_reference(&mut self, ident: &IdentifierReference<'a>) {
        if ident.name == "require" && self.is_free(ident) {
            self.set_error("require used as a value is not supported", Some(ident.span));
        }
    }

    fn visit_static_member_expression(&mut self, member: &StaticMemberExpression<'a>) {
        if let Expression::Identifier(object) = &member.object
            && object.name == "module"
            && member.property.name == "require"
            && self.is_free(object)
        {
            self.set_error("module.require is not supported", Some(member.span));
        }
        walk::walk_static_member_expression(self, member);
    }

    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        self.set_error(
            "ESM import is not supported in a CommonJS module",
            Some(decl.span),
        );
    }

    fn visit_export_declaration(&mut self, decl: &ExportDeclaration<'a>) {
        self.set_error(
            "ESM export is not supported in a CommonJS module",
            Some(decl.span),
        );
    }

    fn visit_export_named_declaration(&mut self, decl: &ExportNamedDeclaration<'a>) {
        self.set_error(
            "ESM export is not supported in a CommonJS module",
            Some(decl.span),
        );
    }

    fn visit_export_from_declaration(&mut self, decl: &ExportFromDeclaration<'a>) {
        self.set_error(
            "ESM export is not supported in a CommonJS module",
            Some(decl.span),
        );
    }

    fn visit_export_default_declaration(&mut self, decl: &ExportDefaultDeclaration<'a>) {
        self.set_error(
            "ESM export is not supported in a CommonJS module",
            Some(decl.span),
        );
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        self.set_error(
            "ESM export is not supported in a CommonJS module",
            Some(decl.span),
        );
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Expression::Identifier(callee) = &call.callee
            && callee.name == "require"
            && self.is_free(callee)
        {
            if call.arguments.len() == 1
                && let Some(Argument::StringLiteral(lit)) = call.arguments.first()
                && let Some(specifier) = lit.value.as_str()
            {
                if self.seen_requires.insert(specifier.to_owned()) {
                    self.requires.push(specifier.to_owned());
                }
                for argument in &call.arguments {
                    walk::walk_argument(self, argument);
                }
                return;
            }
            self.set_error(
                "require() argument must be a string literal",
                Some(call.span),
            );
            for argument in &call.arguments {
                walk::walk_argument(self, argument);
            }
            return;
        }
        if let Expression::StaticMemberExpression(member) = &call.callee
            && let Expression::Identifier(object) = &member.object
        {
            if object.name == "require" && self.is_free(object) {
                self.set_error(
                    "require.resolve / require property access is not supported",
                    Some(call.span),
                );
                return;
            }
            if object.name == "module" && member.property.name == "require" && self.is_free(object)
            {
                self.set_error("module.require is not supported", Some(call.span));
                return;
            }
            if object.name == "Object" && member.property.name == "defineProperty" {
                let first_is_exports = call.arguments.first().is_some_and(|argument| {
                    matches!(
                        argument,
                        Argument::Identifier(ident) if ident.name == "exports"
                    ) || matches!(
                        argument,
                        Argument::StaticMemberExpression(inner)
                            if is_module(&inner.object)
                                && inner.property.name == "exports"
                    )
                });
                if first_is_exports
                    && let Some(Argument::StringLiteral(lit)) = call.arguments.get(1)
                    && let Some(name) = lit.value.as_str()
                {
                    self.add_export_name(name);
                }
            }
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_assignment_expression(&mut self, assignment: &AssignmentExpression<'a>) {
        self.collect_export_assignment(&assignment.left, &assignment.right);
        walk::walk_assignment_expression(self, assignment);
    }
}
