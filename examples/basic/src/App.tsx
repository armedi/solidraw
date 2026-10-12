import Badge from "./Badge";

/** Example Solid scene rendered onto the tldraw canvas by vite-plugin-solidraw. */
export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={100} w={200} h={110} r={16} color="blue" fill="semi" />
      <rect x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
      <Badge />
    </frame>
  );
}
