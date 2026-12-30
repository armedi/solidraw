export const name = "Architecture";

export default function Architecture() {
  return (
    <frame id="system" title="Architecture" pad={32} gap={24}>
      <row id="layers" gap={96} align="center">
        <box id="client" fill="blue">
          <text>Client</text>
        </box>
        <col id="services" gap={12}>
          <box id="api">
            <text>API</text>
          </box>
          <box id="worker">
            <text>Worker</text>
          </box>
        </col>
        <box id="db" shape="cylinder">
          <text>Database</text>
        </box>
      </row>
      <arrow from="client" to="api" label="request" />
      <arrow from="worker" to="db" label="query" />
    </frame>
  );
}
