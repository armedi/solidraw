/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";

/**
 * Mermaid syntax rendered locally by Pele.
 * Each `<mermaid>` is one diagram object at x/y, sized by its natural layout.
 */
export default function DiagramsPage() {
  return (
    <>
      <mermaid x={40} y={40}>{`flowchart LR
  A[Start] --> B{Decide}
  B -->|yes| C((Done))
  B -.->|no| D([Later])
  C --> E{{Hex}}
  subgraph grp [Cluster]
    E --> F[/Para/]
  end`}</mermaid>

      <mermaid x={1100} y={40}>{`sequenceDiagram
  actor User
  participant Site
  User->>Site: Request
  Site-->>User: Response
  Note right of Site: saved`}</mermaid>

      <mermaid x={2100} y={40}>{`classDiagram
  class Animal {
    +String name
    +eat()
  }
  class Dog {
    +bark()
  }
  Animal <|-- Dog`}</mermaid>

      <mermaid x={3100} y={40}>{`stateDiagram-v2
  [*] --> Idle
  Idle --> Busy: start
  Busy --> Idle: done
  state Busy {
    [*] --> Work
  }`}</mermaid>

      <mermaid x={40} y={780}>{`erDiagram
  USER ||--o{ ORDER : places
  ORDER ||--|{ ITEM : contains
  USER {
    string name
    int id
  }
  ORDER {
    int id
    string status
  }`}</mermaid>

      <mermaid x={1100} y={780}>{`journey
  title My day
  section Morning
    Coffee: 5: Me
  section Night
    Sleep: 5: Me`}</mermaid>

      <mermaid x={2100} y={780}>{`gantt
  title Plan
  dateFormat YYYY-MM-DD
  section Work
  Task A :a1, 2024-01-01, 3d
  Task B :after a1, 2d`}</mermaid>

      <mermaid x={3100} y={780}>{`pie showData
  title Pets
  "Dogs" : 40
  "Cats" : 35
  "Birds" : 25`}</mermaid>

      <mermaid x={40} y={1560}>{`quadrantChart
  title Reach
  x-axis Low --> High
  y-axis Low --> High
  quadrant-1 Do
  quadrant-2 Plan
  quadrant-3 Drop
  quadrant-4 Delegate
  Item A: [0.35, 0.62]
  Item B: [0.72, 0.8]`}</mermaid>

      <mermaid x={1100} y={1560}>{`requirementDiagram
  requirement req1 {
    id: "1"
    text: "the system shall login"
    risk: low
    verifymethod: test
  }
  element user_sys {
    type: "system"
  }
  user_sys - satisfies -> req1`}</mermaid>

      <mermaid x={2100} y={1560}>{`gitGraph
  commit id: "init"
  branch develop
  checkout develop
  commit id: "work"
  checkout main
  merge develop`}</mermaid>

      <mermaid x={3100} y={1560}>{`C4Context
  title System Context
  Person(user, "User", "A person")
  System(sys, "System", "Does things")
  Rel(user, sys, "Uses")`}</mermaid>

      <mermaid x={40} y={2360}>{`mindmap
  root((Idea))
    Branch
      Leaf
    Other`}</mermaid>

      <mermaid x={1100} y={2360}>{`timeline
  title History
  2020 : Start
  2022 : Grow
  2024 : Ship`}</mermaid>

      <mermaid x={2100} y={2360}>{`sankey
A,B,10
B,C,8
A,C,2`}</mermaid>

      <mermaid x={3100} y={2360}>{`xychart
  title "Sales"
  x-axis [jan, feb, mar]
  y-axis "Revenue" 0 --> 100
  bar [20, 50, 80]
  line [15, 40, 70]`}</mermaid>

      <mermaid x={40} y={3160}>{`block
  columns 2
  A B
  C["Block C"]
  A --> C`}</mermaid>

      <mermaid x={1100} y={3160}>{`packet
  title Packet
  0-15: "Source"
  16-31: "Dest"`}</mermaid>

      <mermaid x={2100} y={3160}>{`kanban
  Todo
    Task A
  Doing
    Task C
  Done
    Task D`}</mermaid>

      <mermaid x={3100} y={3160}>{`architecture-beta
  group api(cloud)[API]
  service db(database)[Database] in api
  service srv(server)[Server] in api
  db:R -- L:srv`}</mermaid>

      <mermaid x={40} y={3960}>{`radar-beta
  title Scores
  axis Speed, Power, Aim
  curve hero{3, 4, 5}
  curve foe{2, 5, 3}`}</mermaid>

      <mermaid x={1100} y={3960}>{`treemap
"Category"
  "Alpha": 40
  "Beta": 25
  "Gamma": 15`}</mermaid>

      <mermaid x={2100} y={3960}>{`ishikawa
  Problem
    People
      Training
    Process
      Delay`}</mermaid>

      <mermaid x={3100} y={3960}>{`swimlane-beta LR
  subgraph Customer
    request[Request service]
  end
  subgraph Support
    triage[Triage request]
  end
  request --> triage`}</mermaid>

      <mermaid x={40} y={4760}>{`venn-beta
  set Dogs [1, 2]
  set Cats [2, 3]`}</mermaid>

      <mermaid x={1100} y={4760}>{`wardley-beta
  title Tea shop
  component Cup [0.6, 0.7]
  component Tea [0.4, 0.55]
  Tea->Cup`}</mermaid>

      <mermaid x={2100} y={4760}>{`treeView-beta
  "src"
    "index.ts"
    "app.ts"`}</mermaid>

      <mermaid x={3100} y={4760}>{`eventmodeling
  tf 01 ui CartUI
  tf 02 cmd AddItem
  tf 03 evt ItemAdded`}</mermaid>

      <mermaid x={40} y={5560}>{`cynefin-beta
  title Incident Response
  complex
    "Investigate root cause"
  complicated
    "Expert review"
  clear
    "Restart service"
  chaotic
    "Page on-call"`}</mermaid>

      <mermaid x={1100} y={5560}>{`railroad-ebnf-beta
expr ::= term ("+" term)* ;`}</mermaid>

      <mermaid x={2100} y={5560}>{`flowchart TB
  DELETE_ME_NODE[Remove me]`}</mermaid>
    </>
  );
}
