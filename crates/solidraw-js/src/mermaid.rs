//! Embedded Pele Mermaid renderer with a bounded deterministic cache.
//!
//! Pele runs in its own lazy QuickJS context, separate from the scene runtime,
//! so scenes never observe a `pele` global, the DOM-free globals stay untouched
//! and reloads reuse both the compiled bundle and the bounded render cache.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use rquickjs::{Context, Function, Object, Runtime};
use solidraw_core::{ElementKind, FontFamily, MermaidData, NodeId};
use solidraw_layout::{TextStyle, TextSystem, WrapMode};

use crate::error::JsError;
use crate::host::HostState;
use crate::session::js_error;

const PELE_SOURCE: &str = include_str!("../vendor/pele-1.13.0.global.js");

const DATE_SHIM: &str = r#"(() => {
  const D = Date, U = D.UTC, p = D.prototype;
  const OG = {
    year: p.getFullYear, month: p.getMonth, date: p.getDate,
    hours: p.getHours, minutes: p.getMinutes, seconds: p.getSeconds, ms: p.getMilliseconds,
  };
  for (const f of ["FullYear", "Month", "Date", "Hours", "Minutes", "Seconds", "Milliseconds", "Day"]) {
    p["get" + f] = p["getUTC" + f];
    if (p["setUTC" + f]) p["set" + f] = p["setUTC" + f];
  }
  p.getTimezoneOffset = function () { return 0; };
  const NOW = 1704067200000;
  function parse(s) {
    s = String(s);
    const m = /^\s*(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?\s*$/.exec(s);
    if (m) {
      const ms = (m[7] || "0").slice(0, 3).padEnd(3, "0");
      return U(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0), +ms);
    }
    const dateOnly = /^\s*(\d{4})-(\d\d)-(\d\d)\s*$/.exec(s);
    if (dateOnly) return U(+dateOnly[1], dateOnly[2] - 1, +dateOnly[3]);
    if (/(?:[zZ]|[+-]\d{2}:?\d{2}|GMT|UTC)\s*$/.test(s)) return D.parse(s);
    const ts = D.parse(s);
    if (!Number.isFinite(ts)) return ts;
    const d = new D(ts);
    return U(
      OG.year.call(d), OG.month.call(d), OG.date.call(d),
      OG.hours.call(d), OG.minutes.call(d), OG.seconds.call(d), OG.ms.call(d)
    );
  }
  function P(...args) {
    let value;
    if (args.length === 0) value = NOW;
    else if (args.length === 1) {
      value = args[0];
      if (value instanceof D) value = +value;
      else if (typeof value === "string") value = parse(value);
    } else value = U(...args);
    return Reflect.construct(D, [value], new.target || P);
  }
  P.prototype = p;
  p.constructor = P;
  P.UTC = U;
  P.now = () => NOW;
  P.parse = parse;
  globalThis.Date = P;
  Math.random = () => 0.5;
})();"#;

const RENDER_WRAPPER: &str = r#"(source) => {
  try {
    const result = pele.render(source, {
      responsive: false,
      autoDirection: false,
      idPrefix: "m-",
      fontFamily: "Liberation Sans",
      fontFamilyMono: "Liberation Mono",
      fontSize: 16,
      links: false,
      images: true,
      now: 1704067200000,
      measurer: {
        width(text, size, flags) {
          return globalThis.__solidraw_pele_measure(
            String(text),
            Number(size) || 16,
            Number(flags) || 0
          );
        },
      },
    });
    return { ok: true, svg: result.svg, width: result.width, height: result.height };
  } catch (error) {
    if (error === null || error === undefined) {
      return { ok: false, error: "out of memory", oom: true };
    }
    let message = "Could not render diagram";
    try {
      message = error.message != null ? String(error.message) : String(error);
    } catch (_) {}
    return { ok: false, error: message, oom: false };
  }
}"#;

const CACHE_CAPACITY: usize = 128;
const MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
const STACK_SIZE_BYTES: usize = 1024 * 1024;
const RENDER_TIMEOUT_NANOS: u64 = 5_000_000_000;
const EMPTY_SOURCE_MESSAGE: &str = "Mermaid source is empty.";

struct MermaidMeasurer {
    text: TextSystem,
    cache: HashMap<(String, u64, u32), f64>,
}

impl MermaidMeasurer {
    fn new() -> Self {
        Self {
            text: TextSystem::new(),
            cache: HashMap::new(),
        }
    }

