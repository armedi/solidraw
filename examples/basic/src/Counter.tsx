import { createSignal, onCleanup } from "solid-js";

/** Signal-driven prop; state should survive HMR edits in other files. */
export default function Counter() {
  const [n, setN] = createSignal(0);
  const id = setInterval(() => setN((v) => v + 1), 1000);
  onCleanup(() => clearInterval(id));
  return <text x={480} y={720} text={`Tick ${n()}`} color="violet" />;
}
