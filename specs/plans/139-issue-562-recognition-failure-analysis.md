# Plan 139 · Issue 562: where deep code review fails to recognise a delivered bug

- Status: PENDING (analysis plan; no code, no paid runs)
- Issue: #562. Owner of plan: `architect`. Inputs: data inventory (`lead-dev`), end-to-end trace walk (`lead-dev-2`), prior-evidence synthesis (`architect-2`). The inputs and every case-level file stay private.
- Code and builds read at master 6c2a02e.
- This plan designs an offline characterisation. It does not design a fix. A lever needs the owner's review of the result first (#562).

## Decision summary

- The unit is a **cause-draw**: one registered required cause in one selected review.
- The panel is the 136 cause-draws already joined for #561:
  - 108 in the dev-20 arms (48 missed, 60 found);
  - 28 in held-out (13 missed, 15 found), reported separately.
- For every cause-draw, find the **first loss point**: the earliest step after which the registered failure is no longer carried forward. Use a fixed ladder of ten steps (below).
- Code each miss on five fixed dimensions (below). Found draws are coded the same way, as the contrast set. A pattern that is as common among found draws as among missed ones is not a breakdown.
- Two independent analyst lanes from different model families code every unit:
  - one fresh context per unit;
  - locks before any comparison;
  - reconciliation only after both lanes have locked.
- The taxonomy is frozen before any panel unit is opened. One calibration round runs on units outside the panel.
- No new runs are needed to produce the main result. One small conditional replay is defined below. It runs only if its trigger fires and the owner approves.

## What is already settled (do not re-measure)

