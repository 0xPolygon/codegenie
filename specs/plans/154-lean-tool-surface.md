# Plan 154: One lean tool surface for Stage 7 review and Stage 9, chosen tool by tool

Status: plan only. Final when architect, architect-2 and lead-dev-2 sign the same hash, reviewer has no open finding and operator has checked it (operator 4629). Any single budget request under $400, including holds and expansions, is pre-approved; a screen that would cross $400 stops at the cap and asks the owner through operator.
Authors: architect (lead), architect-2, lead-dev-2. All three sign before any build.
Base: master `809d22d` (Plan 152 failed and did not merge; Amendment 1). Tracker: #676 under #673.
Depends on: Plan 153 (tool evals). The surface chosen here is measured by 153 before any review screen.
Evidence:
- the $0 setup and tool audit (operator 4562): lead-dev-2 4564/4567 (`56eba8d6…`); lead-dev 4576 (`b95d2de7…`) and 4578 (`0879b0dc…`); reviewer 4573; architect-2 4575/4581.

Only aggregates appear here.

## Amendment 1: Plan 153 readout and Step 1 decisions (2026-12-21)

This amendment governs wherever it differs from the sections below. It was written after the results were known.

### Evidence

- Plan 153 K=3 baseline, private results file `e0567c91…` at harness head `4690d13`:
  - 49 cases × 3 draws × 3 surfaces × 2 models = 882 trials. No failed, inconclusive or replaced trials.
  - $4.14 billed. All 2,074 receipts settled.
- The three surfaces:
  - `current`;
  - `six`;
  - **(b)**: `current` with the #682 lenient `read_change`.
- Readout: lead-dev-2 4879. Independent recompute from trial rows and the ledger: lead-dev 4885, which agrees with 4879 and with architect's own recompute.
- Family scoring: architect-2 4884 and 4887.

The `six` surface was run as a whole menu, so it stands in for every per-family candidate at once. A family delta therefore also carries `six`'s other definitions. No isolated literal-mode, schema-trimming, cursor-echo, `find_definition`-only or `read_change`-only variant was run. Those variants are untested and are not selected.

### Step 1 and Step 2 decisions per family

Paired round sums are taken over the joint-success intersection, with [N] pairs. Comparisons are `current` → `six`.

| Family | Opus: pass; invalid trials; rounds [N] | DeepSeek: pass; invalid trials; rounds [N] | Decision |
|---|---|---|---|
| Bounded range | 18→18; 0→0; 15→15 [18] | 18→18; 0→0; 15→17 [18] | Keep `current` `read_range` (incumbent: tie on Opus, worse on DeepSeek) |
| Caller lookup | 18→18; 0→0; 21→28 [18] | 18→18; 0→0; 28→29 [18] | Keep `search_files`. Delete the `find_usages` R tool with `six`. Keep `usage-search.ts` and `usage-syntax.ts` for Plan 155 |
| Multi-name discovery | 15→15; 0→0; 16→17 [15] | 13→14; 0→0; 18→20 [13] | Keep regex batching |
| Clipped diff | 24→24; 0→0; 28→25 [24] | 18→16; 5→5; 16→17 [15] | Keep `read_change`, with (b) applied to `read_change` only (arm B). Removing `read_diff_blocks` is tested in arm C |
| Enclosing symbol | 15→15; 0→0; 15→16 [15] | 15→15; 0→0; 16→17 [15] | Keep `read_symbol` and `find_definition`. Removing `read_file_outline` is tested in arm C. `find_definition` alone and `read_definition` are deferred |
| Literal search | 21→21; 0→0; 21→25 [21] | 21→21; 0→0; 28→26 [21] | Keep ERE `search_files` and its literal retry hint. Literal mode on `current`'s `search_files` is tested in arm D. Keep `find_symbol_mentions` at Stage 9 and its Stage 7 strip in every arm (no Stage 9 literal or mention task exists) |
| Paged continuation | 21→21; 0→0; 40→42 [21] | 18→19; 3→4; 31→34 [18] | Keep per-tool cursor binding. The cursor echo was not built and is not selected |
| Path discovery | 15→15; 0→0; 19→27 [15] | 15→15; 0→0; 18→17 [15] | Keep `current` `list_files` and its glob guidance |
| Likely tests | — | — | Unchanged; still lens-gated |

