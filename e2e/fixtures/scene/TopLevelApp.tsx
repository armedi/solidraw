/** Written over `examples/basic/pages/canvas.tsx` by e2e/toplevel.spec.ts; this import is relative to that page. */
import Badge from "../components/Badge";

/** Scene with page-level shapes and a nested frame (see e2e/toplevel.spec.ts). */
export default function App() {
  return (
    <>
      <frame name="Inner" x={240} y={80} w={360} h={150}>
        <rect x={20} y={30} w={120} h={90} color="blue" />
        <text x={30} y={160} text="Inside frame" />
        <Badge />
      </frame>
      <rect x={620} y={400} w={160} h={100} r={8} color="violet" fill="semi" />
      <text x={60} y={380} text="Top-level label" />
    </>
  );
}
