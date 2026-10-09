import type { Plugin } from "npm:vite@6.3.5";
import { transformAsync } from "npm:@babel/core@7.28.4";
import solidrawBabelPlugin from "./babel-plugin-solidraw-source.ts";

/** Deno-side copy of the Vite plugin (Node projects use index.mjs). */
export function solidrawSourcePlugin(): Plugin {
  return {
    name: "solidraw-source",
    enforce: "pre",
    async transform(code, id) {
      if (!/\.(tsx|jsx)$/.test(id)) return null;
      if (id.includes("node_modules")) return null;
      if (id.includes("/design-ui/") || id.endsWith("/preview.jsx")) return null;

      const result = await transformAsync(code, {
        filename: id,
        plugins: [solidrawBabelPlugin],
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
