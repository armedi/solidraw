/**
 * Placeholder scene rendered when the opened project has no `src/App.tsx`.
 * Lives in the preview app so the source transform leaves it unmapped (no patching).
 */
/* @jsxImportSource solid-js */
export default function SceneMissing() {
  return (
    <frame name="No src/App.tsx" w={520} h={200}>
      <text x={40} y={80} text="Add src/App.tsx to this project." />
      <text x={40} y={120} text="Its default export is the canvas scene." fontSize="s" />
    </frame>
  );
}
