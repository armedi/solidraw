import { test } from "vitest";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  reorderJsxChildrenByKeys,
} from "../src/server/jsx-structure.ts";
import { resolveSceneRoot, SCENE_ROOT_STABLE_ID } from "../src/server/scene-root.ts";

const frameOnly = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={10} y={10} w={100} h={80} />
    </frame>
  );
}
`;

const topLevel = `export default function App() {
  return (
    <>
      <rect x={20} y={30} w={120} h={90} color="blue" />
      <frame name="Inner" x={200} y={40} w={300} h={220}>
        <rect x={10} y={10} w={80} h={60} />
      </frame>
    </>
  );
}
`;

const frameless = `export default function App() {
  return (
    <>
      <rect x={50} y={60} w={140} h={100} />
      <text x={80} y={200} text="No frames" />
    </>
  );
}
`;

test("resolveSceneRoot finds fragment and single-element roots", () => {
  const frag = resolveSceneRoot(topLevel);
  if (!frag.ok || frag.kind !== "fragment") throw new Error("expected fragment root");
  if (frag.stableId !== SCENE_ROOT_STABLE_ID) throw new Error("stable id");
  const el = resolveSceneRoot(frameOnly);
  if (!el.ok || el.kind !== "element") throw new Error("expected element root");
});

test("insert at scene root wraps a lone frame and appends a page-level rect", () => {
  const root = resolveSceneRoot(frameOnly);
  if (!root.ok) throw new Error(root.error);
  const r = insertJsxChild(frameOnly, root.line, root.column, "rect", { x: 400, y: 50, w: 90, h: 70 }, root.stableId);
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("<>")) throw new Error("expected fragment wrap");
  if (!r.content.includes("x={400}")) throw new Error("expected new rect");
  if (!r.content.includes('name="Canvas"')) throw new Error("frame preserved");
});

test("reorder at scene root permutes top-level layout siblings", () => {
  const root = resolveSceneRoot(topLevel);
  if (!root.ok) throw new Error(root.error);
  const r = reorderJsxChildrenByKeys(topLevel, root.line, root.column, ["1", "0"], root.stableId);
  if (!r.ok) throw new Error(r.error);
  const frameAt = r.content.indexOf('name="Inner"');
  const rectAt = r.content.indexOf("x={20}");
  if (frameAt < 0 || rectAt < 0 || frameAt > rectAt) throw new Error("expected frame before top rect");
});

test("moveJsxToParent moves a page-level rect into a frame", () => {
  const r = moveJsxToParent(topLevel, 4, 6, 5, 6, "0", "1");
  if (!r.ok) throw new Error(r.error);
  const block = r.content.match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
  if (!block.includes('color="blue"')) throw new Error("blue rect should nest under frame");
  const rootSiblings = r.content.match(/<>[\s\S]*?<frame name="Inner"/)?.[0] ?? "";
  if (rootSiblings.includes("x={20}")) throw new Error("rect should leave scene root");
});

test("moveJsxToParent moves a rect from a frame onto the scene root", () => {
  const nested = `export default function App() {
  return (
    <>
      <frame name="F" w={400} h={300}>
        <rect x={10} y={10} w={80} h={60} color="red" />
      </frame>
    </>
  );
}
`;
  const root = resolveSceneRoot(nested);
  if (!root.ok) throw new Error(root.error);
  const r = moveJsxToParent(nested, 5, 8, root.line, root.column, "0.0", root.stableId);
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("<>")) throw new Error("fragment root");
  const frameBlock = r.content.match(/<frame name="F"[\s\S]*?<\/frame>/)?.[0] ?? "";
  if (frameBlock.includes("x={10}")) throw new Error("rect should leave frame");
  if (!r.content.includes('color="red"')) throw new Error("rect at root");
});

test("insert at fragment scene root appends without wrapping", () => {
  const root = resolveSceneRoot(topLevel);
  if (!root.ok) throw new Error(root.error);
  const r = insertJsxChild(topLevel, root.line, root.column, "rect", { x: 5, y: 5, w: 20, h: 20 }, root.stableId);
  if (!r.ok) throw new Error(r.error);
  if (!r.content.includes("x={5}")) throw new Error("insert missing");
});

test("moveJsxToParent moves an out-of-frame rect onto the scene root (fragment)", () => {
  const src = `import Badge from "./Badge";
export default function App() {
  return (
    <>
      <frame name="Inner" x={240} y={80} w={360} h={150}>
        <rect x={260} y={200} w={120} h={90} color="blue" />
        <Badge />
      </frame>
    </>
  );
}
`;
  const root = resolveSceneRoot(src);
  if (!root.ok) throw new Error(root.error);
  const r = moveJsxToParent(src, 0, 0, root.line, root.column, "0.0", root.stableId);
  if (!r.ok) throw new Error(r.error);
  const block = r.content.match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
  if (block.includes('color="blue"')) throw new Error("blue rect should leave frame");
});

test("moveJsxToParent nests TopLevelApp violet rect into Inner frame", () => {
  const src = `import Badge from "./Badge";
export default function App() {
  return (
    <>
      <frame name="Inner" x={240} y={80} w={360} h={150}>
        <rect x={20} y={30} w={120} h={90} color="blue" />
        <text x={30} y={160} text="Inside frame" />
        <Badge />
      </frame>
      <rect x={200} y={90} w={160} h={100} r={8} color="violet" fill="semi" />
      <text x={60} y={380} text="Top-level label" />
    </>
  );
}
`;
  const r = moveJsxToParent(src, 10, 6, 5, 6, "1", "0");
  if (!r.ok) throw new Error(String(r.error));
  const block = r.content.match(/<frame name="Inner"[\s\S]*?<\/frame>/)?.[0] ?? "";
  if (!block.includes('color="violet"')) throw new Error("violet should nest under Inner");
});

test("delete at scene root removes a page-level element", () => {
  const r = deleteJsxElement(frameless, 4, 6, "0");
  if (!r.ok) throw new Error(r.error);
  if (r.content.includes("x={50}")) throw new Error("rect should be gone");
  if (!r.content.includes('text="No frames"')) throw new Error("text remains");
});
