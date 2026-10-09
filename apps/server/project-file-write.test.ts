import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTextFileIfChanged } from "./project-file-write.ts";

Deno.test("writeTextFileIfChanged skips identical content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "solidraw-write-"));
  const path = join(dir, "a.txt");
  try {
    await writeFile(path, "hello");
    const wrote = await writeTextFileIfChanged(path, "hello");
    if (wrote) throw new Error("expected no write for identical content");
    const content = await readFile(path, "utf8");
    if (content !== "hello") throw new Error("file mutated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
