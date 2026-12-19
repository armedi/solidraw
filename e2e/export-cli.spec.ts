/**
 * Behaviour tests for `solidraw export`, through the real CLI binary.
 *
 * Expected values come from the export contract (selection rules, file
 * naming, stdout/stderr split, image sizes, exit codes, cleanup) and the
 * fixture's own source, never from the implementation under test.
 */
import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  connectionResult,
  createFixtureProject,
  FIXTURE_PROJECT,
  HAS_PROCFS,
  markerPids,
  pidAlive,
  probePng,
  probeSvg,
  removeFixtureProject,
  reserveFreePort,
  runCli,
  spawnCli,
  trackProcess,
  waitFor,
  type CliResult,
  type ExportProcess,
  type ProcessTracking,
  type Rgba,
} from "./export-cli-harness.ts";
import { diffProject, snapshotProject } from "./export-harness.ts";

const PAD = 32;
const HEADER = { w: 400, h: 100 };
const RECT = { w: 200, h: 50 };
const ABOUT = { w: 300, h: 120 };
const EXPORT_ROOT = path.join(tmpdir(), "solidraw-export");

function expectPaths(run: CliResult): string[] {
  expect(run.code, run.stderr).toBe(0);
  expect(run.signal, run.stderr).toBeNull();
  const lines = run.stdout.split("\n");
  expect(lines.pop(), `stdout must end with a newline: ${JSON.stringify(run.stdout)}`).toBe("");
  for (const line of lines) {
    expect(path.isAbsolute(line), `stdout line is not absolute: ${JSON.stringify(line)}`).toBe(true);
    expect(existsSync(line), `stdout line does not exist: ${line}`).toBe(true);
    expect(statSync(line).isFile(), `stdout line is not a file: ${line}`).toBe(true);
  }
  return lines;
}

function expectFailure(run: CliResult): void {
  expect(run.code, run.stderr).toBe(1);
  expect(run.signal, run.stderr).toBeNull();
  expect(run.stdout, "a failing run prints no result paths").toBe("");
}

function basenames(files: string[]): string[] {
  return files.map((file) => path.basename(file)).sort();
}

function fileNamed(files: string[], name: string): string {
  const found = files.find((file) => path.basename(file) === name);
  if (!found) throw new Error(`missing ${name}; got ${basenames(files).join(", ")}`);
  return found;
}

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Whether `dir` tells `x` and `X` apart. */
function caseSensitive(dir: string): boolean {
  const probe = path.join(dir, ".case-probe");
  writeFileSync(probe, "");
  try {
    return !existsSync(path.join(dir, ".CASE-PROBE"));
  } finally {
    rmSync(probe, { force: true });
  }
}

async function expectNoLeftovers(run: ExportProcess, tracking: ProcessTracking): Promise<void> {
  expect(markerPids(run.marker), "processes carrying the run marker after exit").toEqual([]);
  for (const pid of tracking.pids) {
    expect(pidAlive(pid), `recorded process ${pid} is still alive`).toBe(false);
  }
  for (const port of tracking.ports) {
    expect(await connectionResult(port), `recorded port ${port}`).toBe("ECONNREFUSED");
  }
}

