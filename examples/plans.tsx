import { For } from "solid-js";

export const name = "Plans";

const plans = [
  { name: "Starter", seats: "3", price: "$0" },
  { name: "Team", seats: "25", price: "$49" },
];

export default function Plans() {
  return (
    <frame id="page" pad={32} gap={24}>
      <text id="heading" size="xl" weight="bold">Plans</text>
      <row id="highlights" gap={16}>
        <box id="monthly" fill="blue">
          <text>Billed monthly</text>
        </box>
        <box id="cancel" fill="green">
          <text>Cancel any time</text>
        </box>
      </row>
      <table
        id="plans"
        stroke="gray"
        striped
        columns={[
          { label: "Plan" },
          { label: "Seats", align: "end" },
          { label: "Price", align: "end" },
        ]}
      >
        <For each={plans}>
          {(plan) => (
            <tr>
              <text>{plan.name}</text>
              <text align="end">{plan.seats}</text>
              <text align="end">{plan.price}</text>
            </tr>
          )}
        </For>
        <tr footer>
          <text colSpan={3}>Prices exclude tax</text>
        </tr>
      </table>
    </frame>
  );
}
