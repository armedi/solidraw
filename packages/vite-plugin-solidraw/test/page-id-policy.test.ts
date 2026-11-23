import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inMemoryPageId, PAGE_ID_RE } from "../src/server/page-id.ts";
import { discoverPages } from "../src/server/pages.ts";

const roots: string[] = [];

function project(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "solidraw-page-id-"));
  roots.push(root);
  for (const [rel, source] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, source);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HOME = `export default function Home() {
  return <text text="home" />;
}
`;

const ABOUT = `/** @solidraw-page-id solidraw-fixed-about */
export default function About() {
  return <text text="about" />;
}
`;

const META = `export default {
  order: ["about", "home"],
};
`;

describe("read-only page-id policy", () => {
  it("never writes page ids and derives a deterministic key for a page without one", () => {
    const root = project({ "pages/home.tsx": HOME, "pages/about.tsx": ABOUT, "pages/_meta.ts": META });
    const before = {
      home: readFileSync(path.join(root, "pages/home.tsx"), "utf8"),
      about: readFileSync(path.join(root, "pages/about.tsx"), "utf8"),
    };

    const pages = discoverPages(root, "pages", undefined, "read-only");

    expect(pages.map((page) => page.slug)).toEqual(["about", "home"]);
    expect(pages.find((page) => page.slug === "about")!.tldrawIdKey).toBe("solidraw-fixed-about");
    expect(pages.find((page) => page.slug === "home")!.tldrawIdKey).toBe(inMemoryPageId("pages/home.tsx"));
    expect(readFileSync(path.join(root, "pages/home.tsx"), "utf8")).toBe(before.home);
    expect(readFileSync(path.join(root, "pages/about.tsx"), "utf8")).toBe(before.about);
    expect(before.home).not.toMatch(PAGE_ID_RE);
  });

  it("is deterministic across runs and leaves the manifest order in place", () => {
    const root = project({ "pages/home.tsx": HOME, "pages/about.tsx": ABOUT, "pages/_meta.ts": META });

    const first = discoverPages(root, "pages", undefined, "read-only");
    const second = discoverPages(root, "pages", undefined, "read-only");

    expect(second).toEqual(first);
    expect(second.map((page) => page.name)).toEqual(["about", "home"]);
  });

  it("keeps the ensure policy's write when a page id is missing", () => {
    const root = project({ "pages/home.tsx": HOME });

    const pages = discoverPages(root, "pages");

    const source = readFileSync(path.join(root, "pages/home.tsx"), "utf8");
    expect(source).toMatch(PAGE_ID_RE);
    expect(source).toMatch(new RegExp(`@solidraw-page-id ${pages[0]!.tldrawIdKey}`));
    expect(pages[0]!.tldrawIdKey).not.toBe(inMemoryPageId("pages/home.tsx"));
  });

  it("derives distinct, filesystem-safe keys from module paths", () => {
    const a = inMemoryPageId("pages/a.tsx");
    const b = inMemoryPageId("pages/b.tsx");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^solidraw-[0-9a-f]{16}$/);
    expect(inMemoryPageId("pages\\nested\\index.tsx")).toBe(inMemoryPageId("pages/nested/index.tsx"));
  });
});
