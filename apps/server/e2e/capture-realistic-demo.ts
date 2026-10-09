import { chromium } from "npm:playwright@1.52.0";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldE2eProject } from "./fixtures/scaffold.ts";
import { sceneEntryPath } from "../scene-entry.ts";

const outDir = "/opt/cursor/artifacts";
const BASIC = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={84.91} y={109.62} w={206.3} h={108.89} r={16} color={"blue"} fill={"semi"} dash={"draw"} />
      <rect data-solidraw-id="e2e-basic-right-rect" x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}`;

function pickFreePort() {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const p = l.addr.port;
  l.close();
  return p;
}

const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-demo-"));
await scaffoldE2eProject(projectRoot);
const appPath = sceneEntryPath(projectRoot);
await writeFile(appPath, BASIC);
const httpPort = String(pickFreePort());
const proc = new Deno.Command(Deno.execPath(), {
  args: ["run", "-A", "--unstable-detect-cjs", "main.ts", projectRoot],
  cwd: "/workspace",
  stdout: "null",
  stderr: "null",
  env: { ...Deno.env.toObject(), SOLIDRAW_HTTP_PORT: httpPort },
}).spawn();
const shellUrl = `http://127.0.0.1:${httpPort}/`;
for (let i = 0; i < 200; i++) {
  try {
    if ((await fetch(`${shellUrl}health`)).ok) break;
  } catch { /* */ }
  await new Promise((r) => setTimeout(r, 300));
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.setViewportSize({ width: 1400, height: 900 });
await page.goto(shellUrl, { waitUntil: "networkidle", timeout: 120_000 });
await page.locator("button", { hasText: "App.tsx" }).click();
await page.waitForTimeout(600);
await page.screenshot({ path: `${outDir}/shell-before-monaco-edit.png`, fullPage: false });

const anchor = `e2e-basic-right-rect" x={`;
await page.evaluate(({ a }) => {
  (window as unknown as { __solidrawShellReplaceInEditor: (x: string, y: string) => void })
    .__solidrawShellReplaceInEditor(`${a}360}`, `${a}36`);
}, { a: anchor });
await page.evaluate(({ a }) => {
  (window as unknown as { __solidrawShellMoveCursorAfter?: (s: string) => void }).__solidrawShellMoveCursorAfter?.(
    `${a}36`,
  );
}, { a: anchor });
await page.locator(".monaco-editor textarea").focus();
await page.screenshot({ path: `${outDir}/shell-syntax-error-indicator.png`, fullPage: false });

await page.keyboard.type("3}", { delay: 40 });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${outDir}/shell-after-autosave-valid.png`, fullPage: false });

await browser.close();
proc.kill("SIGTERM");
await rm(projectRoot, { recursive: true, force: true });
console.log("saved shell demo screenshots to", outDir);
