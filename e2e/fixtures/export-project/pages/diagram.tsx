export default function Diagram() {
  return (
    <mermaid x={40} y={40}>{`flowchart LR
  Start[Export start] --> Finish[Export done]`}</mermaid>
  );
}
