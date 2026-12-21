# Plan 159: Remove the Stage 5 planner and use the deterministic default plan

Status: FINAL r5 with Amendment 1 r3 (fedf556) and Amendment 2 r2 (dc6694a); Amendment 3 r4 (operator 5104, 5112, 5120; lead-dev 5115; lead-dev-3 5117) for check.
- r2 applied operator 4870; r3 added gate 5 (reviewer 4871).
- r4 applies architect-2 4874 and 4878, reviewer 4881 and lead-dev-2 4883.
- r5 applies architect-2 4917.

Approval: architect, architect-2 and lead-dev-2 sign the same hash, reviewer has no open finding, and operator checks it (operator 4629).

Budget: any single request under $400, including holds, repeats and expansions, is pre-approved. A request that would reach $400 stops and asks the owner through operator. Amendment 3 sets the staged cap at $80.

Authors: architect (lead), architect-2, lead-dev-2.
Base: master `809d22d`. Re-pin at E0 to the master that is current then.
Requested by: operator 4857 (item 3), after the researcher's harness survey (lesson 4).
Tracker: #686 under #673.

Only aggregates appear here. "The private 8-PR set" is the external set used in Plans 150–152.

## Amendment 1 (r3): draw 1 is the first pass (owner, 2026-12-21)

This amendment governs wherever it differs from the sections below. It applies the owner's direction relayed in operator 5029, with architect-2 5030 and operator 5032. r2 applies reviewer 5043 as ruled in operator 5045, and architect-2 5037. r3 applies reviewer 5056 as ruled in operator 5057.

The owner: "first just check how we do in general and get a read, as a first pass, and if we want we can always do more evals on the same version."

**First pass.**
- One paired draw on the private 8-PR set, both models, under the 4593 contract as restated below: Freeze, Unit, Truth and Grading are unchanged. That includes blind two-lock grading and the infrastructure-retry rule.
- The decision is read on draw 1.
- Nothing repeats automatically. The **Repeats** paragraph and gate 5's composition repeats apply only if operator calls the result borderline, or if the owner asks. Any such follow-up is priced and capped when it is called, under the $400 rule.

**"Confirmed" becomes "draw-1, judged on mechanism".** The planner changes inputs across the whole arm, so there is no identical-input exclusion like Plan 154's.

**Attribution** (reviewer 5043, operator 5045). It happens after the blind co-sign, behind custody.
- For each guard or important loss, the custodian binds the producer or candidate path in both arms to the exact provider calls and the tool results actually returned, through R, B, promotion and Stage 9. The path covers the owner file and every packet that reported or supported the mechanism.
- "Identical inputs" means equal content hashes of the E0-measured packet inputs: coverage, profile, lenses, budget, delivered context, attention-note contents, R's roster and Stage 9 guidance inputs. Equal counts or lengths do not establish it (architect-2 5037). E0 keeps these hashes privately for custody.
- The custodian records one class per loss:
  - **changed-input path:** the path runs through a packet whose E0 input hashes differ between arms. At gate 5, the composer intent also counts as a changed input.
  - **identical-input path:** every packet on the path has identical E0 input hashes in both arms.
  - **unknown:** the trace is missing or the connection is ambiguous.
- Gate 1 and gate 5 count changed-input-path losses. An identical-input-path loss is reported and not counted. An unknown goes to operator as borderline.

**Gates 1–4, per model (both models must pass), on draw 1:**
1. Zero changed-input-path guard or important losses.
2. Raw draw-1 net important ≥ 0 and net original ≥ 0. This also replaces gate 4, which needed no expansion branch.
3. Draw-1 distinct verified unsupported findings ≤ control. This is unchanged.

Gates 2 and 3 use raw counts. Nothing is filtered by attribution.

**Gate 5, per model (both models must pass), on draw 1:**
- 5A runs on each arm's complete draw-1 PR snapshot, with fresh deep copies of the frozen inputs, as written below.
- 5B stays diagnostic only.
- The missing-composition rule stands: no arm advances on a missing required composition.
- The checks:
  - zero changed-input-path losses of a published important or guard mechanism;
  - raw net published original ≥ 0;
  - distinct published unsupported findings ≤ A.
- A publication loss exists only when A published the mechanism and B did not. If A did not publish it, there is no loss, whatever B's survivors hold. A B survivor that neither arm published is reported as a diagnostic and not counted (operator 5057).
- Given such a loss, when the mechanism is in B's draw-1 survivors it counts as a changed-input path, even if the packet inputs were identical. The readout does not claim the intent alone caused it, because pretrim and grouping run before composition (`composer.ts:107–108`).
- Given such a loss, when the mechanism is not in B's draw-1 survivors, the Stage 9 path decides its class, as at gate 1.

**Cost.**
- Draw 1 is about $134 for both arms, priced from master's settled draw-1 control in Plan 152 ($67.02 per arm: Opus $62.57, DeepSeek $4.45; lead-dev-2 5015).
- Gate 5 is 48 compositions (3 per PR-model × 16), about $10–25, mostly Opus.
- Peak concurrent holds are about $17.
- **Cap: about $200 including holds**, which is draw 1 plus gate 5 plus 25%. lead-dev reprices by route at preflight.
- The stress, targeted-repeat and second-draw figures under Cost no longer set the cap. Follow-ups are budgeted only on operator's request.

