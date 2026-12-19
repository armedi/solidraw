import {
  BaseFrameLikeShapeUtil,
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultSizeStyle,
  HTMLContainer,
  Rectangle2d,
  T,
  useColorMode,
  useEditor,
  type SvgExportContext,
  type TLDragShapesOutInfo,
  type TLDefaultColorStyle,
  type TLDefaultDashStyle,
  type TLDefaultFillStyle,
  type TLDefaultSizeStyle,
  type TLShape,
} from "tldraw";
import type { StackShape } from "../shared/shapes.ts";

export type { StackShape } from "../shared/shapes.ts";

const STROKE: Record<TLDefaultSizeStyle, number> = { s: 2, m: 3.5, l: 5, xl: 10 };
const DASH: Record<TLDefaultDashStyle, string | undefined> = {
  draw: undefined,
  none: undefined,
  solid: undefined,
  dashed: "8 6",
  dotted: "1 6",
};

type Palette = { solid: string; semi: string; pattern: string };

function paintFor(
  theme: Record<string, unknown>,
  color: TLDefaultColorStyle,
  fill: TLDefaultFillStyle,
  dash: TLDefaultDashStyle,
  size: TLDefaultSizeStyle,
) {
  const palette = ((theme as Record<string, Palette>)[color] ?? theme.blue) as Palette;
  const isSolid = fill === "solid" || fill === "fill";
  return {
    fill: fill === "pattern" ? palette.pattern : isSolid ? palette.solid : palette.semi,
    fillOpacity: fill === "none" ? 0 : isSolid ? 1 : 0.6,
    stroke: palette.solid,
    strokeWidth: STROKE[size] ?? 3.5,
    dashArray: DASH[dash],
  };
}

/**
 * The `<stack>` Auto Layout container.
 *
 * Chromeless by default: with no style props it paints nothing and exists
 * only to hold and lay out its children. When `color` / `dash` / `size` are
 * set it paints a border; `fill` paints the background. It is a container
 * (accepts children, drags as a unit, exports SVG/PNG) but is not a tldraw
 * group, so 0/1/N children are never dissolved.
 */
export class StackShapeUtil extends BaseFrameLikeShapeUtil<StackShape> {
  static override type = "solidraw-stack" as const;
  static override props = {
    w: T.number,
    h: T.number,
    color: DefaultColorStyle,
    fill: DefaultFillStyle,
    dash: DefaultDashStyle,
    size: DefaultSizeStyle,
    outline: T.boolean,
  };

  override getDefaultProps(): StackShape["props"] {
    return { w: 0, h: 0, color: "blue", fill: "none", dash: "draw", size: "m", outline: false };
  }

  /**
   * Stacks are containers without tldraw frame labels or full-frame selection
   * rules. Keeping `isFrameLike` false also makes a lone stack export render
   * its own background/border instead of being skipped as a frame.
   */
  override isFrameLike(_shape: StackShape): boolean {
    return false;
  }

  /** Stacks don't clip: detached children and shadows stay exportable. */
  override getClipPath(_shape: StackShape): undefined {
    return undefined;
  }

  override canResizeChildren(_shape: StackShape): boolean {
    return false;
  }

  /** Children only leave while the user is deliberately dragging them. */
  override canRemoveChildrenOfType(shape: StackShape, _type: TLShape["type"]): boolean {
    return !shape.isLocked && this.editor.isIn("select.translating");
  }

  override onDragShapesOut(shape: StackShape, draggingShapes: TLShape[], info: TLDragShapesOutInfo): void {
    if (info.nextDraggingOverShapeId) return;
    const { editor } = this;
    const leaving = draggingShapes.filter((s) => s.parentId === shape.id);
    if (leaving.length > 0) editor.reparentShapes(leaving, shape.parentId);
  }

  override onBeforeUpdate(prev: StackShape, next: StackShape): StackShape | undefined {
    if (!prev.props.outline) {
      const p = prev.props;
      const n = next.props;
      if (p.color !== n.color || p.dash !== n.dash || p.size !== n.size) {
        return { ...next, props: { ...next.props, outline: true } };
      }
    }
    return undefined;
  }

  getGeometry(shape: StackShape) {
    return new Rectangle2d({
      width: Math.max(1, shape.props.w),
      height: Math.max(1, shape.props.h),
      isFilled: true,
    });
  }

  getIndicatorPath(shape: StackShape) {
    const path = new Path2D();
    path.rect(0, 0, Math.max(1, shape.props.w), Math.max(1, shape.props.h));
    return path;
  }

  component(_shape: StackShape) {
    return null;
  }

  backgroundComponent(shape: StackShape) {
    return <StackBackground shape={shape} />;
  }

  override toBackgroundSvg(shape: StackShape, ctx: SvgExportContext) {
    const { w, h, color, fill, dash, size, outline } = shape.props;
    const showOutline = outline && dash !== "none";
    if (fill === "none" && !showOutline) return null;
    const paint = paintFor(this.editor.getCurrentTheme().colors[ctx.colorMode] as unknown as Record<string, unknown>, color, fill, dash, size);
    return (
      <g>
        {fill !== "none" ? (
          <rect width={w} height={h} fill={paint.fill} fillOpacity={paint.fillOpacity} />
        ) : null}
        {showOutline ? (
          <rect
            width={w}
            height={h}
            fill="none"
            stroke={paint.stroke}
            strokeWidth={paint.strokeWidth}
            strokeDasharray={paint.dashArray}
            strokeLinecap="round"
          />
        ) : null}
      </g>
    );
  }
}

function StackBackground({ shape }: { shape: StackShape }) {
  const editor = useEditor();
  const colorMode = useColorMode();
  const theme = editor.getCurrentTheme().colors[colorMode] as unknown as Record<string, unknown>;
  const { w, h, color, fill, dash, size, outline } = shape.props;
  const showOutline = outline && dash !== "none";
  if (fill === "none" && !showOutline) return null;
  const paint = paintFor(theme, color, fill, dash, size);
  return (
    <HTMLContainer style={{ width: w, height: h, pointerEvents: "none" }}>
      <svg width={w} height={h} style={{ overflow: "visible" }}>
        {fill !== "none" ? (
          <rect width={w} height={h} fill={paint.fill} fillOpacity={paint.fillOpacity} />
        ) : null}
        {showOutline ? (
          <rect
            width={w}
            height={h}
            fill="none"
            stroke={paint.stroke}
            strokeWidth={paint.strokeWidth}
            strokeDasharray={paint.dashArray}
            strokeLinecap="round"
          />
        ) : null}
      </svg>
    </HTMLContainer>
  );
}
