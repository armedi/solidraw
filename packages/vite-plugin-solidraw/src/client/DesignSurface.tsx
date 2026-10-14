import { useEffect, useState } from "react";
import { Tldraw, type Editor } from "tldraw";
import {
  fallbackRemount,
  getLastReconcileStats,
  hotRefreshScene,
  mountScene,
  onReconcile,
  setEditor,
} from "vite-plugin-solidraw/renderer";
import { wireCanvasToCode } from "./canvas-sync.ts";
import { SolidrawRectUtil } from "./SolidrawRectUtil.tsx";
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

const SHAPE_UTILS = [SolidrawRectUtil];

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

  useEffect(() => {
    if (!editor) return;
    let cancelled = false;

    const resolveScene = async () => {
      if (options.getScene) return options.getScene()!;
      const mod = await options.loadScene!();
      const Scene = mod.default;
      if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
      return Scene;
    };

    void resolveScene()
      .then((Scene) => {
        mountScene(Scene, "mount");
        setSceneError(null);
        requestAnimationFrame(() => editor.zoomToFit({ animation: { duration: 0 } }));
      })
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
    win.__solidrawHmrInvalidate = () => {
      if (cancelled) return;
      void (options.loadScene ? options.loadScene(Date.now()) : resolveScene())
        .then(async (res) => {
          const Scene = typeof res === "function" ? res : (res as { default?: () => unknown }).default!;
          fallbackRemount(Scene);
          metrics.reconcileCount++;
        })
        .catch((e) => {
          console.error("[solidraw] fallback remount failed", e);
          setSceneError(e instanceof Error ? e.message : String(e));
        });
    };

    options.hot?.on("solidraw:scene-changed", (raw) => {
      const data = raw as { revision: number; file: string; ts: number };
      metrics.sceneChangeEvents++;
      metrics.lastRevision = data.revision;
      metrics.pendingSaveFile = data.file;
      metrics.lastBatchReasons = [];
      if (!options.loadScene) return;
      void options
        .loadScene(data.ts)
        .then((mod) => {
          const Scene = mod.default;
          if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
          hotRefreshScene(Scene);
        })
        .catch((e) => console.error("[solidraw] hot refresh failed", e));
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
    });

    return () => {
      cancelled = true;
      offReconcile();
      delete win.__solidrawHmrInvalidate;
    };
  }, [editor, options]);

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Tldraw
        shapeUtils={SHAPE_UTILS}
        onMount={(ed) => {
          setEditor(ed);
          const win = window as unknown as Record<string, unknown>;
          win.__solidrawEditor = ed;
          win.__solidrawLastReconcile = getLastReconcileStats;
          exposeSolidrawSyncMetricsOnWindow();
          wireCanvasToCode(ed);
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
