import { createSignal } from "solid-js";
import type { SolidrawPointerEvent } from "solidraw/jsx";

/**
 * Shape events on the Events page.
 *
 * `onClick` / `onclick` / `on:click` and `onClick={[fn, data]}` follow Solid:
 * the array form calls `fn(data, event)`. `onDragStart` / `onDrag` / `onDragEnd`
 * are select-tool drags (page coordinates), not HTML5 drag-and-drop.
 * Clicks bubble to ancestor frames and groups; `stopPropagation` cuts that
 * short. `preventDefault` on pointerdown skips selection.
 */
export default function Events() {
  const [clicks, setClicks] = createSignal(0);
  const [colon, setColon] = createSignal(0);
  const [arrayN, setArrayN] = createSignal(0);
  const [lower, setLower] = createSignal(0);
  const [hover, setHover] = createSignal(false);
  const [bubbleChild, setBubbleChild] = createSignal(0);
  const [bubbleFrame, setBubbleFrame] = createSignal(0);
  const [stopChild, setStopChild] = createSignal(0);
  const [stopFrame, setStopFrame] = createSignal(0);
  const [groupChild, setGroupChild] = createSignal(0);
  const [groupN, setGroupN] = createSignal(0);
  const [dbl, setDbl] = createSignal(0);
  const [top, setTop] = createSignal(0);
  const [back, setBack] = createSignal(0);
  const [moves, setMoves] = createSignal(0);
  const [dragStart, setDragStart] = createSignal("");
  const [dragEnd, setDragEnd] = createSignal("");
  const [diagramClicks, setDiagramClicks] = createSignal(0);
  const [diagramPart, setDiagramPart] = createSignal("");
  const [diagramHover, setDiagramHover] = createSignal(false);

  return (
    <>
      <rect
        x={40}
        y={40}
        w={180}
        h={90}
        color="blue"
        fill="semi"
        text={`Clicks ${clicks()}`}
        onClick={() => setClicks((c) => c + 1)}
      />
      <rect
        x={240}
        y={40}
        w={170}
        h={90}
        color="violet"
        fill="semi"
        text={`Colon ${colon()}`}
        on:click={() => setColon((c) => c + 1)}
      />
      <rect
        x={430}
        y={40}
        w={170}
        h={90}
        color="green"
        fill="semi"
        text={`Array ${arrayN()}`}
        onClick={[(amount: number, _event: SolidrawPointerEvent) => setArrayN((c) => c + amount), 5]}
      />
      <rect
        x={620}
        y={40}
        w={160}
        h={90}
        color="orange"
        fill="semi"
        text={`Lower ${lower()}`}
        onclick={() => setLower((c) => c + 1)}
      />
      <rect
        x={800}
        y={40}
        w={160}
        h={90}
        color={hover() ? "orange" : "light-blue"}
        fill="solid"
        text={hover() ? "in" : "out"}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
      />

      <frame name="Bubble" x={40} y={160} w={340} h={180} color="blue" onClick={() => setBubbleFrame((n) => n + 1)}>
        <rect
          x={24}
          y={48}
          w={180}
          h={80}
          color="yellow"
          fill="semi"
          text={`Bubble ${bubbleChild()}/${bubbleFrame()}`}
          onClick={() => setBubbleChild((n) => n + 1)}
        />
      </frame>
      <frame name="Stop" x={400} y={160} w={360} h={180} color="red" onClick={() => setStopFrame((n) => n + 1)}>
        <rect
          x={24}
          y={48}
          w={200}
          h={80}
          color="light-red"
          fill="semi"
          text={`Stop ${stopChild()}/${stopFrame()}`}
          onClick={(e) => {
            e.stopPropagation();
            setStopChild((n) => n + 1);
          }}
        />
      </frame>
      <group x={800} y={180} onClick={() => setGroupN((n) => n + 1)}>
        <rect
          x={0}
          y={0}
          w={150}
          h={80}
          color="light-violet"
          fill="semi"
          text={`Group ${groupChild()}/${groupN()}`}
          onClick={() => setGroupChild((n) => n + 1)}
        />
      </group>

      <rect
        x={40}
        y={380}
        w={170}
        h={80}
        color="grey"
        fill="semi"
        text="No select"
        onPointerDown={(e) => {
          e.preventDefault();
        }}
      />
      <rect
        x={230}
        y={380}
        w={160}
        h={80}
        color="black"
        fill="semi"
        text="Double"
        onDblClick={() => setDbl((n) => n + 1)}
      />
      <text x={410} y={400} text={`Dbl ${dbl()}`} color="black" />

      <rect
        x={560}
        y={380}
        w={200}
        h={120}
        color="black"
        fill="semi"
        text={`Back ${back()}`}
        onClick={() => setBack((n) => n + 1)}
      />
      <rect
        x={620}
        y={410}
        w={80}
        h={50}
        color="yellow"
        fill="solid"
        text={`Top ${top()}`}
        onClick={() => setTop((n) => n + 1)}
      />

      <rect
        x={40}
        y={520}
        w={180}
        h={80}
        color="light-blue"
        fill="semi"
        text="Drag"
        onDragStart={(e) => setDragStart(`${Math.round(e.x)},${Math.round(e.y)}`)}
        onDrag={() => setMoves((n) => n + 1)}
        onDragEnd={(e) => setDragEnd(`${Math.round(e.x)},${Math.round(e.y)}`)}
      />
      <text x={240} y={545} w={420} text={`drag ${moves()} ${dragStart()} ${dragEnd()}`} color="black" />

      <mermaid
        x={40}
        y={660}
        onClick={(e) => {
          setDiagramClicks((n) => n + 1);
          setDiagramPart(`${e.shapeKey}|${e.targetShapeKey}`);
        }}
        onPointerEnter={() => setDiagramHover(true)}
        onPointerLeave={() => setDiagramHover(false)}
      >{`flowchart LR
  A[Alpha] --> B[Beta]`}</mermaid>
      <text x={360} y={680} w={560} text={`Diagram ${diagramClicks()} ${diagramHover() ? "in" : "out"} ${diagramPart()}`} color="black" />
    </>
  );
}
