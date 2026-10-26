# SoliDraw

SoliDraw is a **Vite plugin** for visually editing **SolidJS** UI code. Your `.tsx` files on disk are the single source of truth: `vite dev` renders your Solid scene onto a **tldraw** (^3.15) canvas (through a custom `solid-js/universal` renderer), using **tldraw's own default UI** (toolbar, style panel, menus, shortcuts). Edits flow both ways:

- **canvas → code**: move, resize, rotate, style panel, text editing, z-order, toolbar creation, grouping, arrow bindings, duplicate/paste (new elements), delete;
- **code → canvas**: save in your editor and the canvas reconciles **in place** over Vite HMR (same shapes, selection and camera kept).

## JSX tags (native tldraw shapes)

Convenience geo tags map to tldraw `geo` with a fixed `geo` kind; use `<geo geo="…">` for any kind. `<rect>` is native **geo** (`geo="rectangle"`). Corner radius **`r` is not supported** on native geo (ignored); use a plain rectangle or accept square corners.

| Tag | Maps to | Main props (literal-only from canvas) |
|-----|---------|----------------------------------------|
| `rect`, `ellipse`, `triangle`, `diamond`, `star`, … | `geo` | `x y w h rotation opacity color labelColor fill dash size font align verticalAlign growY scale url` + text via `text` or children |
| `geo` | `geo` | above + **`geo`** kind |
| `text` | `text` | `x y text/w/h autoSize scale color size/fontSize font textAlign rotation opacity` |
| `note` | `note` | `x y w h text scale color labelColor size font align verticalAlign growY url fontSizeAdjustment` |
| `arrow` | `arrow` | `x y start end` (point or **ref**), `bend text kind color fill dash size font labelColor arrowheadStart arrowheadEnd labelPosition scale rotation opacity` |
| `line` | `line` | `x y points[] color dash size spline scale rotation opacity` |
| `draw` | `draw` | `x y segments[] color fill dash size scale isComplete isClosed isPen rotation opacity` |
| `highlight` | `highlight` | `x y segments[] color size scale isComplete isPen rotation opacity` |
| `frame` | `frame` | `name x y w h rotation opacity color` + children |
| `group` | `group` | `x y rotation opacity` + children |
| `image` | `image` | `x y w h src/url altText playing flipX flipY rotation opacity` |
| `video` | `video` | `x y w h src/url altText playing autoplay time rotation opacity` |
| `bookmark` | `bookmark` | `x y w h url rotation opacity` |
| `embed` | `embed` | `x y w h url rotation opacity` |

Shared on all tags: `x`, `y`, `rotation` (full precision degrees in source), `opacity`, `isLocked`, optional `meta` (JSON primitives merged into shape meta, never overwriting SoliDraw keys).

### Arrow `ref` bindings

Declare refs on target shapes, then point arrows at them:

```tsx
let a;
let b;
<rect ref={a} x={40} y={40} w={80} h={60} />
<rect ref={b} x={200} y={40} w={80} h={60} />
<arrow start={a} end={b} />
```

Code → canvas creates tldraw arrow **bindings**. Canvas → code: rebinding writes `start={refName}` / `end={refName}`; if the target had no ref, SoliDraw adds `let refName;` and `ref={refName}` on that element. Unbinding writes a `{x,y}` point literal.

### Assets

`image` / `video` use `src` (or `url`). Pasted or dropped files can be saved under `public/solidraw-assets/` via the dev API (`saveAsset`).

## Use it in a Solid project

```bash
pnpm add -D vite vite-plugin-solidraw
pnpm add solid-js
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import solidraw from "vite-plugin-solidraw";

export default defineConfig({
  plugins: [solidraw()],
});
```

### JSX types

`<rect>`, `<text>`, `<frame>`, and the other SoliDraw tags are typed by the plugin. Add a `solidraw-env.d.ts` next to `vite.config.ts` (the same kind of hook as Vite’s `vite-env.d.ts`):

```ts
/// <reference types="vite-plugin-solidraw/jsx" />
```

Include that file in `tsconfig.json` along with `pages/` and whatever folders hold shared components. The intrinsic-element map lives in `vite-plugin-solidraw` (`jsx.d.ts`, exported as `vite-plugin-solidraw/jsx`). App projects reference it; they do not keep a copy.

`compilerOptions.types` can list `"vite-plugin-solidraw/jsx"` instead. That option is an allowlist, so naming it turns off every other automatic `@types` package. The triple-slash reference does not, which is why `examples/basic` uses `solidraw-env.d.ts` and leaves `"types": []` in place.

Shared components are ordinary modules imported by pages. The example keeps them in `components/` at the project root. Any other non-pages folder works the same way. There is no `src/` directory.

### Pages (`pages/`)

Each tldraw **page** maps to one module under `pages/` at the project root (configurable with `pagesDir`, default `"pages"`):

