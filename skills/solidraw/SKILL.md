---
name: solidraw
description: Use when the request mentions solidraw, or when creating, editing, checking, previewing, or exporting SoliDraw v2 scenes (`.tsx` pages using lowercase intrinsic tags `frame`, `row`, `col`, `grid`, `canvas`, `box`, `text`, `arrow`, `note`, `mermaid`, `table`, `tr`, `image`, `svg`, or `solidraw-jsx.d.ts`).
---

# SoliDraw v2 agent manual

SoliDraw turns SolidJS `.tsx` scenes into deterministic diagrams, SVG and PNG.
A single `solidraw` binary evaluates scenes with an embedded JS runtime and
Pele Mermaid renderer, solves layout, validates diagnostics and exports files
without a browser or dev server. Your `.tsx` files on disk are the single source
of truth.

## Workflow

1. Scaffold once with `solidraw init <dir>` (or `solidraw init --scratch` for
   the persistent scratchpad at `~/.solidraw/scratchpad`), then install the
   project's JavaScript packages (`solid-js` and `@solidjs/universal`).
2. Write layout-first TSX with the one-way schema below: compose with `<row>`,
   `<col>`, `<grid>`, `<frame>` and `<box>` instead of absolute coordinates
   (`<canvas>` is the only free-positioning container), and use `<mermaid>` for
   auto-laid-out diagrams. Give referenced elements stable public `id`s.
3. Run `solidraw check <path> --json` first. Fix every error and inspect warnings
   before exporting; checks take milliseconds.
4. Run `solidraw export <path> --format svg|png --out <file>` and inspect the
   result visually. Use `--element <id>` (or `<slug>#<id>`) for a focused crop.
5. Edit source and repeat. `solidraw open` is a pure interactive viewer and
   reference picker (`Cmd+L` or right-click, Inspect with `I`); it never modifies
   `.tsx` files.

## Commands

```bash
solidraw init [dir] [--scratch]
solidraw check [path] [--page <slug>] [--json] [--scratch]
solidraw export [path] [--page <slug>] [--element <id|slug#id>] \
  [--format png|svg] [--out <path>] [--padding <px>] [--theme light|dark] \
  [--scale <f32>] [--scratch]
solidraw open [path] [--page <slug>] [--scratch]
solidraw skill
```

- `path` is one `.tsx` scene file or a project directory containing `pages/`.
  With no path, `solidraw` uses `./.solidraw` when it exists, then the current
  directory.
- `--scratch` uses `~/.solidraw/scratchpad`; it must be initialized first and
  is never created implicitly. `--scratch` cannot be combined with `path`.
- `check` exits `0` when there are no errors, `1` for errors/diagnostics, `2`
  for bad arguments or selections. Duplicate ids, unresolved arrow/note
  references and `mermaid_error` are error-level. Overlaps, clipped text and
  frame overflow are warnings. `--json` prints one structured report covering
  every checked page.
- `export` defaults to PNG, light theme, padding 32 and scale 1. `--format` is
  inferred from the `--out` extension when omitted; a conflicting flag and
  extension exit `2`. Without `--out`, a path is created under the temp
  directory and printed. SVG ignores `--scale` with a warning.
- `open` launches the Rune desktop viewer as a pure interactive preview and
  reference picker; see Viewer below.

## Viewer

`solidraw open` opens a pure interactive Rune desktop viewer on an infinite
canvas. It reloads when a source file changes (showing an error banner while
keeping the last good frame), runs SolidJS handlers and timers in real time, and
never modifies `.tsx` files. The HUD has zoom controls, Fit, theme toggle,
Inspect, and page tabs when a project has multiple pages.

