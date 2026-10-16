# SoliDraw

SoliDraw is a **Vite plugin** for visually editing **SolidJS** UI code. Your `.tsx` files on disk are the single source of truth: `vite dev` renders your Solid scene onto a **tldraw** (^3.15) canvas (through a custom `solid-js/universal` renderer), using **tldraw's own default UI** (toolbar, style panel, menus, shortcuts). Edits flow both ways:

- **canvas → code**: move, resize, rotate, style panel, text editing, z-order, toolbar creation, grouping, arrow bindings, duplicate/paste (new elements), delete;
- **code → canvas**: save in your editor and the canvas reconciles **in place** over Vite HMR (same shapes, selection and camera kept).

## JSX tags (native tldraw shapes)

Convenience geo tags map to tldraw `geo` with a fixed `geo` kind; use `<geo geo="…">` for any kind. `<rect>` is native **geo** (`geo="rectangle"`). Corner radius **`r` is not supported** on native geo (ignored); use a plain rectangle or accept square corners.

| Tag | Maps to | Main props (literal-only from canvas) |
|-----|---------|----------------------------------------|
| `rect`, `ellipse`, `triangle`, `diamond`, `star`, … | `geo` | `x y w h rotation opacity color labelColor fill dash size font align verticalAlign growY scale url` + text via `text` or children |
| `geo` | `geo` | above + **`geo`** kind |
| `text` | `text` | `x y text/w/h autoSize scale color size/fontSize font textAlign rotation opacity` |
| `note` | `note` | `x y w h text scale color labelColor size font align verticalAlign growY url fontSizeAdjustment` |
| `arrow` | `arrow` | `x y start end` (point or **ref**), `bend text kind color fill dash size font labelColor arrowheadStart arrowheadEnd labelPosition scale rotation opacity` |
| `line` | `line` | `x y points[] color dash size spline scale rotation opacity` |
| `draw` | `draw` | `x y segments[] color fill dash size scale isComplete isClosed isPen rotation opacity` |
| `highlight` | `highlight` | `x y segments[] color size scale isComplete isPen rotation opacity` |
| `frame` | `frame` | `name x y w h rotation opacity color` + children |
| `group` | `group` | `x y rotation opacity` + children |
| `image` | `image` | `x y w h src/url altText playing flipX flipY rotation opacity` |
| `video` | `video` | `x y w h src/url altText playing autoplay time rotation opacity` |
| `bookmark` | `bookmark` | `x y w h url rotation opacity` |
| `embed` | `embed` | `x y w h url rotation opacity` |

Shared on all tags: `x`, `y`, `rotation` (full precision degrees in source), `opacity`, `isLocked`, optional `meta` (JSON primitives merged into shape meta, never overwriting SoliDraw keys).

### Arrow `ref` bindings

Declare refs on target shapes, then point arrows at them:

```tsx
let a;
let b;
<rect ref={a} x={40} y={40} w={80} h={60} />
<rect ref={b} x={200} y={40} w={80} h={60} />
<arrow start={a} end={b} />
```

Code → canvas creates tldraw arrow **bindings**. Canvas → code: rebinding writes `start={refName}` / `end={refName}`; if the target had no ref, SoliDraw adds `let refName;` and `ref={refName}` on that element. Unbinding writes a `{x,y}` point literal.

### Assets

`image` / `video` use `src` (or `url`). Pasted or dropped files can be saved under `public/solidraw-assets/` via the dev API (`saveAsset`).

## Use it in a Solid project

```bash
pnpm add -D vite vite-plugin-solidraw
pnpm add solid-js
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import solidraw from "vite-plugin-solidraw";

export default defineConfig({
  plugins: [solidraw({ entry: "src/App.tsx" })],
});
```

See `examples/basic/src/jsx.d.ts` for full typings and `examples/basic/src/App.tsx` for a shape gallery.

## This repository

| Path | What |
|------|------|
| `packages/vite-plugin-solidraw/` | Plugin, renderer, client, server AST tools |
| `examples/basic/` | Demo Solid project |
| `e2e/` | Playwright tests |

```bash
pnpm install
pnpm dev          # plugin build + example → http://localhost:5173/
pnpm test         # vitest
pnpm build
pnpm test:e2e
pnpm typecheck
```

Only **literal** props can be changed from the canvas; computed props are refused and the canvas snaps back.
