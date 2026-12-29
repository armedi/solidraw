//! Loading a page through the embedded runtime and solving its layout.

use std::path::Path;

use solidraw_core::SceneGraph;
use solidraw_js::{JsError, QuickJsEngine};
use solidraw_layout::{LayoutEngine, LayoutError, LayoutResult};

use crate::error::AppError;
use crate::project::{Page, Target};

pub struct SceneRun<T> {
    pub value: T,
    pub console_logs: Vec<String>,
    pub reported_errors: Vec<String>,
}

pub enum SceneFailure {
    Load(JsError),
    Layout(LayoutError),
}

impl SceneFailure {
    pub fn kind(&self) -> &'static str {
        match self {
            SceneFailure::Load(_) => "load",
            SceneFailure::Layout(_) => "layout",
        }
    }

    pub fn details(&self, root_hint: Option<&Path>) -> (String, Option<String>) {
        match self {
            SceneFailure::Load(JsError::Js { message, stack }) => {
                let mut message = message.clone();
                if message.contains("cannot resolve `solid-js`")
                    || message.contains("cannot resolve `@solidjs/universal`")
                {
                    let where_hint = root_hint
                        .map(|root| format!(" in {}", root.display()))
                        .unwrap_or_default();
                    message.push_str(&format!(
                        "\ninstall the project's JavaScript dependencies{where_hint} (for example `npm install`)"
                    ));
                }
                (message, stack.clone())
            }
            SceneFailure::Load(error) => (error.to_string(), None),
            SceneFailure::Layout(error) => (error.to_string(), None),
        }
    }

    pub fn into_app_error(self, root_hint: Option<&Path>) -> AppError {
        let (message, stack) = self.details(root_hint);
        match stack {
            Some(stack) if !stack.is_empty() => {
                AppError::runtime(anyhow::anyhow!("{message}\n{stack}"))
            }
            _ => AppError::runtime(anyhow::anyhow!(message)),
        }
    }
}

pub fn root_hint<'a>(target: &'a Target, page: &'a Page) -> Option<&'a Path> {
    target
        .root()
        .or_else(|| page.entry.parent())
}

pub fn with_scene<T>(
    target: &Target,
    page: &Page,
    layouts: &mut LayoutEngine,
    f: impl FnOnce(&SceneGraph, &LayoutResult, Option<&Path>) -> T,
) -> Result<SceneRun<T>, SceneFailure> {
    let mut engine = match target {
        Target::Project { root, .. } => QuickJsEngine::with_project_root(root),
        Target::File { .. } => QuickJsEngine::new(),
    };
    engine.load_scene(&page.entry).map_err(SceneFailure::Load)?;
    let project_root = engine.project_root().map(Path::to_path_buf);
    let value = {
        let scene = engine.scene();
        let layout = layouts
            .layout(&scene)
            .map_err(SceneFailure::Layout)?;
        f(&scene, &layout, project_root.as_deref())
    };
    // `scene` is dropped before these borrow the session state again.
    let console_logs = engine.console_logs();
    let reported_errors = engine.reported_errors();
    Ok(SceneRun {
        value,
        console_logs,
        reported_errors,
    })
}
