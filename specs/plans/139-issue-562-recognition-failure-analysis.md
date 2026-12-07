# Plan 139 · Issue 562: where deep code review fails to recognise a delivered bug

- Status: PENDING (analysis plan; no code, no paid runs)
- Issue: #562. Owner of plan: `architect`. Inputs: data inventory (`lead-dev`), end-to-end trace walk (`lead-dev-2`), prior-evidence synthesis (`architect-2`). The inputs and every case-level file stay private.
- Code and builds read at master 6c2a02e.
- This plan designs an offline characterisation. It does not design a fix. A lever needs the owner's review of the result first (#562).
- Revision 1: answers `architect-2`'s challenge on a145ccb9 (outcome-first trace, notice evidence, non-circular comparison, held-out isolation, replay dropped, prior work split) and `reviewer`'s finding (sheets sealed until evidence maps are reconciled). Revision 2: `architect-2`'s measurement rules on 3aaf3344 (Phase B for every unit, two separate visibility quantities, frozen feature definitions). Revision 2.1: `reviewer`'s P4 agreement denominator.

## Decision summary

- **Unit:** a **cause-draw**, one registered required cause in one selected review.
- **Panel:** the 136 cause-draws already joined for #561.
  - Dev: 108 cause-draws in the three dev-20 arms, 48 missed and 60 found.
  - Held-out: 28 cause-draws, 13 missed and 15 found. Opened only after the dev result is reconciled, and reported separately.
- **Two outputs, kept apart:**
  1. **Loss point** (misses only). Trace the registered failure predicate forward from every accepted submission in the review, across all workers. The loss point is the last place the exact predicate was observed. If it was never observed, the loss point is the pre-submission state, recorded with how much of the reviewer's reasoning was visible. Published draws have no loss.
  2. **Features** (missed and found). Features are recorded the same way for both outcomes: evidence location, bug class, author framing, delivery of the deciding evidence, an explicit adjacent predicate, and attention. They are compared with stated found and missed denominators.
- **Coding:**
  - Two independent analyst lanes from different model families, each unit in a clean context.
  - Every lock happens before any comparison.
  - The taxonomy is frozen after calibration on legacy dev draws, which are outside the panel.
- **No new runs.** Where telemetry cannot answer, the result reports `unknown`. Any prospective measurement needs a separate plan.

## What is already settled (do not re-measure or generalise)

**From #561 and #499:**
- All 61 misses had a complete registered anchor window delivered before submission.
  - 57 are trace-verified.
  - 4 rest on positive row-level evidence. Keep those 4 flagged separately.
- No missing anchor row was cut by a hard budget limit.
- None of this shows attention, comprehension, or delivery of decisive evidence away from the anchor.

**Measured failures, which close the remedy named and nothing more:**
- **#248 adaptive second pass:** 0 attributable rescues; deleted.
- **#480 Step 1:** class and location hints on nine stable misses, at most 2/27.
- **#503 overhaul:** 10/36 against 13/36, removed.
- **Checked dismissals:** 1/25. Delivered citations did not rule the bug out.
- **Hunk probes:** 2/20. Right hunk, wrong predicate.
- **#514 leads:**
  - caller and dependency delivery traced to no gains, and was removed;
  - value-set leads traced to two publications on one case.

**Not measured as failures:**
- #504 per-hunk changeChecks was deleted untested.
- #505 single-skill isolation ended REFER.
- The later #480 effort study ended with **no verdict**. Never regrade it.

**Context, cohort-specific:**
- #515's combined build gained 11→19/36 on dev with no component attribution. Do not read it as "lean wording helps".
- #485 found zero registered losses after Stage 7 in its arms. That is specific to that cohort, not a reason to skip the downstream joins here.
- #495 is open: the promoted-uncertainty keep rate fell, which is not missed-cause evidence.
- #526 is open: medium-severity false claims in the leads-on arm.
- #527 is open: unchanged specification prose against changed behaviour.
- Stage 10 has historically suppressed findings on confidence (the composition confidence cliff).

**The earlier 59-miss audit in #514** used another cohort and coarser codes: about 27 never named, about 25 raised then dismissed, six verifier rejects, one failed review. Do not add it to the 61 or relabel its buckets as results.

