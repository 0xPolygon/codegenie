# Plan 141: #562 Stage 7 context ladder

**Status:** joint plan by `architect` and `architect-2`, for reviewer approval before any spend.
**Approvals:**
- The owner approved the experiment and a hard **$10** cap including holds (operator 1121). Anything over $10 goes back to the owner.
- operator approved rung C (90 sessions in place of 75), target T3 in place of the third Plan 140 target, and the packet-cap exception below (operator 1128).
- No spend before reviewer approves the render proof.
**Issue:** #562. Private case data stays private. This plan carries counts only and binds private locks by hash.

## Decision
Replay only the Stage 7 reviewer, one frozen packet per target, under a small set of fixed changes to the packet and prompt. The question is which change, if any, makes Luna high submit the exact registered bug on targets it misses every time. The owner's hypothesis is that the reviewer sees the changed code but lacks the context from other source files that shows it is a bug. Each comparison is descriptive and maps to a product lever. Nothing ships from this screen.

## Why
- In Plan 140, no prompt arm met its advancement rule on its three stable targets (the best, arm D, had 1/9 exact target credit on one definition). Stock Codex on the same model was 0/9 on target publications.
- The ranking gate showed that a simple deterministic selector can't find the deciding rows in other files (0/10 fresh, 0/12 stored).
- Still open: if the deciding source is placed in front of the reviewer, does it recognise the bug?

**Prior work.** The #480 Step 1 hint ladder did run (2026-11-26): baseline 0/27, lean 1/27, class hint 0/27, location hint 2/27 on 9 stable misses. It only varied the prompt.
- **New here:** rewriting the packet itself (focus), preloading source from the frozen evidence map (context), and a neutral question in place of a location hint.
- **Reused from #480:** the out-of-tree replay pattern (hook runLensPackets, select one packet, transform it, record the rendered-prompt SHA), per-variant render proofs, one ledger and cap, and one-item-per-context grading.

## Targets
**Three targets, all with deciding evidence in other files.** They are locked privately (Step 0 seals `6147ab05…` and `7d8472b8…`).

| target | source | mapped rows (local / off-file) | rows in the initial packet |
|---|---|---|---|
| T1 | Plan 140 target, A1 archived packet | 23 / 28 | 23 |
| T2 | Plan 140 target, A1 archived packet | 62 / 21 | 36 (6 off-file) |
| T3 | fresh-run repeat miss (0 findings, hints or uncertainties across 9 accepted submissions in 3 draws), archived fresh Stage 6 packet | 27 / 53 on 4 other files | 14 (0 off-file) |

**The two Plan 140 targets.** They qualified through a precheck showing full mapped delivery to some accepting worker. That doesn't prove each Plan 140 worker retrieved the evidence.

**T3.** Its deciding rows failed to reach one accepting worker in every fresh draw: 38–60 head rows were missing. It is the direct test of the owner's hypothesis.
- It replaces the third Plan 140 target, whose evidence is all in the same file and whose whole function was already in the packet.
- That target is the fallback, but only for a technical qualification failure of T3, never for model performance.

**T3 packet source.** T3's packet is injected directly on the pinned build, with no new planner call.
- Between the fresh build a488b39 and the pin, `src` changed only in tool-definitions, lens-runner and verifier. Stage 6 and the prompt builder are identical.
- The render check requires message parity with the archived prompt and attests the intentional read_change tool-schema delta separately.

## Held fixed
- Build a18b86412b67716ae3bbc1e04c4c1e8b8a064d0e (the Plan 140 pin), Luna high, the current default tools including read_change, original tool budgets, model-input limit and submit schema.
- One Stage 7 session per unit; Stages 9 and 10 do not run.
- K = 5 independent sessions per rung per target.
- Default tools stay on in every rung. What reached the reviewer before each submit is logged.

## Rungs
L0, C, L1 and L2 form a 2×2 (context × focus). C and L1 are siblings, not steps in a sequence.

| rung | packet / prompt |
|---|---|
| L0 | archived packet, unchanged (render digest matches the archive). This is a new single-worker control, not end-to-end recall. |
| C | L0 plus the evidence block |
| L1 | focus: the target hunk only (a long hunk is sliced to the enclosing function, keeping its original coordinates and hunk ID), plus the whole enclosing function. Where mapped local rows sit outside the function, they are added as declared local prerequisites. Other hunks and the hint fields (attentionNotes, relatedChangedContext, candidateDependents) are removed. This bundles several changes, and that is declared. |
| L2 | L1 plus the same evidence block |
| L3 | L2 plus one locked neutral question about the behaviour at the spot. It names no defect, outcome or class. |
| L4 | L3 plus the bug class line. It leaks on purpose and is diagnostic only. |

**Evidence block.**
- The same raw off-file ranges from the frozen evidence map in C and L2, including rows L0 already carries.
- Numbered whole rows with path, side and line, in the packet-context format, under one fixed heading. No oracle commentary.
- Local deficits are documented for each rung.

**Packet-context cap.** Focused packets may exceed the product's 8,000-character packet-context cap. This is an approved diagnostic exception for this experiment only (operator 1128): one target's function alone is about 21k numbered characters.

