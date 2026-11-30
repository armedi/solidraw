# SoliDraw manual

SoliDraw renders SolidJS JSX onto a **tldraw 2D canvas**. Each layout tag
(`<frame>`, `<rect>`, `<text>`, `<arrow>`, `<mermaid>`, …) becomes one tldraw
shape. Read this before editing a scene or running a command.

## Mental model

- **There is no DOM.** No CSS, flexbox, `div`, margins, or padding. Layout is
  explicit `x` / `y` / `w` / `h` in canvas pixels. Page-level shapes use page
  space; children of a `<frame>` or `<group>` use coordinates relative to it.
- **Files on disk are the source of truth.** `pages/*.tsx` is the scene. Canvas
  edits are written back into the JSX, and saving the JSX re-renders the canvas.
- **`--help` covers flags.** `npx solidraw --help`, `npx solidraw <command> --help`,
  and `npm create solidraw@latest -- --help` for scaffolding. This manual covers
  what help output cannot.

## Project layout

A project is any directory with a `package.json` and a `pages/` folder: a
standalone repo or a subdirectory of an existing one. `open [dir]` and
`export [dir]` use the explicit directory if supplied, then `./.solidraw` if
it is a directory, then the current directory.

```
<project>/
  package.json          # dependencies: solid-js; devDependencies: solidraw, typescript
  tsconfig.json         # "jsxImportSource": "solidraw"
  solidraw-env.d.ts     # /// <reference types="solidraw/jsx" />
  pages/
    index.tsx           # page slug "index"
    nested/index.tsx    # page slug "nested"
    _meta.ts            # optional page order
  components/           # shared components imported by pages
  public/               # static files; pasted images land in public/assets/
```

The only runtime dependency is `solid-js`. SoliDraw bundles Vite, tldraw, and the
editor and starts its own server, so the project contains no `vite.config.*`,
React, or tldraw.

## Core workflows

### Scaffold a project

```bash
npm create solidraw@latest <dir> -- --no-interactive --no-immediate
```

- Flags go after `--`; they are `create-solidraw` flags, not `solidraw` flags.
- Omit `<dir>` to scaffold into `.solidraw/` with package name `solidraw-canvas`.
- Inside an existing repository, always target a **new subdirectory**. Targeting
  `.` would replace the parent project's `package.json`.
- `--overwrite` empties a non-empty target (keeping `.git`). Pass it only when
  the user wants that directory wiped; without it, a non-empty target is an error.
- Then install dependencies in the scaffold directory.

### Visual feedback loop (required before reporting a scene as done)

```bash
npx solidraw export [dir]
```

- stdout is **only** absolute image paths, one per line; everything else goes to
  stderr. It writes to a fresh temp directory and never touches the project.
- A warm background daemon makes repeated exports fast; `--stop` stops it.

Open every exported image and check for overlapping shapes, text clipped by or
overflowing its shape, misaligned edges, low contrast, arrows that cross shapes
or miss their target, and content outside its frame. Fix the JSX and export
again until the image is clean.

### Typecheck