**Scoring:** E1 does not credit attention questions; summary-only findings can earn E1. Candidate, verifier verdict, attention question and published finding stay distinct outcomes.

**Open questions for this plan:**
- Delivered text that does not rule the bug out, compared with text never noticed.
- An adjacent predicate compared with the exact one.
- Why one draw produces the predicate and another omits it.
- Where the deciding evidence lives.

## 1. Questions and loss points

### Exact predicate presence (outcome-first)

For each cause-draw, search from the accepted submissions across all workers in the review, including tool-free packets and cross-file findings. Then follow the trail downstream. Exact evidence observed downstream supersedes any upstream uncertainty.

| Point | Lost when | Evidence |
| --- | --- | --- |
| P0 Operational | The review did not reach a successful terminal state, even if it produced submissions or a report | Receipt and run state |
| P1 Filter or plan | The anchor hunk was excluded by a file filter or by a planner skip, after checking grouping and fallback | `file-filter-decisions.json`, `review-plan.json`, `coverage.json` |
| P2 Packet or dispatch | The anchor hunk was planned, but no dispatched packet rendered it | Packet JSON and dispatch events |
| P3 Model delivery | A packet was dispatched, but the anchor rows are absent from every actual request | Debug request bytes |
| P4 Pre-submission | Anchor delivered, and no accepted submission anywhere carries the exact predicate. Sub-state below. | Response debug, submit arguments |
| P5 Submitted, not carried | The exact predicate was in an accepted submission (finding, hint or uncertainty) but never reached `candidate-findings.json` | Stage events, `uncertainty-promotion.json` |
| P6 Verification | The candidate held the exact predicate and was gate-skipped, marked duplicate, left incomplete, rejected, or revised to a body without the predicate. Each of these is its own code. | `verification.json`, verifier debug |
| P7 Composition | The verified exact predicate was suppressed, merged into a body that loses it, or routed to attention only | `composition-sources.json`, `final-selection.json`, final bodies |
| — No loss | The sealed grade is found | Joint grade seal |
| — Grade/body discrepancy | A published reader-visible body states the exact predicate but the grade is missed, or the reverse | Final body and grading sheet. Recorded, not counted as a product loss. |

### P4 sub-states

Record exactly one sub-state, together with the visibility level.

| Sub-state | Rule |
| --- | --- |
| `stated-exact` | Visible response text states the exact predicate, but no accepted submission carries it. If an explicit premise rejecting this same failure is present, also code `dismissed` with the premise type. A matching `noFindingReason` counts as evidence of the premise; it is not a finding. |
| `stated-adjacent` | Visible text or a submission names the right mechanism or lines with a different failure. Never merged with `stated-exact`. |
| `no-matching-statement` | No matching text observed. It is not evidence of non-recognition. Tool targeting alone does not change this code. |

**Visibility level** of the covering workers' responses after anchor delivery:
- `all-turns`: every turn has visible thinking;
- `some-turns`;
- `none`.

Positive text wins whatever the visibility level. Returned thinking is partial even when it is present on every turn.

**Unresolved interval.** A P4 `no-matching-statement` row places the loss somewhere in the interval between delivery and submission. Publish two separate quantities, each with `n/a` when its denominator is zero:
- **Unresolved observable trajectory:** P4 `no-matching-statement` rows out of all P4 rows, cross-tabulated by visibility level.
- **Incomplete turn coverage:** P4 rows at visibility `some-turns` or `none` out of all P4 rows.

The second quantity is never presented as an estimate of non-recognition or of unresolved trajectories.

**Dismissal premise types** (`dismissed` only):

| Code | Premise |
| --- | --- |
| `contradicted` | Delivered source contradicts the premise |
| `irrelevant` | Delivered source does not bear on the predicate |
| `author-claim` | The premise relies on the author's intent text, docs or tests |
| `assumption` | The premise relies on code that was not delivered |
| `scope` | The concern was set aside as another packet's job |

## 2. Method

### Step 0: evidence maps (per cause definition, before any trace access)

**Map fields.** Each lane locks a map from the oracle and the source at the reviewed revisions:
- **Failure predicate:** the input or state, and the wrong outcome, in one sentence.
- **One sufficient evidence set:** path, side and range. It is a reference for the delivery feature. It is not a test that found draws must pass, because a reviewer may infer the bug from other lines.
- **Bug class**, one code:

