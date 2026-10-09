/* @jsxImportSource react */
import { useCallback, useEffect, useState } from "react";
import type { Editor, TLShape } from "tldraw";
import { metaFromShape } from "../canvas-sync";
import { inspectJsx, postPatch, postSelect, richTextToPlain } from "../design-bridge";

const TL_COLORS = ["black", "grey", "blue", "green", "orange", "red", "violet", "yellow"];
const TL_FILLS = ["none", "semi", "solid", "pattern"];
const TL_SIZES = ["s", "m", "l", "xl"];

function ScrubLabel({ label, locked, onScrub, onLockedClick }: {
  label: string;
  locked?: boolean;
  onScrub: (delta: number) => void;
  onLockedClick?: () => void;
}) {
  return (
    <label
      className={locked ? "locked" : undefined}
      onMouseDown={(e) => {
        if (locked) {
          onLockedClick?.();
          return;
        }
        e.preventDefault();
        const startX = e.clientX;
        const move = (ev: MouseEvent) => onScrub(ev.clientX - startX);
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }}
    >
      {label}
    </label>
  );
}

function NumField({ label, value, locked, onChange, onLockedClick }: {
  label: string;
  value: number;
  locked?: boolean;
  onChange: (value: number) => void;
  onLockedClick?: () => void;
}) {
  return (
    <div className="field">
      <ScrubLabel
        label={label}
        locked={locked}
        onScrub={(d) => !locked && onChange(value + d)}
        onLockedClick={onLockedClick}
      />
      <input
        type="number"
        disabled={locked}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

function shapeSnapshot(shape: TLShape) {
  const p = shape.props as Record<string, unknown>;
  return {
    x: shape.x,
    y: shape.y,
    w: Number(p.w ?? 0),
    h: Number(p.h ?? 0),
    rotation: Math.round(((shape.rotation ?? 0) * 180) / Math.PI),
    color: String(p.color ?? "blue"),
    fill: String(p.fill ?? "semi"),
    stroke: String(p.dash ?? "draw"),
    text: shape.type === "text" ? richTextToPlain(p.richText) : "",
    fontSize: String(p.size ?? "m"),
    name: String(p.name ?? ""),
    r: Number(p.r ?? (shape.meta as Record<string, unknown>)?.solidrawRadius ?? 0),
  };
}

export function InspectorPanel({ editor, collapsed }: { editor: Editor; collapsed: boolean }) {
  const [selected, setSelected] = useState<TLShape | null>(null);
  const [locks, setLocks] = useState<Record<string, boolean>>({});
  const [tag, setTag] = useState("");

  useEffect(() => {
    const sync = () =>
      setSelected(
        editor.getSelectedShapes().find((s) => s.meta?.solidrawStableId || s.meta?.solidrawSource) ?? null,
      );
    sync();
    return editor.store.listen(sync, { scope: "document" });
  }, [editor]);

  useEffect(() => {
    const source = selected ? metaFromShape(selected.meta) : null;
    if (!source) {
      setLocks({});
      setTag("");
      return;
    }
    void inspectJsx(source).then((res) => {
      if (!res.ok || !res.props) return;
      setTag(res.tag ?? "");
      const map: Record<string, boolean> = {};
      for (const p of res.props) map[p.name] = p.locked;
      setLocks(map);
    });
  }, [selected?.id]);

  const commit = useCallback(
    (prop: string, value: string | number) => {
      if (!selected) return;
      const source = metaFromShape(selected.meta);
      if (!source) return;
      postPatch(source, { [prop]: value });
    },
    [selected],
  );

  const reveal = useCallback(() => {
    const source = selected ? metaFromShape(selected.meta) : null;
    if (source) postSelect(source);
  }, [selected]);

  if (collapsed) {
    return (
      <aside className="design-panel right collapsed">
        <div className="panel-head">P</div>
      </aside>
    );
  }

  if (!selected) {
    return (
      <aside className="design-panel right">
        <div className="panel-head"><span>Design</span></div>
        <div className="panel-body" style={{ padding: 12, color: "#8a8a8a" }}>
          Select a layer mapped to JSX
        </div>
      </aside>
    );
  }

  const snap = shapeSnapshot(selected);
  const isText = selected.type === "text" || tag === "text";
  const isGeo = selected.type === "geo" || selected.type === "solidraw-rect" || tag === "rect";

  return (
    <aside className="design-panel right">
      <div className="panel-head"><span>{tag || selected.type}</span></div>
      <div className="panel-body">
        <section className="inspector-section">
          <h4>Position</h4>
          <div className="field-grid">
            <NumField label="X" value={snap.x} locked={locks.x} onChange={(v) => commit("x", v)} onLockedClick={reveal} />
            <NumField label="Y" value={snap.y} locked={locks.y} onChange={(v) => commit("y", v)} onLockedClick={reveal} />
          </div>
        </section>
        <section className="inspector-section">
          <h4>Size</h4>
          <div className="field-grid">
            <NumField label="W" value={snap.w} locked={locks.w} onChange={(v) => commit("w", v)} onLockedClick={reveal} />
            <NumField label="H" value={snap.h} locked={locks.h} onChange={(v) => commit("h", v)} onLockedClick={reveal} />
          </div>
        </section>
        <section className="inspector-section">
          <h4>Transform</h4>
          <div className="field-grid">
            <NumField label="Rotation" value={snap.rotation} locked={locks.rotation} onChange={(v) => commit("rotation", v)} onLockedClick={reveal} />
            <NumField label="Radius" value={snap.r} locked={locks.r} onChange={(v) => commit("r", v)} onLockedClick={reveal} />
          </div>
        </section>
        {isGeo && (
          <section className="inspector-section">
            <h4>Fill &amp; stroke</h4>
            <div className="field-grid">
              <div className="field">
                <label className={locks.color ? "locked" : undefined}>Fill</label>
                <select disabled={!!locks.color} value={snap.color} onChange={(e) => commit("color", e.target.value)}>
                  {TL_COLORS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div className="field">
                <label className={locks.fill ? "locked" : undefined}>Opacity</label>
                <select disabled={!!locks.fill} value={snap.fill} onChange={(e) => commit("fill", e.target.value)}>
                  {TL_FILLS.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              </div>
              <div className="field full">
                <label className={locks.dash ? "locked" : undefined}>Stroke</label>
                <select disabled={!!locks.dash} value={snap.stroke} onChange={(e) => commit("dash", e.target.value)}>
                  <option value="draw">draw</option>
                  <option value="solid">solid</option>
                  <option value="dashed">dashed</option>
                  <option value="dotted">dotted</option>
                </select>
              </div>
            </div>
          </section>
        )}
        {isText && (
          <section className="inspector-section">
            <h4>Text</h4>
            <div className="field full">
              <label className={locks.text ? "locked" : undefined}>Content</label>
              <input
                disabled={!!locks.text}
                value={snap.text}
                onChange={(e) => commit("text", e.target.value)}
                onBlur={(e) => commit("text", e.target.value)}
              />
            </div>
            <div className="field">
              <label className={locks.fontSize ? "locked" : undefined}>Size</label>
              <select disabled={!!locks.fontSize} value={snap.fontSize} onChange={(e) => commit("fontSize", e.target.value)}>
                {TL_SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
          </section>
        )}
        {tag === "frame" && (
          <section className="inspector-section">
            <h4>Frame</h4>
            <div className="field full">
              <label className={locks.name ? "locked" : undefined}>Name</label>
              <input disabled={!!locks.name} value={snap.name} onChange={(e) => commit("name", e.target.value)} />
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}
