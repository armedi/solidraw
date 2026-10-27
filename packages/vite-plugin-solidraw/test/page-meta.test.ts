import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPageOrder,
  defaultPagesMetaSource,
  patchMetaForSlugCreate,
  patchMetaForSlugDelete,
  patchMetaForSlugRename,
  readPagesMetaFromSource,
  removeSlugFromMetaSource,
  renameSlugInMetaSource,
  setPageOrderInMetaSource,
  writePageOrderToMeta,
} from "../src/server/page-meta.ts";
import type { PageSpec } from "../src/server/pages.ts";
import { discoverPages, reorderPagesBySlug } from "../src/server/pages.ts";

function spec(slug: string): PageSpec {
  return {
    slug,
    name: slug,
    modulePath: `pages/${slug}.tsx`,
    tldrawIdKey: `id-${slug}`,
    nameFromExport: false,
  };
}

describe("readPagesMetaFromSource", () => {
  it("reads order from default export with satisfies", () => {
    const src = `import type { PagesMeta } from "vite-plugin-solidraw";
export default { order: ["a", "b"] } satisfies PagesMeta;`;
    expect(readPagesMetaFromSource(src)).toEqual({ kind: "literal", order: ["a", "b"] });
  });

  it("reads order with as cast", () => {
    const src = `export default { order: ["x"] } as const;`;
    expect(readPagesMetaFromSource(src)).toEqual({ kind: "literal", order: ["x"] });
  });

  it("marks computed order as non-literal", () => {
    const src = `const slugs = ["a"]; export default { order: slugs };`;
    expect(readPagesMetaFromSource(src)).toEqual({ kind: "non-literal" });
  });
});

describe("applyPageOrder", () => {
  it("orders listed slugs first and appends unlisted in natural sort", () => {
    const entries = [spec("page10"), spec("page2"), spec("nested"), spec("welcome")];
    const ordered = applyPageOrder(entries, ["welcome", "nested"], () => undefined);
    expect(ordered.map((p) => p.slug)).toEqual(["welcome", "nested", "page2", "page10"]);
  });

  it("ignores unknown slugs", () => {
    const warnings: string[] = [];
    const ordered = applyPageOrder([spec("a")], ["missing", "a"], (m) => warnings.push(m));
    expect(ordered.map((p) => p.slug)).toEqual(["a"]);
    expect(warnings.some((w) => w.includes("missing"))).toBe(true);
  });
});

describe("setPageOrderInMetaSource", () => {
  it("rewrites the order array preserving recast formatting", () => {
    const src = defaultPagesMetaSource(["welcome", "canvas"]);
    expect(src).toContain('import type { PagesMeta } from "solidraw"');
    const out = setPageOrderInMetaSource(src, ["canvas", "welcome", "nested"]);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(readPagesMetaFromSource(out.content)).toEqual({
      kind: "literal",
      order: ["canvas", "welcome", "nested"],
    });
  });
});

describe("meta patches on disk", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("creates _meta.ts on first reorder", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-meta-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(
      path.join(pages, "a.tsx"),
      "/** @solidraw-page-id id-a */\nexport default function P() { return null; }",
    );
    writeFileSync(
      path.join(pages, "b.tsx"),
      "/** @solidraw-page-id id-b */\nexport default function P() { return null; }",
    );
    const out = writePageOrderToMeta(dir, "pages", ["b", "a"]);
    expect(out.ok).toBe(true);
    const meta = readFileSync(path.join(pages, "_meta.ts"), "utf8");
    expect(readPagesMetaFromSource(meta)).toEqual({ kind: "literal", order: ["b", "a"] });
    expect(discoverPages(dir, "pages").map((p) => p.slug)).toEqual(["b", "a"]);
  });

  it("syncs order on rename and delete", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-meta-patch-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "_meta.ts"), defaultPagesMetaSource(["old", "keep"]));
    patchMetaForSlugRename(dir, "pages", "old", "renamed");
    patchMetaForSlugDelete(dir, "pages", "keep");
    const meta = readFileSync(path.join(pages, "_meta.ts"), "utf8");
    expect(readPagesMetaFromSource(meta)).toEqual({ kind: "literal", order: ["renamed"] });
  });

  it("inserts slug at index on create when meta exists", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-meta-insert-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "_meta.ts"), defaultPagesMetaSource(["a", "c"]));
    patchMetaForSlugCreate(dir, "pages", "b", undefined, 1);
    const meta = readFileSync(path.join(pages, "_meta.ts"), "utf8");
    expect(readPagesMetaFromSource(meta)).toEqual({ kind: "literal", order: ["a", "b", "c"] });
  });
});

describe("renameSlugInMetaSource / removeSlugFromMetaSource", () => {
  it("updates order literals in place", () => {
    const src = defaultPagesMetaSource(["x", "y"]);
    const renamed = renameSlugInMetaSource(src, "x", "z");
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(readPagesMetaFromSource(renamed.content)).toEqual({ kind: "literal", order: ["z", "y"] });
    const removed = removeSlugFromMetaSource(renamed.content, "y");
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(readPagesMetaFromSource(removed.content)).toEqual({ kind: "literal", order: ["z"] });
  });
});

describe("reorderPagesBySlug", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("locks when order is non-literal", () => {
    dir = mkdtempSync(path.join(tmpdir(), "solidraw-meta-lock-"));
    const pages = path.join(dir, "pages");
    mkdirSync(pages);
    writeFileSync(path.join(pages, "_meta.ts"), `const o = ["a"]; export default { order: o };`);
    const out = reorderPagesBySlug(dir, "pages", ["a"]);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.locked).toBe(true);
  });
});
