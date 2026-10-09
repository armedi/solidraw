export type SolidrawSyncMetrics = {
  remountCount: number;
  reconcileCount: number;
  sceneChangeEvents: number;
  fullPageReloadCount: number;
};

function metricsStore(): SolidrawSyncMetrics {
  const win = window as unknown as { __solidrawSyncMetricsStore?: SolidrawSyncMetrics };
  if (!win.__solidrawSyncMetricsStore) {
    win.__solidrawSyncMetricsStore = {
      remountCount: 0,
      reconcileCount: 0,
      sceneChangeEvents: 0,
      fullPageReloadCount: 0,
    };
  }
  return win.__solidrawSyncMetricsStore;
}

export function getSolidrawSyncMetrics(): SolidrawSyncMetrics {
  return { ...metricsStore() };
}

export function resetSolidrawSyncMetrics() {
  const m = metricsStore();
  m.remountCount = 0;
  m.reconcileCount = 0;
  m.sceneChangeEvents = 0;
  m.fullPageReloadCount = 0;
}

export function bumpFullPageReload() {
  metricsStore().fullPageReloadCount++;
}

export function bumpRemount() {
  metricsStore().remountCount++;
}

export function bumpReconcile() {
  metricsStore().reconcileCount++;
}

export function bumpSceneChangeEvent() {
  metricsStore().sceneChangeEvents++;
}

export function exposeSolidrawSyncMetricsOnWindow() {
  const win = window as unknown as {
    __solidrawSyncMetrics?: () => SolidrawSyncMetrics;
    __solidrawResetSyncMetrics?: () => void;
  };
  win.__solidrawSyncMetrics = getSolidrawSyncMetrics;
  win.__solidrawResetSyncMetrics = resetSolidrawSyncMetrics;
}
