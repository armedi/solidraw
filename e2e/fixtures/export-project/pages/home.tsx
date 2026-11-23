export default function Home() {
  return (
    <>
      <frame id="header" name="Header" x={40} y={40} w={400} h={100}>
        <text id="title" x={16} y={24} text="Home title" />
      </frame>
      <rect x={40} y={200} w={200} h={50} color="red" fill="fill" />
      <text id="footer" x={40} y={300} text="Home footer" />
    </>
  );
}
