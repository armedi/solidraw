/**
 * Canvas element props for SoliDraw's own Solid placeholder scene
 * (`SceneMissing.tsx`). An opened project declares its own version of this file;
 * this one exists so the placeholder type-checks against the same vocabulary.
 */
import "solid-js";

declare module "solid-js" {
  namespace JSX {
    interface IntrinsicElements {
      frame: {
        name?: string;
        x?: number;
        y?: number;
        w?: number;
        h?: number;
        rotation?: number;
        "data-solidraw-source"?: string;
        children?: unknown;
      };
      text: {
        x?: number;
        y?: number;
        text?: string;
        rotation?: number;
        color?: string;
        fontSize?: string;
        size?: string;
        "data-solidraw-source"?: string;
      };
    }
  }
}
