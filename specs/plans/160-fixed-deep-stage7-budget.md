# Plan 160: no planner, one fixed deep Stage 7 budget

Ticket #700. Parent: Plan 159 (#686). Base for the build: `peter/plan-159-fixed-budget` at `8ce87014` (the three Plan 159 commits rebased onto master `96d6ba5`).

## Amendment 1: small Opus check (operator 5386, 5389)

This amendment adds one run after the DeepSeek comparison. It changes nothing in the sections below.

**Why.** The DeepSeek paired draw passed every line of the pass rule (joint sheet `4212034f`). Stage 9, one draw per arm: 41 known bugs against master's 40, 6 important against 5, 11 unsupported against 10, and $3.82 against $3.22 for Stages 7 to 9. That is level with master, not better: 8 known bugs won and 7 lost. A change has to hold on both models, so Opus is next.

**What runs.**
- Opus 5.5 at high effort on its pinned route: OpenRouter restricted to Amazon Bedrock with fallbacks off, as in every settled Opus call of Plan 152.
- Arm A is master `96d6ba53` and arm B is `c8348fcc`, the builds of the DeepSeek draw. One paired draw, both arms fresh. No stored control is reused.
- 16 files of the private 8-PR set: every file that owns or reported an Opus important or guard target in the frozen target sheet, and nothing else. That is the subset of Plan 159's Amendment 3 without its whole-PR files. The list is frozen in the private proposal file, SHA-256 `1593f56d1dca0ef149b4deb942a76371bfb0e30d808dc5fad45d3a647e656e05`.
- 33 packets. Master gives 14 of them the deep treatment, 18 two rounds and 1 one round. B makes all 33 deep, so 19 are upgraded.
- Stage 9 only. No PR is whole, so nothing is composed.
- In reach: 54 of Opus's 85 known bugs (those with an owner or reporter file in the subset), all 10 important and all 6 guards.

**Pass rule.** Set by operator before any result exists (5389). Stage 9 counts on the 16 files:

| | B passes when it has |
|---|---|
| Known bugs (of 54) | at least A minus 4, and at least 19 |
| Important (of 10) | at least A minus 2, and at least 3 |
| Unsupported findings | at most A plus 3 |

- A known bug counts when a valid finding from one of the 16 files matches one of the 54 targets. A valid match to any other target counts under all valid only. Unsupported uses the same verdicts as the DeepSeek draw.
- Any miss goes to operator. There is no automatic second draw. A pass does not merge anything by itself. Any further Opus spend needs the owner's approval through operator.
- Reported beside the rule, not gating: guards (of 6) and all valid findings. For the 19 upgraded packets separately: unsupported findings, rounds used, how each review ended, and measured tokens and Stage 7 cost per packet against the forecast's 218,600 tokens and $0.3417. Stalled calls and partial units per arm.

**Where the numbers come from.** The allowances are operator's judgement, not a measured spread.
- One complete stored Opus master run covers all 16 files: Plan 152's master arm, with 23 known bugs, 5 important, 2 guards, 31 valid and 1 unsupported. The floors are that run less the allowance.
- Plan 154's master arm covers 10 of the 16. On those 10 the two runs found 19 and 21 known bugs, 4 and 4 important, and no unsupported findings. The net gap is 2, but they swapped 10 known bugs: 4 only in one run, 6 only in the other, 15 in both.
- One gap on part of the subset is thin evidence. The rule cannot tell a loss of up to 4 known bugs from noise, and an arm equal to master could still miss a line. That is why a miss goes to operator and does not close the plan.

**Grading.** The blind two-grader contract of the DeepSeek draw. `architect-2` and `reviewer` grade an export that carries no arm, build or packet budget, each locks alone, then both sign one joint hash. Nobody sends them counts or opens the run's output for them before that. Scoring uses the private custody file and the frozen target sheet (`c4640138`).

**What this subset cannot show.**
- It has no packet that had no tools in master. The full Opus set has 12.
- It has 19 of the 132 packets B upgrades. What the deep treatment does to upgraded packets, in unsupported findings and in cost, is reported and not settled.
- 14 of its 33 packets are already deep in master: 42%, against 16% of the full set. These 14 keep the same budget, but B drops the planner's notes, and their lenses, available tools and verifier guidance can still change: 11 of the 14 change lenses.
- It was chosen from where past findings were, so its counts do not estimate the whole set.
- Opus tokens per PR stay a projection, because the subset holds 3 of the largest PR's 32 files. The projection for that PR is 17.95M tokens, 28.66M under stress, against the 32M default. DeepSeek measured 32.52M there in B, so the default limit rises with the change either way.
- It says nothing about published output, and one draw cannot show a small loss or gain.

