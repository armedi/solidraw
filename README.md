# SoliDraw

SoliDraw is a **Vite plugin** for visually editing **SolidJS** UI code. Your `.tsx` files on disk are the single source of truth: `vite dev` renders your Solid scene onto a **tldraw** canvas (through a custom `solid-js/universal` renderer), using **tldraw's own default UI** (toolbar, style panel, menus, shortcuts). Edits flow both ways:

- **canvas → code**: anything you do through tldraw's UI — move, resize, rotate, the style panel (color, fill, dash, size, opacity), text editing, z-order (bring to front / send to back / forward / backward), creating shapes with the toolbar tools (rectangle, text, frame) and deleting — rewrites just the affected bytes of your source;
- **code → canvas**: save in your own editor and the canvas reconciles **in place** over Vite HMR (same shapes, selection and camera kept, no page reload).

Your project contains only Solid code. The editor (React + tldraw) is prebuilt inside the plugin.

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
  plugins: [solidraw({ entry: "src/App.tsx" })], // default entry: src/App.tsx
});
```

```tsx
// src/App.tsx — the default export is the canvas scene
import Badge from "./Badge";

export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={100} w={200} h={110} r={16} color="blue" fill="semi" />
      <text x={100} y={280} text="Hello SoliDraw" />
      <Badge />
    </frame>
  );
}
```

Run `vite` (or `vite dev`) and open the usual dev URL (`http://localhost:5173/`). No `index.html` is needed — the plugin serves the editor page. Do not add `vite-plugin-solid` yourself; `solidraw()` includes it, configured for the universal renderer.

Canvas elements and how tldraw's UI maps onto their props:

| Element | Props | tldraw |
|---|---|---|
| `frame` | `name x y w h rotation opacity` | frame shape (name = frame label) |
| `rect` | `x y w h r rotation opacity color fill dash size` | custom `solidraw-rect` shape (rounded corners `r`); `color/fill/dash/size` are tldraw's default style props, so the style panel edits them like a geo rectangle |
| `text` | `x y text color fontSize font textAlign rotation opacity` | text shape (`fontSize` = style-panel size) |

Style values use tldraw's names (`color="red"`, `fill="solid"`, `dash="dashed"`, `size="l"`, …). Components, `For`, `Show`, signals etc. work as normal Solid code. Only literal props can be changed from the canvas: if you edit something whose prop is computed (`x={left * 2}`), the edit is refused and the canvas snaps back to what the source says. See `examples/basic/src/jsx.d.ts` for the JSX typings.

## This repository

A pnpm workspace:

| Path | What |
|------|------|
| `packages/vite-plugin-solidraw/` | The plugin (`vite-plugin-solidraw`). |
| `├─ src/index.ts` | Vite plugin: serves the editor page, `/__solidraw/api/*` middleware (source edits), HMR → `server.ws` custom events, scoped Solid compile. |
| `├─ src/server/` | AST locate/patch/structure edits (`@babel/parser` + recast), structural ids, serialized atomic file store. |
| `├─ src/renderer/` | Solid universal renderer → tldraw shapes, keyed in-place reconcile. |
| `├─ src/client/` | `<Tldraw>` with its default UI, the `solidraw-rect` shape util, and the canvas→code bridge. Prebuilt by `build.mjs` (esbuild) into `dist/client.js`. |
| `└─ test/` | Vitest unit tests. |
| `examples/basic/` | A plain Solid project (`vite.config.ts` + `src/`) using the plugin via `workspace:*`. |
| `e2e/` | Playwright tests against `vite dev` in `examples/basic`. |

```bash
pnpm install
pnpm dev          # build the plugin, then vite dev in examples/basic → http://localhost:5173/
pnpm test         # vitest unit tests
pnpm build        # build the plugin (dist/)
pnpm test:e2e     # build + Playwright (first time: pnpm exec playwright install chromium)
pnpm typecheck
```

