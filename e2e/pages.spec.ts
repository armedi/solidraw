import { expect, test } from "@playwright/test";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  APP,
  ARTIFACTS,
  PAGES_DIR,
  center,
  createPageFromMenu,
  currentTldrawPageId,
  deletePageFromMenu,
  dragOnCanvas,
  expectParses,
  expectSettled,
  ids,
  movePageDownInMenu,
  openEditor,
  openPageMenu,
  read,
  readMetaOrder,
  reloadEditor,
  renamePageFromMenu,
  save,
  selectPageFromMenu,
  shapes,
  tldrawPageIdByName,
  tldrawPageNames,
} from "./helpers.ts";
import { registerExampleIsolation } from "./example-isolation.ts";

const META = path.join(PAGES_DIR, "_meta.ts");
const WELCOME = path.join(PAGES_DIR, "welcome.tsx");
const NESTED_DIR = path.join(PAGES_DIR, "nested");
const EXTRA_PAGE = path.join(PAGES_DIR, "e2e-extra.tsx");

registerExampleIsolation();

test("discovers pages in natural sort and switches scenes", async ({ page }) => {
  const loads = await openEditor(page);
  expect(await tldrawPageNames(page)).toEqual(["Welcome Board", "canvas", "nested", "Diagrams", "Events"]);
  await selectPageFromMenu(page, "Welcome Board");
  const all = await shapes(page);
  expect(Object.keys(all).some((k) => k.startsWith("pages/welcome.tsx#"))).toBe(true);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-01-welcome.png") });
  expect(loads.count).toBe(1);
});

test("?page= selects a page by slug, display name, or module path", async ({ page }) => {
  const waitReady = async () => {
    await page.waitForFunction(
      () => {
        const ed = (window as any).__solidrawEditor;
        return ed && ed.getPages().length > 0;
      },
      { timeout: 45_000 },
    );
  };
  const currentName = () => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPage().name);

  await page.goto("/?page=welcome");
  await waitReady();
  await page.waitForFunction(() => (window as any).__solidrawEditor.getCurrentPage().name === "Welcome Board", {
    timeout: 45_000,
  });

  await page.goto("/?page=Diagrams");
  await waitReady();
  await page.waitForFunction(() => (window as any).__solidrawEditor.getCurrentPage().name === "Diagrams", {
    timeout: 45_000,
  });

  await page.goto("/?page=pages/welcome.tsx");
  await waitReady();
  await page.waitForFunction(() => (window as any).__solidrawEditor.getCurrentPage().name === "Welcome Board", {
    timeout: 45_000,
  });
  expect(await currentName()).toBe("Welcome Board");
});

test("switching pages keeps an explicit ?page= URL in step", async ({ page }) => {
  await page.goto("/?page=welcome");
  await page.waitForFunction(() => (window as any).__solidrawEditor?.getCurrentPage().name === "Welcome Board", {
    timeout: 45_000,
  });

  await selectPageFromMenu(page, "Diagrams");
  await expect.poll(() => new URL(page.url()).searchParams.get("page")).toBe("diagrams");

  await page.reload();
  await page.waitForFunction(() => (window as any).__solidrawEditor?.getCurrentPage().name === "Diagrams", {
    timeout: 45_000,
  });
  expect(new URL(page.url()).searchParams.get("page")).toBe("diagrams");
});

test("canvas drag on welcome page writes to pages/welcome.tsx", async ({ page }) => {
  await openEditor(page, { pageName: "Welcome Board" });
  const before = read(WELCOME);
  const rectKey = "pages/welcome.tsx#0.1";
  const from = await center(page, rectKey);
  await dragOnCanvas(page, from, { x: from.x + 80, y: from.y + 40 });
  await expectSettled(page);
  const after = read(WELCOME);
  expect(after).not.toBe(before);
  expectParses(WELCOME);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-02-draw-welcome.png") });
});

test("switching pages keeps shape ids stable across remounts", async ({ page }) => {
  await openEditor(page, { pageName: "canvas" });
  const rectKey = "pages/canvas.tsx#0.0";
  const beforeId = (await shapes(page))[rectKey]?.id;
  expect(beforeId).toBeTruthy();
  await selectPageFromMenu(page, "Welcome Board");
  await selectPageFromMenu(page, "canvas");
  const afterId = (await shapes(page))[rectKey]?.id;
  expect(afterId).toBe(beforeId);
});

