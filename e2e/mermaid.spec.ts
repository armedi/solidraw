import { expect, test, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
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
const require = createRequire(path.resolve("packages/vite-plugin-solidraw/package.json"));
const MERMAID_JS = require.resolve("mermaid/dist/mermaid.min.js");
const COMPARE = path.join(ARTIFACTS, "mermaid-compare");

type Part = {
  key: string;
  id: string;
  type: string;
  geo?: string;
  text: string;
  dash?: string;
  kind?: string;
  arrowheadStart?: string;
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
        kind: s.props?.kind,
        arrowheadStart: s.props?.arrowheadStart,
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
  test.setTimeout(300_000);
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
  expect(hasText(seq, "Response")).toBe(true);
  expect(hasText(seq, "saved")).toBe(true);
  expect(arrowBetween(seq, bindings, "User", "Site")).toBe(true);
  expect(arrowBetween(seq, bindings, "Site", "User")).toBe(true);
  expect(seq.filter((p) => p.type === "arrow")).toHaveLength(2);

  const cls = owned(parts, 2);
  expect(hasText(cls, "Animal")).toBe(true);
  expect(hasText(cls, "+String name")).toBe(true);
  expect(hasText(cls, "+eat()")).toBe(true);
  expect(hasText(cls, "+bark()")).toBe(true);
  const classArrows = cls.filter((p) => p.type === "arrow");
  expect(classArrows).toHaveLength(1);
  expect(arrowBetween(cls, bindings, "Animal", "Dog") || arrowBetween(cls, bindings, "Dog", "Animal")).toBe(true);
  const classHeads = [classArrows[0]?.arrowheadStart, classArrows[0]?.arrowheadEnd].filter((h) => h && h !== "none");
  expect(classHeads).toHaveLength(1);

  const state = owned(parts, 3);
  expect(hasText(state, "Idle")).toBe(true);
  expect(hasText(state, "Busy")).toBe(true);
  expect(hasText(state, "Work")).toBe(true);
  expect(hasText(state, "start")).toBe(true);
  expect(hasText(state, "done")).toBe(true);
  expect(state.some((p) => p.type === "arrow")).toBe(true);
  expect(bindings.some((b) => state.some((p) => p.key === b.from) && b.toText.includes("Idle"))).toBe(true);

  const er = owned(parts, 4);
  expect(hasText(er, "USER")).toBe(true);
  expect(hasText(er, "string name")).toBe(true);
  expect(hasText(er, "ORDER")).toBe(true);
  expect(hasText(er, "string status")).toBe(true);
  expect(arrowBetween(er, bindings, "USER", "ORDER") || arrowBetween(er, bindings, "ORDER", "USER")).toBe(true);
  expect(arrowBetween(er, bindings, "ORDER", "ITEM") || arrowBetween(er, bindings, "ITEM", "ORDER")).toBe(true);
  const erArrows = er.filter((p) => p.type === "arrow");
  expect(erArrows.length).toBe(2);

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

  const violations = await diagramQuality(page);
  expect(violations, violations.join("\n")).toEqual([]);

  const names = [
    "flowchart", "sequence", "class", "state", "er", "journey", "gantt", "pie", "quadrant",
    "requirement", "git", "c4", "mindmap", "timeline", "sankey", "xychart", "block", "packet",
    "kanban", "architecture", "radar", "treemap", "ishikawa", "swimlane", "venn", "wardley",
    "treeview", "eventmodeling", "cynefin", "railroad", "delete-me",
  ];
  for (let i = 0; i < names.length; i++) await shoot(page, i, names[i]!);
  await saveSideBySides(page, names, read(FILE));
});

