# solidraw

Edit **SolidJS** JSX visually on a [tldraw](https://tldraw.dev) canvas. Your `.tsx` files are the drawing: move, resize, or restyle a shape in the editor and SoliDraw writes the change back into your JSX. Save the JSX and the canvas updates in place.

This package is the `solidraw` CLI. It bundles Vite, the Solid compiler, React, and tldraw, so your project needs only `solid-js`.

## Quick start

```bash
npm create solidraw@latest my-drawing
cd my-drawing
npm install
npm run dev        # solidraw open
```

Or use it on an existing project:

```bash
npm install solid-js
npm install -D solidraw
npx solidraw open
```

## A page

Each file under `pages/` is one tldraw page. Layout uses explicit `x` / `y` / `w` / `h`. There is no DOM or CSS.

```tsx
// pages/index.tsx
export default function Page() {
  let api;
  let db;
  return (
    <frame name="Architecture" w={800} h={400}>
      <rect ref={api} x={40} y={80} w={200} h={100} color="blue" fill="semi">API</rect>
      <rect ref={db} x={520} y={80} w={200} h={100} color="green" fill="semi">Postgres</rect>
      <arrow start={api} end={db} />
      <mermaid x={40} y={240}>{`flowchart LR
  UI --> API --> DB`}</mermaid>
    </frame>
  );
}
```

## Commands

| Command | What it does |
|---------|--------------|
| `solidraw open [dir]` | Start the editor dev server and open it in a browser (`--no-open`, `-p/--port`, `--host`, `--page <selector>`) |
| `solidraw export [dir]` | Render pages or elements to PNG/SVG without opening a window. stdout is only the written file paths |
| `solidraw upgrade [dir]` | Upgrade `solidraw` to `latest` and sync the `solid-js` peer range |
| `solidraw skill` | Print a self-contained manual for coding agents |

Run `npx solidraw <command> --help` for every flag.

`open` and `export` use an explicit directory first, then `./.solidraw` if it is a directory, then `.`. Pass `.` to select the current directory explicitly.

`--scratch` on `open`, `export`, or `upgrade` targets the global project at `~/.solidraw/scratchpad`; it cannot be combined with `[dir]`. Initialize it with:

```bash
npm create solidraw@latest -- --scratch --no-interactive --no-immediate
```

Export needs a Chromium. It uses `SOLIDRAW_CHROMIUM`, a Playwright browser, or a system Chrome/Edge. To install one:

```bash
npx playwright@1.64.0 install chromium
```

## TypeScript

`solidraw` also provides the JSX types for the SoliDraw tags (`rect`, `text`, `frame`, `arrow`, `mermaid`, …):

```ts
// solidraw-env.d.ts
/// <reference types="solidraw/jsx" />
```

```json
{ "compilerOptions": { "jsx": "preserve", "jsxImportSource": "solidraw", "strict": true, "types": [] } }
```

Projects made with `create-solidraw` already have this set up.

Props are typed from `@tldraw/tlschema` (the same schema the canvas stores),
so `solidraw` declares `@tldraw/tlschema` as a dependency and consumer
typechecking resolves it from `solidraw`'s own install.

## Agents

```bash
npx skills add armedi/solidraw   # pointer skill
npx solidraw skill               # the full manual it defers to
```

## Requirements

- Node.js `>= 22.12.0`
- `solid-js` `^2.0.3` in the project

## Documentation

Full reference, covering tags, events, pages, export selectors, and how the sync works, is in the [repository README](https://github.com/armedi/solidraw#readme).

## License

[MIT](./LICENSE) © Armedi

SoliDraw uses [tldraw](https://github.com/tldraw/tldraw), which is **not** MIT. tldraw is copyright tldraw, Inc. and is licensed under the [tldraw license](https://github.com/tldraw/tldraw/blob/main/LICENSE.md). SoliDraw runs tldraw only in a local development server, which that license permits. If you deploy a tldraw-based editor to end users, you need a license from [tldraw](https://tldraw.dev).
