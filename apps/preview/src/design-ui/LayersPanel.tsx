/* @jsxImportSource react */
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type { Editor, TLShape } from "tldraw";
import { inspectJsxLayout, postSelect, reorderJsxSibling } from "../design-bridge";
import { metaFromShape } from "../canvas-sync";

type LayerNode = {
  shape: TLShape;
  depth: number;
  children: LayerNode[];
};

/** Per-JSX-source lock state: dynamic children (e.g. `<For>`) cannot be reordered. */
type LockMap = Partial<Record<string, boolean>>;

function buildTree(shapes: TLShape[]): LayerNode[] {
  const mapped = shapes.filter((s) => s.meta?.solidrawStableId || s.meta?.solidrawSource);
  const byId = new Map<string, TLShape>(mapped.map((s) => [String(s.id), s] as const));
  const sortShapes = (list: TLShape[]) =>
    [...list].sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
  const childrenOf = (parentId: string) => sortShapes(mapped.filter((s) => String(s.parentId) === parentId));
  const walk = (shape: TLShape, depth: number): LayerNode => ({
    shape,
    depth,
    children: childrenOf(String(shape.id)).map((c) => walk(c, depth + 1)),
  });
  const roots = sortShapes(mapped.filter((s) => !byId.get(String(s.parentId))));
  return roots.map((r) => walk(r, 0));
}

function layerLabel(shape: TLShape): string {
  const props = shape.props as Record<string, unknown>;
  const tag = String(shape.meta?.solidrawTag ?? shape.type);
  const name = String(shape.meta?.solidrawName ?? "");
  if (name) return `${tag} · ${name}`;
  if (shape.type === "solidraw-rect" || shape.type === "geo") {
    return `${tag} · ${Math.round(Number(props.w ?? 0))}×${Math.round(Number(props.h ?? 0))}`;
  }
  return tag;
}

function LayerRow({ node, editor, selectedIds, collapsed, onToggle, hoverId, setHoverId, lockMap, setLockMap }: {
  node: LayerNode;
  editor: Editor;
  selectedIds: Set<string>;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  hoverId: string | null;
  setHoverId: (id: string | null) => void;
  lockMap: LockMap;
  setLockMap: Dispatch<SetStateAction<LockMap>>;
}) {
  const { shape, depth, children } = node;
  const id = String(shape.id);
  const hasKids = children.length > 0;
  const isCollapsed = collapsed.has(id);
  const source = metaFromShape(shape.meta);
  const lockKey = source?.stableId ?? source?.id ?? "";
  const locked = source ? lockMap[lockKey] ?? false : false;

  useEffect(() => {
    if (!source || lockMap[lockKey] !== undefined) return;
    void inspectJsxLayout(source).then((res) => {
      if (res.ok) {
        const isLocked = res.childrenLocked || res.ownChildrenLocked;
        setLockMap((prev) => ({ ...prev, [lockKey]: isLocked }));
      }
    });
  }, [lockKey]);

  const reorder = (direction: "up" | "down") => {
    if (!source || locked) return;
    void reorderJsxSibling(source, direction);
  };

  return (
    <>
      <div
        className={`layer-row${selectedIds.has(id) ? " selected" : ""}${hoverId === id ? " hovered" : ""}`}
        style={{ paddingLeft: 8 + depth * 12 }}
        onMouseEnter={() => {
          setHoverId(id);
          editor.setHintingShapes([shape.id]);
        }}
        onMouseLeave={() => {
          setHoverId(null);
          editor.setHintingShapes([]);
        }}
        onClick={() => {
          editor.select(shape.id);
          if (source) postSelect(source);
        }}
      >
        <span
          className="chevron"
          onClick={(e) => {
            e.stopPropagation();
            if (hasKids) onToggle(id);
          }}
        >
          {hasKids ? (isCollapsed ? "▸" : "▾") : " "}
        </span>
        <span className="label">{layerLabel(shape)}</span>
        {source && (
          <span className="layer-actions" onClick={(e) => e.stopPropagation()}>
            {locked ? (
              <span
                className="layer-lock"
                title="Children are dynamic in source (e.g. &lt;For&gt;) — reorder locked"
              >
                🔒
              </span>
            ) : (
              <>
                <button type="button" title="Move up (JSX)" onClick={() => reorder("up")}>
                  ▲
                </button>
                <button type="button" title="Move down (JSX)" onClick={() => reorder("down")}>
                  ▼
                </button>
              </>
            )}
          </span>
        )}
      </div>
      {hasKids &&
        !isCollapsed &&
        children.map((c) => (
          <LayerRow
            key={String(c.shape.id)}
            node={c}
            editor={editor}
            selectedIds={selectedIds}
            collapsed={collapsed}
            onToggle={onToggle}
            hoverId={hoverId}
            setHoverId={setHoverId}
            lockMap={lockMap}
            setLockMap={setLockMap}
          />
        ))}
    </>
  );
}

export function LayersPanel({ editor, collapsed }: { editor: Editor; collapsed: boolean }) {
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [shapes, setShapes] = useState<TLShape[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [lockMap, setLockMap] = useState<LockMap>({});

  useEffect(() => {
    const sync = () => {
      setShapes(editor.getCurrentPageShapes().filter((s) => s.meta?.solidrawStableId || s.meta?.solidrawSource));
      setSelectedIds(new Set(editor.getSelectedShapeIds().map(String)));
    };
    sync();
    return editor.store.listen(sync, { scope: "document" });
  }, [editor]);

  const tree = useMemo(() => buildTree(shapes), [shapes]);

  if (collapsed) {
    return (
      <aside className="design-panel collapsed">
        <div className="panel-head">L</div>
      </aside>
    );
  }

  return (
    <aside className="design-panel">
      <div className="panel-head">
        <span>Layers</span>
      </div>
      <div className="panel-body">
        {tree.map((node) => (
          <LayerRow
            key={String(node.shape.id)}
            node={node}
            editor={editor}
            selectedIds={selectedIds}
            collapsed={folded}
            onToggle={(id) => {
              setFolded((prev) => {
                const next = new Set(prev);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              });
            }}
            hoverId={hoverId}
            setHoverId={setHoverId}
            lockMap={lockMap}
            setLockMap={setLockMap}
          />
        ))}
      </div>
    </aside>
  );
}
