//! Embedded QuickJS SolidJS universal runtime for SoliDraw v2.
//!
//! This crate executes real SolidJS `.tsx` scenes completely in-process inside
//! `rquickjs` (QuickJS-NG), without Node, Bun, Vite or browser DOM globals. The
//! built-in `solidraw:runtime` module connects `@solidjs/universal`'s renderer
//! directly to [`solidraw_core::SceneGraph`] mutations.

mod convert;
mod engine;
mod error;
mod host;
mod loader;
mod mermaid;
mod reload;
mod session;

pub use engine::{EventOutcome, EventPayload, JsEngine, QuickJsEngine};
pub use error::JsError;

/// Exact error message thrown when a scene accesses `window` or `document`.
pub const DOM_FREE_MESSAGE: &str =
    "SoliDraw scenes are DOM-free; browser DOM globals (window/document) are unavailable";
