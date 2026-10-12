import { useEffect, useState } from "react";
import { Tldraw, type Editor } from "tldraw";
import { getLastReconcileStats, mountScene, onReconcile, setEditor } from "vite-plugin-solidraw/renderer";
import { wireCanvasToCode } from "./canvas-sync.ts";
import { SolidrawRectUtil } from "./SolidrawRectUtil.tsx";
import { exposeSolidrawSyncMetricsOnWindow, metrics } from "./solidraw-sync-metrics.ts";

export type HotContext = {
  on: (event: string, cb: (data: any) => void) => void;
};

export type SolidrawClientOptions = {
  /** Import the scene entry; `t` busts the module cache after an edit. */
  loadScene: (t?: number) => Promise<{ default?: () => unknown }>;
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
    let latestTs: number | undefined;
    let running: Promise<void> | null = null;
    let dirty = false;

    const load = async (first: boolean) => {
      try {
        const mod = await options.loadScene(latestTs);
        if (cancelled) return;
        const App = mod.default;
        if (typeof App !== "function") throw new Error("Scene entry has no default export component");
        const stats = mountScene(() => App(), first ? "mount" : "hmr");
        metrics.reconcileCount++;
        if (stats) {
          metrics.shapesCreated += stats.created;
          metrics.shapesDeleted += stats.deleted;
        }
        setSceneError(null);
        if (first) requestAnimationFrame(() => editor.zoomToFit({ animation: { duration: 0 } }));
      } catch (e) {
        // Keep the last good canvas; surface the error.
        console.error("[solidraw] scene load failed", e);
        setSceneError(e instanceof Error ? e.message : String(e));
      }
    };

    // Coalesce bursts: at most one load in flight, one queued.
    const request = () => {
      if (running) {
        dirty = true;
        return;
      }
      running = (async () => {
        do {
          dirty = false;
          await load(false);
        } while (dirty && !cancelled);
        running = null;
      })();
    };

    void load(true);
    const offSignal = onReconcile((_s, reason) => {
      if (reason === "signal") metrics.signalReconcileCount++;
    });
    options.hot?.on("solidraw:scene-changed", (data: { ts: number; revision: number }) => {
      metrics.sceneChangeEvents++;
      metrics.lastRevision = data.revision;
      latestTs = data.ts;
      request();
    });
    options.hot?.on("solidraw:scene-error", (data: { file: string; message: string }) => {
      metrics.sceneErrors++;
      setSceneError(`${data.file}: ${data.message}`);
    });
    options.hot?.on("solidraw:scene-error-cleared", () => setSceneError(null));

    return () => {
      cancelled = true;
      offSignal();
    };
  }, [editor]);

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
            Source has an error — showing the last good canvas.{"\n"}{sceneError}
          </div>
        )
        : null}
    </div>
  );
}