test.describe("solidraw export", () => {
  let project = "";

  test.beforeEach(() => {
    project = createFixtureProject();
  });

  test.afterEach(() => {
    if (project) removeFixtureProject(project);
    project = "";
  });

  test("default run exports the first _meta page to a unique retained temp directory", async ({ page }) => {
    const first = await runCli(["export", project]);
    const firstFiles = expectPaths(first);
    expect(firstFiles).toHaveLength(1);

    // stdout is result-only; progress is on stderr.
    expect(first.stderr.trim().split("\n").some((line) => line.startsWith("solidraw: "))).toBe(true);

    // Project order starts at "home" even though natural order starts at "about".
    expect(path.basename(firstFiles[0]!)).toBe("home.png");
    expect(first.stderr).toContain("page home (pages/home.tsx)");
    expect(first.stderr).not.toContain("about");

    const second = await runCli(["export", project]);
    const secondFiles = expectPaths(second);
    expect(secondFiles).toHaveLength(1);
    expect(path.basename(secondFiles[0]!)).toBe("home.png");

    const dirs = new Set([path.dirname(firstFiles[0]!), path.dirname(secondFiles[0]!)]);
    expect(dirs.size, "each run gets its own output directory").toBe(2);
    for (const file of [firstFiles[0]!, secondFiles[0]!]) {
      const dir = path.dirname(file);
      expect(dir.startsWith(EXPORT_ROOT + path.sep), dir).toBe(true);
      expect(path.basename(dir).startsWith("run-"), dir).toBe(true);
      expect(existsSync(file), `${file} survives the CLI exit`).toBe(true);
    }

    // A full home page is the union of frame + rect + footer, padded by 32.
    const probe = await probePng(page, firstFiles[0]!);
    expect(probe.width).toBe(HEADER.w + 2 * PAD);
    expect(probe.height).toBeGreaterThan(HEADER.h + 2 * PAD);
    expect(probe.gridNonBackground).toBeGreaterThan(0);
  });

  test("export follows project order even after an editor viewed another page", async ({ page }) => {
    const port = await reserveFreePort();
    const editor = spawnCli([
      "open",
      project,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--no-open",
    ]);
    try {
      await waitFor(
        () =>
          stripVTControlCharacters(editor.stdout()).includes(`http://127.0.0.1:${port}/`) ||
          editor.child.exitCode !== null,
        60_000,
        `the editor never started\n${editor.stderr()}`,
      );
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(
        () => {
          const instance = (window as any).__solidrawEditor;
          return instance && instance.getPages().length >= 6;
        },
        undefined,
        { timeout: 60_000 },
      );
      const switched = await page.evaluate(() => {
        const instance = (window as any).__solidrawEditor;
        const target = instance.getPages().find((candidate: { name: string }) => candidate.name === "diagram");
        if (!target) return false;
        instance.setCurrentPage(target.id);
        return true;
      });
      expect(switched).toBe(true);
      await page.waitForFunction(
        () => {
          const instance = (window as any).__solidrawEditor;
          return (
            instance.getCurrentPage().name === "diagram" &&
            instance.getCurrentPageShapes().some((shape: any) => shape.meta?.solidrawKey)
          );
        },
        undefined,
        { timeout: 60_000 },
      );
    } finally {
      editor.child.kill("SIGTERM");
      await editor.exit;
      expect(await connectionResult(port), "the editor's port is released").toBe("ECONNREFUSED");
    }

    // No selectors: the first page in _meta order, not the page the editor left open.
    const result = await runCli(["export", project]);
    const files = expectPaths(result);
    expect(files.map((file) => path.basename(file))).toEqual(["home.png"]);
    expect(result.stderr).not.toContain("diagram");
  });

  test("page selectors resolve slug, display name, and zero-based index", async ({ page }) => {
    const run = await runCli(["export", project, "--page", "home", "--page", "About Us", "--page", "2"]);
    const files = expectPaths(run);
    expect(files.map((file) => path.basename(file))).toEqual(["home.png", "about.png", "diagram.png"]);
    expect(run.stderr).toContain("page about (pages/about.tsx)");
    expect(run.stderr).toContain("page diagram (pages/diagram.tsx)");

    const home = await probePng(page, files[0]!);
    expect(home.width).toBe(HEADER.w + 2 * PAD);

    const about = await probePng(page, files[1]!);
    expect([about.width, about.height], "a lone frame keeps its bounds").toEqual([ABOUT.w, ABOUT.h]);

    const diagram = await probePng(page, files[2]!);
    expect(diagram.width).toBeGreaterThan(2 * PAD);
    expect(diagram.height).toBeGreaterThan(2 * PAD);
    expect(diagram.width).toBeLessThan(2000);
    expect(diagram.gridNonBackground).toBeGreaterThan(0);
  });

  test("qualified and wildcard selectors narrow pages and deduplicate selections", async ({ page }) => {
    const qualified = await runCli(["export", project, "--element", "home#footer"]);
    const qualifiedFiles = expectPaths(qualified);
    expect(qualifiedFiles.map((file) => path.basename(file))).toEqual(["home.png"]);
    const footer = await probePng(page, qualifiedFiles[0]!);
    expect(footer.width).toBeLessThan(HEADER.w);
    expect(footer.height).toBeLessThan(HEADER.h);
    expect(footer.width).toBeGreaterThan(2 * PAD);
    expect(footer.gridNonBackground).toBeGreaterThan(0);

    // The wildcard already selects header; repeating it must not add a unit.
    const deduped = await runCli([
      "export",
      project,
      "--element",
      "home#*",
      "--element",
      "home#header",
      "--split",
      "element",
    ]);
    const files = expectPaths(deduped);
    expect(files.map((file) => path.basename(file)), "unit order is inventory order").toEqual([
      "home.header.png",
      "home.element-1.png",
      "home.footer.png",
    ]);

    const rect = await probePng(page, fileNamed(files, "home.element-1.png"));
    expect([rect.width, rect.height], "default padding on a non-frame element").toEqual([
      RECT.w + 2 * PAD,
      RECT.h + 2 * PAD,
    ]);
    const header = await probePng(page, fileNamed(files, "home.header.png"));
    expect([header.width, header.height], "a lone frame ignores padding").toEqual([HEADER.w, HEADER.h]);
  });

  test("selection failures name the page or element and suggest candidates", async () => {
    const missing = await runCli(["export", project, "--element", "home#nope"]);
    expectFailure(missing);
    expect(missing.stderr).toContain("nope");
    for (const id of ["header", "title", "footer"]) {
      expect(missing.stderr, `missing-element suggestion ${id}`).toContain(id);
    }

    const ambiguous = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--page",
      "about",
      "--element",
      "footer",
    ]);
    expectFailure(ambiguous);
    expect(ambiguous.stderr).toContain("home#footer");
    expect(ambiguous.stderr).toContain("about#footer");

    const duplicate = await runCli(["export", project, "--element", "dup#twin"]);
    expectFailure(duplicate);
    expect(duplicate.stderr).toContain("twin");
    expect(duplicate.stderr).toContain("dup");

    const pageMissing = await runCli(["export", project, "--page", "nope"]);
    expectFailure(pageMissing);
    for (const slug of ["home", "about", "diagram", "dup", "empty", "broken"]) {
      expect(pageMissing.stderr, `page-not-found suggestion ${slug}`).toContain(slug);
    }
  });

  test("page vs element narrowing: a narrowed page is the element's size, a full page the page's", async ({ page }) => {
    const both = await runCli(["export", project, "--page", "home", "--page", "about"]);
    const bothFiles = expectPaths(both);
    expect(bothFiles.map((file) => path.basename(file))).toEqual(["home.png", "about.png"]);
    const fullHome = await probePng(page, bothFiles[0]!);
    const fullAbout = await probePng(page, bothFiles[1]!);
    expect(fullHome.width).toBe(HEADER.w + 2 * PAD);
    expect(fullHome.height).toBeGreaterThan(HEADER.h + 2 * PAD);
    expect([fullAbout.width, fullAbout.height]).toEqual([ABOUT.w, ABOUT.h]);

    // --page home --page about --element home#header: home is narrowed, about stays full.
    const narrowed = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--page",
      "about",
      "--element",
      "home#header",
    ]);
    const narrowedFiles = expectPaths(narrowed);
    const narrowedHome = await probePng(page, fileNamed(narrowedFiles, "home.png"));
    const narrowedAbout = await probePng(page, fileNamed(narrowedFiles, "about.png"));
    expect([narrowedHome.width, narrowedHome.height], "narrowed to the header").toEqual([
      HEADER.w,
      HEADER.h,
    ]);
    expect([narrowedAbout.width, narrowedAbout.height], "about is still the full page").toEqual([
      ABOUT.w,
      ABOUT.h,
    ]);

    // Qualified selectors: two narrowed pages, no --page.
    const qualified = await runCli([
      "export",
      project,
      "--element",
      "home#header",
      "--element",
      "about#footer",
    ]);
    const qualifiedFiles = expectPaths(qualified);
    const qualifiedHome = await probePng(page, fileNamed(qualifiedFiles, "home.png"));
    const qualifiedAbout = await probePng(page, fileNamed(qualifiedFiles, "about.png"));
    expect([qualifiedHome.width, qualifiedHome.height]).toEqual([HEADER.w, HEADER.h]);
    expect(qualifiedAbout.width).toBeLessThan(ABOUT.w);
    expect(qualifiedAbout.height).toBeLessThan(ABOUT.h);
    expect(qualifiedAbout.gridNonBackground).toBeGreaterThan(0);

    // Unqualified ids resolve on the --page page and union into one image.
    const union = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--element",
      "header",
      "--element",
      "footer",
    ]);
    const unionFiles = expectPaths(union);
    expect(unionFiles.map((file) => path.basename(file))).toEqual(["home.png"]);
    const unionImage = await probePng(page, unionFiles[0]!);
    expect(unionImage.width).toBe(HEADER.w + 2 * PAD);
    expect(unionImage.height, "header and footer are both in the image").toBeGreaterThan(300);
  });

  test("--split element emits each selected element, including nested selections", async ({ page }) => {
    // --page home --page about --element home#header --split element
    const narrowed = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--page",
      "about",
      "--element",
      "home#header",
      "--split",
      "element",
    ]);
    const narrowedFiles = expectPaths(narrowed);
    expect(narrowedFiles.map((file) => path.basename(file))).toEqual([
      "home.header.png",
      "about.hero.png",
    ]);
    expect(await probePng(page, fileNamed(narrowedFiles, "home.header.png")).then((p) => [p.width, p.height])).toEqual([
      HEADER.w,
      HEADER.h,
    ]);
    expect(
      await probePng(page, fileNamed(narrowedFiles, "about.hero.png")).then((p) => [p.width, p.height]),
    ).toEqual([ABOUT.w, ABOUT.h]);

    // Wildcard plus a qualified element: every top-level of home, plus about's footer.
    const wildcard = await runCli([
      "export",
      project,
      "--element",
      "home#*",
      "--element",
      "about#footer",
      "--split",
      "element",
    ]);
    const wildcardFiles = expectPaths(wildcard);
    expect(wildcardFiles.map((file) => path.basename(file))).toEqual([
      "home.header.png",
      "home.element-1.png",
      "home.footer.png",
      "about.footer.png",
    ]);
    expect(
      await probePng(page, fileNamed(wildcardFiles, "home.element-1.png")).then((p) => [p.width, p.height]),
    ).toEqual([RECT.w + 2 * PAD, RECT.h + 2 * PAD]);

    // --page home --element header --element footer --split element
    const twoElements = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--element",
      "header",
      "--element",
      "footer",
      "--split",
      "element",
    ]);
    const twoFiles = expectPaths(twoElements);
    expect(twoFiles.map((file) => path.basename(file))).toEqual(["home.header.png", "home.footer.png"]);
    expect(
      await probePng(page, fileNamed(twoFiles, "home.header.png")).then((p) => [p.width, p.height]),
    ).toEqual([HEADER.w, HEADER.h]);

    // A nested element selected explicitly is its own unit in element mode ...
    const nested = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--element",
      "home#header",
      "--element",
      "home#title",
      "--split",
      "element",
    ]);
    const nestedFiles = expectPaths(nested);
    expect(nestedFiles.map((file) => path.basename(file))).toEqual(["home.header.png", "home.title.png"]);
    const title = await probePng(page, fileNamed(nestedFiles, "home.title.png"));
    expect(title.width).toBeLessThan(HEADER.w);
    expect(title.height).toBeLessThan(HEADER.h);
    expect(title.gridNonBackground).toBeGreaterThan(0);

    // ... but folds into its selected ancestor in page mode.
    const folded = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--element",
      "home#header",
      "--element",
      "home#title",
    ]);
    const foldedFiles = expectPaths(folded);
    expect(foldedFiles.map((file) => path.basename(file))).toEqual(["home.png"]);
    expect(await probePng(page, foldedFiles[0]!).then((p) => [p.width, p.height])).toEqual([
      HEADER.w,
      HEADER.h,
    ]);
  });

  test("naming: -n for one and many units, collision suffixes, and a relative -o directory", async ({ page }) => {
    const single = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--element",
      "home#header",
      "-n",
      "banner",
    ]);
    const singleFiles = expectPaths(single);
    expect(singleFiles.map((file) => path.basename(file))).toEqual(["banner.png"]);
    expect(await probePng(page, singleFiles[0]!).then((p) => [p.width, p.height])).toEqual([
      HEADER.w,
      HEADER.h,
    ]);

    const many = await runCli(["export", project, "--page", "home", "--page", "about", "-n", "shot"]);
    const manyFiles = expectPaths(many);
    expect(manyFiles.map((file) => path.basename(file))).toEqual(["shot-home.png", "shot-about.png"]);

    // Same output dir, same -n overwrites; existing files are not deleted.
    const again = await runCli([
      "export",
      project,
      "--page",
      "home",
      "--element",
      "home#footer",
      "-n",
      "banner",
      "-o",
      path.dirname(singleFiles[0]!),
    ]);
    expect(expectPaths(again), "an existing result is overwritten in place").toEqual(singleFiles);

    // Contract collision example: slugs a, A, a-2 → a, A-2, a-2-2. Pages `a`
    // and `A` are one file on a case-insensitive filesystem (macOS default).
    if (caseSensitive(project)) {
      writeFileSync(
        path.join(project, "pages/_meta.ts"),
        `import type { PagesMeta } from "solidraw";\n\nexport default {\n  order: ["a", "A", "a-2"],\n} satisfies PagesMeta;\n`,
      );
      for (const [slug, x] of [["a", 0], ["A", 200], ["a-2", 400]] as const) {
        writeFileSync(
          path.join(project, "pages", `${slug}.tsx`),
          `export default function Page() {\n  return <rect x={${x}} y={0} w={100} h={60} />;\n}\n`,
        );
      }
      const collisions = await runCli(["export", project, "--page", "a", "--page", "A", "--page", "a-2"]);
      const collisionFiles = expectPaths(collisions);
      expect(collisionFiles.map((file) => path.basename(file))).toEqual(["a.png", "A-2.png", "a-2-2.png"]);
    }

    // A relative -o resolves against the process cwd and is created recursively.
    const relative = await runCli(
      ["export", ".", "--page", "home", "--element", "home#header", "-o", "exports/nested"],
      { cwd: project },
    );
    const relativeFiles = expectPaths(relative);
    expect(relativeFiles).toEqual([path.join(project, "exports/nested/home.png")]);
  });

  test("SVG output is valid, carries the text, and Mermaid pages export after layout", async ({ page }) => {
    const homeRun = await runCli(["export", project, "--page", "home", "-f", "svg"]);
    const homeSvg = await probeSvg(page, fileNamed(expectPaths(homeRun), "home.svg"), {
      present: ["Home title", "Home footer"],
      absent: ["Loading diagram font"],
    });
    expect(homeSvg.parserError).toBeNull();
    expect(homeSvg.tag).toBe("svg");
    expect(homeSvg.width).toBe(HEADER.w + 2 * PAD);
    expect(homeSvg.height).toBeGreaterThan(HEADER.h + 2 * PAD);
    expect(homeSvg.present["Home title"]).toBe(true);
    expect(homeSvg.present["Home footer"]).toBe(true);

    const diagramRun = await runCli(["export", project, "--page", "diagram", "-f", "svg"]);
    const diagramSvg = await probeSvg(page, fileNamed(expectPaths(diagramRun), "diagram.svg"), {
      present: ["Export start", "Export done"],
      absent: ["Loading diagram font"],
    });
    expect(diagramSvg.parserError).toBeNull();
    expect(diagramSvg.tag).toBe("svg");
    expect(diagramSvg.width).toBeGreaterThan(2 * PAD);
    expect(diagramSvg.height).toBeGreaterThan(2 * PAD);
    expect(diagramSvg.present["Export start"]).toBe(true);
    expect(diagramSvg.present["Export done"]).toBe(true);
    expect(diagramSvg.absent["Loading diagram font"]).toBe(false);
    expect(diagramSvg.textElements).toBeGreaterThanOrEqual(1);

    const diagramPngRun = await runCli(["export", project, "--page", "diagram"]);
    const diagramPng = await probePng(page, fileNamed(expectPaths(diagramPngRun), "diagram.png"));
    expect(diagramPng.gridNonBackground, "the diagram's lines and labels are drawn").toBeGreaterThan(5);
    expect(Math.abs(diagramPng.width - diagramSvg.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(diagramPng.height - diagramSvg.height)).toBeLessThanOrEqual(2);
  });

  test("--dark, --transparent, --scale, and --padding change pixels and dimensions", async ({ page }) => {
    const lightFiles = expectPaths(await runCli(["export", project, "--element", "home#header"]));
    const light = await probePng(page, fileNamed(lightFiles, "home.png"));
    expect([light.width, light.height]).toEqual([HEADER.w, HEADER.h]);
    expect(light.corner[3]).toBe(255);
    expect(luminance(light.corner)).toBeGreaterThan(200);

    const darkFiles = expectPaths(
      await runCli(["export", project, "--element", "home#header", "--dark"]),
    );
    const dark = await probePng(page, fileNamed(darkFiles, "home.png"));
    expect([dark.width, dark.height]).toEqual([HEADER.w, HEADER.h]);
    expect(dark.corner[3]).toBe(255);
    expect(luminance(dark.corner), `dark corner ${JSON.stringify(dark.corner)}`).toBeLessThan(64);

    const clearFiles = expectPaths(
      await runCli(["export", project, "--element", "home#header", "--transparent"]),
    );
    const clear = await probePng(page, fileNamed(clearFiles, "home.png"));
    expect(clear.corner[3], "transparent background corner").toBe(0);
    expect(clear.gridOpaque, "content is still drawn").toBeGreaterThan(0);

    // The non-frame rect is 200x50; --padding 0 keeps exactly its bounds.
    const exact = await runCli([
      "export",
      project,
      "--element",
      "home#*",
      "--split",
      "element",
      "--padding",
      "0",
    ]);
    const exactFiles = expectPaths(exact);
    expect(
      await probePng(page, fileNamed(exactFiles, "home.element-1.png")).then((p) => [p.width, p.height]),
    ).toEqual([RECT.w, RECT.h]);
    expect(
      await probePng(page, fileNamed(exactFiles, "home.header.png")).then((p) => [p.width, p.height]),
    ).toEqual([HEADER.w, HEADER.h]);

    const scaled = await runCli([
      "export",
      project,
      "--element",
      "home#*",
      "--split",
      "element",
      "--padding",
      "0",
      "--scale",
      "2",
    ]);
    const scaledFiles = expectPaths(scaled);
    const scaledRect = await probePng(page, fileNamed(scaledFiles, "home.element-1.png"));
    const scaledHeader = await probePng(page, fileNamed(scaledFiles, "home.header.png"));
    expect([scaledRect.width, scaledRect.height], "exactly double the scale-1 rect").toEqual([
      RECT.w * 2,
      RECT.h * 2,
    ]);
    expect([scaledHeader.width, scaledHeader.height], "exactly double the scale-1 frame").toEqual([
      HEADER.w * 2,
      HEADER.h * 2,
    ]);
  });

  test("empty and broken pages fail by name; failures write nothing and load no unrelated page", async () => {
    const out = path.join(tmpdir(), `solidraw-export-out-${process.pid}-${Date.now()}`);
    mkdirSync(out, { recursive: true });
    try {
      const empty = await runCli(["export", project, "-o", out, "--page", "empty"]);
      expectFailure(empty);
      expect(empty.stderr).toContain("empty");
      expect(readdirSync(out), "an empty page writes no file").toEqual([]);

      const broken = await runCli(["export", project, "-o", out, "--page", "broken"]);
      expectFailure(broken);
      expect(broken.stderr).toContain("broken");
      expect(readdirSync(out), "a broken page writes no file").toEqual([]);

      const usage = await runCli(["export", project, "-f", "svg", "--scale", "2", "--page", "home"]);
      expectFailure(usage);
      expect(usage.stderr).toContain("--scale applies to PNG output only");

      // The failure is discovered only after the second page is inventoried.
      const secondPage = await runCli([
        "export",
        project,
        "-o",
        out,
        "--page",
        "home",
        "--page",
        "dup",
        "--element",
        "twin",
      ]);
      expectFailure(secondPage);
      expect(secondPage.stderr).toContain("page home (pages/home.tsx)");
      expect(secondPage.stderr).toContain("page dup (pages/dup.tsx)");
      expect(readdirSync(out), "no file is written before selection is resolved").toEqual([]);

      // A qualified export never loads the broken page that exists in the project.
      const healthy = await runCli(["export", project, "--element", "home#header"]);
      const healthyFiles = expectPaths(healthy);
      expect(healthyFiles.map((file) => path.basename(file))).toEqual(["home.png"]);
      expect(healthy.stderr).not.toContain("broken");
      const inventoried = healthy.stderr.split("\n").filter((line) => line.includes(" ready ("));
      expect(inventoried, "only the selected page is loaded").toHaveLength(1);
      expect(inventoried[0]).toContain("page home (pages/home.tsx)");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("every run releases its processes and ports and leaves the project untouched", async () => {
    test.skip(!HAS_PROCFS, "process and port tracking needs Linux procfs");
    // This is the one contract test that owns its processes end to end, so it
    // runs the in-process path: a shared daemon outlives any single run.
    const original = snapshotProject(FIXTURE_PROJECT);
    expect(diffProject(original, snapshotProject(project)), "the copy starts identical").toEqual([]);

    // Success: record marker PIDs and the CLI's listening port while it runs.
    const success = spawnCli(["export", project, "--page", "home", "--no-daemon"]);
    const successTrack = trackProcess(success);
    const successExit = await success.exit;
    await successTrack.stop();
    expect(successExit).toEqual({ code: 0, signal: null });
    expect(success.stdout().split("\n").filter(Boolean)).toHaveLength(1);
    expect(successTrack.pids.size, "browser processes inherit the marker").toBeGreaterThanOrEqual(2);
    expect(successTrack.ports.size, "the CLI's server port is observable").toBeGreaterThanOrEqual(1);
    await expectNoLeftovers(success, successTrack);

    // The broken-page failure also exits through the one lifecycle owner.
    const broken = spawnCli(["export", project, "--page", "broken"], {
      env: { SOLIDRAW_EXPORT_DAEMON: "0" },
    });
    const brokenTrack = trackProcess(broken);
    const brokenExit = await broken.exit;
    await brokenTrack.stop();
    expect(brokenExit).toEqual({ code: 1, signal: null });
    expect(broken.stdout()).toBe("");
    expect(brokenTrack.pids.size).toBeGreaterThanOrEqual(1);
    expect(brokenTrack.ports.size).toBeGreaterThanOrEqual(1);
    await expectNoLeftovers(broken, brokenTrack);

    // SIGINT during startup (observable once the server is listening).
    const sigint = spawnCli(["export", project, "--page", "home", "--no-daemon"]);
    const sigintTrack = trackProcess(sigint);
    await waitFor(
      () => sigintTrack.ports.size > 0 || sigint.child.exitCode !== null,
      60_000,
      `CLI never reached its startup listener\n${sigint.stderr()}`,
    );
    sigint.child.kill("SIGINT");
    const sigintExit = await sigint.exit;
    await sigintTrack.stop();
    expect(sigintExit).toEqual({ code: 130, signal: null });
    expect(sigint.stdout()).toBe("");
    await expectNoLeftovers(sigint, sigintTrack);

    // SIGTERM while the second page is rendering (before any file is written).
    const sigterm = spawnCli(["export", project, "--page", "home", "--page", "diagram"], {
      env: { SOLIDRAW_EXPORT_DAEMON: "0" },
    });
    const sigtermTrack = trackProcess(sigterm);
    await waitFor(
      () => sigterm.stderr().includes("page home (pages/home.tsx) ready") || sigterm.child.exitCode !== null,
      90_000,
      `CLI never reached the render phase\n${sigterm.stderr()}`,
    );
    sigterm.child.kill("SIGTERM");
    const sigtermExit = await sigterm.exit;
    await sigtermTrack.stop();
    expect(sigtermExit).toEqual({ code: 143, signal: null });
    expect(sigterm.stdout()).toBe("");
    await expectNoLeftovers(sigterm, sigtermTrack);

    expect(new Set([success.marker, broken.marker, sigint.marker, sigterm.marker]).size).toBe(4);

    // Byte-identical to the fixture: export never rewrites the project.
    expect(diffProject(original, snapshotProject(project)), "export modified the project").toEqual([]);
  });
});
