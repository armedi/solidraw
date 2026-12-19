# SoliDraw manual

SoliDraw renders SolidJS JSX onto a **tldraw 2D canvas**: each tag becomes one
tldraw shape. Shapes can be placed absolutely with `x` / `y` / `w` / `h` in
canvas pixels (page space at top level; parent-relative inside `<frame>` or
`<group>`), or flowed inside a `<stack>` or a flow-enabled `<frame>` (see Auto
Layout below) — there is no DOM, HTML, or CSS layout.

Run `npx solidraw --help`, `npx solidraw <command> --help`, or
`npm create solidraw@latest -- --help` for flags and directory resolution.

## Workflow

### 1. Scaffold (new projects or scratchpad)

```bash
npm create solidraw@latest <dir> -- --no-interactive --no-immediate
```

- Flags after `--` are `create-solidraw` flags, not `solidraw` flags.
  `--no-immediate` prevents starting an infinite dev server; install
  dependencies in `<dir>` yourself.
- Inside an existing repo, target a **new subdirectory** (`.` replaces the
  parent `package.json`).
- **No local project or throwaway diagram:** reuse `~/.solidraw/scratchpad`
  (initialize if `package.json` is missing with
  `npm create solidraw@latest -- --scratch --no-interactive --no-immediate`).
  Add `pages/<slug>.tsx`, leave other pages untouched even if broken (ignore
  their type errors), and pass `--scratch --page <slug>` to `export` and
  `open`. Do **not** inspect other scratchpad pages for style; they are
  unrelated user work.
- **Scratchpad export:** `npx solidraw export --scratch --page <slug>` prints
  the exported temporary PNG path by default. You do not need `-o` or
  `--help`; open the printed path to inspect.

### 2. Typecheck

Run `npx tsc --noEmit`. Unknown tags fail here; at runtime they silently render
nothing.

### 3. Export and visually inspect (required before done)

```bash
npx solidraw export [dir]
```

Open **every** exported image and inspect for overlapping shapes, clipped or
overflowing text, misaligned edges, low contrast, arrows crossing shapes or
missing targets, and content outside its frame. Fix the JSX and re-export until
every image is clean.

- Qualify `--element` as `<slug>#<id>`: a bare `--element <id>` searches only
  `--page` pages, or the **first** page when `--page` is omitted.
- A lone `<frame>` exports clipped to its bounds with no padding and no frame
  label (`--padding` applies to all other selections).

### Editor and upgrades

- `npx solidraw open [dir]` is a foreground dev server that never exits; start
  it in the background, only when asked.
- When asked to upgrade, run `npx solidraw upgrade [dir]` (or `--scratch`)
  instead of editing `package.json` — it also aligns `solid-js` with the CLI's
  peer range.

## Pages and project rules

`pages/architecture.tsx` (page slug `architecture`):

```tsx
export const name = "Architecture";

export default function ArchitecturePage() {
  return (
    <frame id="overview" name="Architecture" direction="column" w={960} h={520}>
      <stack direction="column" gap={16} padding={24} w="fill" h="hug">
        <mermaid id="flow">{`flowchart LR
  UI --> API[API Gateway]
  API --> DB[(Postgres)]`}</mermaid>
        <stack w="fill" padding={12} color="yellow" fill="semi" dash="solid">
          <text w="fill">Auth terminates at API Gateway</text>
        </stack>
      </stack>
    </frame>
  );
}
```

For freeform layouts, keep using explicit `x` / `y`:

```tsx
<frame id="overview" name="Architecture" w={960} h={520}>
  <mermaid id="flow" x={40} y={60}>{`flowchart LR
  UI --> API[API Gateway]
  API --> DB[(Postgres)]`}</mermaid>
  <note x={40} y={300} color="yellow">Auth terminates at API Gateway</note>
</frame>
```

- **Pages:** `pages/<slug>.tsx` or `pages/<slug>/index.tsx`, default-exporting
  one element or a fragment (frames are optional). `export const name` must be
  a **string literal** (the page tab title).
- **IDs:** use `id` for the page-local name targeted by `export --element`
  (unique per page; `data-solidraw-id` is internal).
- **Page stamp:** `solidraw open` adds `/** @solidraw-page-id solidraw-… */`.
  Keep existing stamps verbatim (changing them loses camera, selection, and
  order); omit them on new pages.
- **Page order (`pages/_meta.ts`):** list slugs in a literal `order` array
  (a computed array locks canvas reordering); unlisted pages follow naturally.

  ```ts
  import type { PagesMeta } from "solidraw";
  export default { order: ["index", "about"] } satisfies PagesMeta;
  ```

- **Canvas round-trip:** saving JSX re-renders the canvas, and canvas edits
  write back only to **literal** prop values. Shapes whose props come from
  signals/expressions or `<For>` / `<Show>` / `.map()` cannot be edited on the
  canvas (edits snap back). Mix literal canvas-editable shapes and code-driven
  Solid components freely on the same page.
