import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createExportProject,
  diffProject,
  exportPageUrl,
  removeExportProject,
  snapshotProject,
  startExportServer,
} from "./export-harness.ts";

const META_ORDER = ["Welcome Board", "canvas", "nested", "Diagrams", "Events"];
const META_SLUGS = ["welcome", "canvas", "nested", "diagrams", "events"];
const META_MODULES = ["pages/welcome.tsx", "pages/canvas.tsx", "pages/nested/index.tsx", "pages/diagrams.tsx", "pages/events.tsx"];

const THROWING_PAGE = `export default function Throws() {
  throw new Error("T3 component boom");
}
`;

const IMPORT_ERROR_PAGE = `import "../components/DoesNotExist";
export default function MissingImport() {
  return <text text="never rendered" />;
}
`;

test("export mode never writes to the project", async ({ page }) => {
  const project = createExportProject({ stripPageIds: ["welcome", "events"] });
  try {
    const welcome = path.join(project, "pages/welcome.tsx");
    const events = path.join(project, "pages/events.tsx");
    expect(readFileSync(welcome, "utf8")).not.toContain("@solidraw-page-id");
    expect(readFileSync(events, "utf8")).not.toContain("@solidraw-page-id");

    const before = snapshotProject(project);
    const server = await startExportServer(project);
    try {
      const listed = await fetch(`${server.url}/__solidraw/api/listPages`, { method: "POST" });
      expect(listed.status).toBe(200);

      await page.goto(exportPageUrl(server, "pages/welcome.tsx"));
      await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
      const inventory = await page.evaluate(async () => (window as any).__solidrawExport.ready());
      expect(inventory.elements.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }

    expect(diffProject(before, snapshotProject(project))).toEqual([]);
    expect(readFileSync(welcome, "utf8")).not.toContain("@solidraw-page-id");
    expect(readFileSync(events, "utf8")).not.toContain("@solidraw-page-id");
  } finally {
    removeExportProject(project);
  }
});

test("only listPages answers, in _meta order; there is no editor at /", async () => {
  const project = createExportProject();
  const server = await startExportServer(project);
  try {
    const listed = await fetch(`${server.url}/__solidraw/api/listPages`, { method: "POST" });
    expect(listed.status).toBe(200);
    const body = await listed.json();
    expect(body.ok).toBe(true);
    expect(body.pages.map((p: { name: string }) => p.name)).toEqual(META_ORDER);
    expect(body.pages.map((p: { slug: string }) => p.slug)).toEqual(META_SLUGS);
    expect(body.pages.map((p: { modulePath: string }) => p.modulePath)).toEqual(META_MODULES);

    for (const method of ["createPage", "saveAsset", "sceneImportReachable"]) {
      const refused = await fetch(`${server.url}/__solidraw/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(refused.status, `${method} is refused`).toBe(404);
      expect(await refused.json()).toMatchObject({ ok: false });
    }

    for (const editorPath of ["/", "/index.html"]) {
      const root = await fetch(`${server.url}${editorPath}`);
      expect(root.status, `no editor at ${editorPath}`).toBe(404);
    }

    const unknown = await fetch(exportPageUrl(server, "pages/does-not-exist.tsx"));
    expect(unknown.status).toBe(404);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("ready() inventory is page z-order, depth-first with parents before children", async ({ page }) => {
  const project = createExportProject();
  const server = await startExportServer(project);
  try {
    await page.goto(exportPageUrl(server, "pages/nested/index.tsx"));
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
    const inventory = await page.evaluate(async () => (window as any).__solidrawExport.ready());

    const frame = inventory.elements.find((element: { type: string }) => element.type === "frame");
    expect(frame).toBeTruthy();
    expect(frame).toMatchObject({ topLevel: true, parentKey: null, elementId: null });

    const children = inventory.elements.filter((element: { parentKey: string | null }) => element.parentKey === frame.key);
    expect(children.map((element: { type: string }) => element.type)).toEqual(["text", "geo"]);
    for (const child of children) expect(child.topLevel).toBe(false);

    const frameIndex = inventory.elements.indexOf(frame);
    for (const child of children) {
      expect(inventory.elements.indexOf(child)).toBeGreaterThan(frameIndex);
    }

    // Every element's parent appears before it, and keys are unique.
    const seen = new Set<string>();
    for (const element of inventory.elements) {
      if (element.parentKey) expect(seen.has(element.parentKey)).toBe(true);
      expect(seen.has(element.key)).toBe(false);
      seen.add(element.key);
    }
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("ready() rejects naming the page for a throwing component and an import error", async ({ page }) => {
  const project = createExportProject({
    extraPages: {
      "throw.tsx": THROWING_PAGE,
      "import-error.tsx": IMPORT_ERROR_PAGE,
    },
  });
  const server = await startExportServer(project);
  try {
    const readyFailure = async (modulePath: string) => {
      await page.goto(exportPageUrl(server, modulePath));
      await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
      return page.evaluate(async () => {
        try {
          await (window as any).__solidrawExport.ready();
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      });
    };

    const thrown = await readyFailure("pages/throw.tsx");
    expect(thrown).toContain("pages/throw.tsx");
    expect(thrown).toContain("failed to render");
    expect(thrown).toContain("T3 component boom");

    const imported = await readyFailure("pages/import-error.tsx");
    expect(imported).toContain("pages/import-error.tsx");
    expect(imported).toContain("failed to load");
  } finally {
    await server.close();
    removeExportProject(project);
  }
});
