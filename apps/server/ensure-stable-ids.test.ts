import { ensureStableJsxIds } from "./jsx-locator.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={10} y={10} w={40} h={40} />
    </frame>
  );
}
`;

Deno.test("ensureStableJsxIds injects data-solidraw-id on every opening tag", () => {
  const r = ensureStableJsxIds(sample);
  if (!r.changed) throw new Error("expected change");
  if (!r.content.includes("data-solidraw-id")) throw new Error("missing stable id attr");
  const count = (r.content.match(/data-solidraw-id/g) ?? []).length;
  if (count < 2) throw new Error(`expected at least 2 ids, got ${count}`);
});
