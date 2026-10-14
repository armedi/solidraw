import {
  BaseBoxShapeUtil,
  DefaultColorStyle,
  DefaultDashStyle,
  DefaultFillStyle,
  DefaultSizeStyle,
  HTMLContainer,
  Rectangle2d,
  T,
  getDefaultColorTheme,
  useEditor,
  type TLBaseShape,
  type TLDefaultColorStyle,
  type TLDefaultDashStyle,
  type TLDefaultFillStyle,
  type TLDefaultSizeStyle,
} from "tldraw";

/**
 * `<rect>` with corner radius `r`. Color / fill / dash / size are tldraw's own
 * style props, so the default style panel shows and edits them exactly like it
 * does for a geo rectangle.
 */
export type SolidrawRectShape = TLBaseShape<
  "solidraw-rect",
  {
    w: number;
    h: number;
    r: number;
    color: TLDefaultColorStyle;
    fill: TLDefaultFillStyle;
    dash: TLDefaultDashStyle;
    size: TLDefaultSizeStyle;
  }
>;

const STROKE: Record<TLDefaultSizeStyle, number> = { s: 2, m: 3.5, l: 5, xl: 10 };
const DASH: Record<TLDefaultDashStyle, string | undefined> = { draw: undefined, solid: undefined, dashed: "8 6", dotted: "1 6" };

export class SolidrawRectUtil extends BaseBoxShapeUtil<SolidrawRectShape> {
  static override type = "solidraw-rect" as const;
  static override props = {
    w: T.number,
    h: T.number,
    r: T.number,
    color: DefaultColorStyle,
    fill: DefaultFillStyle,
    dash: DefaultDashStyle,
    size: DefaultSizeStyle,
  };

  override getDefaultProps(): SolidrawRectShape["props"] {
    return { w: 120, h: 80, r: 0, color: "blue", fill: "semi", dash: "draw", size: "m" };
  }

  override getGeometry(shape: SolidrawRectShape) {
    return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: shape.props.fill !== "none" });
  }

  override component(shape: SolidrawRectShape) {
    const editor = useEditor();
    const theme = getDefaultColorTheme({ isDarkMode: editor.user.getIsDarkMode() });
    const { w, h, r, color, fill, dash, size } = shape.props;
    const palette = theme[color] ?? theme.blue;
    const fillColor = fill === "solid" || fill === "fill" ? palette.solid : palette.semi;
    const fillOpacity = fill === "none" ? 0 : fill === "solid" || fill === "fill" ? 1 : 0.6;
    const sw = STROKE[size] ?? 3.5;
    const rx = Math.max(0, Math.min(r, w / 2, h / 2));
    return (
      <HTMLContainer style={{ width: w, height: h }} id={shape.id}>
        <svg width={w} height={h} style={{ overflow: "visible" }}>
          <rect
            width={w}
            height={h}
            rx={rx}
            ry={rx}
            fill={fill === "pattern" ? palette.pattern : fillColor}
            fillOpacity={fillOpacity}
            stroke={palette.solid}
            strokeWidth={sw}
            strokeDasharray={DASH[dash]}
            strokeLinecap="round"
          />
        </svg>
      </HTMLContainer>
    );
  }

  override indicator(shape: SolidrawRectShape) {
    const { w, h, r } = shape.props;
    const rx = Math.max(0, Math.min(r, w / 2, h / 2));
    return <rect width={w} height={h} rx={rx} ry={rx} />;
  }
}
