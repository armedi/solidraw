import { chromium } from "npm:playwright@1.52.0";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repo = "/workspace";
const appTsx = join(repo, "examples/basic/src/App.tsx");
const previewUrl = Deno.env.get("PREVIEW_URL") ?? "http://127.0.0.1:5174/preview.html";

const original = await readFile(appTsx, "utf8");

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const logs: string[] = [];
page.on("console", (msg) => logs.push(msg.text()));

await page.goto(previewUrl, { waitUntil: "networkidle", timeout: 60_000 });
await page.waitForFunction(() => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor, {
  timeout: 60_000,
});

const before = await page.evaluate(() => {
  const ed = (window as unknown as { __solidrawEditor: { getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }> } }).__solidrawEditor;
  const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "rect");
  return rect?.x ?? null;
});
console.log("before x:", before);

const bumped = original.replace(/x=\{84\.91\}/, "x={199.99}");
if (bumped === original) throw new Error("Could not patch x in App.tsx");
await writeFile(appTsx, bumped);

await page.waitForTimeout(4000);

const after = await page.evaluate(() => {
  const ed = (window as unknown as { __solidrawEditor: { getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }> } }).__solidrawEditor;
  const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "rect");
  return rect?.x ?? null;
});
console.log("after x:", after);
console.log("logs:", logs.filter((l) => /vite|solidraw|hmr/i.test(l)).slice(-20));

await writeFile(appTsx, original);
await browser.close();

if (after === before) {
  console.error("FAIL: canvas did not update");
  Deno.exit(1);
}
console.log("OK: canvas updated");
