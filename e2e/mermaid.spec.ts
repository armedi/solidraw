import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  ARTIFACTS,
  center,
  dragOnCanvas,
  expectParses,
  openEditor,
  read,
  save,
  selectPageFromMenu,
} from "./helpers.ts";

registerExampleIsolation();

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const rootKey = (index: number) => `pages/diagrams.tsx#${index}`;

type Part = {
  key: string;
  id: string;
  type: string;
  geo?: string;
  text: string;
  dash?: string;
  arrowheadEnd?: string;
};

type Binding = { from: string; terminal: string; toKey: string; toText: string };

async function readCanvas(page: Page): Promise<{ parts: Part[]; bindings: Binding[] }> {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const textOf = (s: any) => {
      if (!s) return "";
      if (typeof s.props?.text === "string" && s.props.text) return s.props.text;
      if (typeof s.props?.name === "string" && s.props.name) return s.props.name;
      const rt = s.props?.richText;
      if (!rt?.content) return "";
      return rt.content
        .flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? ""))
        .join("");
    };
    const parts: Part[] = [];
    for (const s of ed.getCurrentPageShapes()) {
      const key = s.meta?.solidrawKey;
      if (typeof key !== "string" || !key.startsWith("pages/diagrams.tsx#")) continue;
      parts.push({
        key,
        id: s.id,
        type: s.type,
        geo: s.props?.geo,
        text: textOf(s),
        dash: s.props?.dash,
        arrowheadEnd: s.props?.arrowheadEnd,
      });
    }
    const bindings: Binding[] = [];
    for (const s of ed.getCurrentPageShapes()) {
      if (s.type !== "arrow" || s.meta?.solidrawMermaidPart !== true) continue;
      for (const b of ed.getBindingsFromShape(s.id, "arrow")) {
        const to = ed.getShape(b.toId);
        bindings.push({
          from: String(s.meta.solidrawKey),
          terminal: b.props.terminal,
          toKey: String(to?.meta?.solidrawKey ?? ""),
          toText: textOf(to),
        });
      }
    }
    return { parts, bindings };
  });
}

function owned(parts: Part[], index: number) {
  const key = rootKey(index);
  return parts.filter((p) => p.key === key || p.key.startsWith(`${key}.`));
}

function hasText(parts: Part[], needle: string) {
  return parts.some((p) => p.text.replace(/\s+/g, " ").includes(needle));
}

function arrowBetween(parts: Part[], bindings: Binding[], from: string, to: string) {
  const mine = new Set(parts.map((p) => p.key));
  return bindings.some((b) => {
    if (!mine.has(b.from) || b.terminal !== "end") return false;
    if (!b.toText.includes(to)) return false;
    const start = bindings.find((s) => s.from === b.from && s.terminal === "start");
    return !!start && start.toText.includes(from);
  });
}

async function waitForDiagrams(page: Page) {
  await expect
    .poll(async () => {
      const { parts } = await readCanvas(page);
      return hasText(owned(parts, 0), "Start") && hasText(owned(parts, 30), "Remove me") && hasText(owned(parts, 28), "Investigate");
    }, { timeout: 90_000 })
    .toBe(true);
}

async function shoot(page: Page, index: number, name: string) {
  const key = rootKey(index);
  await page.evaluate((root) => {
    const ed = (window as any).__solidrawEditor;
    const shapes = ed.getCurrentPageShapes().filter((s: any) => {
      const k = String(s.meta?.solidrawKey ?? "");
      return k === root || k.startsWith(`${root}.`);
    });
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of shapes) {
      const b = ed.getShapePageBounds(s.id);
      if (!b) continue;
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.maxX);
      maxY = Math.max(maxY, b.maxY);
    }
    if (!Number.isFinite(minX)) return;
    ed.zoomToBounds({ x: minX, y: minY, w: maxX - minX, h: maxY - minY }, { animation: { duration: 0 }, inset: 48 });
  }, key);
  await page.waitForTimeout(80);
  await page.screenshot({ path: path.join(ARTIFACTS, `mermaid-${name}.png`) });
}

