import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type E2eProjectPaths = {
  root: string;
  appTsx: string;
  childTsx: string;
  unrelatedTsx: string;
};

/** Minimal opened-project layout under an arbitrary directory. */
export async function scaffoldE2eProject(root: string): Promise<E2eProjectPaths> {
  const src = join(root, "src");
  await mkdir(src, { recursive: true });

  const childTsx = join(src, "SceneRect.tsx");
  const unrelatedTsx = join(src, "UnusedPanel.tsx");
  const appTsx = join(src, "App.tsx");

  await writeFile(
    join(src, "jsx.d.ts"),
    `declare namespace JSX {
  interface IntrinsicElements {
    frame: any;
    rect: any;
    text: any;
  }
}
`,
  );

  await writeFile(
    childTsx,
    `export function SceneRect() {
  return (
    <rect
      data-solidraw-id="e2e-child-rect"
      x={42}
      y={40}
      w={120}
      h={80}
      color="blue"
      fill="semi"
    />
  );
}
`,
  );

  await writeFile(
    unrelatedTsx,
    `export function UnusedPanel() {
  return (
    <rect x={999} y={999} w={10} h={10} data-solidraw-id="unused-rect" />
  );
}
`,
  );

  await writeFile(
    appTsx,
    `import { SceneRect } from "./SceneRect.tsx";

export default function App() {
  return (
    <frame name="E2E" w={400} h={300} data-solidraw-id="e2e-frame">
      <SceneRect />
      <rect data-solidraw-id="e2e-app-rect" x={10} y={200} w={40} h={30} />
    </frame>
  );
}
`,
  );

  return { root, appTsx, childTsx, unrelatedTsx };
}
