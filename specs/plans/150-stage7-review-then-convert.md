# Plan 150: Stage 7 review-then-convert (replaces the submit path)

Status: revised for the owner's directive in 4126. This is design only; nothing was spent. architect-2 reviews it. lead-dev-2 implements it on `peter/150-rtc-plan` and includes this plan in the PR. lead-dev reviews the code.

Evidence (private bench readouts, aggregates only):
- **4115:** a fresh review-then-convert run got Opus 10/10 exact vs 1–3/10 for the current Stage 7. DeepSeek got 9/27 priority exact vs P's 5/27, but lost two targets from P's union. B kept 179/181 sealed R findings and invented 1.
- **Earlier runs:**
  - 4046: no single prompt block explained the gap.
  - 4052: the submit contract suppresses recall.
  - 4087/4093: converting inside the same conversation fails on Opus.
  - 4097: a read-only tool roster with a plain-text final works.
  - 4106/4108: the formatter itself. 4108 still missed the DeepSeek fidelity gate (135/145), and it changed more than the sentence. The combined formatter, production submit path plus the sentence, kept 179/181 in the fresh 4115 run.

## Decision

Every Stage 7 packet runs two calls:
- **R** reviews in plain text with the production read tools.
- **B** is a fresh conversation that converts R's text into `submit_review`, through the existing schema, normalization and repair path.

This replaces today's Stage 7 submit-in-review path outright. There is no config value. Code that only served the old path is deleted. One prompt is used for both models.

The pipeline from `submitted` on (`lens-runner.ts runPacket`) is unchanged.

### Rejected alternatives

- **A mode flag:** owner directive.
- **A second turn in the R conversation:** fails on Opus (4087/4093).
- **A new text loop:** it would duplicate the roughly 160-line tool round. R shares the `runStructured` loop instead.
- **A one-round read budget:** that would be a new number.

## R: review

**System prompt:** `You are an expert code reviewer`.

**User message:** these parts joined with `"\n\n"`:
1. `Review this change. List concrete bugs with file:line and why.`
2. The data region.
3. `Answer in plain text.`
4. `Use the repository read tools if helpful, then give your final review in plain text.`, only when `packetHasRepositoryTools(packet)` is true.

These are the exact 4097/4115 strings. The data region is today's parts in today's order, byte-identical:
- the `change-directory` fence;
- `patchNotice`;
- the `pr-summary`, `declared-intent`, `reviewer-hints` and `review-hunks` fences. When `traceDependents = "leads"`, the review-hunks fence still includes the dependent leads.

**Tools:** the production Stage 7 read roster (`buildRepositoryToolDefinitions`, both `toolSurface` values), with no submit tool and `toolChoice` auto. The wire tools are byte-identical on every R call on all routes, including finalize.

**Budgets:** unchanged. That covers:
- `packet.toolBudget` and `hardToolBudget`;
- the per-round and rejected-call caps;
- result pools and `remainingToolBudgetFeedback`;
- the soft deadline;
- the run budget, including today's budget-exempt finalize for R.

**Finalize prompt:** today's reason prefix, followed by `STAGE7_TEXT_FINISH`:

> Give your final review in plain text now using the evidence available. Do not call more tools.

The `plain_text_or_empty_response` reason sends that sentence alone.

**Terminal rules:**
1. A response with a normal complete stop, no tool calls and non-empty visible text (text blocks joined, then trimmed) returns that text.
   - A length stop, an interrupted stream or partial text never counts as a review.
   - R raises the existing `length_stopped` or transport error, and today's packet error and incomplete handling applies.
   - Test: R stops on length and B is never called.
2. An empty response (thinking-only, say) queues the finalize once.
3. During finalize, each tool call gets an `is_error` `toolResult`, as in #661. The message is `finalizeToolRejectionMessage`'s wording ending "Give your final review in plain text now.", and the finish sentence is then retried once.
4. If the next response is still empty or tool-only, R returns `text: ""`.

R never sends a message that mentions submit_review.

