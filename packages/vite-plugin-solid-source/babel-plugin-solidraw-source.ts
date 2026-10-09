import type { PluginObj } from "npm:@babel/core@7.28.4";
import * as t from "npm:@babel/types@7.28.4";

/** Babel plugin: add data-solidraw-source="{{file}}:line:column" to each JSX opening tag. */
export default function solidrawSourceBabelPlugin(): PluginObj {
  return {
    name: "solidraw-source",
    visitor: {
      JSXOpeningElement(path, state) {
        const loc = path.node.loc;
        if (!loc) return;
        const filename = state.filename ?? "unknown";
        const id = `${filename}:${loc.start.line}:${loc.start.column}`;
        // Compare AST node tags directly. `t.isJSX*` predicates use a second
        // @babel/types copy and fail `deno desktop`'s type check.
        const has = path.node.attributes.some((attr) => {
          if (
            attr.type !== "JSXAttribute" || attr.name.type !== "JSXIdentifier"
          ) {
            return false;
          }
          return attr.name.name === "data-solidraw-source";
        });
        if (has) return;
        path.node.attributes.push(
          t.jsxAttribute(
            t.jsxIdentifier("data-solidraw-source"),
            t.stringLiteral(id),
          ) as (typeof path.node.attributes)[number],
        );
      },
    },
  };
}