test("tldraw page menu: create page writes pages/<name>.tsx on disk", async ({ page }) => {
  rmSync(EXTRA_PAGE, { force: true });
  await openEditor(page);
  const before = await tldrawPageNames(page);
  await createPageFromMenu(page);
  await expect.poll(async () => (await tldrawPageNames(page)).length, { timeout: 15_000 }).toBe(before.length + 1);
  const names = await tldrawPageNames(page);
  const createdName = names.find((n) => !before.includes(n))!;
  const safeFile = `${createdName}.tsx`;
  const abs = path.join(PAGES_DIR, safeFile);
  await expect.poll(() => existsSync(abs), { timeout: 15_000 }).toBe(true);
  expect(read(abs)).toMatch(/@solidraw-page-id/);
  expectParses(abs);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-03-menu-create.png") });
  rmSync(abs, { force: true });
});

test("export const name: shown in page menu and HMR updates tab label", async ({ page }) => {
  await openEditor(page);
  expect(await tldrawPageNames(page)).toContain("Welcome Board");
  save(WELCOME, read(WELCOME).replace('export const name = "Welcome Board"', 'export const name = "Welcome Live"'));
  await expect.poll(async () => (await tldrawPageNames(page)).includes("Welcome Live"), { timeout: 15_000 }).toBe(true);
  await openPageMenu(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-04-export-name-hmr.png") });
});

test("tldraw page menu: rename rewrites export const name, or moves the file when absent", async ({ page }) => {
  await openEditor(page);
  // A page with `export const name` keeps its file and rewrites the export.
  await selectPageFromMenu(page, "Welcome Board");
  const idBefore = await currentTldrawPageId(page);
  await renamePageFromMenu(page, "Welcome Board", "Welcome Renamed");
  await expect.poll(() => read(WELCOME).includes('export const name = "Welcome Renamed"'), { timeout: 15_000 }).toBe(true);
  expect(existsSync(WELCOME)).toBe(true);
  await reloadEditor(page);
  await selectPageFromMenu(page, "Welcome Renamed");
  expect(await currentTldrawPageId(page)).toBe(idBefore);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-05-menu-rename-export-reload.png") });

  // A page without it is renamed by moving the file on disk.
  const slugPage = path.join(PAGES_DIR, "slug-rename.tsx");
  rmSync(slugPage, { force: true });
  writeFileSync(
    slugPage,
    `/** @solidraw-page-id solidraw-e2e000000000055 */
export default function SlugRename() {
  return <frame name="slug-rename" w={400} h={280}><text x={24} y={40}>Slug</text></frame>;
}`,
  );
  const moved = path.join(PAGES_DIR, "slug-renamed.tsx");
  rmSync(moved, { force: true });
  await expect.poll(async () => (await tldrawPageNames(page)).includes("slug-rename"), { timeout: 15_000 }).toBe(true);
  await renamePageFromMenu(page, "slug-rename", "slug-renamed");
  await expect.poll(() => existsSync(moved), { timeout: 15_000 }).toBe(true);
  expect(existsSync(slugPage)).toBe(false);
  rmSync(moved, { force: true });
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-06-menu-rename-file.png") });
});

test("tldraw page menu: delete page removes file on disk and its slug from _meta", async ({ page }) => {
  writeFileSync(
    EXTRA_PAGE,
    `/** @solidraw-page-id solidraw-e2e000000000099 */
export default function Extra() {
  return <frame name="Extra" w={400} h={300}><text x={20} y={40}>Extra</text></frame>;
}`,
  );
  // Give the page a slot in the persisted order, so the delete must prune it.
  save(
    META,
    read(META).replace(
      /order:\s*\[[^\]]*\]/,
      'order: [\n    "welcome",\n    "canvas",\n    "nested",\n    "e2e-extra",\n  ]',
    ),
  );
  await openEditor(page);
  await expect.poll(async () => (await tldrawPageNames(page)).includes("e2e-extra"), { timeout: 15_000 }).toBe(true);
  expect(readMetaOrder(META)).toContain("e2e-extra");
  await deletePageFromMenu(page, "e2e-extra");
  await expect.poll(() => !existsSync(EXTRA_PAGE), { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => !(await tldrawPageNames(page)).includes("e2e-extra")).toBe(true);
  await expect.poll(() => readMetaOrder(META).includes("e2e-extra"), { timeout: 15_000 }).toBe(false);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-07-menu-delete.png") });
});

test("filesystem: renaming a page file or folder updates tldraw page live", async ({ page }) => {
  const tmp = path.join(PAGES_DIR, "fs-rename.tsx");
  rmSync(tmp, { force: true });
  writeFileSync(
    tmp,
    `/** @solidraw-page-id solidraw-e2e000000000088 */
export default function FsRename() {
  return <frame name="fs-rename" w={400} h={280}><text x={24} y={40}>FS rename</text></frame>;
}`,
  );
  await openEditor(page);
  await expect.poll(async () => (await tldrawPageNames(page)).includes("fs-rename"), { timeout: 15_000 }).toBe(true);
  const idBefore = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getPages().find((p: { name: string }) => p.name === "fs-rename")?.id;
  });
  renameSync(tmp, path.join(PAGES_DIR, "fs-renamed.tsx"));
  await expect.poll(async () => (await tldrawPageNames(page)).includes("fs-renamed"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => tldrawPageIdByName(page, "fs-renamed"), { timeout: 20_000 }).toBe(idBefore);
  rmSync(path.join(PAGES_DIR, "fs-renamed.tsx"), { force: true });

  // A folder page (nested/index.tsx) follows the same watcher path.
  const newDir = path.join(PAGES_DIR, "nested-renamed");
  rmSync(newDir, { recursive: true, force: true });
  await expect.poll(async () => (await tldrawPageNames(page)).includes("nested"), { timeout: 20_000 }).toBe(true);
  const folderIdBefore = await tldrawPageIdByName(page, "nested");
  renameSync(NESTED_DIR, newDir);
  await expect.poll(async () => (await tldrawPageNames(page)).includes("nested-renamed"), { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => tldrawPageIdByName(page, "nested-renamed"), { timeout: 20_000 }).toBe(folderIdBefore);
  renameSync(newDir, NESTED_DIR);
});

test('page declared as "Page 1" keeps its name on first load', async ({ page }) => {
  const abs = path.join(PAGES_DIR, "e2e-page-one.tsx");
  rmSync(abs, { force: true });
  const source = `/** @solidraw-page-id solidraw-e2e000000000066 */
export const name = "Page 1";

export default function PageOne() {
  return <frame name="Page 1" w={400} h={280}><text x={24} y={40}>Page one</text></frame>;
}
`;
  writeFileSync(abs, source);
  try {
    await openEditor(page);
    await expect.poll(async () => (await tldrawPageNames(page)).includes("Page 1"), { timeout: 15_000 }).toBe(true);
    expect(await tldrawPageNames(page)).not.toContain("Page 2");
    expect(read(abs)).toBe(source);
  } finally {
    rmSync(abs, { force: true });
  }
});

test("filesystem: delete page file removes tldraw page live", async ({ page }) => {
  await openEditor(page);
  writeFileSync(
    EXTRA_PAGE,
    `/** @solidraw-page-id solidraw-e2e000000000077 */
export default function Extra() {
  return <frame name="Extra" w={400} h={300}><text x={20} y={40}>Extra</text></frame>;
}`,
  );
  await expect.poll(async () => (await tldrawPageNames(page)).includes("e2e-extra"), { timeout: 30_000 }).toBe(true);
  rmSync(EXTRA_PAGE);
  // The watcher's unlink event can lag under load; match the sibling fs tests.
  await expect.poll(async () => !(await tldrawPageNames(page)).includes("e2e-extra"), { timeout: 30_000 }).toBe(true);
});

test("HMR on canvas page does not disturb welcome page shapes", async ({ page }) => {
  await openEditor(page, { pageName: "Welcome Board" });
  const welcomeBefore = ids(await shapes(page));
  await selectPageFromMenu(page, "canvas");
  save(APP, read(APP).replace('color="blue"', 'color="red"'));
  await page.waitForTimeout(1200);
  await selectPageFromMenu(page, "Welcome Board");
  const welcomeAfter = ids(await shapes(page));
  expect(welcomeAfter).toEqual(welcomeBefore);
});

test("nested folder page renders shared component", async ({ page }) => {
  await openEditor(page, { pageName: "nested" });
  const all = await shapes(page);
  expect(Object.keys(all)).toEqual(expect.arrayContaining(["pages/nested/index.tsx#0", "components/Badge.tsx#0"]));
});

test("page menu reorder writes pages/_meta.ts and reload keeps order", async ({ page }) => {
  await openEditor(page);
  expect(readMetaOrder(META)).toEqual(["welcome", "canvas", "nested", "diagrams", "events"]);
  await movePageDownInMenu(page, "Welcome Board");
  await expect.poll(() => readMetaOrder(META), { timeout: 15_000 }).toEqual(["canvas", "welcome", "nested", "diagrams", "events"]);
  expect(await tldrawPageNames(page)).toEqual(["canvas", "Welcome Board", "nested", "Diagrams", "Events"]);
  await reloadEditor(page);
  expect(await tldrawPageNames(page)).toEqual(["canvas", "Welcome Board", "nested", "Diagrams", "Events"]);
  await page.screenshot({ path: path.join(ARTIFACTS, "pages-08-meta-reorder-reload.png") });
});

test("editing pages/_meta.ts reorders tabs live", async ({ page }) => {
  await openEditor(page);
  save(META, read(META).replace('"welcome", "canvas", "nested"', '"nested", "canvas", "welcome"'));
  await expect.poll(async () => (await tldrawPageNames(page))[0], { timeout: 15_000 }).toBe("nested");
});