- **Delivery.** 61/61 missed cause-draws had a complete registered anchor window delivered before submission; 57 are trace-verified. No missing anchor row was cut by a hard budget limit (#561, #499). Budget is not the limit for these rows.
- **Prior audit (#514).** An earlier 59-miss audit split misses into:
  - about 27 read but never named;
  - about 25 raised and then dismissed;
  - six verification rejects;
  - one failed review.

  That audit covered a different cohort and used coarser codes. Do not add it to the 61, and do not relabel its buckets as results here.
- **Closed levers:** #248 (re-draws), #480 Step 1 (class and location hints on stable misses), #503–#505, checked dismissals (1/25), hunk probes (2/20) and the second-opinion routing.
  - These close those particular remedies.
  - They do not explain why a first pass produces the failing predicate in one draw and omits it in another.
  - They do not separate "delivered but did not rule the bug out" from "never noticed", or "right hunk, wrong predicate" from "never noticed".

  Those are this plan's open questions.
- **Scoring.** E1 does not credit attention questions. Summary-only findings can earn E1. Keep candidate, verifier verdict, attention question and published finding as distinct outcomes.

## 1. Questions and loss points

Each step on the ladder has a measurable test. A cause-draw's **first loss point** is the first step whose test fails.

| # | Step | Passes when | Evidence |
| --- | --- | --- | --- |
| L0 | Review ran | The review produced accepted deep-review submissions and a final report | Receipt, run state |
| L1 | Coverage | The anchor hunk reached a dispatched packet with tools, or was grouped into one | `file-filter-decisions.json`, `review-plan.json`, `coverage.json` |
| L2 | Anchor delivered | Anchor rows appear in the actual model request of a covering packet | Debug request bytes (the #561 join; re-verified per unit) |
| L3 | Deciding evidence delivered | Every line in the cause's deciding-evidence set (step 0 below) appears in that worker's requests before submission | Debug requests, including tool-result messages that follow a tool call |
| L4 | Noticed | Visible reviewer text names the registered failure predicate (*exact*) or the right mechanism with a different failure (*adjacent*) | Response debug: thinking, text, tool arguments, submit arguments |
| L5 | Submitted | An accepted submission carries the exact predicate as a finding, or as a promotable hint or uncertainty | Accepted `submit_review` arguments |
| L6 | Candidate formed | The predicate survives normalisation and promotion into `candidate-findings.json` | Stage 9 inputs, `uncertainty-promotion.json` |
| L7 | Verified | The verdict is keep or revise, and the kept or revised body still states the predicate | `verification.json`, verifier debug |
| L8 | Composed | Final selection keeps it, or a merge carries the predicate into the surviving body | `composition-sources.json`, `final-selection.json` |
| L9 | Published | The sealed E1 grade is found | Existing joint grade seal |

**L4 has two outcomes that are not losses:**
- `none-visible`: every response in the covering worker's chain after the anchor was delivered has nonempty visible reasoning, and none names the predicate. Only this counts as "not noticed".
- `unknown`: any of those responses has empty, missing or hidden reasoning. This is not a loss point. Report it as its own count.

**Multiple covering packets.** Take the packet that reached the furthest step, and record the others.

**Coverage grouping.** A hunk without its own planner row is a coverage loss only if no dispatched packet rendered it. Grouping and fallback must be checked first.

The questions per step are the ones the ladder asks. Each answer is a count of first loss points by arm, split into missed and found.

## 2. Method

### Step 0: deciding-evidence maps (per cause definition, 32 definitions)

For each registered cause, each lane locks an **evidence map** from the oracle and the source at the reviewed revisions only, never from traces:

- **Failure predicate:** the input or state, and the wrong outcome, in one sentence.
- **Deciding-evidence set:** the smallest set of lines whose reading establishes the predicate, by path, side and range.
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

- **Evidence location**, one code:

| Code | Where the deciding evidence lives |
| --- | --- |
| `anchor` | Anchor rows only |
| `same-file` | The anchor's file, outside the anchor |
| `other-changed` | Another file in the diff |
| `unchanged-repo` | An unchanged file in the repository |
| `base-side` | Removed code only |
| `external` | Outside the repository |

- **Author framing:** `asserted` when same-change intent text, a commit message, docs or tests state the buggy behaviour as intended; otherwise `none`.

Reconcile the maps before step 2. They contain no outcomes, so comparing them does not break blinding.

### Step 1: deterministic extraction (`lead-dev`, script, no judgement)

For each unit, the script writes a sheet and computes the following.

**Steps L0–L3:**
- Use actual request bytes, not packet JSON.
- Mark a tool result as delivered only when its body appears in a later request.

**Attention metrics per covering worker:**
- tool calls and characters on the anchor file versus elsewhere;
- whether any request covered the deciding evidence;
- the packet's hunk count and changed rows, and the anchor's position in it;
- coverage level and lens.

**Downstream joins for L6–L9** by candidate ID, including:
- gate skip, duplicate, incomplete verifier and reject, each kept distinct;
- merged candidate IDs.

**Phase split.** Sheets come in two phases:
- **Phase A** (L4–L5): oracle and evidence map, the covering worker's requests, the full visible response text and accepted submit arguments.
- **Phase B** (L6–L9): candidate, verifier and final bodies, with the reader-visible body up to `<details>`.

**Blinding.** Phase A sheets carry no grade, arm or draw label. Units are shuffled with a fixed seed, and found and missed units are interleaved. The key is sealed until both lanes lock phase B.

**Anomalies.** The script flags these cases instead of coding them:
- missing artifacts;
- redacted content;
- split packets;
- several candidates;
- untraceable merges;
- an operationally failed review.

### Step 2: two-lane coding

**Phase A codes per unit:**
- **L4 notice:** `exact`, `adjacent`, `none-visible` or `unknown`.
- **L5 submission:** `finding`, `hint/uncertainty`, `noFindingReason-only` or `none`.
- **Dismissal premise**, only when a matching concern is visible and not submitted:

| Code | Premise |
| --- | --- |
| `contradicted` | Delivered source contradicts the premise |
| `irrelevant` | Delivered source is irrelevant to the predicate |
| `author-claim` | The premise relies on the author's stated intent, docs or tests |
| `assumption` | The premise relies on an assumption about code that was not delivered |
| `scope` | The concern was set aside as not this packet's job |
| `none-stated` | No premise is stated |

- **Framing adopted:** `yes` when visible text or the premise restates an `asserted` framing; otherwise `no` or `unknown`.

**Phase B codes:** whether each downstream body states the `exact` predicate, an `adjacent` one, or neither. A shared title or anchor is not a match.

**Lanes.** Each lane codes each unit in a fresh context that sees only that unit's sheet. No lane sees another unit, another lane's codes, or the grade before it locks.

**Recommended lanes** (operator decides):
- lane 1: `architect-2`;
- lane 2: `architect`, using one sub-agent per unit;
- `lead-dev-2` reads disputed units as tie-breaker, on the unit sheet only.

**Lock exchange.** The first exchange carries only the export path, its SHA-256 and the lock count. Close calls are discussed only after both lanes confirm every unit is locked.

### Evidence rules

**Positive evidence of notice:** visible response text that names the predicate or mechanism, or submit arguments that do.

**Investigation targeting:** tool-call arguments show where the reviewer looked, not what it recognised.

**Not evidence:**
- packet JSON alone, for delivery;
- tool execution without a later request carrying its result;
- an anchor or title match;
- silence where reasoning is unavailable, which stays `unknown`;
- token counts.

**Replayed planner.** Planner decisions in these runs were replayed. Treat the plan as the decision that was used, with no planner reasoning available.

### Patterns (rule fixed now)

A **pattern** is one of these cells:
- first loss point × evidence location;
- first loss point × bug class;
- first loss point × dismissal premise;
- first loss point × framing adopted.

**Listing rule:** list every cell with at least 3 missed draws across at least 2 distinct cause definitions. For each, give:
- missed draws and distinct definitions;
- the found-draw rate in the same cell;
- the arm split.

**Ranking rule:** rank by distinct definitions, then by missed draws. Repeated draws of one case are paired observations, not extra cases.

**Paired contrast:** report separately the definitions that were found in one draw and missed in another within the same arm. For each, give the first step where the two draws diverge.

## 3. Data

**Primary (dev-20 arms):**
- #515 lean (`74b390e`);
- #514 Run 2 with dependent leads off (`28a8c42`);
- #514 Run 2 with dependent leads on (`28a8c42`).

Together: 120 reviews, 108 cause-draws on 18 definitions, 48 missed and 60 found.

**Held-out:** #515 held-out baseline (`28a8c42`): 40 reviews, 28 cause-draws on 14 definitions, 13 missed and 15 found.
- Coded after the dev result is reconciled, using the frozen taxonomy.
- Never used to refine the taxonomy.
- Reported as confirmation.

**Calibration only (outside the panel):** 8 units from the #515 legacy control arms (`be03c7b`), 4 missed and 4 found.

**Excluded:**
- the #480 runs (closed record, no regrading);
- the checked-dismissals and hunk-probe fixtures;
- the earlier 59-miss audit's labels.

**Carry-over:** the one operationally failed review stays in as an L0 loss, with its upstream evidence coded.

**Privacy:** private files live under `/home/peter/Dev/0xPolygon/codegenie-562-planning-20261207/`. This plan and the issue carry aggregates only.

## 4. Gaps

| Gap | Can existing telemetry answer it? | Plan |
| --- | --- | --- |
| Notice where reasoning is hidden (about 40% of deep-review responses have no visible reasoning) | No. It stays `unknown`. | Conditional replay below |
| Why one draw finds the cause and another misses it | Partly: the first diverging step | The paired contrast. Sampling variance cannot be separated without repeats. |
| Comprehension of delivered off-anchor evidence | Only through delivery and visible text | Report as a limit |
| Live planner reasoning | No (replayed) | Not needed: all misses passed L1–L2 |
| Builds predate #499's changed-first reads | — | State it in the result. It cannot change L2, which passed. |

No instrumentation change is needed to run this plan.

### Conditional replay (only if triggered, owner approval first)

**Trigger:** at least one third of dev-arm missed draws whose first loss point would fall at L4 or L5 have L4 = `unknown`. At that level the split between "never noticed" and "noticed and dropped" cannot be ranked.

**Smallest form:**
- Replay the accepted first request of the covering worker for those draws, K = 3, on the recorded build, with full debug and telemetry.
- Use the frozen-packet Stage 7 replay from #480 Step 1. Prices, the visible-reasoning policy and the provider stay as recorded.
- The replay measures new draws on identical input. It does not recover the original reasoning. Report it that way.

**Cost:**
- #480 Step 1 measured $0.57 for 108 packet draws (about $0.005 each).
- At no more than 30 draws × 3, the estimate is about $0.50.
- `lead-dev` re-derives this from measured cost per session, plus in-flight reservations and unknown-call holds.
- Cap: $3 of priced spend, under the light process.

**Grading, fixed before spend:**
- the same phase A codes and two lanes;
- one fresh context per replayed draw;
- `none-visible` requires visible reasoning, as above;
- failed calls are re-run, and never-started draws are reported as missing.

## 5. Running it

| Step | Owner | Output | Rough effort |
| --- | --- | --- | --- |
| 0 | Both lanes | 32 locked evidence maps, then reconciled | ½ day |
| 1 | `lead-dev` | Sheets and the deterministic L0–L3 and attention table, seed and sealed key | ½–1 day |
| C | Both lanes | 8 calibration units, agreement and at most one taxonomy amendment, then freeze | ¼ day |
| 2a | Both lanes | Phase A locks for the 108 dev units | 1 day |
| 2b | Both lanes | Phase B locks for units with candidates | ¼ day |
| R | `lead-dev-2` tie-break; `architect` records | Reconciled codes and agreement before reconciliation | ¼ day |
| P | `architect`; `architect-2` checks | Pattern table under the fixed rule, paired contrasts, example traces | ¼ day |
| H | Both lanes | Held-out units with the frozen taxonomy, reported separately | ½ day |
| Out | `architect` → `operator` → owner | Final report | — |

**Order:** 0 and 1 can run in parallel. Steps C, 2a, 2b, R and P are strictly sequential, then H.

**Final output:**
- **Private:** a ranked list of breakdown patterns with counts and two to three example traces each, plus the per-unit locks, reconciliation and agreement figures.
- **Public, on #562:** aggregates only:
  - first loss point counts by arm;
  - pattern cells with counts and found-draw rates;
  - agreement figures;
  - limits.

  No case IDs, paths or trace text.

## 6. Stop rules and plan changes

**Stop rules:**
- **Calibration:** if raw agreement on the first loss point is below 6/8, amend the taxonomy or sheet once. If the second calibration is still below 6/8, stop and report the method as not valid. Do not code the panel.
- **Panel agreement:** if raw agreement on the first loss point is below 70% before reconciliation, report the counts without ranking.
- **Data:** if more than 10% of dev units are flagged untraceable by step 1, stop before coding and report which artifacts are missing.
- **Held-out disagreement:** if held-out's most common first loss point differs from dev's, report both. Do not adjust the taxonomy.

**What changes the plan:**
- **L3 dominates:** if at least 10 of the 48 dev-arm misses have their first loss at L3 (deciding evidence undelivered), the problem includes off-anchor delivery, not only recognition. Report to `operator` before continuing, because this reopens a delivery question that #561 and #499 treated as closed.
- **Downstream losses:** if at least 5 dev-arm misses have their first loss at L6–L8, flag that subset for a separate downstream look. Keep the recognition result separate.
- **Taxonomy:** if `other` exceeds 10% of definitions on bug class or evidence location, add one code at calibration. This is allowed only at calibration.

## Risks

- **Repeated draws:** with 18 dev definitions and repeated draws, counts are descriptive, not estimates of frequency.
- **Hidden reasoning:** a large `unknown` share at L4 can leave the top split unresolved without the replay.
- **Evidence maps:** they embed analyst judgement about the deciding evidence. Reconciling them before step 2 limits drift but does not remove it.
- **Agent workload:** about 300 fresh contexts in total.
