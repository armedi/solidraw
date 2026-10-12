/** Counters exposed on `window` for tests and debugging. */
export type SolidrawSyncMetrics = {
  /** `solidraw:scene-changed` events received from the dev server. */
  sceneChangeEvents: number;
  /** Scene (re)loads that reconciled the canvas (initial mount + one per valid save). */
  reconcileCount: number;
  /** Reconciles triggered by Solid signals inside the scene (not by saves). */
  signalReconcileCount: number;
  /** Shapes created / deleted by save-driven reconciles. */
  shapesCreated: number;
  shapesDeleted: number;
  /** `solidraw:scene-error` events (unparseable intermediate saves). */
  sceneErrors: number;
  lastRevision: number;
};

const store: SolidrawSyncMetrics = {
  sceneChangeEvents: 0,
  reconcileCount: 0,
  signalReconcileCount: 0,
  shapesCreated: 0,
  shapesDeleted: 0,
  sceneErrors: 0,
  lastRevision: 0,
};

export const metrics = store;

export function exposeSolidrawSyncMetricsOnWindow() {
  const win = window as unknown as Record<string, unknown>;
  win.__solidrawSyncMetrics = () => ({ ...store });
  win.__solidrawResetSyncMetrics = () => {
    for (const k of Object.keys(store) as Array<keyof SolidrawSyncMetrics>) {
      if (k !== "lastRevision") store[k] = 0;
    }
  };
}
