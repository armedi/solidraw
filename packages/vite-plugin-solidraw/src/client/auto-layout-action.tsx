/**
 * "Restore to auto layout": put a detached flow child back into its flow
 * container by moving it to its computed layout slot. The canvas-sync snap
 * rule turns that user change into removing its literal x/y from JSX, so the
 * action is itself a normal undoable canvas edit and triggers siblings to
 * reopen the gap.
 */
import { useCallback, type ComponentType, type ReactNode } from "react";
import {
  Box,
  TldrawUiButton,
  TldrawUiButtonLabel,
  TldrawUiContextualToolbar,
  TldrawUiMenuGroup,
  TldrawUiMenuItem,
  useEditor,
  useValue,
  type Editor,
  type TLShapeId,
} from "tldraw";
import { shapeLayout } from "vite-plugin-solidraw/renderer";

export const AUTO_LAYOUT_RESTORE_LABEL = "Restore to auto layout";
export const AUTO_LAYOUT_RESTORE_ACTION_ID = "auto-layout-restore";

const MenuGroup = TldrawUiMenuGroup as unknown as ComponentType<{ id: string; children?: ReactNode }>;

type DetachedTarget = { shapeId: TLShapeId; slotX: number; slotY: number };

function detachedTarget(editor: Editor): DetachedTarget | null {
  const selected = editor.getSelectedShapeIds();
  if (selected.length !== 1) return null;
  const shape = editor.getShape(selected[0]!);
  if (!shape || shape.type === "arrow") return null;
  const info = shapeLayout(shape.id);
  if (!info?.parentFlow || info.inFlow || info.overlay || !info.slot) return null;
  return { shapeId: shape.id, slotX: info.slot.x, slotY: info.slot.y };
}

function useDetachedTarget(editor: Editor): DetachedTarget | null {
  return useValue(
    "solidraw detached flow child",
    () => detachedTarget(editor),
    [editor],
  );
}

function restoreToAutoLayout(editor: Editor, target: DetachedTarget): void {
  const shape = editor.getShape(target.shapeId);
  if (!shape) return;
  // Re-read the layout slot: it may have shifted since the menu was rendered.
  const info = shapeLayout(shape.id);
  if (!info?.parentFlow || info.inFlow || info.overlay || !info.slot) return;
  editor.markHistoryStoppingPoint("restore auto layout");
  editor.run(() => {
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      x: info.slot!.x,
      y: info.slot!.y,
    });
  });
}

export function AutoLayoutContextMenuItem() {
  const editor = useEditor();
  const target = useDetachedTarget(editor);
  if (!target) return null;
  return (
    <MenuGroup id="solidraw-auto-layout">
      <TldrawUiMenuItem
        id={AUTO_LAYOUT_RESTORE_ACTION_ID}
        label={AUTO_LAYOUT_RESTORE_LABEL}
        iconLeft="reset"
        onSelect={() => restoreToAutoLayout(editor, target)}
      />
    </MenuGroup>
  );
}

export function AutoLayoutMainMenuItem() {
  const editor = useEditor();
  const target = useDetachedTarget(editor);
  if (!target) return null;
  return (
    <MenuGroup id="solidraw-auto-layout">
      <TldrawUiMenuItem
        id={AUTO_LAYOUT_RESTORE_ACTION_ID}
        label={AUTO_LAYOUT_RESTORE_LABEL}
        iconLeft="reset"
        onSelect={() => restoreToAutoLayout(editor, target)}
      />
    </MenuGroup>
  );
}

export function AutoLayoutToolbar() {
  const editor = useEditor();
  const target = useDetachedTarget(editor);
  const editing = useValue("solidraw auto layout editing", () => editor.getEditingShapeId() !== null, [editor]);
  const getSelectionBounds = useCallback(() => {
    const bounds = editor.getSelectionScreenBounds();
    if (!bounds) return undefined;
    return new Box(bounds.x, bounds.y, bounds.width, 0);
  }, [editor]);
  if (!target || editing) return null;
  return (
    <TldrawUiContextualToolbar
      className="solidraw-auto-layout-toolbar"
      getSelectionBounds={getSelectionBounds}
      label="Auto layout actions"
    >
      <TldrawUiButton
        type="normal"
        data-testid="auto-layout-restore-toolbar"
        title={AUTO_LAYOUT_RESTORE_LABEL}
        aria-label={AUTO_LAYOUT_RESTORE_LABEL}
        onClick={() => restoreToAutoLayout(editor, target)}
      >
        <TldrawUiButtonLabel>{AUTO_LAYOUT_RESTORE_LABEL}</TldrawUiButtonLabel>
      </TldrawUiButton>
    </TldrawUiContextualToolbar>
  );
}
