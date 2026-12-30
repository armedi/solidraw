---
name: solidraw
description: Use when the request mentions solidraw, or when creating, editing, checking, previewing, or exporting SoliDraw v2 scenes (`.tsx` pages using the lowercase `row`/`col`/`grid`/`frame`/`canvas`/`box`/`text` primitives or `solidraw-jsx.d.ts`).
---

# SoliDraw v2 agent manual

SoliDraw turns SolidJS `.tsx` scenes into deterministic diagrams, SVG and PNG.
A single `solidraw` binary evaluates scenes with an embedded JS runtime, solves
layout, validates diagnostics and exports files without a browser or dev server.
Your `.tsx` files on disk are the single source of truth.

## Workflow

1. Scaffold once with `solidraw init <dir>` (or `solidraw init --scratch` for
   the persistent scratchpad at `~/.solidraw/scratchpad`), then install the
   project's JavaScript packages (`solid-js` and `@solidjs/universal`).
2. Write layout-first TSX: compose with `<row>`, `<col>`, `<grid>`, `<frame>` and
   `<box>` instead of absolute coordinates (`<canvas>` is the only free-positioning
   container). Give referenced elements stable public `id`s.
3. Run `solidraw check <path> --json` first. Fix every error and inspect warnings
   before exporting; checks take milliseconds.
4. Run `solidraw export <path> --format svg|png --out <file>` and inspect the
   result visually. Use `--element <id>` (or `<slug>#<id>`) for a focused crop.
5. Edit source and repeat. The desktop viewer is read-only: it previews changes
   and dispatches events but never modifies `.tsx` files.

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
  for bad arguments or selections. Duplicate ids and unresolved arrow/note
  references are errors. Overlaps, clipped text and frame overflow are warnings.
  `--json` prints one structured report covering every checked page.
- `export` defaults to PNG, light theme, padding 32 and scale 1. `--format` is
  inferred from the `--out` extension when omitted; a conflicting flag and
  extension exit `2`. Without `--out`, a path is created under the temp
  directory and printed. SVG ignores `--scale` with a warning.
- `open` launches the native Rune desktop canvas viewer: infinite pan/zoom
  (wheel/pinch zoom at cursor, space/middle-drag pan, `0`/`1` fit), page tabs,
  theme toggle, box/arrow/click selection, SolidJS event dispatch and live file
  reload with an error banner that keeps the last good frame visible.

## Canonical scene

```tsx
export const name = "Overview";

export default function Overview() {
  return (
    <frame id="system" title="Overview" pad={32} gap={24}>
      <row id="layers" gap={96} align="center">
        <box id="client" fill="blue">
          <text>Client</text>
        </box>
        <col id="services" gap={12}>
          <box id="api">
            <text>API</text>
          </box>
          <box id="worker">
            <text>Worker</text>
          </box>
        </col>
        <box id="db" shape="cylinder">
          <text>Database</text>
        </box>
      </row>
      <arrow from="client" to="api" label="request" />
      <arrow from="worker" to="db" label="query" />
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
| `row`, `col` | Layout-only horizontal/vertical flex containers: `gap`, `align`, `justify`, `wrap`, `w`, `h`. They draw no surface, border, padding, or title. |
| `grid` | Layout-only grid container: `cols` (count, `"auto"`, `"1fr"` tokens), `gap`, `align`, `justify`, `wrap`, `w`, `h`. |
| `frame` | Titled artboard / exportable section: `title`, `w`, `h`, `pad`, `gap`, `align`, `justify`, `wrap`, `fill`, `stroke`. Content overflowing an explicit size warns. |
| `canvas` | The only free-positioning container; direct children use `x`/`y` in canvas coordinates. |
| `box` | Styled surface / shape / card: `shape` (`rect`, `pill`, `diamond`, `ellipse`, `cylinder`), `fill`, `stroke`, `radius`, `pad`, `gap`, `align`, `justify`, `wrap`, `w`, `h`, and children only. It accepts no `label`; put text in children. |
| `text` | Text block: children, `size` (`s`/`m`/`l`/`xl`), `weight` (`normal`/`medium`/`bold`), `font` (`sans`/`mono`), `color`, `align` (inside its box or table cell), `w`, `h`. |
| `arrow` | Connector: `from`/`to` (public id or `[x,y]`), `fromPort`/`toPort`, `route` (`straight`/`elbow`/`curve`), `startHead`/`endHead`, `label`, `bend`, `waypoints` (`[x,y]` tuples). `elbow` has crisp corners. No children. |
| `table` | Taffy Grid table with required `columns` (`ColumnDef[]`: `label`, `w`, `align`, `font`, `weight`, `color`), `title`, `w`, `striped`, `borders` (`rows`/`grid`/`none`). Column labels synthesize a bold header row; all labels omitted gives a headerless table. Rows are `<tr>` elements whose direct children are any primitive cell with optional `colSpan`/`rowSpan`; row props `footer`/`section`/`fill`. |
| `note` | Callout anchored beside an element: `anchor` (required public id), `side` (top/right/bottom/left), `title`, text children, layout props. Missing or invalid anchors are errors. |
| `svg` | Inline SVG markup via children only, e.g. `<svg w={64} h={64}>{'<circle cx="32" cy="32" r="16" />'}</svg>`; `w`, `h`. |
| `mermaid` | Mermaid diagram rendered by embedded Pele: source as children only, preferably a template literal (``<mermaid>{`flowchart LR\n A --> B`}</mermaid>``); optional `css` scoped to the diagram and `w`/`h`; no per-project `pele` dependency. |
| `image` | External project-relative image path (including `.svg`) or safe data URI via `src`; `w`, `h`. Remote URLs are not fetched during export. |

Common layout props: `id`, `w`, `h`, `opacity`, `rotation`, `ref`. `x` and `y`
are honored only for direct children of `<canvas>`. Lengths are numbers,
`"fill"`, `"hug"` or `"<n>%"`. `pad` is a number, `[vertical, horizontal]` or
`[top, right, bottom, left]`. Palette colors: `gray`, `red`, `orange`, `yellow`,
`green`, `teal`, `blue`, `violet`, `pink`, plus `black`, `white`, `transparent`
and hex colors. Events use canonical camelCase Solid handler props (`onClick`,
`onDblClick`, `onPointer*`, `onContextMenu`, `onDrag*`, array form `[fn, data]`).
Handlers run during the initial scene render only when triggered by the viewer.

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
after `solidraw init`). `solidraw init` also writes `solidraw-jsx.d.ts` and a
`tsconfig.json` mapping JSX to it for `tsc --noEmit`.

## Diagnostics

- `duplicate_id` (error): an `id` was reused; references resolve to the first.
- `unresolved_reference` (error): arrow `from`/`to`/`waypoints` or note `anchor`
  is missing, malformed, points at an arrow, or forms a note anchor cycle. Notes
  require a valid `anchor`.
- `overlapping_nodes` (warning): unrelated drawn elements cover each other.
- `clipped_text` (warning): text extends past its box.
- `frame_overflow` (warning): content escapes a `<frame>` with an explicit size.

Suppress an intentional overlap with `data-overlay` on the element or its
containing `<canvas>`. Check with `--json` and treat all errors and unintended
warnings as failures before export.