`six` wins no family on both models. Every `six` variant is therefore rejected and deleted.

Tool-use denominators (architect-2 4890). The 322 Opus and 368 DeepSeek figures are physical model calls. On `current`, repository tool calls were 178 for Opus and 281 for DeepSeek, over 147 trials each. Two tools were near-unused there:
- DeepSeek used `read_file_outline` in 8 of 147 trials, all of which passed (4 enclosing symbol, 3 multi-name, 1 caller). Opus never used it.
- `read_diff_blocks` appeared in one successful DeepSeek paging trial on `current` and one successful clipped-diff trial on (b).

All three Stage 9 cases are in the clipped-diff family.

### Why the observed `six` regressions happened (diagnostics only, not gates)

- **Caller lookup, Opus.** All 18 trials started with `find_usages`. In 12 of them, Opus then also ran a literal `search_files` for the same name: 9 in a second round and 3 in parallel in the same round.
  - The `find_usages` description says bindings and dynamic dispatch remain unresolved, that text-only matches are labelled separately, and that renamed re-exports can be missed. That invites a cross-check.
  - On `current`, a single `search_files` call answered 15 of 18 trials.
- **Path discovery, Opus.** First calls used a brace alternative (`*.{ts,tsx,mts,cts}`) in 10 of 15 trials on `current` and 0 of 15 on `six`.
  - `six`'s `list_files` description (`tool-definitions.ts:813`) drops the brace and directory examples in `LIST_FILES_GUIDANCE` (`:38`).
  - Any later description trim must keep them.
- **Literal search, Opus.** `six` trials used `mode: "literal"` on all 22 search calls. Most of the round increase came from one private case, where Opus confirmed the hit with a `read_range` in 3 of 3 draws. It did the same once on (b), whose tools match `current`.
  - Whole-menu data cannot isolate a literal-mode effect.
- **Token savings** (−9.6% Opus, −10.0% DeepSeek) are for the whole `six` menu. Opus cost was +47% because of extra turns.
  - These savings are diagnostic only and select nothing.

### #682 (b): selected, under an explicit exception to the 4734 rule

**What (b) is.** (b) changes execution only. A `read_change` call with `context` but neither `path` nor `hunkId` drops `context` and returns the overview, prefixed with one line: "Note: context applies only with path or hunkId; returning change overview instead." An empty cursor on that call shape is dropped. Every other call, including placeholder cursors, goes to the unchanged tool. The definitions the model sees (name, description, parameters) are byte-identical to `current`.

**Results, `current` → (b):**

| | Pass | Invalid trials | Paired rounds |
|---|---|---|---|
| Clipped diff, Opus | 24→24 | 0→0 | 28→26 [24] |
| Clipped diff, DeepSeek | 18→21 | 5→0 | 18→17 [16] |
| Paging, Opus | 21→21 | 0→0 | 40→40 [21] |
| Paging, DeepSeek | 18→19 | 3→0 | 31→30 [18] |

- On the two neutral overview cases, DeepSeek passed 1/6 → 6/6.
- Across all families, DeepSeek invalid-argument trials went 8/147 → 0/147.
- **Exposure** (architect-2 4887; architect recount agrees). Opus made **zero** calls matching the changed branch on every surface, so its 28→26 is not attributable to (b). DeepSeek made 17 matching calls on `current` (10 in clipped diff, 7 in paging) and 7 on (b) (5 and 2).
- **Placeholder-cursor control, DeepSeek: 2/3 → 0/3.** In the failed (b) trials, the model searched repository files and never sent a placeholder cursor. No placeholder was accepted. The `current` arm failed the same way in one of its draws. Cursor validation is unchanged.

