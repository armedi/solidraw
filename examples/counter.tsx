import { createSignal, Show } from "solid-js";

export const name = "Counter";

export default function Counter() {
  const [count, setCount] = createSignal(0);
  return (
    <frame id="counter" title="Counter" pad={32} gap={16} align="center">
      <text id="value" size="xl" weight="bold">Count: {count()}</text>
      <row id="controls" gap={12}>
        <box id="decrement" fill="red" onClick={() => setCount((n) => n - 1)}>
          <text>Decrease</text>
        </box>
        <box id="increment" fill="green" onClick={() => setCount((n) => n + 1)}>
          <text>Increase</text>
        </box>
      </row>
      <Show
        when={count() > 0}
        fallback={<text id="hint" color="gray">Click Increase to start</text>}
      >
        <note id="status" anchor="counter" side="right" title="Running">
          <text>The count is positive</text>
        </note>
      </Show>
    </frame>
  );
}
