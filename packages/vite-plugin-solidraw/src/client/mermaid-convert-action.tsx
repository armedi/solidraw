/**
 * The one-way "Convert to editable shapes" action.
 *
 * Everything the action does lives here: discovery (context menu, main menu and
 * the on-canvas control), the ordered pre-flight, the confirmation dialog, the
 * source transaction, and the wait for HMR → reconcile to show the new group.
 *
 * Source is the single source of truth: after the transaction commits we never
 * build converted shapes in the store. We only wait for the ordinary reconcile
 * path and then select the group that came from the file.
 *
 * T4b (one undoable history entry) attaches at `onConversionApplied`, called
 * once after the source has been written and the canvas has settled.
 */
import { useCallback, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import {
  Box,
  DefaultContextMenu,
  DefaultContextMenuContent,
  DefaultMainMenu,
  DefaultMainMenuContent,
  TldrawUiButton,
  TldrawUiButtonLabel,
  TldrawUiContextualToolbar,
  TldrawUiDialogBody,
  TldrawUiDialogCloseButton,
  TldrawUiDialogFooter,
  TldrawUiDialogHeader,
  TldrawUiDialogTitle,
  TldrawUiMenuGroup,
  TldrawUiMenuItem,
  useDialogs,
  useEditor,
  useToasts,
  useValue,
  type Editor,
  type TLComponents,
  type TLShapeId,
  type TLUiDialogsContextType,
  type TLUiToastsContextType,
} from "tldraw";
import {
  convertDisplayedDiagram,
  getDisplayedMermaidDiagram,
  type ConversionReport,
  type ConvertSuccess,
  type DisplayedMermaidDiagram,
  type MermaidShape,
} from "vite-plugin-solidraw/renderer";
import {
  checkMermaidConvertible,
  convertMermaidToShapes,
  mermaidConversionStatus,
  type MermaidStatusResult,
} from "./design-bridge.ts";
import { flushCanvasSyncAndIdle, sourceOf } from "./canvas-sync.ts";
import { plainReportMessage, plainReportNote } from "./mermaid-convert-wording.ts";
import { AutoLayoutContextMenuItem, AutoLayoutMainMenuItem } from "./auto-layout-action.tsx";

/** Exact user-facing label in every discovery surface. */
export const MERMAID_CONVERT_LABEL = "Convert to editable shapes";
export const MERMAID_CONVERT_ACTION_ID = "mermaid-convert";
/**
 * tldraw 5's published declaration types the return as React 19's ReactNode,
 * which React 18's JSX element check rejects even though the component is a
 * plain function component at runtime.
 */
const MenuGroup = TldrawUiMenuGroup as unknown as ComponentType<{ id: string; children?: ReactNode }>;
const DIALOG_ID = "solidraw-mermaid-convert-confirm";
const ERROR_TOAST_TITLE = "Cannot convert diagram";
const FAILED_TOAST_TITLE = "Conversion failed";
const UNKNOWN_TOAST_TITLE = "Conversion status unknown";
const PROGRESS_TOAST_TITLE = "Converting diagram…";

/**
 * T4b flips this once conversion is one undoable history entry across the file
 * and canvas. Until then the dialog must not promise undo.
 */
const MERMAID_CONVERT_UNDO_AVAILABLE = false;

/** How long the canvas gets to follow the source before we refresh the scene. */
const SETTLE_BOUND_MS = 15_000;
/** How long it gets after that refresh. */
const REFRESH_SETTLE_BOUND_MS = 15_000;
/** Re-runs after the displayed result changed while the confirmation was open. */
const MAX_STALE_RETRIES = 3;
/** Bounded status polling after a lost response (about 3.1 s total). */
const STATUS_RETRY_DELAYS_MS = [100, 200, 400, 800, 1600];

export type MermaidConvertFailureReason =
  | "busy"
  | "cancelled"
  | "not-selected"
  | "not-a-diagram"
  | "locked"
  | "display"
  | "duplicate"
  | "flush"
  | "blocked"
  | "source-mismatch"
  | "converter"
  | "single-shape"
  | "capacity"
  | "apply"
  | "indeterminate"
  | "canvas";

export type MermaidConvertOutcome =
  | {
      ok: true;
      txId: string;
      file: string;
      diagramShapeId: TLShapeId;
      diagramKey: string;
      groupKey: string;
      groupId: TLShapeId;
      ids: string[];
      canvas: "settled" | "refreshed";
      written: boolean;
    }
  | { ok: false; reason: MermaidConvertFailureReason; error: string };

export type ConversionAppliedInfo = {
  txId: string;
  file: string;
  diagramShapeId: TLShapeId;
  diagramKey: string;
  groupKey: string;
  ids: string[];
};

/**
 * T4b replaces this hook with the undo/redo coordinator. It runs after the
 * conversion has been written and the converted group is visible and selected.
 */
export let onConversionApplied: (info: ConversionAppliedInfo) => void = () => {};

export function setOnConversionApplied(hook: (info: ConversionAppliedInfo) => void) {
  onConversionApplied = hook;
}

export type MermaidConvertUi = {
  dialogs: TLUiDialogsContextType;
  toasts: TLUiToastsContextType;
};

// ---------------------------------------------------------------------------
// In-flight state shared by every discovery surface.
// ---------------------------------------------------------------------------

type ConvertPhase = "idle" | "preparing" | "applying";

let phase: ConvertPhase = "idle";
const phaseListeners = new Set<() => void>();

function setPhase(next: ConvertPhase) {
  if (phase === next) return;
  phase = next;
  for (const listener of phaseListeners) listener();
}

function subscribePhase(listener: () => void) {
  phaseListeners.add(listener);
  return () => {
    phaseListeners.delete(listener);
  };
}

function useMermaidConvertPhase(): ConvertPhase {
  return useSyncExternalStore(subscribePhase, () => phase, () => "idle");
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** Exactly one selected shape, and it must be a Mermaid diagram. */
function useSelectedDiagramId(editor: Editor): TLShapeId | null {
  return useValue(
    "solidraw selected mermaid diagram",
    () => {
      const selected = editor.getSelectedShapeIds();
      if (selected.length !== 1) return null;
      const shape = editor.getShape(selected[0]!);
      return shape?.type === "solidraw-mermaid" ? shape.id : null;
    },
    [editor],
  );
}

export function MermaidConvertContextMenuItem() {
  const editor = useEditor();
  const dialogs = useDialogs();
  const toasts = useToasts();
  const shapeId = useSelectedDiagramId(editor);
  const busy = useMermaidConvertPhase() !== "idle";
  if (!shapeId) return null;
  return (
    <MenuGroup id="solidraw-mermaid">
      <TldrawUiMenuItem
        id={MERMAID_CONVERT_ACTION_ID}
        label={MERMAID_CONVERT_LABEL}
        iconLeft="edit"
        disabled={busy}
        onSelect={() => {
          void runMermaidConvertAction(editor, shapeId, { dialogs, toasts });
        }}
      />
    </MenuGroup>
  );
}

export function MermaidConvertMainMenuItem() {
  const editor = useEditor();
  const dialogs = useDialogs();
  const toasts = useToasts();
  const shapeId = useSelectedDiagramId(editor);
  const busy = useMermaidConvertPhase() !== "idle";
  if (!shapeId) return null;
  return (
    <MenuGroup id="solidraw-mermaid">
      <TldrawUiMenuItem
        id={MERMAID_CONVERT_ACTION_ID}
        label={MERMAID_CONVERT_LABEL}
        iconLeft="edit"
        disabled={busy}
        onSelect={() => {
          void runMermaidConvertAction(editor, shapeId, { dialogs, toasts });
        }}
      />
    </MenuGroup>
  );
}

export function MermaidConvertToolbar() {
  const editor = useEditor();
  const dialogs = useDialogs();
  const toasts = useToasts();
  const shapeId = useSelectedDiagramId(editor);
  const phase = useMermaidConvertPhase();
  const busy = phase !== "idle";
  const editing = useValue("solidraw editing shape", () => editor.getEditingShapeId() !== null, [editor]);
  const getSelectionBounds = useCallback(() => {
    const bounds = editor.getSelectionScreenBounds();
    if (!bounds) return undefined;
    return new Box(bounds.x, bounds.y, bounds.width, 0);
  }, [editor]);
  if (!shapeId || editing) return null;
  return (
    <TldrawUiContextualToolbar
      className="solidraw-mermaid-convert-toolbar"
      getSelectionBounds={getSelectionBounds}
      label="Mermaid diagram actions"
    >
      <TldrawUiButton
        type="normal"
        data-testid="mermaid-convert-toolbar"
        title={MERMAID_CONVERT_LABEL}
        aria-label={MERMAID_CONVERT_LABEL}
        aria-busy={busy}
        disabled={busy}
        onClick={() => {
          void runMermaidConvertAction(editor, shapeId, { dialogs, toasts });
        }}
      >
        <TldrawUiButtonLabel>{phase === "applying" ? "Converting…" : MERMAID_CONVERT_LABEL}</TldrawUiButtonLabel>
      </TldrawUiButton>
    </TldrawUiContextualToolbar>
  );
}

/** tldraw UI overrides: the default menus plus the conversion entries. */
export const solidrawUiComponents: TLComponents = {
  ContextMenu: (props) => (
    <DefaultContextMenu {...props}>
      <DefaultContextMenuContent />
      <MermaidConvertContextMenuItem />
      <AutoLayoutContextMenuItem />
    </DefaultContextMenu>
  ),
  MainMenu: () => (
    <DefaultMainMenu>
      <DefaultMainMenuContent />
      <MermaidConvertMainMenuItem />
      <AutoLayoutMainMenuItem />
    </DefaultMainMenu>
  ),
};

// ---------------------------------------------------------------------------
// Report presentation
// ---------------------------------------------------------------------------

export type AggregatedReportRow = {
  category: "approximation" | "omission" | "merge";
  kind: string;
  count: number;
  message: string;
};

/**
 * When entries of one kind carry different label-specific sentences, keep the
 * part they all share up to its last complete sentence. One kind with 30 labels
 * then reads as one sentence with a count of 30, not as 30 lines.
 */
function sharedSentence(messages: string[]): string {
  const unique = [...new Set(messages)];
  if (unique.length === 1) return unique[0]!;
  let prefix = unique[0]!;
  for (const message of unique.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < message.length && prefix[i] === message[i]) i++;
    prefix = prefix.slice(0, i);
  }
  const cut = Math.max(prefix.lastIndexOf(". "), prefix.lastIndexOf("! "), prefix.lastIndexOf("? "));
  return cut >= 20 ? prefix.slice(0, cut + 1) : unique[0]!;
}

/**
 * The converter scopes some entries to one label or one text run. The dialog
 * needs one line per kind, not one line per label, so merge counts per kind and
 * de-duplicate their sentences.
 */
export function aggregateConversionReport(report: ConversionReport): AggregatedReportRow[] {
  const rows: AggregatedReportRow[] = [];
  const categories: Array<["approximation" | "omission" | "merge", ConversionReport["approximations"]]> = [
    ["approximation", report.approximations],
    ["omission", report.omissions],
    ["merge", report.merges],
  ];
  for (const [category, entries] of categories) {
    const byKind = new Map<string, { category: AggregatedReportRow["category"]; kind: string; count: number; messages: string[] }>();
    for (const entry of entries) {
      const found = byKind.get(entry.kind);
      if (found) {
        found.count += entry.count;
        found.messages.push(entry.message);
      } else {
        byKind.set(entry.kind, { category, kind: entry.kind, count: entry.count, messages: [entry.message] });
      }
    }
    for (const group of byKind.values()) {
      rows.push({
        category: group.category,
        kind: group.kind,
        count: group.count,
        message: plainReportMessage(group.kind, group.count, sharedSentence(group.messages)),
      });
    }
  }
  return rows;
}

function ReportRow({ row }: { row: AggregatedReportRow }) {
  return (
    <li
      data-testid={`mermaid-convert-report-${row.category}-${row.kind}`}
      data-category={row.category}
      data-kind={row.kind}
      data-count={row.count}
    >
      {row.message}
    </li>
  );
}

type ConfirmPayload = {
  file: string;
  report: ConversionReport;
};

function ConfirmDialog({ payload, onCancel, onConfirm }: {
  payload: ConfirmPayload;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const rows = aggregateConversionReport(payload.report);
  return (
    <>
      <TldrawUiDialogHeader>
        <TldrawUiDialogTitle>{MERMAID_CONVERT_LABEL}</TldrawUiDialogTitle>
        <TldrawUiDialogCloseButton />
      </TldrawUiDialogHeader>
      <TldrawUiDialogBody style={{ maxHeight: "60vh", width: "min(520px, calc(100vw - 32px))", maxWidth: "100%" }}>
        <div data-testid="mermaid-convert-dialog">
          <p>
            Conversion replaces this Mermaid diagram's source in <code>{payload.file}</code> with ordinary
            shapes and removes Mermaid editing for this diagram. Its appearance may change.
          </p>
          {MERMAID_CONVERT_UNDO_AVAILABLE
            ? <p>You can undo the conversion and restore the Mermaid tag.</p>
            : null}
          <h3>What changes</h3>
          {rows.length
            ? (
              <ul data-testid="mermaid-convert-report">
                {rows.map((row) => <ReportRow key={`${row.category}:${row.kind}`} row={row} />)}
              </ul>
            )
            : <p>No appearance changes were detected.</p>}
          <h3>About the result</h3>
          <ul data-testid="mermaid-convert-notes">
            {payload.report.notes.map((note) => <li key={note} data-testid="mermaid-convert-note">{plainReportNote(note)}</li>)}
          </ul>
        </div>
      </TldrawUiDialogBody>
      <TldrawUiDialogFooter className="tlui-dialog__footer__actions">
        <TldrawUiButton type="normal" data-testid="mermaid-convert-cancel" onClick={onCancel}>
          <TldrawUiButtonLabel>Cancel</TldrawUiButtonLabel>
        </TldrawUiButton>
        <TldrawUiButton type="primary" data-testid="mermaid-convert-confirm" autoFocus onClick={onConfirm}>
          <TldrawUiButtonLabel>Convert</TldrawUiButtonLabel>
        </TldrawUiButton>
      </TldrawUiDialogFooter>
    </>
  );
}

/** Resolve once the user confirms, closes or cancels the dialog. */
function confirmConversion(dialogs: TLUiDialogsContextType, payload: ConfirmPayload): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    dialogs.addDialog({
      id: DIALOG_ID,
      preventBackgroundClose: true,
      component: ({ onClose }) => (
        <ConfirmDialog
          payload={payload}
          onCancel={() => {
            settle(false);
            onClose();
          }}
          onConfirm={() => {
            settle(true);
            onClose();
          }}
        />
      ),
      onClose: () => settle(false),
    });
  });
}

