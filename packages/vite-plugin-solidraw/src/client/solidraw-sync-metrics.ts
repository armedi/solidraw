/** Counters exposed on `window` for tests and debugging. */
export type SolidrawSyncMetrics = {
  /** `solidraw:scene-changed` events received from the dev server. */
  sceneChangeEvents: number;
  /** Full reconciles (initial mount + solid-refresh invalidation fallbacks). */
  reconcileCount: number;
  /** Incremental renderer batch flushes (HMR + signals). */
  hmrBatchCount: number;
  /** Full-tree fallback remounts after module invalidation. */
  fallbackRemountCount: number;
  /** Reconciles triggered by Solid signals inside the scene (incremental prop batches). */
  signalReconcileCount: number;
  /** Shapes created / updated / deleted by incremental batches since last reset. */
  shapesCreated: number;
  shapesUpdated: number;
  shapesDeleted: number;
  /** `solidraw:scene-error` events (unparseable intermediate saves). */
  sceneErrors: number;
  lastRevision: number;
  /** File path from the latest save-driven HMR (before the next batch flush). */
  pendingSaveFile: string | null;
  /** Scene entry module was in the last Vite HMR batch (internal). */
  pendingEntryHmr: boolean;
  pendingEntryLoadTs: number | null;
  entryHotRefresh: boolean;
  entryOrderRefresh: boolean;
  /** Layout element count changed in a scene module (e.g. group wrap in Showcase). */
  sceneStructuralRefresh: boolean;
  pendingStructuralRefreshTs: number | null;
  /** Component modules Vite reported in the last `vite:beforeUpdate`. */
  lastHotUpdateFiles: string[];
  /** Reason strings from the last batch flush(es) in the current save window. */
  lastBatchReasons: string[];
};

const store: SolidrawSyncMetrics = {
  sceneChangeEvents: 0,
  reconcileCount: 0,
  hmrBatchCount: 0,
  fallbackRemountCount: 0,
  signalReconcileCount: 0,
  shapesCreated: 0,
  shapesUpdated: 0,
  shapesDeleted: 0,
  sceneErrors: 0,
  lastRevision: 0,
  pendingSaveFile: null,
  pendingEntryHmr: false,
  pendingEntryLoadTs: null,
  entryHotRefresh: false,
  entryOrderRefresh: false,
  sceneStructuralRefresh: false,
  pendingStructuralRefreshTs: null,
  lastHotUpdateFiles: [],
  lastBatchReasons: [],
};

export const metrics = store;

export function recordBatchStats(stats: { created: number; updated: number; deleted: number }, reason: string) {
  store.hmrBatchCount++;
  store.shapesCreated += stats.created;
  store.shapesUpdated += stats.updated;
  store.shapesDeleted += stats.deleted;
  store.lastBatchReasons.push(reason);
  if (reason === "signal") store.signalReconcileCount++;
}

export function exposeSolidrawSyncMetricsOnWindow() {
  const win = window as unknown as Record<string, unknown>;
  win.__solidrawSyncMetrics = () => ({ ...store, lastBatchReasons: [...store.lastBatchReasons] });
  win.__solidrawResetSyncMetrics = () => {
    for (const k of Object.keys(store) as Array<keyof SolidrawSyncMetrics>) {
      if (k === "lastRevision") continue;
      if (k === "pendingSaveFile") store[k] = null;
      else if (k === "pendingEntryHmr") store[k] = false;
      else if (k === "pendingEntryLoadTs" || k === "pendingStructuralRefreshTs") store[k] = null;
      else if (k === "entryHotRefresh" || k === "entryOrderRefresh" || k === "sceneStructuralRefresh") store[k] = false;
      else if (k === "lastHotUpdateFiles" || k === "lastBatchReasons") store[k] = [];
      else store[k] = 0;
    }
  };
}
