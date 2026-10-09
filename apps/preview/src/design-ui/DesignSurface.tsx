/* @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { Tldraw, type Editor } from "tldraw";
import "tldraw/tldraw.css";
import "./design-ui.css";
import App from "@solidraw/scene";
import { getLastReconcileStats, renderSolidApp, setEditor } from "@solidraw/renderer";
import { wireCanvasToCode } from "../canvas-sync";
import { LayersPanel } from "./LayersPanel.tsx";
import { Toolbar } from "./Toolbar.tsx";
import { InspectorPanel } from "./InspectorPanel.tsx";
import { SolidrawRectUtil } from "./SolidrawRectUtil.tsx";
import {
  bumpReconcile,
  bumpRemount,
  bumpSceneChangeEvent,
  exposeSolidrawSyncMetricsOnWindow,
} from "../solidraw-sync-metrics.ts";
import { applyDiskLayoutsToEditor, extractDiskLayouts } from "../disk-layout-sync.ts";

function mountSolidScene(
  editor: Editor,
  sceneFactory: () => unknown = () => App(),
  opts?: { fit?: boolean },
) {
  setEditor(editor);
  renderSolidApp(sceneFactory);
  bumpReconcile();
  const stats = getLastReconcileStats();
  if (stats && import.meta.env.DEV) {
    console.debug("[solidraw] reconcile", stats);
  }
  if (opts?.fit) {
    requestAnimationFrame(() => editor.zoomToFit({ animation: { duration: 120 } }));
  }
}

export function DesignSurface() {
  const [editor, setEd] = useState<Editor | null>(null);
  const [compact, setCompact] = useState(() => window.innerWidth < 720);
  const [sceneLoadError, setSceneLoadError] = useState<string | null>(null);
  const lastGoodSceneRef = useRef<() => unknown>(() => App());

  useEffect(() => {
    const ro = new ResizeObserver(() => setCompact(window.innerWidth < 720));
    ro.observe(document.body);
    if (import.meta.env.DEV) {
      (window as unknown as { __solidrawForceExpandedPanels?: () => void }).__solidrawForceExpandedPanels =
        () => setCompact(false);
    }
    return () => ro.disconnect();
  }, []);

  return (
    <div className="design-root">
      <Toolbar editor={editor} />
      <div className={`design-body${compact ? " compact" : ""}`}>
        {editor
          ? <LayersPanel editor={editor} collapsed={compact} />
          : <aside className="design-panel" />}
        <div className="design-canvas">
          {sceneLoadError
            ? (
              <div className="scene-load-error" role="alert">
                Scene failed to load — showing last good canvas. {sceneLoadError}
              </div>
            )
            : null}
          <Tldraw
            hideUi
            shapeUtils={[SolidrawRectUtil]}
            persistenceKey={window.self === window.top ? "solidraw-basic-preview" : undefined}
            onMount={(ed) => {
              setEd(ed);
              if (import.meta.env.DEV) {
                const win = window as unknown as {
                  __solidrawEditor?: Editor;
                  __solidrawRemount?: () => Promise<void>;
                  __solidrawLastReconcile?: () => ReturnType<typeof getLastReconcileStats>;
                };
                win.__solidrawEditor = ed;
                win.__solidrawLastReconcile = getLastReconcileStats;
              }
              exposeSolidrawSyncMetricsOnWindow();
              mountSolidScene(ed, lastGoodSceneRef.current, { fit: true });
              wireCanvasToCode(ed);
              let remountInFlight = false;
              let remountQueued = false;
              const remountSceneFromDisk = async () => {
                if (remountInFlight) {
                  remountQueued = true;
                  return;
                }
                remountInFlight = true;
                do {
                  remountQueued = false;
                  bumpRemount();
                  try {
                    lastGoodSceneRef.current = () => App();
                    setSceneLoadError(null);
                    mountSolidScene(ed, lastGoodSceneRef.current);
                  } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    setSceneLoadError(msg);
                    console.error("[solidraw] scene remount failed", e);
                  }
                } while (remountQueued);
                remountInFlight = false;
              };
              const onDiskSourceMessage = (ev: MessageEvent) => {
                const data = ev.data;
                if (!data || typeof data !== "object" || data.type !== "solidraw:disk-source") return;
                if (typeof data.content !== "string") return;
                try {
                  applyDiskLayoutsToEditor(ed, extractDiskLayouts(data.content));
                } catch (e) {
                  console.warn("[solidraw] disk layout sync failed", e);
                }
              };
              window.addEventListener("message", onDiskSourceMessage);
              import.meta.hot?.on(
                "solidraw:scene-changed",
                async (data: { changedFile?: string }) => {
                  bumpSceneChangeEvent();
                  const urls = new Set<string>();
                  const sceneHmrUrl = import.meta.env.VITE_SOLIDRAW_SCENE_HMR_URL as string | undefined;
                  if (sceneHmrUrl) urls.add(sceneHmrUrl.split("?")[0]);
                  if (data?.changedFile) {
                    urls.add(`/@fs${data.changedFile.replace(/\\/g, "/")}`);
                  }
                  for (const base of urls) {
                    try {
                      const res = await fetch(`${base}?raw`, { cache: "no-store" });
                      if (!res.ok) continue;
                      applyDiskLayoutsToEditor(ed, extractDiskLayouts(await res.text()));
                    } catch {
                      /* preview-only sync when shell postMessage is unavailable */
                    }
                  }
                },
              );
              if (import.meta.env.DEV) {
                (window as unknown as { __solidrawRemount?: () => Promise<void> }).__solidrawRemount =
                  remountSceneFromDisk;
              }
            }}
          />
        </div>
        {editor
          ? <InspectorPanel editor={editor} collapsed={compact} />
          : <aside className="design-panel right" />}
      </div>
    </div>
  );
}
