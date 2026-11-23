export const name = "About Us";

export default function About() {
  return (
    <frame id="hero" name="Hero" x={20} y={20} w={300} h={120}>
      <rect x={16} y={16} w={80} h={40} color="green" fill="fill" />
      <text id="footer" x={16} y={80} text="About footer" />
    </frame>
  );
}
