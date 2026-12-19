import { useCallback } from "react";
import { Tldraw, type Editor } from "tldraw";
import { setEditor as setRendererEditor } from "vite-plugin-solidraw/renderer";
import { MermaidShapeUtil } from "../client/MermaidShapeUtil.tsx";
import { TableShapeUtil } from "../client/TableShapeUtil.tsx";
import { StackShapeUtil } from "../client/StackShapeUtil.tsx";
import { installExportBridge } from "./bridge.ts";

const shapeUtils = [MermaidShapeUtil, TableShapeUtil, StackShapeUtil];

/**
 * The export page's whole surface: tldraw with its defaults plus the Mermaid
 * shape util, no UI, no focus, and none of the editor's write-back wiring. The
 * tldraw store stays writable and in-memory because the renderer needs
 * `createShapes`/`updateShapes` (and tldraw's `isReadonly` blocks them).
 *
 * `page` is the `?page=` module path; without it the editor mounts with no
 * scene and the bridge's `loadPage` swaps pages in place.
 */
export function ExportSurface({ page }: { page?: string }) {
  const onMount = useCallback(
    (editor: Editor) => {
      setRendererEditor(editor);
      installExportBridge(editor, page || undefined);
    },
    [page],
  );

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Tldraw hideUi autoFocus={false} shapeUtils={shapeUtils} onMount={onMount} />
    </div>
  );
}
