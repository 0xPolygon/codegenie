# Plan 157: Cross-file review after Plan 155 — the E1 sentence alone, then one cross-file pass per PR (conditional)

Status: conditional plan only. It runs only if its trigger fires on Plan 155's readout. Final when architect, architect-2 and lead-dev-2 sign the same hash, reviewer has no open finding and operator has checked it (operator 4629). Any single budget request under $400, including holds and expansions, is pre-approved; arm P's screen with repeats may approach $400, so it stops at the cap and asks the owner through operator.
Authors: architect (lead), architect-2, lead-dev-2. All three sign the same final hash before any build (operator 4606).
Base: master after Plans 152, 154 and 155 land, and Plan 156 if it has shipped. Tracker: under #673 (cross-file path).
Evidence: the $0 setup and tool audit (operator 4562), reviewer 4573 and 4555, architect-2 4575 and 4577, lead-dev 4576; the #671 E1 and E2 results; Plan 151; the 4256/4284 synthesis; operator 4620.

Only aggregates appear here.

## Decision

If, after Plan 155, tracked cross-file mechanisms are still missed, test two arms **in order**, each against a fresh control:

1. **Arm S, one string.** The E1 cross-file sentence, alone, added to the Stage 7 review instruction. E1 failed only in a bundle with a change list and no caller rows, so the sentence by itself was never tested (owner principle, operator 4620). On this base, the bounded, pageable manifest (Plan 152 A3) and the index rows (Plan 155) are already present.
2. **Arm P, one cross-file pass per PR.** Built and screened only if S fails. One extra review unit per PR gets the change manifest, the union of all hunks' index rows and the same read tools as R. Its only job is bugs that cross a file boundary. Per-hunk packets stay unchanged.

The first arm that passes ships, and the other is not built. Neither arm adds a flag or a new constant.

**What the condition is about.** Cross-file checking is required (owner input 2, operator 4572/4604); hunk-only review is not enough. The condition decides only which further step the evidence warrants. It does not decide whether cross-file review matters.

## Prior work and assumptions

Each result is tagged [harness · model · set]. "pre-RTC" means the submit tool was in R, which Plan 150 showed suppresses reporting. A pre-RTC failure is weak evidence against a retry, not a closure (operator 4620).

### What was tried before, and what happened

