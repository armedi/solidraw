import { createSignal, For } from "solid-js";
import type { Color } from "solidraw";

export const name = "Plans";

type Plan = { name: string; seats: number; price: number; status: string; tone: Color };

export default function Plans() {
  const [plans] = createSignal<Plan[]>([
    { name: "Starter", seats: 3, price: 0, status: "Active", tone: "green" },
    { name: "Team", seats: 25, price: 49, status: "Popular", tone: "blue" },
    { name: "Enterprise", seats: 500, price: 499, status: "Beta", tone: "orange" },
  ]);
  const seats = () => plans().reduce((sum, plan) => sum + plan.seats, 0);
  return (
    <frame id="page" title="Plans" pad={32} gap={24}>
      <table
        id="plans"
        striped
        columns={[
          { label: "Plan", w: 160 },
          { label: "Status", w: 120, align: "center" },
          { label: "Seats", w: 80, align: "end", font: "mono" },
          { label: "Price", w: 100, align: "end", font: "mono" },
        ]}
      >
        <For each={plans()}>
          {(plan) => (
            <tr id={`plan-${plan.name.toLowerCase()}`}>
              <text>{plan.name}</text>
              <row justify="center" align="center">
                <box shape="pill" fill={plan.tone} pad={[2, 10]}>
                  <text size="s">{plan.status}</text>
                </box>
              </row>
              <text>{plan.seats}</text>
              <text>${plan.price}</text>
            </tr>
          )}
        </For>
        <tr id="totals" footer>
          <text colSpan={2}>Total seats</text>
          <text>{seats()}</text>
          <text>/ month</text>
        </tr>
      </table>
    </frame>
  );
}
