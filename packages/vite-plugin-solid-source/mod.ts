/**
 * Deno entry for `@solidraw/vite-plugin-solid-source`.
 *
 * A member with both manifests is resolved per toolchain: Deno reads this
 * package's `deno.json` and lands here, while npm (and therefore Vite or a
 * project's own `vite.config.ts`) keeps reading `package.json` and lands on
 * `./index.js`. The transform lives once in `index.js`; this entry is the
 * Deno-facing surface of the package.
 */
export { solidrawSourcePlugin } from "./index.js";
