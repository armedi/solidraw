import { chromium, type Browser, type Page } from "npm:playwright@1.52.0";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAst } from "../jsx-locator.ts";
import { sceneEntryPath } from "../scene-entry.ts";
import { scaffoldE2eProject } from "./fixtures/scaffold.ts";

const repoRoot = "/workspace";

const BASIC_LIKE_APP = `/** e2e realistic — mirrors examples/basic */
export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={84.91} y={109.62} w={206.3} h={108.89} r={16} color={"blue"} fill={"semi"} dash={"draw"} />
      <rect data-solidraw-id="e2e-basic-right-rect" x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}
`;

function pickFreePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = listener.addr.port;
  listener.close();
  return port;
}

async function waitForHealth(url: string, timeoutMs = 90_000) {
  const base = url.replace(/\/$/, "");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server not healthy at ${url}`);
}

async function withFullShellApp(
  projectRoot: string,
  fn: (ctx: { page: Page; shellUrl: string }) => Promise<void>,
) {
  const httpPort = String(pickFreePort());
  const proc = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--unstable-detect-cjs", "main.ts", projectRoot],
    cwd: repoRoot,
    stdout: "null",
    stderr: "null",
    env: { ...Deno.env.toObject(), SOLIDRAW_HTTP_PORT: httpPort },
  }).spawn();

  const shellUrl = `http://127.0.0.1:${httpPort}/`;
  let browser: Browser | null = null;
  try {
    await waitForHealth(shellUrl, 120_000);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await fn({ page, shellUrl });
  } finally {
    if (browser) await browser.close();
    try {
      proc.kill("SIGTERM");
      await proc.status;
    } catch {
      /* already dead */
    }
  }
}

function previewFrame(page: Page) {
  const frame = page.frame({ url: /preview\.html/ });
  if (!frame) throw new Error("preview iframe missing");
  return frame;
}

async function waitForPreviewEditor(page: Page) {
  await previewFrame(page).waitForFunction(
    () => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor,
    { timeout: 120_000 },
  );
}

async function rightRectMeta(page: Page) {
  return await previewFrame(page).evaluate((stableId) => {
    const ed = (window as unknown as {
      __solidrawEditor: {
        getCurrentPageShapes: () => Array<{ id: string; x: number; meta?: Record<string, unknown> }>;
      };
    }).__solidrawEditor;
    const shape = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawStableId === stableId);
    return shape
      ? { id: shape.id, x: shape.x, stableId: String(shape.meta?.solidrawStableId ?? "") }
      : null;
  }, RIGHT_RECT_STABLE_ID);
}

const RIGHT_RECT_STABLE_ID = "e2e-basic-right-rect";

async function waitForStableRectX(page: Page, expected: number) {
  await previewFrame(page).waitForFunction(
    ({ x, stableId }) => {
      const ed = (window as unknown as {
        __solidrawEditor: {
          getCurrentPageShapes: () => Array<{ x: number; meta?: Record<string, unknown> }>;
        };
      }).__solidrawEditor;
      const shape = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawStableId === stableId);
      return shape != null && Math.abs(shape.x - x) < 0.05;
    },
    { x: expected, stableId: RIGHT_RECT_STABLE_ID },
    { timeout: 25_000 },
  );
}

/** Same shell→disk→canvas path as releasing a canvas drag (pointer_up flush). */
async function dragStableRectOnCanvas(page: Page, deltaX: number) {
  await previewFrame(page).evaluate(({ stableId, dx }) => {
    const ed = (window as unknown as {
      __solidrawEditor: {
        getCurrentPageShapes: () => Array<{
          x: number;
          y: number;
          props: { w?: number; h?: number };
          meta?: Record<string, unknown>;
        }>;
      };
    }).__solidrawEditor;
    const shape = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawStableId === stableId);
    if (!shape) throw new Error("drag target missing");
    const file = String(shape.meta?.solidrawFile ?? "");
    const line = Number(shape.meta?.solidrawLine ?? 0);
    const column = Number(shape.meta?.solidrawColumn ?? 0);
    const nextX = Math.round((shape.x + dx) * 100) / 100;
    window.parent.postMessage({
      type: "solidraw:patch",
      source: { file, line, column, stableId },
      props: {
        x: nextX,
        y: Math.round(shape.y * 100) / 100,
        w: shape.props.w,
        h: shape.props.h,
      },
    }, "*");
  }, { stableId: RIGHT_RECT_STABLE_ID, dx: deltaX });
}

