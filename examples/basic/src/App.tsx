import Badge from "./Badge";
import Counter from "./Counter";
import Showcase from "./Showcase";

/** Example Solid scene: default canvas (sync/hmr tests) + full shape gallery frame. */
export default function App() {
  return (
    <>
      <frame name="Canvas" w={640} h={480}>
        <rect x={80} y={100} w={200} h={110} color="blue" fill="semi" />
        <text x={222.26} y={322.9} text="Hello SolidDraw" />
        <Badge />
        <Counter />
      </frame>
      <Counter />
      <Showcase />
    </>
  );
}
