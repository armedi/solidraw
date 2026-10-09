/* @jsxImportSource react */
import React, { useEffect, useMemo, useState } from "react";
import { postSelect } from "../design-bridge";
import { metaFromShape } from "../canvas-sync";

function buildTree(shapes) {
  const mapped = shapes.filter((s) => s.meta?.solidrawSource);
  const byId = new Map(mapped.map((s) => [String(s.id), s]));
  const sortShapes = (list) => [...list].sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
  const childrenOf = (parentId) => sortShapes(mapped.filter((s) => String(s.parentId) === parentId));
  const walk = (shape, depth) => ({
    shape,
    depth,
    children: childrenOf(String(shape.id)).map((c) => walk(c, depth + 1)),
  });
  const roots = sortShapes(mapped.filter((s) => !byId.get(String(s.parentId))));
  return roots.map((r) => walk(r, 0));
}

function layerLabel(shape) {
  const tag = String(shape.meta?.solidrawTag ?? shape.type);
  const name = String(shape.meta?.solidrawName ?? "");
  if (name) return `${tag} · ${name}`;
  if (shape.type === "geo") {
    const p = shape.props;
    return `${tag} · ${Math.round(p.w ?? 0)}×${Math.round(p.h ?? 0)}`;
  }
  return tag;
}

function LayerRow({ node, editor, selectedIds, collapsed, onToggle, hoverId, setHoverId }) {
  const { shape, depth, children } = node;
  const id = String(shape.id);
  const hasKids = children.length > 0;
  const isCollapsed = collapsed.has(id);
  const source = metaFromShape(shape.meta);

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
          />
        ))}
    </>
  );
}

export function LayersPanel({ editor, collapsed }) {
  const [folded, setFolded] = useState(() => new Set());
  const [hoverId, setHoverId] = useState(null);
  const [shapes, setShapes] = useState([]);
  const [selectedIds, setSelectedIds] = useState(() => new Set());

  useEffect(() => {
    const sync = () => {
      setShapes(editor.getCurrentPageShapes().filter((s) => s.meta?.solidrawSource));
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
          />
        ))}
      </div>
    </aside>
  );
}
