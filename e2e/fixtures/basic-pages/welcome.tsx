/** @solidraw-page-id solidraw-e2e000000000002 */
export const name = "Welcome Board";
/** Second file page — multi-page switching demos. */
export default function WelcomePage() {
  return (
    <frame name="Welcome" w={520} h={360}>
      <text x={40} y={60} text="Welcome page" />
      <rect x={40} y={100} w={180} h={100} color="green" fill="semi" />
    </frame>
  );
}
