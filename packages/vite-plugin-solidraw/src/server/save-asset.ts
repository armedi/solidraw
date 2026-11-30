import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const ASSET_DIRECTORY = "assets";

export async function saveAssetFile(root: string, fileName: string, base64: string): Promise<{ src: string }> {
  const dir = path.join(root, "public", ASSET_DIRECTORY);
  await fs.mkdir(dir, { recursive: true });
  const ext = path.extname(fileName) || ".bin";
  const safe = `${randomUUID()}${ext}`;
  const full = path.join(dir, safe);
  const buf = Buffer.from(base64, "base64");
  await fs.writeFile(full, buf);
  return { src: `/${ASSET_DIRECTORY}/${safe}` };
}
