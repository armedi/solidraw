<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg" />
    <img alt="SoliDraw" src="assets/logo-light.svg" height="44" />
  </picture>
</h1>

SoliDraw is an editor for **SolidJS** UI code. Your `.tsx` files on disk are the single source of truth. `npx solidraw open` renders your Solid scene onto a **tldraw** (5.6.2) canvas (through a custom `@solidjs/universal` renderer), using **tldraw's own default UI** (toolbar, style panel, menus, shortcuts). Edits flow both ways:

- **canvas → code**: move, resize, rotate, style panel, text editing, z-order, toolbar creation, grouping, arrow bindings, duplicate/paste (new elements), delete;
- **code → canvas**: save in your editor and the canvas reconciles **in place** over Vite HMR (same shapes, selection and camera kept).

## JSX tags (native tldraw shapes)

Convenience geo tags map to tldraw `geo` with a fixed `geo` kind; use `<geo geo="…">` for any kind. `<rect>` is native **geo** (`geo="rectangle"`). Props are derived from `@tldraw/tlschema`, so only native fields are accepted: there is no corner-radius `r`, and aliases such as `width`/`height`/`fontSize`/`startHead`/`endHead`/`label`/`stroke`/`text` do not exist.

| Tag | Maps to | Main props (literal-only from canvas) |
|-----|---------|----------------------------------------|
| `rect`, `ellipse`, `triangle`, `diamond`, `star`, … | `geo` | `x y w h rotation opacity color labelColor fill dash size font align verticalAlign growY scale flipX flipY url richText` + label children |
| `geo` | `geo` | above + **`geo`** kind |
| `text` | `text` | `x y w autoSize scale color size font textAlign richText rotation opacity` + label children |
| `note` | `note` | `x y scale color labelColor size font align verticalAlign growY url richText fontSizeAdjustment textLastEditedBy rotation opacity` + label children |
| `arrow` | `arrow` | `x y start end` (point, **ref**, or `{ to: ref, …binding props }`), `bend kind color fill dash size font labelColor richText arrowheadStart arrowheadEnd labelPosition elbowMidPoint scale rotation opacity` + label children |
| `line` | `line` | `x y points color dash size spline scale rotation opacity` |
| `draw` | `draw` | `x y segments color fill dash size scale scaleX scaleY isComplete isClosed isPen rotation opacity` |
| `highlight` | `highlight` | `x y segments color size scale scaleX scaleY isComplete isPen rotation opacity` |
| `frame` | `frame` | `name x y w h rotation opacity color` + children |
| `group` | `group` | `x y rotation opacity` + children |
| `image` | `image` | `x y w h src url assetId altText playing crop flipX flipY rotation opacity` |
| `video` | `video` | `x y w h src url assetId altText playing autoplay time rotation opacity` |
| `bookmark` | `bookmark` | `x y w h url assetId rotation opacity` |
| `embed` | `embed` | `x y w h url rotation opacity` |
| `mermaid` | one Pele SVG diagram object | `x y rotation opacity isLocked css`, source as children, `code`, or `source`; non-resizable |
| `table` (+ `thead` `tbody` `tr` `th` `td`) | one table object | `x y w rotation opacity isLocked color labelColor fill dash font size`; cell text as children; **no `h`**; `colSpan` on `th`/`td` |

Shared on all tags: `x`, `y`, `rotation` (full precision degrees in source), `opacity`, `isLocked`, optional `meta` (JSON primitives merged into shape meta, never overwriting SoliDraw keys), and Solid-style pointer handlers (below).

`note` also exposes tldraw's `fontSizeAdjustment` and `textLastEditedBy`; the editor recomputes them on note text edits, so treat them as machine-managed values rather than layout inputs.

### Element ids

`id` is a **public, page-local** name for an element, used by `solidraw export --element` to select what to export:

```tsx
<frame id="hero" w={640} h={480}>…</frame>
```

The **runtime value** of `id` is used, so computed values and ids forwarded through a component (`<Card id="a" />` → `<frame id={props.id}>`) both work. It must be a non-empty string; anything else (missing, empty, non-string) means "no public id". Ids must be unique within a page when one is selected. The literal `id="*"` is reserved by the exporter's wildcard and cannot be selected on its own.

`id` does not change the element's **canvas identity** (`data-solidraw-id` / `meta.solidrawKey` stay structural), never becomes a tldraw shape prop, and is never written back by canvas edits — move, resize and style edits leave it untouched.

### Tables

A `<table>` is **one** shape, like `<mermaid>`, so a move, rotate, resize, delete or style change acts on the whole grid. Rows are `<tr>` children of the table, either bare or inside an optional `<thead>`/`<tbody>`; cells are `<th>` / `<td>` and take only `colSpan`.

```tsx
<table x={40} y={40} w={420} color="blue" labelColor="black" fill="none" font="sans" size="s">
  <thead><tr><th>Endpoint</th><th colSpan={2}>Latency</th></tr></thead>
  <tbody>
    <tr><td>Auth</td><td><text textAlign="end" color="green">12ms</text></td><td>OK</td></tr>
    <tr><td><b>Search</b></td><td><text textAlign="end">30ms</text></td><td>Slow</td></tr>
  </tbody>
</table>
```

- **Cell text is rich text.** Write it bare (`<td>Auth</td>`, `<td><b>OK</b></td>`) or explicit (`<td><text textAlign="end" color="green">12ms</text></td>`). Bare cells use the table's `labelColor` / `font` / `size`; an explicit `<text>` overrides them for that cell. Alignment is always `"start" | "middle" | "end"`.
- **Height is automatic.** There is no `h`: the table grows to fit its wrapped rows.
- **Width.** Omit `w` and columns size to their content, capped at a soft wrap width. Set `w` (or drag the side handles on canvas) and columns share that width in proportion to their content, wrapping text; the height grows to match.
- **Borders and headers.** Full outer and inner grid borders use `color`; `<th>` cells (and cells in `<thead>`) are bold with a subtle tint of `color`, in light and dark mode.
- **Editing cells.** Double-click any literal cell to edit it with tldraw's own text editor. A plain edit rewrites the cell's JSX children; adding formatting upgrades the cell to `<text richText={…} />`. An explicit `<text>` cell keeps its element: plain edits write its children, formatted edits write `richText={…}` and clear the children. A cell produced by code (`<td>{row.name}</td>`, `<For>`) is read-only on the canvas: the edit is refused and the canvas restores, while the table itself stays movable and stylable if its own props are literal.
- **No `rowSpan`, no per-cell `align` / `color` props, no `h`.** Use `<text>` for cell-level styling.

