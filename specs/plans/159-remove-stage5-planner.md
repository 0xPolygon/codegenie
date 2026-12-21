# Plan 159: Remove the Stage 5 planner and use the deterministic default plan

Status: DRAFT r3 for team co-sign (r2 applies operator 4870; r3 closes reviewer 4871). Content approval needs architect, architect-2 and lead-dev-2 to sign the same hash, no open reviewer finding and an operator check (operator 4629). Any single budget request under $400, including holds, repeats and expansions, is pre-approved. A request that would reach $400 stops and asks the owner through operator.
Authors: architect (lead), architect-2, lead-dev-2.
Base: master `809d22d`. Re-pin at E0 to the master that is current then.
Requested by: operator 4857 (item 3), after the researcher's harness survey (lesson 4).
Tracker: pm opens one issue under #673.

Only aggregates appear here. "The private 8-PR set" is the external set used in Plans 150–152.

## Decision

Delete the Stage 5 LLM planner call. Every run uses the deterministic plan that already exists as the degraded-planning fallback (`defaultPlan`, `src/pipeline/planner.ts:1298`):
- coverage `deep` for hunks in files whose configured `reviewPriority` is `critical` or `high`, otherwise `normal`;
- default lenses by language and test status (`defaultLensesForFile`, `planner.ts:1542`, the Stage 5 counterpart of `defaultLensesForLanguage`, `packet-builder.ts:3057`);
- no context hints, no focus notes, no related symbols or files.

The deterministic dossier stays (`buildPlannerDossier`, `planner.ts:90`), because Stage 6 and later stages read its intent signals, PR summary and declared intent (`packetReviewContextFromDossier`, `packet-builder.ts:579`).

Everything only the LLM planner needs is deleted in the same branch: the prompt, the `submit_plan` schema, validation, repair and recovery, replay, and the planner-only Stage 6 consumers of hints and notes. Per the owner rule, there is no mode flag. The branch is the B arm, screened against master.

**Why.** The planner removes noise as well as cost. Its decisions vary run to run on the same PR: per-hunk coverage is identical across 5 fresh runs for only 52% of DeepSeek hunks (74% Opus), and a DeepSeek hunk marked `deep` once is `deep` in every run only 30% of the time. Each run therefore gets a different budget, profile and tool access for the same code. The deterministic plan gives the same packet the same treatment every time, and saves a serial model call.

**Ship rule.** B ships only if it matches or beats master on both models under gates 1–4 (Stage 9 screen) **and** gate 5 (paired Stage 10 composer replay) below. Owner: matching master is a win; deletion is a win.

## Inventory ($0, stored runs)

Source: 80 stored planner runs on the private 8-PR set, 5 fresh planner runs per PR and model, both models: the RTC campaigns 4174, 4174-H1 and G1 (Plan 151). Each run has its plan (`stages/05-planner/review-plan.json`), its Stage 6 packets and its model calls. Every count below is from those files.

### What the planner decides, and how much of it is used

