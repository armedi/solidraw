import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { svgToParts, type MermaidPart } from "../src/mermaid/svg-to-parts.ts";

function partsOf(svg: string): MermaidPart[] {
  const { document } = parseHTML(svg);
  const el = document.querySelector("svg");
  if (!el) throw new Error("svg missing");
  return svgToParts(el);
}

function flat(parts: MermaidPart[]): MermaidPart[] {
  const out: MermaidPart[] = [];
  const walk = (list: MermaidPart[]) => {
    for (const p of list) {
      out.push(p);
      walk(p.children);
    }
  };
  walk(parts);
  return out;
}

function byText(parts: MermaidPart[], text: string) {
  return flat(parts).find((p) => p.text === text || p.props.name === text);
}

describe("svgToParts", () => {
  it("maps flowchart nodes, a dashed bound arrow, and a cluster frame", () => {
    const parts = partsOf(`<svg id="demo" viewBox="0 0 300 140">
      <style>
        .node rect, .node polygon { fill: #ECECFF; stroke: #9370DB; stroke-width: 1px; }
        .flowchart-link { stroke: #333; fill: none; }
        .cluster rect { fill: #ffffde; stroke: #aaaa33; }
      </style>
      <g class="clusters">
        <g class="cluster" id="grp">
          <rect x="8" y="8" width="280" height="120" />
          <g class="cluster-label"><span class="nodeLabel">Cluster</span></g>
        </g>
      </g>
      <g class="nodes">
        <g class="node" id="flowchart-A-0" transform="translate(60,70)">
          <rect x="-36" y="-22" width="72" height="44" />
          <g class="label"><span class="nodeLabel">Start</span></g>
        </g>
        <g class="node" id="flowchart-B-1" transform="translate(200,70)">
          <polygon points="0,-34 40,0 0,34 -40,0" />
          <g class="label"><span class="nodeLabel">Decide</span></g>
        </g>
      </g>
      <g class="edgePaths">
        <path id="L_A_B_0" class="edge-pattern-dashed flowchart-link" marker-end="url(#arrow)" d="M96,70 L160,70" />
      </g>
      <g class="edgeLabels">
        <g class="edgeLabel"><g class="label" data-id="L_A_B_0"><span class="edgeLabel">yes</span></g></g>
      </g>
    </svg>`);
    const all = flat(parts);
    const start = byText(parts, "Start");
    const decide = byText(parts, "Decide");
    const frame = all.find((p) => p.tag === "frame");
    const arrow = all.find((p) => p.tag === "arrow");
    expect(start?.tag).toBe("rect");
    expect(decide?.tag).toBe("diamond");
    expect(frame?.props.name).toBe("Cluster");
    expect(frame?.children.some((c) => c.text === "Start")).toBe(true);
    expect(arrow?.props.dash).toBe("dashed");
    expect(arrow?.props.arrowheadEnd).toBe("arrow");
    expect(arrow?.text).toBe("yes");
    expect(arrow?.startBind).toBe(start?.id);
    expect(arrow?.endBind).toBe(decide?.id);
  });

  it("keeps part ids when only a label string would change on the same element id", () => {
    const svg = (label: string) => `<svg id="demo" viewBox="0 0 120 80">
      <g class="nodes">
        <g class="node" id="flowchart-A-0" transform="translate(40,40)">
          <rect x="-30" y="-16" width="60" height="32" fill="#ECECFF" stroke="#9370DB" />
          <g class="label"><span class="nodeLabel">${label}</span></g>
        </g>
      </g>
    </svg>`;
    const a = flat(partsOf(svg("Start")));
    const b = flat(partsOf(svg("Begin")));
    expect(a.map((p) => p.id)).toEqual(b.map((p) => p.id));
    expect(b.find((p) => p.tag === "rect")?.text).toBe("Begin");
  });

  it("binds sequence messages with data-from and data-to", () => {
    const parts = partsOf(`<svg id="seq" viewBox="0 0 300 200">
      <style>.messageLine0 { stroke: #333; fill: none; }</style>
      <g>
        <rect class="actor actor-top" x="40" y="10" width="80" height="40" fill="#ECECFF" stroke="#9370DB" />
        <text class="actor" x="55" y="36">User</text>
      </g>
      <g>
        <rect class="actor actor-top" x="180" y="10" width="80" height="40" fill="#ECECFF" stroke="#9370DB" />
        <text class="actor" x="200" y="36">Site</text>
      </g>
      <line class="actor-line" x1="80" y1="50" x2="80" y2="180" data-id="User" name="User" />
      <line class="actor-line" x1="220" y1="50" x2="220" y2="180" data-id="Site" name="Site" />
      <line class="messageLine0" x1="80" y1="90" x2="220" y2="90" data-from="User" data-to="Site" marker-end="url(#arrowhead)" />
      <text class="messageText" x="120" y="84">Request</text>
    </svg>`);
    const arrow = flat(parts).find((p) => p.tag === "arrow");
    expect(arrow?.startBind).toBe("actor_User");
    expect(arrow?.endBind).toBe("actor_Site");
    expect(arrow?.text).toBe("Request");
    expect(byText(parts, "User")?.tag).toBe("rect");
    expect(byText(parts, "Site")?.tag).toBe("rect");
  });

  it("turns a filled closed wedge into a draw shape and keeps its label", () => {
    const parts = partsOf(`<svg viewBox="0 0 120 120">
      <path class="pieCircle" fill="#ff8787" stroke="#e03131" d="M60,60 L110,60 A50,50 0 0 1 60,110 Z" />
      <text x="70" y="40">Dogs</text>
    </svg>`);
    const all = flat(parts);
    expect(all.some((p) => p.tag === "draw" && p.props.isClosed === true)).toBe(true);
    expect(all.some((p) => p.text === "Dogs")).toBe(true);
  });
});