| Prior work | Result | Why it worked or failed |
|---|---|---|
| #248 adaptive second Stage 7 pass [pre-RTC · Luna · dev set, 80 slots] | +3 net (12 → 15 of 36), but **0** gains came from the second pass. All B-only publications were first-pass candidates. The feature was deleted. | The gains were draw noise in candidates that already existed; a redrawn same-lens pass added nothing. **Used here:** a P gain counts only if the Stage 9 candidate that supports it came from the cross-file unit. |
| Plan 84 Stage 7 ensemble for deep packets [pre-RTC · wave-era models · eval runs 32–53] | Pass-2-only rescues in some runs; others went [0,0] on an escalated packet. It needed a per-run packet cap after a budget breach. | Correctly aimed redundancy stayed probabilistic, and per-packet multiplication drove cost. |
| Plan 141 context ladder and 141b/d [pre-RTC submit · Luna high, then DeepSeek 1017 · 3 frozen packets, K=5] | Cross-file evidence (C) gave 1/5, 0/5 and 0/5 on Luna: no strong contrast. Focus and the neutral question likewise. A stacked one-line class cue flipped 2 of 3. A class line alone in the normal packet did not (141b). | Recognition behaved like an attention and framing limit. The readout pointed to focused per-class passes; P is one, never tested. |
| Opus gap 2938 [pre-RTC 0.13.1 · Opus · private set] | 5 of 29 CC-only misses were behavioral and cross-file. A whole-PR lens was proposed as a gamble and never run. | Untested. |
| 4256/4284 synthesis and lead-dev's $0 checks (`4d78b24d`) [master and RTC H1 · both models · private set and #629] | One whole-change packet was deferred: it delivered 0/9 source-absent rows, and the #629 misses were already delivered. | Never run. Closed by inference, so it stays on the retry ledger (operator 4620). |
| Plan 151 / G1 [RTC p7.36 vs p7.37 · both models · private set] | Unscoped whole-PR review in every packet (p7.36) sent 362/539 DeepSeek and 65/327 Opus candidates to other files. Stage 9 calls rose 888 → 2,770 and 295 → 1,069. Scoping (p7.37) fixed the load, but kept only 2/6 Opus and 7/11 DeepSeek cross-file-only mechanisms. | Whole-PR scope per packet found cross-file bugs but overloaded Stage 9. Per-hunk scope loses them. P is p7.36's successor, with one unit per PR. |
| #671 E1 [RTC p7.37 vs p7.39 · both models · private set] | FAIL on both models. Opus unsupported 13 → 22; other-file findings 1 → 13 (Opus) and 1 → 31 (DeepSeek); DeepSeek duplicates 12 → 45; the important caller bug was not reliably recovered. | Confounded: sentence, compact list and clipped prompt changed together, with no caller rows. The joint FP note (`3fac1d23`) attributed 4/14 Opus and 2/13 DeepSeek C-only FPs to cross-file speculation. **S retests the sentence alone.** |
| #671 E2 [RTC p7.37 vs p7.40 · both models · private set N] | FAIL on both models: DeepSeek 6 confirmed regressions, 18 unstable. | Pooling hunks diluted DeepSeek's attention. E2 tested same-file grouping only; multi-file packets were closed before testing. |
| Reachability audit (reviewer 4573, architect-2 4575/4577) and reviewer 4555 [RTC p7.37 · both models · G1] | 15/15 cross-file witnesses were reachable with tools. Actually read is separate: Opus read the surfaced other file in 4/8 sampled cases, DeepSeek 8/8. 4256 recorded 4/15 and 5/17 missing decisive source or convention. Opus did not raise the important caller issue even though tools could reach it. Of 8 CC-only mechanisms every arm missed: cross-file 3 for Opus, 2 for DeepSeek. | Reach is not the limit, but some misses lacked the decisive source in what was read. Misses are mostly recognition, not only that. |

