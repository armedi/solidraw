/** @solidraw-page-id solidraw-e2e000000000001 */
import Badge from "../../../examples/basic/src/Badge";
import Counter from "../../../examples/basic/src/Counter";
import Showcase from "../../../examples/basic/src/Showcase";

/** E2E baseline for pages/canvas.tsx — not loaded by the app. */
export default function CanvasPage() {
  return (
    <>
      <frame name="Canvas" w={640} h={480}>
        <rect x={80} y={100} w={200} h={110} color="blue" fill="semi" />
        <rect x={360} y={180} w={160} h={120} />
        <text x={100} y={280} text="Hello SoliDraw" />
        <Badge />
        <Counter />
      </frame>
      <Showcase />
    </>
  );
}
