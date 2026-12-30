//! Oxc-based TSX transform and module resolver for SoliDraw v2.
//!
//! This crate is pure Rust and never executes JavaScript. It strips TypeScript
//! types, lowers SolidJS JSX to `@solidjs/universal` runtime calls with exact
//! original-source `SourceLoc` spans on intrinsic elements, resolves project and
//! `node_modules` imports through `oxc_resolver`, and prepares a module graph
//! consumed by `solidraw-js`.

mod error;
mod graph;
mod jsx;
mod loc;
mod page_meta;
pub mod patch;
mod resolver;
mod text;
mod transform;

pub use error::TsxError;
pub use graph::{
    GraphOptions, ModuleGraph, ModuleId, PreparedModule, prepare_module_graph,
    prepare_module_graph_with_runtime, source_hash,
};
pub use loc::format_source_loc;
pub use page_meta::{page_name, pages_meta};
pub use patch::{
    ApplyPatchInput, PatchError, PatchOp, PropPatchValue, apply, apply_patch, apply_patch_ops,
    apply_patches, generate_readable_id, patch_tsx,
};
pub use resolver::{ModuleKind, ModuleResolver, ResolvedModule};
pub use transform::{ImportKind, ImportRequest, TransformOptions, TransformOutput, transform_tsx};
