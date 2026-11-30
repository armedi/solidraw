# SoliDraw manual

SoliDraw turns SolidJS JSX into a drawing. You write `.tsx` files; SoliDraw renders
them onto a **tldraw 2D canvas**. Read this before editing a scene or running a
command.

This manual is the same text `npx solidraw skill` prints.

## Mental model

- **JSX is the drawing.** Each layout tag (`<frame>`, `<rect>`, `<text>`, `<arrow>`,
  `<mermaid>`, …) becomes one tldraw shape on an infinite 2D canvas.
- **There is no DOM.** No CSS, no flexbox, no `div`/`span`, no margins or padding
  boxes, no media queries, no `display`. Layout is explicit `x` / `y` / `w` / `h`
  in canvas units (pixels at 100% zoom). A child's coordinates are relative to
  its parent frame or group.
- **Files on disk are the single source of truth.** `pages/*.tsx` is the scene;
  a human can edit the canvas and SoliDraw writes the change back into the JSX,
  and saving the JSX re-renders the canvas in place. Nothing lives only in the
  browser.
- **The command line is thin.** Run `npx solidraw --help` for commands and
  `npx solidraw <command> --help` for flags. This manual covers the parts that
  help output cannot: how to think about scenes and how to work on them safely.
  Scaffolding has its own CLI: run `npx create-solidraw@latest --help` for its
  flags; they are not `solidraw` flags.

## Project location

A SoliDraw project can live **anywhere** the user chooses.

- Do not assume or invent a folder name. A project is just a directory with a
  `package.json` and a `pages/` folder.
- It can be a standalone repository or a nested subdirectory of an existing
  repository (for example `design/diagrams/` inside an app repo).
- `open` and `export` accept an optional `[dir]`: `open [dir]`, `export [dir]`.
  Pass the project directory explicitly instead of relying on the cwd when it
  is not obvious.
- Scaffolding is a separate command, `npx create-solidraw@latest [dir]`.
  Inside an existing repository, **scaffold into a subdirectory**. Do not
  target `.` there: it would overwrite the parent project's `package.json`.
  `npx create-solidraw@latest <subdir> --no-interactive --no-immediate` is the
  safe form. Those are `create-solidraw` flags, not `solidraw` flags.
- The runtime dependency is **`solid-js` only**. `solidraw` itself is a
  devDependency (it is the CLI and the JSX types). Never add a `vite.config`,
  Vite, React, or tldraw to the project: SoliDraw bundles Vite and the editor and
  starts its own server.

```
<project>/
  package.json          # dependencies: solid-js; devDependencies: solidraw, typescript
  tsconfig.json
  solidraw-env.d.ts     # /// <reference types="solidraw/jsx" />
  pages/
    index.tsx           # one tldraw page
    about.tsx
    nested/index.tsx    # page slug "nested"
  components/           # shared components imported by pages
  public/               # static files; pasted images land in public/solidraw-assets/
```

## Core workflows

### Scaffold a project (non-interactive)

```bash
npx create-solidraw@latest <dir> --no-interactive --no-immediate
```

The flags below are `create-solidraw` flags, not `solidraw` flags:

- `--no-interactive` never prompts; `--no-immediate` only scaffolds and prints the
  next steps. Always pass both in automation.
- Add `--overwrite` **only** when you intend to empty a non-empty target directory
  (`.git` is kept). Without it, a non-empty non-interactive target exits with an
  error instead of destroying files.
- Then install dependencies in that directory (`npm install`, `pnpm install`, …).

### Visual feedback loop (required before claiming a scene is done)

Never ship coordinates blind. Export, look at the image, and iterate.

```bash
npx solidraw export [dir]
```

- stdout is **only** absolute image paths, one per line. Everything else
  (progress, warnings, errors) goes to stderr. Parse stdout for the paths.
- By default it writes to a fresh temp directory and never modifies the project.
- It reuses one warm background daemon per install, so repeated
  edit → export → inspect cycles are fast. `--stop` stops that daemon.
- Choose what to render with `--page` and/or `--element`, and how to split it
  with `--split page|element` (see **Export targeting** below).

Open the exported PNG(s) and inspect them for:

- overlapping shapes and text collisions,
- text clipped by its shape or overflowing the frame,
- uneven spacing and misaligned edges,
- unreadable contrast (light text on a light fill),
- arrows that cross other shapes, miss their target, or route through text,
- content outside the frame or far away from it.

Fix the JSX and export again until the image is clean. Several small iterations
are normal.

### Typecheck

Run `tsc --noEmit` in the project directory when `solidraw` is installed as a
devDependency (the scaffolded `tsconfig.json` already has
`"jsxImportSource": "solidraw"` and the JSX types reference). Fix type errors
before exporting: a tag or prop that fails typecheck often means a typo that
would silently render nothing.

### Interactive editor (only when asked)

```bash
npx solidraw open [dir]
```