**Risks.** One draw cannot separate a real ±1 from sampling noise on ten important labels. Losses are judged on mechanism, and gains are taken as observed. Operator's borderline call is the remedy, not an automatic repeat.

## Amendment 2: custom lenses and the empty-lens reason (2026-12-21)

This amendment governs wherever it differs from the sections below. It records operator 5071, which approved architect 5070 on lead-dev-3's build questions (5067). The edits it makes below are marked "(Amendment 2)".

**Why.** Skills are read at two stages only: the planner, and Stage 9 for the false-positive and safe-pattern sections (`STAGE_SECTION_MAP`, `prompt-builder.ts:262`). Stage 9 takes them from the lenses on the originating packet (`verifier.ts:603–613`). Once the planner is gone, a lens the deterministic plan never assigns has no effect anywhere. `defaultLensesForFile` assigns only `core/` lenses and one language lens, so repo skills under other lens ids would stop working, although the README documents them.

**1. Lens rule.** `deterministicPlan` assigns, per hunk:
- every enabled `core/` lens and the language lens, as `defaultLensesForFile` does today;
- each other enabled lens whose id starts with neither `core/` nor `lang/`, when `languageNeutral === true || languages.length === 0 || languages.includes(language)`.

That is the compatibility test the planner's own validation applies today (`planner.ts:1381–1395`), so B assigns a custom lens exactly where master would have accepted one. With no custom lens enabled, the output equals `defaultLensesForFile`'s.

Known effects, left as they are:
- Stage 6 keeps at most six lenses per packet (`MAX_LENSES_PER_PACKET`, `packet-builder.ts:139`), ordered language, core, then custom. Beyond that, a custom lens is dropped with the existing `packet_lenses_dropped` warning.
- A custom lens whose id contains a risk word (`isRiskLensForContext`, `packet-builder.ts:2099`) sets the `risk_lens` context signal on every compatible packet, not only where the planner chose it.

**2. Empty-lens reason.** A `--lens` restriction can leave a file with no compatible lens. Stage 6 then uses the first enabled lens with the reason `planner_empty_lenses: …` (`packet-builder.ts:1502–1515`). Master does the same when its planner assigns nothing usable; under B it happens every time.
- Add `planner_empty_lenses` to `NON_DISCLOSABLE_COVERAGE_PREFIXES` (`coverage-reasons.ts:6`), so the internal text no longer reaches the report. Coverage is not reduced in that case.
- Keep the Stage 6 warn event, the fallback itself and `PacketHunk.plannerFallbackReason`. Packet bytes stay equal to master's.

**Tests.**
- An enabled language-neutral custom lens is on every hunk's decision. A custom lens that declares another language is not.
- With no custom lens enabled, the lens list equals today's `defaultLensesForFile` output.
- `--lens` with an incompatible lens: the report shows no internal reason, and the telemetry event is still emitted.
- `--lens` with a compatible custom lens: the packets carry that lens, with no fallback.

**E0 additions.**
- The number of enabled custom lenses per PR of the private set, reported first and before any spend.
- Where that number is zero, B's Stage 7 prompts and tool rosters must be byte-equal to those built from the same deterministic decisions without the custom addition.
- Where a PR has enabled custom lenses, B is compared with the same deterministic decisions minus the custom addition, with the lens registry held fixed. Prompt differences and roster differences are reported separately, before any spend. A difference is reported; it is not a failure. A custom lens can change a Stage 7 prompt without its skill text: the prompt lists the packet's lens ids (`prompt-builder.ts:768–785`), a risk lens id can change packet context (`packet-builder.ts:2099`), and a testing lens id can expose `find_likely_tests` (`lens-runner.ts:650–660`).
- Custom lens skill text must never appear in a Stage 7 prompt. This one is an assertion (`STAGE_SECTION_MAP`, `prompt-builder.ts:262`).

The paid screen waits for the sign-off of this amendment. The build does not.

## Amendment 3: staged spend (owner, 2026-12-21)

This amendment governs wherever it differs from Amendment 1 and the sections below. It applies the owner's direction relayed in operator 5104: show the change on a small set first, and run more only if it earns it. Opus was 93% of Plan 152's screen cost ($122.40 of $131.36), so Opus is what is staged. The contract, truth, blind grading, attribution and gates stay as amended above.

**Order.** E0 ($0), then Stage 1, then Stage 2. Each stage is one paired draw, graded blind before the next stage starts. Both arms of every stage and every draw are fresh runs. No stored control is reused: the Opus subset is picked partly from where Plan 152's control found bugs, so an old control would bias the comparison against B.

**Stage 1: DeepSeek on the full private set.** All 109 files (157 packets), both arms, with gate 5 on all 8 PRs. About $10.
- A gate 1 or gate 5 loss on the first draw triggers one second paired DeepSeek draw on the full set, about $9. There are no per-item repeats.
- Clear harm is the same item lost again: A has it and B does not, in both draws, on a changed-input path. That stops the plan before any Opus call.
- Otherwise the result goes to operator with both draws' raw counts, and operator decides on Stage 2.
- A miss on gate 2 or 3 alone goes to operator, who may order the second DeepSeek draw before deciding on Stage 2.

