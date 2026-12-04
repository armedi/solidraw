import {
  MERMAID_PICTURE_CSS,
  scopeMermaidCss,
  type MermaidThemeContext,
} from "vite-plugin-solidraw/renderer";

let exportId = 0;

const INHERITED = [
  "fill", "stroke", "color", "font-size", "font-weight", "font-style", "text-decoration", "letter-spacing",
  "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "fill-opacity", "stroke-opacity",
  "dominant-baseline", "visibility",
] as const;
const SCOPED = ["rx", "ry", "stop-color", "stop-opacity", "flood-color", "opacity", "display"] as const;
const CAPTURED = [...INHERITED, ...SCOPED] as const;

function normalize(key: string, value: string) {
  const local = value.replace(/url\(["']?[^)"']*#([^)'" ]+)["']?\)/g, "url(#$1)");
  return key === "rx" || key === "ry" || key === "stroke-width" ? local.replace(/^(-?\d+(?:\.\d+)?)px$/, "$1") : local;
}

/** Resolve the export theme, not the canvas theme, and isolate all SVG ids. */
export function mermaidSvgForExport(
  svg: string,
  theme: MermaidThemeContext,
  options: { shapeId?: string; css?: string; width?: number; height?: number } = {},
): string {
  const host = document.createElement("div");
  // Offscreen + transparent rather than visibility:hidden: author CSS such as
  // `:scope { visibility: hidden }` must remain observable in computed style.
  host.style.cssText = "position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none";
  for (const [key, value] of Object.entries(theme.cssVariables)) host.style.setProperty(key, value);
  const picture = document.createElement("div");
  picture.className = "solidraw-mermaid-picture";
  picture.setAttribute("data-mermaid-status", "ready");
  const shapeId = options.shapeId ?? "";
  const scopedCss = options.css ? scopeMermaidCss(shapeId, options.css) : "";
  if (options.shapeId || scopedCss) picture.setAttribute("data-mermaid-shape-id", shapeId);
  if (options.width != null) picture.style.width = `${Math.max(1, options.width)}px`;
  if (options.height != null) picture.style.height = `${Math.max(1, options.height)}px`;
  const wrapper = document.createElement("div");
  wrapper.style.width = "100%";
  wrapper.style.height = "100%";
  wrapper.innerHTML = svg;
  picture.append(wrapper);
  const pictureStyle = document.createElement("style");
  pictureStyle.textContent = MERMAID_PICTURE_CSS;
  host.append(pictureStyle);
  if (scopedCss) {
    const scopedStyle = document.createElement("style");
    scopedStyle.textContent = scopedCss;
    host.append(scopedStyle);
  }
  host.append(picture);
  const root = wrapper.firstElementChild!;
  const prefix = `solidraw-export-${++exportId}-`;
  const ids = new Map([...root.querySelectorAll("[id]")].map((el) => [el.id, prefix + el.id]));
  // Capture before detaching: computed values need the host in the document, but the
  // export markup must not inherit tldraw's outer SVG styles or keep --_ aliases.
  // Author CSS must see the original ids here; renaming happens after it is baked.
  const elements = [root, ...root.querySelectorAll("*")];
  const computed = new Map<Element, Map<string, string>>();
  let hidden = false;
  let wrapperOpacity = 1;
  document.body.append(host);
  try {
    const pictureStyle = getComputedStyle(picture);
    const wrapperStyle = getComputedStyle(wrapper);
    hidden = pictureStyle.display === "none" || wrapperStyle.display === "none";
    wrapperOpacity = Number(pictureStyle.opacity || "1") * Number(wrapperStyle.opacity || "1");
    if (!Number.isFinite(wrapperOpacity)) wrapperOpacity = 1;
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
  if (hidden) return "";
  const valueOf = (el: Element | null, key: string) => normalize(key, (el && computed.get(el)?.get(key)) ?? "");

  root.removeAttribute("style");
  root.setAttribute("font-family", theme.cssVariables["--pele-font"]);
  for (const key of INHERITED) {
    const value = valueOf(root, key);
    if (key === "text-decoration" && value === "none") continue;
    root.setAttribute(key, value);
  }
  // The exported SVG has no picture/wrapper ancestors, so fold their opacity
  // into the root. Otherwise `:scope { opacity: 0.5 }` would be lost.
  const rootOpacity = (Number(valueOf(root, "opacity") || "1") * wrapperOpacity);
  if (Number.isFinite(rootOpacity) && rootOpacity < 1) root.setAttribute("opacity", String(rootOpacity));
  else root.removeAttribute("opacity");
  if (valueOf(root, "display") === "none") root.setAttribute("display", "none");
  else root.removeAttribute("display");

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
    if (valueOf(el, "display") === "none") el.setAttribute("display", "none");
    else el.removeAttribute("display");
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
  // Rename ids only after author CSS has been evaluated against the ids that
  // the live canvas and converter use. Rewrite baked values too, so structural
  // paint such as `fill="url(#gradient)"` follows the renamed definitions.
  for (const el of elements) {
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
  return root.outerHTML;
}
