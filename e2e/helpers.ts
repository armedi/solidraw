import { expect, type Page } from "@playwright/test";
import { parse } from "@babel/parser";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../examples/basic");
export const APP = path.join(EXAMPLE, "src/App.tsx");
export const BADGE = path.join(EXAMPLE, "src/Badge.tsx");
export const COUNTER = path.join(EXAMPLE, "src/Counter.tsx");
export const ARTIFACTS = process.env.SOLIDRAW_ARTIFACTS ?? "/opt/cursor/artifacts";

export type ShapeInfo = { id: string; type: string; x: number; y: number; w?: number; h?: number; text?: string; color?: string };

export function read(file: string) {
  return readFileSync(file, "utf8");
}

/** Like an editor saving: plain overwrite of the file on disk. */
export function save(file: string, content: string) {
  writeFileSync(file, content);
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
};

export function metrics(page: Page): Promise<Metrics> {
  return page.evaluate(() => (window as any).__solidrawSyncMetrics());
}

export async function resetMetrics(page: Page) {
  await page.evaluate(() => (window as any).__solidrawResetSyncMetrics());
}

/** Load the editor, mark the window (a full reload would drop the marker) and count `load` events. */
export async function openEditor(page: Page) {
  const loads = { count: 0 };
  page.on("load", () => loads.count++);
  await page.goto("/");
  await page.waitForFunction(() => {
    const ed = (window as any).__solidrawEditor;
    return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
  });
  await page.evaluate(() => ((window as any).__solidrawBootMarker = "alive"));
  await page.waitForTimeout(300);
  await resetMetrics(page);
  return loads;
}

export async function expectNoReload(page: Page, loads: { count: number }) {
  expect(loads.count).toBe(1);
  expect(await page.evaluate(() => (window as any).__solidrawBootMarker)).toBe("alive");
}

/** Wait, then assert the metrics did not move for `ms` (no write-back / HMR loop). */
export async function expectSettled(page: Page, ms = 1500): Promise<Metrics> {
  await page.waitForTimeout(400);
  const a = await metrics(page);
  await page.waitForTimeout(ms);
  const b = await metrics(page);
  expect(b).toEqual(a);
  return b;
}

export function ids(all: Record<string, ShapeInfo>) {
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.id]));
}

/** Screen-space center of the shape rendered for a given element key. */
/** Install capture-phase Ctrl/Cmd+G handlers so Playwright keyboard matches canvas group/ungroup. */
export async function installGroupShortcutBridge(page: Page) {
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const prevG = (window as any).__solidrawGroupBridge;
    const prevU = (window as any).__solidrawUngroupBridge;
    if (prevG) document.removeEventListener("keydown", prevG, true);
    if (prevU) document.removeEventListener("keydown", prevU, true);
    const group = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key.toLowerCase() !== "g" || !(e.ctrlKey || e.metaKey)) return;
      if (ed.getSelectedShapeIds().length < 2) return;
      e.preventDefault();
      ed.markHistoryStoppingPoint("group");
      ed.groupShapes(ed.getSelectedShapeIds());
    };
    const ungroup = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.key.toLowerCase() !== "g" || !(e.ctrlKey || e.metaKey)) return;
      if (!ed.getSelectedShapeIds().length) return;
      e.preventDefault();
      ed.markHistoryStoppingPoint("ungroup");
      ed.ungroupShapes(ed.getSelectedShapeIds());
    };
    (window as any).__solidrawGroupBridge = group;
    (window as any).__solidrawUngroupBridge = ungroup;
    document.addEventListener("keydown", group, true);
    document.addEventListener("keydown", ungroup, true);
  });
}

/** Fire the same hotkey path tldraw uses for menu shortcuts (Playwright keys often miss hotkeys-js). */
export async function pressEditorShortcut(page: Page, key: string, opts?: { shift?: boolean }) {
  await page.evaluate(
    ({ key, shift }) => {
      const ed = (window as any).__solidrawEditor;
      ed.focus();
      const mac = /Mac|iPhone|iPod|iPad/i.test(navigator.platform);
      const mod = mac ? { metaKey: true } : { ctrlKey: true };
      const payload = {
        key: key.length === 1 ? key.toLowerCase() : key,
        code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
        ...mod,
        shiftKey: Boolean(shift),
        bubbles: true,
        cancelable: true,
      };
      document.body.dispatchEvent(new KeyboardEvent("keydown", payload));
      document.body.dispatchEvent(new KeyboardEvent("keyup", payload));
    },
    { key, shift: opts?.shift },
  );
}

export function center(page: Page, key: string): Promise<{ x: number; y: number }> {
  return page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, key);
}
