import type { SolidrawSource } from "../../../bindings.d.ts";

export type PatchProps = Record<string, string | number | boolean>;

export function postPatch(source: SolidrawSource, props: PatchProps) {
  window.parent.postMessage({ type: "solidraw:patch", source, props }, "*");
}

export function postSelect(source: SolidrawSource) {
  window.parent.postMessage({ type: "solidraw:select", source }, "*");
}

export type InspectResponse = {
  ok: boolean;
  tag?: string;
  props?: Array<{ name: string; locked: boolean; value?: string | number | boolean }>;
  error?: string;
};

let inspectSeq = 0;
const inspectWaiters = new Map<number, (r: InspectResponse) => void>();

window.addEventListener("message", (ev) => {
  const data = ev.data;
  if (!data || data.type !== "solidraw:inspect-response") return;
  const cb = inspectWaiters.get(data.id);
  if (cb) {
    inspectWaiters.delete(data.id);
    cb(data.result as InspectResponse);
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
