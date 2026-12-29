import { createSignal, For, Show } from "solid-js";
import clsx from "clsx";
import { Card } from "./Card";

export function Scene() {
  const [items, setItems] = createSignal(["alpha", "beta"]);
  const [showFooter, setShowFooter] = createSignal(true);
  let added = 0;

  const addItem = () => {
    added += 1;
    setItems((prev) => [...prev, `item-${added}`]);
  };
  const toggleFooter = () => setShowFooter((visible) => !visible);

  return (
    <row
      id="root"
      class={clsx("panel", items().length > 2 && "panel--wide")}
      gap={8}
    >
      <text id="count">Count: {items().length}</text>
      <For each={items()}>
        {(item, index) => (
          <Card title={item} index={index()} highlighted={items().length > 2}>
            <text class="card__label">{item.toUpperCase()}</text>
          </Card>
        )}
      </For>
      <Show when={showFooter()} fallback={<text id="empty">No footer</text>}>
        <text id="footer">Footer</text>
      </Show>
      <box id="add" class="button" onClick={addItem}>
        <text>Add item</text>
      </box>
      <box id="toggle" class="button" onClick={toggleFooter}>
        <text>Toggle footer</text>
      </box>
    </row>
  );
}

export default Scene;
