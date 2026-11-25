import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function body(file: string) {
  return readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").trim();
}

describe("solidraw/jsx", () => {
  it("matches the plugin intrinsic map", () => {
    const plugin = body(path.resolve("packages/vite-plugin-solidraw/jsx.d.ts"));
    const cli = body(path.resolve("packages/solidraw/jsx.d.ts"));
    expect(cli).toBe(plugin);
    expect(cli).toContain("export namespace JSX");
    expect(cli).not.toContain('declare module "solid-js"');
  });
});
