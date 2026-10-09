import { join } from "@std/path";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { parseAst } from "./jsx-locator.ts";
import { commitJsxOverwrite, commitJsxContent } from "./project-file-store.ts";

const sample = `export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={10} y={10} w={40} h={40} fill={"semi"} dash={"draw"} />
    </frame>
  );
}
`;

Deno.test("commitJsxOverwrite refuses unparseable Monaco buffer before disk touch", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "App.tsx");
  await Deno.writeTextFile(path, sample);

  const r = await commitJsxOverwrite(path, sample + "\nill={semi}\n  );\n}\n");
  if (r.ok) throw new Error("expected refusal");
  if (!r.refusedParse) throw new Error("expected refusedParse");
  const onDisk = await Deno.readTextFile(path);
  if (onDisk !== sample) throw new Error("disk mutated on refused save");
});

Deno.test("commitJsxContent refuses unparseable writes", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "App.tsx");
  await Deno.writeTextFile(path, sample);

  const r = await commitJsxOverwrite(path, sample + "\nill={broken");
  if (r.ok) throw new Error("expected refusal");
  if (!r.refusedParse) throw new Error("expected refusedParse");

  const onDisk = await Deno.readTextFile(path);
  if (onDisk.includes("ill={broken")) throw new Error("corrupt content was written");
});

Deno.test("concurrent patch + overwrite stays parseable and bounded size", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "App.tsx");
  await Deno.writeTextFile(path, sample);

  const tasks: Promise<unknown>[] = [];
  for (let i = 0; i < 40; i++) {
    if (i % 2 === 0) {
      tasks.push(
        commitJsxContent(path, (current) => {
          const r = patchJsxAttribute(current, 4, 6, "x", 10 + i, undefined);
          if (!r.ok) return r;
          return { ok: true, content: r.content };
        }),
      );
    } else {
      tasks.push(
        commitJsxOverwrite(path, sample.replace("x={10}", `x={${20 + i}}`)),
      );
    }
  }
  await Promise.all(tasks);

  const final = await Deno.readTextFile(path);
  const parsed = parseAst(final);
  if (parsed.error) throw new Error(`corrupted parse: ${parsed.error}`);
  const lines = final.split("\n").length;
  if (lines > sample.split("\n").length + 15) {
    throw new Error(`file grew too much (${lines} lines): possible append corruption`);
  }
  if (/\nill=\{"semi"\}/.test(final)) {
    throw new Error("found duplicated JSX tail fragment");
  }
});
