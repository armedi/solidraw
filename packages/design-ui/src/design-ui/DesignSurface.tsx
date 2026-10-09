/* @jsxImportSource react */
import { useEffect, useState } from "react";
import { Tldraw, type Editor } from "tldraw";
import "tldraw/tldraw.css";
import "./design-ui.css";
import App from "@solidraw/scene";
import { renderSolidApp, setEditor } from "@solidraw/renderer";
import { wireCanvasToCode } from "../canvas-sync";
import { LayersPanel } from "./LayersPanel.tsx";
import { Toolbar } from "./Toolbar.tsx";
import { InspectorPanel } from "./InspectorPanel.tsx";
import { SolidrawRectUtil } from "./SolidrawRectUtil.tsx";

const SOLIDRAW_PREFIX = "shape:solidraw-";

function mountSolidScene(editor: Editor) {
  setEditor(editor);
  const stale = editor.getCurrentPageShapes().filter((s) =>
    String(s.id).startsWith(SOLIDRAW_PREFIX)
  );
  if (stale.length) editor.deleteShapes(stale.map((s) => s.id));
  renderSolidApp(() => App());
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
              mountSolidScene(ed);
              wireCanvasToCode(ed);
              requestAnimationFrame(() => ed.zoomToFit({ animation: { duration: 120 } }));
              import.meta.hot?.accept("@solidraw/scene", () => {
                mountSolidScene(ed);
                ed.zoomToFit({ animation: { duration: 120 } });
              });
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