E2E tests edit `examples/basic/src/*.tsx` on disk and restore them after each test; screenshots go to `$SOLIDRAW_ARTIFACTS` (default `/workspace/solidraw-artifacts`).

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
  Disk[(your src/*.tsx)]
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

**Top-level shapes.** tldraw frames are optional. The scene entry’s returned JSX (a single element or a fragment) is the **scene root** (`__root__` in the API). Any literal `frame` / `rect` / `text` at that root (or inside components rendered there) becomes a page-level shape. Canvas edits on empty page space insert siblings at the scene root; if the root is a lone element, the plugin wraps it in `<>…</>` first. When tldraw keeps `parentId` on the page but a shape sits over a frame, geometry-based move-in/out syncs JSX nesting; reparents from tldraw’s own `parentId` changes are handled too. See `examples/basic/src/TopLevelApp.tsx`, `FramelessApp.tsx`, and `e2e/toplevel.spec.ts`.

**Canvas → code.** User edits go to the middleware, which edits the file through a per-file queue: the edit is built from the latest on-disk content inside the lock, the result must parse, the write is atomic (temp file + rename), and unchanged content is not written. User changes in the tldraw store are collected per gesture and flushed once the pointer is up and no text is being edited, sending only the props that actually changed — one drag / one style-panel click / one text edit = one write. Prop patches are **text splices of just the attribute value** (your formatting and comments survive); inserts, deletes and z-order reorders are splices too. A shape drawn with a toolbar tool is provisional: it's replaced by the JSX-rendered shape (and selected) once the insert lands. The write then flows back through the HMR path above: exactly one reconcile per save.

### Element identity: no ids in your source

Earlier versions wrote a `data-solidraw-id="<uuid>"` attribute into every JSX element. That is gone. An element's id is now **structural** — its position in the file's tree of layout elements (`frame`/`rect`/`text`), e.g. `0`, `0.2`, `0.2.1` — computed by one function on the AST both by the Vite transform (which adds the id, file and location to the *compiled* module only) and by the server-side patcher (to find the element to edit). Shape keys are `file#id` (plus `~n` for repeated instances of a component).

Structural ids are scoped **per component function**: the default-export component keeps unprefixed ids (`0`, `0.2`, …). Other components in the same file use `{Name}.0`, `{Name}.0.1`, … so their ids stay valid when unrelated components change. Insert/delete/reorder renumbers affected siblings; the reconciler re-matches by content signature. Explicit `data-solidraw-id="hero"` overrides are still honored.

## Known limitations

- Canvas edits target literal props only; computed props are refused (canvas snaps back). Insert/reorder are refused when the parent has computed children (`{list.map(...)}`, `<For>`, `<Show>`…); z-order is applied among the parent's own literal `frame`/`rect`/`text` children (component children like `<Badge />` keep their place).
- Only the rectangle, text and frame tools map to Solid elements; other tldraw shapes (draw, arrow, ellipse, note…) stay canvas-only and are not written to source. Geo shapes from the rectangle tool become `<rect>` (other geo kinds also become `<rect>`).
- tldraw's "bring forward / send backward" only moves past *overlapping* shapes (tldraw behavior); "to front / to back" always reorders.
- Duplicating (Ctrl+D) / copy-paste of mapped shapes is not synced to source yet.
- Only one scene entry (`entry` option). Coordinates are relative to the parent frame (page-level shapes use page space).
- Structural ids are per file; if two canvas edits race with a *structural* edit made in your editor before the canvas reconciles, the canvas edit could target the renumbered element. Prop-only edits are unaffected.
- Toolbar create briefly shows the provisional tldraw shape until the JSX insert reconciles.
- Dev server only: `vite build` of a SoliDraw project is not a supported workflow yet.
- Editing a component's own source remounts that component and resets its local signals (stock **solid-refresh** / Solid HMR); there is no Fast Refresh–style hook preservation.
