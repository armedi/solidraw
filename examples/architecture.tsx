export const name = "Architecture";

const requestPath = `
  flowchart LR
    web[Web app] --> api[API]
    mobile[Mobile app] --> api
    api --> db[(Postgres)]
    api --> queue[[Job queue]]
    queue --> worker[Worker]
`;

const highlightApi = `
  :scope { --pele-accent: #7c3aed; }
  .pele-node[data-id="api"] rect {
    fill: #ede9fe;
    stroke: var(--pele-accent);
    stroke-width: 2px;
  }
  .pele-node[data-id="api"] text { fill: #4c1d95; }
`;

export default function Architecture() {
  return (
    <frame id="system" title="Architecture" pad={32} gap={24}>
      <mermaid id="request-path" css={highlightApi}>{requestPath}</mermaid>
      <row id="responsibilities" gap={16} align="stretch">
        <box id="api-role" fill="violet" pad={16} align="start">
          <col gap={4}>
            <text weight="bold">API</text>
            <text>Auth, validation, reads</text>
          </col>
        </box>
        <box id="worker-role" fill="green" pad={16} align="start">
          <col gap={4}>
            <text weight="bold">Worker</text>
            <text>Email, exports, billing</text>
          </col>
        </box>
      </row>
      <note id="entry-note" anchor="system" side="right" title="Single entry point">
        <text>Every client goes through the API.</text>
      </note>
    </frame>
  );
}
