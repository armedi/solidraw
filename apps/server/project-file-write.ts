/** Write only when content differs — avoids watcher/HMR feedback loops. */
export async function writeTextFileIfChanged(path: string, content: string): Promise<boolean> {
  let existing = "";
  try {
    existing = await Deno.readTextFile(path);
  } catch {
    /* new file */
  }
  if (existing === content) return false;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
  const tmp = `${dir}/.solidraw-${crypto.randomUUID()}.tmp`;
  await Deno.writeTextFile(tmp, content);
  try {
    await Deno.rename(tmp, path);
  } catch (e) {
    await Deno.remove(tmp, { recursive: false }).catch(() => {});
    throw e;
  }
  return true;
}
