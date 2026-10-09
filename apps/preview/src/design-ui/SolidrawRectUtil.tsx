/* @jsxImportSource react */
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
  getDefaultColorTheme,
  useEditor,
  type TLBaseShape,
} from "tldraw";

export const solidrawRectProps = {
  w: T.number,
  h: T.number,
  r: T.number,
  color: T.string,
  fill: T.string,
  dash: T.string,
};

export type SolidrawRectShape = TLBaseShape<
  "solidraw-rect",
  {
    w: number;
    h: number;
    r: number;
    color: string;
    fill: string;
    dash: string;
  }
>;

type ColorTheme = ReturnType<typeof getDefaultColorTheme>;

/**
 * Palette entry for a scene-authored color. Props stay free-form strings (a scene
 * may pass any value), so unknown names fall back to tldraw's `blue`.
 */
function paletteFor(theme: ColorTheme, color: string): ColorTheme["blue"] {
  const palette = theme as unknown as Record<string, ColorTheme["blue"] | undefined>;
  return palette[color] ?? theme.blue;
}

export class SolidrawRectUtil extends BaseBoxShapeUtil<SolidrawRectShape> {
  static override type = "solidraw-rect";
  static override props = solidrawRectProps;

  override getDefaultProps(): SolidrawRectShape["props"] {
    return { w: 120, h: 80, r: 0, color: "blue", fill: "semi", dash: "draw" };
  }

  override getGeometry(shape: SolidrawRectShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  override component(shape: SolidrawRectShape) {
    const editor = useEditor();
    const theme = getDefaultColorTheme({ isDarkMode: editor.user.getIsDarkMode() });
    const { w, h, r, color, fill } = shape.props;
    const { semi: fillColor, solid: stroke } = paletteFor(theme, color);
    const opacity = fill === "none" ? 0 : fill === "semi" ? 0.55 : 0.9;
    return (
      <HTMLContainer style={{ width: w, height: h, pointerEvents: "all" }} id={shape.id}>
        <svg width={w} height={h} style={{ overflow: "visible" }}>
          <rect
            x={0}
            y={0}
            width={w}
            height={h}
            rx={Math.max(0, r)}
            ry={Math.max(0, r)}
            fill={fillColor}
            fillOpacity={opacity}
            stroke={stroke}
            strokeWidth={2}
          />
        </svg>
      </HTMLContainer>
    );
  }

  override indicator(shape: SolidrawRectShape) {
    const { w, h, r } = shape.props;
    return (
      <rect
        width={w}
        height={h}
        rx={Math.max(0, r)}
        ry={Math.max(0, r)}
        fill="none"
        stroke="var(--color-selected)"
        strokeWidth={1}
      />
    );
  }
}
