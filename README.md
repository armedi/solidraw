# SoliDraw

SoliDraw is a **Vite plugin** for visually editing **SolidJS** UI code. Your `.tsx` files on disk are the single source of truth: `vite dev` renders your Solid scene onto a **tldraw** canvas (through a custom `solid-js/universal` renderer), with Figma-style panels (layers, toolbar, design inspector). Edits flow both ways:

- **canvas → code**: drag, resize, inspector fields, text edits, layer reorder, toolbar create, delete — each rewrites just the affected bytes of your source;
- **code → canvas**: save in your own editor and the canvas reconciles **in place** over Vite HMR (same shapes, selection and camera kept, no page reload).

Your project contains only Solid code. The editor UI (React + tldraw) is prebuilt inside the plugin.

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

Canvas elements: `frame` (`name x y w h rotation`), `rect` (`x y w h r rotation color fill dash`), `text` (`x y text color fontSize rotation`). Components, `For`, `Show`, signals etc. work as normal Solid code; only literal props are editable from the canvas (computed props show as locked in the inspector). See `examples/basic/src/jsx.d.ts` for the JSX typings.

## This repository

A pnpm workspace:

| Path | What |
|------|------|
| `packages/vite-plugin-solidraw/` | The plugin (`vite-plugin-solidraw`). |
| `├─ src/index.ts` | Vite plugin: serves the editor page, `/__solidraw/api/*` middleware (source edits), HMR → `server.ws` custom events, scoped Solid compile. |
| `├─ src/server/` | AST locate/patch/structure edits (`@babel/parser` + recast), structural ids, serialized atomic file store. |
| `├─ src/renderer/` | Solid universal renderer → tldraw shapes, keyed in-place reconcile. |
| `├─ src/client/` | React + tldraw editor UI (layers, toolbar, inspector, canvas↔code bridge). Prebuilt by `build.mjs` (esbuild) into `dist/client.js`. |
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
    UI[React + tldraw editor UI]
    R[Solid universal renderer]
  end
  Disk[(your src/*.tsx)]
  Disk --> Tag --> Solid --> R --> UI
  UI -->|patch / structure request| API --> Store --> Disk
  Disk -->|watcher| HMR -->|import entry?t=| R
```

**Compilation.** The plugin adds `vite-plugin-solid` with `generate: "universal"` and `moduleName: "vite-plugin-solidraw/renderer"`, scoped to your project's `.tsx/.jsx` (never `node_modules` or the plugin). The React UI is precompiled with React's JSX runtime, so React and Solid JSX never meet in one compiler. The UI and your compiled scene import the same renderer module.

**Code → canvas.** When a file in the scene's import graph changes, `handleHotUpdate`:
1. parses the new content — if it doesn't parse, sends `solidraw:scene-error` (the canvas keeps the last good state and shows a banner) and stops;
2. dedupes by content hash (duplicate watcher events, or a revert to what's shown, cause no reconcile);
3. invalidates the changed module and its importers up to the entry, sends one `solidraw:scene-changed`, and returns `[]` so Vite does not fall back to a full reload.

The client re-imports the entry (`?t=`), renders it into a fresh node tree, disposes the previous root and runs **one reconcile**: shapes are matched by key (and, for siblings renumbered by an insert/delete, by content signature), updated in place, and only new/removed nodes are created/deleted. Reconciles run as tldraw *remote* changes with history ignored, so they are never mistaken for user edits (no write-back loop) and don't enter undo. Edits to imported child component files work the same way.

**Canvas → code.** User edits go to the middleware, which edits the file through a per-file queue: the edit is built from the latest on-disk content inside the lock, the result must parse, the write is atomic (temp file + rename), and unchanged content is not written. Prop patches are **text splices of just the attribute value** (your formatting and comments survive); inserts/deletes are splices too. Inspector keystrokes are coalesced (~120 ms) into one write. The write then flows back through the HMR path above: exactly one reconcile per save.

### Element identity: no ids in your source

Earlier versions wrote a `data-solidraw-id="<uuid>"` attribute into every JSX element. That is gone. An element's id is now **structural** — its position in the file's tree of layout elements (`frame`/`rect`/`text`), e.g. `0`, `0.2`, `0.2.1` — computed by one function on the AST both by the Vite transform (which adds the id, file and location to the *compiled* module only) and by the server-side patcher (to find the element to edit). Shape keys are `file#id` (plus `~n` for repeated instances of a component).

Structural ids are stable under prop edits, formatting changes, comments and edits elsewhere in the file — i.e. everything the canvas writes except structure changes. Insert/delete/reorder renumbers the later siblings; the reconciler then re-matches unchanged siblings by content signature, so their shapes are kept too. If you need a pinned identity you can still write `data-solidraw-id="hero"` by hand; it's honored but never inserted.

## Known limitations

- Canvas edits target literal props only; computed props/children are read-only (locked).
- Layer reorder (▲/▼) is locked for siblings mixed with component elements or computed children, as before.
- Only one scene entry (`entry` option). Coordinates are relative to the parent frame.
- Structural ids are per file; if two canvas edits race with a *structural* edit made in your editor before the canvas reconciles, the canvas edit could target the renumbered element. Prop-only edits are unaffected.
- Toolbar create briefly shows a provisional tldraw shape until the JSX insert reconciles.
- Dev server only: `vite build` of a SoliDraw project is not a supported workflow yet.
