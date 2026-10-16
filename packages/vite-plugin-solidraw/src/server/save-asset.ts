import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function saveAssetFile(root: string, fileName: string, base64: string): Promise<{ src: string }> {
  const dir = path.join(root, "public", "solidraw-assets");
  await fs.mkdir(dir, { recursive: true });
  const ext = path.extname(fileName) || ".bin";
  const safe = `${randomUUID()}${ext}`;
  const full = path.join(dir, safe);
  const buf = Buffer.from(base64, "base64");
  await fs.writeFile(full, buf);
  return { src: `/solidraw-assets/${safe}` };
}
