/**
 * Structural element ids: SoliDraw identifies a layout JSX element by its
 * position in the file's tree of layout elements (`frame` / `rect` / `text`),
 * e.g. `0`, `0.2`, `1.0.3`. The id is computed — identically — by the Vite
 * transform (to tag rendered nodes) and by the server-side AST patchers (to
 * find the node to edit), so nothing has to be written into user source.
 *
 * Ids are scoped per component function: the default-export component keeps
 * unprefixed ids (`0`, `0.2`, …). Other components in the same file use
 * `{Name}.0`, `{Name}.0.1`, … so their ids stay stable when unrelated
 * components change.
 */
import { isAtomicTag, LAYOUT_TAGS as ALL_LAYOUT_TAGS } from "../shared/shapes.ts";

export const LAYOUT_TAGS = ALL_LAYOUT_TAGS;
/** Optional explicit override a user may write by hand; never auto-inserted. */
export const SOLIDRAW_ID_ATTR = "data-solidraw-id";

type AnyNode = { type?: string; [k: string]: unknown };

export function jsxTagName(el: AnyNode): string | null {
  const opening = el.openingElement as AnyNode | undefined;
  const name = opening?.name as AnyNode | undefined;
  if (name?.type === "JSXIdentifier") return String(name.name);
  return null;
}

export function isLayoutElement(node: AnyNode): boolean {
  if (node?.type !== "JSXElement") return false;
  const tag = jsxTagName(node);
  return tag != null && LAYOUT_TAGS.has(tag);
}

function explicitId(el: AnyNode): string | undefined {
  const opening = el.openingElement as { attributes?: AnyNode[] };
  for (const a of opening.attributes ?? []) {
    if (a.type !== "JSXAttribute") continue;
    const n = a.name as AnyNode;
    if (n?.type !== "JSXIdentifier" || n.name !== SOLIDRAW_ID_ATTR) continue;
    const v = a.value as AnyNode | null;
    if (v?.type === "StringLiteral") return String(v.value);
    const e = (v as { expression?: AnyNode } | null)?.expression;
    if (v?.type === "JSXExpressionContainer" && e?.type === "StringLiteral") return String(e.value);
  }
  return undefined;
}

function startOf(n: AnyNode): number {
  const loc = n.loc as { start?: { line: number; column: number } } | undefined;
  if (typeof n.start === "number") return n.start as number;
  if (loc?.start) return loc.start.line * 1e6 + loc.start.column;
  return 0;
}

const SKIP_KEYS = new Set(["loc", "start", "end", "tokens", "comments", "leadingComments", "trailingComments", "innerComments", "extra", "original", "range"]);

function childNodes(node: AnyNode): AnyNode[] {
  const out: AnyNode[] = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key) || key.startsWith("__")) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c === "object" && typeof (c as AnyNode).type === "string") out.push(c as AnyNode);
    } else if (v && typeof v === "object" && typeof (v as AnyNode).type === "string") {
      out.push(v as AnyNode);
    }
  }
  return out.sort((a, b) => startOf(a) - startOf(b));
}

function functionScopeName(node: AnyNode): string | null {
  if (node.type === "FunctionDeclaration") {
    return node.id ? String((node.id as AnyNode).name) : "default";
  }
  if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
    return "default";
  }
  return null;
}

/** Name of the default-export component function, if any. */
export function defaultExportScopeName(ast: AnyNode): string | null {
  const body = (ast as { program?: { body?: AnyNode[] } }).program?.body ?? [];
  for (const stmt of body) {
    if (stmt.type !== "ExportDefaultDeclaration") continue;
    const d = stmt.declaration as AnyNode;
    if (d.type === "FunctionDeclaration" && d.id) return String((d.id as AnyNode).name);
    if (d.type === "FunctionDeclaration" || d.type === "FunctionExpression" || d.type === "ArrowFunctionExpression") {
      return "default";
    }
  }
  return null;
}

function formatScopedId(
  localId: string,
  scopeName: string,
  defaultScope: string | null,
  multiComponentFile: boolean,
): string {
  if (!multiComponentFile) return localId;
  if (defaultScope != null && scopeName === defaultScope) return localId;
  return `${scopeName}.${localId}`;
}

