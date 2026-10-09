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

/** Owner-reported tail appended after closing brace when writers interleave. */
Deno.test("overlapping full-file writes can append JSX tails (documented corruption)", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "App.tsx");
  await Deno.writeTextFile(path, sample);

  const corrupted = sample.replace(
    /\}\s*$/,
    `}\nill={"semi"}\n        dash={"draw"}\n        r={0} /></frame>\n  );\n`,
  );
  await Deno.writeTextFile(path, corrupted);

  const parsed = parseAst(corrupted);
  if (!parsed.error) throw new Error("expected parse failure on corrupted concat");
  if (!/\nill=\{"semi"\}/.test(corrupted)) {
    throw new Error("expected owner-like tail fragment");
  }
});

Deno.test("serialized store prevents overlapping patch + overwrite corruption", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "App.tsx");
  await Deno.writeTextFile(path, sample);

  const { commitJsxContent, commitJsxOverwrite } = await import("./project-file-store.ts");
  const tasks = [];
  for (let i = 0; i < 20; i++) {
    tasks.push(
      commitJsxContent(path, (current) => {
        const r = patchJsxAttribute(current, 4, 6, "x", 50 + i, undefined);
        return r.ok ? { ok: true, content: r.content } : r;
      }),
    );
    tasks.push(commitJsxOverwrite(path, sample.replace("x={10}", `x={${i}}`)));
  }
  await Promise.all(tasks);
  const final = await Deno.readTextFile(path);
  const parsed = parseAst(final);
  if (parsed.error) throw new Error(`store allowed corrupt file: ${parsed.error}`);
});