// ---------------------------------------------------------------------------
// Pre-flight
// ---------------------------------------------------------------------------

type SourceLocator = NonNullable<ReturnType<typeof sourceOf>>;

type Prepared = {
  txId: string;
  shape: MermaidShape;
  source: SourceLocator;
  diagramKey: string;
  displayed: Extract<DisplayedMermaidDiagram, { ok: true }>;
  converted: Extract<ConvertSuccess, { ok: true }>;
};

type PreflightFailure = { ok: false; reason: MermaidConvertFailureReason; error: string; title?: string };
type PreflightResult = { ok: true; prepared: Prepared } | PreflightFailure;

function failure(reason: MermaidConvertFailureReason, error: string, title = ERROR_TOAST_TITLE): PreflightFailure {
  return { ok: false, reason, error, title };
}

function canvasBaseKey(key: unknown): string {
  return typeof key === "string" ? key.replace(/~\d+$/, "") : "";
}

function liveTagShapes(editor: Editor, key: string) {
  return editor.getCurrentPageShapes().filter((shape) => canvasBaseKey(shape.meta?.solidrawKey) === key);
}

async function preflight(editor: Editor, shapeId: TLShapeId): Promise<PreflightResult> {
  // 1. The shape still exists and is a displayed diagram.
  const shape = editor.getShape(shapeId);
  if (!shape) return failure("not-selected", "The selected diagram no longer exists. Reload the page and select it again.");
  if (shape.type !== "solidraw-mermaid") {
    return failure("not-a-diagram", "Only a Mermaid diagram can be converted to editable shapes.");
  }
  if (shape.isLocked) return failure("locked", "This diagram is locked. Unlock it before converting.");
  const initialDisplayed = getDisplayedMermaidDiagram(shapeId);
  if (!initialDisplayed.ok) {
    if (initialDisplayed.message === "Diagram has not been displayed yet.") {
      return failure("display", "This diagram has not been drawn yet. Bring it into view in the editor, then convert it.");
    }
    return failure(
      "display",
      `This diagram has a render error, so it cannot be converted. Fix the Mermaid source first. ${initialDisplayed.message}`,
    );
  }

  // 2. Exactly one live shape for this tag. A loop or another reuse renders
  // several shapes with the same base key and converting the source would
  // change every one of them.
  const source = sourceOf(shape);
  if (!source) {
    return failure("blocked", "This diagram is not backed by project source, so there is no Mermaid tag to convert.");
  }
  const diagramKey = canvasBaseKey(source.key);
  const instances = liveTagShapes(editor, diagramKey);
  if (instances.length !== 1) {
    if (instances.length > 1) {
      return failure(
        "duplicate",
        `This Mermaid tag renders ${instances.length} diagram instances on the canvas. Converting it would change all of them, so it can only be converted when it renders exactly one diagram.`,
      );
    }
    return failure("blocked", "This diagram's canvas shape could not be matched to its source tag. Reload the page and select it again.");
  }

  // 3. Flush pending canvas → source write-backs so the tag's x/y/rotation and
  // opacity on disk are the values the user currently sees.
  try {
    await flushCanvasSyncAndIdle();
  } catch (error) {
    return failure("flush", `The canvas could not finish saving its pending changes: ${errorMessage(error)}`);
  }

  // The flush may have deleted/replaced the shape or changed the displayed
  // result's source. Re-read both before talking to the server.
  const current = editor.getShape(shapeId);
  if (!current || current.type !== "solidraw-mermaid") {
    return failure("not-selected", "The selected diagram no longer exists. Reload the page and select it again.");
  }
  const displayed = getDisplayedMermaidDiagram(shapeId);
  if (!displayed.ok) {
    return failure(
      "display",
      displayed.message === "Diagram has not been displayed yet."
        ? "This diagram has not been drawn yet. Bring it into view in the editor, then convert it."
        : `This diagram has a render error, so it cannot be converted. Fix the Mermaid source first. ${displayed.message}`,
    );
  }

  // 4. Server validation and a source agreement check.
  const checked = await checkMermaidConvertible(source);
  if (!checked.ok) return failure("blocked", checked.error);
  if (checked.source !== displayed.source) {
    return failure(
      "source-mismatch",
      "The canvas has not caught up with the latest Mermaid source in the file yet. Wait a moment for the diagram to update, then try the conversion again.",
    );
  }

  // 5. Freeze exactly what is displayed.
  const converted = convertDisplayedDiagram(editor, shapeId);
  if (!converted.ok) return failure("converter", converted.error);
  if (converted.source !== displayed.source) {
    return failure(
      "source-mismatch",
      "The diagram changed while it was being read. Wait for it to settle, then try the conversion again.",
    );
  }
  if (converted.children.length < 2) {
    return failure(
      "single-shape",
      "This diagram converts to a single native shape. Conversion needs at least two shapes so the result can be grouped.",
    );
  }

  // 6. Room on the page. report.shapes counts the outer group and every child.
  const used = editor.getCurrentPageShapeIds().size;
  const limit = editor.options.maxShapesPerPage;
  const next = used - 1 + converted.report.shapes;
  if (next > limit) {
    return failure(
      "capacity",
      `This page has ${used} ${used === 1 ? "shape" : "shapes"} and a limit of ${limit}. This diagram becomes ${converted.report.shapes} shapes, so it would not fit. Delete some shapes from the page, then try again.`,
    );
  }

  return {
    ok: true,
    prepared: {
      txId: crypto.randomUUID(),
      shape: current as MermaidShape,
      source,
      diagramKey,
      displayed,
      converted,
    },
  };
}

