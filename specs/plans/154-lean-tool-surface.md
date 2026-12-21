# Plan 154: One lean tool surface for Stage 7 review and Stage 9, chosen tool by tool

Status: plan only. Final when architect, architect-2 and lead-dev-2 sign the same hash, reviewer has no open finding and operator has checked it (operator 4629). Any single budget request under $400, including holds and expansions, is pre-approved; a screen that would cross $400 stops at the cap and asks the owner through operator.
Authors: architect (lead), architect-2, lead-dev-2. All three sign before any build.
Base: master after Plan 152 lands (`400d47f` + 152). Tracker: #676 under #673.
Depends on: Plan 153 (tool evals). The surface chosen here is measured by 153 before any review screen.
Evidence:
- the $0 setup and tool audit (operator 4562): lead-dev-2 4564/4567 (`56eba8d6…`); lead-dev 4576 (`b95d2de7…`) and 4578 (`0879b0dc…`); reviewer 4573; architect-2 4575/4581.

Only aggregates appear here.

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

- **Plan 153 runs:** about $13–24 per full two-surface run. With per-family variants and the assembled rerun, expect about $40–60 in total (lead-dev-2 confirms at build).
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
