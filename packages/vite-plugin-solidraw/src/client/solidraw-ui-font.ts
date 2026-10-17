/** Injected after tldraw.css — esbuild preserves TS, not local `.css` side-effect imports. */
const SOLIDRAW_UI_FONT_CSS = `
:root {
	--tl-font-ui: "Inter", sans-serif;
}
html,
body {
	font-family: var(--tl-font-ui);
}
.tl-container {
	--font-body: var(--tl-font-ui);
	font-family: var(--tl-font-ui);
}
`;

export function installSolidrawUiFont(): void {
  if (typeof document === "undefined") return;
  const id = "solidraw-ui-font";
  if (document.getElementById(id)) return;
  const el = document.createElement("style");
  el.id = id;
  el.textContent = SOLIDRAW_UI_FONT_CSS;
  document.head.appendChild(el);
}

installSolidrawUiFont();