test("mermaid diagrams render as native shapes", async ({ page }) => {
  test.setTimeout(180_000);
  await openEditor(page);
  await selectPageFromMenu(page, "Diagrams");
  await waitForDiagrams(page);
  const { parts, bindings } = await readCanvas(page);
  const parseErrors = parts.filter((p) => /parse error|lexical error|could not render|no diagram type/i.test(p.text));
  expect(parseErrors.map((p) => `${p.key}\n${p.text}`).join("\n---\n"), "mermaid parse errors").toBe("");

  const flow = owned(parts, 0);
  expect(hasText(flow, "Start")).toBe(true);
  expect(hasText(flow, "Decide")).toBe(true);
  expect(hasText(flow, "Done")).toBe(true);
  expect(hasText(flow, "yes")).toBe(true);
  expect(flow.some((p) => p.type === "geo" && p.geo === "diamond" && p.text.includes("Decide"))).toBe(true);
  expect(flow.some((p) => p.type === "geo" && p.geo === "ellipse" && p.text.includes("Done"))).toBe(true);
  expect(flow.some((p) => p.type === "geo" && p.geo === "hexagon")).toBe(true);
  expect(flow.some((p) => p.type === "frame" && p.text.includes("Cluster"))).toBe(true);
  expect(flow.some((p) => p.type === "arrow" && p.dash === "dotted")).toBe(true);
  expect(arrowBetween(flow, bindings, "Start", "Decide") || arrowBetween(flow, bindings, "Decide", "Done")).toBe(true);

  const seq = owned(parts, 1);
  expect(hasText(seq, "User")).toBe(true);
  expect(hasText(seq, "Site")).toBe(true);
  expect(hasText(seq, "Request")).toBe(true);
  expect(arrowBetween(seq, bindings, "User", "Site")).toBe(true);

  const cls = owned(parts, 2);
  expect(hasText(cls, "Animal")).toBe(true);
  expect(hasText(cls, "Dog")).toBe(true);
  const classBound = bindings.filter((b) => cls.some((p) => p.key === b.from));
  const classArrows = cls.filter((p) => p.type === "arrow");
  expect(
    arrowBetween(cls, bindings, "Animal", "Dog") || arrowBetween(cls, bindings, "Dog", "Animal"),
    `parts=${cls.map((p) => p.type + ":" + p.text.slice(0, 24)).join(" | ")} bindings=${JSON.stringify(classBound)}`,
  ).toBe(true);

  const state = owned(parts, 3);
  expect(hasText(state, "Idle")).toBe(true);
  expect(hasText(state, "Work") || hasText(state, "Busy")).toBe(true);
  expect(state.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => state.some((p) => p.key === b.from) && b.toText.includes("Idle"))).toBe(true);

  const er = owned(parts, 4);
  expect(hasText(er, "USER")).toBe(true);
  expect(hasText(er, "ORDER")).toBe(true);
  expect(er.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => er.some((p) => p.key === b.from))).toBe(true);

  expect(hasText(owned(parts, 5), "Coffee")).toBe(true);
  expect(hasText(owned(parts, 6), "Task A")).toBe(true);
  expect(hasText(owned(parts, 7), "Dogs")).toBe(true);
  expect(owned(parts, 7).some((p) => p.type === "draw" || p.type === "geo")).toBe(true);
  expect(hasText(owned(parts, 8), "Item A")).toBe(true);
  expect(hasText(owned(parts, 9), "Requirement") || hasText(owned(parts, 9), "login")).toBe(true);
  expect(owned(parts, 9).some((p) => p.type === "arrow")).toBe(true);
  expect(hasText(owned(parts, 10), "init") || hasText(owned(parts, 10), "main")).toBe(true);
  expect(owned(parts, 10).some((p) => p.type === "geo" && p.geo === "ellipse")).toBe(true);

  const c4 = owned(parts, 11);
  expect(hasText(c4, "User")).toBe(true);
  expect(hasText(c4, "System")).toBe(true);
  expect(c4.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => c4.some((p) => p.key === b.from))).toBe(true);

  const mind = owned(parts, 12);
  expect(hasText(mind, "Idea")).toBe(true);
  expect(hasText(mind, "Branch")).toBe(true);
  expect(mind.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => mind.some((p) => p.key === b.from) && (b.toText.includes("Idea") || b.toText.includes("Branch")))).toBe(true);

  expect(hasText(owned(parts, 13), "Ship") || hasText(owned(parts, 13), "2024")).toBe(true);
  const sankey = owned(parts, 14);
  expect(sankey.some((p) => p.type === "draw")).toBe(true);
  expect(sankey.some((p) => /[ABC]/.test(p.text))).toBe(true);
  expect(hasText(owned(parts, 15), "Sales") || hasText(owned(parts, 15), "jan")).toBe(true);
  expect(owned(parts, 15).some((p) => p.type === "geo")).toBe(true);

  const block = owned(parts, 16);
  expect(hasText(block, "Block C") || hasText(block, "A")).toBe(true);
  expect(block.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => block.some((p) => p.key === b.from))).toBe(true);

  expect(hasText(owned(parts, 17), "Source")).toBe(true);
  const kanban = owned(parts, 18);
  expect(hasText(kanban, "Task A")).toBe(true);
  expect(kanban.some((p) => p.type === "frame" && p.text.includes("Todo"))).toBe(true);

  const arch = owned(parts, 19);
  expect(hasText(arch, "Database")).toBe(true);
  expect(hasText(arch, "Server")).toBe(true);
  expect(arch.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => arch.some((p) => p.key === b.from))).toBe(true);

  expect(hasText(owned(parts, 20), "Speed")).toBe(true);
  expect(hasText(owned(parts, 21), "Alpha")).toBe(true);
  expect(hasText(owned(parts, 22), "Training") || hasText(owned(parts, 22), "Problem")).toBe(true);

  const swim = owned(parts, 23);
  expect(hasText(swim, "Request service") || hasText(swim, "Triage")).toBe(true);
  expect(swim.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => swim.some((p) => p.key === b.from))).toBe(true);

  const venn = owned(parts, 24);
  expect(hasText(venn, "1, 2")).toBe(true);
  expect(hasText(venn, "2, 3")).toBe(true);
  expect(hasText(owned(parts, 25), "Cup") || hasText(owned(parts, 25), "Tea")).toBe(true);
  expect(hasText(owned(parts, 26), "index.ts")).toBe(true);
  expect(hasText(owned(parts, 27), "CartUI") || hasText(owned(parts, 27), "AddItem")).toBe(true);
  expect(hasText(owned(parts, 28), "Investigate")).toBe(true);
  const rail = owned(parts, 29);
  expect(rail.filter((p) => p.type !== "group").length).toBeGreaterThan(0);
  expect(hasText(rail, "expr") || hasText(rail, "term") || rail.some((p) => p.type === "note" || p.type === "geo" || p.type === "text" || p.type === "line")).toBe(true);
  expect(hasText(owned(parts, 30), "Remove me")).toBe(true);

  const names = [
    "flowchart", "sequence", "class", "state", "er", "journey", "gantt", "pie", "quadrant",
    "requirement", "git", "c4", "mindmap", "timeline", "sankey", "xychart", "block", "packet",
    "kanban", "architecture", "radar", "treemap", "ishikawa", "swimlane", "venn", "wardley",
    "treeview", "eventmodeling", "cynefin", "railroad", "delete-me",
  ];
  for (let i = 0; i < names.length; i++) await shoot(page, i, names[i]!);
});