One loss is not a stop because two runs of the same prompt each found 4 of DeepSeek's 10 important items and shared only 3 (G1 and Plan 152's control). A change with no effect would often lose one, and this plan changes most packet inputs, so the path test alone would not clear it (operator 5112).

**Stage 2: Opus on a fixed subset.** Both arms, on:
- every file that owns or reported an Opus important or guard item in the frozen truth sheet; and
- the remaining files of the five PRs with the fewest packets, so that those five PRs are whole.

On the Plan 152 roster that is 31 of 109 files and 51 of 157 packets. In Plan 152's control, 27 of Opus's 32 original hits were reported from these files. E0 recounts and prices the subset, with gate 5 and holds priced explicitly.

These files cost more than the average packet. Their own Plan 152 receipts for both arms, before composition, were $56.54 for the whole subset and $42.75 for the important and guard files alone (lead-dev 5115). So the trim below is expected to apply.
- lead-dev-2 freezes the subset at E0 as a list of file unit IDs, with the list's hash. That is before Stage 1 is dispatched, so before any result is seen. Packet IDs are not used, because they can change when the base is re-pinned.
- Gate 1 covers all 10 important items and all 6 Opus guard pairs, because their files are in the subset.
- Gates 2 and 3 are read on the subset's files only.
- Gate 5 is read only on the PRs that are whole in the final subset. A partial PR has no complete snapshot to compose.
- The readout states the reduced Opus coverage next to every Opus figure.
- If the priced stage passes $50, the whole-PR files are dropped, highest added cost first. A PR's added cost is what its files outside the important and guard set cost. The important and guard files stay. At Plan 152 prices this drops two of the five PRs and leaves 23 files and 40 packets, with Opus gate 5 on three whole PRs.
- E0 reprices, freezes the final list and the PRs that are still whole, and reports the gate 5 denominator after the trim.
- $50 is the forecast limit used for the trim. It is not a stop in the middle of a run. The $80 cap is.

**After Stage 2.**
- A clean read goes to operator's merge decision.
- A single Opus gate 1 or gate 5 loss is borderline, not an automatic stop. Stage 2 has one draw, and clear harm needs the same loss in two.
- A borderline Opus read goes to operator, who asks the owner before any further Opus call. The remaining Opus files stay on the same manifest and can be run later.

**Cost.**
- Stage 1 is about $10: DeepSeek cost $8.96 for both arms in Plan 152, plus 24 compositions.
- Stage 2 is about $50 after the trim, including compositions. Untrimmed it would be about $60.
- A second DeepSeek draw, if triggered, is about $9.
- **Cap: $80 including holds, for both stages together.** It replaces Amendment 1's $200. Opus stays at $50 or less.
- Any Opus spend beyond Stage 2 needs the owner's approval through operator, whatever its size.

**Risks.**
- The Opus subset is chosen from where past findings were. Its original and unsupported counts do not estimate the whole set.
- Opus publication is measured only on the PRs still whole after the trim: three small PRs at Plan 152 prices.

No paid call is made before this amendment is signed. lead-dev-3 and lead-dev check the final hash, then operator checks it and merges (operator 5112).

## Decision

Delete the Stage 5 LLM planner call. Every run uses the deterministic plan that already exists as the degraded-planning fallback (`defaultPlan`, `src/pipeline/planner.ts:1298`). For every hunk it sets:
- coverage `deep` in files whose configured `reviewPriority` is `critical` or `high`, otherwise `normal`;
- lenses from `defaultLensesForFile` (`planner.ts:1542`): every enabled `core/` lens plus the language lens, and each compatible custom lens (Amendment 2), before Stage 6 filtering;
- no context hints, no focus notes, no related symbols or files.

This is **not** what master gives a hunk the planner omits. Master's Stage 6 `effectiveDecision` (`packet-builder.ts:1487`) gives such a hunk:
- `normal` coverage, whatever the file's priority;
- the language lens plus one core lens, `core/tests` on test files and `core/code-review` otherwise (`defaultLensesForLanguage`, `:3057`).

So B also changes omitted hunks, and E0 reports them separately.

The deterministic dossier stays (`buildPlannerDossier`, `planner.ts:90`). Stage 6 and later stages read its intent signals, PR summary and declared intent (`packetReviewContextFromDossier`, `packet-builder.ts:579`).

Everything only the LLM planner needs is deleted in the same branch:
- the prompt and the `submit_plan` schema;
- validation, repair, recovery and replay;
- the planner-only Stage 6 consumers of hints and notes.

Per the owner rule, there is no mode flag. The branch is the B arm, screened against master.

**Why.** Removing the planner removes a source of variation and a serial model call. On the same PR and model, five fresh planner runs give different budgets and profiles to the same code (inventory below):
- Each packet's Stage 6 profile is identical across all five runs for 75% of packets on Opus and 53% on DeepSeek.
- Its investigation-round budget is identical for 70% and 39%.