// ---------------------------------------------------------------------------
// Apply and settle
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * The server may have committed even though the client lost the response.
 * Only a status answer other than "unknown" is definitive; unknown plus an
 * unchanged source means the request never landed.
 */
async function resolveConversionStatus(
  txId: string,
  source: SourceLocator,
  expectedSource: string,
  requestError: string,
): Promise<{ ok: true; ids: string[]; written: boolean } | { ok: false; error: string; indeterminate: boolean }> {
  let last: MermaidStatusResult | null = null;
  for (const delay of STATUS_RETRY_DELAYS_MS) {
    await sleep(delay);
    const status = await mermaidConversionStatus(txId);
    last = status;
    if (status.ok && status.state !== "unknown") break;
  }
  if (last?.ok && last.state === "converted") {
    const ids = last.ids?.filter(Boolean) ?? (last.stableId ? [last.stableId] : []);
    if (ids.length) return { ok: true, ids, written: true };
    return {
      ok: false,
      indeterminate: true,
      error: "The conversion was written, but its shape ids could not be read back. Reload the page to see the converted shapes.",
    };
  }
  if (last?.ok && last.state === "original") {
    return {
      ok: false,
      error: `The conversion request failed before the file changed (${requestError}). Nothing was converted.`,
      indeterminate: false,
    };
  }
  if (last?.ok && last.state === "unknown") {
    // No transaction was recorded. Ask the source whether the tag is still
    // there: if it is and the diagram matches, nothing was written.
    const checked = await checkMermaidConvertible(source);
    if (checked.ok && checked.source === expectedSource) {
      return {
        ok: false,
        error: `The conversion request did not complete (${requestError}). Nothing was converted.`,
        indeterminate: false,
      };
    }
    return {
      ok: false,
      indeterminate: true,
      error: `The conversion request failed and the server has no record of this transaction (${requestError}), so the result cannot be confirmed. Check the source file before editing further.`,
    };
  }
  if (last?.ok && last.state === "diverged") {
    return {
      ok: false,
      indeterminate: true,
      error: "The source changed while the conversion request was in flight, so the result cannot be confirmed. Check the file before editing further.",
    };
  }
  return {
    ok: false,
    indeterminate: true,
    error: `The conversion outcome could not be determined (${requestError}). Check the source file; the canvas will follow whatever the file holds.`,
  };
}

