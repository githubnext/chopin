# Combine and evaluate Jev judgments

Use this reference to combine several questions or test the policy that uses their answers. To
write individual questions, see [Design Jev questions](question-design.md).

## Batch questions that share evidence

Chopin sends one `state` with a map of `questions` in each request. Batch questions
that don't need the answer to another question, including questions whose premise
can already be stated. Code ignores irrelevant answers. A question about bug severity can say
“Assuming this describes a bug…” without waiting for the category answer. Another
request is justified when the first result determines new evidence or candidates.
See [fan-out](https://docs.typesafe.ai/patterns/fan-out) and
[parallel questions](https://docs.typesafe.ai/cookbooks/parallel_questions).

Batching questions over one state differs from processing unrelated documents. The
re-ranking cookbook evaluates one query–candidate pair per request, then runs those
requests concurrently. This keeps each relevance judgment focused on its own evidence.
See [re-ranking](https://docs.typesafe.ai/cookbooks/rerank_typesafe). Group only when
the question needs relationships among the items; measure concurrency and budgets.

Parallel evaluation does not establish statistically independent errors. Several
judgments can fail on the same misleading input. Treat a product of probabilities as
a modeling assumption requiring validation, not an automatic joint probability.

## Select and compose

For extraction, code finds candidate spans, Jev chooses the role-appropriate value,
and code copies and normalizes the source. Candidate recall bounds success: a missing
answer cannot be selected. Large pools may need retrieval or hierarchical shortlists.
Date parts can be selected and then resolved, compared, and validated in code. Read
[pre-parsed extraction](https://docs.typesafe.ai/cookbooks/pre_parsed_value_extraction_cookbook),
[date extraction](https://docs.typesafe.ai/cookbooks/date_extraction_cookbook), and
[hierarchical classification](https://docs.typesafe.ai/cookbooks/hierarchical_classification).

For preferences, normalize each Score by its highest level and combine weights in
code. Keep raw dimensions so weights can change without inference when evidence and
question meanings stay the same. Separate mandatory constraints from compensating
preferences. Weighted sums are policy scores, not calibrated probabilities of success.
See [composite scoring](https://docs.typesafe.ai/patterns/composite-scoring).

For a large tool or skill catalogue, shortlist using compact descriptions, then
recheck actual fit against fuller definitions. Preserve a no-match path. A subject
mention is different from a request to perform an action. The
[skill-suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion) uses
ranking plus intent questions, then a second request for the shortlist. Shortlisting
adds a recall failure mode: measure whether the correct candidate survives.

To verify generated work, check separate claims against evidence and escalate
disagreements or uncertainty. Keep exact checks in code. See
[citation checking](https://docs.typesafe.ai/cookbooks/citation_check) and the
[extraction cascade](https://docs.typesafe.ai/cookbooks/sde_cascade).

## Uncertainty is not correctness

Chopin validates `confidence` from Choice and Score as a number in `[0, 1]`. It doesn't compute
it from the top probability. A Noul answer contains the probability of yes and no separate
confidence field. Neither confidence nor a valid response proves that an action is correct.
Apply thresholds only to the answers the selected branch uses.

Calibrated probabilities describe frequencies over comparable cases; calibration can
vary by task, input distribution, and version. Distinguish calibration from whether
uncertainty usefully ranks errors. Validate the assembled workflow too: thresholds and
composition can change the error profile. Independent evidence includes
[Deußer et al.](https://arxiv.org/abs/2609.37647) and
[the phishing comparison](https://github.com/anisselbd/jev-phishing-bench);
neither transfers its operating threshold to another application.

## Evaluate the policy people experience

Before deployment or a substantive prompt change, choose representative labelled
examples, including ambiguous, no-match, conflicting, misleading, and paraphrased
inputs. Include missing candidates and context-dependent cases where applicable.
Tune definitions and thresholds on development data; reserve held-out cases for the
decision to deploy. Compare with a simple baseline and the existing application.

Within the application's privacy constraints, record the configured model, question and policy
versions, evidence, returned probabilities, action, timing, usage, and outcome. Report the
following metrics:

- Errors and coverage at the proposed automation threshold, including false actions
  and missed useful actions; report important categories separately.
- Whether probabilities match observed outcomes, and whether gating concentrates
  errors in the review path. A useful ranker need not be perfectly calibrated.
- Final behavior, including fallback and review load, latency tails, service failures,
  stale results, and cost per successfully handled item.

Select the evaluated model ID rather than a moving alias when thresholds depend on it. Re-evaluate
before changing it. The TypeSafe adapter reports the requested model ID, so don't treat a returned
alias as evidence of the underlying provider version. Cached cookbook outputs illustrate a past run.
Turn observed failures into retained regression cases. Evaluate meaningful paraphrases
and option-order changes when robustness affects the action.

## Agent economics and experimental ideas

Routing an entire growing conversation to a cheaper model and back may rebuild caches
and cost more. Measure full context reads, writes, hit rates, tool turns, fallbacks,
and quality. Tiny isolated judgments and bounded subtask briefs have different
economics from moving full agent history. See Diogo's
[cache essay](https://www.completeskeptic.com/p/kv-cache-rules-everything-around).

His [coding-agent notes](https://docs.google.com/document/d/1G61uUB0FifUnmmrPzFQojZ3KpczYKmXGpgEXDJ2l_Zg/edit)
suggest query-specific context selection, dynamic tool schemas, conditional guidance,
and read-only background analysis. These are speculative architecture ideas. Treat
them as hypotheses to prototype and measure; preserve user permissions and durable
application state. Jev supplies judgments, not text generation or an agent harness.
