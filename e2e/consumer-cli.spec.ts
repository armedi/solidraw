import { expect, test, type Page } from "@playwright/test";
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  dragOnCanvas,
  expectEditorSyncIdle,
  expectNoUnmanagedShapes,
  metrics,
  openPageMenu,
  selectPageFromMenu,
  shapes,
} from "./helpers.ts";

// The shared Playwright dev server owns this port (playwright.config.ts). The
// consumer CLI must never claim it: freePort() would SIGTERM the shared server
// and every later spec would fail to connect.
const SHARED_PORT = Number(process.env.SOLIDRAW_E2E_PORT ?? 5173);
// A distinct port for the consumer CLI, picked so it cannot equal the shared one.
const PORT = SHARED_PORT === 5199 ? 5198 : 5199;
const REPO = process.cwd();

let project = "";
let packDir = "";
let child: ChildProcess | null = null;
let log = "";

function freePort(port: number) {
  try {
    const pids = execSync(`lsof -ti:${port} -sTCP:LISTEN 2>/dev/null`, { encoding: "utf8" }).trim();
    if (!pids) return;
    for (const pid of pids.split(/\s+/)) {
      try {
        process.kill(Number(pid), "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* port free */
  }
}

function topLevelModules(dir: string): string[] {
  const nm = path.join(dir, "node_modules");
  return readdirSync(nm).filter((name) => name !== ".bin").sort();
}

/** Directory names equal to `vite` anywhere under node_modules (the package, not a cache folder). */
function vitePackageDirs(dir: string): string[] {
  const hits: string[] = [];
  const stack = [path.join(dir, "node_modules")];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "vite" || entry.name === "vite-plugin-solid" || entry.name === "vite-plugin-solidraw") {
        hits.push(path.join(current, entry.name));
      }
      if (entry.name !== ".bin" && entry.name !== ".vite") stack.push(path.join(current, entry.name));
    }
  }
  return hits;
}

function assertProjectHasNoVite(dir: string, label: string) {
  const listed = topLevelModules(dir);
  console.log(`consumer ${label} node_modules:\n${listed.join("\n")}`);
  expect(listed, label).toContain("solid-js");
  expect(listed, label).not.toContain("vite");
  expect(listed, label).not.toContain("react");
  expect(listed, label).not.toContain("tldraw");
  expect(listed, label).not.toContain("pele");
  expect(vitePackageDirs(dir), label).toEqual([]);
}

async function waitForEditor(page: Page) {
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getPages().length > 0 && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
    },
    { timeout: 60_000 },
  );
}

