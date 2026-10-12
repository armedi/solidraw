/**
 * Canvas → code bridge. Requests go to the SoliDraw middleware inside the Vite
 * dev server (`/__solidraw/api/<method>`), which edits the user's source on
 * disk; Vite's watcher then drives exactly one in-place canvas reconcile.
 */
import { reconcile } from "vite-plugin-solidraw/renderer";

export type SolidrawSource = {
  file: string;
  line: number;
  column: number;
  /** Structural element id (see server/ids.ts). */
  stableId: string;
  id?: string;
};

export type StructureEditResult =
  | { ok: true; newContent?: string; line?: number; column?: number; written?: boolean }
  | { ok: false; error: string; locked?: boolean };

export type PatchProps = Record<string, string | number | boolean>;

let apiBase = "/__solidraw/api";
export function setApiBase(base: string) {
  apiBase = base;
}

export async function callApi<T = unknown>(method: string, args: Record<string, unknown>): Promise<T> {
  try {
    const res = await fetch(`${apiBase}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    return (await res.json()) as T;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) } as T;
  }
}

function sourceArgs(source: SolidrawSource) {
  return { file: source.file, line: source.line, column: source.column, stableId: source.stableId };
}

/**
 * Prop patches are coalesced per element for a short window so typing "250"
 * into the inspector produces one write, not three.
 */
const pendingPatches = new Map<string, { source: SolidrawSource; props: PatchProps; timer: ReturnType<typeof setTimeout> }>();
const PATCH_DEBOUNCE_MS = 120;

export function postPatch(source: SolidrawSource, props: PatchProps, opts?: { immediate?: boolean }) {
  const key = `${source.file}#${source.stableId}`;
  const prev = pendingPatches.get(key);
  if (prev) clearTimeout(prev.timer);
  const merged = { ...(prev?.props ?? {}), ...props };
  const flush = () => {
    pendingPatches.delete(key);
    void callApi("patchJsxProps", { ...sourceArgs(source), props: merged }).then((r) => {
      const res = r as StructureEditResult;
      if (!res.ok) {
        // Read-only (computed) prop or bad request: snap the canvas back to the source.
        console.warn("[solidraw] patch refused:", res.error);
        reconcile("restore");
      }
    });
  };
  if (opts?.immediate) {
    pendingPatches.delete(key);
    flush();
    return;
  }
  pendingPatches.set(key, { source, props: merged, timer: setTimeout(flush, PATCH_DEBOUNCE_MS) });
}

/** Open the element in the user's editor via Vite's built-in launch-editor endpoint. */
export function postSelect(source: SolidrawSource) {
  if (!source.file) return;
  const loc = source.line ? `:${source.line}:${source.column + 1}` : "";
  void fetch(`/__open-in-editor?file=${encodeURIComponent(source.file + loc)}`).catch(() => {});
}

export type InspectResponse = {
  ok: boolean;
  tag?: string;
  props?: Array<{ name: string; locked: boolean; value?: string | number | boolean }>;
  error?: string;
};

export function inspectJsx(source: SolidrawSource): Promise<InspectResponse> {
  return callApi("inspectJsxElement", sourceArgs(source));
}

export type InspectLayoutResponse =
  | {
    ok: true;
    parentLine: number;
    parentColumn: number;
    childrenLocked: boolean;
    ownChildrenLocked: boolean;
    siblings: Array<{ line: number; column: number; key: string; tag: string }>;
  }
  | { ok: false; error: string };

export function inspectJsxLayout(source: SolidrawSource): Promise<InspectLayoutResponse> {
  return callApi("inspectJsxElementLayout", sourceArgs(source));
}

export function requestStructure(method: string, args: Record<string, unknown>): Promise<StructureEditResult> {
  return callApi(method, args);
}

export function reorderJsxSibling(source: SolidrawSource, direction: "up" | "down") {
  return requestStructure("reorderJsxSibling", { ...sourceArgs(source), direction });
}

export function reorderJsxChildren(
  file: string,
  parentLine: number,
  parentColumn: number,
  orderedKeys: string[],
  parentStableId?: string,
) {
  return requestStructure("reorderJsxChildren", { file, parentLine, parentColumn, orderedKeys, parentStableId });
}

export function insertJsxChild(
  file: string,
  parentLine: number,
  parentColumn: number,
  tag: string,
  props: PatchProps,
  parentStableId?: string,
) {
  return requestStructure("insertJsxChild", { file, parentLine, parentColumn, tag, props, parentStableId });
}

export function deleteJsxElement(source: SolidrawSource) {
  return requestStructure("deleteJsxElement", sourceArgs(source));
}

export function moveJsxToParent(source: SolidrawSource, parent: SolidrawSource) {
  return requestStructure("moveJsxToParent", {
    ...sourceArgs(source),
    parentLine: parent.line,
    parentColumn: parent.column,
    parentStableId: parent.stableId,
  });
}

export function richTextToPlain(richText: unknown): string {
  if (!richText || typeof richText !== "object") return "";
  const doc = richText as { content?: Array<{ content?: Array<{ text?: string }> }> };
  const parts: string[] = [];
  for (const block of doc.content ?? []) {
    for (const span of block.content ?? []) {
      if (span.text) parts.push(span.text);
    }
  }
  return parts.join("\n");
}
