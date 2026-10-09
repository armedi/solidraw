import { createRoot } from "react-dom/client";
import { DesignSurface } from "./design-ui/DesignSurface.tsx";

const rootEl = document.getElementById("preview-root");
if (!rootEl) throw new Error("SoliDraw preview root #preview-root is missing");
createRoot(rootEl).render(<DesignSurface />);