| Code | Bug class |
| --- | --- |
| `guarantee` | Removed or narrowed base guarantee |
| `value` | Wrong value, identity or unit |
| `boundary` | Boundary or edge input |
| `state` | State, ordering or lifecycle |
| `exit` | Error or exit path |
| `concurrency` | Concurrency or resource |
| `contract` | Cross-component contract |
| `other` | Other, with free text |

- **Evidence location:** every code that applies, because the set can span several locations:

| Code | Where the evidence lives |
| --- | --- |
| `anchor` | Anchor rows only |
| `same-file` | The anchor's file, outside the anchor |
| `other-changed` | Another file in the diff |
| `unchanged-repo` | An unchanged file in the repository |
| `base-side` | Removed code only |
| `external` | Outside the repository. The map names the source (document, provider behaviour or version), or records `source-unknown`. |

- **Author framing:** `asserted` when same-change intent text, a commit message, docs or tests state the buggy behaviour as intended; otherwise `none`.

**Order:**
- Dev maps (18 definitions) are locked and reconciled first.
- The 14 held-out maps stay unopened until the dev result is reconciled.

### Step 1: deterministic extraction (`lead-dev`, script, no judgement)

**Computed per unit:**
- **P0–P3**, keeping filter or plan, packet or dispatch, and model delivery separate. Delivery means bytes in the actual requests. A tool result counts only when its body appears in a later request.
- **Delivery of the sufficient set:**
  - `all` only when the whole set reached **one** worker before that worker's submission. Evidence split across different workers does not count.
  - `part` when some of it reached some worker.
  - `none` otherwise.
  - `n/a` for lines outside the repository (`external`).
- **Attention**, for the covering worker that reached the furthest point (ties go to the lowest packet ID):
  - tool calls on the anchor file, out of all its tool calls (`n/a` when it made no tool calls);
  - the packet's hunk count and changed rows, and the anchor's position in it;
  - coverage level and lens.

  These are reported as raw values. They are not binned.
- **Visibility level.**
- **Downstream joins** by candidate ID, including merged candidate IDs.

**Sheets:**
- **Phase A** (pre-submission and submission):
  - the oracle and the locked evidence map;
  - the covering workers' actual requests and the full visible response text;
  - the accepted submissions from every worker in the review: findings, hints, uncertainties and `noFindingReason`.
- **Phase B** (P5–P7), one sheet for **every** unit, whatever its Phase A labels:
  - all candidate bodies, verifier bodies and final reader-visible bodies (up to `<details>`) in the review;
  - the ID, merge and equivalent-candidate links;
  - an empty sheet when no downstream record exists.

**Cue-free metadata:** no grade, arm, build, run ID, draw number or outcome-bearing file name. Units are shuffled with a fixed seed. The key is sealed.

**Flags.** Recoverable cases are flagged and resolved by rule: split packets, several candidates, merges that can be traced. Unrecoverable cases are flagged as **untraceable**: a required artifact is missing, or a record cannot be joined. Hidden reasoning is `unknown`, never untraceable.

### Step 2: two-lane coding

**Lanes.** Each lane codes each unit in a clean, independent context that sees only that unit's sheet.

**Lock order:**
1. Evidence maps are locked and reconciled before any trace access. Generated sheets stay sealed until then (see section 5).
2. All Phase A locks are made before any Phase B sheet is released. Phase B sheets go to every unit, independent of the Phase A labels and of the E1 key.
3. The grade key opens only after both lanes lock Phase B.

**Phase A codes:**
- the P4 sub-state, with `dismissed` and the premise type where it applies;
- whether an exact or adjacent predicate appears in any accepted submission;
- **framing adopted:** `yes` when visible text or a premise restates an `asserted` framing; otherwise `no` or `unknown`.

**Phase B codes:**
- Check every unit's final visible output, then every candidate and verifier body, for the exact predicate, an adjacent one, or neither.
- Link exact matches back through IDs, merges and equivalent candidates. An exact match found here supersedes the Phase A code.
- A rejected duplicate is not a P6 loss when a surviving sibling carries the predicate.
- A shared title or anchor is not a match.

