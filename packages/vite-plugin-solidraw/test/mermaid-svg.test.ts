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
    expect(arrow?.start?.y).toBeGreaterThan(70);
    expect(arrow?.end?.y).toBeGreaterThan(70);
    expect(byText(parts, "User")?.tag).toBe("rect");
    expect(byText(parts, "Site")?.tag).toBe("rect");
    expect(flat(parts).filter((p) => p.text === "Site")).toHaveLength(1);
  });

  it("keeps both sequence messages when they share the same actors", () => {
    const parts = partsOf(`<svg id="seq" viewBox="0 0 300 220">
      <g><rect class="actor actor-top" x="20" y="8" width="80" height="36"/><text class="actor" x="60" y="30" style="text-anchor: middle">User</text></g>
      <g><rect class="actor actor-bottom" x="20" y="180" width="80" height="36"/><text class="actor" x="60" y="202" style="text-anchor: middle">User</text></g>
      <g><rect class="actor actor-top" x="180" y="8" width="80" height="36"/><text class="actor" x="220" y="30" style="text-anchor: middle">Site</text></g>
      <g><rect class="actor actor-bottom" x="180" y="180" width="80" height="36"/><text class="actor" x="220" y="202" style="text-anchor: middle">Site</text></g>
      <line class="actor-line" x1="60" y1="44" x2="60" y2="180" data-id="User" name="User"/>
      <line class="actor-line" x1="220" y1="44" x2="220" y2="180" data-id="Site" name="Site"/>
      <line class="messageLine0" x1="60" y1="80" x2="220" y2="80" data-from="User" data-to="Site" marker-end="url(#a)"/>
      <text class="messageText" x="140" y="74">Request</text>
      <line class="messageLine1" x1="220" y1="120" x2="60" y2="120" data-from="Site" data-to="User" marker-end="url(#a)"/>
      <text class="messageText" x="140" y="114">Response</text>
    </svg>`);
    const arrows = flat(parts).filter((p) => p.tag === "arrow");
    expect(arrows.map((a) => a.text).sort()).toEqual(["Request", "Response"]);
    expect(arrows.every((a) => a.startBind && a.endBind)).toBe(true);
    expect(flat(parts).filter((p) => p.text === "User")).toHaveLength(1);
    expect(flat(parts).filter((p) => p.text === "Site")).toHaveLength(1);
  });

  it("keeps class members and sizes the node so the longest line fits", () => {
    const parts = partsOf(`<svg viewBox="0 0 200 160">
      <g class="node" id="classId-Animal-0" transform="translate(80,40)">
        <rect x="-30" y="-16" width="60" height="32" fill="#ECECFF" stroke="#9370DB"/>
        <g class="label"><span class="nodeLabel"><p>Animal</p></span></g>
        <g class="members-group"><g class="label"><span class="nodeLabel"><p>+String name</p></span></g></g>
        <g class="methods-group"><g class="label"><span class="nodeLabel"><p>+eat()</p></span></g></g>
      </g>
    </svg>`);
    const animal = flat(parts).find((p) => p.text?.includes("Animal"));
    expect(animal?.text).toContain("+String name");
    expect(animal?.text).toContain("+eat()");
    expect((animal?.w ?? 0) - 32).toBeGreaterThanOrEqual(8 * 11);
  });

  it("grows a narrow label so the word fits and separates colliding nodes", () => {
    const parts = partsOf(`<svg viewBox="0 0 80 40">
      <g class="nodes">
        <g class="node" id="flowchart-C-0" transform="translate(30,20)">
          <circle r="14" cx="0" cy="0" fill="#ECECFF" stroke="#9370DB"/>
          <g class="label"><span class="nodeLabel">Done</span></g>
        </g>
        <g class="node" id="flowchart-D-1" transform="translate(48,20)">
          <rect x="-16" y="-12" width="32" height="24" fill="#ECECFF" stroke="#9370DB"/>
          <g class="label"><span class="nodeLabel">Later</span></g>
        </g>
      </g>
    </svg>`);
    const all = flat(parts);
    const done = all.find((p) => p.text === "Done");
    const later = all.find((p) => p.text === "Later");
    expect(done?.w ?? 0).toBeGreaterThan(60);
    expect(later?.w ?? 0).toBeGreaterThan(60);
    const overlap = (a: MermaidPart, b: MermaidPart) => {
      const ax2 = a.x + (a.w ?? 0);
      const ay2 = a.y + (a.h ?? 0);
      const bx2 = b.x + (b.w ?? 0);
      const by2 = b.y + (b.h ?? 0);
      const ox = Math.min(ax2, bx2) - Math.max(a.x, b.x);
      const oy = Math.min(ay2, by2) - Math.max(a.y, b.y);
      return ox > 1 && oy > 1;
    };
    expect(overlap(done!, later!)).toBe(false);
  });

  it("keeps the outline and a title divider when fill and stroke are separate paths", () => {
    const parts = partsOf(`<svg viewBox="0 0 160 140">
      <g class="node" id="entity-USER-0">
        <path fill="#ECECFF" stroke="none" d="M10,10 H130 V110 H10 Z"/>
        <path fill="none" stroke="#9370DB" stroke-width="1.3" d="M10,10 H130 V110 H10 Z"/>
        <path fill="none" stroke="#9370DB" stroke-width="1.3" d="M10,44 H130"/>
        <g class="label"><span class="nodeLabel"><p>USER</p></span></g>
        <g class="label attribute-type"><span class="nodeLabel"><p>string</p></span></g>
        <g class="label attribute-name"><span class="nodeLabel"><p>name</p></span></g>
      </g>
    </svg>`);
    const user = flat(parts).find((p) => p.text?.includes("USER"));
    const rule = flat(parts).find((p) => p.tag === "line");
    expect(user?.props.color).not.toBe("white");
    expect(user?.props.color).toBe("violet");
    expect(user?.text).toContain("string name");
    expect(user?.props.meta).toMatchObject({ solidrawMermaidCompartment: true });
    expect(rule?.props.color).toBe("violet");
    expect((rule?.props.points as Array<{ y: number }> | undefined)?.length).toBe(2);
  });

  it("puts a single head on a relation that only has a start marker", () => {
    const parts = partsOf(`<svg id="cls" viewBox="0 0 200 200">
      <g class="nodes">
        <g class="node" id="classId-Animal-0" transform="translate(80,40)">
          <rect x="-40" y="-20" width="80" height="40" fill="#fff" stroke="#333"/>
          <g class="label"><span class="nodeLabel">Animal</span></g>
        </g>
        <g class="node" id="classId-Dog-1" transform="translate(80,140)">
          <rect x="-40" y="-20" width="80" height="40" fill="#fff" stroke="#333"/>
          <g class="label"><span class="nodeLabel">Dog</span></g>
        </g>
      </g>
      <g class="edgePaths">
        <path id="id_Animal_Dog_1" class="relation" marker-start="url(#extStart)" d="M80,60 L80,120"/>
      </g>
    </svg>`);
    const arrows = flat(parts).filter((p) => p.tag === "arrow");
    expect(arrows).toHaveLength(1);
    expect(arrows[0]?.props.kind).toBe("arc");
    expect(arrows[0]?.props.arrowheadEnd).toBe("none");
    expect(arrows[0]?.props.arrowheadStart).not.toBe("none");
    expect(arrows[0]?.startBind).toBeTruthy();
    expect(arrows[0]?.endBind).toBeTruthy();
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

  it("keeps composite state children and both transition labels", () => {
    const parts = partsOf(`<svg id="st" viewBox="0 0 160 400">
      <g class="edgePaths">
        <path id="st-edge1" class="transition" marker-end="url(#b)" d="M60,120 L50,186"/>
        <path id="st-edge2" class="transition" marker-end="url(#b)" d="M90,186 L80,120"/>
      </g>
      <g class="edgeLabels">
        <g class="edgeLabel"><g class="label" data-id="edge1"><span class="edgeLabel"><p>start</p></span></g></g>
        <g class="edgeLabel"><g class="label" data-id="edge2"><span class="edgeLabel"><p>done</p></span></g></g>
      </g>
      <g class="nodes">
        <g class="node" id="st-state-Idle-2" transform="translate(70,92)">
          <rect x="-30" y="-20" width="60" height="40"/>
          <g class="label"><span class="nodeLabel"><p>Idle</p></span></g>
        </g>
      </g>
      <g class="root" transform="translate(0, 178)">
        <g class="clusters">
          <g class="statediagram-cluster" id="st-state-Busy-3">
            <rect class="outer" x="8" y="8" width="140" height="180"/>
            <g class="cluster-label"><span class="nodeLabel"><p>Busy</p></span></g>
            <rect class="inner" x="8" y="34" width="140" height="150"/>
          </g>
        </g>
        <g class="nodes">
          <g class="node" id="st-state-Work-3" transform="translate(70,120)">
            <rect x="-30" y="-18" width="60" height="36"/>
            <g class="label"><span class="nodeLabel"><p>Work</p></span></g>
          </g>
        </g>
      </g>
    </svg>`);
    const all = flat(parts);
    const busy = all.find((p) => p.tag === "frame");
    const work = all.find((p) => p.text === "Work");
    expect(busy?.props.name).toBe("Busy");
    expect(work).toBeTruthy();
    expect(busy?.children.some((c) => c.text === "Work")).toBe(true);
    expect(all.filter((p) => p.tag === "rect" && !p.text).length).toBe(0);
    const labels = all.filter((p) => p.tag === "arrow").map((p) => p.text).sort();
    expect(labels).toEqual(["done", "start"]);
  });

  it("drops geometry far outside the viewBox and ignores title tooltips", () => {
    const parts = partsOf(`<svg viewBox="0 0 220 100">
      <rect class="task" id="task-a" x="20" y="30" width="120" height="28"/>
      <text class="taskText" x="40" y="48">Task A</text>
      <line class="today" x1="80000" y1="0" x2="80000" y2="90"/>
      <circle class="actor-0" cx="30" cy="30" r="7"><title>Me</title></circle>
    </svg>`);
    const all = flat(parts);
    expect(all.some((p) => (p.x ?? 0) > 1000 || (p.w ?? 0) > 1000)).toBe(false);
    expect(all.some((p) => p.text === "Me")).toBe(false);
    expect(all.find((p) => p.tag === "ellipse")?.w ?? 0).toBeLessThan(30);
    expect(all.some((p) => p.text === "Task A")).toBe(true);
  });

  it("draws a marker-less curved branch as a line", () => {
    const parts = partsOf(`<svg viewBox="0 0 160 120">
      <path class="arrow arrow1" d="M 10 10 L 10 60 A 20 20 0 0 0 30 80 L 90 80"/>
      <circle class="commit" cx="10" cy="10" r="8"/>
      <circle class="commit" cx="90" cy="80" r="8"/>
    </svg>`);
    const all = flat(parts);
    expect(all.some((p) => p.tag === "line")).toBe(true);
    expect(all.some((p) => p.tag === "arrow")).toBe(false);
  });
});
