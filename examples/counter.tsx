import { createSignal, Show } from "solid-js";

export const name = "Counter";

export default function Counter() {
  const [count, setCount] = createSignal(0);
  return (
    <frame id="counter" pad={32} gap={16} align="center">
      <text id="value" size="xl" weight="bold">Count: {count()}</text>
      <row id="controls" gap={12}>
        <box
          id="decrement"
          fill="red"
          onClick={() => setCount((n) => n - 1)}
        >
          Decrease
        </box>
        <box
          id="increment"
          fill="green"
          onClick={() => setCount((n) => n + 1)}
        >
          Increase
        </box>
      </row>
      <Show
        when={count() > 0}
        fallback={<text id="hint" color="gray">Click Increase to start</text>}
      >
        <note id="status" title="Running" anchor="increment" side="right">
          The count is positive
        </note>
      </Show>
    </frame>
  );
}
