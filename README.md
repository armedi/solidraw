<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg" />
    <img alt="SoliDraw" src="assets/logo-light.svg" height="44" />
  </picture>
</h1>

SoliDraw v2 turns **SolidJS** `.tsx` scenes into deterministic diagrams. Your
`.tsx` files on disk are the single source of truth. One `solidraw` binary
evaluates scenes with an embedded JavaScript runtime, solves layout, validates
diagnostics and exports SVG or PNG — without a browser, dev server, or
background helper process.

```text
TSX source → parse/transform → embedded Solid runtime → scene graph
           → layout + diagnostics → SVG / PNG export
```

## Quick start

```bash
solidraw init my-app
cd my-app
npm install
solidraw check pages/index.tsx --json
solidraw export pages/index.tsx --out preview.png
solidraw open .
```

`solidraw init` writes a minimal project with `package.json`, `tsconfig.json`,
`solidraw-jsx.d.ts`, and a starter `pages/index.tsx`. The project needs real
`solid-js` and `@solidjs/universal` packages in `node_modules` because scenes
run the actual Solid runtime; `npm install` installs them. No bundler config or
Solid compiler package is needed — the binary transforms TSX itself.

`solidraw open` shows the project in the desktop canvas, reloads it when a source
file changes, and writes canvas edits back to the `.tsx` source.

## Installing `solidraw`

