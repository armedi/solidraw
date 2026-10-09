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
# or: deno desktop -A --hmr main.ts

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
    Main --> Bindings
    Bindings --> Patch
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
  Preview -->|postMessage patch| Layout
  Layout --> Bindings
  Patch -->|write + Monaco edit| Monaco
```

| Piece | Role |
|--------|------|
| `main.ts` | `Deno.serve` proxies the shell UI, registers `win.bind` handlers (or `/api/rpc` in browser dev), starts the project Vite server. |
| `app/` | Monaco + file tree, split/splitter, view modes, agent placeholder, dev log drawer. |
| `packages/vite-plugin-solid-source/` | Babel transform adds `data-solidraw-source="file:line:column"` on each JSX opening tag. |
| `packages/solid-tldraw-renderer/` | Solid `createRenderer` → tldraw `createShape` / `updateShape` / `deleteShapes` (batched in `editor.run`); aliased as `solid-js/universal` for compiled JSX. |
| `examples/basic/` | Demo Solid scene (`frame`, `rect`, `text`) and `preview.html` entry mounting tldraw + Solid. |
| `server/patch-jsx.ts` | Canvas → code: recast + Babel TSX, updates literal props only; computed expressions stay locked. |

### Desktop choice: `deno desktop` (Deno 2.9+)

The owner asked for a **deno-desktop** shell. **SoliDraw uses [`deno desktop`](https://docs.deno.com/runtime/desktop/)** — Deno’s native desktop runner (WebView by default, optional CEF) with in-process `win.bind()` / `bindings.*` between the webview and Deno (no Electron-style IPC). It fits this PoC because:

- The shell is a local HTTP UI (`Deno.serve` + Vite middleware).
- Deno can spawn the project Vite server and perform AST file patches with full permissions.
- Same entry compiles to a distributable binary (`deno task desktop:compile`).

If `Deno.BrowserWindow` is unavailable (plain `deno run`), the app falls back to **HTTP RPC** at `/api/rpc` so the shell can still be tested in a browser.

## Canvas ↔ code behavior (PoC)

- **Code → canvas:** edit `App.tsx` in Monaco; Vite HMR reloads the preview; the universal renderer updates tldraw shapes.
- **Canvas → code:** drag/resize a mapped shape; on pointer-up, the preview posts `solidraw:patch` with source location + `x/y/w/h`; the shell calls `patchJsxProp`, writes disk, and applies a Monaco `pushEditOperations` edit (undoable).
- **Selection → editor:** selecting a shape sends `solidraw:select`; the shell reveals the JSX line (bonus).
- **Computed props:** patching `x={a + 1}` returns `locked`; the shell shows a toast.

## Layout & persistence

- Left: collapsible **agent** placeholder (future chat).
- Main: **Code | Split | Preview** toolbar (⌘/Ctrl+1/2/3); hidden panes stay mounted (`visibility: hidden`).
- Resizable split; ratio + view mode + agent collapse stored under `~/.solidraw/` per project path.

## Agent-ready edit path

All file mutations go through `server/handlers.ts` → `patchJsxProp` / `writeProjectFile`. A future agent should call the same bindings (or handlers) so Monaco, disk, Vite HMR, and the canvas stay in sync.

## Figma-style preview chrome

The preview iframe (`preview.html`) hides tldraw’s default UI (`hideUi`) and wraps the canvas in a custom **React** shell:

| Region | Role |
|--------|------|
| **Layers** (left) | Tree of Solid-mapped shapes (frames → children), select, hover hint, collapse |
| **Toolbar** (top) | Select / frame / rect / text tools, zoom −/+ and fit, zoom % |
| **Canvas** (center) | tldraw renderer (Solid scene) |
| **Design** (right) | Inspector: X/Y/W/H, rotation, fill/stroke, text, frame name; scrub labels on numeric fields |

All inspector edits and canvas drags go through the same **`solidraw:patch` → `patchJsxProp`** path as before. Computed JSX props show as **locked** (click label to reveal source in Monaco). Inline canvas text editing syncs to the `text="..."` attribute when editing finishes.

**Note:** Layer **reorder** does not rewrite JSX sibling order yet. Corner **`r`** is stored in source but not drawn on tldraw geo rects. New shapes from toolbar tools are not inserted into source (tools switch tldraw mode only).

## Known limitations (PoC)

- Monaco only (not `@codingame/monaco-vscode-api`) — file tree, tabs-lite via open files, TS from Monaco.
- Native **folder picker** not wired; path prompt / CLI arg only.
- Elements: `frame`, `rect`, `text` only; no rich tldraw styling props in code yet.
- Layer reorder in the panel does not update JSX order.
- Toolbar create tools do not insert new JSX nodes.
- No multi-file component graph; mapping is per JSX opening tag.
- `deno desktop` requires Deno 2.9+; Linux CI often runs browser dev mode only.
- tldraw runs in **React** inside the preview iframe; Solid runs via the universal renderer alongside it (expected).

## Tests

```bash
deno test -A --no-check server/patch-jsx.test.ts
```

## Screenshots

See PR artifacts (`solidraw_shell_split.png`, demo video if captured).
