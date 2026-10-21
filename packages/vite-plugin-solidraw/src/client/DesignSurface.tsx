import { useEffect, useState } from "react";
import {
  AssetRecordType,
  DEFAULT_SUPPORTED_IMAGE_TYPES,
  DEFAULT_SUPPORT_VIDEO_TYPES,
  getHashForBuffer,
  getMediaAssetInfoPartial,
  Tldraw,
  type Editor,
} from "tldraw";
import {
  beginSuppressIncrementalSync,
  commitStructuralRemovals,
  endSuppressIncrementalSync,
  fallbackRemount,
  getLastReconcileStats,
  mountScene,
  onReconcile,
  hotRefreshEntryScene,
  setEditor,
} from "vite-plugin-solidraw/renderer";
import { clearCanvasOrderSnapshot, wireCanvasToCode } from "./canvas-sync.ts";
import {
  exposeSolidrawSyncMetricsOnWindow,
  metrics,
  recordBatchStats,
} from "./solidraw-sync-metrics.ts";

export type HotContext = {
  on: (event: string, cb: (data: unknown) => void) => void;
};

export type SolidrawClientOptions = {
  getScene?: () => (() => unknown) | undefined;
  loadScene?: (t?: number) => Promise<{ default?: () => unknown }>;
  sceneModuleUrl?: string;
  hot?: HotContext;
};

const errorStyle: React.CSSProperties = {
  position: "absolute",
  zIndex: 1000,
  left: "50%",
  transform: "translateX(-50%)",
  bottom: 64,
  maxWidth: "min(720px, 90vw)",
  padding: "8px 12px",
  borderRadius: 8,
  background: "rgba(140, 20, 20, 0.92)",
  color: "white",
  font: "12px/1.4 ui-monospace, monospace",
  whiteSpace: "pre-wrap",
  pointerEvents: "none",
};