async function diagramQuality(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const fonts = (document as Document & { fonts?: { ready: Promise<unknown> } }).fonts;
    if (fonts?.ready) await fonts.ready;
    const ed = (window as any).__solidrawEditor;
    const textOf = (s: any) => {
      if (!s) return "";
      if (typeof s.props?.text === "string" && s.props.text) return s.props.text;
      if (typeof s.props?.name === "string" && s.props.name) return s.props.name;
      const rt = s.props?.richText;
      if (!rt?.content) return "";
      return rt.content.map((b: any) => (b.content ?? []).map((c: any) => c.text ?? "").join("")).join("\n");
    };
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return ["no canvas"];
    ctx.font = "18px tldraw_sans, sans-serif";
    const shapes = ed.getCurrentPageShapes().filter((s: any) => String(s.meta?.solidrawKey ?? "").startsWith("pages/diagrams.tsx#"));
    const violations: string[] = [];
    for (const s of shapes) {
      if (s.type !== "geo" && s.type !== "note") continue;
      const text = textOf(s);
      if (!text) continue;
      const inner = Number(s.props.w) - 32;
      for (const line of String(text).split("\n")) {
        for (const word of line.split(/\s+/)) {
          if (!word) continue;
          const w = ctx.measureText(word).width;
          if (w > inner + 1) violations.push(`wrap ${s.meta.solidrawKey} "${word}" needs ${w.toFixed(0)}px in ${inner.toFixed(0)}px`);
        }
      }
    }
    const nodes = shapes.filter((s: any) => s.type === "geo" && s.meta?.solidrawMermaidRole === "node");
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (nodes[i].parentId !== nodes[j].parentId) continue;
        const A = ed.getShapePageBounds(nodes[i].id);
        const B = ed.getShapePageBounds(nodes[j].id);
        if (!A || !B) continue;
        const ox = Math.min(A.maxX, B.maxX) - Math.max(A.x, B.x);
        const oy = Math.min(A.maxY, B.maxY) - Math.max(A.y, B.y);
        if (ox > 2 && oy > 2) {
          violations.push(`overlap ${nodes[i].meta.solidrawKey} × ${nodes[j].meta.solidrawKey} (${ox.toFixed(0)}×${oy.toFixed(0)})`);
        }
      }
    }
    for (const s of shapes) {
      if (s.type !== "geo" || !String(textOf(s)).includes("\n")) continue;
      if (s.props?.color === "white") violations.push(`border ${s.meta.solidrawKey} has no visible stroke`);
      const dividers = Number(s.meta?.solidrawMermaidDividers ?? 0);
      if (!dividers) continue;
      const b = ed.getShapePageBounds(s.id);
      if (!b) continue;
      const ruled = shapes.some((line: any) => {
        if (line.type !== "line") return false;
        const lb = ed.getShapePageBounds(line.id);
        if (!lb) return false;
        const midY = (lb.y + lb.maxY) / 2;
        const spans = lb.w > b.w * 0.55;
        const inside = midY > b.y + 4 && midY < b.maxY - 4;
        const aligned = Math.abs((lb.x + lb.maxX) / 2 - (b.x + b.maxX) / 2) < b.w * 0.35;
        return spans && inside && aligned;
      });
      if (!ruled) violations.push(`divider ${s.meta.solidrawKey}`);
    }
    for (const s of shapes) {
      if (s.type !== "arrow") continue;
      if (s.props?.kind === "elbow") violations.push(`elbow ${s.meta.solidrawKey}`);
      if (!s.meta?.solidrawBindStart || !s.meta?.solidrawBindEnd) continue;
      const terms = new Set(ed.getBindingsFromShape(s.id, "arrow").map((b: any) => b.props.terminal));
      if (!terms.has("start") || !terms.has("end")) violations.push(`unbound ${s.meta.solidrawKey}`);
    }
    return violations;
  });
}

function diagramSources(src: string): string[] {
  return [...src.matchAll(/<mermaid\b[^>]*>\{`([\s\S]*?)`\}<\/mermaid>/g)].map((m) => m[1]!);
}

async function saveSideBySides(page: Page, names: string[], src: string) {
  mkdirSync(COMPARE, { recursive: true });
  const sources = diagramSources(src);
  expect(sources.length).toBe(names.length);
  const mermaidPage = await page.context().newPage();
  await mermaidPage.setViewportSize({ width: 900, height: 700 });
  await mermaidPage.setContent("<!doctype html><body style='margin:0;background:#fff'></body>");
  await mermaidPage.addScriptTag({ path: MERMAID_JS });
  await mermaidPage.evaluate(() => (window as any).mermaid.initialize({ startOnLoad: false, securityLevel: "loose", fontFamily: "sans-serif" }));
  const comparePage = await page.context().newPage();
  await comparePage.setViewportSize({ width: 1500, height: 860 });
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    await mermaidPage.evaluate(async (code) => {
      const id = "cmp" + Math.random().toString(36).slice(2);
      try {
        const { svg } = await (window as any).mermaid.render(id, code);
        document.body.innerHTML = `<div id="shot" style="display:inline-block;background:#fff;padding:16px">${svg}</div>`;
      } catch (err) {
        document.body.innerHTML = `<div id="shot" style="padding:16px;color:#900;font:16px sans-serif">${String(err)}</div>`;
      }
    }, sources[i]);
    await mermaidPage.locator("#shot").screenshot({ path: path.join(COMPARE, `${name}-mermaid.png`) });
    const left = readFileSync(path.join(COMPARE, `${name}-mermaid.png`)).toString("base64");
    const right = readFileSync(path.join(ARTIFACTS, `mermaid-${name}.png`)).toString("base64");
    await comparePage.setContent(`<!doctype html>
      <body style="margin:0;background:#f4f4f4;font-family:sans-serif">
        <div style="display:flex;gap:12px;padding:12px;align-items:flex-start">
          <figure style="margin:0;background:#fff;padding:8px">
            <figcaption style="font-weight:700;margin-bottom:8px">Mermaid</figcaption>
            <img alt="Mermaid ${name}" style="max-width:700px;height:auto" src="data:image/png;base64,${left}" />
          </figure>
          <figure style="margin:0;background:#fff;padding:8px">
            <figcaption style="font-weight:700;margin-bottom:8px">SoliDraw</figcaption>
            <img alt="SoliDraw ${name}" style="max-width:700px;height:auto" src="data:image/png;base64,${right}" />
          </figure>
        </div>
      </body>`);
    await comparePage.screenshot({ path: path.join(COMPARE, `${name}-side-by-side.png`), fullPage: true });
  }
  await mermaidPage.close();
  await comparePage.close();
}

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
