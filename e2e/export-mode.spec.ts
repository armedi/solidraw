import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createExportProject,
  diffProject,
  exportPageUrl,
  removeExportProject,
  snapshotProject,
  startExportServer,
  type ExportServerHandle,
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
  return <text>never rendered</text>;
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

/**
 * Deterministic scene: every stroke is `solid`/`dashed`/`dotted` (tldraw's
 * `draw` dash seeds per-shape jitter from random shape ids, which two tabs must
 * not share), plus a locked shape, a ref-bound arrow and a Mermaid block.
 */
const DETERMINISTIC_PAGE = `export default function DeterministicPage() {
  let boxA;
  let boxB;
  return (
    <>
      <text x={40} y={40} color="black" font="sans">Deterministic A</text>
      <rect ref={boxA} x={40} y={80} w={160} h={80} color="blue" fill="solid" dash="solid" />
      <rect ref={boxB} x={260} y={80} w={160} h={80} color="green" fill="semi" dash="dashed" />
      <rect x={480} y={80} w={160} h={80} color="red" fill="none" dash="dotted" isLocked />
      <arrow x={120} y={120} start={boxA} end={boxB} color="black" dash="solid" />
      <mermaid x={40} y={240}>{\`flowchart LR
  Start[Start] --> Done[Done]\`}</mermaid>
    </>
  );
}
`;

const OTHER_PAGE = `export default function OtherPage() {
  return <text x={0} y={0} color="violet" font="sans">Deterministic B</text>;
}
`;

/** Registers an interval and cleanup, then throws while rendering. */
const TICKING_THROW_PAGE = `import { onCleanup } from "solid-js";
export default function TickingThrow() {
  globalThis.__solidrawT1Ticks = 0;
  const id = setInterval(() => {
    globalThis.__solidrawT1Ticks += 1;
  }, 50);
  onCleanup(() => clearInterval(id));
  throw new Error("T1 ticking boom");
}
`;

const COUNTER_PAGE = `import Counter from "../components/Counter";
export default function CounterPage() {
  return <Counter />;
}
`;

type ElementInfo = {
  key: string;
  elementId: string | null;
  parentKey: string | null;
  topLevel: boolean;
  type: string;
};

type Inventory = { elements: ElementInfo[] };

type ImageOptions = {
  format: "png" | "svg";
  background: boolean;
  darkMode: boolean;
  padding: number;
  scale: number;
};

type BridgeImage = { base64: string; width: number; height: number };

const SVG_OPTIONS: ImageOptions = { format: "svg", background: true, darkMode: false, padding: 16, scale: 1 };
const PNG_OPTIONS: ImageOptions = { format: "png", background: true, darkMode: false, padding: 16, scale: 2 };

/** `/__solidraw/export` with no page: an empty editor that `loadPage` swaps into. */
async function openBareSurface(tab: Page, server: ExportServerHandle): Promise<void> {
  const response = await tab.goto(`${server.url}/__solidraw/export`, { waitUntil: "load" });
  expect(response?.status()).toBe(200);
  await tab.waitForFunction(() => Boolean((window as any).__solidrawExport));
}

/** A separate tab at `?page=`, with the startup inventory already read. */
async function freshTab(context: BrowserContext, server: ExportServerHandle, modulePath: string) {
  const tab = await context.newPage();
  await tab.goto(exportPageUrl(server, modulePath), { waitUntil: "load" });
  await tab.waitForFunction(() => Boolean((window as any).__solidrawExport));
  const inventory: Inventory = await tab.evaluate(async () => (window as any).__solidrawExport.ready());
  return { tab, inventory };
}

function loadPage(tab: Page, modulePath: string): Promise<Inventory> {
  return tab.evaluate((page) => (window as any).__solidrawExport.loadPage(page), modulePath);
}

function ready(tab: Page): Promise<Inventory> {
  return tab.evaluate(async () => (window as any).__solidrawExport.ready());
}

function exportImage(tab: Page, keys: string[], options: ImageOptions): Promise<BridgeImage> {
  return tab.evaluate(
    (input) => (window as any).__solidrawExport.exportImage(input.keys, input.options),
    { keys, options },
  );
}

/**
 * Allowed differences between two exports of the same scene: generated shape
 * ids, Mermaid's hex id prefixes, and tldraw/Mermaid per-document counters.
 */
