/* @jsxImportSource react */
import { useValue, type Editor } from "tldraw";

const TOOLS = [
  { id: "select", label: "↖", title: "Select / Move" },
  { id: "frame", label: "▢", title: "Frame tool" },
  { id: "geo", label: "▭", title: "Rectangle" },
  { id: "text", label: "T", title: "Text" },
] as const;

export function Toolbar({ editor }: { editor: Editor | null }) {
  const tool = useValue("current-tool", () => editor?.getCurrentToolId() ?? "select", [editor]);
  const zoom = useValue("zoom", () => Math.round((editor?.getZoomLevel() ?? 1) * 100), [editor]);

  if (!editor) {
    return <header className="design-toolbar" style={{ opacity: 0.4 }}>Loading canvas…</header>;
  }

  return (
    <header className="design-toolbar">
      <div className="tool-group">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            type="button"
            title={t.title}
            className={tool === t.id ? "active" : ""}
            onClick={() => editor.setCurrentTool(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="zoom">
        <button type="button" onClick={() => editor.zoomOut()} title="Zoom out">−</button>
        <span style={{ minWidth: 44, textAlign: "center" }}>{zoom}%</span>
        <button type="button" onClick={() => editor.zoomIn()} title="Zoom in">+</button>
        <button
          type="button"
          onClick={() => editor.zoomToFit({ animation: { duration: 120 } })}
          title="Zoom to fit"
        >
          Fit
        </button>
      </div>
    </header>
  );
}