| Input | Behavior |
|-------|----------|
| `Cmd+L` / `Ctrl+L` | Copies compact references for the selection, or for the hovered element if nothing is selected; multiple references are newline-separated. |
| Right-click | Opens the element reference picker: Copy reference, Copy file:line, Copy selector (only with a public `id`), and Zoom to element. A scene `onContextMenu` that calls `preventDefault()` suppresses the menu. |
| `I` | Toggles Inspect mode: hover shows an outline, source label and layout-warning outlines; clicks select elements without firing scene handlers. |
| `Esc` | Closes the context menu, then exits Inspect mode. |
| Click / `Shift`+click / drag | Selects, toggles multi-selection, or draws a marquee on empty canvas. Outside Inspect, elements with click/press/drag handlers run those handlers instead of being selected. |
| Wheel or trackpad scroll | Pans the canvas; `Shift`+wheel pans horizontally, and `⌘`/`Ctrl`+wheel zooms at the cursor. |
| Pinch | Zooms at the cursor. |
| `Space`+drag, middle-drag | Pans the canvas. |
| `Shift+1`, double-click empty space | Fits the page. |
| `Shift+0`, `⌘0` / `Ctrl+0` | Zooms to 100%. |
| `Shift+2` | Zooms to the selection. |
| `+` / `-` | Zooms in or out. |

`Cmd+C` is not intercepted, so normal copy behavior stays unchanged. Compact
references look like:

```text
pages/index.tsx:12 (<box id="api">)
pages/index.tsx:6 (<mermaid id="request-path">, node "api")
index#api
```

## One way to create something

Each intent has exactly one authoring path; there are no legacy aliases or
overlapping tag roles. Content is children-only: put text and inline markup in
children, and use `src` only on `<image>`.

| Need | Use |
|------|-----|
| Flowchart, sequence, state, ER or other auto-laid-out graph | `<mermaid>` |
| Layout-only structure (draws no chrome) | `<row>`, `<col>`, `<grid>` |
| Titled, exportable section | `<frame>` |
| Card or shape | `<box>` with `<text>` children |
| Free positioning | `<canvas>`; only its direct children use `x`/`y` |
| Connector between SoliDraw elements | `<arrow>` |
| Callout | `<note anchor>` |
| Tabular data | `<table columns>` + `<tr>` |
| File asset | `<image src>` |
| Inline SVG markup | `<svg>` children |

## Canonical scene

```tsx
export const name = "Overview";

export default function Page() {
  return (
    <frame id="overview" title="Overview" pad={32} gap={24}>
      <mermaid id="request-path">{`
        flowchart LR
          client[Client] -->|request| api[API]
          api -->|query| db[(Database)]
      `}</mermaid>
      <box id="summary" fill="blue" pad={16} gap={4} w="fill">
        <text weight="bold">How it works</text>
        <text>The API is the only service that reads the database.</text>
      </box>
    </frame>
  );
}
```

Put the scene component in the default export. A page may also export a string
title with `export const name = "Overview";`.

## Primitives

All intrinsic tags are lowercase and DOM-free. Never access `window` or
`document`.

