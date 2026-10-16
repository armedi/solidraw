import Badge from "./Badge";

/** Showcase: every native tldraw shape tag supported by SoliDraw. */
export default function App() {
  let boxA;
  let boxB;
  return (
    <frame name="All shapes" w={1200} h={900}>
      <rect x={40} y={40} w={120} h={80} color="blue" fill="semi" />
      <ellipse x={200} y={40} w={100} h={70} color="violet" fill="solid" />
      <triangle x={330} y={40} w={90} h={80} color="orange" />
      <star x={450} y={40} w={90} h={90} color="yellow" fill="pattern" />
      <text x={40} y={160} text="Hello SoliDraw" color="black" fontSize="l" />
      <note x={280} y={150} w={180} h={120} text="Sticky note" color="yellow" />
      <geo x={500} y={150} w={100} h={100} geo="hexagon" color="green" fill="semi" />
      <rect x={40} y={240} w={80} h={60} color="light-blue" ref={boxA} />
      <rect x={200} y={240} w={80} h={60} color="light-red" ref={boxB} />
      <arrow x={120} y={270} start={boxA} end={boxB} color="black" arrowheadEnd="arrow" />
      <line
        x={350}
        y={280}
        color="blue"
        points={[
          { x: 0, y: 0 },
          { x: 120, y: 40 },
          { x: 200, y: -20 },
        ]}
      />
      <group x={620} y={240}>
        <rect x={0} y={0} w={60} h={40} color="grey" />
        <rect x={70} y={0} w={60} h={40} color="grey" fill="solid" />
      </group>
      <embed x={40} y={360} w={320} h={180} url="https://www.youtube.com/watch?v=dQw4w9WgXcQ" />
      <bookmark x={400} y={360} w={300} h={320} url="https://tldraw.dev" />
      <Badge />
    </frame>
  );
}
