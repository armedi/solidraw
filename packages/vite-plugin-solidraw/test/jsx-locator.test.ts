import { test } from "vitest";
import { patchJsxAttribute } from "../src/server/patch-jsx.ts";
import { deleteJsxElement, reorderJsxChildrenByKeys } from "../src/server/jsx-structure.ts";
import { elementStableKey, findJsxElementPath, parseAst, readStringAttr, SOLIDRAW_ID_ATTR } from "../src/server/jsx-locator.ts";
import recast from "recast";

const taggedSample = `export default function App() {
  return (
    <frame data-solidraw-id="frame-1" name="Canvas" w={640} h={480}>
      <rect data-solidraw-id="rect-a" x={80} y={60} w={220} h={140} />
      <rect data-solidraw-id="rect-b" x={360} y={180} w={160} h={120} />
    </frame>
  );
}
`;

test("patchJsxAttribute finds element by stableId after line drift", () => {
  const shifted = taggedSample.replace("x={80}", "x={81}");
  const r = patchJsxAttribute(shifted, 99, 99, "w", 300, "rect-a");
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("w={300}")) throw new Error("expected width patch");
  if (!r.content.includes('data-solidraw-id="rect-a"')) throw new Error("stable id preserved");
});

test("deleteJsxElement removes by stableId when loc is stale", () => {
  const shifted = taggedSample.replace("x={80}", "x={81}");
  const r = deleteJsxElement(shifted, 1, 1, "rect-a");
  if (!r.ok) throw new Error(r.error);
  if (r.content.includes("rect-a")) throw new Error("rect-a should be deleted");
  if (!r.content.includes("rect-b")) throw new Error("rect-b should remain");
});

test("reorderJsxChildrenByKeys uses stable element keys", () => {
  const parsed = parseAst(taggedSample);
  if (parsed.error) throw new Error(parsed.error);
  const framePath = findJsxElementPath(parsed.ast, { stableId: "frame-1" });
  if (!framePath) throw new Error("frame not found");
  const opening = framePath.node.openingElement;
  const parentLine = opening.loc.start.line;
  const parentColumn = opening.loc.start.column;

  const r = reorderJsxChildrenByKeys(taggedSample, parentLine, parentColumn, ["rect-b", "rect-a"], "frame-1");
  if (!r.ok) throw new Error(r.error);
  const a = r.content.indexOf("rect-a");
  const b = r.content.indexOf("rect-b");
  if (a < 0 || b < 0 || b > a) throw new Error("expected rect-b before rect-a in source");
});

test("elementStableKey prefers data-solidraw-id", () => {
  const parsed = parseAst(taggedSample);
  if (parsed.error) throw new Error(parsed.error);
  let opening;
  recast.types.visit(parsed.ast, {
    visitJSXOpeningElement(path) {
      const id = readStringAttr(path.node, SOLIDRAW_ID_ATTR);
      if (id === "rect-a") {
        opening = path.node;
        return false;
      }
      this.traverse(path);
    },
  });
  if (!opening) throw new Error("rect opening not found");
  if (elementStableKey(opening) !== "rect-a") throw new Error("expected stable key rect-a");
});
