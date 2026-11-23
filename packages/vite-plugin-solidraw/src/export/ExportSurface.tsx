import { useCallback } from "react";
import { Tldraw, type Editor } from "tldraw";
import { mountScene, setEditor as setRendererEditor } from "vite-plugin-solidraw/renderer";
import { MermaidShapeUtil } from "../client/MermaidShapeUtil.tsx";
import { installExportBridge } from "./bridge.ts";

const shapeUtils = [MermaidShapeUtil];

/**
 * The export page's whole surface: tldraw with its defaults plus the Mermaid
 * shape util, no UI, no focus, and none of the editor's write-back wiring. The
 * tldraw store stays writable and in-memory because the renderer needs
 * `createShapes`/`updateShapes` (and tldraw's `isReadonly` blocks them).
 */
export function ExportSurface({ page }: { page: string }) {
  const onMount = useCallback(
    (editor: Editor) => {
      setRendererEditor(editor);
      installExportBridge(editor, page, mountExportScene(editor, page));
    },
    [page],
  );

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Tldraw hideUi autoFocus={false} shapeUtils={shapeUtils} onMount={onMount} />
    </div>
  );
}

async function mountExportScene(editor: Editor, page: string): Promise<void> {
  const url = page.startsWith("/") ? page : `/${page}`;
  let Scene: unknown;
  try {
    const mod = await import(/* @vite-ignore */ url);
    Scene = mod.default;
  } catch (error) {
    throw new Error(`page ${page} failed to load: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof Scene !== "function") {
    throw new Error(`page ${page} has no default-export component`);
  }
  try {
    mountScene(() => Scene as () => unknown);
  } catch (error) {
    throw new Error(`page ${page} failed to render: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Frame the scene so shape components mount and request their fonts.
  editor.zoomToFit({ animation: { duration: 0 } });
}
