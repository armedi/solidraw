import * as t from "@babel/types";
import recast from "recast";
import { parseAst, printAst } from "./jsx-locator.ts";

/** Page modules may set `export const name = "…"` (string literal) for the tldraw tab label. */
export const PAGE_NAME_EXPORT = "name";

export type PageDisplayNameInfo =
  | { kind: "literal"; name: string }
  | { kind: "non-literal" }
  | { kind: "absent" };

function scanExportName(source: string): PageDisplayNameInfo {
  const parsed = parseAst(source);
  if (parsed.error) return { kind: "absent" };

  let literal: string | null = null;
  let nonLiteral = false;

  recast.types.visit(parsed.ast, {
    visitExportNamedDeclaration(path) {
      const decl = path.node.declaration;
      if (!decl || !t.isVariableDeclaration(decl as t.Node)) {
        this.traverse(path);
        return;
      }
      const vdecl = decl as t.VariableDeclaration;
      for (const d of vdecl.declarations) {
        if (!t.isIdentifier(d.id) || d.id.name !== PAGE_NAME_EXPORT) continue;
        if (d.init && t.isStringLiteral(d.init)) literal = d.init.value;
        else nonLiteral = true;
      }
      this.traverse(path);
    },
  });

  if (literal !== null) return { kind: "literal", name: literal };
  if (nonLiteral) return { kind: "non-literal" };
  return { kind: "absent" };
}

export function readPageDisplayNameFromSource(source: string): PageDisplayNameInfo {
  return scanExportName(source);
}

/** Resolve the tldraw label: literal export, else filesystem slug (unsanitized). */
export function resolvePageDisplayName(source: string, fileSlug: string): string {
  const info = readPageDisplayNameFromSource(source);
  if (info.kind === "literal") return info.name;
  return fileSlug;
}

export function setPageDisplayNameInSource(
  source: string,
  newName: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const info = readPageDisplayNameFromSource(source);
  if (info.kind !== "literal") {
    return {
      ok: false,
      error: info.kind === "non-literal" ? "export const name is not a string literal" : "export const name not found",
    };
  }

  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };

  let updated = false;
  recast.types.visit(parsed.ast, {
    visitExportNamedDeclaration(path) {
      const decl = path.node.declaration;
      if (!decl || !t.isVariableDeclaration(decl as t.Node)) {
        this.traverse(path);
        return;
      }
      const vdecl = decl as t.VariableDeclaration;
      for (const d of vdecl.declarations) {
        if (!t.isIdentifier(d.id) || d.id.name !== PAGE_NAME_EXPORT) continue;
        if (!d.init || !t.isStringLiteral(d.init)) continue;
        d.init = t.stringLiteral(newName);
        updated = true;
      }
      this.traverse(path);
    },
  });

  if (!updated) return { ok: false, error: "export const name not found" };

  const printed = printAst(parsed.ast);
  if (printed.error || !printed.content) return { ok: false, error: printed.error ?? "print failed" };
  return { ok: true, content: printed.content };
}
