import type { Bindings, SolidrawSource, StructureEditResult } from "../../../bindings.d.ts";

export type PatchProps = Record<string, string | number | boolean>;

export function postPatch(source: SolidrawSource, props: PatchProps) {
  window.parent.postMessage({
    type: "solidraw:patch",
    source: { ...source, id: source.stableId },
    props,
  }, "*");
}

export function postSelect(source: SolidrawSource) {
  window.parent.postMessage({
    type: "solidraw:select",
    source: { ...source, id: source.stableId },
  }, "*");
}

export type InspectResponse = {
  ok: boolean;
  tag?: string;
  props?: Array<{ name: string; locked: boolean; value?: string | number | boolean }>;
  error?: string;
};

let inspectSeq = 0;
const inspectWaiters = new Map<number, (r: InspectResponse) => void>();

let structureSeq = 0;
const structureWaiters = new Map<number, (r: StructureEditResult) => void>();

window.addEventListener("message", (ev) => {
  const data = ev.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "solidraw:inspect-response") {
    const cb = inspectWaiters.get(data.id);
    if (cb) {
      inspectWaiters.delete(data.id);
      cb(data.result as InspectResponse);
    }
  }
  if (data.type === "solidraw:structure-response") {
    const cb = structureWaiters.get(data.id);
    if (cb) {
      structureWaiters.delete(data.id);
      cb(data.result as StructureEditResult);
    }
  }
});

export function inspectJsx(source: SolidrawSource): Promise<InspectResponse> {
  const id = ++inspectSeq;
  return new Promise((resolve) => {
    inspectWaiters.set(id, resolve);
    window.parent.postMessage({ type: "solidraw:inspect-request", id, source }, "*");
    setTimeout(() => {
      if (inspectWaiters.has(id)) {
        inspectWaiters.delete(id);
        resolve({ ok: false, error: "Inspect timed out" });
      }
    }, 8000);
  });
}

export function requestStructure(
  method: string,
  args: Record<string, unknown>,
): Promise<StructureEditResult> {
  const id = ++structureSeq;
  return new Promise((resolve) => {
    structureWaiters.set(id, resolve);
    window.parent.postMessage({ type: "solidraw:structure-request", id, method, args }, "*");
    setTimeout(() => {
      if (structureWaiters.has(id)) {
        structureWaiters.delete(id);
        resolve({ ok: false, error: "Structure edit timed out" });
      }
    }, 8000);
  });
}

export function reorderJsxSibling(source: SolidrawSource, direction: "up" | "down") {
  return requestStructure("reorderJsxSibling", {
    file: source.file,
    line: source.line,
    column: source.column,
    stableId: source.stableId,
    direction,
  });
}

export function reorderJsxChildren(
  file: string,
  parentLine: number,
  parentColumn: number,
  orderedKeys: string[],
  parentStableId?: string,
) {
  return requestStructure("reorderJsxChildren", {
    file,
    parentLine,
    parentColumn,
    orderedKeys,
    parentStableId,
  });
}

export function insertJsxChild(
  file: string,
  parentLine: number,
  parentColumn: number,
  tag: string,
  props: PatchProps,
  parentStableId?: string,
) {
  return requestStructure("insertJsxChild", {
    file,
    parentLine,
    parentColumn,
    tag,
    props,
    parentStableId,
  });
}

export function deleteJsxElement(source: SolidrawSource) {
  return requestStructure("deleteJsxElement", {
    file: source.file,
    line: source.line,
    column: source.column,
    stableId: source.stableId,
  });
}

export function moveJsxToParent(source: SolidrawSource, parent: SolidrawSource) {
  return requestStructure("moveJsxToParent", {
    file: source.file,
    line: source.line,
    column: source.column,
    stableId: source.stableId,
    parentLine: parent.line,
    parentColumn: parent.column,
    parentStableId: parent.stableId,
  });
}

/** Shape of the `inspectJsxElementLayout` binding, kept in sync with `bindings.d.ts`. */
export type InspectLayoutResponse = Awaited<
  ReturnType<Bindings["inspectJsxElementLayout"]>
>;

export function inspectJsxLayout(source: SolidrawSource): Promise<InspectLayoutResponse> {
  return requestStructure("inspectJsxElementLayout", {
    file: source.file,
    line: source.line,
    column: source.column,
    stableId: source.stableId,
  }) as Promise<InspectLayoutResponse>;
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
