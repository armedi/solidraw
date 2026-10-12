import { useEffect, useState } from "react";
import { Tldraw, type Editor } from "tldraw";
import { getLastReconcileStats, mountScene, onReconcile, setEditor } from "vite-plugin-solidraw/renderer";
import { wireCanvasToCode } from "./canvas-sync.ts";
import { LayersPanel } from "./LayersPanel.tsx";
import { Toolbar } from "./Toolbar.tsx";
import { InspectorPanel } from "./InspectorPanel.tsx";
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

export function DesignSurface({ options }: { options: SolidrawClientOptions }) {
  const [editor, setEd] = useState<Editor | null>(null);
  const [compact, setCompact] = useState(() => window.innerWidth < 720);
  const [sceneError, setSceneError] = useState<string | null>(null);

  useEffect(() => {
    const ro = new ResizeObserver(() => setCompact(window.innerWidth < 720));
    ro.observe(document.body);
    return () => ro.disconnect();
  }, []);

  // tldraw's default shortcuts live in its (hidden) UI; wire the essentials.
  useEffect(() => {
    if (!editor) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (editor.getEditingShapeId()) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        const ids = editor.getSelectedShapeIds();
        if (ids.length) {
          e.preventDefault();
          editor.deleteShapes(ids);
        }
      } else if (e.key === "Escape") {
        editor.selectNone();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    let cancelled = false;
    let latestTs: number | undefined;
    let running: Promise<void> | null = null;
    let dirty = false;

    const load = async (first: boolean) => {
      const ts = latestTs;
      try {
        const mod = await options.loadScene(ts);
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
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[solidraw] scene load failed", e);
        setSceneError(msg);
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
    <div className="design-root">
      <Toolbar editor={editor} />
      <div className={`design-body${compact ? " compact" : ""}`}>
        {editor ? <LayersPanel editor={editor} collapsed={compact} /> : <aside className="design-panel" />}
        <div className="design-canvas">
          {sceneError
            ? (
              <div className="scene-load-error" role="alert" data-testid="scene-error">
                Source has an error — showing last good canvas. {sceneError}
              </div>
            )
            : null}
          <Tldraw
            hideUi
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
        </div>
        {editor ? <InspectorPanel editor={editor} collapsed={compact} /> : <aside className="design-panel right" />}
      </div>
    </div>
  );
}
