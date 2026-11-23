import type { MermaidThemeContext } from "vite-plugin-solidraw/renderer";

let exportId = 0;

const INHERITED = [
  "fill", "stroke", "color", "font-size", "font-weight", "font-style", "text-decoration", "letter-spacing",
  "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "fill-opacity", "stroke-opacity",
  "dominant-baseline",
] as const;
const SCOPED = ["rx", "ry", "stop-color", "stop-opacity", "flood-color", "opacity"] as const;
const CAPTURED = [...INHERITED, ...SCOPED] as const;

function normalize(key: string, value: string) {
  const local = value.replace(/url\(["']?[^)"']*#([^)'" ]+)["']?\)/g, "url(#$1)");
  return key === "rx" || key === "ry" || key === "stroke-width" ? local.replace(/^(-?\d+(?:\.\d+)?)px$/, "$1") : local;
}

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
  // Capture before detaching: computed values need the host in the document, but the
  // export markup must not inherit tldraw's outer SVG styles or keep --_ aliases.
  const elements = [root, ...root.querySelectorAll("*")];
  const computed = new Map<Element, Map<string, string>>();
  document.body.append(host);
  try {
    for (const el of elements) {
      const css = getComputedStyle(el);
      computed.set(el, new Map(CAPTURED.map((key) => [
        key,
        css.getPropertyValue(key === "text-decoration" ? "text-decoration-line" : key),
      ] as const)));
    }
  } finally {
    host.remove();
  }
  const valueOf = (el: Element | null, key: string) => normalize(key, (el && computed.get(el)?.get(key)) ?? "");

  root.removeAttribute("style");
  root.setAttribute("font-family", theme.cssVariables["--pele-font"]);
  for (const key of INHERITED) {
    const value = valueOf(root, key);
    if (key === "text-decoration" && value === "none") continue;
    root.setAttribute(key, value);
  }
  const rootOpacity = valueOf(root, "opacity");
  if (rootOpacity && rootOpacity !== "1") root.setAttribute("opacity", rootOpacity);
  else root.removeAttribute("opacity");

  for (const el of elements.slice(1)) {
    el.removeAttribute("style");
    el.removeAttribute("font-family");
    for (const key of INHERITED) {
      const value = valueOf(el, key);
      if (value && value !== valueOf(el.parentElement, key)) el.setAttribute(key, value);
      else el.removeAttribute(key);
    }
    const opacity = valueOf(el, "opacity");
    if (opacity && opacity !== "1") el.setAttribute("opacity", opacity);
    else el.removeAttribute("opacity");
    const tag = el.tagName.toLowerCase();
    if (tag === "rect" || tag === "ellipse") {
      for (const key of ["rx", "ry"] as const) {
        const value = valueOf(el, key);
        if (value && value !== "auto") el.setAttribute(key, value);
        else el.removeAttribute(key);
      }
    }
    if (tag === "stop") {
      el.setAttribute("stop-color", valueOf(el, "stop-color"));
      el.setAttribute("stop-opacity", valueOf(el, "stop-opacity"));
    }
    if (tag === "feflood") el.setAttribute("flood-color", valueOf(el, "flood-color"));
  }
  return root.outerHTML;
}