async function readPreviewMetrics(page: Page) {
  return await previewFrame(page).evaluate(() => {
    const sync = (window as unknown as { __solidrawSyncMetrics?: () => Record<string, number> })
      .__solidrawSyncMetrics?.() ?? {};
    const recon = (window as unknown as { __solidrawLastReconcile?: () => Record<string, number> | null })
      .__solidrawLastReconcile?.() ?? null;
    return { sync, recon };
  });
}

function assertParses(source: string, label: string) {
  const p = parseAst(source);
  if (p.error) throw new Error(`${label} parse failed: ${p.error}`);
}

async function readSaveStatus(page: Page) {
  return await page.locator(".save-status").textContent();
}

Deno.test({
  name: "e2e: realistic keyboard edits on examples/basic App.tsx (no reload, stable ids)",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
  timeout: 180_000,
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-realistic-"));
  const appPath = sceneEntryPath(projectRoot);
  try {
    await scaffoldE2eProject(projectRoot);
    await writeFile(appPath, BASIC_LIKE_APP);

    await withFullShellApp(projectRoot, async ({ page, shellUrl }) => {
      await page.setViewportSize({ width: 1400, height: 900 });
      await page.goto(shellUrl, { waitUntil: "networkidle", timeout: 120_000 });
      await page.waitForSelector(".monaco-editor", { timeout: 120_000 });
      await waitForPreviewEditor(page);

      await page.locator("button", { hasText: "App.tsx" }).click();
      await page.locator(".monaco-editor").click();
      await page.waitForTimeout(800);

      await page.evaluate(() => fetch("/api/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "resetDevSyncMetrics", args: [] }),
      }));
      await previewFrame(page).evaluate(() => {
        (window as unknown as { __solidrawResetSyncMetrics?: () => void }).__solidrawResetSyncMetrics?.();
      });

      const baselineMeta = await rightRectMeta(page);
      if (!baselineMeta) throw new Error("no right rect on canvas");

      const xTargets = [361, 362, 363, 364, 365];
      let lastWrittenX = 360;
      for (let i = 0; i < xTargets.length; i++) {
        const target = xTargets[i];
        const prev = lastWrittenX;
        if (i === 2) {
          const midPart = String(target).slice(0, 2);
          const finish = `${String(target).slice(2)}}`;
          const anchor = `${RIGHT_RECT_STABLE_ID}" x={`;
          await page.evaluate(({ f, mid, anchor: a }) => {
            const replace = (window as unknown as {
              __solidrawShellReplaceInEditor?: (s: string, r: string) => void;
            }).__solidrawShellReplaceInEditor;
            replace!(`${a}${f}}`, `${a}${mid}`);
          }, { f: prev, mid: midPart, anchor });
          await page.evaluate(({ a, mid }) => {
            (window as unknown as { __solidrawShellMoveCursorAfter?: (s: string) => void })
              .__solidrawShellMoveCursorAfter?.(`${a}${mid}`);
          }, { a: anchor, mid: midPart });
          await page.locator(".monaco-editor textarea").focus();
          await page.waitForTimeout(100);
          const midStatus = await readSaveStatus(page);
          if (!midStatus?.includes("syntax")) {
            throw new Error(`expected syntax-error mid-typing, got ${midStatus}`);
          }
          await page.keyboard.type(finish, { delay: 35 });
        } else {
          const anchor = `${RIGHT_RECT_STABLE_ID}" x={`;
          await page.evaluate(({ a, from, to }) => {
            const fn = (window as unknown as {
              __solidrawShellReplaceInEditor?: (s: string, r: string) => void;
            }).__solidrawShellReplaceInEditor;
            fn!(`${a}${from}}`, `${a}${to}}`);
          }, { a: anchor, from: prev, to: target });
        }
        await page.waitForTimeout(i === 2 ? 1200 : 950);
        await waitForStableRectX(page, target);
        lastWrittenX = target;

        const disk = await readFile(appPath, "utf8");
        assertParses(disk, "App.tsx");
        if (disk.split("\n").length > BASIC_LIKE_APP.split("\n").length + 40) {
          throw new Error(`App.tsx bloated to ${disk.split("\n").length} lines`);
        }

        const metrics = await readPreviewMetrics(page);
        if ((metrics.sync.fullPageReloadCount ?? 0) > 0) {
          throw new Error(`unexpected full page reload (count=${metrics.sync.fullPageReloadCount})`);
        }
        if (metrics.recon && metrics.recon.deleted > 0) {
          throw new Error(`expected no shape deletes, got ${JSON.stringify(metrics.recon)}`);
        }

        const meta = await rightRectMeta(page);
        if (meta?.id !== baselineMeta.id) {
          throw new Error(`shape id changed ${baselineMeta.id} -> ${meta?.id}`);
        }

        if (i === 2) {
          const beforeDragX = (await rightRectMeta(page))!.x;
          await dragStableRectOnCanvas(page, 8);
          await page.waitForTimeout(1200);
          const afterDragX = (await rightRectMeta(page))!.x;
          if (Math.abs(afterDragX - beforeDragX - 8) > 1) {
            throw new Error(`canvas drag expected ~+8 x, got ${beforeDragX} -> ${afterDragX}`);
          }
          assertParses(await readFile(appPath, "utf8"), "App.tsx after canvas drag");
          if ((await rightRectMeta(page))?.id !== baselineMeta.id) {
            throw new Error("shape id changed after canvas drag");
          }
          lastWrittenX = Math.round(afterDragX);
        }
      }

      // Inspector X field (NumField → postPatch), same path as editing the Position input.
      await previewFrame(page).evaluate(({ stableId, xVal }) => {
        const ed = (window as unknown as {
          __solidrawEditor: {
            getCurrentPageShapes: () => Array<{
              x: number;
              y: number;
              props: { w?: number; h?: number };
              meta?: Record<string, unknown>;
            }>;
          };
        }).__solidrawEditor;
        const shape = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawStableId === stableId);
        if (!shape) throw new Error("inspector target missing");
        window.parent.postMessage({
          type: "solidraw:patch",
          source: {
            file: String(shape.meta?.solidrawFile ?? ""),
            line: Number(shape.meta?.solidrawLine ?? 0),
            column: Number(shape.meta?.solidrawColumn ?? 0),
            stableId,
          },
          props: {
            x: xVal,
            y: Math.round(shape.y * 100) / 100,
            w: shape.props.w,
            h: shape.props.h,
          },
        }, "*");
      }, { stableId: RIGHT_RECT_STABLE_ID, xVal: 372 });
      await page.waitForTimeout(1200);
      await waitForStableRectX(page, 372);

      assertParses(await readFile(appPath, "utf8"), "App.tsx after inspector");
      if ((await rightRectMeta(page))?.id !== baselineMeta.id) {
        throw new Error("shape id changed after inspector edit");
      }

      const status = await readSaveStatus(page);
      if (status?.includes("syntax")) {
        throw new Error(`shell still showing syntax error: ${status}`);
      }

      const logs = await page.evaluate(async () => {
        const res = await fetch("/api/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: "getDevServerLog", args: [] }),
        });
        return (await res.json()).result as string[];
      });
      const refusing = logs.filter((l) => /Refusing Monaco save/i.test(l));
      if (refusing.length > 0) {
        throw new Error(`server log contains Refusing Monaco save: ${refusing.slice(-3).join(" | ")}`);
      }
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