function collectComponentScopes(ast: AnyNode): Set<string> {
  const scopes = new Set<string>();
  const defaultScope = defaultExportScopeName(ast);
  const mark = (scopeName: string) => scopes.add(scopeName);

  const visitInScope = (node: AnyNode, scopeName: string) => {
    if (isLayoutElement(node)) {
      mark(scopeName);
      // Atomic content (table cells, Mermaid source) is not layout elements.
      if (isAtomicTag(jsxTagName(node) ?? "")) return;
      for (const c of childNodes(node)) visitInScope(c, scopeName);
      return;
    }
    for (const c of childNodes(node)) visitInScope(c, scopeName);
  };

  const enterScope = (fn: AnyNode, scope: string) => {
    if ((fn as { body?: AnyNode }).body) visitInScope((fn as { body: AnyNode }).body, scope);
  };

  const visit = (node: AnyNode) => {
    if (node.type === "ExportDefaultDeclaration") {
      const d = node.declaration as AnyNode;
      enterScope(d, functionScopeName(d) ?? defaultScope ?? "default");
      return;
    }
    if (node.type === "ExportNamedDeclaration") {
      const d = node.declaration as AnyNode | null | undefined;
      if (d?.type === "FunctionDeclaration") {
        enterScope(d, functionScopeName(d)!);
        return;
      }
    }
    if (node.type === "VariableDeclarator") {
      const id = node.id as AnyNode;
      const scopeName = id?.type === "Identifier" ? String(id.name) : (defaultScope ?? "default");
      const init = node.init as AnyNode | null;
      if (init?.type === "ArrowFunctionExpression") {
        const body = init.body as AnyNode;
        if (isLayoutElement(body) || body.type === "JSXFragment" || body.type === "BlockStatement") {
          visitInScope(body, scopeName);
        }
        return;
      }
      if (init && (isLayoutElement(init) || init.type === "JSXFragment")) {
        visitInScope(init, defaultScope ?? "default");
        return;
      }
    }
    const scope = functionScopeName(node);
    if (scope != null && (node as { body?: AnyNode }).body) {
      enterScope(node, scope);
      return;
    }
    for (const c of childNodes(node)) visit(c);
  };

  const program = (ast as { program?: AnyNode }).program ?? ast;
  for (const c of childNodes(program)) visit(c);
  return scopes;
}

/**
 * Walk the AST in source order and return every layout JSXElement with its
 * structural id. Works on plain Babel ASTs and recast-wrapped ASTs.
 */
export function computeStructuralIds(ast: AnyNode): Array<{ node: AnyNode; id: string }> {
  const out: Array<{ node: AnyNode; id: string }> = [];
  const defaultScope = defaultExportScopeName(ast);
  const multiComponentFile = collectComponentScopes(ast).size > 1;

  const visitInScope = (node: AnyNode, scopeName: string, parentId: string | null, counter: { n: number }) => {
    if (isLayoutElement(node)) {
      const own = explicitId(node);
      const local = own ?? (parentId == null ? String(counter.n) : `${parentId}.${counter.n}`);
      const id = own ?? formatScopedId(local, scopeName, defaultScope, multiComponentFile);
      if (!own) counter.n++;
      out.push({ node, id });
      // Descendants of an atomic tag are content, not elements with ids.
      if (isAtomicTag(jsxTagName(node) ?? "")) return;
      const inner = { n: 0 };
      for (const c of childNodes(node)) visitInScope(c, scopeName, id, inner);
      return;
    }
    for (const c of childNodes(node)) visitInScope(c, scopeName, parentId, counter);
  };

  const enterScope = (fn: AnyNode, scope: string) => {
    if ((fn as { body?: AnyNode }).body) visitInScope((fn as { body: AnyNode }).body, scope, null, { n: 0 });
  };

  const visit = (node: AnyNode) => {
    if (node.type === "ExportDefaultDeclaration") {
      const d = node.declaration as AnyNode;
      enterScope(d, functionScopeName(d) ?? defaultScope ?? "default");
      return;
    }
    if (node.type === "ExportNamedDeclaration") {
      const d = node.declaration as AnyNode | null | undefined;
      if (d?.type === "FunctionDeclaration") {
        enterScope(d, functionScopeName(d)!);
        return;
      }
    }
    if (node.type === "VariableDeclarator") {
      const id = node.id as AnyNode;
      const scopeName = id?.type === "Identifier" ? String(id.name) : (defaultScope ?? "default");
      const init = node.init as AnyNode | null | undefined;
      if (init?.type === "ArrowFunctionExpression") {
        const body = init.body as AnyNode;
        if (isLayoutElement(body) || body.type === "JSXFragment" || body.type === "BlockStatement") {
          visitInScope(body, scopeName, null, { n: 0 });
        }
        return;
      }
      if (init && (isLayoutElement(init) || init.type === "JSXFragment")) {
        visitInScope(init, defaultScope ?? "default", null, { n: 0 });
        return;
      }
    }
    const scope = functionScopeName(node);
    if (scope != null && (node as { body?: AnyNode }).body) {
      enterScope(node, scope);
      return;
    }
    for (const c of childNodes(node)) visit(c);
  };

  const program = (ast as { program?: AnyNode }).program ?? ast;
  for (const c of childNodes(program)) visit(c);
  return out;
}

/** Attach `__solidrawId` to each layout JSXElement (and its opening element). */
export function annotateStructuralIds(ast: AnyNode): Map<string, AnyNode> {
  const byId = new Map<string, AnyNode>();
  for (const { node, id } of computeStructuralIds(ast)) {
    Object.defineProperty(node, "__solidrawId", { value: id, enumerable: false, configurable: true });
    const opening = node.openingElement as AnyNode;
    Object.defineProperty(opening, "__solidrawId", { value: id, enumerable: false, configurable: true });
    byId.set(id, node);
  }
  return byId;
}
