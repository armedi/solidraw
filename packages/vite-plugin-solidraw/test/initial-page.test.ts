import { describe, expect, it } from "vitest";
import solidraw from "../src/index.ts";

const ENTRY_ID = "\0solidraw-entry";

function entryCode(initialPage?: string): string {
  const plugin = solidraw(initialPage === undefined ? {} : { initialPage }).find((p) => p.name === "solidraw");
  if (!plugin || typeof plugin.load !== "function") throw new Error("solidraw core plugin with load() not found");
  const code = (plugin.load as (id: string) => string | null | undefined)(ENTRY_ID);
  if (typeof code !== "string") throw new Error("the editor entry virtual module was not generated");
  return code;
}

describe("initialPage", () => {
  it("forwards a root-relative module path into mountSolidraw", () => {
    expect(entryCode("pages/architecture.tsx")).toContain('initialPage: "pages/architecture.tsx"');
  });

  it("leaves initialPage undefined when the option is omitted", () => {
    expect(entryCode()).toContain("initialPage: undefined");
  });
});