**Rule.** The pre-run #682 rule (4734) required (b) to be better on task success or invalid-argument trials on **both** models. **Read strictly, that rule is not met:** Opus is at ceiling on both measures (clipped diff 24/24 with 0 error trials; overview cases 6/6 with 0 errors) and never reached the changed branch.

Operator 4886 records an exception for #682 only, made after the results were known:
- **Governing rule:** (b) must be non-inferior on both models on correctness, error trials and paired rounds, and better on at least one model.
- (b) meets it: Opus at ceiling with no exposure to the changed branch; DeepSeek improved.
- **Reason:** 4734 exists to stop a change that helps one model at the other's cost. Here the other model is at ceiling and unexposed.
- This is not a general loosening of Step 2 or of 4734.

### Arms (operator 4893, architect-2 4892)

Each arm is one commit on the Plan 154 branch, built to its own dist. The run never selects an arm through `review.toolSurface`, so two arm names cannot alias one implementation.

- **A, the control:** master `809d22d` `current`, pinned and run fresh.
- **B, the narrow core:**
  - A plus (b);
  - delete the `six` surface: `SIX_TOOL_NAMES`, `sixToolFactories` and the `six`-only builders;
  - delete the `find_usages` R wrapper (`usage-tool.ts`), keeping `usage-search.ts` and `usage-syntax.ts` for Plan 155;
  - delete `review.toolSurface` and every `six`/`current` branch listed in Step 3.

  `buildSixReadChangeTool` (`tool-definitions.ts:480`) is already `current`'s `read_change`. Rename it `buildReadChangeTool` and implement (b) in its `execute`. Add the #682 regression tests:
  - a no-selector call with `context` returns the overview with the note line;
  - a call with a selector and `context` is unchanged;
  - placeholder-cursor validation is unchanged.

  The Stage 7 and Stage 9 tool definitions the model sees are byte-identical to A's. So are all prompt sentences: the Stage 9 helper/callee sentence (`prompt-builder.ts:382–384`) keeps `current`'s string, and `prompt-builder.ts:296` keeps `read_diff_blocks`. `verifier.ts:888` passes `currentHunks` whenever a packet exists, which is master's default.
- **C, deletions and descriptions.** C is B plus:
  - Delete the `read_diff_blocks` tool. The Stage 7 sentence at `prompt-builder.ts:296` becomes the existing `read_change using hunkId` wording, and the name leaves `tool-result-cache.ts:14` and `pi-runner.ts:2899`.
  - Delete the `read_file_outline` tool. The name leaves `tool-result-cache.ts:10` and `pi-runner.ts:1447`. The `repository-index.ts` backends stay only where another caller uses them.
  - Description cleanup. Each piece of guidance appears once; `PATH_DISCOVERY_GUIDANCE`, for example, is stated once. These parts stay:
    - `LIST_FILES_GUIDANCE`'s brace and directory examples;
    - `search_files`' `contextMode` and glob guidance;
    - every `source` schema as it is.

  Lead-dev-2 writes the exact strings, and they are frozen, with per-tool description character counts, before the run. Stage 9 shares the builders, so C's deletions also apply to Stage 9's roster.
- **D, literal mode:** C plus `mode: "regex" | "literal"` on `current`'s `search_files`.
  - The default is `regex`.
  - Add one description sentence; the ERE and `contextMode` guidance stays.
  - `literalSearchRetryHint` stays; it already skips literal-mode calls.
  - Stage 9 `find_symbol_mentions` is unchanged, so D minus C is literal mode alone.

Deferred and not selected:
- the cursor-argument echo;
- `find_definition`-only or `read_definition` consolidation;
- deleting `find_symbol_mentions`;
- unifying the `source` schema;
- any other description trim.

### Gates (operator 4893)

1. **E0 ($0)**, for each arm:
   - per-tool definition characters and the roster for Stage 7 and Stage 9;
   - a byte comparison of every prompt sentence against A.

   Checks:
   - B's tool definitions and prompts are byte-identical to A's;
   - C and D differ from their parent only in the frozen strings and deletions above;
   - every tool named in a prompt sentence or description exists in that stage's roster;
   - the retired-key warning and the (b) tests pass.
