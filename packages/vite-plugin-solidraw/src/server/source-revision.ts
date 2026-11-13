import { createHash } from "node:crypto";

export const sourceRevision = (source: string) => createHash("sha256").update(source).digest("hex");
