/**
 * The table's own `labelColor` style.
 *
 * It lives in client code on purpose: `shared/shapes.ts` is imported by the
 * Node-side Vite plugin, and importing a runtime value from `tldraw` there
 * pulls the whole browser editor into the export CLI process (which then never
 * exits). Only the browser bundle needs this.
 *
 * A separate style id is required because tldraw rejects a shape that uses the
 * same `StyleProp` twice (`color` and `labelColor` hold independent values),
 * and tldraw's own `DefaultLabelColorStyle` is not part of its public exports.
 */
import { StyleProp } from "tldraw";
import { STYLE_COLORS } from "../shared/shapes.ts";

export const TableLabelColorStyle = StyleProp.defineEnum("solidraw:tableLabelColor", {
  defaultValue: "black",
  values: STYLE_COLORS,
});
