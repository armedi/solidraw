//! One QuickJS runtime/context paired with its host state.

use std::{cell::RefCell, rc::Rc};

use rquickjs::{CaughtError, Context, Ctx, Function, Module, Runtime};

use crate::{
    error::JsError,
    host::{HostState, register_host},
    loader::{BOOTSTRAP_ID, BOOTSTRAP_SOURCE, MapLoader, MapResolver, ModuleTable},
};

const PRELUDE_SOURCE: &str = include_str!("prelude.js");

pub(crate) struct Session {
    pub state: Rc<RefCell<HostState>>,
    pub context: Option<Context>,
    pub runtime: Option<Runtime>,
    pub fingerprint: u64,
}

impl Session {
    pub(crate) fn create(table: ModuleTable) -> Result<Self, JsError> {
        let state = Rc::new(RefCell::new(HostState::new()));
        let runtime = Runtime::new().map_err(|error| JsError::Js {
            message: format!("failed to create QuickJS runtime: {error}"),
            stack: None,
        })?;
        runtime.set_loader(
            MapResolver::new(table.clone()),
            MapLoader::new(table.clone()),
        );
        let context = Context::full(&runtime).map_err(|error| JsError::Js {
            message: format!("failed to create QuickJS context: {error}"),
            stack: None,
        })?;

        let fingerprint = table.fingerprint;
        let session = Self {
            state: state.clone(),
            context: Some(context),
            runtime: Some(runtime),
            fingerprint,
        };

        let context_ref = session
            .context
            .as_ref()
            .expect("context was just constructed");
        let result = context_ref.with(|ctx| -> Result<(), JsError> {
            register_host(&ctx, state.clone()).map_err(|error| js_error(&ctx, error))?;
            ctx.eval::<(), _>(PRELUDE_SOURCE)
                .map_err(|error| js_error(&ctx, error))?;
            let promise = Module::evaluate(ctx.clone(), BOOTSTRAP_ID, BOOTSTRAP_SOURCE)
                .map_err(|error| js_error(&ctx, error))?;
            promise
                .finish::<()>()
                .map_err(|error| js_error(&ctx, error))?;
            settle_ctx(&ctx)?;
            Ok(())
        });
        if let Err(error) = result {
            drop(session);
            return Err(error);
        }
        Ok(session)
    }

    pub(crate) fn with_context<T>(
        &self,
        f: impl FnOnce(&Ctx<'_>) -> Result<T, JsError>,
    ) -> Result<T, JsError> {
        let context = self.context.as_ref().ok_or(JsError::NoScene)?;
        context.with(|ctx| f(&ctx))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // Persistent functions must be released while the runtime is alive.
        if let Some(context) = self.context.as_ref() {
            let state = self.state.clone();
            context.with(|_ctx| {
                if let Ok(mut state) = state.try_borrow_mut() {
                    state.handlers.clear();
                }
            });
        } else if let Ok(mut state) = self.state.try_borrow_mut() {
            state.handlers.clear();
        }
        self.context.take();
        self.runtime.take();
    }
}

pub(crate) fn js_error(ctx: &Ctx<'_>, error: rquickjs::Error) -> JsError {
    JsError::from_caught(CaughtError::from_error(ctx, error))
}

/// Drain Solid effects, queued microtasks and already-due timers until the
/// runtime stops making progress.
pub(crate) fn settle_ctx(ctx: &Ctx<'_>) -> Result<(), JsError> {
    for _ in 0..16 {
        let progressed: bool = {
            let settle: Function = match ctx.globals().get("__solidraw_settle") {
                Ok(function) => function,
                Err(error) => return Err(js_error(ctx, error)),
            };
            settle
                .call::<_, bool>(())
                .map_err(|error| js_error(ctx, error))?
        };
        if let Err(job_error) = ctx.drain_jobs() {
            let value = job_error
                .into_value(ctx)
                .map_err(|error| js_error(ctx, error))?;
            let error = ctx.throw(value);
            return Err(js_error(ctx, error));
        }
        if !progressed {
            break;
        }
    }
    Ok(())
}