Use a prebuilt binary from the release archives for Linux (x86_64 and arm64
glibc), macOS (Intel and Apple silicon), or Windows x86_64. The release matrix
builds stripped binaries with `cargo build --release --target …` using
`[profile.release] strip = "symbols"` (see [Release and CI](#release-and-ci)).

Or build from this repository:

```bash
cargo install --path crates/solidraw-app
# or
cargo build --release -p solidraw-app
./target/release/solidraw --version
```

An npm binary wrapper manifest and launcher live under `npm/solidraw` for
distributing the same prebuilt binaries through `npx solidraw` once the platform
packages are published; it is not required to run the binary directly.

## Commands

```bash
solidraw init [dir] [--scratch]
solidraw check [path] [--page <slug>] [--json] [--scratch]
solidraw export [path] [--page <slug>] [--element <id|slug#id>] \
  [--format png|svg] [--out <path>] [--padding <px>] [--theme light|dark] \
  [--scale <f32>] [--scratch]
solidraw open [path] [--page <slug>] [--scratch]
solidraw skill
```

Every command prints help with `--help`; `solidraw --version` prints the
binary version. `solidraw --help` points agents at `solidraw skill`.

### Target resolution

`path` is either one `.tsx` scene file or a project directory containing
`pages/`. With no path, `solidraw` uses `./.solidraw` when it is a directory,
then the current directory. A single-file target infers its project root by
walking up to the nearest `package.json` or `node_modules` directory, so module
and asset resolution still works when you point at `examples/architecture.tsx`
from anywhere.

`--scratch` uses the persistent scratchpad at `~/.solidraw/scratchpad`. It must
be initialized with `solidraw init --scratch`; it is never created implicitly,
and `--scratch` cannot be combined with a path. The scratchpad is a normal
project, so its pages live under `~/.solidraw/scratchpad/pages/<slug>.tsx`.

Exit codes:

| Code | Meaning |
|------|---------|
| `0` | Success; `check` found no error-level diagnostics |
| `1` | Runtime/load/layout/export/scaffold failure, or `check` found errors |
| `2` | Bad arguments, unknown page/element selector, or conflicting export options |

### `solidraw init [dir] [--scratch]`

Scaffolds a minimal v2 project (default directory `.solidraw`) and refuses to
overwrite existing scaffold files. It creates:

```text
my-app/
  package.json          # scripts: dev, check, export; deps: solid-js, @solidjs/universal
  tsconfig.json         # JSX import source solidraw mapped to solidraw-jsx.d.ts
  solidraw-jsx.d.ts     # bundled v2 lowercase JSX declarations
  pages/
    index.tsx           # starter <flow> scene with row/box/arrow
```

The starter page checks cleanly with zero diagnostics. `--scratch` targets
`~/.solidraw/scratchpad` and names the package `solidraw-scratchpad`.

### `solidraw check [path] [--page <slug>] [--json] [--scratch]`

Evaluates and lays out scenes and reports diagnostics. `check` exits non-zero
when any error-level diagnostic or scene runtime/load error exists; warnings do
not change the exit code, so inspect the report. Without `--page`, every page in
a project is checked. `--page` accepts a slug, a unique display name, or a
zero-based index. `--scratch` requires an initialized scratchpad.

`--json` prints one structured report:

```json
{
  "ok": true,
  "summary": { "pages": 1, "errors": 0, "warnings": 0 },
  "bounds": { "x": 0, "y": 0, "w": 320, "h": 120 },
  "diagnostics": [],
  "pages": [
    {
      "slug": "index",
      "name": "Overview",
      "path": "pages/index.tsx",
      "bounds": { "x": 0, "y": 0, "w": 320, "h": 120 },
      "errors": [],
      "diagnostics": []
    }
  ]
}
```

Each diagnostic carries `severity`, `code`, `node_id`, `related_node_id` when
applicable, `fields`, `source_loc`, `message`, `bounds`, and the check wrapper
adds `element_id` / `related_element_id` when public ids exist. Human output
prints source location, severity, code, message, bounds, and a summary line.

### `solidraw export [path] …`

Renders one page (or one selected element) to SVG or PNG using the deterministic
layout result. Defaults: PNG, light theme, padding `32`, scale `1`.

| Option | Meaning |
|--------|---------|
| `--page <selector>` | Page slug, unique display name, or zero-based index; defaults to the first page in project order |
| `--element <id>` or `--element <slug>#<id>` | Export one element with that public `id`; a qualified selector picks its page and cannot conflict with `--page` |
| `--format png\|svg` | Output format; inferred from the `--out` extension when omitted, defaulting to `png`; flag/extension conflicts exit `2` |
| `--out <path>` | Output file or directory. An existing directory or trailing slash appends the default `<slug>[.<id>].<ext>` name. Without `--out`, a fresh directory under the system temp directory is created and its absolute file path is printed |
| `--padding <px>` | Content padding in logical pixels, finite and `>= 0` (default `32`) |
| `--theme light\|dark` | Export palette (default `light`) |
| `--scale <f32>` | PNG pixel multiplier, finite and `> 0` (default `1`); SVG stays in logical scene coordinates and warns that `--scale` is ignored |

A lone selected `<frame>` clips to its exact bounds and ignores padding. PNG
pixel size is the content bounds plus `2 × padding` multiplied by scale. The
project directory is never modified; relative `--out` paths resolve from the
current working directory. Relative image/SVG assets resolve from the project
root or the single scene's directory.

### `solidraw skill`

Prints the concise agent manual to stdout and exits `0`. The manual lives at
`skills/solidraw/SKILL.md` and is compiled into the binary with `include_str!`,
so the printed manual and the skill file are the same bytes and cannot drift.

### `solidraw open [path] [--page <slug>] [--scratch]`

Opens the Rune desktop viewer on an infinite canvas, with the same target and page
options as `export`. It reloads when a source file changes, runs event handlers
and timers, and writes moves, resizes, reorders, arrow and text edits back to the
`.tsx` source with undo and redo. Double-clicking edits text, except on an element
with its own `onDblClick` handler.

## Primitives

All intrinsic tags are lowercase and intent-first. Layout tags compose children
and solve layout automatically; prefer them over absolute coordinates. Scenes
are DOM-free: accessing `window` or `document` throws the DOM-free error.

| Tag | Role | Key props |
|-----|------|-----------|
| `<row>` | Horizontal flex container | `gap`, `pad`, `align`, `justify`, `wrap`, `w`, `h`, `fill`, `stroke`, common layout/styles |
| `<col>` | Vertical flex container | same as `<row>` |
| `<grid>` | Grid container | `cols` (column count or array of fixed pixels / `"auto"` / `"<n>fr"`), `gap`, `pad`, `align`, `justify`, `wrap` |
| `<flow>` | Ranked graph layout | `direction` (`right`, `down`, `left`, `up`, `LR`, `TB`), `gap` within ranks, `rankGap` between ranks, `pad`; arrows between children define ranks, cycles and disconnected parts are laid out deterministically |
| `<frame>` | Titled container, optionally fixed size | `title`, `w`, `h`, `pad`, `gap`, `align`, `justify`, `wrap` |
| `<canvas>` | Free-positioning container | children use `x`/`y` in canvas coordinates; `pad`, `fill`, `stroke` |
| `<box>` | Shapeable node | `shape` (`rect`, `pill`, `diamond`, `ellipse`, `cylinder`), `label` or text children, `fill`, `stroke`, `radius`, `size`, `weight`, `font`, `gap`, `pad`, `align`, `justify`, `w`, `h` |
| `<text>` | Text block | text children, `size` (`s`/`m`/`l`/`xl` or pixels), `weight` (`normal`/`medium`/`bold` or number), `font` (`sans`/`serif`/`mono`/`hand`), `color`, `align` (table cells only), `w`, `h` |
| `<arrow>` | Connector | `from`/`to` (public id, `{x,y}`, or `[x,y]`), `fromPort`/`toPort`, `route` (`straight`, `elbow`, `curve`, `ortho`), `startHead`/`endHead` (`none`, `arrow`, `triangle`, `circle`, `diamond`, `bar`), `label`, `bend`, `waypoints`; no children |
| `<table>` | Auto-height table with `w` or content width | `title`, `w`, `pad`, text/style props inherited by cells; cells wrap and rows grow to the tallest cell |
| `<thead>` | Table header section | children are `<tr>` rows |
| `<tbody>` | Table body section | children are `<tr>` rows |
| `<tr>` | Table row | children are `<th>`/`<td>` cells |
| `<th>` | Bold header cell | text children, `colSpan`, `align`, `color`, `fill`, `stroke`, `size`, `weight`, `font` |
| `<td>` | Body cell | same props as `<th>` |
| `<note>` | Callout attached beside an element or in normal flow | `title`, `anchor` (public id), `side` (`top`, `right`, `bottom`, `left`; auto-chosen if omitted), `gap`, `pad`, `align`, `justify`, `wrap`, text children |
| `<svg>` | Inline SVG asset | `code` markup, `src` project-relative SVG/image path or safe data URI, or text children fallback; `w`, `h` (default 160×120 aspect) |
| `<image>` | Local raster asset | `src` project-relative path or safe data URI; `w`, `h`; remote URLs are not fetched during export and draw a placeholder |

### Common props

| Prop | Values / behavior |
|------|-------------------|
| `id` | Public, page-local string used by `--element` and by arrow/note references. Must be unique on a page when references matter; duplicates are errors. |
| `x`, `y`, `dx`, `dy` | Scene/parent placement and relative delta in pixels. On `<canvas>` children, `x`/`y` are the canvas coordinate position; `dx`/`dy` are normalized away by canvas detach writeback. |
| `w`, `h` | Length: number (pixels), `"fill"`, `"hug"`, or `"<n>%"`. |
| `pad` | Padding: number, `[vertical, horizontal]`, or `[top, right, bottom, left]`. Defaults: `12` for frame/note, `8` for box, `0` for row/col/grid/canvas/table. |
| `gap`, `align`, `justify`, `wrap`, `cols`, `direction`, `rankGap` | Container layout controls; align values are `start`, `center`, `end`, `stretch`, `baseline`; justify values are `start`, `center`, `end`, `between`, `around`, `evenly`. |
| `fill`, `stroke`, `color` | Palette names (`gray`, `red`, `orange`, `yellow`, `green`, `teal`, `blue`, `violet`, `pink`), `black`, `white`, `transparent`, or `#rgb`/`#rrggbb`/`#rrggbbaa` hex. `stroke` uses the solid swatch, `fill` the soft swatch, and `color` the text swatch. |
| `radius`, `size`, `weight`, `font` | Box corner radius, typography tokens/values. `sans`, `serif`, and `hand` use bundled Liberation Sans; `mono` uses Liberation Mono (regular and bold faces). |
| `opacity`, `rotation` | `opacity` clamps to `0..=1`; `rotation` is degrees around the element center. |
| `title`, `label`, `shape` | Frame/table/note heading, box/arrow label, box silhouette. |
| `fromPort`, `toPort`, `route`, `startHead`, `endHead`, `bend`, `waypoints` | Arrow routing and caps. Ports: `top`, `right`, `bottom`, `left`, `center`. `route`: `straight`, `elbow`, `curve`, `ortho` (`ortho` rounds corners, `elbow` keeps them sharp). |
| `anchor`, `side`, `colSpan` | Note attachment and table cell span (`>= 1`). |
| `src`, `code` | Media/asset source; local paths are embedded as data URIs in SVG and PNG output. |
| `data-overlay` | Boolean or `"false"`/string marker that suppresses overlap warnings for an intentional overlay on that element (or all of a `<canvas>`'s content). |
| `ref`, `data-*` | Opaque Solid refs and extra attributes; non-semantic props are preserved on scene nodes. |

Pointer/event props accept Solid spellings (`onClick`, `onclick`, `on:click`),
and the event map includes click, double-click, pointer enter/leave/over/out/
down/up/move/cancel, context menu, and drag start/drag/drag end. Handlers accept
`fn` or `[fn, data]` (`fn(data, event)`). Event payloads expose target/current
node ids, scene coordinates, button/modifier state, `preventDefault()` and
`stopPropagation()`. Handlers are opaque to core, are not written back to source,
and run when the viewer dispatches events (for example after `onClick` updates
a signal). The `solidraw check`/`export` CLI renders the initial state only.

### Tables

Tables are one element. Cells accept literal text children or an explicit
`<text>` child for independent style/alignment. `th` cells and cells in
`<thead>` are bold by default. There is no row height or `rowSpan` prop: height is
automatic, columns share an explicit `w` proportionally (clamped to a minimum),
and natural columns are softly capped and wrapped. `colSpan` merges cells in a
row. A cell produced by code is rendered normally but is read-only for literal
source writeback.

### Arrows and notes

Arrow endpoints resolve public ids first, otherwise a point `{x, y}` or
`[x, y]` in the arrow parent's coordinate space. Missing/malformed endpoints,
unknown ids, arrows targeting arrows, and note self/cycle anchors are
`unresolved_reference` errors. An anchored note is placed out of flow beside
its target; multiple notes on one side stack outward. Notes move to normal flow
if their anchor is unknown or cyclic.

## Pages and projects

```text
my-app/
  package.json
  tsconfig.json
  solidraw-jsx.d.ts
  pages/
    _meta.ts            # optional page order
    index.tsx           # page slug "index"
    architecture.tsx
    nested/index.tsx    # page slug "nested"
  components/           # shared components imported by pages
  public/               # static assets if your scenes reference them
```

| On disk | Role |
|---------|------|
| `pages/<slug>.tsx` or `pages/<slug>/index.tsx` (or `.jsx`) | One page. The default export is the scene component. Hidden files, `_meta`, and deeper nesting are not pages. |
| `pages/_meta.ts` | Optional literal page order: `export default { order: ["overview", "architecture"] }` (optionally with `satisfies PagesMeta`/`as`). Entries are slugs, not display names; duplicates throw, unknown slugs are ignored, and unlisted pages append in case-insensitive natural order. |
| `export const name = "…"` in a page | Optional display title, parsed only when it is a static string literal; otherwise the slug is the display name. |
| `components/` or any other folder | Normal modules imported by pages. |

Duplicate page slugs (for example `pages/foo.tsx` and `pages/foo/index.tsx`) are
reported as an error. `--page` matches slug, then unique display name, then a
numeric index; ambiguous names produce a usage error listing available slugs.

### Dependencies and module resolution

The embedded runtime resolves real `solid-js` and `@solidjs/universal` packages
from the project's `node_modules` (browser/import/module/default conditions, so
Solid 2's client build is used). If either is missing, `check`/`export` fail
with a load error and an install hint such as `npm install`. TS/TSX files,
JSON modules, `.ts` extension aliases, and `tsconfig.json` path resolution work
through the same Oxc resolver used by the graph builder. Node-builtin imports are
rejected because scenes are not Node programs.

### Types

`solidraw init` writes the bundled `crates/solidraw-core/types/jsx.d.ts` to the
project as `solidraw-jsx.d.ts` and configures:

```json
{
  "compilerOptions": {
    "jsx": "preserve",
    "jsxImportSource": "solidraw",
    "strict": true,
    "noEmit": true,
    "types": [],
    "paths": {
      "solidraw": ["./solidraw-jsx.d.ts"],
      "solidraw/jsx-runtime": ["./solidraw-jsx.d.ts"]
    }
  },
  "include": ["pages", "solidraw-jsx.d.ts"]
}
```

That makes `tsc --noEmit` check scenes against the v2 lowercase schema and
resolves `import type { PagesMeta } from "solidraw"`. The declarations cover all
18 intrinsics, all semantic props and enums, lengths, colors, grid columns,
endpoints, pointer event payloads, and the `data-overlay` marker. The bundled
copy is embedded into `solidraw-core` and `init` via `include_str!`; the
`examples/` directory mirrors it so the examples can be typechecked on their own.

## Diagnostics

Diagnostics come from the solved layout and scene graph:

| Code | Severity | Trigger |
|------|----------|---------|
| `duplicate_id` | error | A public `id` is already used by an earlier element; references resolve to the first user |
| `unresolved_reference` | error | Arrow `from`/`to` or note `anchor` is missing, malformed, unknown, points at an arrow, or forms a note cycle |
| `overlapping_nodes` | warning | Two unrelated drawn elements cover each other beyond 0.5 px tolerance; bare layout containers without visible fill/stroke do not count |
| `clipped_text` | warning | Text extends past the box it belongs to |
| `frame_overflow` | warning | Content extends past a `<frame>` with an explicit size |

Mark an intentional overlap with `data-overlay` on the element (or on the
containing `<canvas>` to cover its content) to suppress `overlapping_nodes`.
`check --json` reports all diagnostics with exact source locations; treat every
error and unintended warning as a failure before exporting.

## Reactivity and events

Scenes are real SolidJS components executed in-process. `createSignal`,
`createMemo`, `createEffect`, `For`, `Show`, `Switch`/`Match`, `Repeat`, and
component modules all work. The runtime is DOM-free and deterministic: `window`
and `document` throw a DOM-free error, `console` output is relayed to stderr,
timers and microtasks settle deterministically (`check` and `export` run only
timers that are already due; the viewer runs them in real time), and memory/turn
limits guard against runaway scenes. `process.env.NODE_ENV` is `"production"`. Source reloads structurally diff the new graph against
the live one, preserving element ids when public ids, structural source keys, or
stable child matching allow it. Event dispatch bubbles through ancestors and can
update signals in place without remounting the scene.

## Semantic writeback rules

The `solidraw-tsx` patch engine edits `.tsx` source from semantic canvas edits.
It is source-first: it parses TSX with Oxc, resolves exact JSX byte spans, plans
surgical byte-range replacements against the original source, and verifies that
the patched output still parses as TSX. It never pretty-prints, so unrelated
bytes, comments, imports, and formatting survive.

A batch of operations uses `SourceLoc` spans from the original source, must
target one file, applies atomically to the whole batch (so a failure leaves the
caller's source intact), lets the last prop write to the same target/name win,
and runs a post-condition parse check. The supported operations are:

| Operation | Semantics |
|-----------|-----------|
| `ReorderChild` | Reorder literal element children of a layout container (`row`, `col`, `grid`, `flow`, `frame`, `canvas`). |
| `SetLiteralProp` | Insert or update a prop on a literal element with a literal JS/JSON value; string attributes preserve quote style or escape into an expression when needed. |
| `RemoveProp` | Remove a prop from a literal element, preserving surrounding formatting. |
| `DetachToCanvas` | Move a static direct child of a layout container into a `<canvas>`, set explicit `x`/`y`, and remove `dx`/`dy`. Rejects moving into self/descendants. |
| `SetTextContent` | Replace literal text children on `box`, `text`, `note`, `th`, or `td`, preserving comments and handling self-closing/empty elements. |
| `InsertChild` | Insert validated static JSX into a layout container or table section/row; if the snippet root has no `id`, a readable unique slug id is generated. |
| `DeleteNode` | Delete a static literal JSX node and clean up its line while preserving siblings/comments. |

Code-owned constructs are refused rather than overwritten:

- component tags and nodes inside dynamic expressions (`For`, `Show`, `.map()`,
  fragments, spreads, control flow) are not literal targets;
- prop values must be literal; a prop with a non-literal expression, a `children`
  prop, or a spread attribute that could define it is rejected;
- `SetTextContent` requires literal children with no nested elements/expressions;
- `ReorderChild`/`InsertChild` require a static child tree with no dynamic
  expressions or spreads;
- `DetachToCanvas`/`DeleteNode` require static single-instance targets and a
  layout-container parent, and reject mixed-file batches.

Source identity is structural: every intrinsic element gets a
`<file>:<line>:<col>:<start>:<end>` `SourceLoc` plus an optional instance key
for repeated keys/indices, while public `id` remains a page-local selection
label. `solidraw-core` diffing matches nodes per parent by equal public `id`,
then equal structural key, then document order when ids/keys do not conflict.
`solidraw open` uses the patch engine for canvas edits. It refuses an edit when the
file has changed since the scene was loaded, and reloads instead.

## Architecture

SoliDraw v2 is a Rust workspace with a deliberately layered, JS-free core:

| Crate | Responsibility |
|-------|----------------|
| `solidraw-core` | Rune-free and JS-free scene graph, lowercase intrinsics, semantic props/values, structural source identity, scene ops and deterministic diffing, geometry/hit-test helpers, light/dark design tokens and palettes, page conventions (`pages/_meta.ts`, natural ordering), and the bundled `jsx.d.ts` (`include_str!`). |
| `solidraw-layout` | Deterministic headless layout: Taffy flex/grid containers, layered Sugiyama flow layout, custom table planning/wrapping, arrow routing (`straight`/`elbow`/`curve`/`ortho`), anchored notes, cosmic-text shaping with bundled Liberation fonts, and `diagnose` for `check`. |
| `solidraw-tsx` | Oxc-based TypeScript stripping, Solid-universal JSX lowering with exact original source spans, module graph/resolver over `node_modules` and tsconfig paths, page metadata extraction, and the format-preserving patch engine. |
| `solidraw-js` | Embedded QuickJS-NG runtime implementing the `@solidjs/universal` renderer directly against `SceneGraph`; DOM-free globals, deterministic timers/microtasks, event dispatch, structural reload diffing, handler lifecycle, and error/console capture. |
| `solidraw-export` | Direct deterministic SVG emitter plus headless CPU rasterizer (`resvg`/tiny-skia) for PNG; theme colors, dashed/styled strokes, rounded shapes, arrowheads, text lines, embedded assets/fonts, and element crops. |
| `solidraw-app` | The `solidraw` binary: clap CLI, target/page discovery, scene loading, diagnostic/export orchestration, init templates, and embedded skill manual. |

The desktop canvas behind `solidraw open` is built on Rune inside `solidraw-app`
(the workspace pins Rune for that crate only).

## Examples

`examples/` contains idiomatic v2 scenes with a self-contained `package.json`,
`package-lock.json`, `tsconfig.json`, and a copy of the bundled
`solidraw-jsx.d.ts`:

| Scene | Demonstrates |
|-------|--------------|
| `examples/architecture.tsx` | `<flow direction="right">`, `<col>` grouping of services, labelled `<arrow>` routing, cylinder `<box>` |
| `examples/plans.tsx` | `<col>`/`<row>` layout, `<table>` with `thead`/`tbody`/`th`/`td`/`colSpan` and reactive `<For>` rows |
| `examples/counter.tsx` | `createSignal` state, `onClick` updates, `<Show>` with fallback and a conditional `<note>` |

Typecheck and iterate on them:

```bash
cd examples
npm ci
npx tsc --noEmit
cd ..
for f in examples/*.tsx; do
  solidraw check "$f" --json
  solidraw export "$f" --out "/tmp/$(basename "$f" .tsx).png"
done
```

All three scenes pass `check` with zero errors and zero warnings and export
both SVG and PNG. The CLI integration test suite also copies `examples/` with
the vendored Solid fixture (`solidraw-js/tests/fixtures/vendor`) into a temp
project and verifies check/export for every `.tsx` file, that the JSX typing copy
matches `jsx_dts()`, and that `solidraw skill` output equals
`skills/solidraw/SKILL.md`.

## Release and CI

`.github/workflows/ci.yml` runs on pushes/PRs:

- Rust job on Rust 1.101.0: `cargo test --workspace --locked` and
  `cargo clippy --workspace --all-targets --locked -- -D warnings`.
- Examples job: builds `solidraw-app`, installs `examples/` with `npm ci`,
  runs `npx tsc --noEmit`, then runs `solidraw check --json` and SVG/PNG exports
  for every `examples/*.tsx`, asserting zero errors and zero warnings.

`.github/workflows/release.yml` triggers on `v*` tags and manual dispatch. It
verifies a tag matches the workspace version, then builds the stripped release
binary on native runners/toolchains for:

| Target | Runner |
|--------|--------|
| `x86_64-unknown-linux-gnu` | `ubuntu-22.04` |
| `aarch64-unknown-linux-gnu` | `ubuntu-22.04-arm` |
| `aarch64-apple-darwin` | `macos-15` |
| `x86_64-apple-darwin` | `macos-15-intel` |
| `x86_64-pc-windows-msvc` | `windows-2022` |

Each build runs `cargo build --locked --release --target <target>` with
`[profile.release] strip = "symbols"` (and `CARGO_PROFILE_RELEASE_STRIP=symbols`
explicitly in the workflow), archives the binary with `LICENSE` and SHA-256
checksums, and uploads artifacts. Tagged runs also attach the archives to the
GitHub release. `npm/solidraw/package.json` and `npm/solidraw/bin/solidraw.js`
are the optional `npx solidraw` launcher: it resolves the matching platform
package from `optionalDependencies` (`solidraw-linux-x64`,
`solidraw-linux-arm64`, `solidraw-darwin-x64`, `solidraw-darwin-arm64`,
`solidraw-win32-x64`) and forwards arguments, signals, and exit status.

## Repository map

| Path | What |
|------|------|
| `crates/solidraw-core/` | Core graph, schema, props, theme, geometry, page conventions, `types/jsx.d.ts` |
| `crates/solidraw-layout/` | Layout, flow, tables, arrows, notes, diagnostics, bundled fonts |
| `crates/solidraw-tsx/` | TSX transform, module graph/resolver, page metadata, source patcher |
| `crates/solidraw-js/` | Embedded QuickJS runtime and Solid universal renderer |
| `crates/solidraw-export/` | SVG emitter and CPU PNG rasterizer |
| `crates/solidraw-app/` | `solidraw` CLI (`check`, `export`, `init`, `skill`, `open`) |
| `skills/solidraw/SKILL.md` | Single-source agent manual embedded by `solidraw skill` |
| `examples/` | Typechecked, clean-checking v2 example scenes |
| `npm/solidraw/` | Optional npm binary wrapper manifest and launcher |
| `assets/` | Logo SVGs |
| `LICENSE` | MIT license and bundled font notice |

## License

SoliDraw's own code is [MIT](./LICENSE) © Armedi.

The bundled Liberation Sans and Liberation Mono font files under
`crates/solidraw-layout/fonts/` are distributed under the SIL Open Font License
1.1; see `crates/solidraw-layout/fonts/OFL.txt`. Release archives include the
MIT `LICENSE` and retain that font notice.