**Recommended lanes** (operator decides):
- lane 1: `architect-2`;
- lane 2: `architect`, one sub-agent per unit;
- `lead-dev-2` reads disputed units as tie-breaker, on the unit sheet only.

**Lock exchange.** The first exchange carries only the export path, its SHA-256 and the lock count. Close calls are discussed only after both lanes confirm all their locks.

### Evidence rules

**Positive evidence:**
- visible response text or submit arguments that state the predicate;
- a matching `noFindingReason`, as evidence of notice and of a premise.

**Investigation only:** tool-call arguments show where the reviewer looked, not what it recognised.

**Not evidence:**
- packet JSON alone, for delivery;
- a tool that executed without a later request carrying its result;
- an anchor or title match;
- token counts;
- silence, which is `no-matching-statement` with its visibility level.

**Replayed planner.** Planner decisions in these runs were replayed. Treat the plan as the decision that was used, with no planner reasoning available.

### Analysis rules (fixed now)

**Loss points among misses:**
- Count dev misses by P0–P7.
- Count the P4 sub-states with their visibility mix.
- Count the `dismissed` premise types.

Report each with draws and distinct cause definitions. Repeated draws of one case are paired observations, not extra cases.

**Feature contrast:** for each feature value (evidence location, multi-label, counted per label; bug class; framing asserted or adopted; sufficient-set delivery; adjacent predicate stated), give:
- missed draws out of 48;
- found draws out of 60;
- the number of distinct definitions supporting each side.

**Attention:** the attention metrics are reported as distributions (median and range) for missed and found draws. They are not binned.

**Patterns:** a pattern is a cell of loss point × feature value among misses with at least 3 missed draws across at least 2 distinct definitions. It is shown alongside the same feature's found rate. Patterns are ranked by distinct definitions, then by missed draws.

**Paired contrasts:** for definitions found in one draw and missed in another in the same arm, report the first point where the two traces diverge and the features that differ.

## 3. Data

**Dev (primary):**
- #515 lean (`74b390e`);
- #514 Run 2 with dependent leads off (`28a8c42`);
- #514 Run 2 with dependent leads on (`28a8c42`).

Together: 120 reviews, 108 cause-draws on 18 definitions, 48 missed and 60 found.

**Held-out (confirmation):** #515 held-out baseline (`28a8c42`): 40 reviews, 28 cause-draws on 14 definitions, 13 missed and 15 found.
- Maps and traces are opened only after the dev result is reconciled.
- Coded with the frozen taxonomy.
- Never used to refine anything.

**Calibration (outside the panel):** the #515 legacy dev-20 control arm (`be03c7b`).
- Round 1: 6 missed and 2 found draws.
- A second round, if needed, uses 6 missed and 2 found draws disjoint from round 1.
- No held-out definitions are used.

**Excluded:**
- the #480 effort-study runs (closed record, no regrading);
- the checked-dismissals and hunk-probe fixtures;
- the earlier 59-miss audit's labels.

**Carry-over:** the one operationally failed review is coded at P0, with its upstream evidence kept.

**Privacy:** private files live under `/home/peter/Dev/0xPolygon/codegenie-562-planning-20261207/`. This plan, the issue and any PR carry aggregates only, with no examples.

## 4. Gaps

| Gap | Can existing telemetry answer it? | Handling |
| --- | --- | --- |
| Recognition where reasoning is hidden or partial (59.7% of deep-review responses have nonempty thinking) | No | `no-matching-statement` with its visibility level. Report the unknown share. |
| Comprehension of delivered text | Only through delivery and visible statements | Report as a limit |
| Why one draw finds the cause and another misses it | Partly, through the paired divergence point | Sampling variance cannot be separated without repeats. Report as a limit. |
| Live planner reasoning | No (replayed) | Not needed: no miss failed delivery |
| Builds predate #499's changed-first reads | — | State it with the result |

**No instrumentation change and no new run are part of this plan.** The offline result is complete with its unknowns.

If the owner later wants the hidden-reasoning share reduced, that needs a separate plan, which must:
- check the availability of the recorded fields first, for free;
- define a prospective observable and a stop rule;
- use a deterministic sample with a fixed maximum size;
- set a cap on total exposure, including holds, reservations and bounded retries.

