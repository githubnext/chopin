# Development evaluation datasets

This guide documents Chopin's committed offline evaluation inputs under `evals/datasets/` for contributors building or verifying evaluation harnesses. These files are inputs for evaluation—not approved gold answers or model-quality results. For the larger GitHub decision corpus, see [decisions-v1](decisions-v1/README.md); for adapted v2 discussions, see [Adapted development discussions](v2/discussions/README.md).

Use [`v2/manifest.json`](v2/manifest.json) and [`v2.ts`](v2.ts) for the committed, offline v2 development set. The historical [registry](registry.json) remains byte-identical to `eval-hub` commit `0c560ea126181bd3c6911a318f9804a029f0c85a` (SHA-256 `5cdc086840041f9b5c2140d90f9baa8355c7604b8b6fa46d991f09c9f3b889cb`). Don't edit it to reinterpret or replace an older experiment.

The following table summarizes the 27 cases in the v2 development set:

| v2 input                   | Cases | Checkpoints | Material                                            |
| -------------------------- | ----: | ----------: | --------------------------------------------------- |
| Synthetic chat             |    19 |          68 | Input-only copies of generated development fixtures |
| Adapted discussion         |     7 |          27 | Attributed, source-grounded event summaries         |
| Original authored proposal |     1 |           1 | Pinned Rust async/await RFC text                    |

## Provenance and licensing

Each input type records its upstream provenance and licensing boundaries:

- **Synthetic chat (19 cases):** Removes `expectations` and other reviewer annotations from the original fixtures while retaining both original and committed SHA-256 hashes in the manifest.
- **Adapted discussions (7 cases):** Preserves the seven original source clusters, event IDs, actors, timestamps, and 27 cutoff times. Each case is marked `adapted`: every `summary` is a paraphrase rather than a contributor's wording, because GitHub's [site terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) don't by themselves clearly permit republication of complete third-party issue and discussion comments outside GitHub. The manifest records source URLs, retrieval times, and historical checkpoint hashes; the loader returns only events visible by the selected cutoff, and links are inert.
- **Rust Request for Comments (RFC) proposal (1 case):** Copies the original file from Rust RFC commit `f63ddca7ce5cd8725ec137459ba2a930474a34e7` matching [`proposals.json`](proposals.json). Contributions intentionally submitted to the Rust RFC repository are dual-licensed under MIT or Apache 2.0; this copy uses MIT with [`v2/proposals/LICENSE-MIT`](v2/proposals/LICENSE-MIT) and credits the author in the v2 manifest. The ESLint RFC supplement remains recorded as historical evidence in [`proposals.json`](proposals.json) without being copied into v2 because its pinned source lacked a clear license notice.

## decisions-v1

[`decisions-v1`](decisions-v1/README.md) holds a larger corpus of 127 adapted GitHub decision threads in the same `async-discussion` format plus 41 document decision records, each annotated for Chopin's Decisions design. It passed the holdout check on October 19, 2026. Running `bun test evals/datasets` runs its structural validator; the verbatim-leak check requires the collector's local raw cache.

## Load cases offline

Import `listCases` and `loadCase` from `./evals/datasets/v2` to read verified inputs without network access:

```ts
import { listCases, loadCase } from "./evals/datasets/v2";

let cases = listCases();
let input = await loadCase("deno-run-task", "c2");
// input.events contains only the adapted discussion visible by c2.
let proposal = await loadCase("proposal-rust-async-await");
```

Verify the v2 loader and manifests offline:

```bash
bun test evals/datasets/input.test.ts evals/datasets/v2.test.ts
```

This command reads only tracked files and makes no network requests. `loadCase` verifies file size and SHA-256 before parsing, and unknown IDs and the IDs of validation and reserved episodes fail before any file is read. The original [`input.ts`](input.ts) and [`import-development.py`](import-development.py) remain for historical reproduction from an archived checkout and aren't required for v2 or its tests.

## Known boundaries

Keep these dataset boundaries in mind when interpreting runs:

- The original corpus screened 44 public threads across 12 repositories; its five validation episodes, three proposed final episodes, and 12 unopened synthetic holdouts remain outside this package.
- The seven discussion candidates and older RFC supplement aren't unqualified gold. Representational State Transfer (REST) issue comments lack reliable nested reply parents, and missing edits or off-platform context might limit interpretation.
- A close or merge event is evidence, not an automatic Chopin Save or verified outcome. Don't follow linked pages when evaluating a cutoff or add later proposal text to an earlier discussion input.