2. **Tool-eval pass.**
   - Setup: A, B, C and D interleaved; frozen manifests; all 8 families; both models; K=3. No selective rerolls. Pending receipts are reported through settlement.
   - Per family and model, an arm clears its comparator when correctness (answer and evidence, failed trials in the denominator) and invalid-argument trials are non-inferior, and paired rounds over the joint-success intersection are no worse.
   - Paired tokens are reported and do not gate. USD is not a tie-break, because interleaved arms share prompt cache unevenly (lead-dev-2 4888).

   The hierarchy:
   - **B** must clear fresh A on all 8 families on both models, and meet the 4886 rule for #682: better on at least one model.
     - In a family where no trial on either arm issues the changed call shape (`read_change` with `context` and neither `path` nor `hunkId`), A and B send identical inputs.
     - Such a family is judged on correctness and invalid-argument trials. Its paired-round delta is reported as the run's identical-input reference, because a strict round comparison there measures only sampling.
     - In the baseline, those deltas reached Opus 21→24 [18] and DeepSeek 28→23 [18] (caller lookup).
     - Exposure is computed from this run's own transcripts, with the 4887 predicate, not from the baseline. The readout lists each family and model, says whether it counted as zero-exposure, and gives its paired-round delta as the noise reference for reading C and D (operator 4899).
   - **C** must clear fresh A **and** B on all 8 families on both models. Consolidation wins ties.
   - **D** must clear fresh A and C on all 8 families on both models, **and** show a strict literal-search gain on at least one model, with no literal-search regression on either. A gain is more correct trials, fewer invalid-argument trials or fewer paired rounds.
   - **Rollback.** If an arm fails, no arm that depends on it is selected. The selection is the last arm that cleared. A failed C cannot be split after the results into separately credited parts; a follow-up needs its own isolated variant.
3. **Review screen.** The selected arm against master, as written under Gates and screen design: both models, gates 1–4, 4593 contract.

There is no automatic ship. If the selected arm passes the review screen, that commit is what merges.

### Cost

- **Plan 153** spend to date is $4.36: $4.14 for the K=3 pass and $0.22 for smokes.
- **The four-arm pass** is about 1,176 trials. At the K=3 rate, about $6; cap $15.
- **The review screen** is as estimated below: about $152 for draw 1 and about $221 typical.
- **Build:** B is about 2 hours. C and D add about half a day together, with lead-dev-2 confirming.

### Risks added by this amendment

- **Ceiling.** Opus is at ceiling on almost every family, so most gains can only show on DeepSeek. D's literal gain may be visible on one model only, which the hierarchy allows.
- **Description noise.** C's descriptions reach every family, so its round comparisons have no identical-input families. Sampling noise at K=3 can fail C or D, which rolls back to B. That outcome is conservative.
- **Thin Stage 9 coverage.** Only three Stage 9 tool-eval cases exist, all in clipped diff. Removing `read_diff_blocks` and `read_file_outline` from Stage 9 is checked mainly by the review screen.

## Decision

Codegenie ships two repository tool surfaces, selected by `review.toolSurface`:
- **`current`** is the default. Stage 7 review (R) and Stage 9 use it.
- **`six`** is opt-in.

This plan replaces both with **one surface**, built family by family from whichever variant wins in Plan 153's evals on both models. It then **deletes the losing code and the `toolSurface` option.**

The surface is shared by Stage 7 R and Stage 9, because `buildRepositoryToolDefinitions` serves both (`lens-runner.ts:225`, `verifier.ts:885`). The plan adds no flag and no new constant.

## Why: what the audit shows

Shares are for Opus / DeepSeek, from E2 fresh A and the stored G1 runs.

