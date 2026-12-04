import { useLayoutEffect, useMemo } from "react";
import { HTMLContainer, Rectangle2d, ShapeUtil, T, useEditor, useValue, type SvgExportContext } from "tldraw";
import {
  getMermaidRenderState,
  getMermaidThemeContext,
  MERMAID_DEFAULT_SIZE,
  MERMAID_FONT_FACES,
  MERMAID_PICTURE_CSS,
  prepareMermaidShape,
  publishDisplayedMermaidDiagram,
  scopeMermaidCss,
  type MermaidShape,
} from "vite-plugin-solidraw/renderer";
import { mermaidSvgForExport } from "./mermaid-export.ts";

export class MermaidShapeUtil extends ShapeUtil<MermaidShape> {
  static override type = "solidraw-mermaid" as const;
  static override props = { source: T.string, w: T.number, h: T.number, fontReady: T.boolean, css: T.string };

  getDefaultProps(): MermaidShape["props"] {
    return { source: "", ...MERMAID_DEFAULT_SIZE, fontReady: false, css: "" };
  }
  override canResize() { return false; }
  override getFontFaces() { return MERMAID_FONT_FACES; }
  override onBeforeCreate(next: MermaidShape) { return prepareMermaidShape(this.editor, next); }
  override onBeforeUpdate(_prev: MermaidShape, next: MermaidShape) { return prepareMermaidShape(this.editor, next); }

  getGeometry(shape: MermaidShape) {
    return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: true });
  }
  component(shape: MermaidShape) { return <MermaidPicture shape={shape} />; }
  getIndicatorPath(shape: MermaidShape) {
    const path = new Path2D();
    path.rect(0, 0, shape.props.w, shape.props.h);
    return path;
  }

  override toSvg(shape: MermaidShape, ctx: SvgExportContext) {
    const state = getMermaidRenderState(shape);
    if (!state.ok) return <text x={8} y={24} fill={ctx.isDarkMode ? "#ffaaaa" : "#a00000"}>{state.message}</text>;
    const css = typeof shape.props.css === "string" ? shape.props.css : "";
    return <g dangerouslySetInnerHTML={{ __html: mermaidSvgForExport(state.result.svg, getMermaidThemeContext(ctx.isDarkMode), {
      shapeId: shape.id, css, width: state.result.width, height: state.result.height,
    }) }} />;
  }
}

function MermaidPicture({ shape }: { shape: MermaidShape }) {
  const editor = useEditor();
  const isDarkMode = useValue("diagram theme", () => editor.user.getIsDarkMode(), [editor]);
  const theme = useMemo(() => getMermaidThemeContext(isDarkMode), [isDarkMode]);
  const state = getMermaidRenderState(shape);
  const css = typeof shape.props.css === "string" ? shape.props.css : "";
  const scopedCss = useMemo(() => scopeMermaidCss(shape.id, css), [shape.id, css]);
  useLayoutEffect(() => publishDisplayedMermaidDiagram(shape.id, state, theme, css), [shape.id, state, theme, css]);
  return (
    <HTMLContainer style={{ ...theme.cssVariables, width: shape.props.w, height: shape.props.h, pointerEvents: "all" }}>
      <style>{MERMAID_PICTURE_CSS}</style>
      {scopedCss ? <style>{scopedCss}</style> : null}
      <div
        className="solidraw-mermaid-picture"
        data-mermaid-shape-id={shape.id}
        data-mermaid-status={state.ok ? "ready" : "error"}
        ref={(el) => { if (el) el.inert = true; }}
        draggable={false}
        style={{ width: "100%", height: "100%", pointerEvents: "none" }}
      >
        {state.ok
          // Pele escapes text and filters URLs/styles. We disable links, supply
          // no trusted-markup resolvers, and make this subtree inert (keyboard
          // AND pointer). Its SVG is a picture, never an interactive document.
          ? <div dangerouslySetInnerHTML={{ __html: state.result.svg }} />
          : <div role="alert" style={{ boxSizing: "border-box", width: "100%", height: "100%", overflow: "hidden", padding: 12,
            border: "1px solid var(--pele-error)", color: "var(--pele-error)", background: "var(--pele-bg)",
            font: "14px/1.4 tldraw_sans, sans-serif", whiteSpace: "pre-wrap" }}>{state.message}</div>}
      </div>
    </HTMLContainer>
  );
}
