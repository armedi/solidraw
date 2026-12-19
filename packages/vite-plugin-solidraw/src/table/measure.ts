/** Editor-backed table measurement shared by the table shape util and layout pass. */
import {
  renderHtmlFromRichTextForMeasurement,
  toRichText,
  type Editor,
  type TLRichText,
} from "tldraw";
import type { TableShape } from "../shared/shapes.ts";
import { layoutTable, type Measure, type TableLayout } from "./layout.ts";
import { getCellTextStyle } from "./paint.ts";

/** tldraw's measurement callback, in the shape's own units. */
export function measureWith(editor: Editor): Measure {
  return ({ html, fontFamily, fontSize, lineHeight, fontWeight, maxWidth }) => {
    const size = editor.textMeasure.measureHtml(html, {
      fontFamily,
      fontSize,
      lineHeight,
      fontWeight,
      fontStyle: "normal",
      padding: "0px",
      maxWidth,
    });
    return { w: size.w, h: size.h };
  };
}

/** Lay out a table shape's grid, optionally at an override width. */
export function tableLayoutForShape(
  editor: Editor,
  shape: TableShape,
  colorMode?: "light" | "dark",
  options?: { width?: number; rows?: TableShape["props"]["rows"] },
): TableLayout {
  const theme = editor.getCurrentTheme();
  const mode = colorMode ?? editor.getColorMode();
  const props = shape.props;
  return layoutTable({
    rows: options?.rows ?? props.rows,
    width: options?.width ?? props.w,
    measure: measureWith(editor),
    html: (cell) => renderHtmlFromRichTextForMeasurement(editor, (cell.richText ?? toRichText("")) as TLRichText),
    cellTheme: (cell) => {
      const style = getCellTextStyle(theme, mode, props, cell);
      return { fontFamily: style.fontFamily, fontSize: style.fontSize * style.scale, lineHeight: style.lineHeight };
    },
  });
}