async function applyConversion(
  prepared: Prepared,
): Promise<{ ok: true; ids: string[]; written: boolean } | { ok: false; error: string; indeterminate: boolean }> {
  const response = await convertMermaidToShapes(
    prepared.source,
    prepared.txId,
    prepared.displayed.source,
    prepared.converted.children,
    prepared.displayed.css,
  );
  if (response.ok) return { ok: true, ids: response.ids, written: response.written };
  // T2's definite failures always carry a reason. A missing reason means the
  // response never arrived (parse error / aborted request).
  if (typeof response.reason === "string") {
    return { ok: false, error: response.error || "The conversion was rejected.", indeterminate: false };
  }
  return resolveConversionStatus(
    prepared.txId,
    prepared.source,
    prepared.displayed.source,
    response.error || "no response",
  );
}

type CanvasWait = "settled" | "refreshed" | "timeout";

function canvasDiagnostics(editor: Editor, diagramKey: string, ids: string[]) {
  const shapes = editor.getCurrentPageShapes();
  const global = globalThis as typeof globalThis & {
    __solidrawPendingProvisionals?: () => number;
    __solidrawCanvasSyncFlushing?: () => boolean;
    __solidrawCanvasSyncFlushScheduled?: () => boolean;
    __solidrawChildStructuralRefreshPending?: () => boolean;
  };
  return {
    at: new Date().toISOString(),
    diagramKey,
    shapes: shapes.length,
    mermaidLeft: shapes.filter((shape) => shape.type === "solidraw-mermaid" && canvasBaseKey(shape.meta?.solidrawKey) === diagramKey).length,
    missingIds: ids.filter((id) => !shapes.some((shape) => shape.meta?.solidrawStableId === id)),
    pendingProvisionals: global.__solidrawPendingProvisionals?.(),
    flushing: global.__solidrawCanvasSyncFlushing?.(),
    flushScheduled: global.__solidrawCanvasSyncFlushScheduled?.(),
    structuralRefreshPending: global.__solidrawChildStructuralRefreshPending?.(),
  };
}

