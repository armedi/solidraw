import { expect, type Page } from "@playwright/test";
import { parse } from "@babel/parser";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../examples/basic");
/** Primary SoliDraw page module (sync/hmr tests). */
export const APP = path.join(EXAMPLE, "pages/canvas.tsx");
export const PAGES_DIR = path.join(EXAMPLE, "pages");
export const BADGE = path.join(EXAMPLE, "components/Badge.tsx");
export const COUNTER = path.join(EXAMPLE, "components/Counter.tsx");
export const EVENTS = path.join(EXAMPLE, "components/Events.tsx");
export const EVENTS_PAGE = path.join(EXAMPLE, "pages/events.tsx");
const defaultArtifacts = path.join(path.dirname(fileURLToPath(import.meta.url)), "../.e2e-artifacts");
export const ARTIFACTS = process.env.SOLIDRAW_ARTIFACTS ?? defaultArtifacts;
mkdirSync(ARTIFACTS, { recursive: true });

export type ShapeInfo = { id: string; type: string; x: number; y: number; w?: number; h?: number; text?: string; color?: string };

export function read(file: string) {
  return readFileSync(file, "utf8");
}

let saveSeq = 0;

/**
 * Like an editor saving: replace the file in one step. Vite may read at any
 * moment, so a truncate-then-write would occasionally serve half a page module.
 */