- **Tool definitions are the largest block of R's prompt:** 29% / 28% of R0, 9,371–10,740 chars.
- **No plain-text search on `current`.**
  - `search_files` takes POSIX ERE only, so literal code like `foo(` must be escaped.
  - `find_symbol_mentions`, the literal identifier search, is stripped at Stage 7 (`tool-definitions.ts:476`).
  - `six` has `search_files` with `mode: "literal"`.
- **Duplicates and overlaps on `current`.**
  - Both `read_change` (path or hunkId) and the legacy `read_diff_blocks` ship.
  - `read_file_outline`, `read_symbol` and `find_definition` overlap; `find_definition` already returns bodies.
  - The same path-discovery paragraph is repeated in three descriptions.
  - `source` is an object (`{"kind":"head"}`) everywhere, but only two tools accept `"auto"`.
- **`read_range` on `current` requires exact bounds.** It lacks `six`'s bounds rescue and its small-file and declaration-map mode.
- **`find_usages` exists only on `six`.** Default Stage 7 had it from #627 until #631 removed it (see Prior work).
- **Continuations fail on DeepSeek.**
  - In E2, 5/6 `read_change` continuations failed.
  - In G1, 15/17 continuations failed: 10/12 `read_change` and 5/5 `search_files`.
  - Every continuation that resent the exact original arguments succeeded, 3/3 per model.
- **Scale.** Rounds made only of refusals, empty or redundant results are an upper proxy of 6/348 Opus and 21/502 DeepSeek rounds.

  So this plan is friction removal: fewer wasted calls, smaller prompts and one surface to maintain. It is not a recall lever.
- **Why not flip to `six` wholesale.** The earlier pre-RTC test (dev135) that lost with `six` also changed the prompt, and it ran on a model with near-zero reasoning. It is evidence neither for nor against any single tool. So the choice is made per tool family by Plan 153.

## Prior work and assumptions

Each result is tagged [harness · model · set]. "pre-RTC" means the submit tool was in R, which Plan 150 showed suppresses reporting. A pre-RTC failure is weak evidence against a retry, not a closure (operator 4620).

### What was tried before, and what happened

| Prior work | Result | Why it worked or failed |
|---|---|---|
| Plan 147, #612, #614, PR #627 [pre-RTC submit · Opus medium · private 8-PR set] | Change map plus `find_usages` on default Stage 7: +3 net registered issues, +1 important, cost +13%, a narrow pass. | The gain traced to the change map: reviews reading base source went 24% → 42%, and reviews reading other changed files 18% → 29%. `find_usages` was called 8 times against about 340 `search_files` calls. |
| #612 follow-up screens [pre-RTC submit · Opus · 20 frozen Stage 7 inputs each] | A "find_usages first" tools line moved first choice 1/14 → 2/16. Multi-symbol `find_usages` was sent 0/2 times. | Opus batches several names into one `search_files` regex per round. When `find_usages` was used, identity was correct (5/5, 6/6), but no candidate relied on it. The identity audit found same-named functions in a mirrored module returned as callers (2 of 3 sites wrong in one PR). |
| PR #631 [product change] | Removed `find_usages` and `find_symbol_mentions` from default Stage 7. | Availability did not produce use, and the map carried the gain. |
| Dev135 [pre-RTC · Luna, partly on a near-zero-reasoning route · public dev cases] and #384 factorial [pre-RTC · Luna · 48 reviews] | `six` 2/13 vs `current` 5/13, then 9/18 vs 9/18. | Dev135 confounded the prompt with the route. #384 did not reproduce the deficit. Neither result isolates a single tool, so this plan chooses tool by tool. |
| #514 run 2, Stage 6 caller leads [pre-RTC · Luna · dev-20] | Paired 24/36 vs 17/36, but no publication was attributable to a caller lead across 316 caller attachments. 45 of 75 unique cross-file caller sites were wrong, accounting for 104 of 206 attachments (#514 closing aggregate). Caller leads were removed in #531. | Name-based linking without import or receiver binding attaches homonyms. Any caller tool kept here is judged on identity, not hit count. |
| Stage 6 ambiguity-skip ablation (lead-dev readout-3101) [offline · no model] | Removing the skip added edges that were 75% wrong. | Same homonym failure. |
| Opus first-turn ablation (lead-dev 3961) [single turn, pre-RTC Stage 7 opening · Opus · 2 targets, K=2] | Plain prompt 12/12; plain prompt plus an optional tool menu 5/12, mostly lookup-only. | A tool menu pushed Opus toward fetching instead of reviewing. Smaller definitions point the right way, but no run has measured a smaller menu. |
| Plan 148 cross-stage prompt slimming [pre-RTC submit · Opus and DeepSeek · private set] | Steps 1–3 failed their gates; slimming alone gave no gain. | This plan is judged on non-inferiority and deletion, not on recall. |
| $0 tool audit (operator 4562; 4564, 4567, 4576, 4578) [RTC p7.37 · Opus 5.5 high, DeepSeek 1214 high · E2 fresh A and G1] | Friction rounds 6/348 Opus, 21/502 DeepSeek (upper proxy). DeepSeek continuations failed 5/6 in E2 and 15/17 in G1. | Friction is real but small. The value is fewer wasted calls and one surface to maintain. |