| Planner output | Opus (40 runs) | DeepSeek (40 runs) | Where it acts |
|---|---|---|---|
| Hunks with an explicit decision | 563 / 1,225 (46%) | 966 / 1,225 (79%) | The rest already get the deterministic default: `normal`, default lenses (`packet-builder.ts:1493`). |
| Coverage deep / normal / light (decided hunks) | 161 / 242 / 160 | 306 / 400 / 260 | Packet coverage → profile → tool budget (`packet-builder.ts:3080–3125`). |
| Packets whose `investigate` profile is not explained by configured priority or the test-coverage escalation | 289 / 785 (37%) | 484 / 785 (62%) | Upper bound on planner-driven `investigate` (deep coverage, hints, notes; strong related context can also trigger it). Budget up to 6 rounds and 160k chars, versus `standard/normal` at 2 rounds and 80k. |
| `simple` packets (no tools at all) | 72 / 785 (9%) | 104 / 785 (13%) | All have `light` coverage, which only the planner assigns. These packets are reviewed without read tools. |
| Hunks with context hints | 50 (52 hints: 45 enclosing symbol, 6 call site, 1 line range) | 0 | Stage 6 context retrieval and the `investigate` trigger. |
| Hunks with focus notes | 60 | 446 | Attention notes. On master most are evicted before Stage 7: 25/30 Opus and 68/86 DeepSeek (Plan 152 E0). |
| Hunks with related symbols / files | 155 / 111 | 453 / 427 | The relationship graph (`packet-builder.ts:869, 890`) and the attention-note trigger. |
| Packets with `core/tests` on a non-test path | 1 | 27 | Exposes `find_likely_tests` in Stage 7 (`lens-runner.ts:650`) and adds tests guidance in Stage 9 (`verifier.ts:603`). |
| Non-test packets without `core/code-review` | 37 | 77 | Stage 9 guidance for those packets lacks the code-review skill. |
| `diffUnderstanding` | composer prompt only | composer prompt only | `composer.ts:592`. Stage 7 reads the dossier's declared intent, not the planner's. |
| Lenses in Stage 7 R | label only | label only | R gets no lens skills (`passSkillIds = []`, `lens-runner.ts:221`). |

### How stable the decisions are (same PR, same model, 5 fresh runs)

| | Opus | DeepSeek |
|---|---|---|
| Hunks decided in at least 2 runs | 125 | 223 |
| Same coverage level in all runs | 92 (74%) | 117 (52%) |
| Runs agreeing with the hunk's modal coverage | 486 / 533 (91%) | 787 / 944 (83%) |
| Hunks ever marked `deep` / marked `deep` in every run | 45 / 24 | 108 / 32 |
| Hunks ever marked `light` / marked `light` in every run | 39 / 27 | 90 / 48 |

On DeepSeek, a hunk the planner marks `deep` once is `deep` in every run only 30% of the time. Its budget, profile and tool access therefore change from run to run.

### What the planner costs

| | Opus | DeepSeek |
|---|---|---|
| Planner cost per run | $0.159 | $0.005 |
| Share of total run cost | 3.2% | 1.4% |
| Planner latency per run, serial before Stage 6 | 24.6 s | 22.9 s |
| Planner calls / runs needing schema repair or retry | 47 / 7 of 40 | 40 / 0 of 40 |

Code: `planner.ts` is 1,666 lines, plus `planner-replay.ts`, the `submit_plan` schema, the Stage 5 prompt and WHY ledger, planner recovery in `submit-preservation.ts`, and the planner paths in the fake runner and eval harness.

## Prior work and assumptions

Each result is tagged [harness · model · set]. "pre-RTC" means the submit tool was in R. A pre-RTC result is weak evidence for or against this change (operator 4620).

### What was tried before