| Tag | Purpose / key props |
|-----|---------------------|
| `frame` | Titled artboard / exportable section: `title`, `w`, `h`, `pad`, `gap`, `align`, `justify`, `wrap`, `fill`, `stroke`. Content overflowing an explicit size warns. |
| `row` | Layout-only horizontal flex container: `gap`, `align`, `justify`, `wrap`, `w`, `h`. It draws no surface, border, padding or title. |
| `col` | Layout-only vertical flex container with the same props as `row`. |
| `grid` | Layout-only grid container: `cols` (count, `"auto"`, or `"<n>fr"` tokens), `gap`, `align`, `justify`, `wrap`, `w`, `h`. |
| `canvas` | The only free-positioning container; direct children use `x`/`y` in canvas coordinates; `pad`, `fill`, `stroke` and styled props. |
| `box` | Styled surface / shape / card: `shape` (`rect`, `pill`, `diamond`, `ellipse`, `cylinder`), `fill`, `stroke`, `color`, `radius`, `size`, `weight`, `font`, `pad`, `gap`, `align`, `justify`, `wrap`, `w`, `h`, and children for text/child primitives. |
| `text` | Text block: children, `size` (`s`/`m`/`l`/`xl`), `weight` (`normal`/`medium`/`bold`), `font` (`sans`/`mono`), `color`, `align` (inside its box or table cell), `w`, `h`. |
| `arrow` | Connector: required `from`/`to` (public id or `[x,y]`), `fromPort`/`toPort` (`top`/`right`/`bottom`/`left`/`center`), `route` (`straight`/`elbow`/`curve`; `elbow` has crisp corners), `startHead`/`endHead` (`none`/`arrow`/`triangle`/`circle`/`diamond`/`bar`), `label`, `bend`, `waypoints` (`[x,y]` tuples), and styled props. No children. |
| `note` | Callout anchored beside an element: required `anchor` public id, `title`, `side` (`top`/`right`/`bottom`/`left`/`center`; auto-chosen if omitted), `gap`, `pad`, `align`, `justify`, `wrap`, styled text props and text children. No `x`/`y`. Missing or invalid anchors are errors. |
| `mermaid` | Mermaid diagram rendered by embedded Pele: source as children only, preferably a template literal (``<mermaid>{`flowchart LR\n A --> B`}</mermaid>``); optional `css` scoped to the diagram, `w`, `h` (one explicit dimension scales proportionally), common layout props and events. No per-project `pele` dependency. |
| `table` | Auto-height Taffy Grid table: required `columns` (`ColumnDef[]`: optional `label`, `w` px/`"auto"`/`"<n>fr"`, `align`, `font`, `weight`, `color`), `title`, `w`, `striped`, `borders` (`rows`/`grid`/`none`), `fill`, `stroke`. Column labels synthesize a bold header row; omitting all labels gives a headerless table. Children are `tr` rows only. |
| `tr` | Table row: direct children are any primitive cells with optional `colSpan`/`rowSpan`; `footer`, `section`, `fill`, `id`, `ref` and pointer events. |
| `image` | File image asset: required `src` project-relative path (including `.svg`) or safe data URI; `w`, `h` and styled props. Remote URLs are not fetched during export. |
| `svg` | Inline SVG markup via children only, e.g. `<svg w={64} h={64}>{'<circle cx="32" cy="32" r="16" />'}</svg>`; `w`, `h` and styled props. |

## Common props