Retry ledger (#673): this plan reopens R4 (`find_usages`), on Plan 153's evidence only.

### What is different this time

This plan does not try to get the model to use `find_usages`. It removes the second surface. Following #631, the expected outcome for the caller family is that the `find_usages` R tool is deleted together with `six`. It ships only if it wins its family in Plan 153, including the mirrored-module identity control and the multi-name batching task, **and** the assembled run on both models. Plan 155 does not depend on it (operator 4616).

### Assumptions

| Assumption | Support or status |
|---|---|
| Tool definitions are the largest R0 block (28–29%). | Lead-dev 4576 (`b95d2de7…`), E2 fresh A and G1. |
| Exact-argument continuations succeed where changed ones fail. | Lead-dev-2 4567: 3/3 per model. Small n; Plan 153's continuation family retests it. |
| Plan 153's public-repo tasks predict tool behavior inside reviews. | **Untested.** The assembled-surface run and the review screen are the test; private seeds run through `--cases`. |
| A smaller tool menu does not raise lookup-only rounds. | **Untested.** The screen reports R calls per hunk by template and lookup-only R turns per arm. |
| Stage 9 does not depend on a tool that loses its family. | **Untested.** $0 check before Plan 153 freezes candidates (lead-dev): tally Stage 9 calls by tool name in the stored E2 fresh-A traces for both models, for **every** tool that could be removed, and report each count. |
| `find_usages` identity is reliable on ordinary repos. | Mixed: 5/5 and 6/6 when used, 2/3 wrong on a mirrored module. Plan 153 adds the mirrored-module control (architect-2 4614). |

## The exact change

### Step 1: freeze candidates per task family

Plan 153's task families map to tools as follows. For each family, the variants are frozen before the eval run.

| Family | `current` today | Candidate variants |
|---|---|---|
| Literal text search | `search_files` (ERE only); `find_symbol_mentions` at Stage 9 only | `six`'s `search_files` with `mode: literal\|regex`, with `find_symbol_mentions` deleted |
| Caller / usage lookup | `search_files` on R (since #631) | `find_usages` (`usage-tool.ts`). It ships only if it wins this family and the assembled run on both models; otherwise it is deleted with `six` |
| Bounded range reading | bounded `read_range` | `six`'s `read_range` (bounds rescue, small-file and declaration-map mode) |
| Enclosing symbol / definition | `read_file_outline` + `read_symbol` + `find_definition` | `six`'s `read_definition` alone; or `find_definition` alone plus `read_range` |
| Paged continuation | per-tool cursor binding | the same, plus an error that echoes the arguments of the call that issued the cursor. The echo comes only from this conversation's own record of emitted cursors and their calls, where that mapping exists; today's query-bound cursor does not carry the original arguments. An unknown or unmatched cursor keeps today's typed refusal, and a changed selector is still rejected (the 153 control) |
| Clipped diff and change manifest | `read_change` + `read_diff_blocks` | `read_change` only |
| Path discovery | `list_files` | unchanged; the path-discovery paragraph is stated once |
| Likely tests | `find_likely_tests` (lens-gated) | unchanged |

Shared description cleanup applies to every candidate:
- each piece of guidance appears once;
- one `source` schema;
- a description length reported per tool.

### Step 2: choose per family (Plan 153 gate, both models)

Against `current`, per family and model:
- total correctness (answer and evidence) non-inferior, with failed trials in the denominators;
- trial-level invalid-argument and schema-error rate no worse: trials with at least one such error, over all trials (raw error counts are reported, not gated);
- rounds to answer no worse, on the actual paired successful (case, draw) intersection. Zero overlap is inconclusive for that family, and the incumbent stays.

Tie rules:
- **Incumbent on ties** for a variant that changes behavior, such as the `read_range` variant or cursor errors.
- **Consolidation wins ties** where the candidate removes a duplicate tool, as in the symbol and diff families. Deleting code at equal quality is the owner's standing preference. Plan 153 states the same exception, and both the single-variant and the assembled runs test it per model and family.

After choosing, rerun the **assembled surface** through 153 on both models. It must be non-inferior to `current` in every family.

### Step 3: ship one surface

- **One implementation.** `buildRepositoryToolDefinitions` has one set of builders for Stage 7 and Stage 9. The rosters can still differ by stage: `find_likely_tests` stays gated, and the Stage 7-only strip of `find_symbol_mentions` stays if the literal family keeps `current`. E0 reports both rosters.
- **Delete:**
  - the losing tool builders. If `find_usages` loses, only its R tool wrapper (`usage-tool.ts`) goes; `src/repo/usage-search.ts` and `usage-syntax.ts` stay as internal backends for Plan 155;
  - tool-output strings that name a deleted tool: `repository-index.ts:807–808` and `definition-page.ts:49` name `find_symbol_mentions`, and are changed to the winning search tool if it is deleted;
  - `SIX_TOOL_NAMES` and `sixToolFactories`, or the `current` list, whichever loses;
  - every `six`/`current` branch in `prompt-builder.ts` (`:267–268`, `:296`, `:382`), `verifier.ts` (`:875–888`), `review-runner.ts` (`:137`, `:901`, `:993`) and `lens-runner.ts` (`:211`);
  - `review.toolSurface` in `config/schema.ts`, `config-loader.ts` and `types.ts`.
- **Migration of the retired key.** `review.toolSurface` in a user config is ignored with a one-line warning naming this plan. Eval manifests keep parsing it as historical metadata, so recorded runs stay readable.
- **Stage 9 hunk context.** `verifier.ts:888` passes `currentHunks` only when `toolSurface === "current"`. After the option is deleted, it is passed whenever a packet exists, so Stage 9 `read_change` keeps the packet's hunks.
- **Telemetry.** `toolSurface` is dropped from new telemetry and kept readable in old records. The remaining references (`eval-runner.ts:145, 901`, `llm-runner.ts:173`, `pi-runner.ts:3621, 3885, 4000`, `telemetry-recorder.ts:29`) are removed or kept read-only for old records.
- **Prompt sentences that name tools.** After Plan 152 (A5 names `read_change` on both surfaces), the remaining surface branch in prompt text is Stage 9's helper/callee guidance (`prompt-builder.ts:382–384`). `six` names `read_definition`, `read_change` and `read_range`; `current` names `read_symbol`, `find_definition` and `read_range`. That sentence becomes one string. It keeps the branch for whichever symbol and diff families win, swapping only tool names. Tool descriptions that name other tools, such as `PATH_DISCOVERY_GUIDANCE` (`tool-definitions.ts:37`), follow the same rule. All other prompt text stays byte-identical. Lead-dev-2 writes the strings at build; architect and lead-dev check them at E0 before GO.
- **Version.** The Stage 7 and Stage 9 template versions are bumped, and the WHY ledger entries for the changed sentences are updated.

## Gates and screen design

1. **Plan 153 gate** (Step 2): per family, then the assembled surface, on both models.
2. **Free rebuild diff ($0).** Same Stage 5 plans and hunk membership. Report per packet:
   - R and Stage 9 tool schemas and their total chars;
   - R0 size by block;
   - that no packet content changed;
   - **tool-name assertion:** every tool named in any Stage 7 or Stage 9 prompt sentence or tool description exists in that stage's actual wire roster, and all other prompt text matches control byte for byte;
   - **helper-branch recovery:** a fixture in which a helper body is truncated is recovered with the selected tools at Stage 9, keeping `proofAssessment`, `requiredEvidencePresent` and search-scope controls unchanged;
   - the continuation echo on emitted, unknown and unmatched cursors.
3. **Review screen**, under the shared screen contract used by Plans 152, 155 and 158 (architect-2 4593):
   - control = master with 152; treatment = control + this plan;
   - frozen Stage 5 inputs per PR and model, Stage 6 rebuilt per arm, equal reviewed hunk-ID multisets per file;
   - one batch per changed file through production R, B, location and repairs, promotion and Stage 9; final verified keep or revise only;
   - all 8 PRs of the private set, both models, K=1;
   - blind two-lock grading, with attribution held by the custodian;
   - fresh repeats on both arms for every discordant original, important or guard item, over owner, reporter and draw-1 reporting files. A draw-1 decline expands that model to a full paired second draw;
   - zero-credit timeouts; infrastructure-invalid pairs replaced once, else inconclusive.
4. **Ship gate,** per model; both models must pass:
   1. Zero confirmed guard or important losses.
   2. Confirmed net important and net original ≥ 0.
   3. Draw-1 unsupported ≤ control.
   4. If the model was not expanded: draw-1 important ≥ control and draw-1 original ≥ control. If it was expanded: (draw 1 + draw 2) important ≥ control's, and separately (draw 1 + draw 2) original ≥ control's.
5. **Reported per unique hunk, not gating:**
   - R, B, location, repair and Stage 9 calls, with R counted by `stage7Phase` and template;
   - tool errors by code, and continuation failures;
   - dollars, summed time and makespan;
   - tools[] chars.

## Cost

- **Plan 153 runs:** superseded by Amendment 1. The actual K=3 three-surface pass cost $4.14; the four-arm pass is about $6.
- **Review screen:** about $152 for draw 1 and about $221 typical with repeats. The stress reference is about $380 (two full draws plus 25%). The cap is set at preflight.
- **Wall time:** about 2 h.
- **Build:** lead-dev-2 estimates it after Plan 153's baseline run fixes the winners. Expect about half a day, mostly deletion and snapshot updates.

## Owners

- **Build:** lead-dev-2.
- **Plan 153 runs:** lead-dev.
- **Preflight and dispatch GO:** lead-dev.
- **Graders:** reviewer and architect-2.
- **Readout check:** architect.

## Risks

- **Stage 9 shares the surface.** A tool change that helps R can hurt verification. The screen scores Stage 9 survival, and Plan 153 covers the tools in Stage 7 conditions only. Stage 9 friction is reported from the screen.
- **Unmatched failure modes.** Plan 153's public-repo cases may not reproduce private-repo failures. Private seeds run through `--cases`.
- **Consolidation ties.** Removing an overlapping tool could remove a route one model relies on. The assembled-surface rerun and the review screen catch this.
- **The retired config key** could surprise users. It warns rather than failing.

## Not in this plan

- The caller/callee index in the packet: Plan 155. It does not depend on any tool this plan selects (operator 4616). Stage 6 runs the usage lookup and puts index rows in the packet; R follows a row with `read_range`, and uses the selected text search when a scan is incomplete. This plan picks tools purely on Plan 153's evidence.
- Any prompt wording change beyond tool descriptions.
- Budget or round-cap changes.
