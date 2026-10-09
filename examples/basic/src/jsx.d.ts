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
        rotation?: number;
        r?: number;
        color?: string;
        fill?: string;
        dash?: string;
        stroke?: string;
        "data-solidraw-source"?: string;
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
    }
  }
}