| Prior work | Result | Why it worked or failed, and what it means here |
|---|---|---|
| Plan 152 A1, deliver every planner note [RTC p7.43 · Opus and DeepSeek · private set · single draw] | FAIL on both models as a bundle (A1+A2+A3+A5): important +1 on both, unsupported up on both. Notes delivered 30/30 and 86/86. | Delivering all planner notes brought no measured gain. The FP split by note presence is a single-draw diagnostic (#673). Backlog ticket "Planner focus notes: deliver or stop generating" (operator 4839). |
| Plan 128 depth campaign [pre-RTC · Luna high and Opus 5.5 high · 2 eval cases, 48 slots] | A larger `deep` budget gave no gain over `normal` on Luna (one gain, one loss) and missed on Opus a required behavior `normal` published in all three repetitions. `light` was faster but lost required detections. The depth setting was removed. | The planner's per-hunk `deep` and `light` are the same levers at hunk scale. This is the closest evidence that `normal` everywhere does not lose recall, but it is pre-RTC, global rather than per-hunk, and on 2 cases. |
| #248 adaptive second pass [pre-RTC · Luna · dev set] | +3 net, 0 gains from the second pass; deleted. | More review effort on planner-flagged work did not convert to findings. |
| Stage 7 budget check, 2026-12-07 [pre-RTC · both models · dev set] | 61/61 misses had their anchors delivered; budget bases were kept. | Misses were not budget-bound then. Untested under RTC. |
| Public version comparison, 2026-11-22 [pre-RTC · two builds] | Raw planner entries 610/294/75/7 vs 532/516/23/0 on the same inputs; raw decisions do not cover all hunks. | The planner's coverage mix moves with build and prompt, not only with the code. |
| Researcher survey (operator 4857, lesson 4) [outside vendors] | Kodus measured and rejected a per-PR planner. Bugbot's largest gains came from dropping the fixed pipeline. cubic replaced its planner. Qodo's depth router saves cost, not recall. | Outside evidence only, on other harnesses. It agrees with the inventory: the planner's recall contribution is low by construction. |

### Assumptions

| Assumption | Support or status |
|---|---|
| The planner's coverage and budget choices do not raise recall under RTC. | **Untested under RTC.** Plan 128 is the closest support. The screen tests it. |
| Giving tools back to the 9–13% `simple` packets does not raise unsupported findings. | **Untested.** Gate 3 and the per-profile diagnostic guard it. |
| Dropping planner notes and hints does not lose recall. | Plan 152 delivered all notes with no gain. Hints are Opus-only and rare (50 hunks in 40 runs). The screen tests the rest. |
| The composer does not need the planner's inferred behavior. | **Untested.** The screen stops at Stage 9 (see verification gaps). |
| Removing the planner changes no packet partition. | Verified in code: `groupHunks` (`packet-builder.ts:266`), `hunkFirstGroups` (`:1366`), `packetKind` (`:1464`) and the packet id (`:338`) read no decision. In the 80 stored runs, every PR-model pair has the same packet count in all 5 runs. E0 asserts it. |

### What is different this time

- The deterministic plan already runs in production on planner degradation and on every hunk the planner omits (54% of hunks on Opus, 21% on DeepSeek), so B uses no new path.
- The comparison is fresh and paired, with both models, the RTC harness and blind grading.

## Interfaces and files

### Deleted

- `src/pipeline/planner.ts`: `runPlanner` and everything only it reaches: prompt assembly, `compactPlannerDossier`, `validatePlan`, `validatePlannerLineRanges`, chunking, recovery and repair. Kept: `buildPlannerDossier`, `defaultPlan` (renamed), `defaultLensesForFile` and `deterministicDeclaredIntent`.
- `src/pipeline/planner-replay.ts` and `tests/planner-replay.test.ts`; `EvalOverrides.plannerReplay` (`eval-runner.ts:57`).
- The `submit_plan` schema (`src/llm/schemas.ts`), the Stage 5 prompt template and its WHY-ledger entries (`prompt-builder.ts:125–131`), the planner branches of `submit-preservation.ts`, `schema-diagnostics.ts` and `fake-runner.ts`.
- `HunkCoverageDecision` loses `focusNotes`, `relatedSymbols`, `relatedFiles` and `surroundingContextHints`. Their Stage 6 consumers go too: `attentionNotesForDecisions` planner terms (`packet-builder.ts:602`), `resolvePacketContextHints`, the `planner_hint` relationship source (`types.ts:597`), `hintCount` in `packetReviewProfile`, the hint test in `shouldKeepTestsLens` (`packet-builder.ts:2981`) and the hint loop in `human-attention.ts:341`.
- `PlannerRecoveryTelemetry`, `PlannerCoverageStats`, `runStats.plannerCoverage` and the markdown "Planner coverage" line (`markdown-renderer.ts:142`).

### Changed

- `review-runner.ts:286–308`: build the dossier, then `plan = deterministicPlan(dossier, services.lenses)`. `defaultPlan` is renamed `deterministicPlan` and its reason becomes `"deterministic_default"`. `degradedPlanning` is always `false`.
- `DiffUnderstanding` loses `inferredBehavior`. The composer intent (`composer.ts:592`) becomes `Declared intent: …` plus the intent-signal summary.
- The Stage 5 artifact `stages/05-planner/review-plan.json` is still written, now holding the deterministic plan, so eval tooling and coverage records keep working. The stage keeps its slug and the label "planning review (deterministic)".
- `PLANNER_DEGRADED_REASON` and the planner-specific coverage reasons are removed from `coverage-reasons.ts`. Legacy `skip` handling stays for replaying old plans.
- Docs: README (three model decision points, not four; "Fail honestly" paragraph), `specs/project/architecture.md` and `functional_spec.md` Stage 5 sections, the CLI skill text about the description (`cli/skill.ts:63`). The description still reaches the dossier's intent signals.

### Public interface (operator 4870)

1. **`llm.stages.plan`** (config, `--stage-models` and the action's `stage-models` input): accepted, ignored, one warning ("the plan stage no longer calls a model"). Existing configs and Action inputs keep working.
2. **JSON output `runStats.plannerCoverage`** and the markdown "Planner coverage" line: removed.
3. **`planningQuality`.** Its only reader outside the pipeline is the user-authored eval case format: `expect.planningQuality` is documented in `README.md:458` and `specs/project/components/evals.md:33`, and parsed at `eval-runner.ts:198`. No tracked or private eval case sets it (one stored run output records it). So the metric (`eval-scoring.ts:858, 988`), its summary text (`eval-command.ts:169`) and the type fields are deleted. The case schema accepts `expect.planningQuality`, ignores it and warns once, so user case files keep loading; the README and evals.md lines are removed.
4. The CHANGELOG entry for the release that ships this lists the removed `plannerCoverage` output, the ignored `llm.stages.plan` key and the ignored `expect.planningQuality` key.

## Build order and proving tests

1. **Deterministic plan in the runner.** Rename `defaultPlan` → `deterministicPlan`, wire it at `review-runner.ts:291` and delete the planner call. Test: a review with the fake runner makes no Stage 5 model call, and `review-plan.json` equals `deterministicPlan(dossier)`.
2. **Delete planner-only code** listed above. Test: `pnpm check`; the existing Stage 6 tests that used planner hints and notes are deleted or rewritten to the deterministic plan.
3. **Equivalence test ($0, E0 gate).** On the frozen Stage 5 inputs of the private 8-PR set, both models: B's Stage 6 packets equal master's Stage 6 packets built from `defaultPlan` with the same reason string, byte for byte. This proves the deletions change nothing beyond replacing the LLM plan with the deterministic one.
4. **Config compatibility.** Test: a config with `llm.stages.plan` loads and warns once; `--stage-models plan=…` warns once; an eval case with `expect.planningQuality` loads and warns once.
5. **Composer intent.** Test: the composer prompt renders declared intent and intent signals with no inferred behavior.
6. **Docs and WHY ledger** updated in the same branch.

## E0 ($0, before any paid call)

On frozen inputs (G1's Stage 5 dossiers, the same inputs Plan 152 froze), per model, report:
- packet partition and ids identical in A and B (assert);
- per packet A → B: coverage, profile, tool budget, lenses, `find_likely_tests` exposure, attention-note count, context chars;
- count of packets moving `investigate → standard`, `simple → standard`, `light → normal`, `deep → normal`;
- R0 opening chars A → B;
- the step 3 equivalence result.

Lead-dev-2 runs E0. Architect and lead-dev check it before GO.

## Screen

The shared screen contract (architect-2 4593), with one difference: Stage 5 is frozen only for A. A uses G1's captured planner output per PR and model (one real planner draw). B uses the deterministic plan from the same dossier. Stage 6 is rebuilt per arm.

- One batch per changed file through Stage 9; score keep/revise survivors.
- Truth set: 85 originals, 10 important, 17 model-specific guard pairs (15 mechanisms).
- Blind two-lock grading by reviewer and architect-2; lead-dev-2 is custodian.
- Repeats for discordant original, important and guard items. A draw-1 decline in important or original expands that model to a full paired second draw.

### Gates, per model (both must pass)

1. Zero confirmed guard or important losses.
2. Confirmed net important ≥ 0 and confirmed net original ≥ 0.
3. Draw-1 distinct verified unsupported findings ≤ control.
4. Draw-1 important and original counts ≥ control, or the two-draw sums after expansion.

### Gate 5: paired Stage 10 composer replay (reviewer 4871)

B changes one composer input: the intent text loses the planner's inferred behavior (`composer.ts:592`). The Stage 9 screen cannot see that, so the composer change gets its own paired test with everything else held fixed.

- **Input.** For each PR and model, the draw-1 **control** Stage 9 survivors, merged across that PR's file batches, with the same coverage and attention inputs.
- **Arms.** Compose twice through the exported Stage 10 path (`dedupeRankAndComposeReview`): A-intent is master's string with A's captured `inferredBehavior`; B-intent is declared intent plus the intent-signal summary. Nothing else differs. The E0 dry run asserts the two prompts differ only in the intent block.
- **Compare.** Published findings (inline and summary) per PR. Identical publications need no grading. Each discordant publication is repeated once on both intents; only a discordance that repeats in the same direction is confirmed.
- **Gate 5, per model.** Zero confirmed losses of a published important or guard mechanism. Confirmed net published original ≥ 0. Published unsupported ≤ A-intent. Confirmed discordances are graded blind by reviewer and architect-2 with the same rubric.
- **Cost.** 16 PR-model pairs × 2 intents, plus repeats: about $10–20, mostly Opus. It is inside the $300 cap.

If gate 5 fails while gates 1–4 pass, the fallback is to keep the composer input unchanged by passing the dossier's declared intent as both declared intent and inferred behavior. That needs a plan amendment and a re-run of gate 5 only.

### Reported next to the gates (operator 4870)

Per model and arm: Stage 7 tool calls, investigation rounds, result chars and cost, as totals and per packet, plus the same split by profile move. A recall loss from shallower review then shows in the gate readout itself instead of being averaged out.

### Diagnostics (not gates)

- Every transition grouped by the packet's A → B profile move (planner-driven `investigate` → `standard`, `simple` → `standard`, unchanged).
- Unsupported findings per arm per model, with the Opus count reported first (operator 4839 watch).
- Cost per unique hunk, Stage 5 cost and latency removed (from A's captured run), Stage 7 cost change.

## Cost

Plan 152's draw 1 on the same set and contract cost $131.36 for both arms (436 units). Expect about $130 for draw 1 and $190–250 with repeats; a full second-draw expansion on one model adds up to about $65 (Opus) or $5 (DeepSeek). Gate 5 adds about $10–20. Cap: $300 including holds, so under $400. Lead-dev-2 reprices at preflight.

## Retry ledger (#673)

New row R16: Stage 5 planner removal. If B fails, the readout says which profile move carried the losses:
- losses concentrated in packets that moved `investigate → standard` point to budget, not planning. The retry is a uniform `investigate/normal` profile on the deterministic plan, not the planner.
- losses in packets that moved `simple → standard` point to the restored tools.

The planner itself is not reintroduced without new evidence.

## Risks and verification gaps

- **Budget drop.** About 37% (Opus) and 62% (DeepSeek) of packets lose a planner-driven `investigate` profile. Gates 1, 2 and 4 cover it; the profile diagnostic attributes it.
- **Tools on formerly simple packets.** 9–13% of packets gain read tools. Gate 3 covers unsupported findings.
- **Composer and publication.** Gate 5 isolates the composer input change on fixed control survivors. The combined effect of B's different Stage 9 survivors on publication is not measured; gates 1–4 cover the survivors themselves.
- **One planner draw for A.** Planner decisions vary run to run (inventory above). A's single captured draw is one sample of master's behavior, which the repeats do not resample.
- **Other plans' screens.** Plans 153–158 freeze Stage 5. Once 159 ships, that step is moot for later screens; plans already in flight keep their frozen inputs.
- **Noise.** Ten important labels. Repeats limit noise but cannot remove it.

## Questions

- Answered (operator 4870): public interface as above; sequencing after Plan 154 and before 155–157; screen under the <$400 rule.
- Q3 (lead-dev-2): confirm G1's captured Stage 5 outputs are complete for all 16 PR-model pairs and replay cleanly into master's Stage 6. That is a requirement for A.
