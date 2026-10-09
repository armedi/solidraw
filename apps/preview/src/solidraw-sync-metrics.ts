export type SolidrawSyncMetrics = {
  remountCount: number;
  reconcileCount: number;
  sceneChangeEvents: number;
};

const metrics: SolidrawSyncMetrics = {
  remountCount: 0,
  reconcileCount: 0,
  sceneChangeEvents: 0,
};

export function getSolidrawSyncMetrics(): SolidrawSyncMetrics {
  return { ...metrics };
}

export function resetSolidrawSyncMetrics() {
  metrics.remountCount = 0;
  metrics.reconcileCount = 0;
  metrics.sceneChangeEvents = 0;
}

export function bumpRemount() {
  metrics.remountCount++;
}

export function bumpReconcile() {
  metrics.reconcileCount++;
}

export function bumpSceneChangeEvent() {
  metrics.sceneChangeEvents++;
}

export function exposeSolidrawSyncMetricsOnWindow() {
  const win = window as unknown as {
    __solidrawSyncMetrics?: () => SolidrawSyncMetrics;
    __solidrawResetSyncMetrics?: () => void;
  };
  win.__solidrawSyncMetrics = getSolidrawSyncMetrics;
  win.__solidrawResetSyncMetrics = resetSolidrawSyncMetrics;
}