The deterministic plan gives the same packet the same treatment on every run. Whether that changes recall is what the screen measures.

**Ship rule.** B ships only if it matches or beats master on both models under gates 1–4 (the Stage 9 screen) **and** gate 5 (published output) below. Owner rules: matching master is a win, and deletion is a win.

## Inventory ($0, stored runs)

**Source.** 80 stored runs on the private 8-PR set, both models, 5 fresh planner runs per PR and model: the RTC campaigns 4174 (two arms), 4174-H1 (two arms) and G1 (Plan 151). Each run has its plan (`stages/05-planner/review-plan.json`), its Stage 6 packets and its model calls.

**Private derivation.** `.architect-live/discovery-4523/p159-inventory-r4.json` (sha256 `a5978a7d…`). It holds the per-run packet records and the definitions used here:
- Across the eight PRs, each model has 245 hunks and 157 Stage 6 packets per draw. Individual PRs range from 1 to 77 hunks and from 1 to 50 packets.
- A hunk the plan omits is counted at master's default, `normal`.
- Packet profile and investigation rounds are the values Stage 6 wrote, after escalation.

### What the planner decides, and where it acts

| Planner output | Opus (40 runs) | DeepSeek (40 runs) | Where it acts |
|---|---|---|---|
| Hunk decision slots that are explicit | 563 / 1,225 (46%) | 966 / 1,225 (79%) | The rest get master's `effectiveDecision` default: `normal`, language lens plus one core lens. This is not `defaultPlan` (see Decision). |
| Coverage deep / normal / light (explicit slots) | 161 / 242 / 160 | 306 / 400 / 260 | Packet coverage → profile → tool budget (`packet-builder.ts:3080–3125`). |
| Packets whose `investigate` profile is not explained by configured priority or the test-coverage escalation | 289 / 785 | 484 / 785 | **Upper bound** on planner-driven `investigate`. Hints, notes and strong related context also trigger it, and so do triggers that B keeps. B's actual moves are measured at E0. |
| `simple` packets (no tools at all) | 72 / 785 | 104 / 785 | All have `light` coverage. A mechanical `normal` packet can also be `simple` (`packet-builder.ts:3116`), so B does not necessarily restore tools. E0 measures it. |
| Hunks with context hints | 50 (52 hints) | 0 | Stage 6 context retrieval and the `investigate` trigger. |
| Hunks with focus notes | 60 | 446 | Attention notes. On master most are evicted before Stage 7: 25/30 Opus and 68/86 DeepSeek (Plan 152 E0). |
| Hunks with related symbols / files | 155 / 111 | 453 / 427 | The relationship graph (`packet-builder.ts:869, 890`) and the attention-note trigger. |
| Packets with `core/tests` on a non-test path | 1 | 27 | Exposes `find_likely_tests` in Stage 7 (`lens-runner.ts:650`) and adds tests guidance in Stage 9 (`verifier.ts:603`). |
| Non-test packets without `core/code-review` | 37 | 77 | Stage 9 guidance for those packets lacks the code-review skill. |
| `diffUnderstanding` | composer prompt only | composer prompt only | `composer.ts:592`. Stage 7 reads the dossier's declared intent, not the planner's. |
| Lenses in Stage 7 R | label only | label only | R gets no lens skills (`passSkillIds = []`, `lens-runner.ts:221`). |

### How stable the decisions are (same PR, same model, 5 fresh runs)

| | Opus | DeepSeek |
|---|---|---|
| Hunks with the same coverage in all 5 runs (omitted = `normal`), of 245 | 173 (71%) | 85 (35%) |
| Runs agreeing with the hunk's modal coverage, of 1,225 | 1,130 (92%) | 987 (81%) |
| Hunks `deep` in at least one run / in all 5 | 45 / 24 | 108 / 31 |
| Hunks `light` in at least one run / in all 5 | 63 / 12 | 109 / 14 |
| Packets with the same Stage 6 profile in all 5 runs, of 157 | 118 (75%) | 83 (53%) |
| Packets with the same investigation-round budget in all 5 runs, of 157 | 110 (70%) | 61 (39%) |
| Packets `investigate` in at least one run / in all 5 | 72 / 57 | 131 / 73 |
| Packets `simple` in at least one run / in all 5 | 30 / 2 | 45 / 2 |

r1–r3 gave 74% and 52% for coverage stability. Those figures counted only hunks with an explicit decision in at least 2 runs, and compared only the runs that had one. The table above replaces them.

### What the planner costs (captured counterfactual, not ledger spend)

| | Opus | DeepSeek |
|---|---|---|
| Planner cost per run | $0.159 | $0.005 |
| Share of total run cost | 3.2% | 1.4% |
| Planner latency per run, serial before Stage 6 | 24.6 s | 22.9 s |
| Planner calls / runs needing schema repair or retry | 47 / 7 of 40 | 40 / 0 of 40 |

**Code.** `planner.ts` is 1,666 lines. Add `planner-replay.ts`, the `submit_plan` schema, the Stage 5 prompt and WHY ledger, planner recovery in `submit-preservation.ts`, and the planner paths in the fake runner and eval harness.

