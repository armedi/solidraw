/** Example Solid scene rendered onto the tldraw canvas via the universal renderer. */
export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect
        x={75.74}
        y={57.71}
        w={220}
        h={140}
        r={16}
        color={"blue"}
        fill={"semi"}
        dash={"draw"} />
      <rect x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}
