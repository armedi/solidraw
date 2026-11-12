import type { MermaidThemeContext } from "vite-plugin-solidraw/renderer";

let exportId = 0;
/** Resolve the export theme, not the canvas theme, and isolate all SVG ids. */
export function mermaidSvgForExport(svg: string, theme: MermaidThemeContext): string {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none";
  for (const [key, value] of Object.entries(theme.cssVariables)) host.style.setProperty(key, value);
  host.innerHTML = svg;
  const root = host.firstElementChild!;
  const prefix = `solidraw-export-${++exportId}-`;
  const ids = new Map([...root.querySelectorAll("[id]")].map((el) => [el.id, prefix + el.id]));
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      if (attr.name === "id") el.setAttribute("id", ids.get(attr.value) ?? prefix + attr.value);
      else if (attr.name === "aria-labelledby" || attr.name === "aria-describedby") {
        el.setAttribute(attr.name, attr.value.split(" ").map((id) => ids.get(id) ?? id).join(" "));
      } else {
        let value = attr.value.replace(/url\((['"]?)#([^)'" ]+)\1\)/g, (_, quote, id) => `url(${quote}#${ids.get(id) ?? id}${quote})`);
        if (value.startsWith("#") && ids.has(value.slice(1))) value = `#${ids.get(value.slice(1))}`;
        el.setAttribute(attr.name, value);
      }
    }
  }
  document.body.append(host);
  try {
    const properties = ["fill", "stroke", "color", "stop-color", "stop-opacity", "flood-color", "font-family", "font-size",
      "font-weight", "font-style", "text-decoration", "letter-spacing", "stroke-width", "stroke-dasharray", "stroke-linecap",
      "stroke-linejoin", "opacity", "fill-opacity", "stroke-opacity", "dominant-baseline", "rx", "ry"];
    // Capture everything before removing the root's --_ aliases/style inheritance.
    const resolved = [root, ...root.querySelectorAll("*")].map((el) => {
      const css = getComputedStyle(el);
      return { el, attrs: properties.map((p) => [p, css.getPropertyValue(p)] as const) };
    });
    for (const { el, attrs } of resolved) {
      el.removeAttribute("style");
      for (const [key, value] of attrs) {
        if (!value) continue;
        const local = value.replace(/url\(["']?[^)"']*#([^)'" ]+)["']?\)/g, "url(#$1)");
        el.setAttribute(key, key === "font-family" ? theme.cssVariables["--pele-font"] : local);
      }
    }
    return root.outerHTML;
  } finally {
    host.remove();
  }
}
