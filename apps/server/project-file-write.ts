/** Write only when content differs — avoids watcher/HMR feedback loops. */
export async function writeTextFileIfChanged(path: string, content: string): Promise<boolean> {
  let existing = "";
  try {
    existing = await Deno.readTextFile(path);
  } catch {
    /* new file */
  }
  if (existing === content) return false;
  await Deno.writeTextFile(path, content);
  return true;
}