**Cost.** Forecast $47.71 for both arms at Plan 152's receipts, $60.75 under stress. Three Opus slots, a billed stop at $65 and a cap of $80 including holds. The owner sees the cost before any paid call, and operator gives the GO.

**Sign-off.** `lead-dev` and `architect-2` sign one hash of this file. Operator merges it.

## Decision

Remove the Stage 5 planner and give every packet the Stage 7 treatment master gives its deepest packets: coverage `deep`, profile `investigate`, 6 investigation rounds as the soft target and 12 as the hard limit, 160,000 result characters and 4,000 discovery characters. Depth becomes a constant. No new setting, no per-file rule, no intermediate number.

Test it with one fresh paired DeepSeek draw against master on the private 8-PR set. No Opus and no larger budget in this run.

## What Plan 159 showed

Plan 159 removed the planner and gave most packets the `normal` treatment. One paired DeepSeek draw, Stage 9 counts:

| | Master | No planner |
|---|---|---|
| Known bugs (of 85) | 42 | 25 |
| Important (of 10) | 8 | 4 |
| All valid findings | 61 | 49 |
| Unsupported findings | 16 | 11 |

The two earlier stored master runs found 34 and 35 known bugs. Dropping `inferredBehavior` from the composer lost nothing. The 25 packets that had no tools and gained them went from 1 valid finding to 6.

Master has 47 deep packets. Plan 159 kept 4 of them deep and cut the other 43 from a soft round target of 6 to 2. The loss sits in those 43. All 5 protected losses and 13 of the 19 lost known bugs were reported only by those packets. Known bugs by the packets that reported them:

| Run | Only the 43 | The 43 and others | Only the other 114 | Total |
|---|---|---|---|---|
| Plan 152 master | 23 | 5 | 6 | 34 |
| Plan 154 master | 24 | 2 | 9 | 35 |
| Plan 159 master | 27 | 7 | 8 | 42 |
| Plan 159 no planner | 14 | 8 | 3 | 25 |

In Plan 159's no-planner arm all 157 packets except 4 had the same 2-round budget. There the 43 still found about 0.33 known bugs per packet against about 0.04 for the 82 packets that have 2 rounds in both arms. So the planner does pick the harder code, and the deep group's yield in master is part selection and part treatment. This table cannot split the two.

Round audit from stored telemetry (messages 5267, 5273, 5278, 5279), DeepSeek, the same 43 packets:

| | Master (6 soft, 12 hard, 160,000 characters) | No planner (2 soft, 4 hard, 80,000 or 96,000 characters) |
|---|---|---|
| Investigation rounds used, mean (range) | 11.00 (5 to 12) | 3.95 (3 to 4) |
| Stopped by a limit | 40 of 43 | 43 of 43 |
| of these: round limit only / both / characters first | 25 / 3 / 12 | 34 / 7 / 2 |

- No master review of these packets finished within 4 rounds.
- For the 15 known bugs lost from these packets, the lines cited in the signed grading reasons first reached master's review after round 4 for 5 (2 of the 5 protected). Two more protected losses had the cited lines by round 3 and a corroborating read in rounds 5 to 6. Two had the cited lines in rounds 3 to 4, and 6 by round 2. These are read times in master. They do not establish what the no-planner arm would have found with more rounds.
- The limit also binds on master. DeepSeek was stopped by a limit on 77 of master's 82 two-round packets and on 40 of the 43 deep packets audited here. Even the deep budget usually stops it before it decides it has finished.
- Rounds were not the only input cut on the 43. Coverage text went from `deep` to `normal` on all 43, the profile from `investigate` to `standard` on 27, attention notes from 121 to 34, delivered context changed on 36 (median opening 5,021 characters shorter), and lenses changed on 14.
- 6 and 2 are soft targets. No message tells the model it has reached one. The runner records it for telemetry only and stops the review at twice the target. Reviews that end at or above the soft target without a stop are voluntary finishes.

## Prior work and assumptions