| On disk | tldraw page tab label |
|---------|------------------------|
| `pages/foo.tsx` or `pages/foo.jsx` | `foo`, or `export const name` when set (see below) |
| `pages/bar/index.tsx` (or `index.jsx`) | `bar`, or `export const name` when set |

Optional **`export const name = "My Page"`** (string literal only) sets the tldraw tab title without renaming the file. Non-literal values are ignored for the label (the file/folder name is used instead). Renaming in the page menu rewrites that string when present; otherwise the file or folder is renamed on disk. Display names are not sanitized — only new file/folder names are.

The module’s **default export** is the scene (same rules as before: frames, top-level shapes, refs). Other files inside a page folder are normal imports. Optional **`pages/_meta.ts`** (or `_meta.js`; if both exist, `.ts` wins with a dev warning) can declare page order:

```ts
import type { PagesMeta } from "vite-plugin-solidraw";

export default {
  order: ["welcome", "canvas", "nested"],
} satisfies PagesMeta;
```

Entries are **slugs** (file/folder names), not display titles from `export const name`. Listed pages appear first in that order; unlisted pages are appended in natural sort. Unknown entries are ignored (dev warning). `_meta.*` is never treated as a page. The order is read from the AST (static string array on the default export, optionally wrapped in `satisfies` / `as`); edits hot-reload the page tabs without a full reload. Reordering in tldraw’s page menu rewrites the `order` array in place (recast, preserving formatting); the file is created on first reorder. Create/rename/delete from the canvas or filesystem keeps `order` in sync. Non-static `order` values fall back to natural sort and **lock** canvas reorder (same idea as computed shape props).

Each page module carries a stable **`@solidraw-page-id`** in a source comment (written automatically when missing). That id drives the tldraw page record across **renames, reloads, and dev restarts** — the file path is updated in page meta, not the page id. Creating, renaming, or deleting a page in tldraw’s page menu creates/renames/deletes the matching file (or updates `export const name`); adding or removing page modules while `vite dev` runs updates the page list live.

See `examples/basic/pages/canvas.tsx`, `examples/basic/solidraw-env.d.ts`, `examples/basic/components/`, and `e2e/pages.spec.ts`.

## This repository

| Path | What |
|------|------|
| `packages/vite-plugin-solidraw/` | Plugin, renderer, client, server AST tools |
| `examples/basic/` | Demo Solid project |
| `e2e/` | Playwright tests |

```bash
pnpm install
pnpm dev          # plugin build + example → http://localhost:5173/
pnpm test         # vitest
pnpm build
pnpm test:e2e
pnpm typecheck
```

Only **literal** props can be changed from the canvas; computed props are refused and the canvas snaps back.

E2E tests edit `examples/basic/pages/*.tsx` and `examples/basic/components/*.tsx` on disk and restore them after each test; screenshots go to `$SOLIDRAW_ARTIFACTS` (default `/opt/cursor/artifacts`).

## How it works

```mermaid
flowchart LR
  subgraph vite [vite dev server]
    Plugin[vite-plugin-solidraw]
    Tag[transform: tag layout JSX with structural ids]
    Solid[vite-plugin-solid universal → renderer]
    API[/__solidraw/api middleware/]
    Store[serialized atomic file store]
    HMR[handleHotUpdate → ws solidraw:scene-changed]
  end
  subgraph page [browser: the dev URL]
    UI[tldraw default UI]
    R[Solid universal renderer]
  end
  Disk[(your .tsx files)]
  Disk --> Tag --> Solid --> R --> UI
  UI -->|patch / structure request| API --> Store --> Disk
  Disk -->|watcher| HMR -->|solid-refresh + incremental renderer| R
```

**Compilation.** The plugin adds `vite-plugin-solid` (`hot: true`, `solid-refresh` via the `2.11.7` dependency) with `generate: "universal"` and `moduleName: "vite-plugin-solidraw/renderer"`, scoped to your project's `.tsx/.jsx`. The dev entry imports the scene module directly; the prebuilt React UI imports the **same** `renderer.js` singleton (see `build.mjs` — do not bundle the renderer into `client.js`).

**Code → canvas (HMR).** On each valid save in the scene import graph, `handleHotUpdate`:
1. parses the new content — on failure, sends `solidraw:scene-error` and returns `[]` (canvas stays on the last good tree);
2. dedupes duplicate content hashes (returns `[]` without re-applying);
3. emits `solidraw:scene-changed` (metrics / `pendingSaveFile`) and returns `hmr.modules` so **vite-plugin-solid / solid-refresh** runs.

The client keeps a **single Solid root** alive. **Child modules** hot-swap via solid-refresh; universal `insertNode` / `removeNode` / `setProperty` batch per microtask into tldraw ops (id reuse: key → signature → key+type). **Scene entry** saves additionally run `loadScene` + `refreshRootScene` + keyed `reconcile("hmr")` after `vite:afterUpdate` (static IIFE entry output). **`fallbackRemount`** (full `reconcile("fallback")`, metrics: `fallbackRemountCount`) runs only when `import.meta.hot.accept` on the scene entry receives no module.