function canvasSettled(editor: Editor, diagramKey: string, ids: string[]): boolean {
  const shapes = editor.getCurrentPageShapes();
  if (shapes.some((shape) => shape.type === "solidraw-mermaid" && canvasBaseKey(shape.meta?.solidrawKey) === diagramKey)) {
    return false;
  }
  return ids.every((id) => shapes.some((shape) => shape.meta?.solidrawStableId === id));
}

async function waitForCanvas(
  editor: Editor,
  diagramKey: string,
  ids: string[],
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (canvasSettled(editor, diagramKey, ids)) return true;
    await sleep(50);
  }
  return canvasSettled(editor, diagramKey, ids);
}

/**
 * Wait until the ordinary HMR → reconcile path has replaced the diagram with
 * a shape for every structural id. If it has not, ask the scene to reload from
 * the source that is already on disk and wait once more.
 */
async function settleCanvas(editor: Editor, diagramKey: string, ids: string[]): Promise<CanvasWait> {
  if (await waitForCanvas(editor, diagramKey, ids, SETTLE_BOUND_MS)) return "settled";
  const diagnostics = canvasDiagnostics(editor, diagramKey, ids);
  console.warn("[solidraw] mermaid conversion: canvas did not follow the source within the bound; refreshing the scene", diagnostics);
  (globalThis as typeof globalThis & { __solidrawRefreshScene?: () => void }).__solidrawRefreshScene?.();
  if (await waitForCanvas(editor, diagramKey, ids, REFRESH_SETTLE_BOUND_MS)) return "refreshed";
  console.warn("[solidraw] mermaid conversion: canvas still did not settle after a scene refresh", canvasDiagnostics(editor, diagramKey, ids));
  return "timeout";
}