    fn measure(&mut self, text: &str, size: f64, flags: i64) -> f64 {
        let size = if size.is_finite() && size > 0.0 {
            size
        } else {
            16.0
        };
        let flags = flags.clamp(0, i64::from(u32::MAX)) as u32;
        let key = (text.to_owned(), size.to_bits(), flags);
        if let Some(width) = self.cache.get(&key) {
            return *width;
        }
        let weight = if flags & 1 != 0 { 700 } else { 400 };
        let family = if flags & 4 != 0 {
            FontFamily::Mono
        } else {
            FontFamily::Sans
        };
        let style = TextStyle::new(size, weight, family);
        let width = self.text.shape(text, &style, None, WrapMode::None).width;
        if self.cache.len() >= 4096 {
            self.cache.clear();
        }
        self.cache.insert(key, width);
        width
    }
}

pub(crate) struct MermaidRenderer {
    context: Option<Context>,
    runtime: Option<Runtime>,
    timeout_baseline: Instant,
    deadline_nanos: Arc<AtomicU64>,
    measurer: Rc<RefCell<MermaidMeasurer>>,
    cache: VecDeque<(String, Result<MermaidData, String>)>,
}

impl Default for MermaidRenderer {
    fn default() -> Self {
        Self::new()
    }
}

impl MermaidRenderer {
    pub(crate) fn new() -> Self {
        Self {
            context: None,
            runtime: None,
            timeout_baseline: Instant::now(),
            deadline_nanos: Arc::new(AtomicU64::new(RENDER_TIMEOUT_NANOS)),
            measurer: Rc::new(RefCell::new(MermaidMeasurer::new())),
            cache: VecDeque::with_capacity(CACHE_CAPACITY),
        }
    }

    /// Render already-normalized Mermaid source, returning cached results for
    /// identical sources. Pele errors are cached; timeouts/out-of-memory reset
    /// the runtime and are not cached.
    pub(crate) fn render(&mut self, source: &str) -> Result<MermaidData, String> {
        if source.trim().is_empty() {
            return Err(EMPTY_SOURCE_MESSAGE.to_owned());
        }
        if let Some(cached) = self.cache_get(source) {
            return cached;
        }
        if let Err(error) = self.ensure_runtime() {
            return Err(format!(
                "Could not render diagram: {}",
                error_message(&error)
            ));
        }
        self.arm_timeout();
        let Some(context) = self.context.as_ref() else {
            return Err("Could not render diagram: renderer unavailable".to_owned());
        };
        let outcome = context.with(
            |ctx| -> Result<(Result<MermaidData, String>, bool), JsError> {
                let wrapper: Function = ctx
                    .eval(RENDER_WRAPPER)
                    .map_err(|error| js_error(&ctx, error))?;
                let object: Object = wrapper
                    .call::<_, Object>((source,))
                    .map_err(|error| js_error(&ctx, error))?;
                let ok: bool = object.get("ok").map_err(|error| js_error(&ctx, error))?;
                if ok {
                    let svg: String = object.get("svg").map_err(|error| js_error(&ctx, error))?;
                    let width: f64 = object.get("width").map_err(|error| js_error(&ctx, error))?;
                    let height: f64 = object
                        .get("height")
                        .map_err(|error| js_error(&ctx, error))?;
                    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
                        return Ok((
                            Err("Could not render diagram: invalid dimensions".to_owned()),
                            false,
                        ));
                    }
                    Ok((Ok(MermaidData::rendered(svg, width, height)), true))
                } else {
                    let message: String =
                        object.get("error").map_err(|error| js_error(&ctx, error))?;
                    let oom: bool = object.get("oom").unwrap_or(false);
                    Ok((Err(message), !oom))
                }
            },
        );
        match outcome {
            Ok((result, cacheable)) => {
                if !cacheable {
                    self.reset_runtime();
                }
                if cacheable {
                    self.cache_set(source.to_owned(), result.clone());
                }
                result
            }
            Err(error) => {
                self.reset_runtime();
                Err(format!(
                    "Could not render diagram: {}",
                    error_message(&error)
                ))
            }
        }
    }

    fn ensure_runtime(&mut self) -> Result<(), JsError> {
        if self.context.is_some() {
            return Ok(());
        }
        let runtime = Runtime::new().map_err(|error| JsError::Js {
            message: format!("failed to create Pele QuickJS runtime: {error}"),
            stack: None,
        })?;
        runtime.set_max_stack_size(STACK_SIZE_BYTES);
        runtime.set_memory_limit(MEMORY_LIMIT_BYTES);
        let baseline = Instant::now();
        self.timeout_baseline = baseline;
        let deadline = self.deadline_nanos.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            baseline.elapsed().as_nanos() as u64 > deadline.load(Ordering::Relaxed)
        })));
        let context = Context::full(&runtime).map_err(|error| JsError::Js {
            message: format!("failed to create Pele QuickJS context: {error}"),
            stack: None,
        })?;
        self.arm_timeout();
        let measurer = self.measurer.clone();
        let initialized = context.with(|ctx| -> Result<(), JsError> {
            let measure = Function::new(
                ctx.clone(),
                move |text: String, size: f64, flags: i64| -> f64 {
                    measurer.borrow_mut().measure(&text, size, flags)
                },
            )
            .map_err(|error| js_error(&ctx, error))?;
            ctx.globals()
                .set("__solidraw_pele_measure", measure)
                .map_err(|error| js_error(&ctx, error))?;
            ctx.eval::<(), _>(DATE_SHIM)
                .map_err(|error| js_error(&ctx, error))?;
            ctx.eval::<(), _>(PELE_SOURCE)
                .map_err(|error| js_error(&ctx, error))?;
            Ok(())
        });
        if let Err(error) = initialized {
            drop(context);
            drop(runtime);
            return Err(error);
        }
        self.context = Some(context);
        self.runtime = Some(runtime);
        Ok(())
    }

    fn reset_runtime(&mut self) {
        self.context.take();
        self.runtime.take();
    }

    fn arm_timeout(&self) {
        let deadline = self
            .timeout_baseline
            .elapsed()
            .as_nanos()
            .saturating_add(u128::from(RENDER_TIMEOUT_NANOS)) as u64;
        self.deadline_nanos.store(deadline, Ordering::Relaxed);
    }

    fn cache_get(&mut self, source: &str) -> Option<Result<MermaidData, String>> {
        let position = self.cache.iter().position(|(key, _)| key == source)?;
        let entry = self.cache.remove(position)?;
        let value = entry.1.clone();
        self.cache.push_back(entry);
        Some(value)
    }

    fn cache_set(&mut self, source: String, data: Result<MermaidData, String>) {
        if let Some(position) = self.cache.iter().position(|(key, _)| key == &source) {
            self.cache.remove(position);
        }
        while self.cache.len() >= CACHE_CAPACITY {
            self.cache.pop_front();
        }
        self.cache.push_back((source, data));
    }
}

