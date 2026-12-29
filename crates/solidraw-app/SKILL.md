# SoliDraw v2 agent manual

SoliDraw v2 turns SolidJS TSX into a deterministic, headless scene. Scenes are
plain `.tsx` files on disk; the standalone `solidraw` binary evaluates them with
an embedded QuickJS runtime, solves layout, validates diagnostics and exports
SVG/PNG without Vite, Node, a browser, or a daemon.

## Commands

```bash
solidraw init [dir] [--scratch]
solidraw check [path] [--page <slug>] [--json]
solidraw export [path] [--page <slug>] [--element <id|slug#id>] \
  [--format png|svg] [--out <path>] [--padding <px>] [--theme light|dark] [--scale <f32>] [--scratch]
solidraw skill
```

- `path` is either one `.tsx` scene file or a project directory containing
  `pages/`. With no path, `solidraw` uses `./.solidraw` when it exists, then the
  current directory.
- `--scratch` uses the persistent scratchpad at `~/.solidraw/scratchpad`.
  Initialize it with `solidraw init --scratch`; it is never created implicitly.
- `check` exits non-zero when any error-level diagnostic exists (unresolved
  references or duplicate ids). Overlaps, clipped text and frame overflow are
  warnings. `--json` prints one structured report; without `--page`, every page
  is checked.
- `export` defaults to PNG, light theme, padding 32 and scale 1. `--format` is
  inferred from the `--out` extension when omitted. Without `--out`, the binary
  writes to a fresh directory under the system temp directory and prints the
  absolute output path.
- `--element <id>` exports one element with that public `id` on the selected
  page. `--element <slug>#<id>` selects that page implicitly.
- `solidraw skill` prints this manual.

## Pages and projects

Pages live at `pages/<slug>.tsx` or `pages/<slug>/index.tsx`, default-exporting
the scene component. A page may also export a string title:

```tsx
export const name = "Overview";
```

`pages/_meta.ts` orders pages with a literal slug array:

```ts
export default { order: ["overview", "architecture"] };
```

Ordered pages come first; unlisted pages follow in natural order. Pages without
`--page` export the first page in project order. Projects need real `solid-js`
and `@solidjs/universal` packages installed in `node_modules` (for example with
`npm install` after `solidraw init`).

## Authoring scenes

Intrinsic v2 tags are `row`, `col`, `grid`, `flow`, `frame`, `canvas`, `box`,
`text`, `arrow`, `table` (`thead`, `tbody`, `tr`, `th`, `td`), `note`, `svg`,
and `image`. Use `id` for public element selection, layout props such as `w`,
`h`, `gap`, `pad`, `direction`, `align`, `justify`, and text/style props `fill`,
`stroke`, `color`, `size`, `weight`, `font`, `label`, `title`.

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

Arrows use `from`/`to` public ids or points. Notes use `anchor` with a public id.
Keep ids unique per page. Prefer explicit layout containers over overlapping
absolutely positioned boxes. Scenes are DOM-free: never access `window` or
`document`.

## Recommended loop

1. Run `solidraw init <dir>` or `solidraw init --scratch` for a starter project.
2. Edit `pages/<slug>.tsx` or a single `.tsx` scene.
3. Run `solidraw check <path> --json` and fix every error-level diagnostic and
   any unintended warning.
4. Export and inspect the result:
   `solidraw export <path> --format svg --out out.svg` or PNG with `--scale 2`.
5. Use `--element <id>` for a focused crop and iterate until clean.