- **Bundled toolchain & assets:** SoliDraw bundles Vite, tldraw, React, and its
  server — keep them out of the project and add no `vite.config.*`. Reference
  editor-pasted images in `public/assets/` as `/assets/<file>` and leave those
  files to SoliDraw.

## Shapes

### `<mermaid>` (prefer when it fits)

Default to `<mermaid>` for flowcharts, architecture/system graphs, sequence,
state, ER, class, and Gantt diagrams — let Pele's layout engine place nodes and
route edges. Combine `<mermaid>` with native shapes (frames, notes, tables,
annotations) on the same page as needed.

- Takes Mermaid syntax as text children or `code`, and renders as one diagram
  at its natural size (not resizable).
- **Scoped CSS (`css` prop):** styles one diagram's SVG via Pele selectors and
  `--pele-*` variables:

  ```tsx
  <mermaid css={`
    :scope { --pele-accent: #e03131; }
    .pele-node[data-id="api"] rect { fill: var(--pele-accent); }
    .pele-edge path { stroke: #1971c2; }
  `}>{`flowchart LR
    api[API] --> db[(Database)]`}</mermaid>
  ```

  - `:scope` is the picture wrapper; `.pele` is Pele's SVG root (both set
    `--pele-*` without `!important`).
  - Pele measures text before CSS runs: changing `font-size`, `font-family`, or
    `letter-spacing` can overflow boxes.
  - Mermaid inline `style` / `classDef` overrides `css` unless you add
    `!important`.
  - `filter` / `box-shadow` do not bake into SVG export; document-global
    at-rules (`@keyframes`, `@property`, `@font-face`) are ignored inside `css`
    (define them in project CSS).

### Native shapes

Use native shapes when you need explicit spatial layout (wireframes, slides,
posters, dashboards), interactivity, per-element export, or visuals Mermaid
cannot express.

| Tag | Notes |
|-----|-------|
| `rect`, `ellipse`, `triangle`, `diamond`, `star` | Geo shortcuts (square-cornered; there is no `r` prop) |
| `geo` | Any other geo kind via `geo="hexagon"` etc. |
| `text`, `note` | Labels, rich text, sticky notes |
| `arrow` | `start` / `end` take a point, a `ref`, or `{ to: ref, …binding props }` |
| `line` | Polyline via `points` |
| `frame`, `group`, `stack` | Containers (`frame` takes `name`; `frame` flows only with `direction`; `stack` always flows) |
| `image`, `video` | Media via `src` |
| `bookmark`, `embed` | External URL via `url` |
| `table` | Atomic grid (`thead`, `tbody`, `tr`, `th`, `td`); see below |

- **Common props:** `x`, `y`, `rotation` (degrees), `opacity` (0–1),
  `isLocked`, `id`, `ref`; box shapes also take `w` / `h`.
- **Verbatim tldraw schema:** no prop aliases (`w` / `h`, `size`,
  `arrowheadStart` / `arrowheadEnd`). Text content on `text`, geo shapes,
  `note`, and `arrow` is JSX children or `richText` — never a `text` prop.
- **Rich text:** inside `<text>`, `<note>`, and geo labels, use
  `<b>`/`<strong>`, `<i>`/`<em>`, `<u>`, `<s>`/`<strike>`, `<a href>`,
  `<code>`, and `<br>`.
- **Text wrapping:** `<text>` hugs its content by default (`w="hug"` or omitted).
  `w="fill"` automatically sets `autoSize={false}` and wraps at the computed
  flow width; a numeric `w` in a flow container also fixes the width and wraps.
  Outside flow, legacy `<text autoSize={false} w={280}>` still wraps explicitly.
- **Bound arrows:** assign `ref={a}` / `ref={b}` on shapes and pass
  `start={a} end={b}` on `<arrow>` so the arrow stays bound when shapes move.

### Auto Layout (`<stack>` and flow `<frame>`)

Use `<stack>` (or `<frame direction="column" | "row">`) instead of manual
pixel arithmetic when composing cards, rows, and mixed content. Figma-style
props are shared by both:

```tsx
<frame direction="column" gap={16} padding={24} align="start" justify="start" w={960} h={420}>
  <text w="fill" size="xl"><b>Header</b></text>
  <stack direction="row" gap={12} w="fill" h="fill">
    <stack w="fill" h="fill" padding={16} color="light-red" fill="semi" dash="solid">
      <text w="fill"><b>Problem</b></text>
      <text w="fill" size="s">Body text wraps to the card width.</text>
    </stack>
    <stack w="fill" h="fill" padding={16} color="light-green" fill="semi" dash="solid">
      <text w="fill"><b>Fix</b></text>
      <text w="fill" size="s">Equal-width, equal-height cards fill the fixed frame.</text>
    </stack>
  </stack>
</frame>
```

- `direction`: `"column"` (default on `<stack>`) or `"row"`. A `<frame>` is
  freeform unless `direction` is set. `gap` defaults to `0`; `align` is
  `"start" | "middle" | "end"` (default `"start"`); `justify` is
  `"start" | "middle" | "end" | "space-between"` (default `"start"`).
- `padding`: `number`, `[vertical, horizontal]`, or `[top, right, bottom, left]`.
- `w` / `h`: a number (fixed), `"hug"` (fit content; default when omitted), or
  `"fill"`. On the cross axis `"fill"` fills the container's inner size; on the
  main axis `"fill"` siblings split the remaining space equally. In a `"hug"`
  parent a `"fill"` child fills up to the widest/tallest intrinsic sibling (or
  hugs itself if every child is `"fill"`).
- `<stack>` is transparent unless styled; `color`, `fill`, `dash`, `size`
  paint a card background/border exactly like `<rect>`.
- `<arrow>` children (and any child with explicit `x` or `y`) are excluded from
  flow: arrows overlay connectors, and explicit `x`/`y` means "ignore auto
  layout" (absolute inside the container, siblings close the gap). On the
  canvas, dragging a flow child writes literal `x`/`y` (detaching it);
  resizing writes literal `w`/`h` (keeping it in flow); select a detached
  child and click **Restore to auto layout** in the toolbar/context menu to
  delete its `x`/`y` and return it to flow. Layout geometry is derived; no
  manual `x`/`y`/`h` or `autoSize={false}` is needed for flow content.

### Tables

`<table>` is one atomic shape: `<tr>` (bare or inside `<thead>` / `<tbody>`),
`<th>` / `<td>` (accepts only `colSpan`; no `rowSpan`). Omit `h` (height tracks
wrapped rows); omit `w` for content width or set `w` to distribute columns
proportionally.

```tsx
<table x={40} y={40} w={420} labelColor="black" size="s">
  <thead><tr><th>Endpoint</th><th>Latency</th></tr></thead>
  <tr><td>Auth</td><td><text textAlign="end" color="green">12ms</text></td></tr>
  <tr><td><b>Search</b></td><td><text textAlign="end">30ms</text></td></tr>
</table>
```

Bare cells inherit the table's `labelColor` / `font` / `size`; wrap cell
content in `<text ...>` for per-cell alignment or style (`<th>` and `<thead>`
cells are bold with a tint of `color`).

### Style enums

Style props are typed as `string`, so typecheck accepts any string, but
out-of-enum values silently fall back to defaults. Hex, `rgb()`, and CSS colour
names all fall back — pick the nearest enum value.

| Prop | Valid values |
|------|--------------|
| `color`, `labelColor` | `black`, `grey`, `light-violet`, `violet`, `blue`, `light-blue`, `yellow`, `orange`, `green`, `light-green`, `light-red`, `red`, `white` |
| `fill` | `none`, `semi`, `solid`, `pattern`, `fill`, `lined-fill` |
| `dash` | `draw`, `solid`, `dashed`, `dotted`, `none` |
| `size` | `s`, `m`, `l`, `xl` |
| `font` | `draw`, `sans`, `serif`, `mono` |
| `align`, `textAlign`, `verticalAlign` | `start`, `middle`, `end` |
| `geo` | `rectangle`, `ellipse`, `triangle`, `diamond`, `pentagon`, `hexagon`, `octagon`, `star`, `rhombus`, `rhombus-2`, `oval`, `trapezoid`, `heart`, `cloud`, `x-box`, `check-box`, `arrow-up`, `arrow-down`, `arrow-left`, `arrow-right` |
| arrow `kind` | `arc`, `elbow` |
| `arrowheadStart`, `arrowheadEnd` | `none`, `arrow`, `triangle`, `square`, `dot`, `diamond`, `inverted`, `bar`, `pipe` |

## Interactivity

Shapes accept Solid pointer handlers (`onClick`, `onDblClick`, `onContextMenu`,
`onPointer*`) plus `onDragStart` / `onDrag` / `onDragEnd`, receiving
`SolidrawPointerEvent` (import type from `solidraw/jsx`) with page-space
`x` / `y`.

- `preventDefault()` on `pointerdown` suppresses tldraw's select/drag gesture;
  on `click` / `pointerup` it cancels the gesture and restores prior selection.
- `stopPropagation()` stops bubbling to ancestor frames/groups only; tldraw
  still sees the event.
- `onDrag*` tracks select-tool translation (not HTML5 drag-and-drop) and does
  not also fire `click`.
- Render live drag feedback on a **different** shape: the dragged shape's
  `x` / `y` belong to tldraw until pointer-up.
