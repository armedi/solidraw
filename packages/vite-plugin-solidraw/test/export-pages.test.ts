import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listExportPages } from "../src/index.ts";
import { api } from "../src/server/api.ts";

const PAGE = (id: string | null, name: string) =>
  `${id ? `/** @solidraw-page-id ${id} */\n` : ""}export const name = "${name}";\nexport default function Page() { return null; }\n`;

describe("listExportPages", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("returns exactly the export-mode listPages pages, in _meta order", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-export-pages-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "_meta.ts"), 'export default { order: ["b", "a"] };');
    writeFileSync(path.join(pages, "a.tsx"), PAGE("solidraw-a", "Alpha"));
    writeFileSync(path.join(pages, "b.tsx"), PAGE("solidraw-b", "Beta"));

    const listed = listExportPages(dir);
    expect(listed.map((page) => page.slug)).toEqual(["b", "a"]);
    expect(listed.map((page) => page.modulePath)).toEqual(["pages/b.tsx", "pages/a.tsx"]);

    const viaApi = api.listPages({ root: dir, log: () => undefined, pagesDir: "pages", pageIdPolicy: "read-only" });
    expect(viaApi.ok).toBe(true);
    expect(listed).toEqual(viaApi.pages);
  });

  it("is read-only: a page without an id comment is never stamped", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-export-pages-readonly-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "unidentified.tsx"), PAGE(null, "Unidentified"));
    const before = readFileSync(path.join(pages, "unidentified.tsx"), "utf8");

    const listed = listExportPages(dir);
    expect(listed.map((page) => page.slug)).toEqual(["unidentified"]);
    expect(readFileSync(path.join(pages, "unidentified.tsx"), "utf8")).toBe(before);
    expect(readFileSync(path.join(pages, "unidentified.tsx"), "utf8")).not.toContain("@solidraw-page-id");
  });
});
