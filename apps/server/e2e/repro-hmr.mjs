import { chromium } from "playwright";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";

const repo = "/workspace";
const appTsx = join(repo, "examples/basic/src/App.tsx");
const previewUrl = process.env.PREVIEW_URL ?? "http://127.0.0.1:5174/preview.html";

const original = await readFile(appTsx, "utf8");

function rectX(editor) {
  const shapes = editor.getCurrentPageShapes();
  const rect = shapes.find((s) => s.meta?.solidrawTag === "rect");
  return rect ? { x: rect.x, id: rect.id } : null;
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const logs = [];
page.on("console", (msg) => logs.push(msg.text()));

await page.goto(previewUrl, { waitUntil: "networkidle", timeout: 60000 });
await page.waitForFunction(() => window.__solidrawEditor, undefined, { timeout: 60000 });

const before = await page.evaluate(() => {
  const ed = window.__solidrawEditor;
  const shapes = ed.getCurrentPageShapes();
  const rect = shapes.find((s) => s.meta?.solidrawTag === "rect");
  return rect ? rect.x : null;
});
console.log("before x:", before);

const bumped = original.replace(/x=\{84\.91\}/, "x={199.99}").replace(/x=\{84\}/, "x={199.99}");
if (bumped === original) {
  throw new Error("Could not find x prop to patch in App.tsx");
}
await writeFile(appTsx, bumped);

await page.waitForTimeout(3000);

const after = await page.evaluate(() => {
  const ed = window.__solidrawEditor;
  const shapes = ed.getCurrentPageShapes();
  const rect = shapes.find((s) => s.meta?.solidrawTag === "rect");
  return rect ? rect.x : null;
});
console.log("after x:", after);
console.log("vite logs:", logs.filter((l) => l.includes("vite") || l.includes("solidraw")).slice(-15));

await writeFile(appTsx, original);
await browser.close();

if (after === before) {
  console.error("FAIL: canvas did not update");
  process.exit(1);
}
console.log("OK: canvas updated");
