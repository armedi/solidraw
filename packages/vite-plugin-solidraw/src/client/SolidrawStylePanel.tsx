/**
 * The style panel, plus a `labelColor` picker for tables.
 *
 * tldraw's panel is driven by the `StyleProp`s a shape declares, and its own
 * label-color style belongs to geo/note shapes. A table exposes `labelColor`
 * (the default cell text color) as its own style, so it needs one extra picker.
 * Everything else stays tldraw's native panel content, so a table behaves like
 * any other shape there.
 */
import {
  DefaultStylePanel,
  DefaultStylePanelContent,
  StylePanelButtonPicker,
  StylePanelContextProvider,
  StylePanelSection,
  getColorStyleItems,
  useEditor,
  useRelevantStyles,
  useStylePanelContext,
  useValue,
  type SharedStyle,
  type TLUiStylePanelProps,
} from "tldraw";
import { TableLabelColorStyle } from "./table-style.ts";

function TableLabelColorPicker() {
  const editor = useEditor();
  const { styles } = useStylePanelContext();
  const value = styles.get(TableLabelColorStyle);
  const items = useValue(
    "table label color items",
    () => getColorStyleItems(editor.getCurrentTheme().colors[editor.getColorMode()]),
    [editor],
  );
  if (value === undefined) return null;
  return (
    <StylePanelButtonPicker
      title="Cell text"
      uiType="table-label-color"
      style={TableLabelColorStyle}
      items={items}
      value={value}
    />
  );
}

/**
 * tldraw's shared-style map covers only the style props it puts in `styleProps`
 * for a shape type, which here excludes `labelColor`. The panel takes an
 * explicit map, so a table selection supplies tldraw's map plus its own value.
 */
function useTableStyles() {
  const editor = useEditor();
  const base = useRelevantStyles();
  return useValue(
    "table styles",
    () => {
      const selection = editor.getOnlySelectedShape();
      if (!base || selection?.type !== "solidraw-table") return base;
      const value = editor.getShapeStyleIfExists(selection, TableLabelColorStyle);
      if (value === undefined) return base;
      const entries: Iterable<[unknown, SharedStyle<unknown>]> = [
        ...(base as Iterable<[unknown, SharedStyle<unknown>]>),
        [TableLabelColorStyle, { type: "shared", value }],
      ];
      const MapCtor = base.constructor as new (e: Iterable<[unknown, SharedStyle<unknown>]>) => typeof base;
      return new MapCtor(entries);
    },
    [editor, base],
  );
}

export function SolidrawStylePanel(props: TLUiStylePanelProps) {
  const styles = useTableStyles();
  const editor = useEditor();
  const isTable = useValue(
    "table selected",
    () => editor.getOnlySelectedShape()?.type === "solidraw-table",
    [editor],
  );
  return (
    <DefaultStylePanel {...props} styles={styles}>
      <DefaultStylePanelContent />
      {isTable ? (
        <StylePanelContextProvider styles={styles!}>
          <StylePanelSection>
            <TableLabelColorPicker />
          </StylePanelSection>
        </StylePanelContextProvider>
      ) : null}
    </DefaultStylePanel>
  );
}