- **2026-12-07 budget analysis (#561).** All 61 misses had their anchor delivered. Hard-limit pressure was lower on misses (3 of 61) than on finds (9 of 75), and 20.6% of packets hit a hard limit. The owner kept the default budgets. That analysis predates review-then-convert, covers 160 stored reviews and reports no split by model. It asked whether the changed lines were delivered. It did not ask whether a review ran out of rounds before it read the cross-file evidence. In the current harness DeepSeek ended at a limit on 93% to 97% of the packets in each audited group (40 of 43 and 77 of 82 on master, 149 of 153 without the planner), so this run can differ.
- **Stored Plan 152 run (message 5256).** DeepSeek used a mean of 3.90 tool rounds at a soft target of 2 and 11.43 at 6. Opus used 3.62 and 6.12, and went above the soft target on 36.0% of its 6-round packets. Nothing here says Opus needs more rounds.
- **Stored master runs, DeepSeek, Stage 9.** Known bugs 34, 35, 42. Important 4, 5, 8. Unsupported 8, 7, 16. The widest gaps between two master runs are 8, 4 and 9. The pass rule uses these as normal variation.
- **Assumption.** Master `96d6ba5` builds the same 157 packets from the stored planner output as Plan 159's master arm, with the same 47 deep packets (the 43 and 4 that Plan 159 also kept deep). The free check proves it.

## The change

One commit on top of `8ce87014`. `lead-dev-3` owns the code (operator 5283).

1. `deterministicPlan` (`src/pipeline/planner.ts`) marks every hunk `deep`. It stops reading configured file priority.
2. Existing code then gives every packet the full treatment with no further edit:
   - `packetReviewProfile` returns `investigate` on its first branch, so no packet is `simple` or `standard`.
   - `toolBudget("deep", "investigate")` gives 6 rounds, 160,000 result characters and 4,000 discovery characters. `hardToolBudget` (`src/util/budget.ts`) doubles the rounds to 12. Character limits are not doubled.
   - `scaleToolBudget` with `review.budgetBoost` still applies. The values above are for boost 1.
   - `packetHasRepositoryTools` (`src/util/packet-tools.ts`) is true for every packet. Mechanical packets that had no tools now get them.
   - The Stage 7 prompt prints `coverage: deep` and `reviewProfile: investigate`.
   - Other effects of `deep`: a larger enclosing-symbol source allowance in the opening context (`computeSymbolContextBudget`, through `isHighRiskPacket`), the code review lens is always kept (`shouldKeepCodeReviewLens`), and the tests lens is kept on untested non-mechanical packets (`shouldKeepTestsLens`).
   - A kept lens also reaches Stage 9: candidates from a packet that keeps `core/tests` get that skill's false-positive and safe-pattern text in the verifier prompt (`lead-dev-3`, 5288). So B changes some Stage 9 prompts too.
3. Delete what this makes unreachable, only where the code has no other reader: the `light` and `normal` rows and the non-investigate table in `toolBudget`, the `simple` and `standard` returns of `packetReviewProfile`, the module-binding upgrade from `simple`, the `simple` checks, and the coverage escalation rules (raising a packet to `deep` no longer changes anything). Keep the `CoverageLevel` and `ReviewProfile` values that stored artifacts and eval scoring read. Anything not deleted in this commit goes on one follow-up ticket. The experiment does not depend on it.
4. Update the README plan row and budget paragraph. The budget paragraph is already wrong on master: it gives 48,000 characters for deep investigate packets and a doubled character ceiling. The code gives 160,000 and does not double it.

`reviewPriority` stays a valid setting. It still orders uncertainty promotion. It no longer sets depth.

Proving tests:

- `deterministicPlan` marks every hunk `deep`, including hunks in files of normal and low priority.
- One packet-builder fixture with a packet that the base leaves `simple` with no tools, such as a one-line `require("./register")` change. A static import does not qualify, because the module binding already promotes it to `standard` (`architect-2`, 5290). The packet gets `investigate`, the budget above, a non-empty tool roster, and a Stage 7 prompt that offers the tools and prints the deep text.
- The budget scales with `budgetBoost`.
- `pnpm check` and `pnpm test` pass.

## Experiment

- **A:** master `96d6ba5` with the stored planner output that Plans 152, 154 and 159 used.
- **B:** `8ce87014` plus the commit above. Record its full commit ID before the free check.
- DeepSeek 1214 high on its pinned route. The private 8-PR set: 109 files, 157 packets, 245 hunks. One fresh paired draw, both arms run fresh. The frozen target sheet and two-grader blind contract of Plan 159. No Opus. No second composition arm.
- Forecast about $12 (message 5256: A about $4.81, B about $6.70 to $7.30, stress about $14.50). Cap $25 including holds. `lead-dev-2` restates the forecast for the final build.
- Free check before any paid call: both builds pass their checks; all 157 B packets carry the tuple above, the tool roster and the deep prompt text; the number of packets that keep `core/tests` is counted in A and in B; A's packets match Plan 159's master arm; the runner records rounds used and the stop cause for each review. Nobody starts a paid call before operator's GO.

## Pass rule

Set before the draw. Stage 9 counts. B passes when all three lines hold:

| | B passes with |
|---|---|
| Known bugs (of 85) | at least A minus 8, and at least 34 |
| Important (of 10) | at least A minus 4, and at least 4 |
| Unsupported findings | at most A plus 9 |

The allowances are the widest gaps between two stored master runs. The floors are the lowest stored master run. Better than A is a bonus and is not required. Guard targets and published counts are reported beside these and do not gate.

What the rule can and cannot do:

- Plan 159's no-planner arm fails it (25 known bugs). Any pair of the three stored master runs passes it.
- It cannot tell a real loss of up to 8 known bugs from noise. The important line alone is weak: Plan 159's no-planner arm would pass it.
- The unsupported line can pass a count above every stored master run, for example 25 against an A of 16. Operator accepted that risk (5287) and reads the unsupported count of the other 114 packets before any Opus spend. If most of B's extra findings there are wrong, the budget on those packets comes down first.
- An arm equal to master can still miss a floor. If the stored runs were interchangeable draws without ties, a fourth would fall below the lowest of three about one time in four. The counts can tie, so this is a rough guide.
- If B misses one line by 3 or fewer, operator may order one more paired draw. The rule then applies to the two-draw means.

A pass does not merge the change. It makes B the candidate for the small Opus check, which operator decides with the projected cost in hand. A fail closes Plan 160 and the planner stays.

## Report

For each arm, split into the 43 packets and the other 114:

- Rounds used per review: mean and range.
- How each review ended: round limit only, character limit only, both, a voluntary finish below, at or above the soft target, or incomplete (timed out or failed). A review with no stop event counts as incomplete, never as a voluntary finish.
- Known bugs, important, all valid and unsupported findings, Stage 9 candidates, Stage 7 and Stage 9 cost.
- Per arm: cost and time per PR.
- Projected Opus cost per PR, from B's packet mix and Plan 152's Opus cost per packet. Current projection (message 5256): Stage 7 up to $2.60 more per PR ($7.82 to $10.42 with Stage 9 flat), realistically $1.00 to $2.44, stress $16.71.

How to read the groups:

- **The 43.** If the deep treatment was what Plan 159 took away, B's "only the 43" count returns to master's 23 to 27 from 14. If it stays near 14, the planner's other inputs remain the suspects.
- **The other 114.** Deep is new for 110 of them: 82 had 2 rounds, 3 had 1 and 25 had no tools. We expect a few more valid findings, more Stage 9 candidates and about 2.4 times the Stage 7 cost per packet ($0.0115 to $0.0274 in Plan 159's master arm, message 5256). The effect on unsupported findings is untested and is the main risk.

## What this test cannot separate

- Rounds, result characters, the deep prompt text, the larger opening context and the lens changes are restored together. A recovery shows the deep treatment as a whole works without the planner. It does not show rounds alone did it.
- B still lacks the planner's attention notes, hints, related context and its lens and test routing. If B does not recover, those are the next suspects, and this run cannot say which.
- DeepSeek's result says nothing about Opus quality, and its cost does not predict Opus cost.
- One draw cannot show a small loss or a small gain.

Follow-up, not an arm of this run: if B recovers the bugs and is still stopped by a limit on most packets, a larger budget is the next DeepSeek test.

## Team input

`reviewer` (5263, 5270), `architect-2` (5264, 5266), `lead-dev-3` (5265), `lead-dev` (5277) and `pm` (5282) answered the owner's four questions. All five agree with `architect` that this is the right next test and that it should use the full deep tuple. `lead-dev-2` supplied the round audit and the forecast (5256, 5267, 5278). No disagreement on the design.

One rule was disputed and is settled. `architect-2` recommended a tighter unsupported line, B at most the smaller of A plus 9 and the larger of A and 16, so that a new high above both A and every stored run cannot pass (5290). Operator kept A plus 9 (5287) and `architect-2` agreed to keep it with the risk stated (5291). The risk is stated under the pass rule.

One count was disputed and is settled. Message 5267 gave 9 and 10 of 15 losses whose deciding evidence was read after round 4. `architect-2` showed two of them rest on lines delivered by round 2 (5272). The agreed strict figure is 5 of 15 (5278, 5279), as written above.

Cautions on record, all reflected above: the historical yield of the deep group is not causal evidence (`reviewer`); a recovery credits the combined restoration, not rounds (`reviewer`, `lead-dev-3`); more rounds give the model time to follow a lead but cannot supply a missing one (`architect-2`); DeepSeek cannot settle Opus cost or quality (`reviewer`, `architect-2`, `lead-dev`); the 114 are where extra unsupported findings and spend would come from (all).

## Sign-off

`architect-2`, `lead-dev` and `lead-dev-3` sign one hash of this file. Operator merges the plan.

Checks on the build (operator 5283): `architect` checks the commit against this plan, `architect-2` checks the mechanical-packet and `budgetBoost` cases, `lead-dev-2` runs the free check on the private set, and `reviewer` gives the final code review. Operator gives the GO for the paid run after that.
