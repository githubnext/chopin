# decisions-v1

This reference documents the `decisions-v1` corpus—127 real software decisions debated on public GitHub threads plus 41 decision records taken from complete documents—for researchers and contributors evaluating Chopin's Decisions design. For the v2 offline dataset loader, see [Development evaluation datasets](../README.md); for the `async-discussion` schema, see [Adapted development discussions](../v2/discussions/README.md).

The corpus combines Architecture Decision Records (ADRs), Kubernetes Enhancement Proposals (KEPs), meeting minutes, Python Enhancement Proposals (PEPs), and Request for Comments (RFC) texts alongside GitHub discussions, issues, and pull requests (PRs). It serves two jobs:

1. **Coverage critique for Chopin's Decisions feature:** Each decision record states which question shape it needed (`explore`, `choice`, `tune`, or `check`), which flows it exercised, and what it needed that Chopin's design doesn't offer.
2. **Evaluations:** Each case file uses the v2 `async-discussion` format from [`../v2/discussions`](../v2/discussions/README.md), with two to four cutoffs at meaningful moments.

The following table lists the files and directories in `decisions-v1`:

| File                                 | Contents                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| [`cases/*.json`](cases)              | 127 adapted threads and 8,367 paraphrased events                                                            |
| [`decisions.jsonl`](decisions.jsonl) | 132 decision records (one thread might hold more than one)                                                  |
| [`manifest.json`](manifest.json)     | Path, SHA-256, bytes, source URL, retrieval time, and cutoff purposes per case                              |
| [`stats.json`](stats.json)           | Shape, flow, and gap distributions, plus process shares                                                     |
| [`candidates.json`](candidates.json) | All 192 screened candidates and their outcomes                                                              |
| [`validate.py`](validate.py)         | Schema, enum, identity, manifest, and licensing-leak checks                                                 |
| [`tools/`](tools)                    | Fetcher, normalizer, assembler, packager, and annotation guide                                              |
| [`documents/`](documents)            | 41 decision records from complete documents, with no case files (see [Document records](#document-records)) |
| [`analysis/`](analysis)              | Coverage critique rerun on all 173 records (see [Analysis](#analysis))                                      |

## Provenance

The 192 candidates came from two sources:

- **24 seeds** from an earlier cloud session's scratch corpus.
- **168 search hits** from `gh search issues`, `gh search prs`, and GraphQL discussion search targeting the six source quotas in [Counts](#counts).

Every candidate was refetched through the GitHub API (`gh api`) on October 18, 2026; each case records its exact `retrievedAt` timestamp:

- **Discussions:** GraphQL, with both comment levels paginated.
- **Issues:** Representational State Transfer (REST) issue, comments, timeline, and reactions.
- **PRs:** Issue endpoints plus reviews, review comments, and the changed-file count.

Raw responses live only in the git-ignored `.cache/decisions/`. `tools/normalise.py` turns each thread into an event skeleton. Every structural field comes from the API and is never typed by hand: IDs, actors, `actorId`, `actorType`, timestamps, URLs, and reply parents.

Claude subagents annotated the corpus in batches following [`tools/ANNOTATING.md`](tools/ANNOTATING.md). Each batch performed four steps:

1. Read the digest and screened the thread.
2. Wrote one paraphrased summary per event.
3. Placed the cutoffs.
4. Filled the decision record.

`tools/assemble.py` merges the summaries into the skeleton, and `tools/check_ann.py` and `validate.py` verify every annotation. Two cross-references that carried the decision were followed one hop and merged into their case: a Node.js Technical Steering Committee (TSC) vote PR and a Home Assistant core PR. Other followed links are cited in `sources` only.

Screening the 192 candidates produced these outcomes:

- **127 kept** (14 of them seeds).
- **20 discarded:** Support Q&A, `+1` piles, single-author memos, or designs settled elsewhere.
- **45 fetched but not screened:** Their quota filled before screening reached them, including six seeds (the long Go threads `#57001`, `#48429`, `#49085`, `#19412`, and discussions `58409` and `54763`). `candidates.json` records every status and reason. The v2 discussion threads were excluded.

## Holdout check

On October 19, 2026, every candidate, case source, related thread, decision-record source, and implementation link—including the 41 document records—was checked against the eight holdout threads: five validation threads from `eval-hub` partition snapshot `dda78480888859ae3eec90846c1263cd28552d05` and three sealed for final tests. None matched, and no kept thread or source document links to any of them. Every thread URL in that snapshot's conversation corpus was also checked with zero matches. Holdout URLs aren't recorded here.

After adding cases, re-run the holdout check:

```bash
python3 -I evals/datasets/decisions-v1/tools/holdout_check.py URLS_FILE
```

Replace `URLS_FILE` with the path to a file that lists the holdout thread URLs, one GitHub URL per line. The holdout list isn't committed.

## Document records

[`documents/decisions.jsonl`](documents/decisions.jsonl) holds 41 decision records an earlier cloud session wrote from complete files in public repositories. The following table breaks them down by source:

| Source                                                     | Records |
| ---------------------------------------------------------- | ------: |
| TC39 meeting notes                                         |      15 |
| Engineering ADRs, Kubernetes KEPs, and Node.js TSC minutes |      16 |
| Python PEPs                                                |       6 |
| Rust RFC text and lang-team notes                          |       4 |

These are the cloud corpus v0 records whose `fidelity.method` was `git-file`, excluding its `chopin-v2` collector. Its web-fetch and mixed records were dropped because this corpus refetched those threads in full. None shares a source URL with the thread records.

Because these records come from documents rather than threads, they have no case files and no cutoffs. [`documents/convert_v0.py`](documents/convert_v0.py) converts them to this corpus's record format:

- Sets `caseId` to `null`, `collector` to `cloud-git`, and `fidelity.method` to `git-file`.
- Removes v0's `F1`-style prefixes from `fitsFlows`.
- Maps free-text deciders onto the `decider` enum while preserving the original wording in `notes`.
- Sets `process.reactionsTotal` to `null` and defaults `process.decidedOffPlatform` to `false` (absent in v0).
- Formats each gap as `cluster: detail` using this corpus's cluster names where they match, dropping v0's extra fields (`gapTags`, `personaRelevance`, `contentKind`, `kruchtenKind`, and `codingPass`).
- Keeps counts a document can't supply (`participants.count`, `durationDays`, and `comments`) as `null` where v0 left them `null`.

The records are paraphrases written by the cloud session. Two scripts fetch and validate the source documents:

- [`documents/fetch_docs.py`](documents/fetch_docs.py): Fetches all 72 distinct source documents through `gh api` into the git-ignored `.cache/decisions/docs/` (reading PEPs from `python/peps`).
- [`documents/validate.py`](documents/validate.py): Runs the main validator's record checks with only the preceding document-record differences allowed, and fails on any run of eight or more consecutive words copied from the source documents.

Two v0 phrases failed the leak check and are reworded in `convert_v0.py`.

## Analysis

[`analysis/`](analysis) keeps the two critiques written against v0 unchanged and adds a rerun across all 173 records in this corpus:

- [`coverage-critique.md`](analysis/coverage-critique.md): Retests H1–H12 and re-ranks gaps for the whole corpus, threads only, and the small-team quota.
- [`analyse_corpus.py`](analysis/analyse_corpus.py): Produces [`corpus-metrics.json`](analysis/corpus-metrics.json).
- [`thread-gap-tags.json`](analysis/thread-gap-tags.json): Codes each thread gap into v0's tag vocabulary so both sources count alike.
- [`tag-reliability.json`](analysis/tag-reliability.json): Records a blind recode of 60 document gaps against v0's tags (κ = 0.68).

## Licensing approach

GitHub's terms don't clearly permit republishing third-party comments, so committed files contain **attributed paraphrases only**:

- Each event's `summary` is a one- or two-sentence description of the position taken with the actor's role made clear.
- Nothing is quoted verbatim.
- Logins are public handles.

`validate.py` compares every summary and free-text record field against that case's cached source threads and fails on any run of eight or more consecutive words matching the source. Annotators reworded every hit, so the committed set has zero hits. This check requires the local raw cache; without it, `validate.py` warns and skips the leak check.

Annotators excluded a few linked threads with abusive comments and summarized hidden off-topic comments only as hidden.

## Counts

The following table compares target and kept counts across the six source quotas:

| Quota                                              | Target | Kept |
| -------------------------------------------------- | -----: | ---: |
| Product, UI/UX, and behavior (`product-ui`)        |     30 |   35 |
| Debates inside PR reviews (`pr-debate`)            |     20 |   26 |
| Formal processes (`formal-process`)                |     15 |   24 |
| Engineering-team decisions in issues (`eng-issue`) |     15 |   20 |
| Small teams and solo maintainers (`small-team`)    |     10 |   11 |
| Open choice (`open-choice`)                        |     10 |   11 |

Annotators reassigned a thread's quota when another fit better—for example, Home Assistant architecture threads settled by an ADR moved to `formal-process`, and repositories with more than five regular contributors left `small-team`. Overruns came from parallel batches finishing after quotas filled; no kept case was dropped to hit a target.

The following table counts the 132 thread decisions by domain:

| Domain                                           | Decisions |
| ------------------------------------------------ | --------: |
| `ui-ux`                                          |        32 |
| `product-behaviour`                              |        22 |
| `api-design`                                     |        22 |
| `architecture`                                   |        11 |
| `compatibility`, `language-design`, `data-model` |    8 each |
| `process-governance`                             |         6 |
| `tooling`, `naming`                              |    5 each |
| `security`                                       |         3 |
| `infra`, `dependency`                            |    1 each |

The following table counts decisions by outcome (`how`); 117 of the 132 decisions (89%) reached a decision while the rest stayed open, abandoned, or postponed:

| Outcome (`how`)       | Decisions |
| --------------------- | --------: |
| `maintainer-decision` |        78 |
| `consensus`           |        18 |
| `fcp`                 |        12 |
| `default/no-action`   |        10 |
| `abandoned`           |         7 |
| `unclear`             |         4 |
| `vote`                |         3 |

The following table breaks down primary and secondary question shapes across the 132 decisions:

| Primary shape | Decisions | As secondary shape |
| ------------- | --------: | -----------------: |
| `choice`      |        93 |                 30 |
| `mixed`       |        11 |                  — |
| `check`       |        11 |                 32 |
| `explore`     |        10 |                 33 |
| `tune`        |         7 |                 22 |

The median decision involved 18 human participants and took 188 days from opening to decision. See [`stats.json`](stats.json) for gap clusters and process shares.

## Known limits

Keep these corpus limits in mind when running analyses:

- **One annotator per thread:** Each case was annotated once by a model with no second annotator and no inter-annotator agreement measure. Shapes, gaps, roles, and outcomes are judgments—read the record, not only the label.
- **Free-text gap names:** `stats.json` folds gaps into clusters using the keyword rules in `tools/package.py`. Single-occurrence gaps matching no rule appear as `other: …`.
- **Over-reported sub-questions:** Annotators listed sub-questions for 98.5% of decisions, so `shareWithSubQuestions` carries little signal; the coupling-gap share (38.6%) is more informative.
- **Edited comments:** Summaries describe each comment's final text. `editedAt` is recorded, but no event sets `visibleAt`, so a cutoff might show an edit's content before the edit happened.
- **150-event cap:** Two cases—`go-try-builtin` (822 source events) and `nextjs-app-router-file-conventions` (481)—keep the opening, maintainers, bots, process events, and most-reacted comments, marked `fidelity.truncated`. `participants.count`, `comments`, and `reactionsTotal` still count the full thread.
- **Missing close events:** GitHub's timeline API omitted the close event on seven issues and PRs, including Go's `try` proposal. Those cases carry a synthesized close event from `closed_at` with actor `unknown`.
- **`implementedIn` references:** Go changes cite `go.dev/cl` Gerrit changes, and Node.js PRs appear closed rather than merged because they land through the commit queue. Open, unmerged PRs are never listed as implementations.
- **Off-platform evidence:** Meetings, Discord, blog posts, and private data appear only as participants reported them in the thread and aren't fetched.
- **Flat REST issue comments:** Their `parentId` points to the opening post. Discussions and PR review threads preserve true reply structure.
- **Not a gold set:** As with v2, these are development inputs. A close or merge event is evidence of an outcome, not a verified Chopin settlement.

## Reproduce the corpus

To rebuild and validate the corpus from cached sources, run:

```bash
python3 -I evals/datasets/decisions-v1/tools/fetch.py URL ...     # cached, idempotent
python3 -I evals/datasets/decisions-v1/tools/normalise.py
python3 -I evals/datasets/decisions-v1/tools/assemble.py          # requires .cache/decisions/ann/
python3 -I evals/datasets/decisions-v1/tools/package.py
python3 -I evals/datasets/decisions-v1/validate.py
python3 -I evals/datasets/decisions-v1/documents/fetch_docs.py    # cached
python3 -I evals/datasets/decisions-v1/documents/validate.py
python3 -I evals/datasets/decisions-v1/analysis/analyse_corpus.py
bun test evals/datasets                                           # structural checks, no cache required
```

Replace `URL` with one or more GitHub issue, PR, or discussion URLs.

The annotation files in `.cache/decisions/ann/` aren't committed; they contain only paraphrases already represented in `cases/` and `decisions.jsonl`.
