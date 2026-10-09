/** Example Solid scene rendered onto the tldraw canvas via the universal renderer. */
export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect
        x={100.93}
        y={84.2}
        w={206.3}
        h={108.89}
        r={16}
        color={"blue"}
        fill={"semi"}
        dash={"draw"} />
      <rect x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}