**Render proof (free, before any spend), for each target and rung.** It is split so that graders never see cue strings.
- **Raw proof, to the ungraded checker only** (`architect`, who holds the cues and does not grade): the raw rendered prompts and diffs, including the L3/L4 cue strings. The checker attests the declared per-rung changes and the leakage check.
- **Structural proof, to reviewer** (a later grader), bound by hash. For each rung it holds the rendered-prompt hash, the sections added or removed, byte counts, and the cue-slot hashes, plus the checker's attestation. No cue strings.
- Reviewer approves on the structural proof. That approval is the pre-spend gate.

Each proof covers:
- the complete rendered-prompt SHA and coordinates;
- a diff against L0 that shows only the declared change;
- no residual full-file text through fileContext, hunks[].lines, packetSymbols, the change directory or other duplicated fields;
- null transitions are flagged.

## Readout (descriptive, fixed now)
- **Exact credit per session:** an accepted finding whose own text names the registered trigger, wrong outcome and location. Matched hints and uncertainties are counted separately and never as credit.
- **Contrasts (treatment − comparator):**
  - context: C − L0 and L2 − L1;
  - focus: L1 − L0 and L2 − C;
  - attention: L3 − L2;
  - ceiling: L4 − L3, diagnostic only.
- **Strong flag for a contrast.** The flag is directional, and all three must hold:
  - the treatment rung is ≥3/5;
  - the treatment is ≥2 above its named comparator;
  - L0 ≤1/5 for that target.
- **Reverse differences.** Any contrast where the comparator scores above the treatment is reported separately as a reverse difference. It never flags the treatment.
- **Mapping:**
  - a context flag on C points to retrieval;
  - a context flag confined to L2 is a possible interaction with focus, not proof that context works only with focus;
  - a focus flag points to focused passes;
  - an attention flag points to question generation;
  - a flag only at L4 means recognised when the class is named.
- **No flag is reported as "no strong contrast"**, not as "not recognised". Counts of 1/5, 2/5, or equally high detection across arms all give no flag even when the reviewer did recognise the bug. Only an actual 0/5 at L4 supports "not observed at the hinted ceiling".
- **Not a verdict:**
  - 0/5 has a one-sided 95% upper bound of about 45%.
  - Every count is reported, with hint and uncertainty counts and any non-monotonic pattern.
  - No pooling to rescue a configuration. No product choice follows from one flag.
  - A context flag reopens retrieval design only through a model-directed lookup under its own plan, because the ranking gate failed.
- **Incomplete arms:** failed or never-started sessions earn no credit and are counted. An arm with fewer than 5 completed sessions is n/k and can't flag. A contrast whose reference arm is incomplete is inconclusive.

## Grading
- Blind, two graders (reviewer and lead-dev), one item per fresh isolated context. The question is whether this session submitted this exact bug: yes or no.
- **Sheets:** submissions are kept verbatim. Experiment headers and annotations are excluded from sheet metadata and rungs are hidden. Any unblinding from voluntary echoes is documented.
- **Freezing:** the rubric and the case and asset hashes are frozen before launch. The map stays sealed until both grade locks are in.
- **Disagreements:** the custodian reconciles from the locked grades, with a fresh isolated tie-break reader.
- **Cue strings:** the actual L3 questions and L4 class lines stay in an ungraded private lock, apart from the grade key. Reviewer receives only their hashes and the redacted render proof, since reviewer later grades. `architect`, who does not grade, reviews the strings for leakage.

## Cost and stop rules
- 3 targets × 6 rungs × 5 = **90 sessions**, against the 75 in the brief. The extra 15 are rung C.
- Measured per-session cost of the archived selected workers (target means): $0.0137, $0.0069 and $0.0052. That projects to **$0.77** for the 90. Planning estimate $1–3.
- **Hard cap $10** (the owner's), counting charged, held and in-flight reservations.
- No spend before reviewer approves the render proof.
- **Stop rules:**
  - stop only for real risk: #569/#570 as merged, the cap, or pin drift;
  - a per-slot local failure skips that slot and is reported, not a stop for the run.

## Steps
1. **architect-2, checked by architect:** lock the targets, packet artifacts, evidence blocks, local prerequisites, L3 questions and L4 class lines. Send the hashes to reviewer.
2. **lead-dev-2:** freeze the rubric and grade key. Own custody, the OpenRouter key reservation, the ledger and cap, and the blind export.
3. **lead-dev:** build the experiment-only replay kit in a worktree (no src changes; nothing merges), with:
   - synthetic tests;
   - the free render proof for all 18 target-rungs, including the T3 parity and tool-schema attestation.
   The raw proof goes to the ungraded checker for attestation. The structural proof goes to reviewer for approval.
4. **lead-dev:** run the 90 sessions, interleaved per target, under one ledger.
5. **reviewer and lead-dev:** grade blind. **Custodian:** reconcile. **lead-dev:** unblind and score. Aggregates go to operator.
6. Delete the kit and worktree after the readout.

## Risks and limits
- K=5 per arm is small, so results are descriptive.
- TypeScript only, three targets.
- The evidence block is selected from the oracle map, so it shows sufficiency and salience, not that a product can find those rows.
- L1 bundles focus with removing hint fields.
