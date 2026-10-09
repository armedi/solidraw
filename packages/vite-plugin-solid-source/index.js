// npm entry: `@babel/core` comes from this package's `package.json`
// dependencies. Deno never has to read this file to resolve the package — its
// `deno.json` points the same bare specifier at `npm:@babel/core@7.28.4` and
// exports `./mod.ts` instead — so this stays a plain npm module.
import { transformAsync } from "@babel/core";

function readStringAttr(attributes, name) {
  for (const a of attributes) {
    if (a.type !== "JSXAttribute" || a.name.type !== "JSXIdentifier") continue;
    if (a.name.name !== name) continue;
    if (a.value?.type === "StringLiteral") return a.value.value;
    if (
      a.value?.type === "JSXExpressionContainer" &&
      a.value.expression?.type === "StringLiteral"
    ) {
      return a.value.expression.value;
    }
  }
  return undefined;
}

function upsertStringAttr(attributes, name, value) {
  for (const a of attributes) {
    if (a.type !== "JSXAttribute" || a.name.type !== "JSXIdentifier") continue;
    if (a.name.name !== name) continue;
    a.value = { type: "StringLiteral", value };
    return;
  }
  attributes.push({
    type: "JSXAttribute",
    name: { type: "JSXIdentifier", name },
    value: { type: "StringLiteral", value },
  });
}

/** @type {import('@babel/core').PluginObj} */
function solidrawSourceBabelPlugin() {
  return {
    name: "solidraw-source",
    visitor: {
      JSXOpeningElement(path, state) {
        const loc = path.node.loc;
        if (!loc) return;
        const filename = state.filename ?? "unknown";
        const sourceId = `${filename}:${loc.start.line}:${loc.start.column}`;
        const attrs = path.node.attributes;
        let stableId = readStringAttr(attrs, "data-solidraw-id");
        if (!stableId) {
          stableId = crypto.randomUUID();
          upsertStringAttr(attrs, "data-solidraw-id", stableId);
        }
        upsertStringAttr(attrs, "data-solidraw-source", sourceId);
      },
    },
  };
}

/** @returns {import('vite').Plugin} */
export function solidrawSourcePlugin() {
  return {
    name: "solidraw-source",
    enforce: "pre",
    async transform(code, id) {
      if (!/\.(tsx|jsx)$/.test(id)) return null;
      if (id.includes("node_modules")) return null;
      if (id.includes("/apps/preview/")) return null;
      const result = await transformAsync(code, {
        filename: id,
        plugins: [solidrawSourceBabelPlugin],
        parserOpts: { plugins: ["jsx", "typescript"] },
        sourceMaps: true,
        configFile: false,
        babelrc: false,
      });
      if (!result?.code) return null;
      return { code: result.code, map: result.map ?? undefined };
    },
  };
}
