# Plan 152: Packet hygiene — show Stage 7 review the planner's notes and the code, not duplicated or internal data

Status: plan only. Final when architect, architect-2 and lead-dev-2 sign the same hash, reviewer has no open finding and operator has checked it (operator 4629). Any single budget request under $400, including holds and expansions, is pre-approved; a screen that would cross $400 stops at the cap and asks the owner through operator.
Authors: architect (lead), architect-2, lead-dev-2. All three sign before any build.
Base: master `400d47f` (0.16.0; code-identical to `e82379c`). Tracker: #674 under #673.
Evidence:
- the $0 setup and tool audit (operator 4562): lead-dev 4563/4571/4576 (`b95d2de7…`); lead-dev-2 4564/4567/4569/4586 (`56eba8d6…`, `d48f2073…`); reviewer 4573/4585; architect-2 4575/4577/4581 (`44b3eab8…`, `40f864ce…`);
- lead-dev's screen check 4582.

Only aggregates appear here. Case-level evidence stays in private directories, cited by message number or hash. "The private 8-PR set" is the external set used in Plans 150/151; "E2 N" is the 32-file roster from the #671 E2 screen.

## Decision

Change what the Stage 7 review step (R) is shown, in five parts, under one R prompt version, **p7.43**.

**Invariant:** identical hunk membership and an identical budget policy. B (p7c.1), Stage 8, Stage 9 (p9.35) and the composer are unchanged.

**Allowed, and measured at E0:**
- A3's change-tool output;
- any R tool-roster or context change that follows from A1.

- **A1 — planner notes.** Keep every Stage 5 focus note. Drop the relationship notes that already appear in related context. Render the notes in their own block.
- **A2 — render diet.** R sees only fields that name code it sees or code it is missing. Exact duplicates and internal routing state go.
- **A3 — change manifest.** A compact per-file manifest replaces the hunk-row change directory.
- **A4 — equal-start anchors.** Normalize a same-side `startLine === line` anchor to the single-line form before validation. This part lands only if a blind placement check passes.
- **A5 — stale notice.** The clipped-patch notice names the tool R actually has, and a duplicated sentence is removed.

This is friction removal, not a new review strategy. It ships if it is no worse than master on both models (owner rule: merge what beats or matches master).

## Why: what the audit shows

1. **Planner focus notes are thrown away before R sees them.**
   - Stage 6 keeps at most three attention notes per packet (`MAX_ATTENTION_NOTES`, `packet-builder.ts:152`).
   - When relationship notes exist, they take two slots (`:649`), and the decision's generic reason takes the third (`:611–613`). The relationship notes are strings like "symbol X is mentioned inside symbol Y", which `relatedChangedContext` already shows.
   - In the private 8-PR set, 25/30 Opus and 68/86 DeepSeek focus notes are evicted. 12/16 Opus and 31/47 DeepSeek packets that had focus notes lost all of them.
   - The evicted notes are concrete, hunk-specific checks (4569).
   - For misses whose owner packet lost a note, the note named the missed mechanism in 3/26 Opus and 5/28 DeepSeek cases, and pointed near it in 13 and 16 (4585).
   - So this is a measured candidate, not a proven recall fix. It ships on non-inferiority.
2. **R's prompt is mostly not the diff.** Shares of the R0 request (system + user + tools), Opus / DeepSeek, E2 fresh A (4564):

   | Block | Share |
   |---|---|
   | numbered diff (`contentWithLineNumbers`) | 7.8% / 7.5% (about 4% on important-miss packets) |
   | tool definitions | 29% / 28% (Plan 154) |
   | exact duplicate diff fields (`hunks[].lines`, changed-line-number arrays) | 13.0% / 12.4% |
   | intent copied three times (summary title, declared intent, `intentSignals`) | 7.8% / 7.4% |
   | internal routing metadata and overlapping symbol lists | 13.8% / 13.2% |

   Stage 5 lenses project no Stage 7 guidance (`lens-runner.ts:221`, `passSkillIds = []`), yet R reads them as strings. Seven added-file packets repeat the whole file.
