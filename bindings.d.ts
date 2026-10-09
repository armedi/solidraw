/** Shared binding contract between Deno main and the SoliDraw shell webview. */
export interface SolidrawSource {
  file: string;
  line: number;
  column: number;
  id: string;
}

export interface PatchJsxPropRequest {
  file: string;
  line: number;
  column: number;
  prop: string;
  value: string | number | boolean;
}

export interface PatchJsxPropResult {
  ok: boolean;
  error?: string;
  locked?: boolean;
  newContent?: string;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
  children?: FileEntry[];
}

export interface ProjectUiState {
  viewMode: "code" | "split" | "preview";
  splitRatio: number;
  agentCollapsed: boolean;
}

export interface Bindings {
  getProjectRoot(): Promise<string>;
  openFolder(path?: string): Promise<string>;
  listProjectFiles(): Promise<FileEntry[]>;
  readProjectFile(path: string): Promise<string>;
  writeProjectFile(path: string, content: string): Promise<void>;
  getPreviewUrl(): Promise<string>;
  patchJsxProp(req: PatchJsxPropRequest): Promise<PatchJsxPropResult>;
  inspectJsxElement(req: Pick<SolidrawSource, "file" | "line" | "column">): Promise<{
    ok: boolean;
    tag?: string;
    props?: Array<{ name: string; locked: boolean; value?: string | number | boolean }>;
    error?: string;
  }>;
  getUiState(): Promise<ProjectUiState>;
  saveUiState(state: ProjectUiState): Promise<void>;
  getDevServerLog(): Promise<string[]>;
  revealSource(source: SolidrawSource): Promise<void>;
}

declare global {
  const bindings: Bindings;
}

export {};
