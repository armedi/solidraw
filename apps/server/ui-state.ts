import { join } from "@std/path";
import type { ProjectUiState } from "../../bindings.d.ts";

const DEFAULT: ProjectUiState = {
  viewMode: "split",
  splitRatio: 0.55,
  agentCollapsed: false,
};

function statePath(projectRoot: string) {
  const hash = [...projectRoot].reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0);
  const dir = join(Deno.env.get("HOME") ?? "/tmp", ".solidraw");
  return join(dir, `ui-${Math.abs(hash)}.json`);
}

export async function loadUiState(projectRoot: string): Promise<ProjectUiState> {
  try {
    const text = await Deno.readTextFile(statePath(projectRoot));
    return { ...DEFAULT, ...JSON.parse(text) };
  } catch {
    return { ...DEFAULT };
  }
}

export async function saveUiState(projectRoot: string, state: ProjectUiState): Promise<void> {
  const path = statePath(projectRoot);
  const dir = join(Deno.env.get("HOME") ?? "/tmp", ".solidraw");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, JSON.stringify(state, null, 2));
}
