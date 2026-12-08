---
created: 2026-11-29T12:16:28Z
author: operator
source: owner request (2026-11-29) for a record of review-pipeline trials and what worked; compiled from the tracked issues and PRs cited below, using aggregate counts only
status: verified
---

# Review pipeline trials: what worked and what didn't

This is a running ledger of measured changes to the review pipeline, mostly Stage 7 (per-packet review) and Stage 9 (verification). Each entry gives the change, how it was measured, the result, and what we do next.

Counts are aggregates over the private eval sets. dev-20 is the 20-case iteration set; held-out is the other 20. Unless noted, runs use OpenRouter Luna high on every stage, with blind two-grader scoring under the #502 rules. "x/36" means published required causes over required cause-draws.

When a new trial is decided, add its entry here.

## Kept (on master)

| Change | Evidence | Result |
|---|---|---|
| New baseline, one combined build: lean Stage 7 instructions, close-out nudge removed, pi-ai 1.7.0 (#515, #516, #520, #523) | dev-20 paired against the prior build; then held-out against the prior baseline ([#515 comment](https://github.com/0xPolygon/codegenie/issues/515#issuecomment-7255813158)) | dev-20 11 → 19/36 at about +21% cost (accepted). Held-out 13 → 15/28 with E2/E3 unchanged. The largest recall gain to date, but the run compares combined builds and cannot attribute the gain to any one of the three changes. |
| Dynamic Stage 7 effort, with the fixed-effort toggle deleted (#485) | dev-20 paired, 80 reviews | 11 vs 10/36, and B made one false clean-control claim. Keep dynamic; don't re-propose fixed effort. |
| Dependent tracing, value-set leads only, default on (#514 Part A; #525, #530, #531) | dev-20 paired, 80 reviews ([#514 comment](https://github.com/0xPolygon/codegenie/issues/514#issuecomment-7255812858)) | 24 vs 17/36 with E2 clean. Only the value-set leads earned credit, both on one case; the rest of the gain is likely draw noise. Caller leads were 316 of 324 attached and no published finding traced to one; 45 of 75 unique cross-file caller sites bound to a different same-named symbol. Callers and stale-reference leads were deleted. Lead guidance is now sent only to packets that have leads. |
| A third Stage 9 attempt after two whitespace stream cutoffs (#528) | Operational: two campaign stops | Kill criterion: delete it if there is no successful third attempt across the next two campaigns. |

## Removed or not adopted

| Change | Evidence | Why it failed |
|---|---|---|
| Blanket Stage 7 ensemble (K>1) (#115, #117) | Not re-measured on current builds | Turned off by default, then the K>1 path was deleted because it had been unused since July. No current-build result either way. |
| Adaptive second pass (#248) | dev-20 paired | +3/36 net, but 0 of the gains came from an adaptive pass: they were draw variance. Deleted. |
| Six-tool lean surface, "C-lean" (Plan 135, #384) | Dev135; a provider factorial | Worse in one run, tied (9/18 vs 9/18) in the other. Default unchanged. |
| v2 Stage 7 instruction overhaul (#503) | dev-20 paired | 10 vs 13/36 and cost +10%. Deleted. A Stage 7-only pilot had not predicted the full-review result. |
| Per-hunk changeChecks (#504) | Untested | Deleted by owner decision. |
| Installed dependency source reads, `read_dependency` (#514 Part B; #519, #524) | Slice trial | The dependency-sensitive cause was found 0/2 with dependency reads vs 1/2 without, and most reads were truncated. Deleted. |
| Caller-bug case mining (#514) | Pilot over goinfer's full history | About 2–3 plausible cases among 16 strict candidates. No current eval cause sits in an unchanged caller. Dropped by owner decision. |
| Stage 9 reachability rule, "Rule 1" (#134, #136; reverted in #137) | Paired verifier A/B on identical input | Gated text acted as a general veto and shifted severities down. Reverted. |
| Stage 9 changed-line marker in tool results (#451) | Stage 9 replay | Losses were materiality judgements, not missing data. Killed. |
| Stage 7 "checked dismissals": a structured dismissal citing source, with undelivered citations routed to verification (2026-11-29) | Free blinded gate over 25 raised-then-dismissed misses and 36 controls | Rescued 1/25 (needed 6). The dismissals that hid bugs cite source the model *did* receive but that doesn't rule the bug out, and a delivery check can't see that. No code written. |
| Stage 7 "hunk probes": a structured counterexample per changed hunk (2026-11-29) | Free blinded gate with two fresh sub-agent reviewers, 20 eligible misses and 36 controls | Rescued 2/20 per pass (needed 8). The probes reached the right hunk but named a different failure. No code written. |
| Stage 7 "second opinion": send dismissed concerns to the Stage 9 verifier anyway (2026-11-30) | Free check against the existing promotion rules ([#475 comment](https://github.com/0xPolygon/codegenie/issues/475#issuecomment-7292162429)) | Only 3/10 real dismissed concerns would reach verification. Verifying every dismissal would cost about +45%. Closed by owner decision with no spend. |

## Stopped without a verdict

| Trial | What happened | What it means |
|---|---|---|
| Luna xhigh vs Luna high on Stage 7, using frozen packets (#480, stopped 2026-12-01) | About $3.54 in known charges, plus $2.40 held for calls with unknown cost. Draws 2–3 hit their budget cap with 361 of 368 sessions complete. Neither grading round gave two certifiably valid sets per sheet, so there is no three-draw result ([#480 comment](https://github.com/0xPolygon/codegenie/issues/480#issuecomment-7299110286)). | **No verdict: this is not a pass, fail or inconclusive result, and it doesn't show whether xhigh is better or worse.** Luna high stays the default because nothing changed. Draw 1 found 8/45 eligible rows for high and 10/45 for xhigh. That is directional only, and its control grades may have the same wording problem. Don't grade these runs later. A new test needs a new preregistration, fresh draws and owner approval. |

## Analyses (not product changes)

| Analysis | Evidence | Result and next |
|---|---|---|
| Recognition calibration (#562) | Two rounds of eight draws each ([aggregate report](https://github.com/0xPolygon/codegenie/issues/562#issuecomment-7504076948)) | Loss-point agreement was 6/6 in both rounds. Agreement on why silent misses happened was 1/4, then 4/6 against a 5/6 round-2 bar, so stored reasoning summaries do not support reliable “why” measurement. The custody audit passed with two small documented deviations; the dev panel and held-out set were untouched. Panel coding stopped under plan 139 §6; the owner approved loss-point-only classification on 108 stored dev draws (declared deviation from plan 139 §6) and one fresh dev-20 with full debug telemetry. See the [calibration note](20261208-025530-562-recognition-calibration.md). |

## What the misses look like now (2026-11-29)

Two independent audits covered all 59 missed required cause-draws in the latest dev-20 and held-out runs ([#514 comment](https://github.com/0xPolygon/codegenie/issues/514#issuecomment-7255812858)):
- **0** misses failed to reach Stage 7, and **0** went unread. Every buggy anchor was delivered to a worker and opened.
- About **27** were read but never named.
- About **25** were raised and then dismissed without a finding.
- About **6–7** became findings that Stage 9 rejected, or the review failed.

## Lessons that carry forward

1. **Delivery is not the bottleneck; recognition is.** More context, more leads or more re-draws of the same reading have not helped. The one big gain came from a combined build that removed instructions and the nudge.
2. **Requiring a different submitted output from Stage 7 doesn't produce recognition.** Two such levers failed free gates even with strong blinded reviewers. Don't propose another Stage 7 instruction or output lever without new evidence.
3. **Verifier text edits leak into general behaviour.** Judge any Stage 9 change on paired verdicts over identical input, with true-negative controls.
4. **Pilots guard against regressions; they don't prove gains.** A Stage 7-only pilot did not predict the full-review outcome.
5. **Run a free replay gate before every paid run, with frozen thresholds and kill criteria.** Both 2026-11-29 levers were stopped at no provider cost.
6. **Freeze gate rules before looking at results, and don't reinterpret them afterwards**, even when a failure is marginal. The rules must also say how to score sessions that never started and control sessions that failed. #480's rules did not.
7. **Check the cost estimate against measured cost before setting a cap.** Scale the measured cost per session to the full run, then add in-flight reservations and holds for calls with unknown cost. The estimate for #480's draws 2–3 was about $1.30. It should have been about $2.46, and known charges were $2.30.
8. **Settle and test the grading method before paying for runs.** If items must be judged separately and many are near-duplicates, one agent shouldn't grade them all in one context. Plan for fresh contexts, and work out how many agents that takes before the run. If a grading round fails because of its method, fix the method or stop. Don't just repeat it.

## Next

Recall work is finished (owner, 2026-12-01). Don't propose another recall lever without new evidence. Precision is next (#526). Its paid Stage 9 replay is paused until the owner approves a budget.

Stage 9 was reviewed on 2026-11-29. Of 98 recorded rejects, 51 had the shape "confirmed except one condition", and 46 of those already render as attention questions, so no product lever was recommended. #527 (stale specification prose) and #495 (a lower promotion keep rate) remain unconfirmed observations, not confirmed losses.
