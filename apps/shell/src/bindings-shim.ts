import type { Bindings } from "../../../bindings.d.ts";

async function rpc<T>(method: string, args: unknown[] = []): Promise<T> {
  const res = await fetch("/api/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, args }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? res.statusText);
  return json.result as T;
}

/** HTTP fallback when the shell is opened outside deno desktop (dev in a browser). */
export const httpBindings: Bindings = {
  getProjectRoot: () => rpc("getProjectRoot"),
  openFolder: (path) => rpc("openFolder", [path]),
  listProjectFiles: () => rpc("listProjectFiles"),
  readProjectFile: (path) => rpc("readProjectFile", [path]),
  writeProjectFile: (path, content) => rpc("writeProjectFile", [path, content]),
  getDevSyncMetrics: () => rpc("getDevSyncMetrics"),
  resetDevSyncMetrics: () => rpc("resetDevSyncMetrics"),
  getPreviewUrl: () => rpc("getPreviewUrl"),
  patchJsxProp: (req) => rpc("patchJsxProp", [req]),
  patchJsxProps: (req) => rpc("patchJsxProps", [req]),
  reorderJsxSibling: (req) => rpc("reorderJsxSibling", [req]),
  reorderJsxChildren: (req) => rpc("reorderJsxChildren", [req]),
  insertJsxChild: (req) => rpc("insertJsxChild", [req]),
  deleteJsxElement: (req) => rpc("deleteJsxElement", [req]),
  moveJsxToParent: (req) => rpc("moveJsxToParent", [req]),
  inspectJsxElementLayout: (req) => rpc("inspectJsxElementLayout", [req]),
  inspectJsxElement: (req) => rpc("inspectJsxElement", [req]),
  getUiState: () => rpc("getUiState"),
  saveUiState: (state) => rpc("saveUiState", [state]),
  getDevServerLog: () => rpc("getDevServerLog"),
  revealSource: async (source) => {
    (globalThis as unknown as { __solidrawReveal?: (s: unknown) => void }).__solidrawReveal?.(
      source,
    );
  },
};

export function getBindings(): Bindings {
  // deno desktop injects `bindings` globally in the webview.
  if (typeof (globalThis as { bindings?: Bindings }).bindings !== "undefined") {
    return (globalThis as unknown as { bindings: Bindings }).bindings;
  }
  return httpBindings;
}