function normalizeExportSvg(svg: string): string {
  return svg
    .replace(/solidraw-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID")
    .replace(/(?:[0-9a-f]{2}-)*[0-9a-f]{2}(?=[-"')])/g, (match) => (match.length > 60 ? "HEXID" : match))
    // tldraw numbers each exported element (`_export_N_`) and React `useId` render (`_rN_` / `_r_N_`).
    .replace(/_export_\d+(?:_+r_?[0-9a-z]+)?_+/g, "_export_N_")
    .replace(/solidraw-export-\d+-/g, "solidraw-export-N-");
}

/** Decode both PNGs in the browser and count pixels differing by more than 32 in a channel. */
async function pngPixelDiff(
  page: Page,
  a: BridgeImage,
  b: BridgeImage,
): Promise<{ sameSize: boolean; differing: number }> {
  return page.evaluate(
    async ({ left, right }) => {
      const decode = async (base64: string) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext("2d")!;
        context.drawImage(bitmap, 0, 0);
        return {
          width: bitmap.width,
          height: bitmap.height,
          data: context.getImageData(0, 0, bitmap.width, bitmap.height).data,
        };
      };
      const [first, second] = await Promise.all([decode(left), decode(right)]);
      if (first.width !== second.width || first.height !== second.height) {
        return { sameSize: false, differing: -1 };
      }
      let differing = 0;
      for (let i = 0; i < first.data.length; i += 4) {
        const delta = Math.max(
          Math.abs(first.data[i] - second.data[i]),
          Math.abs(first.data[i + 1] - second.data[i + 1]),
          Math.abs(first.data[i + 2] - second.data[i + 2]),
          Math.abs(first.data[i + 3] - second.data[i + 3]),
        );
        if (delta > 32) differing += 1;
      }
      return { sameSize: true, differing };
    },
    { left: a.base64, right: b.base64 },
  );
}

/** A page whose every element sits inside one frame: a v5 "export bounds container". */
const FRAMED_PAGE = `export default function Framed() {
  return (
    <frame name="F" x={0} y={0} w={200} h={100}>
      <rect x={10} y={10} w={60} h={40} />
      <text x={20} y={60}>inside</text>
    </frame>
  );
}
`;

test("padding applies to a selection a frame contains; a lone frame still clips", async ({ page }) => {
  const project = createExportProject({ extraPages: { "framed.tsx": FRAMED_PAGE } });
  const server = await startExportServer(project);
  try {
    await page.goto(exportPageUrl(server, "pages/framed.tsx"));
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
    const out = await page.evaluate(async () => {
      const bridge = (window as any).__solidrawExport;
      const inventory = await bridge.ready();
      const all = inventory.elements.map((element: ElementInfo) => element.key);
      const options = { background: true, darkMode: false };
      const pad0 = await bridge.exportImage(all, { ...options, format: "png", padding: 0, scale: 1 });
      const pad16 = await bridge.exportImage(all, { ...options, format: "png", padding: 16, scale: 1 });
      const loneFrame = await bridge.exportImage([all[0]], { ...options, format: "png", padding: 16, scale: 1 });
      return {
        types: inventory.elements.map((element: ElementInfo) => element.type),
        pad0: [pad0.width, pad0.height],
        pad16: [pad16.width, pad16.height],
        loneFrame: [loneFrame.width, loneFrame.height],
      };
    });
    expect(out.types).toEqual(["frame", "geo", "text"]);
    // tldraw 5 treats a frame containing every selected shape as an "export
    // bounds container" and drops the padding; the contract is that every
    // selection except a lone frame is padded (tldraw 3's rule).
    expect(out.pad0).toEqual([200, 100]);
    expect(out.pad16).toEqual([232, 132]);
    expect(out.loneFrame, "a lone frame ignores padding").toEqual([200, 100]);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("one tab swaps A→B→A in place; inventories equal fresh ?page= tabs", async ({ page, context }) => {
  const fromSvg = (image: BridgeImage) => normalizeExportSvg(Buffer.from(image.base64, "base64").toString("utf8"));
  const project = createExportProject({
    extraPages: { "deterministic.tsx": DETERMINISTIC_PAGE, "other.tsx": OTHER_PAGE },
  });
  const server = await startExportServer(project);
  try {
    await openBareSurface(page, server);
    expect(await ready(page), "a surface with no page has no scene").toEqual({ elements: [] });

    // The shipped example pages exercise real content across the swap...
    const welcome1 = await loadPage(page, "pages/welcome.tsx");
    const diagrams = await loadPage(page, "pages/diagrams.tsx");
    expect(diagrams.elements.some((element) => element.type === "solidraw-mermaid")).toBe(true);
    const welcome2 = await loadPage(page, "pages/welcome.tsx");
    expect(welcome2, "A→B→A restores A's inventory").toEqual(welcome1);

    const freshWelcome = await freshTab(context, server, "pages/welcome.tsx");
    const freshDiagrams = await freshTab(context, server, "pages/diagrams.tsx");
    expect(welcome2).toEqual(freshWelcome.inventory);
    expect(welcome1).toEqual(freshWelcome.inventory);
    expect(diagrams).toEqual(freshDiagrams.inventory);
    expect(
      welcome2.elements.some((element) => element.key.includes("diagrams")),
      "no diagram element survives the swap back",
    ).toBe(false);
    await freshWelcome.tab.close();
    await freshDiagrams.tab.close();

    // ...and a deterministic page makes the export byte-level comparable.
    const deterministic1 = await loadPage(page, "pages/deterministic.tsx");
    expect(deterministic1.elements.map((element) => element.type)).toEqual([
      "text",
      "geo",
      "geo",
      "arrow",
      "geo",
      "solidraw-mermaid",
    ]);
    await loadPage(page, "pages/other.tsx");
    const deterministic2 = await loadPage(page, "pages/deterministic.tsx");
    expect(deterministic2).toEqual(deterministic1);

    const freshDeterministic = await freshTab(context, server, "pages/deterministic.tsx");
    expect(deterministic2).toEqual(freshDeterministic.inventory);

    const keys = deterministic2.elements.map((element) => element.key);
    const swappedSvg = await exportImage(page, keys, SVG_OPTIONS);
    const freshSvg = await exportImage(freshDeterministic.tab, freshDeterministic.inventory.elements.map((element) => element.key), SVG_OPTIONS);
    expect(fromSvg(swappedSvg)).toBe(fromSvg(freshSvg));
    expect(fromSvg(swappedSvg), "the previous page is gone from the export").not.toContain("Deterministic B");

    const swappedPng = await exportImage(page, keys, PNG_OPTIONS);
    const freshPng = await exportImage(freshDeterministic.tab, freshDeterministic.inventory.elements.map((element) => element.key), PNG_OPTIONS);
    expect([swappedPng.width, swappedPng.height]).toEqual([freshPng.width, freshPng.height]);
    expect(await pngPixelDiff(page, swappedPng, freshPng)).toEqual({ sameSize: true, differing: 0 });

    // Concurrent bridge calls are serialized: the second loadPage wins the tab.
    const [firstLoad, secondLoad] = await page.evaluate(async () => {
      const bridge = (window as any).__solidrawExport;
      return Promise.all([bridge.loadPage("pages/deterministic.tsx"), bridge.loadPage("pages/other.tsx")]);
    });
    expect(firstLoad.elements.map((element: ElementInfo) => element.type)).toEqual([
      "text",
      "geo",
      "geo",
      "arrow",
      "geo",
      "solidraw-mermaid",
    ]);
    expect(secondLoad.elements.map((element: ElementInfo) => element.type)).toEqual(["text"]);
    expect(await ready(page)).toEqual(secondLoad);

    const otherFresh = await freshTab(context, server, "pages/other.tsx");
    const otherSvg = await exportImage(otherFresh.tab, otherFresh.inventory.elements.map((element) => element.key), SVG_OPTIONS);
    expect(fromSvg(otherSvg)).not.toContain("Deterministic A");
    await otherFresh.tab.close();
    await freshDeterministic.tab.close();
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("a deterministic page exports exactly like a fresh ?page= tab after a swap", async ({ page, context }) => {
  const project = createExportProject({
    extraPages: { "deterministic.tsx": DETERMINISTIC_PAGE, "other.tsx": OTHER_PAGE },
  });
  const server = await startExportServer(project);
  try {
    await openBareSurface(page, server);
    await loadPage(page, "pages/other.tsx");
    const swappedInventory = await loadPage(page, "pages/deterministic.tsx");
    const keys = swappedInventory.elements.map((element) => element.key);

    const fresh = await freshTab(context, server, "pages/deterministic.tsx");
    expect(swappedInventory).toEqual(fresh.inventory);
    const freshKeys = fresh.inventory.elements.map((element) => element.key);

    const swappedSvg = await exportImage(page, keys, SVG_OPTIONS);
    const freshSvg = await exportImage(fresh.tab, freshKeys, SVG_OPTIONS);
    const normalized = (image: BridgeImage) => normalizeExportSvg(Buffer.from(image.base64, "base64").toString("utf8"));
    expect(normalized(swappedSvg)).toBe(normalized(freshSvg));

    const swappedPng = await exportImage(page, keys, PNG_OPTIONS);
    const freshPng = await exportImage(fresh.tab, freshKeys, PNG_OPTIONS);
    expect([swappedPng.width, swappedPng.height]).toEqual([freshPng.width, freshPng.height]);
    expect(await pngPixelDiff(page, swappedPng, freshPng)).toEqual({ sameSize: true, differing: 0 });
    await fresh.tab.close();
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("a throwing mount disposes its interval and leaves no scene behind", async ({ page }) => {
  const project = createExportProject({
    extraPages: { "ticking-throw.tsx": TICKING_THROW_PAGE, "deterministic.tsx": DETERMINISTIC_PAGE },
  });
  const server = await startExportServer(project);
  try {
    await openBareSurface(page, server);
    const failure = await page.evaluate(async () => {
      try {
        await (window as any).__solidrawExport.loadPage("pages/ticking-throw.tsx");
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    expect(failure).toBe("page pages/ticking-throw.tsx failed to render: T1 ticking boom");

    expect(await ready(page), "a failed loadPage leaves an empty surface").toEqual({ elements: [] });

    const exportFailure = await page.evaluate(async () => {
      try {
        await (window as any).__solidrawExport.exportImage(
          ["pages/ticking-throw.tsx#0"],
          { format: "png", background: true, darkMode: false, padding: 16, scale: 1 },
        );
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    expect(exportFailure).toContain("no page is loaded");

    const ticks = await page.evaluate(() => (globalThis as any).__solidrawT1Ticks ?? 0);
    await page.waitForTimeout(400);
    expect(
      await page.evaluate(() => (globalThis as any).__solidrawT1Ticks ?? 0),
      "onCleanup ran: the failed mount's interval is gone",
    ).toBe(ticks);

    const good = await loadPage(page, "pages/deterministic.tsx");
    expect(good.elements.length).toBeGreaterThan(0);
    const keys = good.elements.map((element) => element.key);
    const first = await exportImage(page, keys, SVG_OPTIONS);
    await page.waitForTimeout(600);
    expect(await ready(page)).toEqual(good);
    const second = await exportImage(page, keys, SVG_OPTIONS);
    const normalized = (image: BridgeImage) => normalizeExportSvg(Buffer.from(image.base64, "base64").toString("utf8"));
    expect(normalized(second), "the good page is not ticking").toBe(normalized(first));
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("an interval page settles between ticks and loads/exports without quiet windows", async ({ page }) => {
  const project = createExportProject({ extraPages: { "counter.tsx": COUNTER_PAGE } });
  const server = await startExportServer(project);
  try {
    await openBareSurface(page, server);

    // The old settle ran two 150 ms quiet windows in ready() and two more in
    // exportImage(): one load+export pair paid >=600 ms of pure sleeping.
    // An untimed first load warms the browser's import of the page's module
    // graph (over a second on a cold macOS run); the timed load below still
    // mounts a fresh ticking scene and settles it.
    await loadPage(page, "pages/counter.tsx");
    const loadStarted = Date.now();
    const inventory = await loadPage(page, "pages/counter.tsx");
    const loadMs = Date.now() - loadStarted;
    expect(inventory.elements.map((element) => element.type)).toEqual(["text"]);

    const exportStarted = Date.now();
    const image = await exportImage(page, inventory.elements.map((element) => element.key), PNG_OPTIONS);
    const exportMs = Date.now() - exportStarted;
    expect(image.width).toBeGreaterThan(0);
    expect(image.height).toBeGreaterThan(0);

    expect(loadMs, `loadPage took ${loadMs}ms; the old quiet windows alone cost 300ms`).toBeLessThan(1000);
    expect(exportMs, `exportImage took ${exportMs}ms; the old quiet windows alone cost 300ms`).toBeLessThan(1000);

    // A second export re-settles between ticks and still completes promptly.
    const againStarted = Date.now();
    const again = await exportImage(page, inventory.elements.map((element) => element.key), PNG_OPTIONS);
    expect(again.width).toBe(image.width);
    expect(Date.now() - againStarted).toBeLessThan(1000);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});
