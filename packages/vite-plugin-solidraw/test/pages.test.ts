import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readPageIdFromSource } from "../src/server/page-id.ts";
import {
  createPageFile,
  deletePageFile,
  discoverPages,
  renamePageFile,
  renamePageModule,
  sanitizePageName,
} from "../src/server/pages.ts";

describe("discoverPages", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("lists file pages and folder index pages in natural sort order", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-pages-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(
      path.join(pages, "page2.tsx"),
      "/** @solidraw-page-id solidraw-a */\nexport default function P() { return null; }",
    );
    writeFileSync(
      path.join(pages, "page10.tsx"),
      "/** @solidraw-page-id solidraw-b */\nexport default function P() { return null; }",
    );
    writeFileSync(
      path.join(pages, "page1.jsx"),
      "/** @solidraw-page-id solidraw-c */\nexport default function P() { return null; }",
    );
    mkdirSync(path.join(pages, "nested"));
    writeFileSync(
      path.join(pages, "nested", "index.tsx"),
      "/** @solidraw-page-id solidraw-d */\nexport default function P() { return null; }",
    );

    const found = discoverPages(dir, "pages");
    expect(found.map((p) => p.name)).toEqual(["nested", "page1", "page2", "page10"]);
    expect(found.find((p) => p.slug === "nested")!.tldrawIdKey).toBe("solidraw-d");
  });

  it("uses export const name for the tab label and ignores _meta.ts as a page", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-pages-named-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(
      path.join(pages, "_meta.ts"),
      'export default { order: ["z-last"] } satisfies import("vite-plugin-solidraw").PagesMeta;',
    );
    writeFileSync(
      path.join(pages, "z-last.tsx"),
      '/** @solidraw-page-id solidraw-z */\nexport const name = "Alpha";\nexport default function P() { return null; }',
    );
    const found = discoverPages(dir, "pages");
    expect(found).toHaveLength(1);
    expect(found[0]!.name).toBe("Alpha");
    expect(found[0]!.slug).toBe("z-last");
    expect(found[0]!.nameFromExport).toBe(true);
    expect(found.map((p) => p.slug)).toEqual(["z-last"]);
  });

  it("orders pages from _meta.ts when present", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-pages-meta-order-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "_meta.ts"), 'export default { order: ["b", "a"] };');
    writeFileSync(
      path.join(pages, "a.tsx"),
      "/** @solidraw-page-id id-a */\nexport default function P() { return null; }",
    );
    writeFileSync(
      path.join(pages, "b.tsx"),
      "/** @solidraw-page-id id-b */\nexport default function P() { return null; }",
    );
    expect(discoverPages(dir, "pages").map((p) => p.slug)).toEqual(["b", "a"]);
  });

  it("assigns @solidraw-page-id when missing", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-pages-id-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "x.tsx"), "export default function P() { return null; }");
    const found = discoverPages(dir, "pages");
    expect(found).toHaveLength(1);
    const src = readFileSync(path.join(pages, "x.tsx"), "utf8");
    expect(readPageIdFromSource(src)).toBe(found[0]!.tldrawIdKey);
  });
});

describe("sanitizePageName", () => {
  it("normalizes unsafe names", () => {
    expect(sanitizePageName("  Hello World!  ")).toBe("Hello-World");
    expect(sanitizePageName("9lives")).toBe("p-9lives");
  });
});

describe("page CRUD on disk", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("create, rename, delete file page; id survives rename", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-pages-crud-"));
    const created = createPageFile(dir, "pages", "My Page");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const idBefore = created.spec.tldrawIdKey;

    const renamed = renamePageFile(dir, "pages", created.spec.modulePath, "Renamed");
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(renamed.spec.tldrawIdKey).toBe(idBefore);
    expect(renamed.spec.modulePath).toBe("pages/Renamed.tsx");
    expect(renamed.spec.slug).toBe("Renamed");

    const del = deletePageFile(dir, "pages", renamed.spec.modulePath);
    expect(del.ok).toBe(true);
    expect(discoverPages(dir, "pages")).toHaveLength(0);
  });

  it("renamePageModule rewrites export const name without moving the file", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-pages-export-rename-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(
      path.join(pages, "keep.tsx"),
      '/** @solidraw-page-id solidraw-keep */\nexport const name = "Old Title";\nexport default function P() { return null; }',
    );
    const out = renamePageModule(dir, "pages", "pages/keep.tsx", "New Title");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.renamedFile).toBe(false);
    expect(out.spec.modulePath).toBe("pages/keep.tsx");
    expect(out.spec.name).toBe("New Title");
    const src = readFileSync(path.join(pages, "keep.tsx"), "utf8");
    expect(src).toContain('export const name = "New Title"');
  });
});
