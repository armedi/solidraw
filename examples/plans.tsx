import { For } from "solid-js";

export const name = "Plans";

const plans = [
  { name: "Starter", seats: "3", price: "$0" },
  { name: "Team", seats: "25", price: "$49" },
];

export default function Plans() {
  return (
    <col id="page" gap={24} pad={32}>
      <text id="heading" size="xl" weight="bold">Plans</text>
      <row id="highlights" gap={16}>
        <box id="monthly" fill="blue" label="Billed monthly" />
        <box id="cancel" fill="green" label="Cancel any time" />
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
    </col>
  );
}
