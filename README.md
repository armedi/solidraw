# SoliDraw

SoliDraw is a desktop visual editor for **SolidJS** UI code where the **`.tsx` on disk is the single source of truth**. The preview renders Solid components onto a **tldraw** canvas through a custom Solid universal renderer; edits flow both ways (code ↔ canvas).

This repository contains the **first proof-of-concept** implementation.

## Quick start

**Requirements:** [Deno](https://deno.com/) **2.9+** (for `deno desktop`).

```bash
# Install every workspace dependency (first run)
deno install

# Native desktop (recommended)
export PATH="$HOME/.deno/bin:$PATH"
deno task desktop
# or: deno desktop -A --hmr --node-modules-dir=none main.ts

# Dev in a browser (HTTP bindings fallback — no native window)
deno task dev
# Open http://127.0.0.1:8000/ (port from Deno.serve)
```

**Default project:** `examples/basic` (override with `deno task dev /path/to/project`).

**Open another folder:** use **Open folder…** in the toolbar and paste an absolute path. Native folder pickers are not exposed in `deno desktop` yet ([docs](https://docs.deno.com/runtime/desktop/dialogs/)); the PoC uses a path prompt.

## Workspace layout

The repo is a [Deno workspace](https://docs.deno.com/runtime/fundamentals/workspaces/): the root `deno.json` declares the members. `apps/shell/` and `apps/preview/` use a `deno.json` for their npm dependencies and tasks only. They are not packages: no name, no exports. Vite loads each one by file path. The libraries and `examples/basic/` are packages (`deno.json` or `package.json`, plus a `tsconfig.json` where TypeScript options matter). Each `packages/` library ships **both** manifests so each toolchain picks its own entry: `deno.json` (`exports: "./mod.ts"` → the TypeScript source) for Deno, and `package.json` for npm — `@solidraw/vite-plugin-solid-source` exports `index.js`, while `@solidraw/renderer` exports the built ESM bundle in `dist/` (`npm run build`). `examples/basic/` stays npm-only. Deno accepts either manifest for a member, and `nodeModulesDir: "auto"` hoists their npm dependencies into the root `node_modules`.

| Member | Package | Role |
|--------|---------|------|
| `.` | `solidraw` | `main.ts`: `Deno.serve`, desktop window, HTTP proxy. Imports `@solidraw/server`. |
| `apps/server/` | `@solidraw/server` | Bindings, project indexing, JSX patch/structure, and the shell + preview Vite processes. |
| `apps/shell/` | — | Monaco + file tree, split/splitter, view modes, agent placeholder, dev log drawer. Vite server started from `apps/server/shell-dev.ts`. |
| `apps/preview/` | — | **The preview chrome**: `preview.html`, tldraw React shell (toolbar, layers, inspector, `solidraw-rect`), canvas↔code bridge. Vite server started from `apps/server/preview-dev.ts`. |
| `packages/solid-tldraw-renderer/` | `@solidraw/renderer` | Solid `createRenderer` → tldraw shapes (`solidraw-rect`, `frame`, `text`); batched in `editor.run`. Deno entry `mod.ts` → `src/index.ts`; npm entry is the built ESM bundle `dist/index.mjs`. |
| `packages/vite-plugin-solid-source/` | `@solidraw/vite-plugin-solid-source` | Babel transform adds `data-solidraw-source="file:line:column"` on each JSX opening tag. Deno entry `mod.ts`; npm entry `index.js`. |
| `examples/basic/` | `@solidraw/example-basic` | **Canvas content only**, packaged as a normal npm project (`package.json`, `tsconfig.json`): `src/App.tsx` (the scene) and `src/jsx.d.ts` (element props). |

### What an opened project provides

SoliDraw owns everything except the canvas content, so a project folder only needs:

- **`src/App.tsx`** — default export is the scene rendered onto the canvas. It is resolved by the preview Vite server as `@solidraw/scene`. Missing file → the canvas shows a placeholder instead of failing.
- `src/jsx.d.ts` (optional but recommended) — TS props for the canvas elements (`frame`, `rect`, `text`).
- **`package.json`** — the project manifest of a normal Solid project: whatever `solid-js` version and scripts its own source needs. SoliDraw's canvas runtime comes from the workspace `solid-js`, so a project does not have to match it. `examples/basic/package.json` is the reference; a `deno.json` in an opened project is not required.

Nothing else from SoliDraw (preview HTML, panels, bridge, Vite config) lives in the project.

## Architecture

```mermaid
flowchart LR
  subgraph desktop [Deno desktop shell]
    Main[main.ts Deno.serve]
    Bindings[win.bind bindings]
    Patch[recast JSX patch]
    Structure[recast JSX structure]
    Main --> Bindings
    Bindings --> Patch
    Bindings --> Structure
  end
  subgraph shellUI [Shell Vite app: apps/shell]
    Monaco[Monaco editor]
    Layout[bolt.new-style layout]
    Monaco --> Layout
  end
  subgraph preview [Preview Vite app: apps/preview]
    Vite[Vite dev server]
    Chrome[preview.html + tldraw React]
    Renderer[solid-tldraw-renderer]
    Vite --> Chrome
    Chrome --> Renderer
  end
  Scene[Opened project src/App.tsx] -->|@solidraw/scene| Chrome
  Main --> shellUI
  Main --> preview
  Layout -->|iframe| Chrome
  Chrome -->|postMessage patch / structure| Layout
  Layout --> Bindings
  Patch -->|write + Monaco edit| Monaco
  Structure -->|write + Monaco edit| Monaco
```

| Piece | Role |
|--------|------|
| `main.ts` | `Deno.serve` proxies the shell UI, registers `win.bind` handlers (or `/api/rpc` in browser dev), starts both Vite servers. |
| `apps/shell/` | Monaco + file tree, split/splitter, view modes, agent placeholder, dev log drawer. |
| `apps/preview/` | Preview entry (`preview.html`), tldraw React chrome, `@solidraw/scene` import, canvas↔code messaging. |
| `packages/vite-plugin-solid-source/` | Injects `data-solidraw-id` (stable UUID, persisted in source) and refreshes `data-solidraw-source="file:line:column"` on each transform. |
| `packages/solid-tldraw-renderer/` | Solid universal runtime → tldraw shapes; **reconciles** by stable id (reuse shape ids, in-place `updateShape`, orphan delete) inside `editor.run`. |
| `examples/basic/` | Demo Solid scene (`frame`, `rect`, `text`) — canvas content only. |
| `apps/server/preview-dev.ts` | Vite server for the preview chrome; aliases `@solidraw/scene` to the opened project's `src/App.tsx`. |
| `apps/server/patch-jsx.ts` | Canvas → code: literal prop updates via recast. |
| `apps/server/jsx-structure.ts` | Reorder / insert / delete / reparent JSX siblings (literal layout trees only). |

### Desktop choice: `deno desktop` (Deno 2.9+)

The owner asked for a **deno-desktop** shell. **SoliDraw uses [`deno desktop`](https://docs.deno.com/runtime/desktop/)** — Deno’s native desktop runner (WebView by default, optional CEF) with in-process `win.bind()` / `bindings.*` between the webview and Deno (no Electron-style IPC). It fits this PoC because:

- The shell is a local HTTP UI (`Deno.serve` + Vite middleware).
- Deno can spawn the preview Vite server and perform AST file patches with full permissions.
- Same entry compiles to a distributable binary (`deno task desktop:compile`).

If `Deno.BrowserWindow` is unavailable (plain `deno run`), the app falls back to **HTTP RPC** at `/api/rpc` so the shell can still be tested in a browser.

## Canvas ↔ code behavior (PoC)

- **Code → canvas:** one debounced `solidraw:scene-changed` remount per edit (no fs-watcher / invalidate / triple-accept loop). Disk writes are skipped when content is unchanged.
- Edit any file in the **opened project** that belongs to the scene import graph (`src/App.tsx`, imported components, shared modules, etc.); Monaco debounced save (~450ms) or external save triggers preview Vite HMR. The `solidraw-scene-hmr` plugin resolves the scene entry from the **current project folder** (restarted when you open another folder), remounts via the scene’s `/@fs/.../src/App.tsx` URL, and ignores unrelated files under the project. The universal renderer **reconciles** by `data-solidraw-id`. Selection and camera are preserved when elements remain.
- **Stable identity:** each layout JSX node carries `data-solidraw-id` in source (auto-injected on save / AST edits). Canvas patches and structure ops resolve nodes by stable id when line/column drift. Location tags `data-solidraw-source` are refreshed on each Vite transform for editor reveal.
- **Canvas → code (props):** drag/resize a mapped shape; on pointer-up, the preview posts `solidraw:patch`; the shell calls `patchJsxProp`, writes disk, and applies an undoable Monaco full-buffer edit.
- **Canvas ↔ code (structure):** layer ▲/▼, z-order (index) changes, toolbar create/delete, and reparenting another frame post `solidraw:structure-request` → `reorderJsxSibling` / `reorderJsxChildren` / `insertJsxChild` / `deleteJsxElement` / `moveJsxToParent` with the same Monaco write path.
- **Selection → editor:** selecting a shape sends `solidraw:select`; the shell reveals the JSX line.
- **Computed / dynamic children:** non-`frame`/`rect`/`text` siblings (e.g. `<For>`) lock reorder/insert; layers show a lock icon.
- **Corner radius:** `r` on `<rect>` renders via custom `solidraw-rect` shape (SVG `rx`/`ry`) and round-trips through the inspector.

## Layout & persistence

- Left: collapsible **agent** placeholder (future chat).
- Main: **Code | Split | Preview** toolbar (⌘/Ctrl+1/2/3); hidden panes stay mounted (`visibility: hidden`).
- Resizable split; ratio + view mode + agent collapse stored under `~/.solidraw/` per project path.

## Agent-ready edit path

All file mutations go through `apps/server/handlers.ts` (`patchJsxProp`, structure handlers, `writeProjectFile`). A future agent should call the same bindings so Monaco, disk, Vite HMR, and the canvas stay in sync.

## Figma-style preview chrome

The preview iframe (`apps/preview/preview.html`) hides tldraw’s default UI (`hideUi`) and wraps the canvas in a custom **React** shell:

| Region | Role |
|--------|------|
| **Layers** (left) | Tree of Solid-mapped shapes; ▲/▼ reorder JSX siblings; lock when children are dynamic |
| **Toolbar** (top) | Select / frame / rect / text tools, zoom −/+ and fit |
| **Canvas** (center) | tldraw + Solid scene (`solidraw-rect` for rounded rects) |
| **Design** (right) | Inspector including **Radius** (`r`) |

## Known limitations (PoC)

- Monaco only (not `@codingame/monaco-vscode-api`).
- Native **folder picker** not wired; path prompt / CLI arg only.
- One scene entry per project: `src/App.tsx` (no multi-file component discovery yet).
- Elements: `frame`, `rect`, `text` only in the layout AST helpers.
- Layer **drag-and-drop** reorder in the panel is not implemented (use ▲/▼ or canvas z-order).
- Toolbar create still briefly adds a provisional tldraw shape, then removes it after JSX insert + HMR (possible single-frame flicker).
- Imported component files outside `src/App.tsx` follow Vite HMR boundaries; deep trees in separate modules rely on Solid/Vite HMR accepting the scene entry (no separate file watcher beyond Vite).
- Reparenting only syncs when tldraw changes `parentId` to another mapped frame.
- No multi-file component graph; mapping is per JSX opening tag.
- `deno desktop` requires Deno 2.9+; Linux CI often runs browser dev mode only.
- tldraw runs in **React** inside the preview iframe; Solid runs via the universal renderer alongside it.

## Tests

```bash
deno test -A --no-check \
  apps/server/patch-jsx.test.ts \
  apps/server/jsx-structure.test.ts \
  apps/server/jsx-locator.test.ts \
  apps/server/ensure-stable-ids.test.ts \
  apps/server/reconcile.test.ts
```

End-to-end code→canvas (requires Chromium for Playwright: `npx playwright install chromium` once). Uses a **temp project folder** (not `examples/basic`): edits to `App.tsx`, an imported child component, and asserts unrelated files do not remount.

```bash
SOLIDRAW_E2E=1 deno task test:e2e
```

Optional reconcile plan benchmark (300 rects, reuse vs create counts):

```bash
SOLIDRAW_BENCH=1 deno test -A --no-check apps/server/reconcile-bench.test.ts
# Example: [bench] 300 rects: plan 0.26ms, creates=0, reuse=301
```

**Before/after (reconcile plan, 301 mapped nodes):** prior PoC deleted all `shape:solidraw-*` ids on every HMR and recreated shapes (301 creates + 301 deletes per edit). With stable-id reconciliation, a prop-only scene update yields **0 creates / 0 deletes** and **301 in-place updates** (planning ~0.3ms in-process; full tldraw `updateShape` cost depends on scene size and dev machine).

## Type checking

Every workspace member is type-checkable. One command runs all of them:

```bash
deno task check   # deno graph + apps/shell + apps/preview + examples/basic
```

| Member | Checked by |
|--------|-----------|
| `.` (root), `apps/server/`, `packages/vite-plugin-solid-source/`, `packages/solid-tldraw-renderer/` | `deno check` (Deno graph) |
| `apps/shell/` | `tsc` via `apps/shell/tsconfig.json` |
| `apps/preview/` | `tsc` via `apps/preview/tsconfig.json` |
| `examples/basic/` | `tsc` via `examples/basic/tsconfig.json` |

Each member also owns a `check` task (`deno.json` for the workspace members, `package.json` for `examples/basic/`), so it can be verified in isolation:

```bash
deno task --cwd apps/server check
deno task --cwd apps/shell check
deno task --cwd examples/basic check
deno task --cwd apps/preview check
deno task --cwd packages/solid-tldraw-renderer check
deno task --cwd packages/vite-plugin-solid-source check
```

`@solidraw/renderer` is the only member with a build step: `npm run build` in `packages/solid-tldraw-renderer/` runs tsdown and emits the ESM-only npm entry (`dist/index.mjs` + `dist/index.d.mts`) from `src/index.ts`. Deno never needs that output — its `deno.json` resolves `mod.ts` → `src/index.ts` directly — and `dist/` is excluded from the Deno graph.

Why two tools:

- **`deno check`** covers the Deno graph — `main.ts`, `apps/server/`, `packages/vite-plugin-solid-source/`, `packages/solid-tldraw-renderer/`, `bindings.d.ts`. Their imports are npm/JSR specifiers Deno resolves on its own, so the Deno type checker owns them.
- **`tsc`** covers the Vite/browser members. `apps/shell/` and `apps/preview/` need it for what Deno cannot resolve (`?worker`, `.css`, `import.meta.hot`, the `@solidraw/scene` and `@solidraw/renderer` aliases); `examples/basic/` needs it because its Solid JSX options (`jsxImportSource: "solid-js"`) live in its own project `tsconfig.json`, which the workspace `deno.json` compiler options would otherwise override. Each `tsconfig.json` mirrors the aliases it needs in `paths`; `vite/client` supplies the ambient module declarations for the app members, and `skipLibCheck` keeps third-party `.d.ts` noise (e.g. Vite's Node `Buffer` references) from masking our own errors.
- **`SoliDraw.app/`** stays in the top-level `exclude`: it is the generated `deno desktop` bundle, not source. `apps/shell/`, `apps/preview/` and `examples/basic/` are excluded from `deno check` only — `tsc` owns them.

## Screenshots

PoC demos (PR artifacts):

- `solidraw_layer_reorder.png` — Layers ▲/▼ reorder vs Monaco sibling order
- `solidraw_create_rect.png` — Toolbar rect → new JSX node in `src/App.tsx`
- `solidraw_corner_radius.png` — `r` prop visible on canvas + inspector

See also `solidraw_shell_split.png` from the initial shell walkthrough.