test("editing mermaid source hot-updates shapes in place", async ({ page }) => {
  await openEditor(page);
  await selectPageFromMenu(page, "Diagrams");
  await waitForDiagrams(page);
  const before = await readCanvas(page);
  const decide = owned(before.parts, 0).find((p) => p.text.includes("Decide"));
  const start = owned(before.parts, 0).find((p) => p.text === "Start" || p.text.includes("Start"));
  expect(decide?.id).toBeTruthy();
  expect(start?.id).toBeTruthy();
  save(FILE, read(FILE).replace("A[Start]", "A[Begin]"));
  await expect
    .poll(async () => hasText(owned((await readCanvas(page)).parts, 0), "Begin"), { timeout: 30_000 })
    .toBe(true);
  const after = await readCanvas(page);
  const decideAfter = owned(after.parts, 0).find((p) => p.key === decide!.key);
  const startAfter = owned(after.parts, 0).find((p) => p.key === start!.key);
  expect(decideAfter?.id).toBe(decide!.id);
  expect(startAfter?.id).toBe(start!.id);
  expect(startAfter?.text.includes("Begin")).toBe(true);
  expect(hasText(owned(after.parts, 0), "Decide")).toBe(true);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-hmr-begin.png") });
});

test("moving a mermaid diagram writes x and y back to the tag", async ({ page }) => {
  await openEditor(page);
  await selectPageFromMenu(page, "Diagrams");
  await waitForDiagrams(page);
  const before = read(FILE);
  const start = (await readCanvas(page)).parts.find((p) => p.key.startsWith(`${rootKey(0)}.`) && p.text.includes("Start"));
  expect(start).toBeTruthy();
  const from = await center(page, start!.key);
  await dragOnCanvas(page, from, { x: from.x + 90, y: from.y + 50 });
  await expect.poll(() => read(FILE), { timeout: 20_000 }).not.toBe(before);
  const after = expectParses(FILE);
  expect(after).toContain("<mermaid");
  expect(after).not.toMatch(/<mermaid x=\{40\} y=\{40\}>\{`flowchart LR/);
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-move-writeback.png") });
});

test("deleting a mermaid diagram removes the tag from source", async ({ page }) => {
  await openEditor(page);
  await selectPageFromMenu(page, "Diagrams");
  await waitForDiagrams(page);
  expect(read(FILE)).toContain("DELETE_ME_NODE");
  const target = (await readCanvas(page)).parts.find((p) => p.text.includes("Remove me"));
  expect(target).toBeTruthy();
  await page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((sh: any) => sh.meta?.solidrawKey === key);
    const b = ed.getShapePageBounds(s.id);
    ed.zoomToBounds(b, { animation: { duration: 0 }, inset: 80 });
  }, target!.key);
  const at = await center(page, target!.key);
  await page.mouse.click(at.x, at.y);
  const selected = await page.evaluate(() =>
    (window as any).__solidrawEditor.getSelectedShapes().map((s: any) => ({
      type: s.type,
      tag: s.meta?.solidrawTag,
      key: s.meta?.solidrawKey,
      part: s.meta?.solidrawMermaidPart,
    })),
  );
  expect(selected.some((s: { tag?: string }) => s.tag === "mermaid")).toBe(true);
  await page.keyboard.press("Delete");
  await expect.poll(() => read(FILE).includes("DELETE_ME_NODE"), { timeout: 20_000 }).toBe(false);
  expectParses(FILE);
  expect(read(FILE)).toContain("flowchart LR");
  await page.screenshot({ path: path.join(ARTIFACTS, "mermaid-delete-writeback.png") });
});
