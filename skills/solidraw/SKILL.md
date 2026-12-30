---
name: solidraw
description: Use when the request mentions solidraw, or when creating, editing, checking, previewing, or exporting SoliDraw v2 scenes (`.tsx` pages using the lowercase `row`/`col`/`flow`/`box`/`text` primitives or `solidraw-jsx.d.ts`).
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
2. Write layout-first TSX: compose with `<row>`, `<col>`, `<grid>` and `<flow>`
   instead of absolute coordinates. Give referenced elements stable public `id`s.
3. Run `solidraw check <path> --json` first. Fix every error and inspect warnings
   before exporting; checks take milliseconds.
4. Run `solidraw export <path> --format svg|png --out <file>` and inspect the
   result visually. Use `--element <id>` (or `<slug>#<id>`) for a focused crop.
5. Edit source and repeat. Scene edits can be literal and live: the desktop
   viewer will patch literal source in place, while code-owned expressions stay
   read-only there.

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
    <flow id="system" direction="right" pad={32}>
      <box id="client" label="Client" />
      <row id="services" gap={24}>
        <box id="api" label="API" />
        <box id="worker" label="Worker" />
      </row>
      <box id="db" shape="cylinder" label="Database" />
      <arrow from="client" to="services" label="request" />
      <arrow from="services" to="db" label="query" />
    </flow>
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
| `row`, `col` | Horizontal/vertical flex containers: `gap`, `pad`, `align`, `justify`, `wrap`, `w`, `h`, styles. |
| `grid` | Grid container: `cols` (count, `"auto"`, `"1fr"` tokens), `gap`, `pad`, `align`, `justify`. |
| `flow` | Ranked graph layout: `direction` (`right`/`down`/`left`/`up`, or `LR`/`TB`), `gap`, `rankGap`, `pad`. Arrows between children define ranks. |
| `frame` | Sized titled container (`title`, `w`, `h`, `pad`, `gap`); content overflowing an explicit size warns. |
| `canvas` | Free-positioning container; children use `x`/`y` in canvas coordinates. |
| `box` | Shapeable node: `shape` (`rect`, `pill`, `diamond`, `ellipse`, `cylinder`), `label` or text children, `fill`, `stroke`, `radius`, `size`, `weight`, `font`, `gap`, `pad`, `align`, `justify`. |
| `text` | Text block: children, `size` (`s`/`m`/`l`/`xl` or px), `weight` (`normal`/`medium`/`bold` or number), `font` (`sans`/`serif`/`mono`/`hand`), `color`, `align` (table cells only), `w`, `h`. |
| `arrow` | Connector: `from`/`to` (public id, `{x,y}`, or `[x,y]`), `fromPort`/`toPort`, `route` (`straight`/`elbow`/`curve`/`ortho`), `startHead`/`endHead`, `label`, `bend`, `waypoints`. No children. |
| `table` | Auto-height table with `thead`/`tbody`/`tr`/`th`/`td`; `title`, `w`, `pad`, text styles inherited by cells. Cells accept `colSpan`, `align`, `color`, `fill`, `stroke`, `size`, `weight`, `font`. |
| `note` | Callout anchored beside an element (`anchor` id, `side` top/right/bottom/left), or free in layout; `title`, text children, layout props. |
| `svg` | Inline SVG or image: `code` markup, `src` project-relative path/data URI, or text children fallback; `w`, `h`. |
| `image` | Local image: `src` project-relative path or data URI; `w`, `h`. Remote URLs are not fetched during export. |

Common layout props: `id`, `x`, `y`, `dx`, `dy`, `w`, `h`, `opacity`,
`rotation`, `ref`. Lengths are numbers, `"fill"`, `"hug"` or `"<n>%"`.
`pad` is a number, `[vertical, horizontal]` or `[top, right, bottom, left]`.
Palette colors: `gray`, `red`, `orange`, `yellow`, `green`, `teal`, `blue`,
`violet`, `pink`, plus `black`, `white`, `transparent` and hex colors.
Events use Solid handler props (`onClick`, `onclick`, `on:click`, array form
`[fn, data]`, pointer and drag handlers). Handlers run during the initial scene
render only when triggered by the viewer; they are not written back to source.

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
- `unresolved_reference` (error): arrow `from`/`to` or note `anchor` is missing,
  malformed, points at an arrow, or forms a note anchor cycle.
- `overlapping_nodes` (warning): unrelated drawn elements cover each other.
- `clipped_text` (warning): text extends past its box.
- `frame_overflow` (warning): content escapes a `<frame>` with an explicit size.

Suppress an intentional overlap with `data-overlay` on the element or its
containing `<canvas>`. Check with `--json` and treat all errors and unintended
warnings as failures before export.

## Source writeback

The `solidraw-tsx` patch engine performs canvas-to-source edits as exact
byte-span replacements, preserving surrounding formatting and comments. A batch
uses source spans from the original file, targets one file, applies atomically,
lets the last write to a prop win and re-parses the result. Supported edits:

- set/remove a **literal** prop on a literal JSX element;
- reorder static element children of a layout container;
- detach a static node into a `<canvas>` (sets `x`/`y`, removes `dx`/`dy`);
- replace literal text children on `box`, `text`, `note`, `th` or `td`;
- insert a static child into a layout container or table section/row, adding a
  readable unique `id` when absent;
- delete a static literal node.

Code-owned constructs are refused: component tags, elements inside dynamic
expressions (`For`, `Show`, `.map()`), non-literal props, spreads, dynamic text
and dynamic children. `solidraw open` uses the patcher for desktop canvas edits;
`check` and `export` never change source.
