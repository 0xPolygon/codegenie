# Plan 156 — Test the discovery instruction on the updated baseline

**Plan #678 under #673.** Content approval requires matching signatures from architect, architect-2 and lead-dev-2, no open reviewer finding and operator review (4629). Evidence is aggregate only (messages 4256, 4532, 4546–4554, 4577 and 4583). This carries forward the discovery design signed at `76d5d379` and clarified at `77bdb18b`.

## Decision

After Plans 152–155 have been decided, pin one master commit containing the changes that passed. Use fresh baseline A from that commit and branch F from the same tree. Change only the first Stage 7 review instruction and its version. Compare both models with the same instruction. Keep the existing hunk assignments, per-packet tool limits, plain-text review (R), structured conversion (B), uncertainty promotion, verification and composition. Keep `diffUnderstanding` out of R.

Screen verified findings on a frozen subset first. Only a screen winner proceeds to full published reviews. The release criterion is improvement over fresh master. Report progress against the external review baseline separately.

## Why

In the private 8-PR set, 8 of 11 important misses across the two models had no equivalent mechanism in the R text (3 Opus, 5 DeepSeek). R scoped one away and B parked it. Stage 9 rejected two on intent. None first disappeared at composition. This does not establish source delivery for all eight. In the #629 audit, 16 of 22 attributable losses lacked a Stage 7 candidate despite source delivery. The earlier external comparison also found five important differences before candidate creation.

F asks the reviewer to check what changed and to identify a concrete failure. It leaves room for the answer to be “no bug”. It requires no writeup on clean hunks. A second pass would change the amount of work, and withholding intent would change the evidence. The earlier cross-file sentence and compact list were tested together and failed their gate. None of these changes belongs in this comparison.

## Prior work and assumptions

Treat pre-RTC failures as weak evidence against a retry. Those reviewers had to submit while investigating. F changes one question in plain-text R and leaves submission to a fresh converter. That isolates the question from the reporting friction in the earlier tests.

- **Simpler prompts sometimes helped.** In #515 (pre-RTC submit, six recurring local misses), Opus reported 6/6 with a plain prompt (one borderline) and 3/6 with the original instructions, though both noticed all six. On Luna high, removing the close-out nudge, simplifying review and updating the SDK together took dev detections from 11 to 19/36 and held-out detections from 13 to 15/28 at higher cost. The combined build cannot isolate wording. The November 29 trials ledger records both results.
- **The closest prompts failed.** In that ledger's pre-RTC Luna miss sets, offline reviewers checking cited dismissals rescued 1/25 because delivered code could still be misinterpreted. Blinded structured hunk probes rescued 2/20 per pass. They often reached the right hunk and described a different failure. Plan 140 (#562, pre-RTC submit, three persistent targets) found no target from trimming and just 1/9 from asking for a trigger and effect on Luna. In Plan 141 (pre-RTC submit, three frozen targets, five sessions per cell) a focus cue, evidence and neutral question together still missed two targets on Luna until a class hint was added (0/5 to 4/5 each). That stack scored 0/5 on one of those targets on DeepSeek (141d). The three prompt rewrites tested in Plan 148 (pre-RTC, 18 DeepSeek and eight Opus cases) failed their separate error gates. F carries no class hint, template for per-hunk answers or dismissal record. Its new element is asking whether a previously working behavior was lost, within plain-text review.
- **Harness and evidence matter.** The pre-RTC Opus ablation (3961, two targets at three effort levels, two draws) named 12/12 on a plain first turn, 5/12 with optional tools and 1/12 on the actual opening. Eleven actual openings chose lookup. The experiment stopped there. Plan 150’s RTC prototype (4115, five Opus targets twice and 40 DeepSeek draws including 27 priority comparisons) preserved all 21 exact findings through B, yet DeepSeek lost two target identities despite improving from 5 to 9/27. The Stage 7 WHY ledger in `prompt-builder.ts` records the submission split and Plan 151 scope. Keep both, preserve the Stage 5 hint policy, Stage 9 proof checks and Stage 10 publication rules, and report lookup-only openings alongside terminal outcomes.
- **Recognition is a hypothesis.** #561 (pre-RTC, 160 archived reviews, model split unreported) found anchor delivery for 61/61 misses and hard pressure for 3/61 misses versus 9/75 hits. An anchor may omit the decisive evidence. In 4256 (DeepSeek, private 8-PR set, pre-RTC submit vs RTC `p7.36`), 7 of 15 external-only originals against the old master had source seen but no equivalent claim and four lacked source or a convention. Offline replay 4285 (`p7.37` renderer, private set and 13 #629 diffs, no model) could not recover nine missing-source comparisons by adding changed files alone. Plan 149 (pre-RTC submit, Opus private set) found just two original anchors in tool-less hunks, neither important. Freeze witness delivery per mechanism and separate recognition, source gaps and downstream loss. G1 (`p7.37`, Opus and DeepSeek on the private set) supplied the important-miss audit above. The historical #629 run used pre-RTC DeepSeek 1214 high. On the private set with both models, E1's broader sentence plus manifest (`p7.37` vs `p7.39`) failed retention on both models. E2 (`p7.37` vs `p7.40`) grouped hunks and lost an important issue twice on DeepSeek. Keep file scope, assignments and tools fixed.
- **Untested on the new baseline.** Before spending, re-render both openings on the frozen inputs and check that the old guarantee and the new behavior can actually be compared using pinned source or available reads. Record omitted evidence and unchanged-code dependencies. Reconcile existing important misses against the new packet boundaries, mark unknowns and retain controls where the mechanism was already found. The free checks establish opportunity and isolation only. Whether the added question improves recall without inducing speculation or more lookups requires the paired screen. Neither a higher first-turn answer rate nor more words earns credit.