/** The SoliDraw page: tldraw with its default UI, driven by the user's Solid scene. */
export function DesignSurface({ options }: { options: SolidrawClientOptions }) {
  const [editor, setEd] = useState<Editor | null>(null);
  const [sceneError, setSceneError] = useState<string | null>(null);
  const sceneEntryRel = options.sceneModuleUrl?.replace(/^\//, "") ?? null;

  useEffect(() => {
    if (!editor) return;
    let cancelled = false;

    const resolveScene = async () => {
      if (options.getScene) {
        const Scene = options.getScene();
        if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
        return Scene;
      }
      const mod = await options.loadScene!();
      const Scene = mod.default;
      if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
      return Scene;
    };

    const mount = () => {
      if (options.getScene) {
        mountScene(() => options.getScene!() as () => unknown, "mount");
      } else {
        void resolveScene().then((Scene) => mountScene(() => Scene, "mount"));
      }
      setSceneError(null);
      requestAnimationFrame(() => editor.zoomToFit({ animation: { duration: 0 } }));
    };

    void (options.getScene ? Promise.resolve(mount()) : resolveScene().then(() => mount()))
      .catch((e) => {
        console.error("[solidraw] scene load failed", e);
        setSceneError(e instanceof Error ? e.message : String(e));
      });

    const offReconcile = onReconcile((stats, reason) => {
      if (reason === "mount") {
        metrics.reconcileCount++;
        metrics.shapesCreated += stats.created;
        metrics.shapesUpdated += stats.updated;
        metrics.shapesDeleted += stats.deleted;
        return;
      }
      if (reason === "fallback") {
        metrics.fallbackRemountCount++;
        metrics.reconcileCount++;
        metrics.shapesCreated += stats.created;
        metrics.shapesUpdated += stats.updated;
        metrics.shapesDeleted += stats.deleted;
        return;
      }
      if (reason === "hmr") {
        metrics.hmrBatchCount++;
        metrics.shapesCreated += stats.created;
        metrics.shapesUpdated += stats.updated;
        metrics.shapesDeleted += stats.deleted;
        metrics.lastBatchReasons.push(reason);
        return;
      }
      recordBatchStats(stats, reason);
    });

    const win = window as unknown as Record<string, unknown>;
    const loadLatestScene = (cb: (Scene: () => unknown) => void) => {
      if (options.loadScene) {
        void options.loadScene(Date.now())
          .then((mod) => cb((mod as { default: () => unknown }).default))
          .catch((e) => {
            console.error("[solidraw] scene reload failed", e);
            setSceneError(e instanceof Error ? e.message : String(e));
          });
        return;
      }
      if (options.getScene) cb(options.getScene() as () => unknown);
    };
    win.__solidrawRefreshScene = () => {
      if (cancelled) return;
      if (childStructuralTimer) {
        clearTimeout(childStructuralTimer);
        childStructuralTimer = null;
      }
      loadLatestScene((Scene) => hotRefreshEntryScene(() => Scene));
    };
    win.__solidrawHmrInvalidate = () => {
      if (cancelled) return;
      loadLatestScene((Scene) => fallbackRemount(() => Scene));
    };

    let lastEntryRefreshTs = -1;
    let entryIncrementalSuppressed = false;
    let childStructuralTimer: ReturnType<typeof setTimeout> | null = null;
    const runChildStructuralRefreshWhenIdle = () => {
      if (cancelled) return;
      const ed = win.__solidrawEditor as { inputs: { isPointing: boolean; isDragging: boolean }; getEditingShapeId: () => unknown } | undefined;
      const g = globalThis as typeof globalThis & {
        __solidrawCanvasSyncFlushing?: () => boolean;
        __solidrawCanvasSyncFlushScheduled?: () => boolean;
        __solidrawGroupWrapBusy?: () => boolean;
      };
      const canvasBusy =
        g.__solidrawCanvasSyncFlushing?.() ||
        g.__solidrawCanvasSyncFlushScheduled?.() ||
        g.__solidrawGroupWrapBusy?.() ||
        false;
      if (
        canvasBusy ||
        ed?.inputs.isPointing ||
        ed?.inputs.isDragging ||
        ed?.getEditingShapeId()
      ) {
        childStructuralTimer = setTimeout(runChildStructuralRefreshWhenIdle, 120);
        return;
      }
      childStructuralTimer = null;
      loadLatestScene((Scene) => hotRefreshEntryScene(() => Scene));
      commitStructuralRemovals();
      clearCanvasOrderSnapshot();
    };
    const scheduleChildStructuralRefresh = () => {
      if (childStructuralTimer) clearTimeout(childStructuralTimer);
      const pending =
        (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals?.() ??
        0;
      const delayMs = pending > 0 ? 120 : 400;
      childStructuralTimer = setTimeout(runChildStructuralRefreshWhenIdle, delayMs);
    };
    win.__solidrawScheduleChildStructuralRefresh = scheduleChildStructuralRefresh;
    const applyEntrySceneRefresh = (ts: number, preserveInstanceKeys: boolean) => {
      if (ts === lastEntryRefreshTs) return;
      lastEntryRefreshTs = ts;
      metrics.pendingEntryLoadTs = null;
      const run = (Scene: () => unknown) => {
        if (typeof Scene !== "function") return;
        hotRefreshEntryScene(() => Scene, preserveInstanceKeys ? { preserveInstanceKeys: true } : undefined);
        commitStructuralRemovals();
        clearCanvasOrderSnapshot();
      };
      loadLatestScene((Scene) => run(Scene));
    };
    options.hot?.on("solidraw:scene-changed", (raw) => {
      const data = raw as {
        revision: number;
        file: string;
        ts: number;
        entryHotRefresh?: boolean;
        entryOrderRefresh?: boolean;
        sceneStructuralRefresh?: boolean;
      };
      metrics.sceneChangeEvents++;
      metrics.lastRevision = data.revision;
      metrics.pendingSaveFile = data.file;
      metrics.lastBatchReasons = [];
      metrics.entryHotRefresh = !!data.entryHotRefresh;
      metrics.entryOrderRefresh = !!data.entryOrderRefresh;
      metrics.sceneStructuralRefresh = !!data.sceneStructuralRefresh;
      if (data.sceneStructuralRefresh) {
        metrics.pendingStructuralRefreshTs = data.ts;
        if (sceneEntryRel && data.file !== sceneEntryRel) scheduleChildStructuralRefresh();
      }
      if (sceneEntryRel && data.file === sceneEntryRel) {
        metrics.pendingEntryLoadTs = data.ts;
        if (data.entryHotRefresh || data.entryOrderRefresh) {
          beginSuppressIncrementalSync();
          entryIncrementalSuppressed = true;
        }
      }
    });
    options.hot?.on("solidraw:scene-error", (raw) => {
      const data = raw as { file: string; message: string };
      metrics.sceneErrors++;
      setSceneError(`${data.file}: ${data.message}`);
    });
    options.hot?.on("solidraw:scene-error-cleared", () => setSceneError(null));

    const hot = options.hot as (HotContext & { on?: (event: string, cb: (payload: unknown) => void) => void }) | undefined;
    hot?.on?.("vite:beforeUpdate", (raw) => {
      const payload = raw as { updates?: Array<{ path?: string }> };
      metrics.lastHotUpdateFiles = (payload.updates ?? []).map((u) => u.path ?? "").filter(Boolean);
      const matchesEntry = (p: string) => {
        if (!sceneEntryRel) return false;
        const s = p.replace(/^\//, "");
        if (s === sceneEntryRel) return true;
        return s.endsWith(`/${sceneEntryRel}`) || s.endsWith(`\\${sceneEntryRel}`);
      };
      metrics.pendingEntryHmr =
        !!sceneEntryRel && metrics.lastHotUpdateFiles.some(matchesEntry);
    });
    hot?.on?.("vite:afterUpdate", () => {
      queueMicrotask(() => {
        queueMicrotask(() => {
          try {
            const ts = metrics.pendingEntryLoadTs;
            if (ts != null && metrics.pendingEntryHmr && metrics.entryHotRefresh) {
              applyEntrySceneRefresh(ts, false);
              return;
            }
            if (ts != null && metrics.pendingEntryHmr && metrics.entryOrderRefresh) {
              applyEntrySceneRefresh(ts, true);
              return;
            }
            commitStructuralRemovals();
          } finally {
            if (entryIncrementalSuppressed) {
              endSuppressIncrementalSync();
              entryIncrementalSuppressed = false;
            }
          }
        });
      });
    });

    return () => {
      cancelled = true;
      offReconcile();
      delete win.__solidrawHmrInvalidate;
      delete win.__solidrawRefreshScene;
      delete win.__solidrawScheduleChildStructuralRefresh;
    };
  }, [editor, options]);

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Tldraw
        onMount={(ed) => {
          setEditor(ed);
          const win = window as unknown as Record<string, unknown>;
          win.__solidrawEditor = ed;
          win.__solidrawLastReconcile = getLastReconcileStats;
          exposeSolidrawSyncMetricsOnWindow();
          wireCanvasToCode(ed, sceneEntryRel);
          ed.registerExternalAssetHandler("file", async ({ file, assetId: providedId }) => {
            const isImage = (DEFAULT_SUPPORTED_IMAGE_TYPES as readonly string[]).includes(file.type);
            const isVideo = (DEFAULT_SUPPORT_VIDEO_TYPES as readonly string[]).includes(file.type);
            const buf = await file.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let bin = "";
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
            const res = await fetch("/__solidraw/api/saveAsset", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ fileName: file.name, data: btoa(bin) }),
            });
            const json = (await res.json()) as { ok?: boolean; src?: string };
            if (!json.ok || !json.src) throw new Error("saveAsset failed");
            const assetId = providedId ?? AssetRecordType.createId(getHashForBuffer(buf));
            const partial = await getMediaAssetInfoPartial(file, assetId, isImage, isVideo);
            partial.props.src = json.src;
            return AssetRecordType.create(partial);
          });
          ed.focus();
          setEd(ed);
        }}
      />
      {sceneError
        ? (
          <div role="alert" data-testid="scene-error" style={errorStyle}>
            Source has error — showing the last good canvas.{"\n"}{sceneError}
          </div>
        )
        : null}
    </div>
  );
}
