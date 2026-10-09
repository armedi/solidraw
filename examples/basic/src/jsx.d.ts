import "solid-js";

declare module "solid-js" {
  namespace JSX {
    interface IntrinsicElements {
      rect: {
        x?: number;
        y?: number;
        w?: number;
        h?: number;
        width?: number;
        height?: number;
        "data-solidraw-source"?: string;
      };
      text: {
        x?: number;
        y?: number;
        text?: string;
        "data-solidraw-source"?: string;
      };
      frame: {
        name?: string;
        x?: number;
        y?: number;
        w?: number;
        h?: number;
        "data-solidraw-source"?: string;
        children?: unknown;
      };
    }
  }
}
