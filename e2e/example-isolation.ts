import { test, type Page } from "@playwright/test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP, BADGE, COUNTER, EXAMPLE, read, save } from "./helpers.ts";

const REPO = path.resolve(EXAMPLE, "../..");
const SHOWCASE = path.join(EXAMPLE, "src/Showcase.tsx");
const ASSETS_DIR = path.join(EXAMPLE, "public/solidraw-assets");
const SOURCE_FILES = [APP, BADGE, COUNTER, SHOWCASE] as const;

type AssetSnapshot = { name: string; data: Buffer };
type Baseline = { sources: Record<string, string>; assets: AssetSnapshot[] };

function gitPath(absFile: string): string {
  return path.relative(REPO, absFile).split(path.sep).join("/");
}

/** Committed file content — not whatever a prior test left on disk. */
function readGitSource(absFile: string): string {
  return execSync(`git show HEAD:${gitPath(absFile)}`, { encoding: "utf8", cwd: REPO });
}

function captureAssetsFromGit(): AssetSnapshot[] {
  const listed = execSync("git ls-files public/solidraw-assets", { encoding: "utf8", cwd: EXAMPLE })
    .trim()
    .split("\n")
    .filter(Boolean);
  return listed.map((rel) => ({
    name: path.basename(rel),
    data: Buffer.from(execSync(`git show HEAD:examples/basic/${rel}`, { cwd: REPO })),
  }));
}

const baseline: Baseline = {
  sources: Object.fromEntries(SOURCE_FILES.map((f) => [f, readGitSource(f)])),
  assets: captureAssetsFromGit(),
};

function restoreAssets(assets: AssetSnapshot[]) {
  const keep = new Set(assets.map((a) => a.name));
  for (const name of fs.readdirSync(ASSETS_DIR)) {
    if (!keep.has(name)) fs.unlinkSync(path.join(ASSETS_DIR, name));
  }
  for (const { name, data } of assets) {
    fs.writeFileSync(path.join(ASSETS_DIR, name), data);
  }
}

export function restoreExampleSources() {
  for (const file of SOURCE_FILES) save(file, baseline.sources[file]);
  restoreAssets(baseline.assets);
}

export async function settleOpenCanvas(page: Page) {
  if (!page.url().includes("localhost")) return;
  try {
    await page.waitForFunction(
      () => {
        const ed = (window as any).__solidrawEditor;
        return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
      },
      { timeout: 15_000 },
    );
    await page.waitForTimeout(1200);
  } catch {
    /* page not on editor */
  }
}

export function registerExampleIsolation() {
  test.beforeAll(() => restoreExampleSources());
  test.beforeEach(() => restoreExampleSources());
  test.afterEach(async ({ page }) => {
    restoreExampleSources();
    await settleOpenCanvas(page);
  });
}

export function pristineApp() {
  return baseline.sources[APP];
}
export function pristineBadge() {
  return baseline.sources[BADGE];
}
export function pristineCounter() {
  return baseline.sources[COUNTER];
}
export function pristineShowcase() {
  return baseline.sources[SHOWCASE];
}

export { SHOWCASE, ASSETS_DIR };
