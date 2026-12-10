# SoliDraw manual

SoliDraw renders SolidJS JSX onto a **tldraw 2D canvas**: each tag (`<frame>`,
`<rect>`, `<text>`, `<arrow>`, `<mermaid>`, …) becomes one tldraw shape.

## Mental model

- **There is no DOM.** Layout is absolute `x` / `y` / `w` / `h` in canvas
  pixels, never CSS, flexbox, or HTML elements. Page-level shapes use page
  space; children of a `<frame>` or `<group>` are relative to it.
- **Files on disk are the source of truth.** `pages/*.tsx` is the scene. Saving
  the JSX re-renders the canvas, and canvas edits are written back into the JSX
  (literal props only; see [Literal props or Solid abstractions?](#literal-props-or-solid-abstractions)).
- **`--help` covers flags.** `npx solidraw --help`, `npx solidraw <command> --help`,
  and `npm create solidraw@latest -- --help`. This manual covers what help
  output cannot.

## Workflow

### 1. Scaffold (new projects only)

```bash
npm create solidraw@latest <dir> -- --no-interactive --no-immediate
```

- Flags go after `--`; they are `create-solidraw` flags, not `solidraw` flags.
  `--no-immediate` stops it installing and starting a dev server that never
  exits; install dependencies in `<dir>` yourself.
- Omit `<dir>` to scaffold into `.solidraw/` (package name `solidraw-canvas`).
- Inside an existing repository, target a **new subdirectory**: `.` would
  replace the parent project's `package.json`.
- A non-empty target is an error. `--overwrite` empties it (keeping `.git`);
  pass it only when the user wants that directory wiped.

### Global scratchpad (no local project)

Use `~/.solidraw/scratchpad` when there is no local SoliDraw project, or when
the user asks for a scratchpad or a throwaway diagram. It is one persistent
whiteboard, not a temporary directory per request.

```bash
npm create solidraw@latest -- --scratch --no-interactive --no-immediate
```

- These are `create-solidraw` flags, not `solidraw` flags. If
  `~/.solidraw/scratchpad/package.json` is missing, it is not initialized:
  run the command above, then install dependencies in
  `~/.solidraw/scratchpad`.
- Add a dedicated page, e.g.
  `~/.solidraw/scratchpad/pages/<slug>.tsx`, rather than overwriting an
  unrelated existing page. Stale or broken pages are left alone.
- Typecheck at the scratchpad root. Export with
  `npx solidraw export --scratch --page <slug>`, and open the editor with
  `npx solidraw open --scratch --page <slug>`.
- To reset everything only when the user asks, pass `--overwrite` to the
  scaffold command; it also replaces `node_modules`.

### 2. Typecheck

Run `npx tsc --noEmit` (the scaffold's `typecheck` script). An unknown tag fails
here; at runtime it silently renders nothing.

### 3. Export and look (required before reporting a scene as done)

```bash
npx solidraw export [dir]
```

stdout is **only** absolute image paths, one per line, in a fresh temp
directory; the project is never touched. A warm background daemon keeps
repeat exports fast; `--stop` stops it.

Open every exported image and check for overlapping shapes, text clipped by or
overflowing its shape, misaligned edges, low contrast, arrows that cross shapes
or miss their target, and content outside its frame. Fix the JSX and export
again until every image is clean.

To export part of a scene:

```bash
npx solidraw export --page architecture               # whole page
npx solidraw export --element architecture#api-box    # one element
npx solidraw export --element 'architecture#*' --split element   # each top-level element
npx solidraw export --scratch --page architecture     # scratchpad page
```

- Qualify elements as `<slug>#<id>`: a bare `--element <id>` searches only the
  `--page` pages, or the **first** page when no `--page` is given. Quote
  `'<slug>#*'` so the shell leaves `*` alone.
- A lone `<frame>` exports clipped to its own bounds with **no padding and no
  frame label**; `--padding` applies to every other selection.

### Interactive editor (only when asked)

`npx solidraw open [dir]` is a foreground dev server that never exits. Start it
in the background, and only when the user asks for the editor. Add
`--page <selector>` (slug, display name, or zero-based index) to land on a page;
`npx solidraw open --scratch --page <slug>` opens a scratchpad page.

### Upgrade

`npx solidraw upgrade [dir]` moves a project to the latest `solidraw` release,
then matches its `solid-js` range to the new CLI's peer range. Use
`npx solidraw upgrade --scratch` for the global scratchpad. Upgrades are
explicit: `open` and `export` never upgrade anything.

## Project layout

A project is any directory with a `package.json` and a `pages/` folder, standalone
or inside another repo. `open` and `export` use `[dir]` if given, else
`./.solidraw` if it exists, else the current directory.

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
  public/
    assets/             # images pasted in the editor; reference as /assets/<file>,
                        # leave the files themselves to SoliDraw
```

SoliDraw bundles Vite, tldraw, React, and its own server; the project adds
none of them and has no `vite.config.*`.

## Pages

`pages/architecture.tsx` (page slug `architecture`):

```tsx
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
      <text x={620} y={110} color="black">Postgres</text>

      <arrow x={0} y={0} start={api} end={db} kind="elbow" arrowheadEnd="arrow" color="black" />

      <mermaid x={520} y={280}>{`flowchart LR
  UI --> API
  API --> DB[(Database)]`}</mermaid>
    </frame>
  );
}
```

- One page per module: `pages/<slug>.tsx` or `pages/<slug>/index.tsx`. The
  default export is the scene: one element or a fragment of top-level shapes;
  frames are optional.
- `export const name` must be a **string literal**; it is the page tab title.
- `id` is the page-local public name used by `export --element`, unique within
  its page. (`data-solidraw-id` is internal; use `id`.)
- `ref={api}` on a shape plus `start={api}` / `end={db}` on an arrow creates a
  real tldraw binding: the arrow follows the shapes when they move.
- `solidraw open` stamps each page with `/** @solidraw-page-id solidraw-… */`,
  its stable identity. Keep an existing one verbatim (changing it loses camera,
  selection, and page order); write new pages without one.
- `pages/_meta.ts` orders pages by **slug**; unlisted pages follow in natural
  sort. Keep `order` a literal array: a computed one locks canvas reordering.

  ```ts
  import type { PagesMeta } from "solidraw";
  export default { order: ["index", "about"] } satisfies PagesMeta;
  ```

## Authoring decisions

### Tables

`<table>` is **one** shape: move, rotate, resize, style and delete act on the
whole grid. Rows are `<tr>` (bare, or inside `<thead>`/`<tbody>`), cells are
`<th>`/`<td>` and take only `colSpan`. There is no `h`; the height follows the
wrapped rows.

```tsx
<table x={40} y={40} w={420} labelColor="black" size="s">
  <thead><tr><th>Endpoint</th><th colSpan={2}>Latency</th></tr></thead>
  <tr><td>Auth</td><td><text textAlign="end" color="green">12ms</text></td></tr>
  <tr><td><b>Search</b></td><td><text textAlign="end">30ms</text></td></tr>
</table>
```

- **Bare or explicit cells.** `<td>Auth</td>` uses the table's `labelColor` /
  `font` / `size`; `<td><text textAlign="end" color="green">12ms</text></td>`
  overrides them for that cell. Alignment is `"start" | "middle" | "end"`.
- **Width.** Omit `w` to size columns to content (capped at a wrap width); set
  `w` to share that width across columns in proportion to their content.
  Horizontal resize on canvas writes `w`; height stays automatic.
- **Editing.** Double-click a literal cell to edit it with tldraw's text editor.
  A plain edit rewrites the cell's children; adding formatting upgrades a bare
  cell to `<text richText={…} />`. An explicit `<text>` cell keeps its element:
  a plain edit writes its children, a formatted edit writes `richText={…}` and
  clears them. A cell produced by code (`<td>{row.name}</td>`, `<For>`) is
  read-only on the canvas, while the table itself stays movable.
- **No `rowSpan`, no per-cell `align`/`color`, no `h`.** Use `<text>` for cell
  styling. `<th>` (and cells in `<thead>`) are bold with a tint of `color`.

### Native shapes or `<mermaid>`?

- **`<mermaid>`** for graphs a layout engine should place: flowcharts, sequence,
  state, ER, class, Gantt. It renders as one diagram object at its natural
  size and **cannot be resized**.
- **Native shapes** when you control the layout: wireframes, slides, posters,
  dashboards, precise custom diagrams, anything interactive, and anything you
  want to export element by element.

### Mermaid custom CSS

`<mermaid css={...}>` styles one diagram. The CSS is scoped to that diagram's
SVG, so it cannot touch tldraw's UI or sibling diagrams, and the same styles
apply on canvas, in SVG/PNG/clipboard export, and after Convert to editable
shapes.

```tsx
<mermaid css={`
  :scope { --pele-accent: #e03131; }
  .pele-node[data-id="api"] rect { fill: var(--pele-accent); }
  .pele-edge path { stroke: #1971c2; }
`}>{`flowchart LR
  api[API] --> db[(Database)]`}</mermaid>
```

- `:scope` is the picture wrapper; `.pele` is Pele's SVG root. Both can set
  `--pele-*` variables without `!important`.
- Pele measures text before CSS runs: changing `font-size`, `font-family`, or
  `letter-spacing` is paint-only and can overflow boxes.
- Mermaid inline `style` / `classDef` wins over `css`; add `!important` to
  override it.
- `filter`, `box-shadow`, and similar effects show on canvas but are not baked
  into SVG export.
- `@keyframes`, `@property`, `@font-face`, and other document-global at-rules
  cannot be scoped and are ignored inside `css`; define them in project CSS.
- Convert to editable shapes bakes the scoped CSS into the generated native
  shapes and drops the `css` prop from the replacement `<group>`.

### Literal props or Solid abstractions?

Only **literal** prop values round-trip. A shape whose props come from a signal
or expression, or that is produced by `<For>` / `<Show>` / `.map()`, cannot be
edited on the canvas: the edit is refused and snaps back.

- Use literal props where a human will tweak the canvas.
- Use components, loops, and signals for reusable primitives, data-driven
  visuals, and interactive prototypes, which are edited in code.
- Mix freely: a literal `<frame>` holding a `<Counter />` stays canvas-editable
  while the component stays code-driven.

## Shapes

| Tag | tldraw shape | Notes |
|-----|--------------|-------|
| `rect`, `ellipse`, `triangle`, `diamond`, `star` | `geo` | Fixed geo kind |
| `geo` | `geo` | Any other kind via `geo="hexagon"` etc. |
| `text` | `text` | Labels and rich text |
| `note` | `note` | Sticky note |
| `arrow` | `arrow` | `start` / `end` take a point, a `ref`, or `{ to: ref, …binding props }` |
| `line` | `line` | Polyline via `points` |
| `frame` | `frame` | Titled container (`name`) |
| `group` | `group` | Untitled container |
| `image`, `video` | `image`, `video` | Media via `src` |
| `bookmark`, `embed` | `bookmark`, `embed` | Via `url` |
| `mermaid` | diagram | Source as text children or `code`; optional scoped `css` |
| `table` (`thead` `tbody` `tr` `th` `td`) | table | One shape; see below |

Every shape accepts `x`, `y`, `rotation` (degrees), `opacity` (0–1), `isLocked`,
`id`, and `ref`; box shapes also take `w` / `h`.

Props are the tldraw schema's own, verbatim: there are no aliases. `width` /
`height` are `w` / `h`, text size is `size` (not `fontSize`), arrow heads are
`arrowheadStart` / `arrowheadEnd`, and text content is JSX children (plain) or
`richText` (formatted) — never a `text` prop. Labels on every text-bearing shape
(`text`, geo + convenience tags, `note`, `arrow`) follow the same rule.

- **Rich text**: inside `<text>`, `<note>`, and geo labels, use `<b>`/`<strong>`,
  `<i>`/`<em>`, `<u>`, `<s>`/`<strike>`, `<a href>`, `<code>`, and `<br>`.
  A plain edit on canvas rewrites the children; a formatted edit writes
  `richText={…}` and clears them.
- **Text sizing**: `<text>` auto-sizes to its content, and `w` alone does not
  wrap it. To wrap at a fixed width, pass both: `<text autoSize={false} w={280}>`.
- **Corners**: geo shapes are square-cornered; there is no `r` prop.

### Style values are tldraw enums

Style props are typed as `string`, so typecheck accepts anything, but an
out-of-enum value is silently replaced by the default. Hex, `rgb()`, and CSS
colour names all fall back. Use the nearest enum value.

| Prop | Valid values |
|------|--------------|
| `color`, `labelColor` | `black`, `grey`, `light-violet`, `violet`, `blue`, `light-blue`, `yellow`, `orange`, `green`, `light-green`, `light-red`, `red`, `white` |
| `fill` | `none`, `semi`, `solid`, `pattern`, `fill`, `lined-fill` |
| `dash` | `draw`, `solid`, `dashed`, `dotted`, `none` |
| `size` | `s`, `m`, `l`, `xl` |
| `font` | `draw`, `sans`, `serif`, `mono` |
| `align` | `start`, `middle`, `end`, `start-legacy`, `end-legacy`, `middle-legacy` |
| `textAlign` | `start`, `middle`, `end` |
| `verticalAlign` | `start`, `middle`, `end` |
| `geo` | `rectangle`, `ellipse`, `triangle`, `diamond`, `pentagon`, `hexagon`, `octagon`, `star`, `rhombus`, `rhombus-2`, `oval`, `trapezoid`, `heart`, `cloud`, `x-box`, `check-box`, `arrow-up`, `arrow-down`, `arrow-left`, `arrow-right` |
| arrow `kind` | `arc`, `elbow` |
| `arrowheadStart`, `arrowheadEnd` | `none`, `arrow`, `triangle`, `square`, `dot`, `diamond`, `inverted`, `bar`, `pipe` |

## Interactivity

Shapes accept Solid-style pointer handlers: `onClick`, `onDblClick`,
`onContextMenu`, `onPointerDown|Up|Move|Enter|Leave|Over|Out|Cancel`, and
`onDragStart` / `onDrag` / `onDragEnd`. The handler receives a
`SolidrawPointerEvent` (type import from `solidraw/jsx`) whose `x` / `y` are
page coordinates.

- `preventDefault()` on `pointerdown` suppresses tldraw's select/drag gesture;
  on `click` / `pointerup` it cancels the gesture and restores the prior selection.
- `stopPropagation()` stops bubbling to ancestor frames and groups only; tldraw
  still sees the event.
- `onDrag*` reports select-tool translation, not HTML5 drag-and-drop. A drag
  does not also fire `click`.
- Show live drag feedback on a **different** shape: the dragged shape's own
  `x` / `y` belong to the gesture until pointer-up.