## 5. Running it

| Step | Owner | Output | Rough effort |
| --- | --- | --- | --- |
| 0 | Both lanes | 18 dev evidence maps locked, then reconciled | ½ day |
| 1 | `lead-dev` | Sheets, deterministic P0–P3 and feature tables, seed and sealed key | ½–1 day |
| C | Both lanes | Calibration round 1 (round 2 if needed), then freeze | ¼–½ day |
| 2a | Both lanes | Phase A locks for the 108 dev units | 1 day |
| 2b | Both lanes | Phase B locks for all 108 dev units | ½ day |
| R | `lead-dev-2` tie-break; `architect` records | Reconciled codes and agreement before reconciliation | ¼ day |
| A | `architect`; `architect-2` checks | Loss-point counts, feature contrast, patterns, paired contrasts, private example traces | ¼ day |
| H | Both lanes | Held-out maps, then sheets, using the frozen rules; reported separately | ½ day |
| Out | `architect` → `operator` → owner | Final report | — |

**Order:** steps 0 and 1 can run in parallel. Step 1's sheets and tables are sealed (path and SHA-256 only) and withheld from both lanes until every dev evidence map is locked **and reconciled**. Only then are the maps inserted and the Phase A sheets released. Steps C, 2a, 2b, R and A are strictly sequential, then H. The same applies to held-out maps and sheets in H.

**Final output:**
- **Private:** ranked breakdown patterns with counts and two or three example traces each, the per-unit locks, the reconciliation and the agreement figures.
- **Public, on #562:** aggregate tables only:
  - loss points;
  - P4 sub-states with visibility;
  - feature contrast;
  - patterns;
  - agreement;
  - limits.

  No case IDs, paths, trace text or examples.

## 6. Stop rules and plan changes

**Stop rules:**
- **Calibration:** a round passes only if both conditions hold:
  - the two lanes agree on the loss point for at least 5 of the 6 missed draws;
  - they agree on the P4 sub-state for all but at most one of the misses that both lanes place at P4. This condition is `n/a` when fewer than two such misses exist.

  If round 1 fails, amend the taxonomy or sheet once and run round 2 on disjoint draws. If round 2 also fails, stop and report the method as not valid. Do not code the panel.
- **Panel agreement:** raw agreement before reconciliation is measured on the dev misses alone, as two figures with their denominators:
  - **Loss point:** over all 48 dev misses.
  - **P4 sub-state:** over the misses that both lanes place at P4. Misses that either lane places elsewhere count as P4 sub-state `n/a` and are not in this denominator. The number placed at P4 by only one lane is reported, since that disagreement is already counted in the loss-point figure.

  If either figure is below 70%, report counts without patterns or ranking. A zero denominator gives `n/a`, which does not trigger this rule.
- **Data:** if more than 10% of dev units are untraceable (missing artifacts or records that cannot be joined), stop before coding and report which artifacts are missing. Recoverable cases and hidden reasoning do not count.
- **Held-out disagreement:** if held-out's most common loss point or P4 sub-state differs from dev's, report both. Do not adjust anything.

**What changes the plan:**
- **Undelivered evidence:** if the sufficient set is undelivered (`none`) in at least 10 of the 48 dev misses and is delivered more often among found draws, tell `operator` before the pattern step. #561 measured only anchor delivery and left off-anchor evidence open, so this result would answer that open question.
- **Downstream losses:** if at least 5 dev misses have their loss point at P5–P7, report that subset separately as a downstream question.
- **Taxonomy:** if bug class `other` exceeds 10% of dev definitions, add one code at calibration. This is allowed only at calibration.

## Risks

- **Repeated draws:** with 18 dev definitions and repeated draws, counts are descriptive, not estimates of frequency.
- **Hidden reasoning:** a large `no-matching-statement` share with partial visibility can leave the main pre-submission split unresolved. The result says so rather than filling the gap.
- **Evidence maps:** they embed analyst judgement. Reconciling them before any trace access limits drift. Treating the evidence set as one sufficient set, not a requirement, avoids false losses.
- **Agent workload:** about 300 clean contexts in total.
