import Badge from "./Badge";
import Counter from "./Counter";
import Showcase from "./Showcase";

/** Example Solid scene: default canvas (sync/hmr tests) + full shape gallery frame. */
export default function App() {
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