export function save(file: string, content: string) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++saveSeq}.tmp`);
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export function expectParses(file: string) {
  const src = read(file);
  expect(() => parse(src, { sourceType: "module", plugins: ["jsx", "typescript"] })).not.toThrow();
  return src;
}

export async function shapes(page: Page): Promise<Record<string, ShapeInfo>> {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const out: Record<string, unknown> = {};
    for (const s of ed.getCurrentPageShapes()) {
      const key = s.meta?.solidrawKey;
      if (!key) continue;
      const text = s.props.richText
        ? (s.props.richText.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text)).join("")
        : undefined;
      out[key] = { id: s.id, type: s.type, x: s.x, y: s.y, w: s.props.w, h: s.props.h, text, color: s.props.color };
    }
    return out;
  }) as Promise<Record<string, ShapeInfo>>;
}

export type Metrics = {
  sceneChangeEvents: number;
  reconcileCount: number;
  hmrBatchCount: number;
  fallbackRemountCount: number;
  signalReconcileCount: number;
  shapesCreated: number;
  shapesUpdated: number;
  shapesDeleted: number;
  sceneErrors: number;
  lastRevision: number;
  pendingSaveFile: string | null;
  lastHotUpdateFiles: string[];
  lastBatchReasons: string[];
  sceneStructuralRefresh?: boolean;
  pendingStructuralRefreshTs?: number | null;
  entryHotRefresh?: boolean;
  entryOrderRefresh?: boolean;
  pendingEntryLoadTs?: number | null;
};

export function metrics(page: Page): Promise<Metrics> {
  return page.evaluate(() => (window as any).__solidrawSyncMetrics());
}

export async function resetMetrics(page: Page) {
  await page.evaluate(() => (window as any).__solidrawResetSyncMetrics());
}

/** Load the editor, mark the window (a full reload would drop the marker) and count `load` events. */
export async function switchTldrawPage(page: Page, pageName: string) {
  await page.evaluate((name) => {
    const ed = (window as any).__solidrawEditor;
    const target = ed.getPages().find((p: { name: string }) => p.name === name);
    if (!target) throw new Error(`tldraw page not found: ${name}`);
    ed.setCurrentPage(target.id);
  }, pageName);
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
    },
    { timeout: 45_000 },
  );
}

/** A page file added while the editor is open is an unaccepted module, so Vite
 * reloads the page. A poll waiting for the new tab must treat the destroyed
 * context as "not yet" instead of failing outright. */
function isNavigation(error: unknown): boolean {
  return /Execution context was destroyed|because of a navigation|Target page, context or browser has been closed/i.test(
    String(error),
  );
}

export async function tldrawPageNames(page: Page): Promise<string[]> {
  try {
    return await page.evaluate(() => (window as any).__solidrawEditor.getPages().map((p: { name: string }) => p.name));
  } catch (error) {
    if (isNavigation(error)) return [];
    throw error;
  }
}

export async function openPageMenu(page: Page) {
  const list = page.getByTestId("page-menu.list");
  if (await list.isVisible().catch(() => false)) return;
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  const btn = page.getByTestId("page-menu.button");
  await btn.click();
  await list.waitFor({ state: "visible", timeout: 15_000 });
}

export async function tldrawPageIdByName(page: Page, pageName: string): Promise<string | undefined> {
  try {
    return await page.evaluate((name) => {
      const ed = (window as any).__solidrawEditor;
      return ed.getPages().find((p: { name: string }) => p.name === name)?.id;
    }, pageName);
  } catch (error) {
    if (isNavigation(error)) return undefined;
    throw error;
  }
}

export async function closePageMenu(page: Page) {
  await page.keyboard.press("Escape");
}

/** Create a page via tldraw's page menu (+). */
export async function createPageFromMenu(page: Page) {
  await openPageMenu(page);
  await page.getByTestId("page-menu.create").click();
  await page.waitForTimeout(600);
}

/** Select a page by name from the open or closed page menu. */
export async function selectPageFromMenu(page: Page, pageName: string) {
  await openPageMenu(page);
  await page.getByTestId("page-menu.item").getByText(pageName, { exact: true }).click();
  await page.waitForFunction(
    (name) => (window as any).__solidrawEditor.getCurrentPage().name === name,
    pageName,
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
    },
    { timeout: 15_000 },
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
}

/** Rename via page menu edit mode (double-click flow uses inline input). */
export async function renamePageFromMenu(page: Page, fromName: string, toName: string) {
  await openPageMenu(page);
  const tldrawId = await page.evaluate((name) => {
    const ed = (window as any).__solidrawEditor;
    return ed.getPages().find((p: { name: string }) => p.name === name)?.id as string | undefined;
  }, fromName);
  if (!tldrawId) throw new Error(`tldraw page not found: ${fromName}`);
  await page.getByTestId("page-menu.edit").click();
  const row = page.locator(`[data-pageid="${tldrawId}"]`);
  const input = row.locator("input").first();
  await input.waitFor({ state: "visible", timeout: 15_000 });
  await input.fill(toName);
  await input.press("Enter");
  const editBtn = page.getByTestId("page-menu.edit");
  if (await editBtn.isVisible().catch(() => false)) await editBtn.click();
  await expect.poll(async () => (await tldrawPageNames(page)).includes(toName), { timeout: 15_000 }).toBe(true);
  await page.keyboard.press("Escape");
}

/** Move a page one step down via the row submenu. */
export async function movePageDownInMenu(page: Page, pageName: string) {
  await openPageMenu(page);
  const row = page.getByTestId("page-menu.item").filter({ hasText: pageName, exact: false });
  await row.locator(".tlui-page_menu__item__submenu button").first().click();
  await page.getByRole("menuitem", { name: /move down/i }).click();
  await page.waitForTimeout(900);
  await page.keyboard.press("Escape");
}

export function readMetaOrder(metaFile: string): string[] {
  const src = read(metaFile);
  const match = src.match(/order:\s*\[([\s\S]*?)\]/);
  if (!match) return [];
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

/** Delete a page via the row submenu (must not be the only page). */
export async function deletePageFromMenu(page: Page, pageName: string) {
  await openPageMenu(page);
  const row = page.getByTestId("page-menu.item").filter({ hasText: pageName });
  await row.locator(".tlui-page_menu__item__submenu button").first().click();
  await page.getByRole("menuitem", { name: /delete/i }).click();
  await page.waitForTimeout(800);
}

export async function currentTldrawPageId(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageId());
}

export async function reloadEditor(page: Page, opts?: { pageName?: string }) {
  await page.reload();
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getPages().length > 0;
    },
    { timeout: 45_000 },
  );
  const target = opts?.pageName ?? "canvas";
  const names = await tldrawPageNames(page);
  if (names.includes(target)) await switchTldrawPage(page, target);
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
    },
    { timeout: 45_000 },
  );
}

export async function openEditor(page: Page, opts?: { pageName?: string }) {
  const loads = { count: 0 };
  page.on("load", () => loads.count++);
  await page.goto("/");
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getPages().length > 0;
    },
    { timeout: 45_000 },
  );
  if (opts?.pageName) {
    await switchTldrawPage(page, opts.pageName);
  } else {
    const names = await tldrawPageNames(page);
    if (names.includes("canvas")) await switchTldrawPage(page, "canvas");
  }
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
    },
    { timeout: 45_000 },
  );
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const ed = (window as any).__solidrawEditor;
          return ed.getCurrentPageShapes().filter((s: any) => s.meta?.solidrawKey).length;
        }),
      { timeout: 45_000 },
    )
    .toBeGreaterThan(0);
  await page.evaluate(() => ((window as any).__solidrawBootMarker = "alive"));
  await page.waitForTimeout(300);
  await resetMetrics(page);
  return loads;
}

/** Full reload after HMR-heavy tests so canvas-sync / scene root are clean before toolbar flows. */
export async function openEditorFresh(page: Page, opts?: { pageName?: string }) {
  await openEditor(page, opts);
  await reloadEditor(page, { pageName: opts?.pageName ?? "canvas" });
  await page.waitForTimeout(300);
  await resetMetrics(page);
}

export async function expectNoReload(page: Page, loads: { count: number }) {
  expect(loads.count).toBe(1);
  expect(await page.evaluate(() => (window as any).__solidrawBootMarker)).toBe("alive");
}

/** Metrics that legitimately change while Counter (or other signals) runs on the canvas. */
function metricsForSettle(m: Metrics): Metrics {
  return {
    ...m,
    hmrBatchCount: 0,
    signalReconcileCount: 0,
    shapesUpdated: 0,
    shapesCreated: 0,
    shapesDeleted: 0,
    lastBatchReasons: [],
    sceneStructuralRefresh: false,
    pendingStructuralRefreshTs: null,
    entryHotRefresh: false,
    entryOrderRefresh: false,
    pendingEntryLoadTs: null,
  };
}

/** No active canvas→source flush and no provisional toolbar shapes awaiting JSX meta. */
export async function canvasQuiescentState(page: Page) {
  return page.evaluate(() => {
    const flushing = (window as any).__solidrawCanvasSyncFlushing?.() ?? false;
    const pending = (window as any).__solidrawPendingProvisionals?.() ?? 0;
    const structural = (window as any).__solidrawChildStructuralRefreshPending?.() ?? false;
    const groupBusy = (window as any).__solidrawGroupWrapBusy?.() ?? false;
    const flushScheduled = (window as any).__solidrawCanvasSyncFlushScheduled?.() ?? false;
    const m = (window as any).__solidrawSyncMetrics?.();
    return { flushing, pending, structural, groupBusy, flushScheduled, pendingStructuralRefreshTs: m?.pendingStructuralRefreshTs ?? null };
  });
}

export async function expectCanvasQuiescent(page: Page, timeout = 60_000) {
  await expect
    .poll(async () => {
      const s = await canvasQuiescentState(page);
      return s.flushing || s.pending !== 0 || s.structural || s.groupBusy ? s : true;
    }, { timeout })
    .toBe(true)
    .catch(async (e) => {
      const s = await canvasQuiescentState(page);
      throw new Error(`${e.message}\nquiescent state: ${JSON.stringify(s)}`);
    });
}

/** Canvas→source idle, no pending child entry refresh, metrics stable (Counter-safe). */
export async function expectEditorSyncIdle(page: Page, opts?: { timeout?: number; ms?: number }) {
  await expectCanvasQuiescent(page, opts?.timeout ?? 60_000);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const m = (window as any).__solidrawSyncMetrics();
          return m.pendingEntryLoadTs == null && (m.pendingStructuralRefreshTs == null || m.pendingStructuralRefreshTs === undefined);
        }),
      { timeout: opts?.timeout ?? 30_000 },
    )
    .toBe(true);
  return expectSettled(page, { timeout: opts?.timeout ?? 20_000, ms: opts?.ms ?? 800 });
}

/** Wait until every canvas shape is JSX-managed (no provisional toolbar shapes). */
export async function expectNoUnmanagedShapes(page: Page, timeout = 25_000) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const ed = (window as any).__solidrawEditor;
          return ed
            .getCurrentPageShapes()
            .filter((s: any) => !s.meta?.solidrawKey && !s.meta?.solidrawPendingKey).length;
        }),
      { timeout },
    )
    .toBe(0);
}

/** Wait until filtered sync metrics stay stable (ignores Counter ticks / signal reconciles). */
export async function expectSettled(
  page: Page,
  opts?: number | { timeout?: number; interval?: number; ms?: number },
): Promise<Metrics> {
  const quietMs = typeof opts === "number" ? opts : (opts?.ms ?? 1500);
  const timeout = typeof opts === "number" ? Math.max(10_000, quietMs + 2000) : (opts?.timeout ?? Math.max(10_000, quietMs + 2000));
  const interval = typeof opts === "number" ? 250 : (opts?.interval ?? 250);
  await page.waitForTimeout(400);
  const deadline = Date.now() + timeout;
  let prev = metricsForSettle(await metrics(page));
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(interval);
    const next = metricsForSettle(await metrics(page));
    if (JSON.stringify(next) === JSON.stringify(prev)) {
      if (Date.now() - stableSince >= quietMs) return await metrics(page);
    } else {
      prev = next;
      stableSince = Date.now();
    }
  }
  expect(metricsForSettle(await metrics(page))).toEqual(prev);
  return await metrics(page);
}

export function ids(all: Record<string, ShapeInfo>) {
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.id]));
}

/** PR #4 focus path so tldraw hotkeys-js receives Playwright key presses. */
export async function focusTldrawApplication(
  page: Page,
  click?: { x: number; y: number },
  opts?: { escape?: boolean },
) {
  if (opts?.escape !== false) await page.keyboard.press("Escape");
  if (click) await page.mouse.click(click.x, click.y);
  await page.evaluate(() => {
    (window as any).__solidrawEditor.focus();
  });
  return page.getByRole("application", { name: "tldraw" });
}

export async function center(page: Page, key: string): Promise<{ x: number; y: number }> {
  await expect.poll(async () => (await shapes(page))[key], { timeout: 45_000 }).toBeTruthy();
  return page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k);
    const b = ed.getShapePageBounds(s!.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, key);
}

async function canvasBox(page: Page) {
  const canvas = page.getByTestId("canvas");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("tldraw canvas not found");
  return { canvas, box };
}

/** Drag using canvas-local hover so long moves stay tracked by tldraw. */
export async function dragOnCanvas(
  page: Page,
  fromScreen: { x: number; y: number },
  toScreen: { x: number; y: number },
) {
  const { canvas, box } = await canvasBox(page);
  const from = { x: fromScreen.x - box.x, y: fromScreen.y - box.y };
  const to = { x: toScreen.x - box.x, y: toScreen.y - box.y };
  await canvas.hover({ position: from });
  await page.waitForTimeout(80);
  await page.mouse.down();
  for (let i = 1; i <= 24; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / 24, y: from.y + ((to.y - from.y) * i) / 24 };
    await canvas.hover({ position: p });
    await page.mouse.move(box.x + p.x, box.y + p.y);
  }
  await page.mouse.up();
}

/**
 * Hold Vite's HMR update messages to this page (they are queued, not dropped)
 * until release(), so a canvas edit can be made against metas that lag source.
 * Install before openEditor.
 */
export async function delayHmr(page: Page) {
  let hold = false;
  const messages: { send: (message: string | Buffer) => void; message: string | Buffer }[] = [];
  await page.routeWebSocket("**", (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (hold && typeof message === "string" && /"type":"(update|full-reload)"/.test(message)) { messages.push({ send: (m) => ws.send(m), message }); return; }
      ws.send(message);
    });
    ws.onMessage((message) => server.send(message));
  });
  return { hold: () => { hold = true; }, release: () => { hold = false; for (const m of messages.splice(0)) m.send(m.message); } };
}
