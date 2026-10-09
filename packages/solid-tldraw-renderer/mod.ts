/**
 * Deno entry for `@solidraw/renderer`.
 *
 * A member with both manifests is resolved per toolchain: Deno reads this
 * package's `deno.json` and lands here, while npm keeps reading `package.json`
 * and lands on the built ESM bundle in `dist/`. The runtime lives once in
 * `src/index.ts`, so the Deno side needs no build step.
 */
export * from "./src/index.ts";