### Shape events

Every shape tag accepts Solid-style handlers. `onClick`, `onclick`, and `on:click` are the same event; if more than one is set, they all run, in that order. `onClick={[fn, data]}` calls `fn(data, event)` (Solid's array form). The same three spellings exist for each event below.

| Handler | When |
|---------|------|
| `onPointerDown` / `Up` / `Move` | Pointer over the topmost hit shape |
| `onPointerEnter` / `onPointerLeave` | Pointer enters or leaves that shape. **Do not bubble** |
| `onPointerOver` / `onPointerOut` | Same transition, **bubbling** (a parent also hears a child transition) |
| `onClick` / `onDblClick` | Press and release on the same shape without a translate. A double-click also fires `click` |
| `onContextMenu` | Right-click |
| `onPointerCancel` | The pointer is cancelled |
| `onDragStart` / `onDrag` / `onDragEnd` | Select-tool **shape translation** (tldraw `select.translating`), not HTML5 drag-and-drop. Fired on the shape that was grabbed, then bubbled. A drag does not also fire `click` |

The hit shape is the topmost shape whose geometry contains the page point, including the interior of hollow shapes and the empty interior of a frame. tldraw does not hit-test groups; a group's handlers run only by bubbling from a child. Events then bubble through ancestor shapes (frames, groups, anything else that parents the target), the same direction as DOM bubbling.

`<mermaid>` is one diagram object. Handlers on that tag run for clicks, hover, and drags anywhere inside its bounds, including blank space. Both `shapeId` / `shapeKey` and `targetShapeId` / `targetShapeKey` identify that same diagram. The SVG is inert: links, labels, and images do not intercept canvas gestures or keyboard focus.

The handler receives a `SolidrawPointerEvent` (`import type` from `solidraw/jsx`):

| Field | Meaning |
|-------|---------|
| `x`, `y` | Pointer in **page** coordinates |
| `clientX`, `clientY` | Screen coordinates |
| `shapeId`, `shapeKey` | Shape whose handler is running (`shapeKey` is `file#structuralId`). These change as the event bubbles |
| `currentShapeId` | Same as `shapeId` |
| `targetShapeId`, `targetShapeKey` | Topmost hit shape (stable for the whole bubble) |
| `altKey`, `ctrlKey`, `metaKey`, `shiftKey`, `button`, `buttons`, `pointerId` | From the native event. `ctrl` and `meta` stay separate |
| `detail` | `2` on the second click of a double-click, otherwise `1` |
| `relatedShapeId`, `relatedShapeKey` | The other shape for enter/leave/over/out |
| `nativeEvent` | The browser event, or `null` |
| `preventDefault()` | Suppress the tldraw action for this event |
| `stopPropagation()` | Stop ancestor handlers. Does **not** change tldraw |

`preventDefault()` on `pointerdown` stops the native event before tldraw, so the shape is not selected and a drag or resize does not start. `preventDefault()` on `click` or `pointerup` cancels the in-progress select-tool gesture and restores the selection from before the press (so a click can opt out of selection without leaving the tool stuck). The context menu is suppressed when `contextmenu` or a right-button `pointerdown` calls `preventDefault()`. Without `preventDefault`, selection, dragging, resizing, and the context menu keep working.

Handlers are not shape props. Canvas edits never write, rewrite, or delete them, and a shape with handlers stays editable. They are read from the live Solid node, so saving the component rebinds them (stock Solid refresh: signals **in that file** reset; the new function is what runs). Updating a signal from a handler updates the canvas in place and keeps the shape id.

`onDrag*` reports the pointer in page space. Put a live label on a **different** shape if you update it during the drag; the dragged shape's own `x` / `y` still belong to the gesture until pointer-up write-back.

See `examples/basic/pages/events.tsx` and `examples/basic/components/Events.tsx`.

### Arrow `ref` bindings

Declare refs on target shapes, then point arrows at them:

```tsx
let a;
let b;
<rect ref={a} x={40} y={40} w={80} h={60} />
<rect ref={b} x={200} y={40} w={80} h={60} />
<arrow start={a} end={b} />
```

Code → canvas creates tldraw arrow **bindings**. A terminal can also carry tldraw's binding props verbatim:

```tsx
<arrow start={{ to: a, normalizedAnchor: { x: 0.75, y: 0.5 }, isPrecise: true }} end={b} />
```

Canvas → code preserves `normalizedAnchor`, `isExact`, `isPrecise` and `snap`: rebinding writes `start={refName}` when all four are defaults and `start={{ to: refName, … }}` otherwise; if the target had no ref, SoliDraw adds `let refName;` and `ref={refName}` on that element. Unbinding writes a `{x,y}` point literal.

### Mermaid

`<mermaid>` renders Mermaid syntax locally with [Pele](https://pele.run) as **one source-backed diagram object**, displaying Pele's SVG. Pele ships with the editor; your project still only needs `solid-js`. Use text children, `code`, or `source`:

```tsx
<mermaid x={80} y={80}>{`flowchart LR
  A[Start] --> B{Decide}
  B -->|yes| C((Done))`}</mermaid>
```

`x` and `y` place the diagram. Optional `rotation`, `opacity`, and `isLocked` work like other tags. Diagrams are **not resizable**: their world-space size is Pele's natural size, independent of canvas zoom and browser width. Labels are measured and displayed with tldraw's loaded sans font (including bold/italic).

**Canvas → code.** Moving, rotating, or changing opacity writes only `x`, `y`, `rotation`, and `opacity` onto the tag. Deleting the object removes the tag. Duplicate/copy-paste creates a new `<mermaid code="…">` with the same source and `css`. Edit the diagram text in the file to hot-update the picture while keeping its shape id.

**Convert to editable shapes.** Select exactly one diagram and use **Convert to editable shapes** in its context menu, in the on-canvas control above the selection, or in the main menu. SoliDraw freezes the picture you are looking at and replaces the `<mermaid>` tag in that page's source with ordinary native shape JSX inside a `<group>`. It shows the converter's report and asks for confirmation first. The tag is replaced in place: no hidden Mermaid source and no "converted" mode or marker. There is no reverse action; the only way back to Mermaid editing is Undo (see **Undo and Redo** below — a T4b placeholder in this build). A diagram with `isLocked` cannot be selected, so the action is not offered for it.

After conversion the group is normal project content:

- Position (`x`, `y`), `rotation`, `opacity`, stacking order, grouping, and every retained attribute — handlers, `ref`, and other attributes — are carried over verbatim on the `<group>`. Handlers bubble from the group's children. `css` is the exception: its styles are baked into the generated shapes, so the property itself is dropped.
- The emitted shapes cover the displayed Pele layout: node and label positions, edge routes, arrowheads, and paint order are frozen from what was on screen. Conversion never re-renders through Mermaid.js or runs another layout.
- The result is approximate in these ways (the dialog lists the ones that apply, with counts): colours and line widths are close but not exact; rounded corners become square; gradients become a solid colour; tldraw draws a thin outline around text; labels with several colours may use one colour; transparency, split fills and outlines, smoothed fills, clipped or masked areas, filters, links, skewed ellipses and rectangles, separate edge labels, and arrowhead sizes may differ; embedded images and unsupported elements are left out.
- **Connectors are not attached to nodes.** Moving a node does not move an arrow; the frozen route stays until edited. Drag an arrow end onto a shape to bind it and hand routing to tldraw.
- **Handlers change geometry.** A handler that was on `<mermaid>` now runs when a child is clicked and bubbles to the `<group>`. Empty space inside the old diagram's padded picture bounds no longer hits the handler. The group's selection box is the union of its shapes, not the padded diagram box.

Conversion is blocked, with an explanation, when the source cannot be replaced safely: computed/dynamic source, spread props, a tag inside a reusable component or callback, a loop or conditional that may render more than one instance, a page imported or used elsewhere, a render-error diagram, a result with fewer than two shapes, or a page at its shape limit. These cases protect other instances and keep the original intact. Cancel, Escape, a rejected save, or a failed request leave the source and canvas unchanged; a lost response is resolved through the server's conversion status before the canvas is touched.

**Undo and Redo.** *Placeholder for T4b: conversion undo/redo across the file and canvas is not implemented in this build. Until it lands, conversion is one-way — there is no reverse action. This paragraph will document the single undoable conversion operation once T4b adds it.*

**Custom CSS.** Pass `css` to style one diagram. The CSS is wrapped in `@scope ([data-mermaid-shape-id="…"])`, so every rule applies only inside that diagram, never to tldraw's UI or another `<mermaid>`. `:scope` targets the picture wrapper and `.pele` targets Pele's SVG root; both can override `--pele-*` variables without `!important`. The same CSS is used on the canvas, in SVG/PNG/clipboard export, and when converting to editable shapes.

```tsx
<mermaid
  x={80}
  y={80}
  css={`
    :scope { --pele-accent: #e03131; }
    .pele-node[data-id="api"] rect { fill: var(--pele-accent); }
    .pele-edge path { stroke: #1971c2; }
  `}
>{`flowchart LR
  api[API] --> db[(Database)]`}</mermaid>
```

Three edge cases:

1. **Paint-only.** Pele measures text before CSS runs. Changing `font-size`, `font-family`, or `letter-spacing` can make labels overflow their boxes; the layout itself does not reflow.
2. **Inline SVG styles win.** Mermaid inline `style` / `classDef` output uses style attributes on SVG elements. Override those declarations with `!important` from `css`.
3. **Effects are not baked.** CSS outside SVG presentation attributes, such as `filter` or `box-shadow`, appears on canvas but is not baked into SVG export.

Document-global at-rules (`@keyframes`, `@property`, `@font-face`, and similar) cannot be scoped, so they are ignored inside `css`; define them in project-level CSS instead. `@import` is likewise ignored by the browser inside `@scope`.

**Theme and export.** Pele's `--pele-*` variables follow tldraw light/dark mode and colour palette without re-layout. Colours explicitly set in diagram source stay fixed. SVG/PNG exports resolve colours for the export theme and embed the sans faces. SoliDraw currently has only the dev-server rendering path; there is no separate production/static renderer.

**Compatibility.** [Pele uses its own layout and look](https://pele.run/compatibility), not Mermaid.js's positions, spacing, or themes. Labels are SVG text, not arbitrary HTML. ZenUML and external plugins are unsupported; JavaScript `click` callbacks are ignored, and configuration support varies by diagram type. SoliDraw disables URL links and does not supply icon or math resolvers. Pele's default http/https and relative images remain enabled: these diagrams are user project source, which already runs code in the editor page. Images may make network requests. Gantt's reference clock is fixed for an editor session.

**Errors.** Empty or invalid source shows an error message as plain text at the diagram's position. It keeps the previous size (or a default size), remains movable/deletable, and recovers when the source is fixed. Other diagrams keep rendering.

### Assets

`image` / `video` use `src` (or `url`). Pasted or dropped files can be saved under `public/assets/` via the dev API (`saveAsset`).

## Use it

The only runtime dependency your project needs is `solid-js`. The `solidraw` CLI bundles Vite, the Solid compiler, React, and tldraw, and starts a dev server with `root` set to your project. You do not add a `vite.config`, and you never declare or configure Vite, `@solidjs/vite-plugin`, `vite-plugin-solidraw`, React, or tldraw in the project. `solidraw` itself is only ever a devDependency: `npm create solidraw@latest` adds it, and you can add it to an existing project to get local CLI scripts or [types](#types).

```bash
npm install solid-js
npx solidraw open
```

`solidraw open` opens the editor in a browser. It uses the directory you pass, or `./.solidraw` if that directory exists, or the current directory. Pass `.` to select the current directory explicitly, and `--no-open` to start the server only:

```bash
npx solidraw open path/to/project
npx solidraw open path/to/project --no-open
npx solidraw open path/to/project --page architecture
```

`solidraw export` renders pages or elements to image files without opening an editor window; see [Export](#export). `npm create solidraw@latest` scaffolds a new project; see [Create a project](#create-a-project). `solidraw upgrade [dir]` moves an existing project to the latest `solidraw` and syncs its `solid-js` range; `solidraw skill` prints a self-contained manual for agents; see [Agent skill](#agent-skill).

### Global scratchpad

When there is no local project, or the user asks for a scratchpad or throwaway diagram, use the one persistent project at `~/.solidraw/scratchpad`. It is a normal SoliDraw project, so its pages live at `~/.solidraw/scratchpad/pages/<slug>.tsx`.

```bash
npm create solidraw@latest -- --scratch --no-interactive --no-immediate
(cd ~/.solidraw/scratchpad && npm install)
npx solidraw open --scratch --page <slug>
npx solidraw export --scratch --page <slug>
```

`--scratch` is explicit on `open`, `export`, and `upgrade`; the CLI never falls back to it when no project exists. It cannot be combined with a `[dir]`. If `~/.solidraw/scratchpad/package.json` does not exist, the command fails and asks you to run the scaffold command above; nothing is created implicitly. To wipe the scratchpad (including `node_modules`), pass `--scratch --overwrite` to `create-solidraw`.

### Flags

| Flag | Meaning |
|------|---------|
| `[dir]` | Project directory (default: `./.solidraw` if it is a directory, otherwise `.`) |
| `-p, --port <port>` | Port (default `5173`). When you pass a port, SoliDraw binds that port only and exits if it is taken. |
| `--host [host]` | Bind address. `--host` with no value listens on all interfaces, same as Vite. |
| `--page <selector>` | Page slug, display name, or zero-based index to show first |
| `--scratch` | Use the global scratchpad at `~/.solidraw/scratchpad`; cannot be combined with `[dir]` |
| `--open` / `--no-open` | Open the editor in a browser (default) / start the server only |
| `-h, --help` | Help |
| `-v, --version` | Print the CLI version (`-V` is also accepted) |

The CLI uses [Commander](https://github.com/tj/commander.js) for parsing, help, error formatting, and exit codes. It accepts `-v, --version` (and the `-V` alias) and `-h, --help` on the root command and every subcommand. A bare `solidraw` prints help to stderr and exits `1`. `open` is an explicit command; `solidraw path/to/project` is not supported.

`solidraw --help`, `solidraw open --help`, and `solidraw export --help` also point agents at `npx solidraw skill`; see [Agent skill](#agent-skill).

On startup the CLI prints the local URL the same way Vite does:

```text
  ➜  Local:   http://localhost:5173/
  solid-js  /path/to/project/node_modules/solid-js
```

The `solid-js` line is the package the editor and your components share. If that project has no `solid-js`, the CLI stops and tells you to install it.

### Create a project

`npm create solidraw@latest [dir]` runs the separate `create-solidraw` initializer, which scaffolds a starter from a template bundled inside that package. Nothing is downloaded except your dependencies at install time.

```bash
npm create solidraw@latest                                 # asks for a directory (default: .solidraw)
npm create solidraw@latest my-drawing -- --no-immediate    # scaffold, then print the next steps
npm create solidraw@latest my-drawing -- --immediate       # scaffold, install, and start the editor
npm create solidraw@latest . -- --overwrite --no-interactive  # scaffold into the current directory, clearing it
npm create solidraw@latest -- --scratch --no-interactive --no-immediate  # initialize ~/.solidraw/scratchpad
```

npm treats everything after `--` as arguments to the initializer; without it `npm` swallows the flags. `pnpm create solidraw my-drawing --immediate` and `npx create-solidraw@latest my-drawing --immediate` need no separator.

`dir` defaults to `.solidraw`; interactive runs ask `Project directory:` with that default. `.` scaffolds into the current directory.

```text
my-drawing/
  package.json          # scripts: dev, export, typecheck
  tsconfig.json         # typecheck config (see Types)
  solidraw-env.d.ts     # /// <reference types="solidraw/jsx" />
  .gitignore            # node_modules
  pages/
    index.tsx           # "Page 1": an 800×600 frame with a "Hello SoliDraw" text, plus a @solidraw-page-id
```

The three scripts are `dev` (`solidraw open`), `export` (`solidraw export`), and `typecheck` (`tsc --noEmit`). `dependencies` is `solid-js`; `devDependencies` is `solidraw` at the CLI's own version, plus `typescript`.

| Flag | Meaning |
|------|---------|
| `[dir]` | Target directory (default `.solidraw`) |
| `--scratch` | Scaffold the global scratchpad at `~/.solidraw/scratchpad` (package name `solidraw-scratchpad`); cannot be combined with `[dir]` |
| `--overwrite` / `--no-overwrite` | Directory not empty: remove its files (`.git` is kept) / exit with an error. With neither, prompts; a non-interactive run exits with an error that says to pass `--overwrite` |
| `--immediate` / `--no-immediate` | Install dependencies and start `dev` right after scaffolding / only print the next steps (`cd <dir>`, install, dev). With neither, prompts (default No) or prints the next steps |
| `-i, --interactive` / `--no-interactive` | Force prompts on / off (default: interactive when stdin is a TTY and `CI` is unset) |
| `-h, --help` | Help for `create-solidraw` |
| `-v, --version` | Print the `create-solidraw` version (`-V` is also accepted) |

When the directory is not empty, the overwrite prompt offers Cancel operation / Remove existing files and continue / Ignore files and continue; a directory containing only `.git` counts as empty. The install prompt is `Install with <pm> and start now?`. With two opposite flags, the last one wins.

The `.solidraw` directory uses the private package name `solidraw-canvas`. For other directories, the package name comes from the directory name. If that is not a valid npm package name, an interactive run asks `Package name:` with a cleaned-up suggestion; a non-interactive run uses the cleaned-up name (`My Drawing` → `my-drawing`).

The package manager is the one that launched the CLI, from `npm_config_user_agent` (npm, pnpm, yarn, bun, deno, …), default npm. Commands are formatted per manager: `npm run dev`, `pnpm dev`, `yarn dev`, `bun dev`, `deno task dev`.

### Upgrade

```bash
npx solidraw upgrade [dir]
npx solidraw upgrade --scratch
```

`solidraw upgrade` asks the registry (`npm view`) for the latest `solidraw` release and its `solid-js` peer range. It writes `solidraw` at `^<latest>` and, when they differ, the peer range as the project's `solid-js` range into `package.json`, keeping the dependency section each already uses, then resolves both in one install with the project's package manager (a lockfile wins over `packageManager`, then the invoking user agent, then npm). That install may update the lockfile even under CI (`pnpm install --no-frozen-lockfile`; Yarn with immutable installs off). If it fails, `package.json` and the lockfile are restored. It never edits `typescript`, `tsconfig.json`, `solidraw-env.d.ts`, or user pages. `--scratch` targets `~/.solidraw/scratchpad` and fails the same way `open --scratch` does until that scratchpad is initialized. Nothing upgrades automatically: `open` and `export` never run it.

### Project layout

```text
my-app/
  package.json          # "dependencies": { "solid-js": "^2.0.3" }
  pages/
    _meta.ts            # optional page order (type-only import)
    index.tsx           # one tldraw page
    about.tsx
    nested/index.tsx    # page slug "nested"
  components/           # shared components imported by pages
    Badge.tsx
  public/               # static files; pasted images land in public/assets/
```

| On disk | Role |
|---------|------|
| `pages/<slug>.tsx` or `pages/<slug>/index.tsx` | One tldraw page |
| `pages/_meta.ts` | Optional order of page slugs |
| `components/` | Shared components. Any other folder outside `pages/` works the same way |
| anything else | Normal modules. There is no `src/` directory and no `vite.config` |

`examples/basic` is a reference project: its `package.json` lists `solid-js` and, inside this monorepo, the `solidraw` CLI as a devDependency so `pnpm dev` is `solidraw open`.

### Types

Running the editor does not import the `solidraw` package. Add it as a **devDependency** when you want TypeScript to understand SoliDraw tags and `PagesMeta`, or want local `solidraw` scripts:

```bash
npm install -D solidraw
```

```ts
// solidraw-env.d.ts
/// <reference types="solidraw/jsx" />
```

```json
{
  "compilerOptions": {
    "jsx": "preserve",
    "jsxImportSource": "solidraw",
    "strict": true,
    "types": []
  },
  "include": ["components", "pages", "solidraw-env.d.ts"]
}
```

```ts
import type { PagesMeta } from "solidraw";

export default {
  order: ["index", "about"],
} satisfies PagesMeta;
```

Every native tag's props are derived from `@tldraw/tlschema` (`Partial<TL*ShapeProps>` with structural fields implicit), so the compiler accepts exactly what the canvas stores — no aliases and no extra SoliDraw-only props. `@tldraw/tlschema` is a dependency of `solidraw`, so it resolves from its own install.

`solidraw/jsx` is the intrinsic-element map (`rect`, `text`, `frame`, …), copied from the plugin package so app code never names `vite-plugin-solidraw`. With `"jsxImportSource": "solidraw"`, TypeScript resolves the same file through `solidraw/jsx-runtime`; the triple-slash reference stays for the event types (`SolidrawPointerEvent`). `PagesMeta` is a type-only export: `dist/index.js` does not import Vite, and `import type` is erased. The editor process never loads this package.

`compilerOptions.types` can list `"solidraw/jsx"` instead of the triple-slash reference. That option is an allowlist, so naming it turns off every other automatic `@types` package. The reference does not, which is why `examples/basic` uses `solidraw-env.d.ts` and leaves `"types": []` in place.

This is a devDependency rather than types shipped from `solid-js` because the tags belong to SoliDraw. A project that only runs `npx solidraw open` stays limited to `solid-js`; typecheck is opt-in and cannot pull Vite into the runtime graph. A project made with `npm create solidraw@latest` already has `solidraw`, `solidraw-env.d.ts`, and the `tsconfig.json` above set up.

### Pages (`pages/`)

Each tldraw **page** maps to one module under `pages/` at the project root (configurable with `pagesDir`, default `"pages"`):

| On disk | tldraw page tab label |
|---------|------------------------|
| `pages/foo.tsx` or `pages/foo.jsx` | `foo`, or `export const name` when set (see below) |
| `pages/bar/index.tsx` (or `index.jsx`) | `bar`, or `export const name` when set |

Optional **`export const name = "My Page"`** (string literal only) sets the tldraw tab title without renaming the file. Non-literal values are ignored for the label (the file/folder name is used instead). Renaming in the page menu rewrites that string when present; otherwise the file or folder is renamed on disk. Display names are not sanitized — only new file/folder names are.

The module’s **default export** is the scene (same rules as before: frames, top-level shapes, refs). Other files inside a page folder are normal imports. Optional **`pages/_meta.ts`** (or `_meta.js`; if both exist, `.ts` wins with a dev warning) can declare page order:

```ts
import type { PagesMeta } from "solidraw";

export default {
  order: ["welcome", "canvas", "nested", "diagrams"],
} satisfies PagesMeta;
```

Entries are **slugs** (file/folder names), not display titles from `export const name`. Listed pages appear first in that order; unlisted pages are appended in natural sort. Unknown entries are ignored (dev warning). `_meta.*` is never treated as a page. The order is read from the AST (static string array on the default export, optionally wrapped in `satisfies` / `as`); edits hot-reload the page tabs without a full reload. Reordering in tldraw’s page menu rewrites the `order` array in place (recast, preserving formatting); the file is created on first reorder. Create/rename/delete from the canvas or filesystem keeps `order` in sync. Non-static `order` values fall back to natural sort and **lock** canvas reorder (same idea as computed shape props).

Each page module carries a stable **`@solidraw-page-id`** in a source comment (written automatically when missing). That id drives the tldraw page record across **renames, reloads, and dev restarts** — the file path is updated in page meta, not the page id. Creating, renaming, or deleting a page in tldraw’s page menu creates/renames/deletes the matching file (or updates `export const name`); adding or removing page modules while `solidraw` is running updates the page list live.

See `examples/basic/pages/canvas.tsx`, `examples/basic/solidraw-env.d.ts`, `examples/basic/components/`, and `e2e/pages.spec.ts`.

## Agent skill

`solidraw skill` prints a self-contained manual to stdout and exits `0`. It covers the mental model (Solid JSX rendered onto a tldraw canvas, files as the source of truth), how to place a project, the scaffold → export → inspect loop, native shapes vs `<mermaid>`, literal props vs Solid abstractions, a canonical TSX page, and the scene-authoring sharp edges.

```bash
npx solidraw skill
```

The manual ships inside the package at `packages/solidraw/SKILL.md` and is listed in `files` and in `pack.mjs`, so it is present in a packed install. `solidraw --help`, `open --help`, and `export --help` all point agents at it; `skill --help` does not, to keep it out of the way.

Install the thin pointer skill into an agent's skills directory; it says to run `npx solidraw skill` before editing scenes:

```bash
npx skills add armedi/solidraw
```

The pointer lives at `skills/solidraw/SKILL.md` in this repository. It makes no assumption about directory names or project nesting.

## Export

`solidraw export` renders pages, or selected elements on them, to PNG or SVG through tldraw's image pipeline. It renders through a private Vite server on `127.0.0.1` in a headless Chromium tab, writes the files, and exits. The project directory is never modified.

```bash
npx solidraw export [dir] [options]
```

`export` uses the same directory lookup as `open`: an explicit `dir`, then `./.solidraw` if it is a directory, then `.`. Relative `--output` paths are resolved from the directory where you run the command. Output paths are absolute.

### Shared daemon

By default a call talks to one warm background daemon per install — the same CLI build, chosen browser, Node runtime and OS user. Every export for any project or git worktree on that install reuses the daemon's Chromium and its warm export servers, so repeated edit → export → inspect cycles stay fast. A cold call spawns the daemon detached and waits for it to become healthy; several concurrent cold calls still create exactly one daemon.

`--no-daemon`, or `SOLIDRAW_EXPORT_DAEMON=0`, runs the export in the calling process (the one-shot path). If no daemon can be reached, the CLI prints one warning on stderr and falls back to that path, so the command always works.

```bash
npx solidraw export --stop
```

`--stop` stops this install's daemon and returns only after the daemon process and its Chromium are gone; it prints one line on stderr, nothing on stdout, and exits `0` (also when no daemon runs). Other export options cannot be combined with it.

The daemon exits after `SOLIDRAW_EXPORT_IDLE_MS` milliseconds with no request in flight (default `1800000`; `0` keeps it until `--stop`; a non-integer or negative value is an error). Its state lives in `<os.tmpdir()>/solidraw-export-daemon/`: a state file and a lock, both `0600`, in a sticky `01777` directory shared by OS users. The state records the daemon pid, its `127.0.0.1` port, a bearer token, the shared browser's pid and that pid's start time and executable; the token authenticates every request. SIGINT/SIGTERM abort the in-flight request (exit `130`/`143`) without stopping the daemon. If the daemon dies mid-request, an export that had not printed any file is retried once on a fresh daemon; after a file it fails with a clear message instead of duplicating stdout.

A recorded browser pid is only force-killed while its start time and executable still match what the daemon wrote down. Once a daemon is gone, its Chromium may have exited and the pid been reused by an unrelated program; a mismatch means the process is not ours and is left alone. `--stop` therefore also skips the forced browser kill on Windows, where that identity cannot be read cheaply: the graceful path already has the daemon close its own browser.

### Selection

**`--page <selector>`** (repeatable) selects a page by exact slug, exact display name (`export const name`), or zero-based index in project order. The resolution order is slug, then name, then index: a page whose slug or name is literally `"1"` wins over index `1`. Two pages sharing a display name are an error that lists their slugs; a missing page lists every slug.

**`--element <selector>`** (repeatable) selects one element. Only elements with a public `id` can be named individually (see [Element ids](#element-ids)). Two forms:

- `<id>` — unqualified. Searched on the `--page` pages, or on the first page in project order when no `--page` was given. Found on more than one search page, or more than once on one page, is an error; the message suggests qualified choices.
- `<page-slug>#<id>` — qualified. It selects its page implicitly, without `--page`.
- `<page-slug>#*` — every top-level element of that page. Quote the wildcard so the shell does not expand it:

```bash
npx solidraw export --element 'home#*'
```

There is no general glob matching, and a bare `*` is rejected. A page slug containing `#` cannot be used as a qualifier (select the page with `--page` instead); element ids may contain `#`, because the qualifier splits at the first `#`.

A `--page` page exports **in full** (all its top-level elements) unless element selectors resolved onto that page; such a page is **narrowed** to the union of those elements. Qualified selectors therefore never render unrelated pages just to establish uniqueness. Overlapping selectors are deduplicated, and a selected frame carries its descendants. A page with nothing left to export fails with `empty-page`.

### Splitting

**`--split page`** (default) writes one image per output page, combining that page's selected content.

**`--split element`** writes one image per selected element. A full page contributes each of its top-level elements; a narrowed page contributes each distinct selected element, including an element explicitly selected inside another selected one.

| Command | Result |
|---------|--------|
| `solidraw export --page home --page about` | One complete image per page (2 images) |
| `solidraw export --page home --page about --element home#header` | 2 images: home contains only `header`; about is complete |
| `solidraw export --page home --page about --element home#header --split element` | home's `header` alone, plus each of about's top-level elements |
| `solidraw export --element home#header --element about#footer` | 2 images, one per page; no `--page` needed for qualified selectors |
| `solidraw export --element 'home#*' --element about#footer --split element` | Every top-level element of home, plus about's footer |
| `solidraw export --page home --element header --element footer` | 1 image with both elements; add `--split element` for 2 images |

With no selectors at all, the first page in project order is exported in full.

### Options

| Option | Default | Meaning |
|--------|---------|---------|
| `--page <selector>` | — | Page slug, display name, or index. Repeatable |
| `--element <selector>` | — | `<id>` or `<page-slug>#<id>`; `'<page-slug>#*'` for all top-level elements. Repeatable |
| `--scratch` | off | Export from the global scratchpad at `~/.solidraw/scratchpad`; cannot be combined with `[dir]` or `--stop` |
| `--split <page\|element>` | `page` | One image per page, or one per selected element |
| `-f, --format <png\|svg>` | `png` | Output format |
| `-o, --output <dir>` | `<os.tmpdir()>/solidraw-export/run-XXXXXX/` | Output directory, created recursively |
| `-n, --name <basename>` | — | Output basename override |
| `-t, --transparent` | off | Transparent background |
| `--padding <px>` | `32` | Content padding in pixels (finite, `>= 0`) |
| `--scale <n>` | `1` | PNG resolution multiplier (finite, `> 0`); rejected with `--format svg` |
| `-d, --dark` | off | Dark-theme export |
| `--no-daemon` | off | Run in this process instead of the shared daemon (same as `SOLIDRAW_EXPORT_DAEMON=0`) |
| `--stop` | — | Stop the shared export daemon for this install and exit; not a job |
| `-h, --help` | — | Help for `export` |
| `-v, --version` | — | Print the CLI version (`-V` also accepted) |

`--stop` is exclusive: it cannot be combined with any other export option or with `[dir]`, and it prints one line on stderr and nothing on stdout.

The default output directory is unique per invocation and retained after exit. `-o` is resolved against the process cwd and may point inside the project (you asked for it); the export never writes to the project otherwise. Existing files of the same name are overwritten.

### Filenames

Each file is `<basename>.<format>` in the output directory.

- Page unit: `<slug>`.
- Element unit: `<slug>.<elementId>`, or `<slug>.element-<n>` when the element has no public id (`n` is its zero-based position among the page's top-level elements).
- Each `.`-separated segment is sanitized: characters outside `[A-Za-z0-9_-]` become `-`; an empty segment becomes `_`.
- `--name`: exactly one unit uses the name as its basename; several units use `<name>-<default basename>`.
- Collisions are case-insensitive against every name already assigned in the run: a later duplicate gets the first free `-2`, `-3`, … in output order. Slugs `a`, `A`, `a-2` produce `a`, `A-2`, `a-2-2`.

The selection is fully resolved (every page in the load set loaded and inventoried) before the first file is written, so a selection error leaves stdout and the output directory empty. Files already written are never deleted, even when a later unit fails or the run is interrupted.

### Element ids

An element's public id is the runtime value of its `id` prop when that value is a non-empty string (literal or computed). Ids are page-local and must be unique on a page when selected. `id="*"` is reserved for the wildcard and cannot be selected on its own. Elements without an id are still exported as part of a page or of another element; top-level elements without an id can also be exported individually with `--split element`.

### Output contract

- **stdout**: only absolute output file paths, one per line, each printed right after its file is written.
- **stderr**: the CLI's progress, browser console errors, warnings and failures, each prefixed `solidraw:`; Vite's own log lines keep Vite's format. Nothing but result paths reaches stdout.
- **Exit codes**: `0` success; `1` any error; `130` on SIGINT; `143` on SIGTERM.

The headless browser and the Vite server are closed on every one-shot path. SIGINT and SIGTERM are handled by the CLI itself, which gives the browser a graceful close and then kills its process if needed. With the shared daemon they stay warm between calls and are closed with it: idle timeout, `--stop`, or a signal.

### Browser runtime

Export needs a Chromium; `solidraw open` does not. The download is not bundled with the CLI. The browser is found in this order:

1. `SOLIDRAW_CHROMIUM` — path to a Chrome/Chromium executable. A missing file is an error, not a fallback.
2. Playwright's own Chromium or headless shell, when installed.
3. A system Chrome, Chromium, or Edge.

The package pins `playwright-core` to the Playwright version this repository tests with. Install the matching compiled browser:

```bash
npx playwright@1.64.0 install chromium
```

If no browser is found, the CLI exits `1` and prints the exact install command for its pinned version. Running as root adds `--no-sandbox` automatically. `SOLIDRAW_EXPORT_TIMEOUT_MS` overrides the readiness and per-image export cap (default 60 s), mainly for tests and very large pages.

### tldraw behaviour kept

Exporting a single frame alone clips to the frame's bounds with no padding and no frame label; padding applies to every other selection. PNG pixel size is `(content bounds + 2 × padding) × scale`, as tldraw clamps it. An invalid Mermaid source exports the same error text the canvas shows (a stderr warning, not a failure). Fonts that never load make the page time out with an error naming the page.

## This repository

| Path | What |
|------|------|
| `packages/solidraw/` | CLI (`npx solidraw open`, `npx solidraw export`, `npx solidraw skill`). Depends on Vite and the plugin; user projects do not |
| `packages/create-solidraw/` | Project initializer (`npm create solidraw@latest`). No runtime dependencies; bundles the template |
| `packages/vite-plugin-solidraw/` | Plugin, renderer, client, server AST tools |
| `skills/solidraw/` | Thin pointer skill (`npx skills add armedi/solidraw`) that defers to `npx solidraw skill` |
| `examples/basic/` | Reference user project (`solid-js` + the CLI). `pnpm dev` runs `solidraw open` |
| `e2e/` | Playwright tests, including a packed-CLI consumer project outside the workspace |

```bash
pnpm install
pnpm dev          # build CLI + example → http://localhost:5173/
pnpm test         # vitest
pnpm build
pnpm test:e2e     # example via the CLI, plus the packed consumer check
pnpm typecheck
```

Only **literal** props can be changed from the canvas; computed props are refused and the canvas snaps back.

E2E tests edit `examples/basic/pages/*.tsx` and `examples/basic/components/*.tsx` on disk and restore them after each test; screenshots go to `$SOLIDRAW_ARTIFACTS` (default `/opt/cursor/artifacts`).

### Publishing

Run `pnpm bump major`, `pnpm bump minor`, or `pnpm bump patch` from the repository root to bump `solidraw`, `vite-plugin-solidraw`, and `create-solidraw` together without publishing or creating a Git commit or tag. Then run `pnpm release` to publish that version.

With npm publish access to all three packages, you can also set the version and publish in one step: `pnpm release 0.1.1`. The release builds the plugin and CLI and publishes `vite-plugin-solidraw` before `solidraw`. The published CLI depends on the exact matching plugin version.

Preview a release with `pnpm release 0.1.1 --dry-run`; it packs all three packages and restores the local manifest versions without publishing. If a publish is interrupted, rerun `pnpm release 0.1.1` to publish any missing package at that version. `pnpm release` uses the current version when all three manifests agree. Commit the manifest changes after a release; the command does not create a commit or tag.

## How it works

The CLI (`packages/solidraw`) starts Vite programmatically with `configFile: false` and `root` set to the project path. It loads `vite-plugin-solidraw` from the CLI install, not from the project.

**One `solid-js`.** Before listen, the CLI resolves `solid-js` from the project directory (`createRequire` on that folder) and exits with an install hint if it is missing. Vite `resolve.dedupe` is `solid-js`, and a pre plugin resolves every `solid-js` and `solid-js/*` import — user components, `solid-js/refresh`, and imports made from inside `@solidjs/universal` / `@solidjs/web` — as if it were imported from the project. `optimizeDeps.exclude` includes `solid-js`, and the plugin's own runtime includes (`@solidjs/web/performance-tracks`, `solid-js/attribution`, …) are removed from `optimizeDeps.include` because they live next to the CLI, not in the project. The dev server therefore serves that project's modules instead of prebundling a second copy that might have been installed next to the CLI to satisfy a peer dependency. The Vite cache directory is under the system temp dir, not the project's `node_modules`.

```mermaid
flowchart LR
  subgraph vite [vite dev server started by the CLI]
    Plugin[vite-plugin-solidraw]
    Tag[transform: tag layout JSX with structural ids]
    Solid[@solidjs/vite-plugin universal → renderer]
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
  Disk -->|watcher| HMR -->|native refresh + incremental renderer| R
```

**Compilation.** The plugin adds `@solidjs/vite-plugin` 3.0.1 (`refresh` on, except in export mode) with `generate: "universal"` and `moduleName: "vite-plugin-solidraw/renderer"`, scoped to your project's `.tsx/.jsx`. JSX is compiled by Solid 2's native `@solidjs/compiler`; `performanceTracks` and `diagnostics` are off so the plugin injects no client modules. The dev entry imports the scene module directly; the prebuilt React UI imports the **same** `renderer.js` singleton (see `build.mjs` — do not bundle the renderer into `client.js`).

**Code → canvas (HMR).** On each valid save in the scene import graph, `handleHotUpdate`:
1. parses the new content — on failure, sends `solidraw:scene-error` and returns `[]` (canvas stays on the last good tree);
2. dedupes duplicate content hashes (returns `[]` without re-applying);
3. emits `solidraw:scene-changed` (metrics / `pendingSaveFile`) and returns `hmr.modules` so **@solidjs/vite-plugin's native refresh** runs.

The client keeps a **single Solid root** alive. **Child modules** hot-swap via the native refresh transform (`solid-js/refresh`); universal `insertNode` / `removeNode` / `setProperty` batch per microtask into tldraw ops (id reuse: key → signature → key+type). **Scene entry** saves additionally run `loadScene` + `refreshRootScene` + keyed `reconcile("hmr")` after `vite:afterUpdate` (static IIFE entry output). **`fallbackRemount`** (full `reconcile("fallback")`, metrics: `fallbackRemountCount`) runs only when `import.meta.hot.accept` on the scene entry receives no module.

**Component state (stock Solid refresh):** SoliDraw does not add React Fast Refresh–style hook preservation. When you save a file, the **native refresh transform** remounts the components defined in that module, so **local state inside the edited component resets** (`createSignal`, `createStore`, etc.) — the same as standard Solid + Vite HMR. Signal state in **other** modules (components you did not edit) keeps running (see the Counter + Badge HMR e2e). Canvas shape ids for prop-only edits in the same file are still reconciled in place where the refresh swap allows.

**Refresh granularity:** editing a module re-runs every component declared in that file (the plugin's `refresh.granular` option is not enabled). Unrelated component signal state survives edits to other **files** (see HMR e2e).

Metrics exposed on `window.__solidrawSyncMetrics()`: `hmrBatchCount`, `fallbackRemountCount`, per-save `shapesCreated` / `shapesUpdated` / `shapesDeleted`, `pendingSaveFile`, and `lastHotUpdateFiles` from `vite:beforeUpdate`.

**Top-level shapes.** tldraw frames are optional. The scene entry’s returned JSX (a single element or a fragment) is the **scene root** (`__root__` in the API). Any literal `frame` / `rect` / `text` at that root (or inside components rendered there) becomes a page-level shape when tldraw’s `parentId` is the page. Canvas inserts and reparents follow tldraw’s parent chain: page → scene root (wrapping a lone root element in `<>…</>` when needed); managed frame/group → that JSX node. See `e2e/fixtures/scene/TopLevelApp.tsx`, `e2e/fixtures/scene/FramelessApp.tsx`, and `e2e/toplevel.spec.ts`.

**Canvas → code.** User edits go to the middleware, which edits the file through a per-file queue: the edit is built from the latest on-disk content inside the lock, the result must parse, the write is atomic (temp file + rename), and unchanged content is not written. User changes in the tldraw store are collected per gesture and flushed once the pointer is up and no text is being edited, sending only the props that actually changed — one drag / one style-panel click / one text edit = one write. Prop patches are **text splices of just the attribute value** (your formatting and comments survive); inserts, deletes and z-order reorders are splices too. A shape drawn with a toolbar tool is provisional: it's replaced by the JSX-rendered shape (and selected) once the insert lands. The write then flows back through the HMR path above: exactly one reconcile per save.

Text content is written in the property's native JSX form: a plain edit on `<text>`, geo, `<note>` or `<arrow>` rewrites **children** and removes any `richText` attribute; a formatted (marked or multi-block) edit writes `richText={…}` and clears the children. Computed children, nested shapes, spreads and computed text attributes are refused with a lock instead of being overwritten. Deleting the label text in source keeps the canvas label (so a transient render cannot erase it); clear it on the canvas, or author an explicit `richText` value.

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
- Editing a component's own source remounts that component and resets its local signals (stock **Solid refresh** / Solid HMR); there is no Fast Refresh–style hook preservation.

## License

SoliDraw's own code is [MIT](./LICENSE) © Armedi.

SoliDraw depends on [tldraw](https://github.com/tldraw/tldraw), which is **not** MIT. tldraw is copyright tldraw, Inc. and licensed under the [tldraw license](https://github.com/tldraw/tldraw/blob/main/LICENSE.md). That license allows use in development environments, and SoliDraw runs tldraw only in a local dev server. Deploying a tldraw-based editor to end users requires a license from [tldraw](https://tldraw.dev). The MIT license grants no rights to tldraw.
