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
      <table id="plans" stroke="gray">
        <thead>
          <tr><th>Plan</th><th align="end">Seats</th><th align="end">Price</th></tr>
        </thead>
        <tbody>
          <For each={plans}>
            {(plan) => (
              <tr>
                <td>{plan.name}</td>
                <td align="end">{plan.seats}</td>
                <td align="end">{plan.price}</td>
              </tr>
            )}
          </For>
          <tr>
            <td colSpan={3}>Prices exclude tax</td>
          </tr>
        </tbody>
      </table>
    </frame>
  );
}