3. **The change directory is clipped on most packets.** It uses one row per hunk, repeats the file label, and is capped at 2,400 chars. It is clipped on 128/157 packets per model in the private 8-PR set, and 65/80 in E2 N. L's compact format (built and tested earlier, `3a98f6a0`) gets that to 50/157, with only the largest PR paging (4586).
4. **One anchor format forces avoidable location calls.**
   - B often marks a single line as a same-side range whose start equals its end.
   - The validator rejects any `startLine >= line` (`diff-parser.ts:160`). This matches GitHub's API, where a single-line comment has no start line, but it sends the candidate to a location-clarification call.
   - In the stored runs this caused 4/39 Opus and 36/71 DeepSeek location calls in E2, and 2/29 and 39/68 in G1 (4575/4576).
   - In 17 E2 cases, clarification chose a different endpoint, so placement must be checked before adopting the change.
5. **A stale notice.** On the current tool surface, the clipped-patch notice tells R to use `read_diff_blocks` with packetId (`prompt-builder.ts:296`), although `read_change` with hunkId is in R's tools. "Answer in plain text." is followed by "...give your final review in plain text." (`:94–95`).
6. **What the audit rules out as the main miss cause.**
   - Rounds made only of refusals, empty or redundant results are an upper proxy of 6/348 Opus and 21/502 DeepSeek rounds.
   - Every cross-file guard mechanism had its witness reachable or read (15/15).
   - So this plan removes friction. It is not expected to fix recognition by itself; Plan 156 tests recognition.

## Prior work and assumptions

Each result is tagged [harness · model · set]. "pre-RTC" means the submit tool was in R, which Plan 150 showed suppresses reporting. A pre-RTC failure is weak evidence against a retry, not a closure (operator 4620).

### What was tried before, and what happened

| Prior work | Result | Why it worked or failed, and how it bears on this plan |
|---|---|---|
| Plans 67/72, `MAX_ATTENTION_NOTES = 3` [pre-RTC · 2026-06 eval runs 16–17] | The cap was set for prompt size. Plan 72 then reserved two slots for relationship notes after planner notes evicted them in one run. It allowed a larger cap only if telemetry showed the extra notes were useful. | The cap was a size guess, not a measured limit. The audit shows what it evicts: Opus 25/30 and DeepSeek 68/86 focus notes (lead-dev-2 4564). For misses whose owner packet lost a note, the note named the missed mechanism in 3/26 Opus and 5/28 DeepSeek cases, and pointed near it in 13 and 16 (reviewer 4585). **A1** |
| Plan 141 context ladder and 141b/d [pre-RTC submit · Luna high, then DeepSeek 1017 · 3 frozen packets, K=5] | On Luna, L1 (focused hunk and function) and L2 (plus the deciding source) scored 0; cross-file evidence (C) scored 1/5 on one target. Only a stacked class cue flipped targets. | Neither rung was a trial of planner notes, so 141 neither supports nor refutes A1. A1 is the owner's instruction to keep the planner's notes (operator 4572), screened for non-inferiority. **Whether retained notes improve recognition is untested.** **A1** |
| Plan 148 cross-stage prompt slimming [pre-RTC submit · Opus and DeepSeek · private set] | Steps 1–3 failed their gates; slimming alone gave no gain. The paired screens did find real control bugs. | A2 is not expected to raise recall. Its gate is non-inferiority, and its value is the removed duplication. **A2** |
| Opus ablation and block screen (lead-dev 3961, 4046) [single turn, pre-RTC Stage 7 opening · Opus · 2 and 5 targets] | Plain prompt 12/12 vs the real Stage 7 opening 1/12. In 4046 each Stage 7 block was added to the plain prompt individually: plain 5/5 vs 1–3/5 for each of five completed arms. | That evidence concerns instruction blocks, which RTC (Plan 150) already replaced. A2 removes data fields, not instructions. Whether a leaner packet changes lookup behavior is **untested**; the screen reports R calls per hunk. **A2** |
| #671 E2 arm G, same-file grouping **plus** E3a field strip [RTC p7.37 vs p7.40 · Opus 5.5 high, DeepSeek 1214 high · private set N] | FAIL on both models. DeepSeek 2 of 24 losses lost exact witness lines from the shared context budget; Opus had 0 witness-line intersections. | E3a was never tested alone. Its exact-duplicate strip removed no witness line, but the confound remains. A2 takes E3a's strip without grouping. **A2** |
| #627 change map (Plan 147) [pre-RTC submit · Opus medium · private 8-PR set] | +3 net registered, +1 important; reviews reading other changed files rose 18% → 29%. | More of the change in view helped once. **A3** |
| #671 E1, change list **plus** cross-file sentence [RTC p7.37 vs p7.39 · both models · private set] | FAIL. Opus unsupported 13 → 22. The compact list restored 25/25 previously omitted decisive target hunks, but it was confounded with the sentence. The joint FP note (`3fac1d23`) attributed 4/14 Opus and 2/13 DeepSeek C-only FPs to cross-file speculation. | The list alone is **untested**, and per the owner a confounded failure is not a closed idea (operator 4620). Reviewer 4555 kept L closed as a recall arm, because no important miss is shown to have an omitted witness. Here A3 is a recoverability fix, not a recall claim. Gate 3 (unsupported ≤ control) guards E1's risk. In E2, L was excluded by the campaign makespan rule (+3,716 s of campaign schedule as a third arm), not by its own runtime. **A3** |
| #561 budget analysis [pre-RTC · stored baseline arms, 2,222 packets] | 61/61 misses had their anchor delivered; hard-limit pressure was 3/61 for misses vs 9/75 for finds. | This plan does not change budgets. **All** |
| #262 shortened-patch notice (WHY ledger) | The notice exists to make omitted rows visible and name recovery tools. | A5 keeps the purpose and fixes the stale tool name. **A5** |