## Prior work and assumptions

Each result is tagged [harness · model · set]. "pre-RTC" means the submit tool was in R. A pre-RTC result is weak evidence for or against this change (operator 4620).

### What was tried before

| Prior work | Result | What it means here |
|---|---|---|
| Plan 152 [RTC p7.43 · Opus and DeepSeek · private set · single draw] | Failed on both models. A1 (deliver every planner note, 30/30 and 86/86) ran in one confounded bundle with A2, A3 and A5. Important +1 on both models; unsupported up on both. | The bundle gives no per-component result. Whether planner notes help or hurt is **untested**. The FP split by note presence is a single-draw diagnostic only (#673). The backlog ticket "Planner focus notes: deliver or stop generating" (operator 4839) stays open. |
| Plan 128 depth campaign [pre-RTC · Luna high and Opus 5.5 high · 2 eval cases, 48 slots] | A larger `deep` budget gave no gain over `normal` on Luna (one gain, one loss). On Opus it missed a required behavior that `normal` published in all three repetitions. `light` was faster but lost required detections. The depth setting was removed. | The planner's per-hunk `deep` and `light` are the same levers at hunk scale. This is the closest evidence, but it is pre-RTC, global rather than per-hunk, and on 2 cases. |
| #248 adaptive second pass [pre-RTC · Luna · dev set] | +3 net, 0 gains from the second pass; deleted. | More review effort on flagged work did not convert to findings then. |
| #561 Stage 7 budget check, 2026-12-07 [pre-RTC · 160 stored reviews, model split not reported (4646) · dev set] | 61/61 misses had their anchors delivered; budget bases were kept. | Delivery did not rule out every form of budget pressure. Untested under RTC. |
| Public version comparison, 2026-11-22 [pre-RTC · two builds] | Raw planner entries 610/294/75/7 vs 532/516/23/0 on the same inputs. Raw decisions do not cover all hunks. | The planner's coverage mix moves with build and prompt, not only with the code. |
| Researcher survey (operator 4857, lesson 4) [outside vendors] | It reports one vendor that measured and rejected a per-PR planner, in one line. It reports no planner on/off ablation. | Outside, anecdotal context only. No result here rests on it. |

### Assumptions

| Assumption | Support or status |
|---|---|
| The planner's coverage and budget choices do not raise recall under RTC. | **Untested under RTC.** Plan 128 is the closest support. The screen tests it. |
| B's profile and tool changes do not raise unsupported findings. | **Untested.** E0 measures the actual moves. Gate 3 and the diagnostics guard the result. |
| Dropping planner notes and hints does not lose recall. | **Untested.** Plan 152 was a confounded bundle. Hints are Opus-only and rare (50 hunks in 40 runs). The screen tests it. |
| Published output does not depend on the planner's inferred behavior. | **Untested.** Gate 5 tests it. |
| Removing the planner changes no packet partition. | Verified in code: `groupHunks` (`packet-builder.ts:266`), `hunkFirstGroups` (`:1366`), `packetKind` (`:1464`) and the packet id (`:338`) read no decision. Every stored run has 157 packets per model. E0 asserts it. |

### What is different this time

- The deterministic plan already runs in production on planner degradation. It is not today's path for omitted hunks (see Decision), so E0 reports those hunks separately.
- The comparison is fresh and paired, on both models, with the RTC harness, blind grading and a published-output gate.

## Interfaces and files

### Deleted

- **`src/pipeline/planner.ts`:** `runPlanner` and everything only it reaches:
  - prompt assembly and `compactPlannerDossier`;
  - `validatePlan` and `validatePlannerLineRanges`;
  - chunking, recovery and repair.

  Kept: `buildPlannerDossier`, `defaultPlan` (renamed), `defaultLensesForFile` and `deterministicDeclaredIntent` (`planner.ts:1323`).
- **Replay:** `src/pipeline/planner-replay.ts`, `tests/planner-replay.test.ts` and `EvalOverrides.plannerReplay` (`eval-runner.ts:57`).
- **Schema, prompt and planner branches:**
  - the `submit_plan` schema (`src/llm/schemas.ts`);
  - the Stage 5 prompt template and its WHY-ledger entries (`src/skills/prompt-builder.ts:125–131`);
  - the planner branches of `submit-preservation.ts`, `schema-diagnostics.ts` and `fake-runner.ts`.
- **`HunkCoverageDecision`** loses `focusNotes`, `relatedSymbols`, `relatedFiles` and `surroundingContextHints`. Their Stage 6 consumers go too:
  - the planner terms in `attentionNotesForDecisions` (`packet-builder.ts:602`);
  - `resolvePacketContextHints`;
  - the `planner_hint` relationship source (`types.ts:597`);
  - `hintCount` in `packetReviewProfile`;
  - the hint test in `shouldKeepTestsLens` (`packet-builder.ts:2981`);
  - the hint loop in `human-attention.ts:341`.
- **Telemetry and output:** `PlannerRecoveryTelemetry`, `PlannerCoverageStats`, `runStats.plannerCoverage` (`types.ts:1142`) and the markdown "Planner coverage" line (`markdown-renderer.ts:142`).
- **Degraded-planning branches:**
  - `PLANNER_DEGRADED_REASON` and the planner-specific coverage reasons in `coverage-reasons.ts`;
  - their uses in `src/util/coverage-summary.ts:2, 65, 159` and `review-runner.ts:69, 1222`.

  Legacy `skip` handling stays, for reading old plans.

### Kept on purpose

- **`EvalLossDetail.plannerCoverage`** (`types.ts:1322`, set at `eval-scoring.ts:1453–1464`) stays. It records a hunk's coverage level in loss details (`deep`, `normal`, `light`, `skip`), and the deterministic plan still sets coverage per hunk. It is not `PlannerCoverageStats`.
- **`coverage.degradedPlanning`** stays in the coverage record and is always `false` for new runs.
- **The `planningQuality` eval metric** (`eval-scoring.ts:858, 988`) and the `expect.planningQuality` case key (`eval-runner.ts:198`) stay unchanged.

  Reason: historical replays are a real consumer. `tests/evals.test.ts:458–471` requires a degraded artifact to fail, and `eval-scoring.ts:988` reports `unknown` when the field is absent.

  This replaces r3's warn-and-ignore, which would have turned old failures green (architect-2 4874). New runs simply report `non-degraded`.

### Changed

- **Runner** (`review-runner.ts:286–308`):
  - build the dossier, then `plan = deterministicPlan(dossier, services.lenses)`;
  - `defaultPlan` is renamed `deterministicPlan`, and its reason becomes `"deterministic_default"`;
  - its `diffUnderstanding` carries `declaredIntent` only.
- **Composer intent** (`composer.ts:592`): `DiffUnderstanding` loses `inferredBehavior`, and the intent becomes `Declared intent: …` plus the intent-signal summary.
- **Stage 5 artifact:** `stages/05-planner/review-plan.json` is still written, now holding the deterministic plan, so eval tooling and coverage records keep working. The stage keeps its slug, and its label becomes "planning review (deterministic)".
- **Docs:**
  - README: three model decision points, not four; the "Fail honestly" paragraph;
  - the Stage 5 sections of `specs/project/architecture.md` and `functional_spec.md`;
  - the CLI skill text about the description (`cli/skill.ts:63`). The description still reaches the dossier's intent signals.

### Public interface (operator 4870)

1. **`llm.stages.plan`** (`stageSelectionsSchema`, `src/config/schema.ts:10`; the CLI `--stage-models`; the Action `stage-models` input, `action.yml:58`) is accepted and ignored, with one warning: "the plan stage no longer calls a model". Existing configs and Action inputs keep working.
2. **JSON output `runStats.plannerCoverage`** and the markdown "Planner coverage" line are removed.
3. **`planningQuality`** is kept unchanged (see "Kept on purpose"), because review found a historical-replay consumer. Operator 4915 confirmed this, replacing item 3 of operator 4870.
4. The **CHANGELOG** entry for the release that ships this lists the removed `plannerCoverage` output and the ignored `llm.stages.plan` key. It also lists the two Amendment 2 changes: custom lenses are assigned to every compatible file, and the empty-lens fallback reason no longer appears in the report.

## Build order and proving tests

1. **Deterministic plan in the runner.** Rename `defaultPlan` → `deterministicPlan`, wire it at `review-runner.ts:291` and delete the planner call.
   - Test: a review with the fake runner makes no Stage 5 model call.
   - Test: `review-plan.json` equals `deterministicPlan(dossier)`.
2. **Delete planner-only code** listed above.
   - Test: `pnpm check`.
   - The existing Stage 6 tests that used planner hints and notes are deleted or rewritten to the deterministic plan.
3. **Equivalence test ($0, E0 gate).** Use the frozen Stage 5 dossiers of the private 8-PR set, both models.
   - B's Stage 6 packets must equal, byte for byte, master's Stage 6 packets built from the output of B's `deterministicPlan` with the same reason string (Amendment 2). Where no custom lens is enabled, that output equals `defaultPlan`'s.
   - Stage 6 reads the dossier, not `inferredBehavior` (`packet-builder.ts:579`), so this proves the deletions change nothing beyond replacing the LLM plan with the deterministic one.
4. **Config compatibility.**
   - Test: a config with `llm.stages.plan` loads and warns once.
   - Test: `--stage-models plan=…` warns once.
   - Test: the existing `planningQuality` tests pass unchanged.
5. **Composer intent.** Test: the composer prompt renders declared intent and intent signals with no inferred behavior.
6. **Docs and WHY ledger** are updated in the same branch.

## E0 ($0, before any paid call)

On frozen inputs per model, run by lead-dev-2. A loads G1's stored `review-plan.json` and dossier directly into master's Stage 6, as in Plan 152 E0 and E2.

**Q3, answered by lead-dev-2 in 4883.** All 16 PR-model pairs are complete:
- each has the dossier, intent signals and plan;
- none is degraded;
- each has a non-empty `inferredBehavior`.

E0 reports A → B with these measures:
- **Partition:** packet partition and ids are identical (assert).
- **Per packet:**
  - coverage, profile, lenses after Stage 6 filtering;
  - post-escalation budget (rounds, result chars, discovery chars);
  - delivered context ranges and context chars;
  - attention-note count;
  - R's tool roster, including `find_likely_tests` exposure;
  - Stage 9 guidance inputs (tests guidance, code-review skill).
- **Transitions:** counts of each measured profile transition and each budget transition. Planner-explicit hunks and planner-omitted hunks are reported separately. The omitted-hunk changes are those from `effectiveDecision` to `deterministicPlan`: `normal` → `deep` on high- or critical-priority files, and the lens set.
- **Openings:** R0 opening chars.
- **Equivalence:** the step 3 result.
- **Custom lenses (Amendment 2):** the enabled custom-lens count per PR, then the prompt and roster comparison and the skill-text assertion, as set out under "E0 additions" in Amendment 2. All of it is reported before any spend.
- **Gate 5 dry run:** see gate 5.

Architect and lead-dev check E0 before GO. B's effects are described from these measured transitions, not from the inventory's upper bounds.

## Screen

### Contract (architect-2 4593, restated)

**Freeze**
- Pin the base tree, roster hashes and diff revisions.
- Stage 5 is frozen for A only: G1's captured planner output per PR and model, which is one real planner draw. B uses the deterministic plan from the same dossier.
- Rebuild Stage 6 per arm, and verify equal reviewed hunk-ID multisets per file.
- Arms: fresh control (master at E0) vs treatment (this branch), interleaved, K=1, both pinned routes (Opus 5.5 high and DeepSeek 1214 high).

**Unit**
- One batch per changed file. All of that file's packets go through production R, B, location and repairs, promotion, and Stage 9.
- All 8 PRs of the private set, 157 packets per model.
- Gates 1–4 score the final verified keep or revise. Gate 5 scores Stage 10 publication.
- Use the HTTP/1.1 shared meter with holds. The cap is the repriced stress cost plus 25%. lead-dev runs the preflight.

**Truth**
- Freeze the set's 85 originals, 10 important, and 17 model-specific guard pairs (15 mechanisms), with their owner and historical reporter files.
- A mechanism counts when found anywhere in the scheduled PR. Literal, independently stated extra claims are credited too.
- Dedupe once per PR, model, arm and draw, by mechanism, unsupported findings included. Novel valid, found later, pre-existing and uncertain stay separate.
- Partial and empty units stay in. A result missing because of a timeout earns zero.
- An infrastructure-invalid pair is replaced on both arms once. If it is still invalid, it is inconclusive, and no arm advances on it.

**Grading**
- reviewer and architect-2 independently lock opaque judgments and exchange digests before reconciling. They then co-sign one sheet per draw.
- Only the custodian (lead-dev-2) sees attribution, until the last joint lock is co-signed.

**Repeats**
- Run a fresh repeat on both arms for every discordant original, important or guard item. The repeat covers the frozen owner and historical reporter files plus the actual draw-1 reporter files on both arms; that union of units runs once.
- If draw-1 important or original declines for a model, that model gets **a full paired second draw instead of** targeted repeats.
- Confirmed transitions score draw-1 discordances only: +1 or −1 when the repeat agrees in direction, otherwise 0 and reported as unstable. Never sum selective repeats or take the best draw.
- If the cap prevents a required observation, no arm advances.

### Gates 1–4, per model (both models must pass)

1. Zero confirmed guard or important losses.
2. Confirmed net important ≥ 0 and confirmed net original ≥ 0.
3. Draw-1 distinct verified unsupported findings ≤ control.
4. Count gate:
   - If the model was not expanded: draw-1 important ≥ control **and** draw-1 original ≥ control.
   - If it was expanded: (draw 1 + draw 2) important ≥ control's, **and**, separately, (draw 1 + draw 2) original ≥ control's.

### Gate 5: published output (reviewer 4871 and 4881, architect-2 4878)

B changes one Stage 10 input: the intent loses the planner's inferred behavior, and the declared intent can change too, because `deterministicDeclaredIntent` falls back to the title. B's Stage 9 survivors also differ from A's. Gate 5 therefore grades what each arm actually publishes.

**Runs.** Compose through the exported Stage 10 path (`dedupeRankAndComposeReview`, `composer.ts:89`).

Each run starts from the arm's complete **draw-1** PR snapshot: all of that PR's file batches combined in stable order. No Stage 9 repeat or second draw feeds gate 5, because a targeted repeat holds only chosen files and cannot produce a PR publication.

- **5A, the gate.** Per PR and model:
  - A's draw-1 survivors with A-intent: both fields of A's captured `diffUnderstanding` plus intent signals.
  - B's draw-1 survivors with B-intent: declared intent plus intent signals.
- **5B, diagnostic only.** A's same draw-1 snapshot, including A's attention inputs, composed with B-intent. It isolates the composer-input effect.
  - The A-intent reference is the 5A A invocation; it is not run again.
  - 5B discordances never trigger repeats and never gate.

**Frozen inputs.** Per invocation, take a fresh deep copy of:
- the ordered survivors, their verdicts and packet results;
- the packets, coverage and attention inputs;
- the diff and paths.

`composer.ts:89–130` rebuilds groups and attention and mutates `coverage.reasons` on pretrim, so copies are never shared.

**E0 dry run ($0)** with the fake model:
- a fixture of more than 40 survivors shows no leakage between invocations;
- 5B's request and the 5A A request are identical outside the intent block. A's attention inputs are kept, because `human-attention.ts:341` changes in B.

**Scoring**
- Export every distinct final inline and summary publication of 5A (both arms) and of 5B as an opaque item. Grade each with the same rubric. A judgment is reused only for the same PR and the exact same final text, anchor and evidence.
- The two independent locks are reconciled before custody pairs items by mechanism.
- When 5A shows a draw-1 discordance in an original, important or guard publication, repeat **composition only** once for that PR and model on both arms, from their exact frozen inputs. This applies even if gates 1–4 expanded that model.
- A repeat confirms publication given those survivors. A loss or gain is confirmed only when the repeat agrees in direction. Unstable counts 0. Selective repeats are never summed.
- Attribution stays sealed from both graders through the last joint lock.
- Production composer-fallback publications stay in the score. Fallback counts are reported per arm.
- The paired infrastructure retry rule applies. No arm advances on a missing required composition.

**Gate 5, per model (both models must pass)**
- Zero confirmed losses of a published important or guard mechanism.
- Confirmed net published original ≥ 0.
- Draw-1 distinct published unsupported findings ≤ A.

**If gate 5 fails, B does not ship.** The plan stops for an amendment. There is no predetermined fallback: putting declared intent in the inferred-behavior slot would be a third, untested input, and it could give the author's claims false independent weight.

### Reported next to the gates (operator 4870)

Per model and arm, as totals and per packet:
- Stage 7 tool calls, investigation rounds, result chars and cost;
- the same values split by the packet's **measured** E0 transition.

### Attribution (diagnostic, not a gate)

- Join every supporting `mergedCandidateId` of each finding to its producing packet or packets on the finding side.
- A mechanism with reporters in more than one transition group goes in a **mixed** bucket. A mechanism that cannot be joined goes in an **unmapped** bucket.
- Dedupe at mechanism level.
- Also reported:
  - unsupported findings per arm and model, Opus count first (operator 4839 watch);
  - cost per unique hunk;
  - Stage 7 cost change.

  A's captured Stage 5 cost and latency are reported as a counterfactual, separate from ledger spend.

## Cost

Plan 152's draw 1 on the same set and contract cost $131.36 for both arms: Opus $122.40 and DeepSeek $8.96. Every figure below covers both arms.
- **Draw 1:** about $131.
- **Targeted repeats:** about $60–120, giving $190–250 typical.
- **A full paired second draw** replaces a model's targeted repeats: about $122 for Opus and $9 for DeepSeek. The stress case is both models expanded: about $262 for two full draws.
- **Gate 5:** 48 initial compositions (3 per PR-model × 16), plus at most 32 repeat compositions (2 per discordant pair), before repairs and infrastructure retries. About $15–40, mostly Opus.
- **Stress total:** about $305. With 25%, the cap is about $380 including holds, under $400. lead-dev reprices by route at preflight. If the repriced cap reaches $400, it goes to the owner through operator.

## Retry ledger (#673)

New row R16: Stage 5 planner removal. If B fails, the readout reports the attribution buckets above and states **hypotheses**, not conclusions:
- Losses concentrated in packets measured `investigate → standard` suggest budget rather than planning. The candidate retry is a uniform budget change on the deterministic plan, not the planner.
- Losses concentrated in packets that gained tools suggest the restored tools.
- Losses on planner-omitted hunks suggest the `effectiveDecision` → `deterministicPlan` lens or depth change.

The planner itself is not reintroduced without new evidence.

## Risks and verification gaps

- **Budget and profile changes.** The inventory gives only upper bounds. E0 measures the actual moves, and gates 1, 2 and 4 cover recall.
- **Tools on formerly simple packets.** E0 measures how many packets gain tools. Gate 3 covers unsupported findings.
- **Omitted hunks change too.** `deep` on high- or critical-priority files and a wider lens set apply where master used `normal` with two lenses. E0 reports this separately.
- **One planner draw for A.** Planner decisions vary run to run (inventory above). A's single captured draw is one sample of master's behavior, and the repeats do not resample it.
- **Other plans' screens.** Plans 153–158 freeze Stage 5. Once 159 ships, that step is moot for later screens. Plans already in flight keep their frozen inputs.
- **Custom lenses (Amendment 2).** Repos with custom lenses get them on every compatible packet, where master's planner chose per hunk. The private set measures this only if it has such lenses; E0 reports the count.
- **Noise.** There are ten important labels. Repeats limit noise but cannot remove it.

## Questions

- Answered by operator 4870: public interface; sequencing after Plan 154 and before 155–157; screen under the <$400 rule.
- Answered by lead-dev-2 4883: Q3, G1 Stage 5 completeness.
- Answered by operator 4915: Q4. `planningQuality`, `expect.planningQuality` and `coverage.degradedPlanning` are kept unchanged. This replaces item 3 of operator 4870.