impl Drop for MermaidRenderer {
    fn drop(&mut self) {
        self.reset_runtime();
    }
}

/// Resolve raw Pele results for every attached `<mermaid>` node whose source is
/// present in `state`.
pub(crate) fn resolve_mermaids(
    state: &Rc<RefCell<HostState>>,
    renderer: &mut MermaidRenderer,
) -> Result<(), JsError> {
    let candidates: Vec<(NodeId, Result<String, String>)> = {
        let st = state.borrow();
        let graph = &st.graph;
        graph
            .nodes()
            .filter(|node| node.kind() == ElementKind::Mermaid && graph.is_attached(node.id()))
            .map(|node| {
                let non_text = node
                    .children()
                    .iter()
                    .filter_map(|child| graph.node(*child))
                    .find(|child| child.kind() != ElementKind::TextNode);
                if non_text.is_some() {
                    return (
                        node.id(),
                        Err("Mermaid source must be provided as text children only.".to_owned()),
                    );
                }
                let mut raw = String::new();
                for child in node.children() {
                    if let Some(child) = graph.node(*child)
                        && let Some(text) = child.text()
                    {
                        raw.push_str(text);
                    }
                }
                (node.id(), Ok(normalize_source(&raw)))
            })
            .collect()
    };
    if candidates.is_empty() {
        return Ok(());
    }
    let mut resolved = Vec::with_capacity(candidates.len());
    for (id, source) in candidates {
        let result = match source {
            Ok(source) => renderer.render(&source),
            Err(message) => Err(message),
        };
        resolved.push((id, result));
    }
    let mut st = state.borrow_mut();
    for (id, result) in resolved {
        st.graph.set_mermaid_result(id, result)?;
    }
    Ok(())
}

/// Strip blank edge lines and remove the common indentation from template
/// literal children so Pele receives the diagram the author wrote.
pub(crate) fn normalize_source(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = normalized.split('\n').collect();
    while lines.first().is_some_and(|line| line.trim().is_empty()) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    if lines.is_empty() {
        return String::new();
    }
    let indent = lines
        .iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| line.chars().take_while(|ch| *ch == ' ').count())
        .min()
        .unwrap_or(0);
    let stripped: Vec<&str> = lines
        .iter()
        .map(|line| {
            if line.trim().is_empty() {
                ""
            } else if line.len() >= indent && line.as_bytes()[..indent].iter().all(|b| *b == b' ') {
                &line[indent..]
            } else {
                line.trim_start_matches(' ')
            }
        })
        .collect();
    stripped.join("\n")
}

fn error_message(error: &JsError) -> String {
    match error {
        JsError::Js { message, .. } => message.clone(),
        other => other.to_string(),
    }
}