| Prop | Values / behavior |
|------|-------------------|
| `id` | Public page-local string used by `--element` and by arrow/note references; duplicate ids are errors. |
| `x`, `y` | Free-positioning coordinates honored only for direct `<canvas>` children; notes do not accept them. |
| `w`, `h` | Number pixels, `"fill"`, `"hug"`, or `"<n>%"`. |
| `pad` | Number, `[vertical, horizontal]`, or `[top, right, bottom, left]`; defaults `12` frame/note, `8` box, `0` canvas, and `10`/`6` horizontal/vertical table text insets. Layout-only `row`/`col`/`grid` ignore pad. |
| `gap`, `align`, `justify`, `wrap`, `cols` | Flex/grid layout controls (`cols` for `<grid>`); align `start`/`center`/`end`/`stretch`/`baseline`; justify `start`/`center`/`end`/`between`/`around`/`evenly`. |
| `fill`, `stroke`, `color` | Palette names `gray`/`red`/`orange`/`yellow`/`green`/`teal`/`blue`/`violet`/`pink`, plus `black`/`white`/`transparent` and `#rgb`/`#rrggbb`/`#rrggbbaa`. |
| `radius`, `size`, `weight`, `font` | Box corner radius and typography tokens: `size` `s`/`m`/`l`/`xl`, `weight` `normal`/`medium`/`bold`, `font` `sans`/`mono`. |
| `opacity`, `rotation` | `0..=1` opacity and degrees around the element center. |
| `title`, `shape`, `label` | Frame/table/note title, box silhouette, and `<arrow>` label only. |
| `from`, `to`, `fromPort`, `toPort`, `route`, `startHead`, `endHead`, `bend`, `waypoints` | Arrow endpoints (`id` or `[x,y]`), ports, routing (`straight`/`elbow`/`curve`), caps (`none`/`arrow`/`triangle`/`circle`/`diamond`/`bar`), curve bend, and explicit point list. |
| `anchor`, `side`, `colSpan`, `rowSpan` | Required `<note>` attachment and optional table cell spans on direct `<tr>` children (`>= 1`). |
| `columns`, `striped`, `borders`, `footer`, `section` | Table column definitions, body-row striping, divider style (`rows`/`grid`/`none`), and footer/section row markers. |
| `src`, `css` | `<image>` asset source; author CSS scoped to a `<mermaid>` diagram. |
| `data-overlay` | Boolean or `"false"`/string marker suppressing overlap warnings for an intentional overlay on that element (or all of a `<canvas>`'s content). |
| `ref`, `data-*` | Opaque Solid refs and extra non-semantic attributes. |

Pointer/event props use canonical camelCase spellings (`onClick`, `onDblClick`,
`onPointer*`, `onContextMenu`, `onDrag*`) and accept `fn` or `[fn, data]`
(`fn(data, event)`). Event payloads expose target/current node ids, scene
coordinates, button/modifier state, `preventDefault()` and `stopPropagation()`.
Handlers are dispatched by the viewer; `check` and `export` render the initial
state only. Suppress an intentional overlap with `data-overlay` on the element or
its containing `<canvas>`.

## Mermaid CSS

`<mermaid>` source is passed as children, usually a template literal. `css` is
scoped to the diagram and applied after Pele's light/dark `--pele-*` variables:

```tsx
<mermaid
  id="arch"
  css={`
    :scope { --pele-accent: #e03131; }
    .pele-node[data-id="api"] rect { fill: #dbe4ff; stroke: var(--pele-accent); }
  `}
>{`flowchart LR
  api[API] --> db[(Database)]`}</mermaid>
```

Target Mermaid nodes with `.pele-node[data-id="…"]`. `<arrow>` and `<note>`
anchor to SoliDraw elements (the `<mermaid>` id or an enclosing frame), not to
Mermaid sub-elements. Empty or invalid source reports `mermaid_error`.

## Pages and projects

Pages live at `pages/<slug>.tsx` or `pages/<slug>/index.tsx` and default-export
the scene. `pages/_meta.ts` orders pages with a literal slug array:

```ts
export default { order: ["overview", "architecture"] };
```

Ordered pages come first; unlisted pages follow in natural order. Without
`--page`, the first page in project order is selected. Page selectors accept a
slug, a unique display name, or a zero-based index. Projects need real
`solid-js` and `@solidjs/universal` packages in `node_modules` (run `npm install`
after `solidraw init`). `solidraw init` scaffolds a `<frame>` starter with a
`<mermaid>` diagram and summary `<box>`; it also writes `solidraw-jsx.d.ts` and a
`tsconfig.json` mapping JSX to it for `tsc --noEmit`.

## Diagnostics

- `duplicate_id` (error): an `id` was reused; references resolve to the first.
- `unresolved_reference` (error): arrow `from`/`to`/`waypoints` or note `anchor`
  is missing, malformed, points at an arrow, or forms a note anchor cycle. Notes
  require a valid `anchor`.
- `mermaid_error` (error): `<mermaid>` source is empty or Pele cannot parse or
  render it.
- `overlapping_nodes` (warning): unrelated drawn elements cover each other.
- `clipped_text` (warning): text extends past its box.
- `frame_overflow` (warning): content escapes a `<frame>` with an explicit size.

Notes and arrows that are direct children of a `<frame>` may paint outside its
bounds; a note nested deeper inside another container is clipped to that frame.
Anchor callouts that should sit outside to the frame's public id, and inspect
the exported image visually because clipping is not always diagnosed. Check with
`--json` and treat all errors and unintended warnings as failures before export.