**Component state (stock solid-refresh):** SoliDraw does not add React Fast Refresh–style hook preservation. When you save a file, **solid-refresh** remounts the components defined in that module, so **local state inside the edited component resets** (`createSignal`, `createStore`, etc.) — the same as standard Solid + Vite HMR. Signal state in **other** modules (components you did not edit) keeps running (see the Counter + Badge HMR e2e). Canvas shape ids for prop-only edits in the same file are still reconciled in place where solid-refresh allows.

**solid-refresh granularity:** by default, editing a module re-runs every component declared in that file. Opt into finer swaps with `@refresh granular`. Unrelated component signal state survives edits to other **files** (see HMR e2e).

Metrics exposed on `window.__solidrawSyncMetrics()`: `hmrBatchCount`, `fallbackRemountCount`, per-save `shapesCreated` / `shapesUpdated` / `shapesDeleted`, `pendingSaveFile`, and `lastHotUpdateFiles` from `vite:beforeUpdate`.

**Top-level shapes.** tldraw frames are optional. The scene entry’s returned JSX (a single element or a fragment) is the **scene root** (`__root__` in the API). Any literal `frame` / `rect` / `text` at that root (or inside components rendered there) becomes a page-level shape when tldraw’s `parentId` is the page. Canvas inserts and reparents follow tldraw’s parent chain: page → scene root (wrapping a lone root element in `<>…</>` when needed); managed frame/group → that JSX node. See `e2e/fixtures/scene/TopLevelApp.tsx`, `e2e/fixtures/scene/FramelessApp.tsx`, and `e2e/toplevel.spec.ts`.

**Canvas → code.** User edits go to the middleware, which edits the file through a per-file queue: the edit is built from the latest on-disk content inside the lock, the result must parse, the write is atomic (temp file + rename), and unchanged content is not written. User changes in the tldraw store are collected per gesture and flushed once the pointer is up and no text is being edited, sending only the props that actually changed — one drag / one style-panel click / one text edit = one write. Prop patches are **text splices of just the attribute value** (your formatting and comments survive); inserts, deletes and z-order reorders are splices too. A shape drawn with a toolbar tool is provisional: it's replaced by the JSX-rendered shape (and selected) once the insert lands. The write then flows back through the HMR path above: exactly one reconcile per save.

### Element identity: no ids in your source

Earlier versions wrote a `data-solidraw-id="<uuid>"` attribute into every JSX element. That is gone. An element's id is now **structural** — its position in the file's tree of layout elements (`frame`/`rect`/`text`), e.g. `0`, `0.2`, `0.2.1` — computed by one function on the AST both by the Vite transform (which adds the id, file and location to the *compiled* module only) and by the server-side patcher (to find the element to edit). Shape keys are `file#id` (plus `~n` for repeated instances of a component).

Structural ids are scoped **per component function**: the default-export component keeps unprefixed ids (`0`, `0.2`, …). Other components in the same file use `{Name}.0`, `{Name}.0.1`, … so their ids stay valid when unrelated components change. Insert/delete/reorder renumbers affected siblings; the reconciler re-matches by content signature. Explicit `data-solidraw-id="hero"` overrides are still honored.

## Known limitations

- Canvas edits target literal props only; computed props are refused (canvas snaps back). Insert/reorder are refused when the parent has computed children (`{list.map(...)}`, `<For>`, `<Show>`…); z-order is applied among the parent's own literal `frame`/`rect`/`text` children (component children like `<Badge />` keep their place).
- Only the rectangle, text and frame tools map to Solid elements; other tldraw shapes (draw, arrow, ellipse, note…) stay canvas-only and are not written to source. Geo shapes from the rectangle tool become `<rect>` (other geo kinds also become `<rect>`).
- tldraw's "bring forward / send backward" only moves past *overlapping* shapes (tldraw behavior); "to front / to back" always reorders.
- Duplicating (Ctrl+D) / copy-paste strips shared solidraw meta and inserts new JSX elements (no shared keys).
- Only one scene entry (`entry` option). Coordinates are relative to the parent frame (page-level shapes use page space).
- Structural ids are per file; if two canvas edits race with a *structural* edit made in your editor before the canvas reconciles, the canvas edit could target the renumbered element. Prop-only edits are unaffected.
- Toolbar create briefly shows the provisional tldraw shape until the JSX insert reconciles.
- Dev server only: `vite build` of a SoliDraw project is not a supported workflow yet.
- Editing a component's own source remounts that component and resets its local signals (stock **solid-refresh** / Solid HMR); there is no Fast Refresh–style hook preservation.
