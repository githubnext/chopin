# Design Jev questions

Use this reference to write or fix one question at a time. For combining several answers, see
[Combine and evaluate Jev judgments](composition-and-evaluation.md).

## Use state as evidence

Supply the records, identities, relationships, policy, and current facts needed for
the judgment. Keep relevant context together; remove unrelated history. Named fields
make the target explicit and let code replace evidence without rewriting the question.
A string is sufficient for one simple input. Current facts should come from the
application's records or retrieved sources. See [State](https://docs.typesafe.ai/concepts/state).

For conversation interpretation, preserve who said what, ordering, and the passage or
proposal being discussed. A sentence such as “that works” needs its referent. Splitting
the questions is useful; stripping away the evidence that connects them is not.

## One question, one useful meaning

Define the property before the threshold or resulting action. “Is this worth doing?”
mixes intent, relevance, feasibility, and preferences. Separate those dimensions when
the application needs to inspect or change them independently. A narrow relational
question such as “Does this message withdraw the earlier proposal?” can still require
several messages. See [the building guide](https://docs.typesafe.ai/concepts/how-to-build-with-system-one).

Separate inference from policy: ask whether someone requests a change; let code check
their permissions and decide whether the workflow can apply it. An inferred request
is not a new authorization grant. This is an engineering boundary, not a Jev capability.

## Instructions and criteria

Question IDs match questions to returned answers. Don't rely on a key named
`requests_refund` to explain the question. State the complete judgment in `instructions`.
Include Choice option descriptions in `criteria`. Describe what distinguishes neighboring
options, including boundaries and representative examples.

Refer to fields that exist in `state`. For example, ask “Does `conversation.latest.text` ask
to change `proposal`?” rather than “Does this want that?”

Chopin accepts a string for `instructions`, a map from option keys to strings for Choice criteria,
and a string list for Score criteria. For Noul, omit `criteria` for Yes and No or provide the
`true` and `false` descriptions. Put supporting examples or records in `state`.

## Match the primitive to the semantics

- **Choice:** one mutually exclusive result. Include `none`, `other`, or `insufficient`
  when that is a real answer. Adding an option changes the comparison; evaluate it.
- **Noul:** a condition with probability of yes. For multiple labels that may all apply,
  ask one Noul per label. Define what counts as true/false when the boundary is unclear.
  A low value means probably false, not an unreliable answer. See
  [Noul](https://docs.typesafe.ai/primitives/noul).
- **Score:** intensity or degree on ordered levels. Describe observable situations,
  not just “poor / good / great.” Each level must be interpretable on its own. With
  three levels, Chopin accepts a score from `0` to `2`, including fractional values.
  Use comparable criteria when ranking items. Choose as many levels as you can
  distinguish in your evidence.

## Interpret a document discussion

The following JSON object is a `JevRequest` for Chopin's `Decide` function. The example illustrates
request shape, not evaluated question wording or thresholds:

```json
{
	"state": {
		"proposal": { "id": "p7", "text": "Export reports as CSV." },
		"conversation": {
			"previous": { "author": "Lee", "text": "Does CSV export work for you?" },
			"latest": { "author": "Sam", "text": "Yes, but only for the filtered rows." }
		}
	},
	"questions": {
		"intent": {
			"type": "choice",
			"instructions": "What stance does `conversation.latest.text` take on `proposal`, given `conversation.previous.text`?",
			"criteria": {
				"accept": "Accepts the proposal as written, without changing its scope.",
				"amend": "Proposes a condition or scope change to the proposal.",
				"reject": "Declines or withdraws the proposal.",
				"none": "No clear stance toward this proposal can be established."
			}
		},
		"filtered_scope": {
			"type": "noul",
			"instructions": "Does `conversation.latest.text` limit the CSV export in `proposal` to filtered rows?"
		}
	}
}
```

Here is an example of the result's `answers` object. The probabilities illustrate the shape; they
aren't expected values for a live request:

```json
{
	"intent": {
		"type": "choice",
		"choice": "amend",
		"probabilities": { "accept": 0.05, "amend": 0.9, "reject": 0.01, "none": 0.04 },
		"confidence": 0.8
	},
	"filtered_scope": { "type": "noul", "noul": 0.91 }
}
```

When `intent` selects `amend`, use `filtered_scope` as evidence. Check authority and freshness
before acting.

## Debug the question before adding complexity

Inspect a failing case's supplied state and exact question. Determine whether the
target is identifiable, criteria overlap, an answer is missing, or the question blends
separate dimensions. Change the smallest relevant definition and retain the case.
Measure the revised question and policy on held-out examples; additional context or
questions are useful only when they supply missing evidence or distinguish a real case.
