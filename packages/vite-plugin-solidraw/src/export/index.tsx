import { createRoot } from "react-dom/client";
import "tldraw/tldraw.css";
import { ExportSurface } from "./ExportSurface.tsx";

export function mountSolidrawExport(el: HTMLElement, options: { page?: string }) {
  createRoot(el).render(<ExportSurface page={options.page} />);
}
