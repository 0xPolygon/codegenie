# Plan 147 — Stage 7 caller discovery (#612, #614)

**Test one combined arm D against A, stock 0.14.0 at `6e5b304`.** The directory points to sibling changes and `find_usages` helps check who depends on them. One pair tests the package for about $75. Separate treatments sharing A cost another ~$37 and cannot show the interaction. Split only if the traces implicate one change. A win supports the package alone.

## Build D

1. In `src/pipeline/lens-runner.ts`, delete the six-only directory condition. Call `tools.readChangePromptDirectory?.(currentHunks, hasTools)` for both surfaces. Keep the existing fence, assigned-first order and 2,400-character bound. Submit-only reviews get the map without paging instructions or tools.
2. Add `stage?: 7 | 9` to `RepositoryToolDefinitionOptions` in `src/llm/tool-definitions.ts`. Pass 7 from the lens runner. Only for current Stage 7, replace `find_symbol_mentions` with `buildFindUsagesTool(tools)`. Keep `search_files` for text fallback. Share the two hint substitutions from `src/repo/definition-page.ts` with Stage 7 definition lookup notes. Preserve paging, packing, errors, Stage 9 and six. No new setting or limit.
3. In `src/skills/prompt-builder.ts`, change only the current tools line below and bump current versions to p7.28/p7.29. Preserve dependent suffixes and enforce exact A/D bindings in `evals/runner/packet-templates.mjs`.

> Use read_change for hunks and read_range for base or head. Trace callers with find_usages or search_files. Inspect definitions with read_symbol or find_definition.

**Prove offline.** Snapshot current, six and submit-only requests, clipped maps, fallback hints, ambiguous names and cursor continuation. Verify unchanged Stage 6 payloads, budgets and Stage 9 requests on fixed inputs.

## Paired decision

After approval, interleave fresh A then D on eight private PRs, K=1, direct Anthropic Opus medium, cache off, full traces. Replay A’s planner in D. Require matching refs, diff, capture, nonempty packet hashes, ranges, budgets and route/effort receipts. Retain partials. Missing pairs or a $90 cap stop are inconclusive. Defer public-10 (~$36 extra).

**Cost.** Across 157 stored inputs the fenced map averaged 2,253 characters. At four characters/token that adds ~88k initial tokens ($0.35), ~$1.53 across 683 calls at uncached input rates. Report actual tool calls, tokens, elapsed time and cost by arm, charging the same live planner to both.

**Reuse C’s Opus rule.** D must gain at least 3 original issues net over A, with gains on at least 2 PRs. Require no important-count decline, precision ≥ A minus 5 percentage points and cost ≤1.25× A. Two blind graders lock then reconcile originals /85 and important /10 once per issue per PR. Count valid/FP/unclear once per publication for precision.

**Audit identity offline.** Deduplicate D’s delivered call, member_call and construct rows by intended target, revision, path and coordinates. Inspect pinned imports, re-exports and receivers. Report correct / (correct + wrong), unresolved separately, for all returned sites and those used in findings. Separate text-only leads. Trace gains to the directory or usage evidence. Hold for review if a wrong identity caused a new FP or no caller was assessable.
