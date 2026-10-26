/** @solidraw-page-id solidraw-e2e000000000003 */
import Badge from "../../../../examples/basic/components/Badge";

/** Folder-style page entry (`pages/nested/index.tsx`). */
export default function NestedPage() {
  return (
    <frame name="Nested" w={480} h={320}>
      <text x={32} y={48} text="Nested page folder" />
      <Badge />
    </frame>
  );
}
