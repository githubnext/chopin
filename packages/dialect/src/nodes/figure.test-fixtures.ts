/**
 * Documents as Chopin saved them before figures had captions of their own, exported by `main` at
 * facae5619: every node type the dialect accepts, and a plan that captions its figures with the
 * paragraph after them, in a callout, in columns and at the top level.
 */
export const SAVED_BEFORE_CAPTIONS: readonly string[] = [
	`# Title

Text with **bold**, _italic_, ~~struck~~, \`code\`, a [link](https://example.com),
an ![image](https://example.com/x.png) and $a + b$ inline math.
A hard break precedes this line.

Inline <Image src="https://example.com/inline.png" alt="Inline" width="180" /> here.

<Image src="https://example.com/sized.png" alt="Sized" width="320" />

---

> Quoted.

- [ ] one
- [ ] a task

1. first

\`\`\`js title="a.js"
let x = 1;
\`\`\`

$$
E = mc^2
$$

| a | b |
| - | - |
| 1 | 2 |

A reference[^01K0N4V4E7Y6P4MJ5WD8XZF3B2] and <Underline>x</Underline> inline.

[^01K0N4V4E7Y6P4MJ5WD8XZF3B2]: The note.

<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note">
  Inside.

  <Image src="https://example.com/callout.png" alt="Callout" width="240" />
</Callout>

<Tabs id="01K0N4TR8K7JGM4R1J7PW4R8YJ">
  <Tab id="01K0N4V4E7Y6P4MJ5WD8XZF3B2" label="One">
    Tab body.
  </Tab>
</Tabs>

<Columns id="01K0N4W3B7P27CBAEC7A8C8WEB">
  <Column id="01K0N4W3B7P27CBAEC7A8C8WEC">
    Left side.

    <Image src="/images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png" alt="Hosted" width="280" />
  </Column>

  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">
    Right side.
  </Column>
</Columns>

<Research id="8f4d193b-2018-4977-b404-0092bb911676" />

<Investigation id="2b7e0c4a-5f1d-4e2a-9c3b-7d8e9f0a1b2c" />

<Experiment id="01K0N4W3B7P27CBAEC7A8C8WEH" experiment="investigation-one" view="table" />

<Questionnaire id="01K0N4W3B7P27CBAEC7A8C8WEE">
  <Question id="01K0N4W3B7P27CBAEC7A8C8WEF" header="Choice" prompt="Choose one" multiple="false">
    <Option id="01K0N4W3B7P27CBAEC7A8C8WEG" label="Yes" />

    <Answer value="Yes" />
  </Question>
</Questionnaire>

<Decision id="01K0N4X2M5R8T3VQ7YB6ZC4DEF" quote="Cached for 60 seconds." by="ana" at="2026-07-28T10:14:00Z">
  <Note by="ana" text="Too long; the data changes every 10s." />
</Decision>
`,
	`# Pages API

| Author(s) | Tags               |
| --------- | ------------------ |
| alex      | \`infra\`, \`backend\` |

## Summary

- **What it does:** the pages API lets an editor list, create, and delete the site's pages.
- **What it relies on:** Axum and SQLite; see the [glossary](#glossary).

## Endpoints

### \`DELETE /api/pages/{id}\` → [\`delete_page\`](src/pages/http.rs#L246-L269)

\`\`\`mermaid
---
title: An editor deletes p1 twice
---
stateDiagram-v2
    state "Deleted with 204" as D204
    [*] --> D204: the delete removes one row
\`\`\`

**Caption:** An editor deletes p1, then deletes p1 again. The first delete gets 204; the second gets 404 and changes nothing.

#### Deleting removes only the named page

\`\`\`gherkin
@access
Scenario: deleting p1 twice
  Given p1 exists
  When  an editor deletes p1 twice
  Then  the first gets 204 and the second 404
\`\`\`

<Callout id="01K0N4W3B7P27CBAEC7A8C8WEE" type="note" title="See the handler" fold="1">
  [\`http.rs:246-269\`](src/pages/http.rs#L246-L269)

  \`\`\`rust
  pub async fn delete_page(id: String) -> Response {
      remove(id).await
  }
  \`\`\`

  **Caption:** _What every delete does._
</Callout>

![The admin page](https://example.com/admin.png)

_Figure 1: the editor's list shows pages newest first._

<Columns id="01K0N4W3B7P27CBAEC7A8C8WEB">
  <Column id="01K0N4W3B7P27CBAEC7A8C8WEC">
    ![Before](https://example.com/before.png)

    The list before the delete.
  </Column>

  <Column id="01K0N4W3B7P27CBAEC7A8C8WED">
    ![After](https://example.com/after.png)

    The list after it, with p1 gone.
  </Column>
</Columns>

## Glossary

<Callout id="01K0N4W3B7P27CBAEC7A8C8WEF" type="note" title="Glossary" fold="1">
  **Handler**: the code that answers each request.

  **Store**: the database the handler reads and writes.
</Callout>
`,
];
