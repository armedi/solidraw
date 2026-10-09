import { join } from "@std/path";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { parseAst } from "./jsx-locator.ts";
import { writeTextFileIfChanged } from "./project-file-write.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={10} y={10} w={40} h={40} fill={"semi"} dash={"draw"} />
    </frame>
  );
}
`;

/** Documents pre-fix failure mode: overlapping writers without a file queue. */
Deno.test("unserialized patch + monaco overwrite can corrupt source (repro)", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "App.tsx");
  await Deno.writeTextFile(path, sample);

  let corruptCount = 0;
  for (let attempt = 0; attempt < 30; attempt++) {
    await Deno.writeTextFile(path, sample);
    const stale = await Deno.readTextFile(path);
    const patched = patchJsxAttribute(stale, 4, 6, "x", 100 + attempt, undefined);
    if (!patched.ok) continue;

    const monacoSave = sample.replace("y={10}", `y={${attempt}}`).replace(
      "x={10}",
      `x={${attempt}}`,
    );

    await Promise.all([
      writeTextFileIfChanged(path, patched.content),
      writeTextFileIfChanged(path, monacoSave),
    ]);

    const final = await Deno.readTextFile(path);
    const parsed = parseAst(final);
    if (parsed.error || final.split("\n").length > sample.split("\n").length + 8) {
      corruptCount++;
    }
  }

  if (corruptCount === 0) {
    throw new Error("expected at least one corrupted outcome without serialization (race too tight?)");
  }
});
