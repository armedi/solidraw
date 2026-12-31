//! rquickjs module resolver/loader over a prepared `solidraw-tsx` graph.

use std::{
    collections::HashMap,
    hash::{Hash, Hasher},
    sync::Arc,
};

use rquickjs::{
    Ctx, Error, Module,
    loader::{ImportAttributes, Loader, Resolver},
    module::Declared,
};
use solidraw_tsx::ModuleGraph;

use crate::error::JsError;

pub(crate) const BOOTSTRAP_ID: &str = "solidraw:bootstrap";
pub(crate) const ENTRY_ID: &str = "solidraw:entry";
pub(crate) const RUNTIME_ID: &str = "solidraw:runtime";
pub(crate) const BOOTSTRAP_SOURCE: &str = r##"
import * as __entry from "solidraw:entry";
import * as __rt from "solidraw:runtime";

const Scene = __entry.default ?? __entry.Scene;
if (typeof Scene !== "function") {
  throw new Error("scene module has no Scene component export");
}
const root = __rt.createHostNode("#root", "bootstrap:1:1:0:0");
const dispose = __rt.render(() => __rt.createComponent(Scene, {}), root);
globalThis.__solidraw_dispose = dispose;
"##;

#[derive(Clone)]
pub(crate) struct ModuleTable {
    pub modules: Arc<HashMap<String, String>>,
    pub edges: Arc<HashMap<(String, String), String>>,
    pub entry_id: String,
    pub runtime_id: String,
    pub fingerprint: u64,
}

impl ModuleTable {
    pub(crate) fn from_graph(graph: &ModuleGraph) -> Result<Self, JsError> {
        let runtime_id = RUNTIME_ID.to_owned();
        if !graph
            .modules
            .contains_key(&solidraw_tsx::ModuleId(runtime_id.clone()))
        {
            return Err(JsError::MissingRuntime(runtime_id));
        }
        let mut modules = HashMap::new();
        let mut edges = HashMap::new();
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        graph.entry.0.hash(&mut hasher);
        for (id, module) in &graph.modules {
            id.0.hash(&mut hasher);
            module.code.hash(&mut hasher);
            modules.insert(id.0.clone(), module.code.clone());
            let import_keys: Vec<_> = module.imports.iter().collect();
            for (specifier, target) in import_keys {
                specifier.hash(&mut hasher);
                target.0.hash(&mut hasher);
                edges.insert((id.0.clone(), specifier.clone()), target.0.clone());
            }
        }
        Ok(Self {
            modules: Arc::new(modules),
            edges: Arc::new(edges),
            entry_id: graph.entry.0.clone(),
            runtime_id,
            fingerprint: hasher.finish(),
        })
    }
}

pub(crate) struct MapResolver {
    table: ModuleTable,
}

impl MapResolver {
    pub(crate) fn new(table: ModuleTable) -> Self {
        Self { table }
    }
}

impl Resolver for MapResolver {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        if base == BOOTSTRAP_ID {
            if name == ENTRY_ID {
                return Ok(self.table.entry_id.clone());
            }
            if name == RUNTIME_ID {
                return Ok(self.table.runtime_id.clone());
            }
        }
        if let Some(target) = self.table.edges.get(&(base.to_owned(), name.to_owned())) {
            return Ok(target.clone());
        }
        Err(Error::new_loading_message(
            name,
            format!("solidraw: no module edge for `{name}` imported from `{base}`"),
        ))
    }
}

pub(crate) struct MapLoader {
    table: ModuleTable,
}

impl MapLoader {
    pub(crate) fn new(table: ModuleTable) -> Self {
        Self { table }
    }
}

impl Loader for MapLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, Declared>> {
        let source = if name == BOOTSTRAP_ID {
            BOOTSTRAP_SOURCE.to_owned()
        } else {
            self.table.modules.get(name).cloned().ok_or_else(|| {
                Error::new_loading_message(
                    name,
                    format!("solidraw: module `{name}` was not prepared"),
                )
            })?
        };
        Module::declare(ctx.clone(), name.to_owned(), source)
    }
}
