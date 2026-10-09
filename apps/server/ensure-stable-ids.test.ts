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
});

Deno.test("ensureStableJsxIds is idempotent on its own output", () => {
  const first = ensureStableJsxIds(sample);
  const second = ensureStableJsxIds(first.content);
  if (second.changed) throw new Error("second pass should not change source");
  if (second.content !== first.content) throw new Error("content drift on second pass");
});

Deno.test("ensureStableJsxIds mints fresh ids when source still lacks them (Monaco save loop risk)", () => {
  const a = ensureStableJsxIds(sample).content;
  const b = ensureStableJsxIds(sample).content;
  if (a === b) throw new Error("expected different ids when re-running on raw source");
});