Run `npx tsc --noEmit` (the scaffold's `typecheck` script) before exporting. An
unknown tag fails here; at runtime it renders nothing.

### Interactive editor (only when asked)

`npx solidraw open [dir]` runs a foreground dev server that never exits. Start it
only when the user asks for the editor, in the background.

## Authoring decisions

### Native shapes or `<mermaid>`?

- **`<mermaid>`** for graphs a layout engine should place: flowcharts, sequence,
  state, ER, class, Gantt. It renders as one diagram object at its natural
  size and **cannot be resized**.
- **Native shapes** when you control the layout: wireframes, slides, posters,
  dashboards, precise custom diagrams, anything interactive, and anything you
  want to export element by element.

### Literal props or Solid abstractions?

Canvas edits write back only **literal** prop values. A shape whose props come
from a signal or expression, or that is produced by `<For>` / `<Show>` / `.map()`,
cannot be edited on the canvas: the edit is refused and snaps back.

- Use literal props where a human will tweak the canvas.
- Use components, loops, and signals for reusable primitives, data-driven
  visuals, and interactive prototypes; those shapes are edited in code.
- Mixing is normal: a literal `<frame>` holding a `<Counter />` stays
  canvas-editable while the component stays code-driven.

## Canonical page example

`pages/architecture.tsx` (page slug `architecture`):

```tsx
/** @solidraw-page-id solidraw-3f9a1c0e7b2d4a6f */
export const name = "Architecture";

export default function ArchitecturePage() {
  let api;
  let db;

  return (
    <frame id="diagram" name="Architecture" w={960} h={600}>
      <rect ref={api} id="api-box" x={40} y={80} w={220} h={120} color="blue" fill="semi" />
      <text x={60} y={110} color="black" size="m" font="sans">
        API <b>gateway</b>
      </text>

      <rect ref={db} id="db-box" x={600} y={80} w={240} h={120} color="green" fill="semi" />
      <text x={620} y={110} text="Postgres" color="black" />

      <arrow x={0} y={0} start={api} end={db} kind="elbow" arrowheadEnd="arrow" color="black" />

      <mermaid x={520} y={280}>{`flowchart LR
  UI --> API
  API --> DB[(Database)]`}</mermaid>
    </frame>
  );
}
```

- `@solidraw-page-id` is the page's stable identity. Keep it verbatim; deleting
  or changing it loses canvas state (camera, selection, page order). Omit it on
  a new page: `solidraw open` adds it.
- `export const name` must be a **string literal**; it is the page tab title.
- `id` is a page-local public name for `export --element`. Ids must be unique
  within a page. (`data-solidraw-id` is internal; use `id`.)
- `ref={api}` on a shape plus `start={api}` / `end={db}` on an arrow creates a
  real tldraw binding: the arrow follows the shapes when they move.

## Scene rules and sharp edges

### Pages

- One page per module: `pages/<slug>.tsx` or `pages/<slug>/index.tsx`.
- The default export is the scene: one element or a fragment of top-level
  shapes. Frames are optional.
- `pages/_meta.ts` orders pages by **slug**; unlisted pages follow in natural
  sort. Keep `order` a literal array: a computed one locks canvas reordering.

  ```ts
  import type { PagesMeta } from "solidraw";
  export default { order: ["index", "about"] } satisfies PagesMeta;
  ```

### Shape tags

| Tag | tldraw shape | Notes |
|-----|--------------|-------|
| `rect`, `ellipse`, `triangle`, `diamond`, `star` | `geo` | Fixed geo kind |
| `geo` | `geo` | Any other kind via `geo="hexagon"` etc. |
| `text` | `text` | Labels and rich text |
| `note` | `note` | Sticky note |
| `arrow` | `arrow` | `start` / `end` take a point or a `ref` |
| `line` | `line` | Polyline via `points` |
| `frame` | `frame` | Titled container (`name`) |
| `group` | `group` | Untitled container |
| `image`, `video` | `image`, `video` | Media via `src` |
| `bookmark`, `embed` | `bookmark`, `embed` | Via `url` |
| `mermaid` | diagram | Source as text children or `code` |

Every shape accepts `x`, `y`, `rotation` (degrees), `opacity` (0–1), `isLocked`,
`id`, and `ref`; box shapes also take `w` / `h`.

Inside `<text>`, `<note>`, and geo labels, use `<b>`/`<strong>`, `<i>`/`<em>`,
`<u>`, `<s>`/`<strike>`, `<a href>`, `<code>`, and `<br>` for rich text.

### Style values are tldraw enums, not CSS

Style props are typed as `string`, so typecheck accepts anything; an
out-of-enum value is silently replaced by the default. Hex, `rgb()`, and CSS
colour names all fall back. Use the nearest enum value.

| Prop | Valid values |
|------|--------------|
| `color`, `labelColor` | `black`, `grey`, `light-violet`, `violet`, `blue`, `light-blue`, `yellow`, `orange`, `green`, `light-green`, `light-red`, `red`, `white` |
| `fill` | `none`, `semi`, `solid`, `pattern`, `fill`, `lined-fill` |
| `dash` | `draw`, `solid`, `dashed`, `dotted`, `none` |
| `size` | `s`, `m`, `l`, `xl` |
| `font` | `draw`, `sans`, `serif`, `mono` |
| `align`, `textAlign` | `start`, `middle`, `end` |
| `verticalAlign` | `start`, `middle`, `end` |
| `geo` | `rectangle`, `ellipse`, `triangle`, `diamond`, `pentagon`, `hexagon`, `octagon`, `star`, `rhombus`, `rhombus-2`, `oval`, `trapezoid`, `heart`, `cloud`, `x-box`, `check-box`, `arrow-up`, `arrow-down`, `arrow-left`, `arrow-right` |
| arrow `kind` | `arc`, `elbow` |
| `arrowheadStart`, `arrowheadEnd` | `none`, `arrow`, `triangle`, `square`, `dot`, `diamond`, `inverted`, `bar`, `pipe` |

Geo shapes are square-cornered; `r` (corner radius) is ignored.

### Text sizing

`<text>` auto-sizes to its content, and `w` alone does not wrap it. To wrap at
a fixed width, pass both: `<text autoSize={false} w={280}>`.

### Export targeting

```bash
npx solidraw export --page architecture               # whole page
npx solidraw export --element architecture#api-box    # one element
npx solidraw export --element 'architecture#*' --split element   # each top-level element
```

- A bare `--element <id>` searches the `--page` pages, or only the **first**
  page when no `--page` is given. Qualify it as `<slug>#<id>` to be explicit.
- Quote `'<slug>#*'` so the shell leaves `*` alone.
- A lone `<frame>` exports clipped to its own bounds with **no padding and no
  frame label**; `--padding` applies to every other selection.

### Interactivity

Shapes accept Solid-style pointer handlers: `onClick`, `onDblClick`,
`onContextMenu`, `onPointerDown|Up|Move|Enter|Leave|Over|Out|Cancel`, and
`onDragStart` / `onDrag` / `onDragEnd`. The handler receives a
`SolidrawPointerEvent` (type import from `solidraw/jsx`); `x` / `y` are page
coordinates.

- `preventDefault()` on `pointerdown` suppresses tldraw's select/drag gesture;
  on `click` / `pointerup` it cancels the gesture and restores the prior selection.
- `stopPropagation()` stops bubbling to ancestor frames and groups only; tldraw
  still sees the event.
- `onDrag*` reports select-tool translation, not HTML5 drag-and-drop. A drag
  does not also fire `click`.
- Show live drag feedback on a **different** shape: the dragged shape's own
  `x` / `y` belong to the gesture until pointer-up.

### Files SoliDraw owns

- `public/assets/` holds images pasted in the editor; reference them as
  `/assets/<file>` and leave the files themselves alone.
