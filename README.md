<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg" />
    <img alt="SoliDraw" src="assets/logo-light.svg" height="44" />
  </picture>
</h1>

SoliDraw v2 turns **SolidJS** `.tsx` scenes into deterministic diagrams. Your
`.tsx` files on disk are the single source of truth. One `solidraw` binary
evaluates scenes with an embedded JavaScript runtime and Pele Mermaid renderer,
solves layout, validates diagnostics and exports SVG or PNG — without a browser,
dev server, or background helper process.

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

`solidraw open` opens the project in the pure interactive Rune desktop viewer and
reloads it when a source file changes. It runs SolidJS events, picks element
references, and offers Inspect mode, but never modifies `.tsx` files; edit the
source to change a scene.

## Installing `solidraw`

Use a prebuilt binary from the release archives for Linux (x86_64 and arm64
glibc), macOS (Intel and Apple silicon), or Windows x86_64. The release matrix
builds stripped binaries with `igl build --release --target …` using
`[profile.release] strip = "symbols"` (see [Release and CI](#release-and-ci)).

Or build from this repository with [Igel](https://igl.sh) (`igl`), the project's
build tool. It needs a Rust 1.101 or newer toolchain:

```bash
curl -fsSL https://igl.sh/install.sh | sh -s -- --version 2027.1.0-rc.4

igl install --locked --path crates/solidraw-app
# or
igl build --locked --release -p solidraw-app
./.igel/target/release/solidraw --version
```

Use `igl` rather than `cargo` here: Igel resolves `Cargo.lock` slightly
differently, so `cargo --locked` rejects the committed lockfile and plain `cargo`
commands rewrite it. `Igel.toml` holds the project's Igel settings.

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
    index.tsx           # starter <frame> with <mermaid> diagram and summary <box>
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

Opens the pure interactive Rune desktop viewer on an infinite canvas, with the
same target and page options as `export`. It reloads when a source file changes,
runs SolidJS event handlers and timers in real time, and dispatches pointer and
drag events. The viewer is read-only and never modifies source files; edit the
`.tsx` source to change a scene. Reload errors show a banner and keep the last
good frame visible.

| Input | Behavior |
|-------|----------|
| `Cmd+L` / `Ctrl+L` | Copies compact references for the current selection, or for the hovered element when nothing is selected; multiple references are newline-separated. |
| Right-click | Opens the element reference picker: Copy reference, Copy file:line, Copy selector (only with a public `id`), and Zoom to element. A scene `onContextMenu` that calls `preventDefault()` suppresses the menu. |
| `I` | Toggles Inspect mode: hover shows an outline, source label, and layout-warning outlines; clicks select elements without firing scene handlers. |
| `Esc` | Closes the context menu, then exits Inspect mode. |
| Click / `Shift`+click / drag | Selects elements, toggles multi-selection, or draws a marquee on empty canvas. Outside Inspect, elements with click/press/drag handlers run those handlers instead of being selected. |
| Wheel or trackpad scroll | Pans the canvas; `Shift`+wheel pans horizontally, and `⌘`/`Ctrl`+wheel zooms at the cursor. |
| Pinch | Zooms at the cursor. |
| `Space`+drag, middle-drag | Pans the canvas. |
| `Shift+1`, double-click empty space | Fits the page. |
| `Shift+0`, `⌘0` / `Ctrl+0` | Zooms to 100%. |
| `Shift+2` | Zooms to the selection. |
| `+` / `-` | Zooms in or out. |

`Cmd+C` is not intercepted, so normal copy behavior remains unchanged. Compact
references look like:

```text
pages/index.tsx:12 (<box id="api">)
pages/index.tsx:6 (<mermaid id="request-path">, node "api")
index#api
```

## Primitives

All intrinsic tags are lowercase and intent-first. Layout tags compose children
and solve layout automatically; prefer them over absolute coordinates. Scenes
are DOM-free: accessing `window` or `document` throws the DOM-free error.

### One way to create something

Each intent has exactly one authoring path; there are no legacy aliases or
overlapping tag roles. Use `<mermaid>` for auto-laid-out diagrams; `<row>`,
`<col>`, and `<grid>` for layout-only structure (they draw no chrome); `<frame>`
for a titled artboard; `<box>` for a styled card or shape; `<canvas>` only for
free positioning; `<arrow>` between SoliDraw elements; `<note anchor>` for
anchored callouts; `<table columns>` with `<tr>` rows for tabular data;
`<image src>` for file assets; and `<svg>` children for inline markup. Content is
children-only: put text and inline markup in children, and use `src` only on
`<image>`.

| Tag | Role | Key props |
|-----|------|-----------|
| `<frame>` | Titled artboard / exportable section, optionally fixed size | `title`, `w`, `h`, `pad`, `gap`, `align`, `justify`, `wrap`, `fill`, `stroke` |
| `<row>` | Layout-only horizontal flex container | `gap`, `align`, `justify`, `wrap`, `w`, `h`; draws no surface, border, padding, or title |
| `<col>` | Layout-only vertical flex container | same as `<row>` |
| `<grid>` | Layout-only grid container | `cols` (column count or array of fixed pixels / `"auto"` / `"<n>fr"`), `gap`, `align`, `justify`, `wrap`, `w`, `h` |
| `<canvas>` | The only free-positioning container | direct children use `x`/`y` in canvas coordinates; `pad`, `fill`, `stroke` |
| `<box>` | Styled surface / shape / card | `shape` (`rect`, `pill`, `diamond`, `ellipse`, `cylinder`), `fill`, `stroke`, `color`, `radius`, `size`, `weight`, `font`, `pad`, `gap`, `align`, `justify`, `wrap`, `w`, `h`, and children for text and child primitives |
| `<text>` | Text block | text children, `size` (`s`/`m`/`l`/`xl`), `weight` (`normal`/`medium`/`bold`), `font` (`sans`/`mono`), `color`, `align` (inside its box or table cell), `w`, `h` |
| `<arrow>` | Connector | `from`/`to` (public id or `[x,y]`), `fromPort`/`toPort`, `route` (`straight`, `elbow`, `curve`), `startHead`/`endHead` (`none`, `arrow`, `triangle`, `circle`, `diamond`, `bar`), `label`, `bend`, `waypoints` (`[x,y]` tuples), `fill`, `stroke`, `color`, `radius`; no children; `elbow` has crisp corners |
| `<note>` | Callout anchored beside an element | `anchor` (required public id), `title`, `side` (`top`, `right`, `bottom`, `left`, `center`; auto-chosen if omitted), `gap`, `pad`, `align`, `justify`, `wrap`, text children; missing or invalid anchors are errors |
| `<mermaid>` | Mermaid diagram rendered by embedded Pele | Mermaid source as children only, preferably a template literal so newlines survive (``<mermaid>{`flowchart LR\n A --> B`}</mermaid>``); optional `css` scoped to the diagram, `w`, `h` (one explicit dimension scales proportionally), `id`, layout props and pointer events. Uses no browser or project `pele` install |
| `<table>` | Auto-height Taffy Grid table | required `columns` (`ColumnDef[]`: `label`, `w`, `align`, `font`, `weight`, `color`), `title`, `w`, `striped`, `borders` (`rows`/`grid`/`none`), `fill`, `stroke`; labels auto-synthesize a header row |
| `<tr>` | Table row | direct children are any SoliDraw primitive cells (optionally `colSpan`/`rowSpan`); `footer`, `section`, `fill`, `id`, `ref`, pointer events |
| `<image>` | Local image asset | `src` project-relative path (including `.svg`) or safe data URI; `w`, `h`, `fill`, `stroke`, `color`, `radius`; remote URLs are not fetched during export and draw a placeholder |
| `<svg>` | Inline SVG asset | inline SVG markup via children only; `w`, `h`, `fill`, `stroke`, `color`, `radius` |

### Common props

| Prop | Values / behavior |
|------|-------------------|
| `id` | Public, page-local string used by `--element` and by arrow/note references. Must be unique on a page when references matter; duplicates are errors. |
| `x`, `y` | Free-positioning coordinates honored only for direct children of `<canvas>`. |
| `w`, `h` | Length: number (pixels), `"fill"`, `"hug"`, or `"<n>%"`. |
| `pad` | Padding: number, `[vertical, horizontal]`, or `[top, right, bottom, left]`. Defaults: `12` for frame/note, `8` for box, `0` for canvas, and `10`/`6` horizontal/vertical insets for table text cells. Layout-only row/col/grid ignore pad. |
| `gap`, `align`, `justify`, `wrap`, `cols` | Container layout controls; align values are `start`, `center`, `end`, `stretch`, `baseline`; justify values are `start`, `center`, `end`, `between`, `around`, `evenly`. `cols` is for `<grid>`. |
| `fill`, `stroke`, `color` | Palette names (`gray`, `red`, `orange`, `yellow`, `green`, `teal`, `blue`, `violet`, `pink`), `black`, `white`, `transparent`, or `#rgb`/`#rrggbb`/`#rrggbbaa` hex. `stroke` uses the solid swatch, `fill` the soft swatch, and `color` the text swatch. |
| `radius`, `size`, `weight`, `font` | Box corner radius, typography tokens. `size`: `s`, `m`, `l`, `xl`; `weight`: `normal`, `medium`, `bold`; `font`: `sans` (Liberation Sans) or `mono` (Liberation Mono). |
| `opacity`, `rotation` | `opacity` clamps to `0..=1`; `rotation` is degrees around the element center. |
| `title`, `shape`, `label` | Frame/table/note heading, box silhouette, and `<arrow>` label only. |
| `fromPort`, `toPort`, `route`, `startHead`, `endHead`, `bend`, `waypoints` | Arrow routing and caps. Ports: `top`, `right`, `bottom`, `left`, `center`. `route`: `straight`, `elbow`, `curve` (`elbow` keeps crisp corners). |
| `anchor`, `side`, `colSpan`, `rowSpan` | Note attachment (required for `<note>`) and table cell spans on direct `<tr>` children (`>= 1`). |
| `columns`, `striped`, `borders`, `footer`, `section` | Table column definitions, body-row striping, divider style (`rows`/`grid`/`none`), and footer/section row markers. |
| `src` | Image asset source for `<image>`; local paths (including `.svg`) are embedded in SVG and PNG output. |
| `css` | Author CSS scoped to a `<mermaid>` diagram, applied after Pele's light/dark `--pele-*` theme variables. |
| `data-overlay` | Boolean or `"false"`/string marker that suppresses overlap warnings for an intentional overlay on that element (or all of a `<canvas>`'s content). |
| `ref`, `data-*` | Opaque Solid refs and extra attributes; non-semantic props are preserved on scene nodes. |

Pointer/event props use canonical camelCase spellings (`onClick`, `onDblClick`,
`onPointer*`, `onContextMenu`, `onDrag*`), and the event map includes click,
double-click, pointer enter/leave/over/out/down/up/move/cancel, context menu,
and drag start/drag/drag end. Handlers accept
`fn` or `[fn, data]` (`fn(data, event)`). Event payloads expose target/current
node ids, scene coordinates, button/modifier state, `preventDefault()` and
`stopPropagation()`. Handlers are opaque to core and run when the viewer dispatches
events (for example after `onClick` updates a signal). The `solidraw check`/`export`
CLI renders the initial state only.

### Tables

Tables are authored as `<table columns={[...]}>` with `<tr>` children only. Each
`ColumnDef` sets `label`, track width `w` (pixels, `"auto"`, or `"<n>fr"`), and
default `align`/`font`/`weight`/`color` inherited by cells in that column. Any
`ColumnDef` with a `label` synthesizes a bold header row; omitting all labels
gives a headerless table. Direct children of `<tr>` are arbitrary SoliDraw
primitives (`<text>`, `<box>`, `<row>`, `<col>`, `<image>`, `<svg>`, …) and may
set `colSpan`/`rowSpan`. `<tr section>` spans the full table width as a tinted
group row, and `<tr footer>` adds a stronger top rule and bold default text.
`striped` alternates body row backgrounds, `borders` selects `rows` (default),
`grid`, or `none`, and `fill` colors individual rows. Column tracks are solved
with Taffy Grid; cells keep their own `SourceLoc` for pick/reference. A
`<box shape="pill">` cell stretches to fill its grid track; wrap it in a
`<row justify="center" align="center">` to keep the pill compact.

### Arrows and notes

Arrow endpoints resolve public ids first, otherwise an `[x, y]` tuple point in
the arrow parent's coordinate space. Missing or malformed endpoints, invalid
`waypoints`, unknown ids, arrows targeting arrows, and missing/invalid/self/cyclic
note anchors are `unresolved_reference` errors. An anchored note is placed out of
flow beside its target; multiple notes on one side stack outward. Unanchored
notes remain errors. `<arrow>` and `<note>` reference SoliDraw elements, not
Mermaid sub-elements; anchor to the `<mermaid>` id or an enclosing `<frame>`.

Notes and arrows that are direct children of a `<frame>` may paint outside its
bounds; a note nested deeper inside another container is clipped to the frame.
Anchor a callout to the frame's public id when it should sit outside it, and
inspect the exported image visually because clipping is not always diagnosed.

### Mermaid diagrams

`<mermaid>` renders Mermaid source (flowchart, sequence, state, ER, or other
diagrams) with embedded Pele; neither a browser nor a project `pele` install is
needed. Pass source as children, preferably a template literal:

```tsx
const highlight = `
  :scope { --pele-accent: #e03131; }
  .pele-node[data-id="api"] rect { fill: #dbe4ff; stroke: var(--pele-accent); }
`;

<mermaid id="arch" css={highlight}>{`flowchart LR
  api[API] --> db[(Database)]`}</mermaid>
```

`css` is scoped to the diagram and applied after Pele's light/dark `--pele-*`
theme variables; target nodes with `.pele-node[data-id="…"]`. One explicit `w` or
`h` scales the diagram proportionally. Empty or invalid source reports a
`mermaid_error` diagnostic at the element's source location.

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
14 intrinsics, all semantic props and enums, lengths, colors, grid columns,
endpoints, pointer event payloads, and the `data-overlay` marker. The bundled
copy is embedded into `solidraw-core` and `init` via `include_str!`; the
`examples/` directory mirrors it so the examples can be typechecked on their own.

## Diagnostics

Diagnostics come from the solved layout and scene graph:

| Code | Severity | Trigger |
|------|----------|---------|
| `duplicate_id` | error | A public `id` is already used by an earlier element; references resolve to the first user |
| `unresolved_reference` | error | Arrow `from`/`to` or note `anchor` is missing, malformed, unknown, points at an arrow, or forms a note cycle |
| `mermaid_error` | error | `<mermaid>` source is empty or Pele cannot parse/render it |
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

Source identity is structural: every intrinsic element gets a
`<file>:<line>:<col>:<start>:<end>` `SourceLoc` plus an optional instance key
for repeated keys/indices, while public `id` remains a page-local selection
label. `solidraw-core` diffing matches nodes per parent by equal public `id`,
then equal structural key, then document order when ids/keys do not conflict.

## Architecture

SoliDraw v2 is a Rust workspace with a deliberately layered, JS-free core:

| Crate | Responsibility |
|-------|----------------|
| `solidraw-core` | Rune-free and JS-free scene graph, lowercase intrinsics, semantic props/values, structural source identity, scene ops and deterministic diffing, geometry/hit-test helpers, light/dark design tokens and palettes, Mermaid data/errors, page conventions (`pages/_meta.ts`, natural ordering), and the bundled `jsx.d.ts` (`include_str!`). |
| `solidraw-layout` | Deterministic headless layout: Taffy flex/grid containers and grid-backed tables, arrow routing (`straight`/`elbow`/`curve`), anchored notes, Mermaid intrinsic sizing, cosmic-text shaping with bundled Liberation fonts, shared table chrome, and `diagnose` for `check`. |
| `solidraw-tsx` | Oxc-based TypeScript stripping, Solid-universal JSX lowering with exact original source spans, module graph/resolver over `node_modules` and tsconfig paths, and page metadata extraction. |
| `solidraw-js` | Embedded QuickJS-NG runtime implementing the `@solidjs/universal` renderer directly against `SceneGraph`, plus a lazy embedded Pele Mermaid renderer with bounded source cache; DOM-free globals, deterministic timers/microtasks, event dispatch, structural reload diffing, handler lifecycle, and error/console capture. |
| `solidraw-export` | Direct deterministic SVG emitter plus headless CPU rasterizer (`resvg`/tiny-skia) for PNG; theme colors, dashed/styled strokes, rounded shapes, arrowheads, text lines, embedded assets/fonts, Mermaid CSS cascade inlining and sub-element hit indexing, and element crops. |
| `solidraw-app` | The `solidraw` binary: clap CLI, target/page discovery, scene loading, diagnostic/export orchestration, init templates, embedded skill manual, and the pure interactive Rune desktop viewer with reference picker and Inspect mode. |

The pure interactive viewer behind `solidraw open` is built on Rune inside
`solidraw-app` (the workspace pins Rune for that crate only).

## Examples

`examples/` contains idiomatic v2 scenes with a self-contained `package.json`,
`package-lock.json`, `tsconfig.json`, and a copy of the bundled
`solidraw-jsx.d.ts`:

| Scene | Demonstrates |
|-------|--------------|
| `examples/architecture.tsx` | `<mermaid>` with scoped author `css` (`--pele-accent` and `.pele-node[data-id]`), an anchored `<note>`, and `<frame>`/`<col>`/`<row>`/`<box>` layout |
| `examples/plans.tsx` | Column-first `<table columns>` + `<tr>`, `striped`, a rich `<box shape="pill">` status cell, reactive `<For>` over a signal, and `<tr footer>` with `colSpan` |
| `examples/counter.tsx` | `createSignal` state, `onClick` updates, `<Show>` with fallback, and an anchored `<note>` |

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

Both workflows install a pinned Igel release and cache its store through
`.github/actions/setup-igel`. `.github/workflows/ci.yml` runs on pushes/PRs:

- Rust job on Rust 1.101.0: `igl test --workspace --locked` and
  `igl clippy --workspace --all-targets --locked -- -D warnings`.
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

Each build runs `igl build --locked --release --target <target>` with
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
| `crates/solidraw-layout/` | Flex/grid/table layout, arrows, notes, diagnostics, bundled fonts |
| `crates/solidraw-tsx/` | TSX transform, module graph/resolver, page metadata |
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
