import { createRoot } from "react-dom/client";
import "@fontsource/inter/500.css";
import "@fontsource/inter/700.css";
import "tldraw/tldraw.css";
import "./solidraw-ui-font.ts";
import { DesignSurface, type SolidrawClientOptions } from "./DesignSurface.tsx";
import { setApiBase } from "./design-bridge.ts";

export function mountSolidraw(el: HTMLElement, options: SolidrawClientOptions & { apiBase?: string }) {
  if (options.apiBase) setApiBase(options.apiBase);
  createRoot(el).render(<DesignSurface options={options} />);
}
