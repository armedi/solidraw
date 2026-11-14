/**
 * Canvas → code bridge. Requests go to the SoliDraw middleware inside the Vite
 * dev server (`/__solidraw/api/<method>`), which edits the user's source on
 * disk; Vite's watcher then drives exactly one in-place canvas reconcile.
 */
export type SolidrawSource = {
  file: string;
  line: number;
  column: number;
  /** Structural element id (see server/ids.ts). */
  stableId: string;
  id?: string;
  /** Canvas instance key (`file#stableId`), when known. */
  key?: string;
  revision?: string;
  tag?: string;
};

export type StructureEditResult =
  | { ok: true; newContent?: string; line?: number; column?: number; written?: boolean; stableId?: string; removed?: RemovedJsxElement; revision?: string }
  | { ok: false; error: string; locked?: boolean };

export type PatchProps = Record<string, string | number | boolean>;
import type { SourceBatch, SourceBatchResult } from "../shared/source-batch.ts";
export type { SourceBatch, SourceBatchResult, SourceOperation, SourceLocator } from "../shared/source-batch.ts";

/** No answer from the dev server: the batch may or may not have been applied. */
export class SourceBatchUnavailable extends Error {}

/**
 * Unlike the other calls, a batch is retried by the writer when the answer is
 * lost, so an absent answer must be distinguishable from a refusal. A response
 * the server did send is authoritative even when it is an error.
 */
export async function applySourceBatch(batch: SourceBatch, signal?: AbortSignal): Promise<SourceBatchResult> {
  let res: Response;
  try {
    res = await fetch(`${apiBase}/applySourceBatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch),
      signal,
    });
  } catch (e) {
    throw new SourceBatchUnavailable(e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) {
    // A 5xx without a result body is an unanswered request, not a refusal: the
    // server may have committed before it failed to reply.
    const body = await res.json().catch(() => null);
    if (body && typeof body === "object") return body as SourceBatchResult;
    throw new SourceBatchUnavailable(`HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as SourceBatchResult;
  } catch (e) {
    throw new SourceBatchUnavailable(e instanceof Error ? e.message : String(e));
  }
}
export type RemovedJsxElement = { text: string; parentStableId: string; index: number };
export type { ConvertedNode, CheckMermaidResult, ConvertMermaidResult, MermaidHistoryResult, MermaidStatusResult } from "../server/convert-mermaid.ts";
export type { BlockReason } from "../server/mermaid-eligibility.ts";
import type { ConvertedNode, CheckMermaidResult, ConvertMermaidResult, MermaidHistoryResult, MermaidStatusResult } from "../server/convert-mermaid.ts";

/** Synthetic stable id for the scene entry's JSX return root (see server/scene-root.ts). */
export const SCENE_ROOT_STABLE_ID = "__root__";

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
  return { file: source.file, line: source.line, column: source.column, stableId: source.stableId, ...(source.revision ? { revision: source.revision } : {}), ...(source.tag ? { expectedTag: source.tag } : {}) };
}

export function patchJsx(source: SolidrawSource, props: PatchProps): Promise<StructureEditResult> {
  return callApi("patchJsxProps", { ...sourceArgs(source), props });
}

export function reorderJsxChildren(parent: SolidrawSource, orderedKeys: string[]) {
  return callApi<StructureEditResult>("reorderJsxChildren", {
    file: parent.file,
    parentLine: parent.line,
    parentColumn: parent.column,
    parentStableId: parent.stableId,
    orderedKeys,
  });
}

export function insertJsxChild(parent: SolidrawSource, tag: string, props: PatchProps) {
  return callApi<StructureEditResult & { stableId?: string }>("insertJsxChild", {
    file: parent.file,
    parentLine: parent.line,
    parentColumn: parent.column,
    parentStableId: parent.stableId,
    tag,
    props,
  });
}

export function deleteJsxElement(source: SolidrawSource) {
  return callApi<StructureEditResult>("deleteJsxElement", sourceArgs(source));
}

export function restoreJsxElement(parent: SolidrawSource, index: number, text: string) {
  return callApi<StructureEditResult>("restoreJsxElement", {
    file: parent.file, parentLine: parent.line, parentColumn: parent.column,
    parentStableId: parent.stableId, index, text,
  });
}

export function checkMermaidConvertible(source: SolidrawSource) {
  return callApi<CheckMermaidResult>("checkMermaidConvertible", sourceArgs(source));
}

export function convertMermaidToShapes(source: SolidrawSource, txId: string, expectedSource: string, children: ConvertedNode[]) {
  return callApi<ConvertMermaidResult>("convertMermaidToShapes", { ...sourceArgs(source), txId, expectedSource, children });
}

export function undoMermaidConversion(txId: string) {
  return callApi<MermaidHistoryResult>("undoMermaidConversion", { txId });
}

export function redoMermaidConversion(txId: string) {
  return callApi<MermaidHistoryResult>("redoMermaidConversion", { txId });
}

export function mermaidConversionStatus(txId: string) {
  return callApi<MermaidStatusResult>("mermaidConversionStatus", { txId });
}

export function moveJsxToParent(source: SolidrawSource, parent: SolidrawSource) {
  return callApi<StructureEditResult>("moveJsxToParent", {
    ...sourceArgs(source),
    parentLine: parent.line,
    parentColumn: parent.column,
    parentStableId: parent.stableId,
  });
}

export function resolveSceneRoot(file: string) {
  return callApi<StructureEditResult & { kind?: string; line?: number; column?: number; stableId?: string }>(
    "resolveSceneRoot",
    { file },
  );
}

export function ensureRefOnShape(source: SolidrawSource) {
  return callApi<StructureEditResult & { refName?: string }>("ensureRefOnShape", sourceArgs(source));
}

export function patchArrowTerminal(source: SolidrawSource, prop: "start" | "end", value: string) {
  return callApi<StructureEditResult>("patchArrowTerminal", { ...sourceArgs(source), prop, value });
}

export function wrapJsxChildrenInGroup(
  parent: SolidrawSource,
  orderedChildStableIds: string[],
  groupProps: PatchProps,
) {
  return callApi<StructureEditResult & { stableId?: string }>("wrapJsxChildrenInGroup", {
    file: parent.file,
    parentLine: parent.line,
    parentColumn: parent.column,
    parentStableId: parent.stableId,
    orderedChildStableIds,
    groupProps,
  });
}

export function unwrapJsxGroup(source: SolidrawSource) {
  return callApi<StructureEditResult>("unwrapJsxGroup", sourceArgs(source));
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