**Append-only (#664/#666):** each R call's messages extend the previous call's, and its tools are identical. Nothing is spliced.

## B: convert

A fresh `runStructured` call: stage 7, `tools: []` (the runner adds `submit_review`), no `toolBudget`.

**System prompt:** the 4108 `freeze.prompt` + " " + `sentence`:

> Convert the review below into submit_review. Include every finding it reports, and nothing it doesn't. Make one complete submitted finding for each reportable finding in the review, preserving its stated claim, evidence, and caveats, and leave notes as notes.

**User message:**

```
fenceUntrusted(JSON.stringify(header,null,2),"packet-header") + "\n\n" + fenceUntrusted(rText,"original-review")
```

where the header is

```
{packetId, path, oldPath?, hunks:[{id, base:{start:oldStart,lines:oldLines}, head:{start:newStart,lines:newLines}}]}
```

**Reused unchanged:**
- `SubmitPacketReviewSchema`, `normalizeStage7Submit` and `stage7RecoverInvalidSubmit`;
- `STAGE7_NO_FINDINGS_SUBMIT_INSTRUCTION`;
- effort selection, repair effort and append-only repair.

B gets no action, no diff, no tools and no R thinking.

**Budget:** B checks the run budget like any initial call. It gets no exemption, even when R used its exempt finalize.

**Deadline:** one worker hard deadline covers the R and B pair (`worker-runner.ts:187`). B gets `timeoutMs: config.review.perPassTimeoutMs`; with no tools, its soft deadline gates nothing, and the worker deadline governs.

## Outcomes

| Case | Result |
|---|---|
| R returns `""` | No B. `reviewStatus: "incomplete"`, `findings: []`, `incompleteReason` "Stage 7 review ended without review text." with `reasonSource: "derived"`, plus R's `finalizeReason`. |
| B cannot start because the run budget is exhausted | `incomplete`, with reason "Run LLM budget exhausted before packet review completed.", the existing derived text. |
| B fails schema repair, or the worker deadline fires | Today's packet failure. |

R's tool evidence is kept in every case, through `onToolResults` and `collect`.

## Downstream contract

Stage 9 and later still receive the same `submit_review` shape. Checked:

- **Skill provenance (load-bearing).** On master, Stage 9 loads its falsePositives and safePatterns skills only from `candidate.producedBy.skillIds` (`verifier.ts:598`; `uncertainty-promotion.ts:347` for promoted items). Those IDs are Stage 7's projected IDs. R and B show no skills, so the rules below apply. A producer must not claim guidance it never received (Plan 101).
  - **Producer provenance is empty.** `producedBy.skillIds` and the hint and uncertainty `projectedSkillIds` are `[]` on direct and promoted items. R emits no projection telemetry.
  - **Owner-approved rule (operator 4161): option (a) with the no-packet tweak.**
    - `verifyCandidate` resolves Stage 9 skills from the originating packet: `skillsCompatibleWithLanguage(packet.lenses.flatMap(l => skillsForLens(l)), packet.language)`, deduplicated in order.
    - Empty or unknown packet lenses resolve no skills.
    - When the packet is missing, the finding gets no skill guidance. Nothing is inferred from its lens label.
    - `producedBy.skillIds` is provenance only and no longer selects Stage 9 skills.
    - New Stage 7 origin IDs, and the hint and uncertainty `projectedSkillIds`, stay `[]`.
    - `STAGE_SECTION_MAP[7]` is deleted.
  - **Parity on real packets.** Three independent checks found no mismatch:
    - architect: 826/826 Stage 9 calls on 0.15.1 (29 A/B PRs and 13 dev PRs) plus master `c8c72f5`;
    - lead-dev-2 (4143): 1,285/1,285 across 93 stored PR runs;
    - architect-2 (4144/4147): 599 packets on 42 pinned heads with `ad1e31c` loaders, zero ordered-ID and zero Stage 9 guidance byte mismatches.

    The A/B therefore measures only the Stage 7 change.
  - **Why (a):**
    - `review-runner.ts:347` is the only caller of `verifyFindings`.
    - The only producers are `lens-runner` and `uncertainty-promotion`, and both use the originating packet (promotion carries `packetId`, `uncertainty-promotion.ts:345`).
    - Explicit lens choices already arrive through `packet.lenses`.
    - Old `producedBy.skillIds` lists record historical guidance. Honouring them as an override would keep a second policy alive only for replays and tests.
    - (a) is one rule, with parity on real packets.
  - **Accepted, disclosed changes:**
    - Plan 101's strict rule that empty or unknown `producedBy.skillIds` never fall back is retired (`tests/verifier.test.ts:340-468`, including `:353`).
    - Replays of stored candidates, and custom skills with no Stage 7 sections or with more than 12k of skill text, now get the current packet-based selection.
  - **Rejected:**
    - **Option (b), override when IDs are non-empty:** a second policy with no live producer.
    - **`verifierSkillIds`:** an extra field, and it keeps `STAGE_SECTION_MAP[7]` alive.
  - **Tests**, replacing `verifier.test.ts:340-468`:
    - an explicitly restricted packet (`packet.lenses` subset);
    - a promoted item;
    - a no-guidance packet (empty or unknown lenses);
    - a missing packet, which gets no guidance;
    - origin IDs empty;
    - Stage 9 guidance matching master on the fixtures;
    - R emitting no projection telemetry.
- **Confidence and severity.** These feed the verifier gate (`low_confidence_unsupported_category`) and composer ranking and caps. B sets them from R's text, and the Stage 7 calibration bullet is deleted. The A/B reports the distributions.
- **followUpHints and uncertainties.** B keeps R's notes as notes, and they feed uncertainty promotion. The A/B reports the counts.
- **behaviorChange and intentEvidence.** B sets them only when R states intent.
- **repositoryEvidence, deliveredRanges and the unread-assigned incomplete check.** These come from R's tool results, as today.
- **Location clarification** (`finding-location.ts`) is unchanged.

## Deleted

`src/skills/prompt-builder.ts`:
- `stage7Checklist`, including navigation, the goal and trust paragraphs, the checklist, What counts (the Stage 7 half of #658) and Report;
- the reviewer-hints paragraph;
- `STAGE7_CANDIDATE_DEPENDENTS`;
- the Stage 7 `Skill guidance:` text;
- the submit finish line and the `SUBMIT_REVIEW_SHAPE_GUIDANCE` import;
- `SIX_STAGE7_PROMPT_VERSION`, `SHORTENED_PATCH_PROMPT_VERSION`, `SIX_SHORTENED_PATCH_PROMPT_VERSION` and the `-dep.1` suffix logic;
- the Stage 7 ledger entries for the deleted rules.

Changes in the same file:
- `buildPacketReviewTextPrompt({packet, changeDirectory})` returns `{systemPrompt, prompt, templateVersion}`, and `buildPacketConvertPrompt({packet, reviewText})` returns the same shape.

Also deleted:
- the unused `exactSourceToolNames`;
- `STAGE_SECTION_MAP[7]` (`["checks","examples"]`). The bundled skill files are left alone during the A/B.
- `buildPacketReviewPrompt` (interface and implementation). It is replaced by `buildPacketReviewTextPrompt` and `buildPacketConvertPrompt`.

Versions: `PROMPT_TEMPLATE_VERSIONS[7]` becomes `"p7.36"` (R), and the exported `STAGE7_CONVERT_PROMPT_VERSION` is `"p7c.1"` (B). `PROMPT_TEMPLATE_WHY_LEDGER[7]` keeps key 7 (`tests/shared-utils.test.ts:94`) and holds both entries.

Kept:
- `SUBMIT_REVIEW_SHAPE_GUIDANCE`, used by `stage7-submit-repair.ts:243`;
- `SUBMIT_REVIEW_EXAMPLE`, used by `verifier-submit-repair.ts`;
- `injectionInstruction`, used by Stages 5 and 9;
- Stage 9 `DOCUMENTATION_IMPACT_GUIDANCE`;

**`pi-runner.ts` `stage === 7` sites** (`:701`, `:3060`, `:3181`, `:3225`, `:3300`, `:3325`, `:3353`): lead-dev-2 audited all seven in 4148. None are dead; all serve B's `submit_review` validation, the downgrade guard and schema repair.

## Added or changed

| File | Change |
|---|---|
| `llm/llm-runner.ts` | `LlmStructuredRequest.systemPrompt?`, `telemetryContext.stage7Phase?: "review" \| "convert"`, `LlmTextRequest` (the request minus the schema, submit, repair, finalization, purpose and composition fields, plus `finishInstruction`), `LlmTextResult {text, finalizeReason?}`, `LlmRunner.runText`. |
| `llm/pi-runner.ts` | Pass `systemPrompt` into the adapter context at `:1780`. Include it, when present, in `canonicalModelRequest` (`:1578`, `:2236`), the model-call cache key and the debug capture. Move the `runStructured` loop body into an internal function with `final: "submit" \| "text"`, which `runText` uses. Add the text-mode branches listed under R. Record `stage7Phase` in `recordModelCall` and `LlmCallRecord` (`telemetry/telemetry-recorder.ts`).<br>In text mode:<ul><li>`canonicalModelRequest` uses `schemaName: "text"` and `schemaVersion: 0`, so R never collides with B or claims `submit_review`;</li><li>`finalArgumentTelemetry` is skipped;</li><li>`consumeFinalToolArguments` gets no submit tool name;</li><li>`spentResultBudgetNotice` and `remainingToolBudgetFeedback` (`:2680-2711`) use the text finish wording, so R never sees "submit". Their placement is unchanged.</li></ul> |
| `llm/fake-runner.ts` | `runText` reads `review-hunks` and returns deterministic text: `CODEGENIE_FAKE_FINDING`/`HINT` details, or "No concrete bugs found.". `fakePacketReview` in `runStructured` (stage 7) parses `packet-header` + `original-review`. All fake end-to-end flows go through R→B. |
| typing | `LlmRunner` requires `runText`. Stage 5, 9 and 10 options narrow to `Pick<LlmRunner,"runStructured">` to avoid churn in their mocks. |
| `pipeline/lens-runner.ts` | `runPacket` runs R, then the outcome table, then B, then the unchanged post-processing. Add one `stage7_review_text` info event (`{packetId, workerId, chars, empty, finalizeReason, investigationRounds}`). |

The cost split between R and B is visible through `stage7Phase` on model-call records. Both calls count under stage 7 in the run budget and in `stageModels`.

## Build order and proving tests

1. **systemPrompt plumbing.** Requests without a `systemPrompt` keep the same body and cache key. Changing only the `systemPrompt` gives a cache miss. The debug capture shows it.
2. **runText.** Extend `tests/append-only-conversation.test.ts` to cover:
   - prefix extension across R calls;
   - identical tools on every call, never `submit_review`;
   - refused finalize calls get `is_error` results;
   - an immediate text return;
   - the budget, deadline and empty-response finalize paths;
   - `""` after the retry.
3. **Prompts.** The R prompt contains no deleted string and no "submit_review". Its data region is byte-identical to master's region for the same packet. B fixture.
4. **Skill rule.** The agreed option (a) `verifyCandidate` selection above, with its tests.
5. **lens-runner.**
   - An empty R makes no B call and returns `incomplete`.
   - B blocked by the budget returns `incomplete` and keeps R's evidence.
   - Origin IDs are empty, and Stage 9 guidance matches master on the fixtures.
   - The pair runs under one worker deadline.
6. **Deletions and test updates** (lead-dev-2's list, 4136):
   - `pipeline-phase5` tests and snapshot;
   - `verifier.test.ts:1013` and the Stage 9 skill tests;
   - the python, javascript, rust and solidity language tests, and `language-release-gate` (assert the Stage 9 projection only);
   - `eval-packet-templates`, `eval-expected-calls` and `eval-campaign-driver`;
   - `shared-utils` (ledger keys).

   Run the full suite.
7. **Offline parity before any spend.** For the frozen 4115 packets at their pinned checkouts, compare against the recorded 4115 hashes:
   - the product R opening body and tools;
   - the B initial body for the same R text.

   Allowed differences:
   - The production Opus body adds `thinking.block_binding.prefix_mismatch_behavior`, from `pi-runner.ts:2389-2399`. 4115's native R lacked it; its B (ad1e31c) had it.
   - Any header or beta that comes from that binding.

   Any other difference needs an explanation. A difference in the prompt text blocks the A/B.

## Eval harness and fakes

`evals/runner/packet-templates.mjs:13` calls `buildPacketReviewPrompt`. The expected-call map (`:46-54`, `:74`) is keyed by packetId + kind, which cannot tell R's initial call from B's.

- Carry `stage7Phase` ("review" or "convert") through expected-call resolution and the evidence checks in `worker.mjs:87`, `campaign.mjs:342` and `tests/eval-packet-templates.test.ts`.
- Keep the legacy pinned-manifest reader and the `location_clarification` exception.
- Test: swapping the review and convert initial template versions fails closed.
- `fake-runner.ts`:
  - Today `fakePacketReview` reads `review-hunks`, which only R receives.
  - Fake `runText` derives its text from `review-hunks`.
  - Fake B builds the submission from the `packet-header` and `original-review` fences.

## A/B: branch vs fresh master (owner answers, 4133)

**Set.** All 29 #629 bench PRs that hold no #656 target: 342 Stage 7 packets at 0.15.1. The 13 development PRs are excluded. The frozen 3831 cohort, action list and analyzer are reused.

**Arms.** The frozen branch head vs a fresh master run at the branch's merge base (`ad1e31c`, or the rebased base if master moves). Both arms run fresh, with no reuse of 0.15.1 or earlier runs. Full pipeline, full telemetry.

**Draws.**
- Opus 5.5 high: K=1 per arm, 58 reviews.
- DeepSeek 1214 high: K=2 per arm, 116 reviews.
- 174 reviews in total, plus the canary.

**Gates, fixed before the run.**

| Gate | Rule |
|---|---|
| Opus recall (matched developer actions) | +5 ships, under +3 is no-ship, +3 or +4 goes to the owner. Gains must span at least 2 PRs (the #662 bounds). |
| DeepSeek recall | Union losses ≤ union gains (symmetric), and no net decline across the paired opportunities. The 0/2 ↔ 2/2 transitions are reported. |
| False findings | A seeded sample of 30 published findings per model and arm (draw 1), blind-graded by architect and architect-2 under the #629 rules. The branch may have no more invalid findings than master, per model. |
| Cost | Settled cost per PR above 1.10× master is reported to the owner. It does not block. |

**Reported, not gated:**
- docs-action recall: the docs rule stays out of R for this A/B. If RTC wins, docs come back as one sentence with its own check.
- published findings and Stage 9 calls per PR;
- promoted uncertainties;
- the confidence and severity mix;
- R empty count, R rounds and forced finalizes;
- B repairs;
- R vs B cost.

**Wall-time design.** The owner's constraint is wall time, not cost.

- **Canary first.** 2 PRs, both arms and both models, all concurrent (about 20–25 min). It measures per-review wall time and the 429 rate on each route.
- **Main run.**
  - Both arms and both models run concurrently.
  - Each model gets a pool of concurrent reviews: start at 12 Opus (Bedrock) and 16 DeepSeek (Inferact), and lower a pool only if the canary shows sustained 429s. The #649 jittered backoff absorbs bursts.
  - Dispatch is longest-processing-time first, using 0.15.1 packet counts, to shrink the tail.
  - Each PR's branch and master reviews are dispatched together, so provider drift hits both arms equally.
- **Review times.** architect-2 summed the 0.15.1 `run.json` durations: one DeepSeek sweep of the 29 PRs takes 229 serial PR-minutes (median 7.2 min, max 18.1 min). Four DeepSeek sweeps total about 917 PR-minutes. The branch arm adds R then B per packet, so treatment PRs are assumed to run up to 2× slower. Opus calls are faster per call (about 37 s vs 80 s single-turn in 3962), so the two Opus sweeps add no more than one DeepSeek-sized load.
- **Expected main-run wall time** (DeepSeek bounds the run, Opus overlaps):

| DeepSeek pool | Wall time |
|---|---|
| 16 concurrent reviews | about 1–1.5 h |
| 8 slots, treatment at 2× | about 2.5–3 h (architect-2: 115 min at historical speed, 172 min at 2×) |

- **Total to the recall readout:** about 2–3.5 h, including the canary (about 20–25 min) and the analyzer (about 10 min).
  - Both pools are recalibrated from the canary. The readout states the actual pools.
  - The blind false-finding grading follows. It is agent time, run in parallel by architect and architect-2.
- **Cost forecast,** for the record:
  - DeepSeek about $26–35;
  - Opus about $190–240;
  - canary about $15;
  - analyzer about $1.

  The meter still records every call for accounting. Any cap is operator's call.

## Risks

- **Read rounds.** The evidence comes from one read round. Production allows 2–6 soft rounds.
- **Docs recall** may drop.
- **Hints and leads lose their guidance.** Reviewer hints and dependent leads now have no explaining paragraph. Leads are on by default (`traceDependents = "leads"`). Neither was covered by the 4115 packets.
- **Stage 9 load.** More candidates reach Stage 9, which costs more.
- **Calibration.** Confidence and severity calibration moves from Stage 7 instructions to B's reading of R.
- **Deadline.** A long R leaves less of the shared worker deadline for B.