import React from "react";
import { createRoot } from "react-dom/client";
import { DesignSurface } from "./design-ui/DesignSurface.jsx";

const rootEl = document.getElementById("preview-root");
createRoot(rootEl).render(<DesignSurface />);