Retry ledger (#673): arm S reopens R2 (the sentence alone); arm P reopens R11 (whole-PR scope, as one unit per PR) and R14 (a per-class pass). R6 (the whole-change packet) stays open as the candidate if both arms fail.

### What is different this time

- **S** is the E1 sentence without its bundle: the manifest is bounded and pageable (it still clipped 12/80 E1 openings, so the readout measures whether each decisive row was actually present), and caller and callee rows are present. It costs one string.
- **P** is one unit per PR, not one per packet, so verifier load is bounded by one unit's candidates, unlike p7.36. Its single job matches Plan 141's per-class direction, and packet prompts are untouched.
- **Origin-attributed gate for P.** #248's draw-noise failure cannot pass.
- **Fresh arms.** Both arms run fresh, unlike E1's reused A.

### Assumptions

| Assumption | Support or status |
|---|---|
| Cross-file misses persist after Plan 155. | **Untested.** The trigger tests it. |
| The sentence helps once the list is unclipped and rows are present. | **Untested.** S tests it. |
| A dedicated cross-file pass recognizes what per-hunk R misses. | **Untested.** Indirect support only: Plan 141's stacked class cue on Luna, pre-RTC. P tests it. |
| Stage 9 can verify cross-file claims bound to the implicated hunk. | Partial: in #629 [pre-RTC · DeepSeek], 3 of 23 paired losses died at Stage 9. **Untested** for P; the screen reports Stage 9 keep rates by origin. |
| P costs about $1–2 per PR on Opus. | **Untested** estimate; lead-dev-2 reprices at preflight from post-155 timings. |

## Trigger (checked on Plan 155's screen readout, $0)

Fire if, on either model, **at least one** tracked cross-file mechanism (the 15 cross-file guard mechanisms and the CC-only cross-file misses in the private set) is missed in **both** observations of Plan 155's treatment arm, **whether or not its row was indexed** (operator 4620).

Diagnostics reported with it, per mechanism:
- decisive row indexed or not;
- decisive source read or not;
- raised by R but not converted, or never raised.

The second observation comes from Plan 155's repeats. A concordant draw-1 miss is not repeated under the shared contract, so Plan 155 also freezes, at draw 1, every tracked cross-file mechanism's owner and reporter files as **diagnostic-only repeat units** on both arms. These are unioned with the scheduled repeats; full expansion supersedes them. Their scores stay out of Plan 155's gates (architect-2 4607).

Plan 155's readout reports one outcome per model:
- **eligible**: at least one mechanism missed in both observations;
- **not eligible**: every tracked mechanism was found in at least one observation. This plan closes, with the counts recorded;
- **insufficient repeat coverage**: a draw-1 miss has no second observation. This is unknown, never a proven negative. The smallest follow-up is one fresh treatment-arm draw of those owner files only. Lead-dev-2 prices it in the readout, and the owner decides.

## Arm S: the sentence alone

- **Change.** Append the E1 sentence, verbatim, to the Stage 7 review instruction at the position E1 used:

  > Follow their effects across files: callers, code their values flow into, and related changes elsewhere in this change.

  Lead-dev-2 pins E1's arm-C commit and the exact insertion point at E0. If Plan 156 has shipped, the sentence follows F's instruction in the same position. Nothing else changes. Bump the Stage 7 template version and add a WHY ledger entry.
- **E0 ($0).** Control and S prompts differ by exactly that sentence on every packet. The sentence matches E1's text at `9855c4d9` (architect-2 4628).
- **Diagnostic.** For each tracked mechanism, whether its decisive manifest row and index row were present in the opening, or reached by paging.
- **Screen.** The shared screen contract (architect-2 4593): one batch per changed file, frozen Stage 5, Stage 6 rebuilt per arm, both models, K=1, the shared repeat and expansion rules, and blind two-lock grading by reviewer and architect-2 with lead-dev-2 as custodian.
- **Gates:** gates 1–4 below, plus gate 5 without the origin clause: the sentence is in every packet, so a gain from any packet counts, provided the repeat confirms it.

## Arm P: one cross-file pass per PR (only if S fails)

### Stage 6: build one cross-file unit per PR

- **New type `CrossFileUnit`** in `src/types.ts`, distinct from `ReviewPacket`, so no fake path and no lens fallback exist:
  - `id`: a stable hash of the PR's sorted hunk IDs, prefixed `xf-`;
  - `paths`: every changed head path; `oldPaths`: every base path;
  - `hunkIds`: every assigned hunk ID in the PR;
  - `manifest`: Plan 152 A3's change manifest, paged as `read_change` already does;
  - `indexRows`: Plan 155's rows for every hunk, deduplicated by row text, keeping each row's `hunkId`, `path@side:line`, role and binding label (`lexical_lead`, `text_lead`).
- **No hunk bodies.** The pass reads them with `read_change`.
- **Built only when the PR has at least two changed files or at least one index row.** Otherwise the readout records "no unit".
- **Row bound.** Rows render hunk by hunk up to `MAX_CONTEXT_CHARS` (`packet-builder.ts:140`). Rows past it are counted per hunk as `omitted: N`, with side and origin kept.

### Stage 7 R

- Runs through the same `runText` path as packets, from a sibling of `runPacket` in `lens-runner.ts`.
- **Tools:** the same `buildRepositoryToolDefinitions` call as R (`lens-runner.ts:225`). `searchScopePaths` is all head paths and all base paths. `currentHunks` is every hunk ID, so `read_change` reaches every hunk. `includeLikelyTests` is false.
- **Budget:** `toolBudget("deep", profile)` (`packet-builder.ts:3080`) with the PR's standard profile, drawn from the run's existing budget ledger.
- **Skills:** none in R or B.
- **Instruction**, one string, the same for both models:

  > Review this change for bugs that cross file boundaries: changed code that breaks an unchanged caller or consumer, or changes that are inconsistent with each other. Use the index rows and the read tools. List concrete bugs with file:line and why.

- **Following rows.** Caller rows are followed with `read_range`, or with the selected text search when a scan is incomplete or rows were omitted. Callee rows are followed with the selected definition tool. No caller lookup is described as resuming a callee definition.

### B, binding to an owner packet, and downstream

- **B header.** `buildPacketConvertPrompt` (`prompt-builder.ts:319`) gets a unit header: `unitId`, the changed paths and `hunks: []`. It adds one sentence: findings must anchor at a changed line of this PR. B is otherwise unchanged.
- **Binding at stamping.** `validateAnchorForDiff` already checks anchors against the whole PR diff (`lens-runner.ts:730`). A candidate with a valid anchor is bound there to the **owner packet**, the packet that holds the anchored hunk:
  - `producedBy.packetId` is the owner packet's id, so every existing `packetsById.get(candidate.producedBy.packetId)` lookup resolves the real owner packet: Stage 9's packet, search scope, `currentHunks`, scheduling cost and token reservation (`verifier.ts:330, 603–607, 1509`) and uncertainty promotion (`review-runner.ts:1186`, `uncertainty-promotion.ts:203`). The unit id never goes in `packetId`.
  - `lensId` is the owner packet's first lens. `skillIds` stays empty; Stage 9 resolves verification guidance from the owner packet (`verifier.ts:603`), since `ReviewPacket` carries no skill ids.
  - **Candidate ids.** Normal ids are the packet prefix plus an ordinal (`lens-runner.ts:730`). xf candidates take ids from the unit id plus their own ordinal, so they never collide with the owner packet's candidates.
  - An anchor whose hunk maps to more than one packet is a non-unique owner mapping. It is parked as `cross_file_unbound`.
  - `FindingProducer` (`types.ts:900`) gains an optional `crossFileUnitId`, set to the unit id. It is the distinct provenance and survives Stages 8 and 9.
- **Unbound candidates.** A candidate without a valid anchor after the existing location clarification is not verified. It is recorded as `cross_file_unbound` in telemetry and counted in the readout.
- **Uncertainties and hints.** An uncertainty binds to the owner packet of the changed path and symbol it names; `pointerScore` (`lens-runner.ts:633`) treats any changed path of the PR as a changed file. One naming no changed path or symbol is parked as `cross_file_unbound`. A promoted candidate copies `crossFileUnitId` from its uncertainty.
- **Evidence.** Tool results are collected as `repositoryEvidence` exactly as for packets.
- **Coverage.** Per-hunk coverage is unchanged. The unit never marks a hunk reviewed, and a failed unit leaves hunk coverage as it was. The unit's status is reported separately.
- **Dedup.** Same-mechanism duplicates of packet findings go through the existing Stage 9 cluster path, with no new dedupe layer. The screen reports the duplicate rate.

### Tests (offline, before E0)

- the unit builds with deduplicated rows, kept sides and labels, no hunk bodies, and the omitted count past `MAX_CONTEXT_CHARS`;
- no unit for a one-file PR with no index rows;
- the tool roster and search scope cover every changed path at both revisions;
- an anchored candidate carries the owner packet's `packetId` and first lens, empty `skillIds`, an id derived from the unit, and `crossFileUnitId`; Stage 9 resolves its packet and guidance; ids never collide with the owner packet's candidates;
- a non-unique owner mapping is parked;
- an unanchored candidate or unbound uncertainty is parked, not verified;
- `crossFileUnitId` survives promotion and Stage 9;
- a Stage 9 cluster that merges an unrelated ordinary claim with an xf claim does not mark the ordinary claim as xf-origin;
- per-hunk coverage records are identical with and without the unit;
- control prompts are byte-identical to master.

### E0 ($0)

Same Stage 5 inputs, Stage 6 rebuilt per arm. Report: packet prompts identical across arms; unit size by block; rows omitted; tool roster; one dry-run rendering per PR, checked by architect and lead-dev before GO.

### Screen

- **Fresh full PR arms.** Control = the base. Treatment = base + the unit. The only shared input is the frozen Stage 5 input per PR and model. Reusing control's R text would skip B, location, evidence, residual budgets and contention, which the unit affects (architect-2 4607).
- **Batch:** the whole PR, since the unit is per PR. Interleaved, both routes, the shared HTTP/1.1 meter with holds, and cap = stress + 25%. Lead-dev runs the preflight.
- **Repeats.** Any PR with a discordant original, important or guard item is repeated **whole** on both arms. If a model's draw-1 important or original declines, that model expands to a full paired second draw. Selective repeats are never summed.

## Gates (both arms)

**Endpoint: Stage 9 verified survivors (keep or revise),** as in the shared contract (operator 4620, lead-dev-2 4611, reviewer 4619; architect-2 accepted in 4628). Stage 10 publication is not gating.

**Scoring rules, stated in full:**
- the private 8-PR set, both models, K=1;
- denominators: 85 originals, 10 important, 17 model-specific guard pairs (15 mechanisms);
- credit once per PR, model, arm and draw, by mechanism; literal, independently stated extras are scored too;
- a result missing because of a timeout earns zero;
- an infrastructure-invalid pair is retried once on both arms, then marked inconclusive;
- reviewer and architect-2 each lock before attribution is opened.

Per model; both models must pass gates 1–4:
1. Zero confirmed guard or important losses.
2. Confirmed net important and net original ≥ 0.
3. Draw-1 unsupported ≤ control.
4. Not expanded: draw-1 important and original each ≥ control. Expanded: (draw 1 + draw 2) important ≥ control's, and separately (draw 1 + draw 2) original ≥ control's.
5. **Plus, on at least one model:** at least one **confirmed** cross-file guard gain. The mechanism must be supported by a Stage 9 survivor in treatment in draw 1 and in the repeat, and be absent from control in both. For P, that supporting Stage 9 candidate must itself carry `crossFileUnitId` (#248). Sharing a cluster with an xf candidate does not count.

**Reported, not gating:**
- calls by origin (R, B, location, Stage 9), Stage 9 keep rate by origin, unbound count;
- duplicates of packet findings;
- unsupported findings by origin;
- dollars, summed time and makespan per PR.

## Cost (if triggered)

- **S:** fresh arms under the shared contract, as in Plan 152: about $152 for draw 1, about $221 typical with repeats, about $380 stress. The build is one string.
- **P (only if S fails):** the same screen cost, at whole-PR batches, plus the unit: about $1–2 per PR on Opus for R and B, plus its Stage 9 candidates. The build is about a day (lead-dev-2 to confirm).
- Lead-dev-2 reprices both at preflight from post-155 timings, including all paid whole-PR repeats.

## Risks

- **S repeats E1's spread.** Gate 3 and the unsupported-by-origin report guard it.
- **P's Stage 9 load.** The unit may re-report packet findings. With one unit per PR the load is bounded, and Stage 9 calls by origin are reported.
- **Unbound P candidates.** A cross-file bug that the model anchors at an unchanged caller is parked and lost. The B sentence asks for changed-line anchors, and the readout counts unbound candidates.
- **Large PRs.** Rows past the bound are omitted with counts and followed with text search.
- **One more job under the per-run deadline** can delay existing packets. Fresh arms include that contention, and makespan is reported.

## Rejected

- **Whole-PR scope in every packet:** Plan 151 (p7.36 overloaded Stage 9).
- **Multi-file packets:** closed after E2's same-file grouping failed, without a test of their own. On the retry ledger.
- **A shared-draw pairing that reuses control's R text:** it misses B, location, evidence, residual budgets and contention (architect-2 4607).
- **A second per-packet R pass:** about 1.5–1.8× cost per packet, and same-lens redraws have failed (#248, Plan 84).
