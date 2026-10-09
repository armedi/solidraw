/** Example Solid scene rendered onto the tldraw canvas via the universal renderer. */
export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect x={80} y={60} w={220} h={140} r={16} />
      <rect x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}
