//! One QuickJS runtime/context paired with its host state.

use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{Hash, Hasher},
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use rquickjs::{CaughtError, Coerced, Context, Ctx, Exception, Function, Module, Runtime, Value};

use crate::{
    error::JsError,
    host::{HandlerMap, HostState, reclaim_orphans, register_host},
    loader::{BOOTSTRAP_ID, BOOTSTRAP_SOURCE, MapLoader, MapResolver, ModuleTable},
};

const PRELUDE_SOURCE: &str = include_str!("prelude.js");
const MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
const TURN_TIMEOUT_NANOS: u64 = 5_000_000_000;

pub(crate) struct Session {
    pub state: Rc<RefCell<HostState>>,
    /// Kept separately so teardown can release handlers even when a public
    /// `scene()` borrow guard was leaked by the caller.
    pub handlers: Rc<RefCell<HandlerMap>>,
    pub context: Option<Context>,
    pub runtime: Option<Runtime>,
    pub fingerprint: u64,
    timeout_baseline: Instant,
    deadline_nanos: Arc<AtomicU64>,
}

impl Session {
    pub(crate) fn create(table: ModuleTable) -> Result<Self, JsError> {
        let handlers = Rc::new(RefCell::new(HashMap::new()));
        let state = Rc::new(RefCell::new(HostState::new(handlers.clone())));
        let runtime = Runtime::new().map_err(|error| JsError::Js {
            message: format!("failed to create QuickJS runtime: {error}"),
            stack: None,
        })?;
        runtime.set_memory_limit(MEMORY_LIMIT_BYTES);

        let timeout_baseline = Instant::now();
        let deadline_nanos = Arc::new(AtomicU64::new(TURN_TIMEOUT_NANOS));
        let interrupt_deadline = deadline_nanos.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            timeout_baseline.elapsed().as_nanos() as u64
                > interrupt_deadline.load(Ordering::Relaxed)
        })));

        {
            let rejection_state = state.clone();
            runtime.set_host_promise_rejection_tracker(Some(Box::new(
                move |_ctx, promise, reason, is_handled| {
                    let mut hasher = std::collections::hash_map::DefaultHasher::new();
                    promise.hash(&mut hasher);
                    let key = hasher.finish();
                    let mut state = match rejection_state.try_borrow_mut() {
                        Ok(state) => state,
                        Err(_) => return,
                    };
                    if is_handled {
                        state.pending_rejections.remove(&key);
                    } else {
                        state
                            .pending_rejections
                            .insert(key, rejection_reason(&reason));
                    }
                },
            )));
        }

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
            handlers,
            context: Some(context),
            runtime: Some(runtime),
            fingerprint,
            timeout_baseline,
            deadline_nanos,
        };

        session.arm_timeout();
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
        finalize_session(&session.state);
        Ok(session)
    }

    pub(crate) fn with_context<T>(
        &self,
        f: impl FnOnce(&Ctx<'_>) -> Result<T, JsError>,
    ) -> Result<T, JsError> {
        self.arm_timeout();
        let context = self.context.as_ref().ok_or(JsError::NoScene)?;
        context.with(|ctx| f(&ctx))
    }

    fn arm_timeout(&self) {
        let deadline = self
            .timeout_baseline
            .elapsed()
            .as_nanos()
            .saturating_add(u128::from(TURN_TIMEOUT_NANOS)) as u64;
        self.deadline_nanos.store(deadline, Ordering::Relaxed);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // If the caller leaked a public `scene()` borrow guard, HostState is
        // still borrowed; keep it allocated so that leaked reference stays valid.
        if self.state.try_borrow().is_err() {
            std::mem::forget(self.state.clone());
        }
        // Persistent functions must be released while the runtime is alive.
        if let Some(context) = self.context.as_ref() {
            let handlers = self.handlers.clone();
            context.with(|_ctx| {
                if let Ok(mut handlers) = handlers.try_borrow_mut() {
                    handlers.clear();
                }
            });
        } else if let Ok(mut handlers) = self.handlers.try_borrow_mut() {
            handlers.clear();
        }
        self.context.take();
        self.runtime.take();
    }
}

fn rejection_reason(reason: &Value<'_>) -> String {
    if let Some(exception) = reason
        .as_object()
        .and_then(|object| Exception::from_object(object.clone()))
    {
        return exception.message().unwrap_or_else(|| exception.to_string());
    }
    if let Ok(text) = reason.get::<Coerced<String>>() {
        return text.0;
    }
    format!("{reason:?}")
}

pub(crate) fn js_error(ctx: &Ctx<'_>, error: rquickjs::Error) -> JsError {
    JsError::from_caught(CaughtError::from_error(ctx, error))
}

fn drain_jobs(ctx: &Ctx<'_>) -> Result<(), JsError> {
    if let Err(job_error) = ctx.drain_jobs() {
        let value = job_error
            .into_value(ctx)
            .map_err(|error| js_error(ctx, error))?;
        let error = ctx.throw(value);
        return Err(js_error(ctx, error));
    }
    Ok(())
}

fn flush_js(ctx: &Ctx<'_>) -> Result<(), JsError> {
    let flush: Function = ctx
        .globals()
        .get("__solidraw_flush")
        .map_err(|error| js_error(ctx, error))?;
    flush
        .call::<_, ()>(())
        .map_err(|error| js_error(ctx, error))
}

fn run_one_timer(ctx: &Ctx<'_>) -> Result<bool, JsError> {
    let run: Function = ctx
        .globals()
        .get("__solidraw_run_one_timer")
        .map_err(|error| js_error(ctx, error))?;
    run.call::<_, bool>(())
        .map_err(|error| js_error(ctx, error))
}

/// Drain Solid effects, native promise/microtask jobs and timers due at the
/// current deterministic clock in browser-like task order.
pub(crate) fn settle_ctx(ctx: &Ctx<'_>) -> Result<(), JsError> {
    let mut stable_passes = 0usize;
    let mut timer_budget = 1000usize;
    for _ in 0..64 {
        flush_js(ctx)?;
        drain_jobs(ctx)?;
        let mut timers_ran = 0usize;
        while timer_budget > 0 && run_one_timer(ctx)? {
            timer_budget -= 1;
            timers_ran += 1;
            // Each timer task gets a microtask checkpoint before the next task.
            drain_jobs(ctx)?;
            flush_js(ctx)?;
            drain_jobs(ctx)?;
        }
        if timers_ran == 0 {
            stable_passes += 1;
            if stable_passes >= 2 {
                break;
            }
        } else {
            stable_passes = 0;
        }
    }
    // Trigger FinalizationRegistry jobs for dead host-node wrappers so their
    // detached graph subtrees and captured handlers can be reclaimed.
    ctx.run_gc();
    drain_jobs(ctx)?;
    Ok(())
}

/// Move unhandled promise rejections into the public error sink and reclaim
/// detached subtrees whose JS wrappers are gone.
pub(crate) fn finalize_session(state: &Rc<RefCell<HostState>>) {
    {
        let mut st = state.borrow_mut();
        let pending: Vec<String> = st
            .pending_rejections
            .drain()
            .map(|(_, message)| message)
            .collect();
        for message in pending {
            st.unhandled_rejections.push(message.clone());
            st.reported_errors.push(message);
        }
    }
    reclaim_orphans(state);
}
