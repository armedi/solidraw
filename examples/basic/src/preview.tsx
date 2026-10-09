import React from "react";
import { createRoot } from "react-dom/client";
import { Tldraw, type Editor, type TLShape } from "tldraw";
import "tldraw/tldraw.css";
import App from "./App";
import { renderSolidApp, setEditor } from "@solidraw/renderer";

type SolidrawMeta = {
  file: string;
  line: number;
  column: number;
  id: string;
};

function metaFromShape(meta: Record<string, unknown> | undefined): SolidrawMeta | undefined {
  if (!meta) return undefined;
  const id = String(meta.solidrawSource ?? "");
  if (!id) return undefined;
  const file = String(meta.solidrawFile ?? "");
  const line = Number(meta.solidrawLine ?? 0);
  const column = Number(meta.solidrawColumn ?? 0);
  if (file) return { file, line, column, id };
  const parts = id.split(":");
  if (parts.length < 3) return undefined;
  const col = Number(parts.pop());
  const ln = Number(parts.pop());
  const f = parts.join(":");
  return { file: f, line: ln, column: col, id };
}

type PendingPatch = {
  source: SolidrawMeta;
  props: Record<string, number>;
};

const SOLIDRAW_PREFIX = "shape:solidraw-";

function geoSize(shape: TLShape): { w: number; h: number } {
  const p = shape.props as { w?: number; h?: number };
  return { w: p.w ?? 120, h: p.h ?? 80 };
}

function mountSolidScene(editor: Editor) {
  setEditor(editor);
  const stale = editor.getCurrentPageShapes().filter((s) => String(s.id).startsWith(SOLIDRAW_PREFIX));
  if (stale.length) editor.deleteShapes(stale.map((s) => s.id));
  renderSolidApp(() => App());
}

function wireCanvasToCode(editor: Editor) {
  const pending = new Map<string, PendingPatch>();

  editor.sideEffects.registerBeforeChangeHandler("shape", (_prev, next, changeSource) => {
    if (changeSource !== "user") return next;
    const source = metaFromShape(next.meta);
    if (!source) return next;
    const { w, h } = geoSize(next);
    pending.set(next.id, {
      source,
      props: { x: next.x, y: next.y, w, h },
    });
    return next;
  });

  editor.addListener("event", (info) => {
    if (info.name !== "pointer_up" || pending.size === 0) return;
    for (const patch of pending.values()) {
      window.parent.postMessage({ type: "solidraw:patch", ...patch }, "*");
    }
    pending.clear();
  });
}

const rootEl = document.getElementById("preview-root")!;

createRoot(rootEl).render(
  React.createElement(Tldraw, {
    persistenceKey: window.self === window.top ? "solidraw-basic-preview" : undefined,
    onMount: (editor: Editor) => {
      mountSolidScene(editor);
      wireCanvasToCode(editor);
      requestAnimationFrame(() => {
        editor.zoomToFit({ animation: { duration: 120 } });
      });
      import.meta.hot?.accept("./App.tsx", () => {
        mountSolidScene(editor);
        editor.zoomToFit({ animation: { duration: 120 } });
      });
    },
  }),
);
