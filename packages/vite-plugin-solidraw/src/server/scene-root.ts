// @ts-nocheck — locate the default-export scene JSX root (fragment or single element).
import * as t from "@babel/types";
import { parseAst } from "./jsx-locator.ts";

/** Synthetic stable id for the scene root container (return JSX fragment or wrapper). */
export const SCENE_ROOT_STABLE_ID = "__root__";

/** Resolve ordinary default exports without changing structural-id scoping. */
export function defaultPageFunction(ast: t.File): t.Function | null {
  const declaration = ast.program.body.find((n) => t.isExportDefaultDeclaration(n));
  if (!declaration || !t.isExportDefaultDeclaration(declaration)) return null;
  const value = declaration.declaration;
  if (t.isFunction(value)) return value;
  if (!t.isIdentifier(value)) return null;
  for (const statement of ast.program.body) {
    const stmt = t.isExportNamedDeclaration(statement) ? statement.declaration : statement;
    if (t.isFunctionDeclaration(stmt) && stmt.id?.name === value.name) return stmt;
    if (t.isVariableDeclaration(stmt)) for (const decl of stmt.declarations) {
      if (t.isIdentifier(decl.id, { name: value.name }) && t.isFunction(decl.init)) return decl.init;
    }
  }
  return null;
}

function returnArgument(body) {
  if (!body) return null;
  if (t.isJSXElement(body) || t.isJSXFragment(body)) return body;
  if (t.isBlockStatement(body)) {
    for (const stmt of body.body) {
      if (t.isReturnStatement(stmt) && stmt.argument) {
        const arg = stmt.argument;
        if (t.isJSXElement(arg) || t.isJSXFragment(arg)) return arg;
        if (t.isParenthesizedExpression(arg) && (t.isJSXElement(arg.expression) || t.isJSXFragment(arg.expression))) {
          return arg.expression;
        }
      }
    }
  }
  if (t.isParenthesizedExpression(body) && (t.isJSXElement(body.expression) || t.isJSXFragment(body.expression))) {
    return body.expression;
  }
  return null;
}

function defaultExportFunctionBody(ast) {
  return defaultPageFunction(ast)?.body ?? null;
}

/** The JSX node returned by the scene entry's default export (`JSXFragment` or `JSXElement`). */
export function sceneRootJsxNode(ast) {
  const fnBody = defaultExportFunctionBody(ast);
  return returnArgument(fnBody);
}

export type SceneRootInfo =
  | { ok: true; kind: "fragment"; line: number; column: number; stableId: typeof SCENE_ROOT_STABLE_ID }
  | { ok: true; kind: "element"; line: number; column: number; stableId: typeof SCENE_ROOT_STABLE_ID }
  | { ok: false; error: string };

export function resolveSceneRoot(source: string): SceneRootInfo {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  const root = sceneRootJsxNode(parsed.ast);
  if (!root?.loc) return { ok: false, error: "Scene entry has no JSX return" };
  const line = root.loc.start.line;
  const column = root.loc.start.column;
  if (t.isJSXFragment(root)) return { ok: true, kind: "fragment", line, column, stableId: SCENE_ROOT_STABLE_ID };
  if (t.isJSXElement(root)) return { ok: true, kind: "element", line, column, stableId: SCENE_ROOT_STABLE_ID };
  return { ok: false, error: "Scene return is not JSX" };
}

/** recast path to the scene root JSX node, if any. */
export function findSceneRootPath(ast) {
  const node = sceneRootJsxNode(ast);
  return node ? { node, path: null } : null;
}