| Assumption | Support and limit | Free check before running |
|---|---|---|
| There is a remaining recognition opportunity. | G1 found eight unraised important mechanisms. Transfer after baseline changes is untested. | Map each frozen witness to an opening or reachable tool result and flag evidence missing from both. |
| One question can help without reviving the old checklist. | Untested on RTC. The pre-RTC probe failures confounded recognition with submission. | Compare serialized openings, replay old R outputs through the converter input builder, check for required prose or changed caps. Only the screen can establish recall. |
| A gain can reach publication. | Trial 4115 preserved the exact findings through B. G1 still lost two important candidates in verification. | Trace stored positives and negatives through every join, including merges and empty reviews. Check scorer fixtures at both endpoints. |
| Paired inputs and cost are comparable. | Budget seeding is a design based on the stock ledger. Effort and call counts under F are untested. | Replay both budget boundaries with a fake clock and reprice the frozen roster from receipts. |

The [#673 retry ledger](https://github.com/0xPolygon/codegenie/issues/673#issuecomment-7915464709) tracks the probes, intent-hidden R and a second pass. F tests only the question above in plain review. If the terminal text repeatedly accepts the author's premise despite contrary source, propose hiding intent separately. If the same delivered mechanism flickers between draws, compare a second framing against an equal-cost plain redraw. Neither follow-up is part of this experiment.

## Exact replacement and deletions

In `src/skills/prompt-builder.ts` replace `STAGE7_REVIEW_INSTRUCTION` in F with this exact string.

> Review the assigned hunks in this change. For each, check what behavior changes or is introduced, whether an earlier guarantee is lost, and what concrete input, state or caller could expose a failure. List concrete bugs in the assigned hunks or caused by them, with file:line and why.

Set `PROMPT_TEMPLATE_VERSIONS[7]` to the reserved F identifier `p7.42` and update the Stage 7 entry in `PROMPT_TEMPLATE_WHY_LEDGER`. Versions are explicit IDs, independent of numeric order. Remove the prior instruction from the active branch. No alternate string, selector, new constant or change to the append-only conversation. In `evals/runner/packet-templates.mjs` admit F only for review slots. Require the pinned version of each arm, preserve historical manifests and reject a swapped R/B version. Leave conversion and location identifiers alone.

Update the review prompt snapshots and assertions in `pipeline-phase5`, `stage7-review-then-convert`, `append-only-conversation` and the eval template, campaign and expected-call tests. Test that the new sentence occurs once in the opening, nowhere in the continuation, and that conversion of identical R text is byte-identical. Run `pnpm check`, `pnpm build` and `pnpm test` in the implementation round.

## Offline preparation and owners

1. `architect-2` confirms the rebase against the signed design. `lead-dev-2` builds both trees and extends the frozen replay harness. `lead-dev` checks the actual serialized requests against the built artifacts. Record commit, build, input, prompt and tool schema hashes. On every screening packet only the R instruction and version may differ. Prove identical downstream templates with identical inputs. Require equal tool availability, output ceilings, effort, packet hashes and budget settings. Stop on any other difference.
2. `lead-dev` freezes the roster and witness sheet. `architect-2` checks it. Pin base, head, effective merge base, planner input, source rows, owner and reporting files for both models. Map unchanged or later-added witnesses to the changed file that owns or reported the issue. Do not create artificial packets. Rebuild the frozen Stage 5 output into packets on the pinned baseline and give both arms the same packets.
3. `reviewer` and `architect-2` freeze the #629 truth before any scoring. Review the original-side human actions on all 42 PRs (86 bug, 7 security, 18 documentation, 12 other). Resolve scope, presence at the reviewed head and duplicate mechanisms before seeing new outputs. Publish the eligible denominator. The primary pool combines eligible bug and security mechanisms. Show documentation and historical suggestion-level matches separately. Automated matches have no automatic credit.
4. `lead-dev-2` prices the locked roster and meters both arms on one HTTP/1.1 ledger per stage, with holds included and a cap of stress cost plus 25%. Preserve route, usage, failure and retry receipts. Test clean stream completion and genuine transport failure separately. `lead-dev` gives explicit dispatch approval after checking bindings and settlement. Use Bedrock Opus 5.5 high and Inferact DeepSeek 1214 high, no provider fallback, shared route limits of 6 and 10 calls respectively. Interleave arms. Start timers when work is admitted. Resume only completed units whose manifest, model, draw, arm and input hashes match.

## Scoring for both stages

Use the private set's frozen register, signed precedents, 85 originals including 10 important, and 17 model-specific cross-file guard pairs covering 15 mechanisms. Keep the two cohorts and models separate. Credit the same defect mechanism anywhere in the scheduled PR, regardless of anchor, once per PR, model, arm and draw. Never count an unscheduled-only hit as a loss. Grade primary claims and independently stated extras with exact quotes. Novel valid and found-later issues contribute to precision only. Count distinct valid / (valid + false positives) using unrounded totals. Show pre-existing and uncertain items separately. A missing precision denominator cannot support a pass.

A custodian shuffles final findings into opaque PR batches including empty reviews. `reviewer` and `architect-2` grade independently against pinned source. Seal first locks and exchange digests before reconciling. Both sign one joint digest per draw. The custodian alone sees arm and model assignments until all required draws for that stage are signed.

Keep partial and empty units in fixed denominators. A timeout earns no credit for missing output. Count actual surviving findings. For a route or transport failure that invalidates a pair, replace both sides once under the same pins. A second invalid pair is inconclusive and cannot justify advancement. No single-arm substitutions, best draw or union across draws.

## Stage 1 — verified survival

Use every file owning or reporting any important mechanism, prior important miss or guard pair in the private 8-PR set. Include #629 files for the 16 no-candidate losses and same-PR prior hits as controls. Freeze the same file selection for both models. The historical estimate was about 92 Opus and 115 DeepSeek packet openings before taking the union. Recount on the new base. Do not pad. If above 200 packets per model, remove optional #629 controls first in predeclared order. Keep all required targets and reprice.

Run one fresh paired draw. Each file is one batch of all its packets. Run `runLensPackets` through conversion, location and repair, `promoteUncertaintiesForVerification` and `verifyFindings`. Grade only final keep/revise survivors from `verified`. No incomplete fallback. A file batch can differ from PR-wide promotion and scheduling, so the screen makes no publication claim.

For every original, important or guard with a one-sided hit, repeat both arms once on that model. Use the union of frozen owner and reporter units and actual reporting units for each such item. Run each required unit once per arm. Only adjudicate the specified differences using this repeat. A confirmed transition has the same direction twice. Report every reversal or tie on repeat as unstable.

Advance only when all four tests pass.

1. On the private set, confirmed important gains minus confirmed losses must be nonnegative per model and positive on at least one. Unstable differences contribute zero.
2. No confirmed important or guard loss on either model.
3. On draw 1, original hits in F must match or exceed A in each cohort per model. For #629 use the eligible primary mechanisms on the scheduled slice.
4. On draw 1, distinct false positives in F must not exceed A in each cohort per model.

Unstable items alone do not stop confirmation. A failed or inconclusive screen ends F. Report failures without tuning on the graded set.

### Failure attribution

After the locks, manually trace each target through actual source delivery in one packet, R assertion or observation scoped away, B finding or parked question, promotion, Stage 9 decision and, in confirmation, publication. Keep partial delivery, unknown evidence and completion failures distinct. Join by PR, model, arm, draw, unit and packet, including all `mergedCandidateIds`. Follow the historical scope-demotion, intent-rejection and receiving-contract controls as diagnostics only. They retain ordinary scoring.

Report hits by baseline packet hunk count, received witness lines, reads and actual R calls per unique hunk, hard cap hits, R output length, B truncations, repairs and timeouts, verification workload and candidate yield. Split R and B using `stage7Phase` and version. Count location separately. Show billed cost per unique hunk, summed time and actual makespan.

## Stage 2 — full publication

A screen win qualifies for confirmation. Report the screen and request owner budget approval through the operator before dispatching Stage 2. The projected $1,140–1,190 exceeds the automatic limit. Use fresh paired PR draws, three per private PR and one per #629 PR on each model. Include all 8 and 42 PRs respectively, flagging cases used in screening. Run through Stage 10 and grade the published inline and summary findings. No screen output is reused.

Share one fresh planning run per PR, model and draw. Capture its replay payload, calls, tokens, cost and elapsed time from stock budget creation through the Stage 5 split. Rebuild Stage 6 on both sides and require equal packet hashes before dispatch. Use the exported Stage 6–10 functions in a harness with stock maxima. Construct a `BudgetLedger` per arm, use `recordUsage` to seed actual planning usage, shift `startedAt` back by the common elapsed offset and set the remaining hard timeout to twice the stock maximum time minus that offset. Honor expired budgets immediately. Lowering the maxima changes the reserve calculation. Charge planning once on the ledger and attribute it fully to each arm.

Before dispatch, an offline clock-controlled test must match stock Stage 7 admission, Stage 9/10 reserve access and hard timeout at the boundary for calls, tokens and milliseconds (`review-runner.ts`, `planner-replay.ts`). If exact seeding is unavailable, label symmetric residual limits as an approximation, record both boundaries and verify any affected result under stock limits before claiming equivalence.

### Ship gate

Both models must pass. Use three-draw totals on the private set and one draw on #629.

- F matches or exceeds A on private important hits, original hits and pooled precision, with strictly more important hits on at least one model.
- F matches or exceeds A on #629 primary recall and precision.
- For each guard published by A on at least two draws, F must publish it at least once. Report every decline. This permits 3/3 to 1/3 and 1/3 to 0/3. Show all 17 results per draw.

A pass makes F eligible for a normal PR from the pinned master. Include cost per hunk and makespan versus A in the PR. The operator decides merge. Show every paired transition, draw 1, per-draw scores and uncertainty clustered by PR.

### External goal, reported separately

Across three private draws, DeepSeek targets at least 27 important and 114 original hits (means 9 and 38), precision ≥ 44/59. Opus targets at least 27 important and 99 original hits (means 9 and 33), precision ≥ 38/51. Report whether all guard pairs were published in each draw. These goals do not replace the ship gate.

## Cost, risks and verification gaps

At historical rates the screen costs roughly $100–140 for draw 1 and up to about $275 with repeats, around two hours. Confirmation projects $456 for the private set and $579 for #629 through verification, about $1,140–1,190 including planning and composition. Allow 8.5–10 hours plus 264 PR reviews per grader. These are forecasts from messages 4535 and 4550. Reprice before each dispatch. Only requests strictly below $400 are pre-approved (4629). Lead-dev gives the dispatch go. Include holds, repeats and expansions. If a request would reach $400, stop at the existing cap and obtain owner approval through the operator before proceeding.

The prompt may expand R and time out conversion. Ten important labels yield noisy results, even with repeats. The larger set measures transfer and cannot increase the private important denominator. Prior scores predate the updated tools and preparation. They select targets and estimate cost only.
