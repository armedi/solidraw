import { ensureStableJsxIds, parseAst } from "./jsx-locator.ts";
import { writeTextFileIfChanged } from "./project-file-write.ts";

const opQueues = new Map<string, Promise<unknown>>();

export function validateJsxSource(source: string): { ok: true } | { ok: false; error: string } {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  return { ok: true };
}

function isJsxPath(fullPath: string): boolean {
  return /\.(tsx|jsx)$/i.test(fullPath);
}

function enqueue<T>(fullPath: string, op: () => Promise<T>): Promise<T> {
  const prev = opQueues.get(fullPath) ?? Promise.resolve();
  const next = prev.then(op, op);
  opQueues.set(
    fullPath,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export type CommitJsxOk = {
  ok: true;
  written: boolean;
  content: string;
  revision: number;
};

export type CommitJsxErr = {
  ok: false;
  error: string;
  refusedParse?: boolean;
  locked?: boolean;
};

export type CommitJsxResult = CommitJsxOk | CommitJsxErr;

const revisions = new Map<string, number>();

export function getFileRevision(fullPath: string): number {
  return revisions.get(fullPath) ?? 0;
}

export function resetFileRevision(fullPath: string) {
  revisions.delete(fullPath);
}

async function readDiskText(fullPath: string): Promise<string> {
  try {
    return await Deno.readTextFile(fullPath);
  } catch {
    return "";
  }
}

/** Read TSX/JSX for AST edits (stable ids applied in memory). */
export async function readJsxForEditLocked(fullPath: string): Promise<string> {
  const raw = await readDiskText(fullPath);
  if (!isJsxPath(fullPath)) return raw;
  return ensureStableJsxIds(raw).content;
}

function prepareJsxForDisk(content: string): string {
  return ensureStableJsxIds(content).content;
}

/**
 * Serialize all writes to one path; always build from latest on-disk text inside the lock.
 */
export async function commitJsxContent(
  fullPath: string,
  buildNext: (currentWithIds: string) =>
    | { ok: true; content: string }
    | { ok: false; error: string; locked?: boolean }
    | Promise<{ ok: true; content: string } | { ok: false; error: string; locked?: boolean }>,
  logRefusal?: (message: string) => void,
): Promise<CommitJsxResult> {
  return enqueue(fullPath, async () => {
    const currentWithIds = isJsxPath(fullPath)
      ? await readJsxForEditLocked(fullPath)
      : await readDiskText(fullPath);

    const built = await buildNext(currentWithIds);
    if (!built.ok) {
      return { ok: false, error: built.error, locked: built.locked };
    }

    let next = built.content;
    if (isJsxPath(fullPath)) {
      next = prepareJsxForDisk(next);
    }

    const valid = validateJsxSource(next);
    if (!valid.ok) {
      const msg = `Refusing to write unparseable JSX (${fullPath}): ${valid.error}`;
      logRefusal?.(msg);
      return { ok: false, error: valid.error, refusedParse: true };
    }

    const written = await writeTextFileIfChanged(fullPath, next);
    const revision = (revisions.get(fullPath) ?? 0) + (written ? 1 : 0);
    if (written) revisions.set(fullPath, revision);
    else revisions.set(fullPath, revisions.get(fullPath) ?? 0);

    return { ok: true, written, content: next, revision: revisions.get(fullPath) ?? 0 };
  });
}

export async function commitJsxOverwrite(
  fullPath: string,
  content: string,
  logRefusal?: (message: string) => void,
): Promise<CommitJsxResult> {
  if (isJsxPath(fullPath)) {
    const pre = validateJsxSource(content);
    if (!pre.ok) {
      const msg = `Refusing Monaco save (${fullPath}): ${pre.error}`;
      logRefusal?.(msg);
      return { ok: false, error: pre.error, refusedParse: true };
    }
  }
  return commitJsxContent(fullPath, () => ({ ok: true, content }), logRefusal);
}

/** Serialized read — waits for any in-flight write on this path (avoids torn reads). */
export async function readProjectTextSerialized(fullPath: string): Promise<string> {
  return enqueue(fullPath, async () => {
    if (isJsxPath(fullPath)) return await readJsxForEditLocked(fullPath);
    return await readDiskText(fullPath);
  });
}
