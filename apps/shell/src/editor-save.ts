import { parseErrorLocation, validateJsxSource } from "./jsx-parse-lite.ts";
import * as monaco from "monaco-editor";

export type SaveUiState = "saved" | "pending" | "syntax-error";

const PARSE_MARKER_OWNER = "solidraw-parse";

export function isJsxProjectPath(rel: string): boolean {
  return /\.(tsx|jsx)$/i.test(rel);
}

export function validateEditorBuffer(text: string, rel: string | null) {
  if (!rel || !isJsxProjectPath(rel)) return { ok: true as const };
  return validateJsxSource(text);
}

export function applyParseMarkers(
  model: monaco.editor.ITextModel,
  rel: string | null,
) {
  const v = validateEditorBuffer(model.getValue(), rel);
  if (v.ok) {
    monaco.editor.setModelMarkers(model, PARSE_MARKER_OWNER, []);
    return;
  }
  const loc = parseErrorLocation(v.error);
  const line = loc?.line ?? 1;
  const column = loc?.column ?? 1;
  monaco.editor.setModelMarkers(model, PARSE_MARKER_OWNER, [{
    severity: monaco.MarkerSeverity.Warning,
    message: "Not saved — fix syntax to autosave",
    startLineNumber: line,
    startColumn: column,
    endLineNumber: line,
    endColumn: column + 1,
  }]);
}

/** Never overwrite the Monaco buffer while the user has unparseable JSX in the active file. */
export function mayApplyServerTextToMonaco(
  rel: string,
  activeFile: string | null,
  currentText: string,
): boolean {
  if (activeFile !== rel) return true;
  if (!isJsxProjectPath(rel)) return true;
  return validateJsxSource(currentText).ok;
}
