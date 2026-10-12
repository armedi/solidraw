import { createRoot } from "react-dom/client";
import "tldraw/tldraw.css";
import "./design-ui.css";
import { DesignSurface, type SolidrawClientOptions } from "./DesignSurface.tsx";
import { setApiBase } from "./design-bridge.ts";

export function mountSolidraw(el: HTMLElement, options: SolidrawClientOptions & { apiBase?: string }) {
  if (options.apiBase) setApiBase(options.apiBase);
  createRoot(el).render(<DesignSurface options={options} />);
}
