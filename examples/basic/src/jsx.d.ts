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
        "data-solidraw-id"?: string;
      };
      text: {
        x?: number;
        y?: number;
        text?: string;
        rotation?: number;
        color?: string;
        fontSize?: string;
        size?: string;
        "data-solidraw-id"?: string;
      };
      frame: {
        name?: string;
        x?: number;
        y?: number;
        w?: number;
        h?: number;
        rotation?: number;
        "data-solidraw-id"?: string;
        children?: unknown;
      };
    }
  }
}
