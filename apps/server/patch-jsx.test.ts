import { patchJsxAttribute } from "./patch-jsx.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={60} w={220} h={140} />
    </frame>
  );
}
`;

Deno.test("patchJsxAttribute updates numeric prop", () => {
  // Column for `<rect` opening tag in sample (0-based babel column).
  const result = patchJsxAttribute(sample, 4, 6, "x", 120);
  if (!result.ok) throw new Error(result.error);
  if (!result.content.includes("x={120}")) throw new Error("expected x={120}");
});

Deno.test("patchJsxAttribute rejects computed props", () => {
  const src = `<rect x={offset + 1} y={10} w={100} h={50} />`;
  const result = patchJsxAttribute(src, 1, 0, "x", 5);
  if (result.ok || !result.locked) throw new Error("expected locked failure");
});
