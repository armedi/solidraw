/** Written over `examples/basic/pages/canvas.tsx` by e2e/toplevel.spec.ts. Frameless entry: every shape lives at page level. */
export default function App() {
  return (
    <>
      <rect x={100} y={80} w={220} h={140} r={12} color="green" fill="semi" />
      <rect x={360} y={120} w={180} h={100} color="orange" />
      <text x={120} y={280} text="Frameless canvas" />
    </>
  );
}