This starts a foreground dev server and opens the browser editor. It does not
exit, so run it only when the user asks for the interactive editor, and do not
block a task on it. Add `--no-open` to start the server without opening a
browser, and `-p, --port <port>` to pin the port.

## Authoring decisions

### Native shapes or `<mermaid>`?

- Use **`<mermaid>`** for graphs that a layout engine should place:
  flowcharts, sequence diagrams, state machines, ER diagrams, class diagrams,
  Gantt/timeline charts, and similar. You supply Mermaid source; Pele lays it out.
  The result is one diagram object and is **not resizable** (its size is the
  layout's natural size).
- Use **native shapes** (`<frame>`, `<rect>`, `<text>`, `<arrow>`, …) when you
  control the layout: wireframes, slides, posters, dashboards, custom diagrams,
  anything with precise positions, and anything that must be interactive or
  exported element by element.

### Literal props or Solid abstractions?

Canvas edits only write back **literal** prop values. A prop computed from a
signal, or a shape produced inside `<For>` / `<Show>` / `.map()`, cannot be
edited from the canvas: the canvas refuses the edit and snaps back.

- Prefer **literal props** when a human is expected to tweak the canvas.
- Use **Solid components, loops, and signals** for reusable primitives,
  data-driven visuals (a chart from an array), and interactive prototypes.
  It is fine to accept that those shapes are edited in code, not on the canvas.
- Mixing is normal: a literal frame containing a `<Counter />` component keeps the
  frame canvas-editable while the component stays code-driven.

## Canonical page example

A single page module. Every part is meaningful:

```tsx
/** @solidraw-page-id solidraw-page-01hzy0k3 */
export const name = "Architecture";

export default function ArchitecturePage() {
  let api;
  let db;

  return (
    <frame id="diagram" name="Architecture" w={960} h={600}>
      {/* Children use coordinates relative to the frame, not the page. */}
      <rect ref={api} id="api-box" x={40} y={80} w={220} h={120} color="blue" fill="semi" />
      <text x={60} y={110} color="black" size="m" font="sans">
        API <b>gateway</b>
      </text>

      <rect ref={db} id="db-box" x={600} y={80} w={240} h={120} color="green" fill="semi" />
      <text x={620} y={110} text="Postgres" color="black" />

      {/* An arrow bound to two shapes follows them when they move. */}
      <arrow x={0} y={0} start={api} end={db} kind="elbow" arrowheadEnd="arrow" color="black" />

      {/* A diagram the layout engine places. */}
      <mermaid x={520} y={280}>{`flowchart LR
  UI --> API
  API --> DB[(Database)]`}</mermaid>
    </frame>
  );
}
```

Notes:

- `/** @solidraw-page-id … */` is a stable page identity. Keep it, do not rewrite
  it, and let the tool add it when missing.
- `export const name = "…"` must be a **string literal**; it is the page tab title.
- `id="…"` is a **page-local public name** used by `--element`. Use it on shapes
  you want to export individually.
- A `ref` (declared with `let api;`) plus `start={api}` / `end={db}` creates a real
  tldraw binding.

## Scene authoring rules and sharp edges

### Pages and layout invariants

- One page per module: `pages/<slug>.tsx` or `pages/<slug>/index.tsx`. The slug is
  the folder or file name and is the value used by `--page` and `page#element`.
- Keep the `/** @solidraw-page-id … */` comment. Deleting it gives the page a new
  identity and loses in-canvas state (selection, camera, page order).
- `pages/_meta.ts` sets page order by **slug**:

  ```ts
  import type { PagesMeta } from "solidraw";
  export default { order: ["index", "about"] } satisfies PagesMeta;
  ```

  Unlisted pages are appended in natural sort. A computed `order` locks canvas
  reordering.
- The module's **default export** is the scene. It may return one element or a
  fragment of top-level shapes. Frames are optional.
- Coordinates are relative to the parent: page-level shapes use page space,
  children of a `<frame>`/`<group>` use frame-local space.

### Shape tags

| Tag | tldraw shape | Use |
|-----|--------------|-----|
| `rect`, `ellipse`, `triangle`, `diamond`, `star`, `hexagon`, `note`… | `geo` | Simple geometry |
| `geo` | `geo` | Any kind via `geo="…"` |
| `text` | `text` | Labels and rich text |
| `note` | `note` | Sticky notes |
| `arrow` | `arrow` | Connectors with bindings |
| `line` | `line` | Polylines via `points` |
| `frame` | `frame` | Container with a title; children |
| `group` | `group` | Grouping container; children |
| `image`, `video` | `image`, `video` | `src`/`url` media |
| `bookmark`, `embed` | `bookmark`, `embed` | Link cards and embeds |
| `mermaid` | diagram | Layout-engine graph |

Common props on every shape: `x`, `y`, `w`, `h` (where meaningful), `rotation`
(degrees), `opacity` (0–1), `isLocked`, optional `id`, optional `ref`.

### Inline rich text

Inside `<text>`, `<note>` and geo labels you may use inline tags:

`<b>`/`<strong>`, `<i>`/`<em>`, `<u>`, `<s>`/`<strike>`, `<a href="…">`,
`<code>`, and `<br>` for a line break.

```tsx
<text x={40} y={40}>
  Deploy <b>now</b> — see <a href="https://example.com">docs</a>
</text>
```

### Style values are enums, not CSS

Passing an arbitrary string silently falls back to the default — it does **not**
warn, so a scene can look subtly wrong instead of failing.

| Prop | Valid values |
|------|--------------|
| `color`, `labelColor` | `black`, `grey`, `light-violet`, `violet`, `blue`, `light-blue`, `yellow`, `orange`, `green`, `light-green`, `light-red`, `red`, `white` |
| `fill` | `none`, `semi`, `solid`, `pattern`, `fill`, `lined-fill` |
| `dash` | `draw`, `solid`, `dashed`, `dotted`, `none` |
| `size` | `s`, `m`, `l`, `xl` |
| `font` | `draw`, `sans`, `serif`, `mono` |
| `align` | `start`, `middle`, `end` (+ legacy variants) |
| `verticalAlign`, `textAlign` | `start`, `middle`, `end` (+ legacy variants) |
| `geo` | `rectangle`, `ellipse`, `triangle`, `diamond`, `pentagon`, `hexagon`, `octagon`, `star`, `rhombus`, `rhombus-2`, `oval`, `trapezoid`, `heart`, `cloud`, `x-box`, `check-box`, `arrow-up`/`down`/`left`/`right` |
| arrow `kind` | `arc`, `elbow` |
| arrow `arrowheadStart` / `arrowheadEnd` | `none`, `arrow`, `triangle`, `square`, `dot`, `diamond`, `inverted`, `bar`, `pipe` |

**There are no hex colours and no CSS colour names.** `color="#3b82f6"` and
`color="rgb(…)"` do not work; use the nearest enum value.

**`<rect>` has no corner radius.** `r={8}` is ignored. Native tldraw geo shapes
are square-cornered; a rounded look needs a different shape or an image.

### Text sizing

`<text>` **auto-sizes** to its content by default. To wrap text inside a fixed
width, turn off auto-sizing and give a width:

```tsx
<text x={40} y={40} autoSize={false} w={280}>
  A long paragraph that wraps inside a fixed width …
</text>
```

Without `autoSize={false}`, `w` does not wrap the text.

### Export targeting

Export selects what to render with page-local ids:

```bash
npx solidraw export --element diagram#api-box      # one element
npx solidraw export --element 'diagram#*'          # every top-level element on diagram
npx solidraw export --page diagram                 # the whole page
```

- `--element <id>` searches the `--page` pages, or the first page if none is given.
- `--element <slug>#<id>` names a page implicitly; no `--page` needed.
- `'<slug>#*'` is every top-level element of that page; quote the `*`.
- Ids must be unique on a page when selected. `id="*"` is reserved for the
  wildcard and cannot be selected on its own.
- A lone `<frame>` selected for export is clipped tightly to its own bounds with
  **no padding and no frame label**. Padding applies to everything else.
- Never invent `data-solidraw-id`. That attribute is a legacy/internal
  structural id; use `id` for public, exportable names.

### Interactivity

Every shape accepts Solid pointer handlers: `onClick`, `onDblClick`,
`onPointerDown` / `Up` / `Move` / `Enter` / `Leave` / `Over` / `Out`,
`onContextMenu`, `onPointerCancel`, and `onDragStart` / `onDrag` / `onDragEnd`.

```tsx
import { createSignal } from "solid-js";

export default function Page() {
  const [n, setN] = createSignal(0);
  return (
    <>
      <rect x={40} y={40} w={160} h={80} color="blue" onClick={() => setN(n() + 1)} />
      <text x={40} y={140} text={`Clicked ${n()}×`} />
    </>
  );
}
```

- The handler gets a `SolidrawPointerEvent` (type import from `solidraw/jsx`) with
  page `x`/`y`, screen `clientX`/`clientY`, the hit shape ids, modifier keys, and
  `preventDefault()` / `stopPropagation()`.
- `preventDefault()` on `pointerdown` suppresses tldraw's selection/drag gesture;
  on `click`/`pointerup` it cancels the in-progress gesture and restores the
  previous selection.
- `onDrag*` reports select-tool shape translation, not HTML5 drag-and-drop. A drag
  does not also fire `click`.
- Update a live label on a **different** shape than the one being dragged: the
  dragged shape's own `x`/`y` belong to the gesture until pointer-up.

### Housekeeping

- Do not add `vite.config.*`, React, or tldraw; do not import them.
- Do not hand-edit `node_modules`, `dist`, or `public/solidraw-assets/` contents.
- Assets pasted into the editor land in `public/solidraw-assets/`. Reference them
  as `/solidraw-assets/<file>`.
- After changing scenes, export and inspect before reporting the work as done.
