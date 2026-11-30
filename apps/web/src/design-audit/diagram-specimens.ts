/**
 * One Mermaid fence for every kind of diagram the document's renderer draws, several with colours
 * their author wrote in (`classDef`, `style`, a theme in front matter or a directive), so the audit
 * page and its contrast walk see each kind by day and by night, and across a change of theme. An
 * author may write a colour by its CSS name, in hex or as `rgb()`; the renderer reads each as the
 * page draws it, so the catalogue names most of them.
 */
export type DiagramSpecimen = { kind: string; source: string };

export let diagramSpecimens: DiagramSpecimen[] = [
	{
		kind: "flowchart",
		source: `flowchart LR
  subgraph Client
    A[Browser] -->|edits| B(Editor)
  end
  B --> C[(Store)]
  B -.-> D{{Planner}}
  C --> E>Audit]`,
	},
	{
		kind: "flowchart with authored colours",
		source: `flowchart LR
  classDef warm fill:moccasin,stroke:darkorange
  classDef cool fill:aliceblue,stroke:steelblue,color:navy
  classDef deep fill:midnightblue,stroke:navy,color:#ffffff
  classDef plain fill:#ffffff
  A[Request]:::warm --> B{Valid?}:::cool
  B -->|yes| C[(Store)]:::deep
  B -->|no| D[Reject]
  C --> E[Receipt]:::plain
  style D fill:lavenderblush,stroke:mediumvioletred
  subgraph Review
    F[Check] --> G[Approve]
  end
  style Review fill:lightyellow,stroke:goldenrod
  E --> F
  linkStyle 0 stroke:darkorange`,
	},
	{
		kind: "sequence",
		source: `sequenceDiagram
  autonumber
  participant B as Browser
  participant S as Server
  B->>S: Open document
  activate S
  Note over B,S: The room is loaded once
  alt cached
    S-->>B: Snapshot
  else cold
    S-->>B: Rebuilt state
  end
  rect rgb(230, 245, 255)
    loop Every edit
      B->>S: Update
    end
  end
  deactivate S`,
	},
	{
		kind: "class",
		source: `classDiagram
  class Room {
    +string id
    +number epoch
    +open() Plan
  }
  class Plan {
    <<interface>>
    +number revision
    +read() string
  }
  class Draft
  Room --> Plan : serves
  Room <|-- Draft
  style Draft fill:cornsilk,stroke:darkgoldenrod`,
	},
	{
		kind: "state",
		source: `stateDiagram-v2
  [*] --> Draft
  Draft --> Review : submit
  state Review {
    [*] --> Reading
    Reading --> Commenting
  }
  Review --> Draft : revise
  Review --> Approved
  Approved --> [*]
  note right of Draft : Editable by anyone
  classDef done fill:honeydew,color:darkgreen
  class Approved done`,
	},
	{
		kind: "entity relationship",
		source: `erDiagram
  CUSTOMER ||--o{ ORDER : places
  ORDER ||--|{ LINE_ITEM : contains
  CUSTOMER {
    string id PK
    string name
    string email UK
  }
  ORDER {
    int id PK
    string customer_id FK
    date placed
  }
  LINE_ITEM {
    int quantity
    float price
  }
  style ORDER fill:oldlace,stroke:goldenrod`,
	},
	{
		kind: "requirement",
		source: `requirementDiagram
  requirement contrast {
    id: 1
    text: "Words meet AA"
    risk: high
    verifymethod: test
  }
  element audit {
    type: spec
  }
  audit - verifies -> contrast
  style contrast fill:mistyrose,stroke:firebrick`,
	},
	{
		kind: "journey",
		source: `journey
  title Reviewing a document
  section Read
    Open the document: 5: Reader
    Find the diagram: 3: Reader
  section Respond
    Leave a comment: 4: Reader, Writer`,
	},
	{
		kind: "gantt",
		source: `gantt
  title Release
  dateFormat YYYY-MM-DD
  section Build
    Design   :done, d1, 2026-01-01, 3d
    Build    :active, b1, after d1, 4d
    Review   :crit, r1, after b1, 2d
  section Ship
    Release  :milestone, m1, after r1, 0d`,
	},
	{
		kind: "pie",
		source: `pie title Time spent
  "Reading" : 42
  "Writing" : 31
  "Reviewing" : 17
  "Waiting" : 10`,
	},
	{
		kind: "quadrant",
		source: `quadrantChart
  title Effort and value
  x-axis Low effort --> High effort
  y-axis Low value --> High value
  quadrant-1 Plan
  quadrant-2 Do now
  quadrant-3 Drop
  quadrant-4 Delegate
  Contrast: [0.3, 0.8]
  Motion: [0.7, 0.4]
  Themes: [0.45, 0.6]`,
	},
	{
		kind: "xy chart",
		source: `xychart-beta
  title "Edits per day"
  x-axis [Mon, Tue, Wed, Thu, Fri]
  y-axis "Edits" 0 --> 50
  bar [12, 30, 22, 41, 18]
  line [10, 25, 28, 35, 20]`,
	},
	{
		kind: "git graph",
		source: `gitGraph
  commit id: "start"
  branch feature
  checkout feature
  commit id: "theme"
  checkout main
  merge feature tag: "v1"
  commit id: "ship"`,
	},
	{
		kind: "c4",
		source: `C4Context
  title System context
  Person(reader, "Reader", "Reads documents")
  System(chopin, "Chopin", "Collaborative documents")
  System_Ext(github, "GitHub", "Repositories")
  Rel(reader, chopin, "Uses")
  Rel(chopin, github, "Reads")`,
	},
	{
		kind: "mindmap",
		source: `mindmap
  root((Document))
    Prose
      Headings
      Lists
    Drawings
      Diagrams
      Images
    Decisions`,
	},
	{
		kind: "timeline",
		source: `timeline
  title Chopin
  2025 : Editor : Comments
  2026 : Planner : Dark theme`,
	},
	{
		kind: "sankey",
		source: `sankey-beta
Readers,Comments,30
Readers,Edits,20
Edits,Published,15
Comments,Published,10`,
	},
	{
		kind: "packet",
		source: `packet-beta
  0-15: "Source port"
  16-31: "Destination port"
  32-63: "Sequence number"`,
	},
	{
		kind: "kanban",
		source: `kanban
  todo[To do]
    a[Write the brief]
  doing[Doing]
    b[Draw the diagram]
  done[Done]
    c[Open the document]`,
	},
	{
		kind: "block",
		source: `block-beta
  columns 3
  a["Browser"] b["Server"] c[("Store")]
  a --> b
  b --> c
  style c fill:honeydew,stroke:seagreen`,
	},
	{
		kind: "architecture",
		source: `architecture-beta
  group api(cloud)[API]
  service db(database)[Database] in api
  service server(server)[Server] in api
  db:L -- R:server`,
	},
	{
		kind: "radar",
		source: `radar-beta
  title Skills
  axis a["Reading"], b["Writing"], c["Drawing"]
  curve x["Ana"]{4, 3, 5}
  curve y["Ben"]{2, 5, 3}
  max 5`,
	},
	{
		kind: "treemap",
		source: `treemap-beta
"Document"
    "Prose": 40
    "Drawings"
        "Diagrams": 25
        "Images": 15`,
	},
	{
		kind: "venn",
		source: `venn-beta
  set A["Readers"]
  set B["Writers"]
  union A,B["Editors"]
  style A fill:pink`,
	},
	{
		kind: "ishikawa",
		source: `ishikawa-beta
    Unreadable diagram
    Theme
        Light fill kept
    Author
        Pastel classDef`,
	},
	{
		kind: "tree view",
		source: `treeView-beta
    packages/
        editor/
            styles.css :::highlight ## the theme
        diagrams/
    package.json`,
	},
	{
		kind: "wardley",
		source: `wardley-beta
title Documents
anchor Reader [0.95, 0.63]
component Document [0.79, 0.61]
component Diagram [0.52, 0.80]
Reader -> Document
Document -> Diagram
note "Drawn in the page's theme" [0.30, 0.49]`,
	},
	{
		kind: "cynefin",
		source: `cynefin-beta
  title Diagram contrast
  complex
    "Authored colours"
  complicated
    "Night palette"
  clear
    "Token stylesheet"
  chaotic
    "Unreadable labels"`,
	},
	{
		kind: "event modeling",
		source: `eventmodeling
tf 01 ui Document
tf 02 cmd ChangeTheme
tf 03 evt ThemeChanged
tf 04 rmo Drawing`,
	},
	{
		kind: "railroad",
		source: `railroad-ebnf-beta
title "Theme"
theme = "light" | "dark" ;`,
	},
	{
		kind: "authored theme",
		source: `---
config:
  theme: forest
---
flowchart LR
  A[Forest theme] --> B[(Its own fills)]
  B --> C{Readable?}`,
	},
	{
		kind: "authored theme variables",
		source:
			`%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#ffcccc", "primaryTextColor": "#333333", "lineColor": "#999999"}}}%%
erDiagram
  ROOM ||--o{ EDIT : holds
  ROOM {
    string id PK
    int epoch
  }`,
	},
];

/** The catalogue as one document: each kind under its name, then its fence. */
export let diagramSpecimenDocument =
	diagramSpecimens.map(({ kind, source }) =>
		`#### ${kind[0]!.toUpperCase()}${kind.slice(1)}\n\n\`\`\`mermaid\n${source}\n\`\`\``
	).join("\n\n") + "\n";
