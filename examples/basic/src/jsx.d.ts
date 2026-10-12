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
        opacity?: number;
        r?: number;
        color?: string;
        fill?: string;
        dash?: string;
        stroke?: string;
        size?: "s" | "m" | "l" | "xl";
        "data-solidraw-id"?: string;
      };
      text: {
        x?: number;
        y?: number;
        text?: string;
        rotation?: number;
        opacity?: number;
        color?: string;
        fontSize?: string;
        size?: string;
        font?: "draw" | "sans" | "serif" | "mono";
        textAlign?: "start" | "middle" | "end";
        "data-solidraw-id"?: string;
      };
      frame: {
        name?: string;
        x?: number;
        y?: number;
        w?: number;
        h?: number;
        rotation?: number;
        opacity?: number;
        "data-solidraw-id"?: string;
        children?: unknown;
      };
    }
  }
}
