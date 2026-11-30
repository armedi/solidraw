# vite-plugin-solidraw

The Vite plugin behind [SoliDraw](https://github.com/armedi/solidraw). It renders Solid JSX onto a [tldraw](https://tldraw.dev) canvas through a custom `@solidjs/universal` renderer and syncs edits both ways:

- **canvas → code**: moves, resizes, style changes, text edits, z-order, inserts, and deletes are spliced into your source with formatting and comments kept;
- **code → canvas**: saving a file reconciles the canvas in place over Vite HMR, keeping shape ids, selection, and camera.

## You probably want `solidraw` instead

This package is an internal dependency of the [`solidraw`](https://www.npmjs.com/package/solidraw) CLI. The CLI starts Vite with this plugin from its own install, so a SoliDraw project needs no `vite.config` and no dependency other than `solid-js`:

```bash
npm create solidraw@latest my-drawing
```

Install `vite-plugin-solidraw` directly only if you are building your own tooling on top of it. Its options and module layout are not a stable public API yet and may change in any release. `solidraw` always depends on the exact matching plugin version.

## What's inside

| Export | Contents |
|--------|----------|
| `vite-plugin-solidraw` | The Vite plugin: JSX tagging transform, Solid compilation (`@solidjs/vite-plugin`, universal mode), dev API middleware, HMR |
| `vite-plugin-solidraw/renderer` | Solid universal renderer that turns JSX into tldraw shapes |
| `vite-plugin-solidraw/jsx` | Intrinsic-element types for the SoliDraw tags (re-exported as `solidraw/jsx`) |

The prebuilt editor UI (tldraw's default UI, compiled with React) and the headless export client ship in `dist/`.

## Requirements

- Node.js `>= 22.12.0`
- Peer dependencies: `vite` `^8`, `solid-js` `^2.0.3`

## Documentation

See the [repository README](https://github.com/armedi/solidraw#readme) for tags, events, pages, and how the sync works.

## License

[MIT](./LICENSE) © Armedi

This package depends on [tldraw](https://github.com/tldraw/tldraw) and `@tldraw/editor`, which are **not** MIT. They are copyright tldraw, Inc. and licensed under the [tldraw license](https://github.com/tldraw/tldraw/blob/main/LICENSE.md). It allows use in development environments. Production use, meaning deploying a tldraw-based editor to end users, requires a license key from [tldraw](https://tldraw.dev). The MIT license above covers only SoliDraw's own code.
