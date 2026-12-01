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
  type ReadonlySharedStyleMap,
  type SharedStyle,
  type StyleProp,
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
function useTableStyles(): ReadonlySharedStyleMap | null {
  const editor = useEditor();
  const base = useRelevantStyles();
  return useValue<ReadonlySharedStyleMap | null>(
    "table styles",
    () => {
      if (!base) return base;
      // Every selection gets a fresh map: a table adds its own style, and a
      // non-table selection must not inherit an entry from the previous one.
      // `SharedStyleMap` is not part of tldraw's public types, and the panel
      // only reads, iterates and compares, so a read-only map is enough.
      const entries = new Map<StyleProp<unknown>, SharedStyle<unknown>>(
        [...base] as Array<[StyleProp<unknown>, SharedStyle<unknown>]>,
      );
      const selection = editor.getOnlySelectedShape();
      if (selection?.type === "solidraw-table") {
        const value = editor.getShapeStyleIfExists(selection, TableLabelColorStyle);
        if (value !== undefined) entries.set(TableLabelColorStyle as StyleProp<unknown>, { type: "shared", value });
      }
      return {
        get: <T,>(prop: StyleProp<T>) => entries.get(prop as StyleProp<unknown>) as SharedStyle<T> | undefined,
        getAsKnownValue: <T,>(prop: StyleProp<T>) => {
          const value = entries.get(prop as StyleProp<unknown>) as SharedStyle<T> | undefined;
          return value?.type === "mixed" ? undefined : value?.value;
        },
        get size() { return entries.size; },
        equals: (other: ReadonlySharedStyleMap) =>
          entries.size === other.size && [...entries].every(([prop, value]) => other.get(prop) === value),
        keys: () => entries.keys(),
        values: () => entries.values(),
        entries: () => entries.entries(),
        [Symbol.iterator]: () => entries[Symbol.iterator](),
      } as ReadonlySharedStyleMap;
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