test.describe("packed CLI consumer", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  test.beforeAll(async () => {
    freePort(PORT);
    packDir = path.join(tmpdir(), `solidraw-pack-${process.pid}`);
    rmSync(packDir, { recursive: true, force: true });
    mkdirSync(packDir, { recursive: true });
    const packed = execSync(`node packages/solidraw/pack.mjs ${JSON.stringify(packDir)}`, {
      cwd: REPO,
      encoding: "utf8",
    });
    const tgzLine = packed.split("\n").find((line) => line.startsWith("SOLIDRAW_TGZ="));
    if (!tgzLine) throw new Error(`pack did not print SOLIDRAW_TGZ\n${packed}`);
    const tgz = tgzLine.slice("SOLIDRAW_TGZ=".length).trim();

    project = path.join(tmpdir(), `solidraw-consumer-${process.pid}`);
    rmSync(project, { recursive: true, force: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      path.join(project, "package.json"),
      JSON.stringify({ name: "solidraw-consumer", private: true, type: "module", dependencies: { "solid-js": "1.9.9" } }, null, 2) + "\n",
    );
    execSync("npm install --no-fund --no-audit", { cwd: project, stdio: "inherit" });
    assertProjectHasNoVite(project, "after npm install");

    mkdirSync(path.join(project, "pages"), { recursive: true });
    mkdirSync(path.join(project, "components"), { recursive: true });
    writeFileSync(
      path.join(project, "components/Badge.tsx"),
      `import { createSignal, onMount } from "solid-js";

export default function Badge() {
  const [n, setN] = createSignal(1);
  onMount(() => setN(2));
  return <text x={40} y={120} text={String(n())} />;
}
`,
    );
    writeFileSync(
      path.join(project, "pages/index.tsx"),
      `import Badge from "../components/Badge";

export const name = "Home";

export default function Home() {
  return (
    <frame name="Home" w={640} h={420}>
      <text x={48} y={48} text="Hello" />
      <Badge />
    </frame>
  );
}
`,
    );
    writeFileSync(
      path.join(project, "pages/about.tsx"),
      `export const name = "About";

export default function About() {
  return (
    <frame name="About" w={420} h={280}>
      <text x={32} y={40} text="About this project" />
      <mermaid x={32} y={100} code={"flowchart LR\\n A[Local Pele] --> B[Only Solid]"} />
    </frame>
  );
}
`,
    );

    child = spawn(
      "npx",
      ["--yes", "--package", tgz, "solidraw", ".", "--port", String(PORT), "--host", "127.0.0.1"],
      {
        cwd: project,
        detached: true,
        env: { ...process.env, npm_config_update_notifier: "false", BROWSER: "none" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.on("data", (buf) => {
      log += buf.toString();
    });
    child.stderr?.on("data", (buf) => {
      log += buf.toString();
    });
    let readySettled = false;
    const exit = new Promise<never>((_, reject) => {
      child?.once("exit", (code) => {
        if (!readySettled) reject(new Error(`solidraw exited ${code}\n${log}`));
      });
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`solidraw did not print a URL\n${log}`)), 180_000);
      const check = () => {
        // Vite colours its URL, and the CLI's dependency path can arrive in a
        // separate stdout chunk. Both announcements are part of readiness here.
        const plainLog = stripVTControlCharacters(log);
        if (new RegExp(`Local:\\s+http://(localhost|127\\.0\\.0\\.1):${PORT}/`).test(plainLog) && plainLog.includes("solid-js")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child?.stdout?.on("data", check);
      child?.stderr?.on("data", check);
      check();
    });
    await Promise.race([ready, exit]);
    readySettled = true;
    assertProjectHasNoVite(project, "after CLI start");
    const solidLine = log.split("\n").find((line) => line.includes("solid-js"));
    expect(solidLine, log).toBeTruthy();
    expect(solidLine).toContain(path.join(project, "node_modules", "solid-js"));
    console.log(solidLine);
  });

  test.afterAll(async () => {
    if (child?.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      }
    }
    freePort(PORT);
    rmSync(project, { recursive: true, force: true });
    rmSync(packDir, { recursive: true, force: true });
  });

  test("canvas, page menu, draw writeback, and in-place hot update", async ({ page }) => {
    const solidUrls: string[] = [];
    page.on("response", (res) => {
      const url = res.url();
      if (url.includes("solid-js") || url.includes("solid_js")) solidUrls.push(url);
    });

    await page.goto(`http://127.0.0.1:${PORT}/`);
    await expect(page.getByTestId("canvas")).toBeVisible({ timeout: 60_000 });
    await waitForEditor(page);

    await openPageMenu(page);
    await expect(page.getByTestId("page-menu.item").getByText("Home", { exact: true })).toBeVisible();
    await expect(page.getByTestId("page-menu.item").getByText("About", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await selectPageFromMenu(page, "About");
    await page.evaluate(() => { (window as any).__solidrawEditor.zoomToFit({ animation: { duration: 0 } }); });
    const picture = page.locator('.solidraw-mermaid-picture[data-mermaid-status="ready"]');
    await expect(picture).toBeVisible({ timeout: 30_000 });
    await expect(picture.locator("svg")).toBeVisible();
    await expect(picture).toContainText("Local Pele");

    await selectPageFromMenu(page, "Home");
    const indexFile = path.join(project, "pages/index.tsx");
    expect(readFileSync(indexFile, "utf8")).not.toMatch(/<rect[\s>]/);

    await expect
      .poll(async () => (await shapes(page))["components/Badge.tsx#0"]?.text, { timeout: 20_000 })
      .toBe("2");

    const hello = await shapes(page);
    const helloKey = Object.keys(hello).find((key) => hello[key]?.text === "Hello");
    expect(helloKey).toBeTruthy();
    const helloId = hello[helloKey!]!.id;

    await page.getByTestId("tools.rectangle").click();
    const draw = await page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      const a = ed.pageToScreen({ x: 280, y: 180 });
      const b = ed.pageToScreen({ x: 420, y: 300 });
      return { ax: a.x, ay: a.y, bx: b.x, by: b.y };
    });
    await dragOnCanvas(page, { x: draw.ax, y: draw.ay }, { x: draw.bx, y: draw.by });
    await expect.poll(() => readFileSync(indexFile, "utf8"), { timeout: 20_000 }).toMatch(/<rect[\s>]/);
    await expect.poll(async () => (await shapes(page))[helloKey!]?.id, { timeout: 20_000 }).toBe(helloId);
    await expectEditorSyncIdle(page, { timeout: 60_000, ms: 600 });
    await expectNoUnmanagedShapes(page);

    const beforeEvents = (await metrics(page)).sceneChangeEvents;
    const original = readFileSync(indexFile, "utf8");
    const next = original.replace('text="Hello"', 'text="Hello disk"');
    expect(next).not.toBe(original);
    writeFileSync(indexFile, next);
    await expect
      .poll(async () => {
        const disk = readFileSync(indexFile, "utf8").includes('text="Hello disk"') ? "kept" : "reverted";
        const text = (await shapes(page))[helloKey!]?.text ?? "";
        const events = (await metrics(page)).sceneChangeEvents - beforeEvents;
        return `${text}/${disk}/events=${events}`;
      }, { timeout: 20_000 })
      .toMatch(/^Hello disk\/kept\/events=[1-9]\d*$/);
    expect((await shapes(page))[helloKey!]?.id).toBe(helloId);

    expect(solidUrls.length).toBeGreaterThan(0);
    for (const url of solidUrls) {
      const decoded = decodeURIComponent(url);
      expect(decoded).not.toContain("/.npm/_npx/");
      expect(decoded).not.toContain("vite-plugin-solidraw");
      if (decoded.includes("/@fs/")) expect(decoded).toContain(project);
    }
    console.log("consumer solid-js urls:\n" + solidUrls.join("\n"));
  });
});
