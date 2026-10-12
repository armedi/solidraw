import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commitSource, writeTextFileIfChanged } from "../src/server/file-store.ts";
import { api } from "../src/server/api.ts";
import { parseAst } from "../src/server/jsx-locator.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={10} y={10} w={40} h={40} fill={"semi"} dash={"draw"} />
      <rect x={100} y={10} w={40} h={40} />
    </frame>
  );
}
`;

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "solidraw-"));
  file = path.join(dir, "App.tsx");
  writeFileSync(file, sample);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("file store", () => {
  test("unchanged content is not written", async () => {
    expect(await writeTextFileIfChanged(file, sample)).toBe(false);
    expect(await writeTextFileIfChanged(file, sample + "\n")).toBe(true);
  });

  test("atomic write leaves no temp files behind", async () => {
    await writeTextFileIfChanged(file, sample.replace("x={10}", "x={11}"));
    expect(readdirSync(dir)).toEqual(["App.tsx"]);
  });

  test("refuses to write unparseable JSX", async () => {
    const r = await commitSource(file, () => ({ ok: true, content: sample.replace("</frame>", "") }));
    expect(r.ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(sample);
  });

  test("50 concurrent canvas patches are serialized against the latest disk content", async () => {
    const ctx = { root: dir, log: () => {} };
    const jobs = [];
    for (let i = 0; i < 50; i++) {
      jobs.push(api.patchJsxProps(ctx, { file: "App.tsx", stableId: i % 2 ? "0.0" : "0.1", props: { x: i, y: i * 2 } }));
    }
    const results = await Promise.all(jobs);
    expect(results.every((r) => r.ok)).toBe(true);
    const out = readFileSync(file, "utf8");
    expect(parseAst(out).error).toBeUndefined();
    expect(out).toContain("<rect x={49} y={98} w={40} h={40}");
    expect(out).toContain("<rect x={48} y={96} w={40} h={40} />");
    expect(out.match(/<rect/g)?.length).toBe(2);
  });

  test("a canvas patch built inside the lock keeps a concurrent editor save", async () => {
    const ctx = { root: dir, log: () => {} };
    const editorSave = commitSource(file, () => ({ ok: true, content: sample.replace('name="Canvas"', 'name="Renamed"') }));
    const canvasPatch = api.patchJsxProps(ctx, { file: "App.tsx", stableId: "0.0", props: { x: 77 } });
    await Promise.all([editorSave, canvasPatch]);
    const out = readFileSync(file, "utf8");
    expect(out).toContain('name="Renamed"');
    expect(out).toContain("x={77}");
  });

  test("paths outside the project root are refused", async () => {
    const ctx = { root: dir, log: () => {} };
    await expect(api.patchJsxProps(ctx, { file: "../evil.tsx", stableId: "0", props: { x: 1 } })).rejects.toThrow(/outside/);
  });

  test("insert returns the structural id of the new element", async () => {
    const ctx = { root: dir, log: () => {} };
    const r = await api.insertJsxChild(ctx, { file: "App.tsx", parentStableId: "0", tag: "rect", props: { x: 5, y: 6 } });
    expect(r.ok).toBe(true);
    const out = readFileSync(file, "utf8");
    expect(out).toContain("<rect x={5} y={6} />");
    expect(out).not.toContain("data-solidraw");
  });
});
