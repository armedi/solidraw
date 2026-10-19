import { readFileSync } from "node:fs";
import path from "node:path";
import { parseModule } from "./source-tag.ts";

const posix = (p: string) => p.replace(/\\/g, "/");

function resolveImport(fromFile: string, spec: string, root: string): string | null {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = path.dirname(fromFile);
  const raw = spec.startsWith("/") ? path.join(root, spec.slice(1)) : path.resolve(base, spec);
  const exts = ["", ".tsx", ".jsx", ".ts", ".js"];
  for (const ext of exts) {
    const candidate = raw + ext;
    try {
      readFileSync(candidate);
      return posix(path.resolve(candidate));
    } catch {
      /* try next */
    }
    const idx = candidate + path.sep + "index";
    for (const e of [".tsx", ".jsx", ".ts", ".js"]) {
      try {
        readFileSync(idx + e);
        return posix(path.resolve(idx + e));
      } catch {
        /* try next */
      }
    }
  }
  return null;
}

function importSpecs(source: string): string[] {
  const ast = parseModule(source);
  const specs: string[] = [];
  for (const node of ast.program.body) {
    if (node.type !== "ImportDeclaration") continue;
    const spec = node.source.value;
    if (typeof spec === "string") specs.push(spec);
  }
  return specs;
}

/** Static import graph: is `changedFile` reachable from `entryFile`? */
export function staticImportReachable(entryFile: string, changedFile: string, root: string): boolean {
  const target = posix(path.resolve(changedFile));
  const queue = [posix(path.resolve(entryFile))];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file === target) return true;
    let src: string;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const spec of importSpecs(src)) {
      const resolved = resolveImport(file, spec, root);
      if (resolved) queue.push(resolved);
    }
  }
  return false;
}
