import { test, type Page } from "@playwright/test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP, BADGE, COUNTER, EXAMPLE, expectEditorSyncIdle, read, save } from "./helpers.ts";

const REPO = path.resolve(EXAMPLE, "../..");
const FIXTURE_PAGES = path.resolve(REPO, "e2e/fixtures/basic-pages");
const SHOWCASE = path.join(EXAMPLE, "src/Showcase.tsx");
const ASSETS_DIR = path.join(EXAMPLE, "public/solidraw-assets");
const WELCOME_PAGE = path.join(EXAMPLE, "pages/welcome.tsx");
const NESTED_PAGE = path.join(EXAMPLE, "pages/nested/index.tsx");
const META_PAGE = path.join(EXAMPLE, "pages/_meta.ts");
const SOURCE_FILES = [APP, WELCOME_PAGE, NESTED_PAGE, META_PAGE, BADGE, COUNTER, SHOWCASE] as const;

type AssetSnapshot = { name: string; data: Buffer };
type Baseline = { sources: Record<string, string>; assets: AssetSnapshot[] };

function gitPath(absFile: string): string {
  return path.relative(REPO, absFile).split(path.sep).join("/");
}

function readGitSource(absFile: string): string {
  try {
    return execSync(`git show HEAD:${gitPath(absFile)}`, { encoding: "utf8", cwd: REPO });
  } catch {
    return read(absFile);
  }
}

function fixturePage(name: "canvas.tsx" | "welcome.tsx" | "nested/index.tsx"): string {
  return read(path.join(FIXTURE_PAGES, name));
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

let baseline: Baseline | null = null;

function getBaseline(): Baseline {
  if (baseline) return baseline;
  baseline = {
    sources: {
      [APP]: fixturePage("canvas.tsx").replace(/\.\.\/\.\.\/\.\.\/examples\/basic\//g, "../"),
      [WELCOME_PAGE]: fixturePage("welcome.tsx"),
      [NESTED_PAGE]: fixturePage("nested/index.tsx").replace(/\.\.\/\.\.\/\.\.\/\.\.\/examples\/basic\//g, "../../"),
      [META_PAGE]: read(path.join(FIXTURE_PAGES, "_meta.ts")),
      [BADGE]: readGitSource(BADGE),
      [COUNTER]: readGitSource(COUNTER),
      [SHOWCASE]: readGitSource(SHOWCASE),
    },
    assets: captureAssetsFromGit(),
  };
  return baseline;
}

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
  const b = getBaseline();
  for (const file of SOURCE_FILES) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    save(file, b.sources[file]);
  }
  restoreAssets(b.assets);
  for (const name of ["Page-1.tsx", "e2e-extra.tsx", "fs-rename.tsx", "fs-renamed.tsx", "slug-rename.tsx", "slug-renamed.tsx"]) {
    const p = path.join(EXAMPLE, "pages", name);
    try {
      fs.rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  }
  for (const name of ["nested-renamed"]) {
    const p = path.join(EXAMPLE, "pages", name);
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export async function settleOpenCanvas(page: Page) {
  if (!page.url().includes("localhost")) return;
  try {
    const hasEditor = await page.evaluate(() => !!(window as any).__solidrawEditor).catch(() => false);
    if (!hasEditor) return;
    await page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      const canvas = ed.getPages().find((p: { name: string }) => p.name === "canvas");
      if (canvas) ed.setCurrentPage(canvas.id);
    });
    await page.waitForFunction(
      () => {
        const ed = (window as any).__solidrawEditor;
        return ed && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
      },
      { timeout: 15_000 },
    );
    await expectEditorSyncIdle(page, { timeout: 45_000, ms: 600 }).catch(() => undefined);
  } catch {
    /* page not on editor */
  }
}

async function reloadEditorIfOpen(page: Page) {
  if (!page.url().includes("localhost")) return;
  try {
    await page.reload();
    await page.waitForFunction(
      () => {
        const ed = (window as any).__solidrawEditor;
        return ed && ed.getPages().length > 0;
      },
      { timeout: 45_000 },
    );
    await page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      const canvas = ed.getPages().find((p: { name: string }) => p.name === "canvas");
      if (canvas) ed.setCurrentPage(canvas.id);
    });
  } catch {
    /* first test or navigation in progress */
  }
}

export function registerExampleIsolation() {
  test.beforeAll(() => restoreExampleSources());
  test.beforeEach(async ({ page }) => {
    restoreExampleSources();
    await reloadEditorIfOpen(page);
    await settleOpenCanvas(page);
  });
  test.afterEach(async ({ page }) => {
    restoreExampleSources();
    await reloadEditorIfOpen(page);
    await settleOpenCanvas(page);
  });
}

export function pristineApp() {
  return getBaseline().sources[APP];
}
export function pristineBadge() {
  return getBaseline().sources[BADGE];
}
export function pristineCounter() {
  return getBaseline().sources[COUNTER];
}
export function pristineShowcase() {
  return getBaseline().sources[SHOWCASE];
}

export { SHOWCASE, ASSETS_DIR, FIXTURE_PAGES };
