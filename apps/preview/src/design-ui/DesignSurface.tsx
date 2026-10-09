/* @jsxImportSource react */
import { useEffect, useState } from "react";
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

  useEffect(() => {
    const ro = new ResizeObserver(() => setCompact(window.innerWidth < 720));
    ro.observe(document.body);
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
                };
                win.__solidrawEditor = ed;
              }
              exposeSolidrawSyncMetricsOnWindow();
              mountSolidScene(ed, () => App(), { fit: true });
              wireCanvasToCode(ed);
              const sceneHmrUrl = import.meta.env.VITE_SOLIDRAW_SCENE_HMR_URL as string | undefined;
              let remountInFlight = false;
              const remountSceneFromDisk = async () => {
                if (remountInFlight) return;
                remountInFlight = true;
                bumpRemount();
                try {
                  const mod = sceneHmrUrl
                    ? await import(/* @vite-ignore */ sceneHmrUrl)
                    : await import("@solidraw/scene");
                  mountSolidScene(ed, () => mod.default());
                } finally {
                  remountInFlight = false;
                }
              };
              import.meta.hot?.on("solidraw:scene-changed", () => {
                bumpSceneChangeEvent();
                void remountSceneFromDisk();
              });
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
