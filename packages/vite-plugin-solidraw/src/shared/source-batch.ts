/** A locator is meaningful only in the file revision accompanying its batch. */
export type SourceLocator = { stableId: string; line: number; column: number; tag: string };
/**
 * Internal `patchJsxProps` value: remove the attribute instead of writing one.
 * Used when a canvas edit clears an optional object prop such as image `crop`.
 * No real prop value can collide with it (the JSON/object writers never emit a
 * bare string beginning with `@remove:`).
 */
export const REMOVE_PROP = "@remove:";
export type SourceProps = Record<string, string | number | boolean>;
/** The binding props carried by an arrow terminal edit. */
export type SourceArrowBinding = {
  normalizedAnchor: { x: number; y: number };
  isExact: boolean;
  isPrecise: boolean;
  snap: string;
};
/** Handles name elements, not positions. `as` introduces a handle for a new element. */
export type SourceOperation =
  | { method: "patchJsxProps"; target: string; props: SourceProps }
  | { method: "patchArrowTerminal"; target: string; prop: "start" | "end"; value: string | { ref: string; binding?: SourceArrowBinding } }
  | { method: "ensureRefOnShape"; target: string }
  | { method: "deleteJsxElement" | "unwrapJsxGroup"; target: string }
  | { method: "moveJsxToParent"; target: string; parent: string; props: SourceProps }
  | { method: "reorderJsxChildren"; parent: string; children: string[] }
  /** `children` is server-generated literal markup only (a duplicated table's rows). */
  | { method: "insertJsxChild"; parent: string; tag: string; props: SourceProps; as: string; children?: string }
  | { method: "restoreJsxElement"; parent: string; index: number; text: string; as: string }
  | { method: "wrapJsxChildrenInGroup"; parent: string; children: string[]; props: SourceProps; as: string };

export type SourceBatch = {
  /** Client-generated; the server returns its stored result when the same
   * batch is sent again (a retry after a lost response), never applying it twice. */
  batchId: string;
  file: string;
  revision: string;
  elements: Record<string, SourceLocator>;
  operations: SourceOperation[];
};
export type SourceBatchResult =
  | { ok: true; revision: string; written: boolean; locators: Record<string, SourceLocator | null>; removed: Record<string, { text: string; parentStableId: string; index: number }> }
  | { ok: false; error: string; conflict?: boolean; revision?: string; locked?: boolean };