Retry ledger (#673): this plan reopens R1 (the compact list, A3) and R3 (the E3a strip, A2).

### What is different this time

- **A1** stops discarding notes the planner already wrote. It adds no new cue and is not claimed as a recall lever.
- **A2** strips only exact duplicates and internal fields, with no grouping and no instruction change.
- **A3** ships without E1's sentence and is judged on recoverability and non-inferiority.

### Assumptions

| Assumption | Support or status |
|---|---|
| Notes are evicted at the rates above. | Lead-dev-2 4564 (`56eba8d6…`). |
| Retained notes do not hurt review. | **Untested.** The screen tests it. |
| The 13 dropped fields carry nothing R needs that the packet does not already hold. | Supported for E3a's exact duplicates (`44c6816b`). **Untested** for the internal metadata fields and `intentSignals`; the screen tests it, and the readout reports removed-field cue use. |
| Normalizing `startLine === line` gives the placement the clarifier chose. | **Untested.** The $0 blind placement check over the 81 calls (A4) tests it before any spend. |
| L's list leaves 50/157 packets clipped, all in the largest PR; the other 7 PRs have none. | Lead-dev-2 4586 (`plan-a-free-diff.mjs`, `4a6eb37a…`). |
| Leaner packets do not push R toward more lookups. | **Untested.** Reported per unique hunk in the screen. |

## The exact change

One commit per part on `peter/plan-152-hygiene` off `400d47f`. There are no new constants and no flags.

### A1 — planner notes (`src/pipeline/packet-builder.ts`, `src/skills/prompt-builder.ts`)

- **Delete:** `mergeAttentionNotes`, the relationship-note candidate, compare and telemetry helpers, and `MAX_ATTENTION_NOTES` (`:152, 620–760`).
- **`attentionNotesForDecisions` (`:602–618`) emits:**
  - every focus note;
  - then each surrounding-context hint's reason;
  - then `decision.reason` **only** for a decision with no focus note, still behind `isDisclosableCoverageReason`;
  - deduped, with the existing 300-char per-note truncation.
- **Context.** `buildContext` uses `attentionNotes.length > 0 || relatedChangedContext.length > 0` (`:2087`). This is an attempt to preserve the current context-risk signal; E0 tests whether context actually stays unchanged. No relationship label returns to R.
- **Render.** The notes render as a fenced untrusted `planner-notes` block before `review-hunks` and leave the JSON. The largest packet carries 4–5 notes, about 300–600 chars.
- **Rejected:** a narrower slot swap that keeps the cap (architect-2 4577; it restores 19/25 Opus and 51/68 DeepSeek). It keeps a constant and still drops notes.

### A2 — render diet (`renderPacket`, `prompt-builder.ts:769–801`; R render only)

`ReviewPacket`, B, Stage 8, Stage 9 and the composer are untouched.

**Rule:** R keeps a field only if it names code R sees or is missing, or is an id R's tools take (lead-dev-2 4586).

- **Keep (14 fields):**
  - `path`, `oldPath`, `fileStatus`, `isDeletedContent`, `fileContext`;
  - `contextText` (with E3a's exact added-file strip);
  - `relatedChangedContext`, `candidateDependents` (until Plan 155);
  - `testCoverageDelta`, `relevantTests`;
  - `hunks` (dieted), `symbolFacts`, `contextDegradationReasons`, `surroundingContextHints`.
- **Drop (13 fields):**
  - `id`, `kind`, `language`, `reviewPriority`, `coverage`, `reviewProfile`, `lenses`, `labels`;
  - `attentionNotes` (moved to the A1 block);
  - `intentSignals` (the third intent copy; it stays on `ReviewPacket` for Stage 9);
  - `packetSymbols` (overlaps `symbolFacts` on 62/80 packets);
  - `contextQuality` and `degraded` (`contextDegradationReasons` names the actual omission).
- **Per hunk, drop** `lines`, `changedNewLineNumbers` and `changedOldLineNumbers`. These are the exact duplicates removed by E3a (`44c6816b`), extracted **without** its grouping.
- **Per hunk, keep** `contentWithLineNumbers` and every truncation field: `truncated`, `omittedLineCount`, `omittedChangedLineCount`, `omittedChangedRanges`, `partialChangedLine`. The fake runner's numbered-row parser from E3a comes with it.
- **Fake runner.** `fake-runner.ts:104–106` reads `packet.lenses` for the fake hint marker. It switches to `defaultFakeLenses(packet.path)`, and the converter's hint syntax (`:155`) is kept. One trigger+hint packet is tested end to end with the trimmed R payload (architect-2 4589).
- **`id` drop.** `read_diff_blocks` accepts `path` as a complete selector (`tool-definitions.ts:299–313`). Every observed R call in the stored runs used `path`, never packetId (lead-dev 4591). B's packet header keeps packetId. The path and hunkId routes are tested with the dieted render, including a file with more than one packet.
- **`intentSignals` drop is a deliberate input change, not only dedup.** `declared-intent` shows only the PR body or the first commit body (capped at 1,000 chars). `intentSignals` adds independently capped commit-body snippets, and text absent from the other blocks appears in 71/80 E2 and 138/157 G1 R openings per model (lead-dev 4591). Plan 152 removes these extra author-intent cues from R, consistent with keeping `diffUnderstanding` out. Stage 9 keeps the packet's signals. The free diff reports the omission per packet.
- **Title.** Strip the PR title from `declared-intent` **after** the 1,000-char intent cap, and only when the summary starts with the complete title (E3a rule).

### A3 — change manifest (`src/repo/read-change.ts` and its callers)

- Cherry-pick L's compact list (`3a98f6a0`): per-file rows with changed line ranges, `[assigned]` marks, caller-derived row splitting, and short identifiers for unfittable labels.
- It already deletes `MAX_PROMPT_DIRECTORY_CHARS` (2,400) and the row and label caps. The prompt uses the existing `MAX_DIRECTORY_CHARS` (3,800), and tool pages use `min(maxDiscoveryResultChars, MAX_DIRECTORY_CHARS)`.
- **Invariant: full recoverability with explicit omissions**, not zero initial clipping. Every omitted row is counted in the first page, and the existing change tool walks the rest with forward progress.

### A4 — equal-start anchors (B → anchor path, before `validateDiffAnchor`)

- If `startLine === line` and `(startSide ?? side) === side`, drop `startLine` and `startSide`.
- Everything else keeps the strict validator, including `startLine > line` and side mismatch, and the existing quote fallback.
- This part lands only if the placement check below passes. Otherwise its commit is left out before A′ is locked.

### A5 — notice and wording (`prompt-builder.ts:94–95, 296, 311–312`)

- On the current surface, the clipped-patch notice names `read_change` with hunkId.
- The duplicate plain-text sentence is removed.

## What gets deleted

- `MAX_ATTENTION_NOTES`, `mergeAttentionNotes` and the relationship-note helpers (about −100 LOC).
- `MAX_PROMPT_DIRECTORY_CHARS` and the directory row and label caps (via `3a98f6a0`).
- Three duplicate per-hunk fields and thirteen R-rendered packet fields.
- The stale notice branch.

## Gates and screen design

### E0 ($0, before any spend)

1. **Free rebuild diff** (lead-dev-2's `plan-a-free-diff.mjs`), over the private 8-PR set (157 packets per model) and E2 N, both models.
   - Freeze the same Stage 5 plans and hunk membership, then rebuild each arm's packets.
   - Report per packet:
     - hunk membership (must be identical);
     - `contextDeliveredRanges`;
     - context text;
     - review profile, `toolBudget` and lenses;
     - **the actual R tool schemas**;
     - R0 size by block;
     - the planner-note join, generated → attached → rendered (lead-dev 4571);
     - manifest clipped share and page-walk reach at both configured allowances (2,000 and 4,000 `maxDiscoveryResultChars`).
   - The zero-context-flip and roster expectations are hypotheses. Any unexplained change in context, profile, budget or tools blocks dispatch.
2. **Contract check.** With tools and network blocked, the R→B and Stage 9 contracts produce identical outputs on identical fixture inputs. The report separates expected prompt and tool-route changes from anything downstream.
3. **A4 placement check (blind).**
   - The denominator is all 81 affected location calls (40 E2, 41 G1): 26 with the same endpoint, 35 different, and 20 failed or unavailable. 31/81 lack `startSide`.
   - A neutral custodian (lead-dev-2) exports randomized, opaque alternatives with only the pinned diff and the original finding. Nothing in the export reveals paths to run data, the model, the method, the outcome or the start metadata.
   - reviewer and architect-2 lock independently, then reconcile before unblinding. **Both locks are exposed independent grades, not clean-blind ones.** architect-2 produced the native audit, and reviewer saw the same stored runs. Each discloses this in their lock, and the operator accepted it (4590) because A4 is a bounded efficiency fix that must not lose placements.
   - Correctness is frozen per option: both or neither may be correct, and summary-only counts as correct when no suitable changed line exists.
   - Every difference is scored, including the 20 cases with no placement, and the report says how many cases never got an inline anchor.
   - **A4 passes if normalized placement is correct at least as often as the baseline on each model.** On any loss, A4 is excluded.

### Screen (paid): the shared screen contract (architect-2 4593, also used by Plans 154, 155 and 158)

- **Freeze.** Pin the base tree, roster hashes, diff revisions, and one Stage 5 input per PR and model, all shared by both arms.
  - Rebuild Stage 6 per arm, and verify equal reviewed hunk-ID multisets per file.
  - Arms: fresh control (`400d47f`) vs treatment (this plan), interleaved, K=1, both pinned routes (Opus 5.5 and DeepSeek 1214 high, as in E2).
- **Unit.** One batch per changed file. All of that file's packets go through production R, B, location and repairs, promotion, and Stage 9.
  - All 8 PRs of the private set, 157 packets per model, because the treatment changes every packet.
  - Score the final verified keep or revise only. Stage 10 publication is a separate endpoint and is not measured here.
  - Use the HTTP/1.1 shared meter with holds. The cap is the repriced stress cost + 25%. lead-dev runs the preflight.
- **Truth.** Freeze the private set's 85 originals, 10 important, and 17 model-specific guard pairs (15 mechanisms), with their owner and reporter files.
  - A mechanism counts when found anywhere in the scheduled PR slice. Literal, independently stated extras are scored too.
  - Dedupe once per PR, model, arm and draw, by mechanism, unsupported findings included. Novel valid, found later, pre-existing and uncertain stay separate.
  - Partial and empty units stay in. A result missing because of a timeout earns zero.
  - An infrastructure-invalid pair is replaced on both arms once. If it is still invalid it is inconclusive, and no arm advances on it.
- **Grading.** reviewer and architect-2 independently lock opaque judgments and exchange digests before reconciling, then co-sign one sheet per draw. Only the custodian sees attribution until both draws are co-signed.
- **Repeats.**
  - Run a fresh repeat on both arms for every discordant original, important or guard item, over the frozen owner and reporter files plus the actual draw-1 reporting files. The union of units runs once.
  - If draw-1 important or original declines for a model, that model gets **a full paired second draw instead of** targeted repeats. The cost ceiling is then two full draws.
  - Confirmed transitions score draw-1 discordances only: +1 or −1 when the repeat agrees in direction, else 0 and reported as unstable. Never pool selective repeats or take the best draw.
- **Ship gate,** per model; both models must pass:
  1. Zero confirmed guard or important losses.
  2. Confirmed net important and net original ≥ 0.
  3. Draw-1 unsupported ≤ control.
  4. If the model was not expanded: draw-1 important ≥ control **and** draw-1 original ≥ control.
     If the model was expanded: (draw 1 + draw 2) important ≥ control's (draw 1 + draw 2) important, **and**, separately, (draw 1 + draw 2) original ≥ control's (draw 1 + draw 2) original.
     Gates 1–3 still apply in both cases.
- **Reported per unique hunk, not gating:**
  - R, B, location, repair and Stage 9 calls, counting R by `stage7Phase` and template (4563);
  - dollars, summed time and actual makespan;
  - R0 size by block;
  - per-part diagnostics, so a later split is cheap if a regression appears (operator 4620 G3): planner-note delivery (A1, generated → attached → rendered); removed-field cue use (A2: for each dropped field, including `intentSignals`, whether its unique content appears in control R's claims or tool-call arguments, and how that changes in treatment; attribution data, not a causal result); manifest clipping and page-walk reach (A3); location calls and placement (A4);
  - unstable items and one-draw losses.
- **If the gate fails,** split into A1 / A2+A3+A5 / A4 to attribute, on the same frozen inputs.

## Cost

At E2 fresh-A rates ($36.12 Opus and $2.57 DeepSeek per 80 packets; lead-dev 4582):

| Item | Cost |
|---|---|
| Draw 1 | about $152 |
| Draw 1 + repeats, typical (E2's +45.6% repeat ratio) | about $221 |
| Stress reference: repeats cover the whole roster | about $304, or about $380 with +25% |

The cap is set at E0 from the frozen repeat scope.
- **Wall time:** about 82 minutes for draw 1, about 2 h in total.
- **Grading:** 32 PR-slice reviews per grader per draw (8 PRs × 2 arms × 2 models), scaling with verified findings.
- **E0 build:** about 4.5–5.5 h (lead-dev-2 4586).

## Owners

- **Build:** lead-dev-2.
- **E0 verification and dispatch GO:** lead-dev.
- **A4 custodian:** lead-dev-2.
- **Graders:** reviewer and architect-2.
- **Readout check against this plan:** architect.

## Risks

- **Noise.** There are only 10 important labels in the private set. The repeat roster and the two-draw fallback limit, but cannot remove, the noise.
- **Removed cues.** Dropping routing fields could remove a cue R used. The screen catches this, and A2's field list records every drop's reason.
- **Notes as framing.** Full notes add planner framing. The reviewer audit found mostly near or unrelated notes, which is why the gate is non-inferiority rather than an expected gain.
- **A4 placement.** Normalization may lose cases where clarification picked a better line. The placement check decides.
- **One PR still pages** its manifest. Recoverability is checked by page walks.

## Not in this plan

- Tool surface: Plan 154, after Plan 153's tool evals.
- Caller/callee index: Plan 155.
- The discovery instruction: Plan 156, re-based on this plan.
- `plan.diffUnderstanding` stays out of R. It is the planner's paraphrase of author intent, and two of eleven historical important misses died on intent at Stage 9.
- No budget, round-cap, promotion or Stage 9 change. The audit found no baseline-level friction there.
