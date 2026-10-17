// @ts-nocheck — locate the default-export scene JSX root (fragment or single element).
import recast from "recast";
import * as t from "@babel/types";
import { defaultExportScopeName } from "./ids.ts";
import { parseAst } from "./jsx-locator.ts";

/** Synthetic stable id for the scene root container (return JSX fragment or wrapper). */
export const SCENE_ROOT_STABLE_ID = "__root__";

function functionScopeName(node) {
  if (node.type === "FunctionDeclaration") return node.id ? String(node.id.name) : "default";
  if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") return "default";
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
  const body = ast.program?.body ?? [];
  for (const stmt of body) {
    if (stmt.type !== "ExportDefaultDeclaration") continue;
    const d = stmt.declaration;
    if (d.type === "FunctionDeclaration" || d.type === "FunctionExpression" || d.type === "ArrowFunctionExpression") {
      return d.body;
    }
  }
  for (const stmt of body) {
    if (stmt.type !== "VariableDeclaration") continue;
    for (const decl of stmt.declarations) {
      if (decl.id?.type !== "Identifier" || decl.id.name !== defaultExportScopeName(ast)) continue;
      const init = decl.init;
      if (init?.type === "ArrowFunctionExpression") return init.body;
    }
  }
  return null;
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
  let found = null;
  recast.types.visit(ast, {
    visitExportDefaultDeclaration(path) {
      const d = path.node.declaration;
      if (d.type !== "FunctionDeclaration" && d.type !== "FunctionExpression" && d.type !== "ArrowFunctionExpression") {
        return this.traverse(path);
      }
      const arg = returnArgument(d.body);
      if (arg) {
        found = { node: arg, path: null };
        return false;
      }
      this.traverse(path);
    },
  });
  if (found) return found;
  recast.types.visit(ast, {
    visitVariableDeclarator(path) {
      const id = path.node.id;
      if (id?.type !== "Identifier" || id.name !== defaultExportScopeName(ast)) return this.traverse(path);
      const init = path.node.init;
      if (init?.type !== "ArrowFunctionExpression") return this.traverse(path);
      const arg = returnArgument(init.body);
      if (arg) {
        found = { node: arg, path };
        return false;
      }
      this.traverse(path);
    },
  });
  return found;
}
