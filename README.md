# SoliDraw

SoliDraw is a desktop visual editor for **SolidJS** UI code where the **`.tsx` on disk is the single source of truth**. The preview renders Solid components onto a **tldraw** canvas through a custom Solid universal renderer; edits flow both ways (code ↔ canvas).

This repository contains the **first proof-of-concept** implementation.

## Quick start

**Requirements:** [Deno](https://deno.com/) **2.9+** (for `deno desktop`), Node/npm (for nested Vite deps in `app/` and `examples/basic/`).

```bash
# Install shell + example deps (first run)
cd app && npm install && cd ..
cd examples/basic && npm install && cd ../..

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
  subgraph shellUI [Shell Vite app]
    Monaco[Monaco editor]
    Layout[bolt.new-style layout]
    Monaco --> Layout
  end
  subgraph project [Opened Solid project]
    Vite[Vite dev server]
    Preview[preview.html + tldraw React]
    SolidApp[App.tsx universal JSX]
    Renderer[solid-tldraw-renderer]
    Vite --> Preview
    Preview --> Renderer
    Renderer --> SolidApp
  end
  Main --> shellUI
  Main --> Vite
  Layout -->|iframe| Preview
  Preview -->|postMessage patch / structure| Layout
  Layout --> Bindings
  Patch -->|write + Monaco edit| Monaco
  Structure -->|write + Monaco edit| Monaco
```

| Piece | Role |
|--------|------|
| `main.ts` | `Deno.serve` proxies the shell UI, registers `win.bind` handlers (or `/api/rpc` in browser dev), starts the project Vite server. |
| `app/` | Monaco + file tree, split/splitter, view modes, agent placeholder, dev log drawer. |
| `packages/vite-plugin-solid-source/` | Babel transform adds `data-solidraw-source="file:line:column"` on each JSX opening tag. |
| `packages/solid-tldraw-renderer/` | Solid `createRenderer` → tldraw shapes (`solidraw-rect`, `frame`, `text`); batched in `editor.run`. |
| `examples/basic/` | Demo Solid scene (`frame`, `rect`, `text`) and `preview.html` entry mounting tldraw + Solid. |
| `server/patch-jsx.ts` | Canvas → code: literal prop updates via recast. |
| `server/jsx-structure.ts` | Reorder / insert / delete / reparent JSX siblings (literal layout trees only). |

### Desktop choice: `deno desktop` (Deno 2.9+)

The owner asked for a **deno-desktop** shell. **SoliDraw uses [`deno desktop`](https://docs.deno.com/runtime/desktop/)** — Deno’s native desktop runner (WebView by default, optional CEF) with in-process `win.bind()` / `bindings.*` between the webview and Deno (no Electron-style IPC). It fits this PoC because:

- The shell is a local HTTP UI (`Deno.serve` + Vite middleware).
- Deno can spawn the project Vite server and perform AST file patches with full permissions.
- Same entry compiles to a distributable binary (`deno task desktop:compile`).

If `Deno.BrowserWindow` is unavailable (plain `deno run`), the app falls back to **HTTP RPC** at `/api/rpc` so the shell can still be tested in a browser.

## Canvas ↔ code behavior (PoC)

- **Code → canvas:** edit `App.tsx` in Monaco; Vite HMR reloads the preview; the universal renderer updates tldraw shapes.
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

All file mutations go through `server/handlers.ts` (`patchJsxProp`, structure handlers, `writeProjectFile`). A future agent should call the same bindings so Monaco, disk, Vite HMR, and the canvas stay in sync.

## Figma-style preview chrome

The preview iframe (`preview.html`) hides tldraw’s default UI (`hideUi`) and wraps the canvas in a custom **React** shell:

| Region | Role |
|--------|------|
| **Layers** (left) | Tree of Solid-mapped shapes; ▲/▼ reorder JSX siblings; lock when children are dynamic |
| **Toolbar** (top) | Select / frame / rect / text tools, zoom −/+ and fit |
| **Canvas** (center) | tldraw + Solid scene (`solidraw-rect` for rounded rects) |
| **Design** (right) | Inspector including **Radius** (`r`) |

## Known limitations (PoC)

- Monaco only (not `@codingame/monaco-vscode-api`).
- Native **folder picker** not wired; path prompt / CLI arg only.
- Elements: `frame`, `rect`, `text` only in the layout AST helpers.
- Layer **drag-and-drop** reorder in the panel is not implemented (use ▲/▼ or canvas z-order).
- Toolbar create briefly adds an orphan tldraw shape, then removes it after JSX insert + HMR (possible single-frame flicker).
- Reparenting only syncs when tldraw changes `parentId` to another mapped frame.
- No multi-file component graph; mapping is per JSX opening tag.
- `deno desktop` requires Deno 2.9+; Linux CI often runs browser dev mode only.
- tldraw runs in **React** inside the preview iframe; Solid runs via the universal renderer alongside it.

## Tests

```bash
deno test -A --no-check server/patch-jsx.test.ts server/jsx-structure.test.ts
```

## Type checking

`deno check` type-checks the **Deno graph** (`main.ts`, `server/`, `packages/vite-plugin-solid-source/`, `bindings.d.ts`). These trees are listed in the top-level `exclude` in `deno.json` because Deno cannot resolve their Vite/npm-only imports, so it must not type-check them:

| Excluded | Why |
|----------|-----|
| `SoliDraw.app/` | Generated `deno desktop` bundle (contains the vendored webview runtime). |
| `app/` | npm/Vite shell UI: `monaco-editor`, `?worker` imports, DOM lib — check with `app/tsconfig.json`. |
| `examples/basic/` | Nested npm project (React + Solid + tldraw), own `tsconfig.json`. |
| `packages/solid-tldraw-renderer/` | Browser module behind Vite aliases (`@solidraw/universal-real`, `tldraw`). |

```bash
deno check        # or: deno task check      — Deno graph
deno task check:shell                       # app/ (Monaco shell, DOM lib)
```

## Screenshots

PoC demos (PR artifacts):

- `solidraw_layer_reorder.png` — Layers ▲/▼ reorder vs Monaco sibling order
- `solidraw_create_rect.png` — Toolbar rect → new JSX node in `App.tsx`
- `solidraw_corner_radius.png` — `r` prop visible on canvas + inspector

See also `solidraw_shell_split.png` from the initial shell walkthrough.