function errorToast(toasts: TLUiToastsContextType, title: string, message: string) {
  toasts.addToast({ severity: "error", title, description: message, keepOpen: true });
}

function progressToast(toasts: TLUiToastsContextType, txId: string) {
  return toasts.addToast({
    id: `solidraw-mermaid-convert-${txId}`,
    severity: "info",
    title: PROGRESS_TOAST_TITLE,
    description: "Writing native shapes to the project source.",
    keepOpen: true,
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Run the whole conversion flow for one selected diagram. This is the single
 * async entry point used by every discovery surface.
 */
export async function runMermaidConvertAction(
  editor: Editor,
  shapeId: TLShapeId,
  ui: MermaidConvertUi,
): Promise<MermaidConvertOutcome> {
  if (phase !== "idle") return { ok: false, reason: "busy", error: "A diagram conversion is already in progress." };
  setPhase("preparing");
  try {
    let prepared: Prepared | null = null;
    for (let attempt = 0; attempt <= MAX_STALE_RETRIES; attempt++) {
      const pre = await preflight(editor, shapeId);
      if (!pre.ok) {
        errorToast(ui.toasts, pre.title ?? ERROR_TOAST_TITLE, pre.error);
        return { ok: false, reason: pre.reason, error: pre.error };
      }
      const confirmed = await confirmConversion(ui.dialogs, {
        file: pre.prepared.source.file,
        report: pre.prepared.converted.report,
      });
      if (!confirmed) return { ok: false, reason: "cancelled", error: "Conversion cancelled." };

      // The dialog may have been open across a source edit, HMR update, or
      // font load. Re-run the pre-flight rather than writing the stale layout.
      const now = getDisplayedMermaidDiagram(shapeId);
      if (
        now.ok &&
        now.result === pre.prepared.displayed.result &&
        now.source === pre.prepared.displayed.source &&
        now.css === pre.prepared.displayed.css
      ) {
        prepared = pre.prepared;
        break;
      }
      if (attempt === MAX_STALE_RETRIES) {
        const message = "The diagram kept changing while the confirmation was open. Wait for the Mermaid source to settle, then try again.";
        errorToast(ui.toasts, ERROR_TOAST_TITLE, message);
        return { ok: false, reason: "display", error: message };
      }
    }
    if (!prepared) {
      const message = "The diagram could not be read. Try again.";
      errorToast(ui.toasts, ERROR_TOAST_TITLE, message);
      return { ok: false, reason: "display", error: message };
    }

    setPhase("applying");
    const toastId = progressToast(ui.toasts, prepared.txId);
    let applied: { ok: true; ids: string[]; written: boolean } | { ok: false; error: string; indeterminate: boolean };
    try {
      applied = await applyConversion(prepared);
    } catch (error) {
      applied = { ok: false, error: errorMessage(error), indeterminate: true };
    } finally {
      ui.toasts.removeToast(toastId);
    }

    if (!applied.ok) {
      errorToast(
        ui.toasts,
        applied.indeterminate ? UNKNOWN_TOAST_TITLE : FAILED_TOAST_TITLE,
        applied.error,
      );
      return { ok: false, reason: applied.indeterminate ? "indeterminate" : "apply", error: applied.error };
    }

    const ids = applied.ids.filter(Boolean);
    if (!ids.length) {
      const message = "The conversion was written, but the response did not include the new shape ids. Reload the page to see the converted shapes.";
      errorToast(ui.toasts, UNKNOWN_TOAST_TITLE, message);
      return { ok: false, reason: "indeterminate", error: message };
    }

    const canvas = await settleCanvas(editor, prepared.diagramKey, ids);
    if (canvas === "timeout") {
      const message = "The Mermaid tag was converted and the file was saved, but the canvas has not caught up yet. Reload the page to see the converted shapes.";
      errorToast(ui.toasts, UNKNOWN_TOAST_TITLE, message);
      return { ok: false, reason: "canvas", error: message };
    }
    if (canvas === "refreshed") {
      console.info("[solidraw] mermaid conversion: canvas settled after an explicit scene refresh", {
        at: new Date().toISOString(),
        diagramKey: prepared.diagramKey,
      });
    }

    const group = editor
      .getCurrentPageShapes()
      .find((shape) => shape.meta?.solidrawStableId === ids[0]) ?? null;
    if (!group) {
      const message = "The conversion was written, but the new group could not be found on the canvas. Reload the page to see the converted shapes.";
      errorToast(ui.toasts, UNKNOWN_TOAST_TITLE, message);
      return { ok: false, reason: "canvas", error: message };
    }
    editor.select(group.id);
    try {
      onConversionApplied({
        txId: prepared.txId,
        file: prepared.source.file,
        diagramShapeId: prepared.shape.id,
        diagramKey: prepared.diagramKey,
        groupKey: `${prepared.source.file}#${ids[0]}`,
        ids,
      });
    } catch (error) {
      // A post-conversion hook must not turn a committed conversion into a
      // reported failure.
      console.error("[solidraw] mermaid conversion applied hook failed", error);
    }
    return {
      ok: true,
      txId: prepared.txId,
      file: prepared.source.file,
      diagramShapeId: prepared.shape.id,
      diagramKey: prepared.diagramKey,
      groupKey: `${prepared.source.file}#${ids[0]}`,
      groupId: group.id,
      ids,
      canvas,
      written: applied.written,
    };
  } finally {
    setPhase("idle");
  }
}

