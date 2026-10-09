/* @jsxImportSource react */
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  Rectangle2d,
  T,
  getDefaultColorTheme,
  useEditor,
} from "@tldraw/editor";

export const solidrawRectProps = {
  w: T.number,
  h: T.number,
  r: T.number,
  color: T.string,
  fill: T.string,
  dash: T.string,
};

export class SolidrawRectUtil extends BaseBoxShapeUtil {
  static type = "solidraw-rect";
  static props = solidrawRectProps;

  getDefaultProps() {
    return { w: 120, h: 80, r: 0, color: "blue", fill: "semi", dash: "draw" };
  }

  getGeometry(shape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  component(shape) {
    const editor = useEditor();
    const theme = getDefaultColorTheme({ isDarkMode: editor.user.getIsDarkMode() });
    const { w, h, r, color, fill } = shape.props;
    const fillColor = theme[color]?.semi ?? theme.blue.semi;
    const stroke = theme[color]?.solid ?? theme.blue.solid;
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

  indicator(shape) {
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
