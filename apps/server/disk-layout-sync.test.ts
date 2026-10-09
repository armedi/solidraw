import { extractDiskLayouts } from "../preview/src/disk-layout-sync.ts";

Deno.test("extractDiskLayouts reads stable-id tagged props", () => {
  const src = `<rect data-solidraw-id="a" x={10} y={20} w={30} h={40} />`;
  const layouts = extractDiskLayouts(src);
  if (layouts.length !== 1 || layouts[0].stableId !== "a" || layouts[0].x !== 10) {
    throw new Error(JSON.stringify(layouts));
  }
});
