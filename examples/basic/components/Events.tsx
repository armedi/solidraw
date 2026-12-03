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
        onClick={() => setClicks((c) => c + 1)}
      >{`Clicks ${clicks()}`}</rect>
      <rect
        x={240}
        y={40}
        w={170}
        h={90}
        color="violet"
        fill="semi"
        on:click={() => setColon((c) => c + 1)}
      >{`Colon ${colon()}`}</rect>
      <rect
        x={430}
        y={40}
        w={170}
        h={90}
        color="green"
        fill="semi"
        onClick={[(amount: number, _event: SolidrawPointerEvent) => setArrayN((c) => c + amount), 5]}
      >{`Array ${arrayN()}`}</rect>
      <rect
        x={620}
        y={40}
        w={160}
        h={90}
        color="orange"
        fill="semi"
        onclick={() => setLower((c) => c + 1)}
      >{`Lower ${lower()}`}</rect>
      <rect
        x={800}
        y={40}
        w={160}
        h={90}
        color={hover() ? "orange" : "light-blue"}
        fill="solid"
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
      >{hover() ? "in" : "out"}</rect>

      <frame name="Bubble" x={40} y={160} w={340} h={180} color="blue" onClick={() => setBubbleFrame((n) => n + 1)}>
        <rect
          x={24}
          y={48}
          w={180}
          h={80}
          color="yellow"
          fill="semi"
          onClick={() => setBubbleChild((n) => n + 1)}
        >{`Bubble ${bubbleChild()}/${bubbleFrame()}`}</rect>
      </frame>
      <frame name="Stop" x={400} y={160} w={360} h={180} color="red" onClick={() => setStopFrame((n) => n + 1)}>
        <rect
          x={24}
          y={48}
          w={200}
          h={80}
          color="light-red"
          fill="semi"
          onClick={(e) => {
            e.stopPropagation();
            setStopChild((n) => n + 1);
          }}
        >{`Stop ${stopChild()}/${stopFrame()}`}</rect>
      </frame>
      <group x={800} y={180} onClick={() => setGroupN((n) => n + 1)}>
        <rect
          x={0}
          y={0}
          w={150}
          h={80}
          color="light-violet"
          fill="semi"
          onClick={() => setGroupChild((n) => n + 1)}
        >{`Group ${groupChild()}/${groupN()}`}</rect>
      </group>

      <rect
        x={40}
        y={380}
        w={170}
        h={80}
        color="grey"
        fill="semi"
        onPointerDown={(e) => {
          e.preventDefault();
        }}
      >No select</rect>
      <rect
        x={230}
        y={380}
        w={160}
        h={80}
        color="black"
        fill="semi"
        onDblClick={() => setDbl((n) => n + 1)}
      >Double</rect>
      <text x={410} y={400} color="black">{`Dbl ${dbl()}`}</text>

      <rect
        x={560}
        y={380}
        w={200}
        h={120}
        color="black"
        fill="semi"
        onClick={() => setBack((n) => n + 1)}
      >{`Back ${back()}`}</rect>
      <rect
        x={620}
        y={410}
        w={80}
        h={50}
        color="yellow"
        fill="solid"
        onClick={() => setTop((n) => n + 1)}
      >{`Top ${top()}`}</rect>

      <rect
        x={40}
        y={520}
        w={180}
        h={80}
        color="light-blue"
        fill="semi"
        onDragStart={(e) => setDragStart(`${Math.round(e.x)},${Math.round(e.y)}`)}
        onDrag={() => setMoves((n) => n + 1)}
        onDragEnd={(e) => setDragEnd(`${Math.round(e.x)},${Math.round(e.y)}`)}
      >Drag</rect>
      <text x={240} y={545} w={420} color="black">{`drag ${moves()} ${dragStart()} ${dragEnd()}`}</text>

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
      <text x={360} y={680} w={560} color="black">{`Diagram ${diagramClicks()} ${diagramHover() ? "in" : "out"} ${diagramPart()}`}</text>
    </>
  );
}
