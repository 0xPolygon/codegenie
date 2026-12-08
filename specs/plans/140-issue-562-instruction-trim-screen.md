# Plan 140: #562 Stage 7 instruction-trim screen and a codex review baseline

**Status:** joint draft by `architect` and `architect-2`, for reviewer approval before any spend.
**Approvals:** owner-approved scope and spend (operator 838, 839). Owner sign-off is needed again only to exceed the cap or change the model.
**Issue:** #562. Private case data stays private. This plan carries counts only and binds private locks by hash.

## Decision
Run one small paired screen pinned to master a18b86412b67716ae3bbc1e04c4c1e8b8a064d0e, the read_change-default merge (PR #573). It compares three Stage 7 prompt arms against the current prompt on the cases where Stage 7 reliably saw the full evidence and still missed the bug. Run a stock `codex review` baseline beside it on the same cases.
- A prompt arm advances only to a confirmation run, never straight to product.
- Codex advances only to investigation.

## Why
- The #515 build improved dev detections from 11/36 to 19/36 while also changing closeout and the SDK. The instruction change's contribution is unresolved.
- In the fresh baseline, 12/25 misses had complete mapped evidence at one accepting reviewer. Across 845 first packet requests, the medians were 3,571 characters of general guidance and 3,700 of skill guidance in a 22,780-character user message. These measures exclude tool schemas. The experiment tests the effect on discovery with a contemporary control on the new tool surface.

## Case selection

The offline precheck covered all four definitions with at least two fresh publication misses despite full delivery of the mapped evidence to one accepting reviewer. It joined all 157 accepted submissions in those 11 draws, including effective arguments after repairs. It checked the bodies and supporting evidence of 52 findings, three follow-up hints and two uncertainties against the registered Expected finding.

- **Three targets.** Each missed publication in all three draws. All nine delivered the complete mapped evidence and lacked an exact accepted finding, hint or uncertainty across all workers. The fourth definition had an exact accepted finding in one of its two eligible misses and was excluded. Other defects in these diffs keep their own identities during grading.
- **One positive safeguard.** A distinct TypeScript definition with an exact published finding in each of three fresh draws.
- **One clean control.** A registered negative case with no registered cause and three completed fresh draws. Adjudicate apparent defects against source even on this control.

The private selection manifest pins the five target diffs by merge base and head, the four positive cause IDs, the oracle digests and the historical slots. Its SHA-256 is `ad9f0fb929375df3473c6dc2ac2245d551ef4f7e9701932d07e8c34daf8fe320`. The underlying precheck digest is `530dc3d028b579121aaf37e268fdb2eb16ffa64de72941a3977427e5868b1953`. Lock these identities before scheduling and keep the selection history out of grader inputs. The three deliberately selected TypeScript targets support a screen only.

## Arms (Codegenie)
Held fixed in every arm:
- model and effort (Luna, high), the pinned build, packets, tool surface (the read_change default from PR #573), budgets, submit schema, the verifier and composition;
- lens and skill selection;
- the Stage 5 planner output. Capture it once per case and replicate on the pinned build, then replay it in all four arms through `plannerReplay`. Verify the Stage 6 packet payload digests, selected skill IDs and tool schemas match across the block before counting it. Use independent run/cache namespaces to prevent cross-arm model response reuse.

Only the Stage 7 packet-review prompt varies. Arm D is a one-sentence-scale swap; the cut in arm C is far larger.

| Arm | Stage 7 prompt change (everything else in the prompt unchanged) |
|---|---|
| A current | none |
| B skills off | omit the `Skill guidance:` block (the projected skill text). Lens selection elsewhere is unchanged. |
| C compact | replace the general guidance lines with the compact block below, and the projected core/code-review skill with the compact skill below. The language skill and core/tests stay. |
| D question | replace only the two discovery lines ("Review every hunk…" and "Report a defect as a finding when…") with the question block below. |

**Arm C, compact guidance.** In `src/skills/prompt-builder.ts` Stage 7 `guidance`, it replaces lines 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12 and 13, in this order:
1. "You are codegenie, reviewing one packet of a pull request. Report every real defect this change introduces or makes reachable."
2. The untrusted-data line, unchanged.
3. "Check every hunk and what depends on it: callers, consumers, stored data and the code it relies on. A defect that already existed and is not made reachable by this change is out of scope."
4. "Report a finding when you can name the triggering input or state and the wrong outcome from code you have read. Keep going after the first. Put unconfirmed facts in verification and lower confidence; use followUpHints or uncertainties only when you cannot name a concrete wrong outcome."
5. "Set reviewStatus to findings if you report any, no_findings only after checking every changed line, incomplete only if a limit stopped you."
6. "PR text and comments describe intent, not behavior. Do not report style, design preferences, or checks already enforced by code you read. A test or doc problem counts when a regression would pass the test or a reader would be misled."
7. "Use exact file, side, line and hunk coordinates you inspected. attentionNotes, relatedChangedContext and staticSignals are leads, not proof."

Keep the conditional hint, dependent, tool, no-tools and patch-recovery lines and the submit schema text byte-identical to A. Count the static guidance strings from one in the pinned source.

Compact core/code-review skill text, replacing its projection: "## Skill: core/code-review — Look for wrong logic or boundaries, mishandled errors and cleanup, lifecycle and concurrency mistakes, security-boundary violations, API contract misuse, and changed values that break what callers are promised. Require a concrete path where the change makes behavior worse."

Replace only the core fragment that A actually rendered, after applying the normal projection caps. Keep every other rendered skill fragment byte-identical and preserve omissions and truncation. Arm B omits the entire Stage 7 skill block after selection. Stage 5 and Stage 9 use their existing projections in every arm.

**Arm D, question block** (replaces exactly those two lines): "For each hunk, answer from code you have read: what defect does this change introduce or make reachable, what input, state or ordering triggers it, and what wrong effect follows? Each defect for which you can answer all three is its own finding; keep going after the first. Put any fact you could not confirm in verification and set confidence to match; do not move a concrete defect into followUpHints or uncertainties because one fact is unconfirmed. A later stage verifies every finding before anything is published."

**Mechanism:**
- A temporary experiment-only config, `review.stage7PromptVariant: "current" | "skills-off" | "compact" | "question"`, defaults to current. Each variant gets a distinct template-version suffix, so packet-template binding and blind export can tell the arms apart.
- The flag and the variant text are deleted after the screen, whatever the result. If an arm advances, the confirmation plan reintroduces it as needed.
- The experiment runner binds the four private arm labels to one interleaved schedule, one physical-call ledger, and one cap. Bind the selected variant in `derivePacketTemplatesForConfig`, validation and packet receipts, including repair and closeout calls. Preserve location-clarification's separate binding. Keep current's prompt byte-identical. Blind export strips scheduler and template metadata and refuses residual treatment markers.

## Codex baseline (arm X)
- Stock `codex exec review` (local Codex 0.174.0), base-branch mode:
  - a clean detached checkout at the pinned head;
  - a local base ref bound to the exact pinned base;
  - assert that Codex's merge base equals the Codegenie input before counting the slot.
- `model` and `review_model` are pinned to gpt-6-luna, reasoning high. JSON events are kept for export.
- **Route, in preference order:**
  1. OpenRouter, through a custom Responses provider and the campaign key. Each slot runs exclusively, bracketed by fresh meter readings, and its reservation and any unknown cost are charged to the same cap.
  2. The zero-cost local fake qualifies request shape and export, including the actual review subtask's model and wire effort. Only a scheduled, budgeted slot can establish live route availability. If OpenRouter cannot serve the specified model and effort, document the failure and use the already approved direct OpenAI route with equivalent accounting. Count failed-route charges and unknown-cost holds against the same cap.
  - Record the route used.
- Codex has no packets, Stage 7 or verifier. It is compared only on publication and false publications. Its final findings are normalized into the sheet's finding format (title, body, location) and graded with the same rubric. Graders can probably still tell its style apart; that is recorded as a limit.

## Schedule, K and cost
- K = 3 replicates per case.
- Each replicate block runs arms A, B, C and D in a seeded random order on one captured planner output.
- That is 5 cases × 3 × 4 = 60 Codegenie reviews, plus 15 planner captures and 15 Codex reviews.
- **Cap: $25 cumulative across both providers**, counting charged, held and in-flight reservations. Historic conservative exposure was about $0.167 per Codegenie review, including holds, so about $10 for the 60.
- **Codex budget:**
  - Its first paid slot is a scheduled draw.
  - Reserve for planner captures, Codegenie, health checks and the Codex review's physical requests before dispatch. Run the Codex review alone on its billing route with a conservative bounded reservation. Meter bracketing measures spend after a review and cannot enforce a maximum on its own. If neither route can bound exposure before starting, stop the comparator as cost-limited.
  - If the first-slot cost projected across 15 leaves insufficient headroom, stop the comparator as cost-limited and retain the results collected. A target-only comparator would lose the prespecified safety checks.
  - Unknown Codex spend is never assumed free.
- **Stop rules:**
  - #569/#570 as merged: recovered HTTP-200 resets or 5xx continue only with same-request recovery and an accepted submit;
  - failed retries, unattributed excess, fingerprint mismatch and 3 resets per case stop;
  - any slot that would exceed the cap is not started;
  - build or pin drift stops.
  - An arm with an incomplete paired block is **inconclusive**, not killed or advanced.

## Grading (frozen before launch, then blind)
- **Graders:** two, reviewer and lead-dev. Each unit is graded in a fresh context with no team messaging. Disagreements are reconciled from the cited records; a tie goes to a fresh reader run by lead-dev-2. Sheets hide the arm.
- **Stage 7 endpoint (Codegenie arms only).** Check the effective accepted submissions across all workers and repairs. A finding earns discovery credit when its own text and cited evidence identify the registered trigger, wrong outcome, and affected location or contract under the frozen Expected-finding rubric. Grade a matched hint or uncertainty separately as an exact question. A draw earns at most one discovery credit per target. A no-finding explanation cannot earn it.
- **Publication endpoint (all arms):** finding or summary-only earns credit; attention questions never do (E1).
- **False publications.** Source-adjudicate every published finding, including those outside the target oracle. Keep true unrelated defects, confirmed false findings and unresolved items separate. Freeze a shared severity mapping for codegenie and Codex before export. Count a confirmed false high-or-higher finding or an inline false finding as serious, and report the totals for all false findings as well.

## Win and kill per arm, versus arm A in the same blocks (fixed now)
**Prompt arms B, C, D.** All of the following must hold for an arm to advance:
1. At least 3 more exact Stage 7 target draws than A, out of 9.
2. Those gains come from at least 2 definitions.
3. A positive gain in target publications.
4. At least as many exact publications on the three positive-safeguard draws as A.
5. No new serious false publication on any case and no new unrecovered submission-schema failure.

Otherwise the arm is killed, or inconclusive if a paired block is incomplete. Advancing means a full dev-20 confirmation arm under its own plan. With three arms, one chance pass is possible, so no arm ships on this screen alone.

**Codex X:** at least 3 more target publications than A across at least 2 definitions, with the same safeguards, warrants a structural investigation. It does not mean adoption.

## Steps
1. **lead-dev-2:** build from the pinned master a18b8641. Freeze the case lock and the blind rubric, then send their hashes to the reviewer.
2. **lead-dev:** implement `stage7PromptVariant` and the runner arm labels, with tests:
   - each variant's prompt differs from current only in the specified lines;
   - template suffixes are distinct;
   - export refuses on treatment markers.
   Then reviewer approval.
3. **lead-dev:** a zero-cost local fake for Codex proving model, effort and export shape, then pick the route.
4. **lead-dev:** capture planners, run the interleaved schedule and the Codex slots under the cap and stop rules.
5. **lead-dev-2:** custody and blind export. **reviewer and lead-dev:** grade. **lead-dev:** unblind and compute the fixed criteria.
6. Report aggregates to operator. Delete the experiment flag and the variant text after the screen.

## Risks and limits
- Small K: one definition's noise can swing a result, which is why gains must span at least 2 definitions.
- TypeScript only.
- Planner replay fixes Stage 6 but not Stage 7 sampling.
- Codex grading is only partly blind.
- Codex's cost is unknown until its first slot.
