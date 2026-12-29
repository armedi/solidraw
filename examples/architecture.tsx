export const name = "Architecture";

export default function Architecture() {
  return (
    <flow id="system" direction="right" pad={32}>
      <box id="client" label="Client" />
      <col id="services" gap={12}>
        <box id="api" label="API" />
        <box id="worker" label="Worker" />
      </col>
      <box id="db" shape="cylinder" label="Database" />
      <arrow from="client" to="services" label="request" />
      <arrow from="services" to="db" label="query" />
    </flow>
  );
}
