# Plan 157: One cross-file pass per PR, for changes in different files that disagree (conditional)

Status: DRAFT r7, for three-author co-sign.
- r3 adds the draw-1 futility stop (operator 4927).
- r4 applies architect-2 4931/4932.
- r5 applies reviewer 4936 (Stage 10 input).
- r6 adds operator 4937/4939's publication condition to gate 5, with architect-2 4940's composition and grading pins and repricing.
- r7 composes the control arm on draw 1 only (operator 4942).
- r2 decouples arm P from Plan 155 and from the S-first order (operator 4859/4863/4866).
- Arm S stays on the retry ledger, untested.

Approval: architect, architect-2 and lead-dev-2 sign the same hash, reviewer has no open finding, and operator checks it (operator 4629).

Budget: any single request under $400, including holds, repeats and expansions, is pre-approved. A request that would reach $400 stops and asks the owner through operator.

Authors: architect (lead), architect-2, lead-dev-2.

Base: master after Plan 154 and Plan 159 have each shipped or closed. Re-pin at E0.

Tracker: #679 under #673.

Evidence:
- operator 4859, 4863 and 4866; architect-2 4860 and 4864; lead-dev-2 4865;
- the $0 setup and tool audit (operator 4562), reviewer 4573 and 4555, architect-2 4575 and 4577, lead-dev 4576;
- #671 E1 and E2, Plan 151, the 4256/4284 synthesis, operator 4620;
- the harness research report (private pointer: `.architect-live/research-harnesses/report.md`, researcher 4847).

Only aggregates appear here. "The private 8-PR set" is the external set used in Plans 150–152.

## Decision

Arm P runs only if a $0 eligibility check finds a real opportunity (below). If it does, build one extra review unit per PR that has changes in at least two files. The unit asks one question only: where do changes in different files disagree with each other?

**The opening.** It carries the PR's changed hunks themselves:
- numbered, as `read_change` renders them;
- within `read_change`'s existing source bound;
- with every hunk that did not fit listed by id, reachable with `read_change`.

Per-hunk packets, their prompts and their R passes stay byte-identical to the base.

The unit adds no flag and no new constant. It does not use Plan 155's index rows, and it does not ask about unchanged callers.

### What r2 changes from r1

- **Order.** Arm S, the E1 sentence in every packet, is no longer run first. It stays on the retry ledger as R2, untested (all three authors, operator 4863).
  - Reason: S adds a question to every per-hunk R pass. Per-hunk R is sensitive to added framing: in E1, Opus unsupported went 13 → 22; in Plan 152, a confounded bundle, unsupported rose on both models.
  - P leaves every packet prompt unchanged.
- **No dependency on Plan 155 or Plan 152 A3.**
  - Plan 152 failed, and A3's manifest never merged. P uses master's `read_change` directory.
  - Plan 155 has not passed its E0. P has no index rows.
  - P runs after Plan 154, on the tool roster 154 selects (lead-dev-2 4865).
- **Trigger.** Plan 155's readout trigger is replaced by the $0 eligibility check below, run on existing controls (architect-2 4860/4864).

### The two design points r2 settles (operator 4866)

**1. Hunk bodies in the opening, not a manifest plus tools.**

lead-dev-2 4865 proposed a manifest-only opening, with the unit reading hunks through tools. r2 puts the numbered changed hunks in the opening. The evidence:
- **What P tests is recognition.** P tests whether a dedicated pass recognizes a disagreement when both sides are in view. The audit found every cross-file witness reachable with tools (15/15), yet Opus actually read the surfaced other file in only 4 of 8 sampled cases (DeepSeek 8/8). 4256 also recorded 4/15 and 5/17 misses missing the decisive source or convention.

  A manifest-only opening would therefore test whether the model searches from a directory, which is retrieval. That is the step our evidence says already works for reachability but not for reading.
- **Outside evidence points the same way, weakly.** The research report records that, in a top harness, 12 of 14 cross-file misses already had both files present, and that this finding led the harness to adopt a focused per-question lens. The report neither shows those misses under that lens nor attributes gains to it.
- **The opening has a hard bound that includes its omission list.** See Stage 6. It uses `read_change`'s existing source bound, `MAX_SOURCE_CHARS` (15,000, `read-change.ts:15`), and directory bound, `MAX_DIRECTORY_CHARS` (`:13`).
  - Hunks that do not fit whole are named, or counted, inside the bound. This is P's own explicit omission. It is separate from the omission-notice follow-up after Plan 154 (operator 4903).
  - The eligibility check measures whether both decisive sites fit together in this opening. If they do not, P is not run on that evidence.
- **lead-dev-2's concern about tool friction is kept.** The unit keeps the same read tools as R, from the 154-selected roster, for overflow and for reading unchanged code a hunk names.

**2. Changes in different files only: no one-file PRs, no unchanged-caller question.**

lead-dev-2 4865 proposed emitting the unit for one-file PRs too, to catch changes that break unchanged callers. r2 keeps P to changes that disagree across two or more changed files. Unchanged-consumer work stays behind Plan 155's E0. The evidence:
- **Finding unchanged consumers is a lookup problem with a measured failure mode.** In #514, Stage 6 caller leads put 45 of 75 unique cross-file caller sites at the wrong place, and no publication was attributable to a caller lead across 316 attachments.
  - The Stage 6 ambiguity-skip ablation and the #612 mirrored-module control show the same homonym failure.
  - Plan 155 exists to make that lookup reliable, and it has its own E0 bar.
  - Asking P about unchanged callers without it repeats #514's conditions.
- **Two questions in one unit muddy the readout.** One unit asking two questions would leave a P result unable to say which question carried it. One question per unit is also the research report's lesson.
- **The eligibility check splits the guard mechanisms into changed/changed and changed/unchanged before any hit count is seen.** If the opportunity is mostly changed/unchanged, the check says so, and the evidence goes to Plan 155.
- **lead-dev-2's point stays recorded.** If Plan 155 passes E0 and ships, adding index rows and the unchanged-caller question to P is a separate amendment with its own screen.

### Why cross-file checking at all

Cross-file checking is required (owner input 2, operator 4572/4604). Hunk-only review is not enough. The condition decides only whether this experiment has a measurable target now.

## Prior work and assumptions

Each result is tagged [harness · model · set]. "pre-RTC" means the submit tool was in R, which Plan 150 showed suppresses reporting. A pre-RTC failure is weak evidence against a retry, not a closure (operator 4620).

### What was tried before, and what happened

| Prior work | Result | Why it worked or failed |
|---|---|---|
| #248 adaptive second Stage 7 pass [pre-RTC · Luna · dev set, 80 slots] | +3 net (12 → 15 of 36), but **0** gains came from the second pass. All B-only publications were first-pass candidates. The feature was deleted. | The gains were draw noise in candidates that already existed; a redrawn same-lens pass added nothing. **Used here:** a P gain counts only if the Stage 9 candidate that supports it came from the cross-file unit. |
| Plan 84 Stage 7 ensemble for deep packets [pre-RTC · wave-era models · eval runs 32–53] | Pass-2-only rescues in some runs; others went [0,0] on an escalated packet. It needed a per-run packet cap after a budget breach. | Correctly aimed redundancy stayed probabilistic, and per-packet multiplication drove cost. |
| Plan 141 context ladder and 141b/d [pre-RTC submit · Luna high, then DeepSeek 1017 · 3 frozen packets, K=5] | Cross-file evidence (C) gave 1/5, 0/5 and 0/5 on Luna: no strong contrast. Focus and the neutral question likewise. A stacked one-line class cue flipped 2 of 3. A class line alone in the normal packet did not (141b). | Recognition behaved like an attention and framing limit. The readout pointed to focused per-class passes; P is one, never tested. |
| Opus gap 2938 [pre-RTC 0.13.1 · Opus · private set] | 5 of 29 CC-only misses were behavioral and cross-file. A whole-PR lens was proposed as a gamble and never run. | Untested. |
| 4256/4284 synthesis and lead-dev's $0 checks (`4d78b24d`) [master and RTC H1 · both models · private set and #629] | One whole-change packet was deferred: it delivered 0/9 source-absent rows, and the #629 misses were already delivered. | Never run. Closed by inference, so it stays on the retry ledger (operator 4620). |
| Plan 151 / G1 [RTC p7.36 vs p7.37 · both models · private set] | Unscoped whole-PR review in every packet (p7.36) sent 362/539 DeepSeek and 65/327 Opus candidates to other files. Stage 9 calls rose 888 → 2,770 and 295 → 1,069. Scoping (p7.37) fixed the load, but kept only 2/6 Opus and 7/11 DeepSeek cross-file-only mechanisms. | Whole-PR scope per packet found cross-file bugs but overloaded Stage 9. Per-hunk scope loses them. P is p7.36's successor, with one unit per PR. |
| #671 E1 [RTC p7.37 vs p7.39 · both models · private set] | FAIL on both models. Opus unsupported 13 → 22; other-file findings 1 → 13 (Opus) and 1 → 31 (DeepSeek); DeepSeek duplicates 12 → 45; the important caller bug was not reliably recovered. | Confounded: sentence, compact list and clipped prompt changed together, with no caller rows. The joint FP note (`3fac1d23`) attributed 4/14 Opus and 2/13 DeepSeek C-only FPs to cross-file speculation. S, now on the ledger as R2, would retest the sentence alone. |
| #671 E2 [RTC p7.37 vs p7.40 · both models · private set N] | FAIL on both models: DeepSeek 6 confirmed regressions, 18 unstable. | Pooling hunks diluted DeepSeek's attention. E2 tested same-file grouping only; multi-file packets were closed before testing. |
| Reachability audit (reviewer 4573, architect-2 4575/4577) and reviewer 4555 [RTC p7.37 · both models · G1] | 15/15 cross-file witnesses were reachable with tools. Actually read is separate: Opus read the surfaced other file in 4/8 sampled cases, DeepSeek 8/8. 4256 recorded 4/15 and 5/17 missing decisive source or convention. Opus did not raise the important caller issue even though tools could reach it. Of 8 CC-only mechanisms every arm missed: cross-file 3 for Opus, 2 for DeepSeek. | Reach is not the limit, but some misses lacked the decisive source in what was read. Misses are mostly recognition, not only that. |
| #514 run 2, Stage 6 caller leads [pre-RTC · Luna · dev-20] | 45 of 75 unique cross-file caller sites were wrong (104 of 206 attachments). 0 publications attributable to a caller lead across 316 attachments. Removed in #531. | Name-based lookup of unchanged consumers attaches homonyms. This is why the unchanged-caller question waits for Plan 155's E0. |
| Plan 152 [RTC p7.43 treatment vs p7.37/p9.35 control · both models · private set · single draw] | FAIL on both models; unsupported up on both. | It was a confounded bundle, so no component result exists. A3's pageable manifest never merged, so P cannot depend on it. |
| Plan 153 K=3 tool evals [single-task · Opus 5.5 high and DeepSeek 1214 high · 49 cases] | 882 trials. Caller lookup through `search_files` passed 18/18 on both models. `six`, a whole-menu variant, lost; its `find_usages` is retired (Plan 154 Amendment 1). | Overflow reads on the roster Plan 154 selects are **untested**. E0 and the screen report the paths and lines actually delivered. |
| Harness research report (researcher 4847, private pointer) [outside harnesses] | One top harness found both files present in 12 of 14 cross-file misses, and that led it to a focused per-question lens. The report does not show those misses under the lens or attribute gains to it. | Weak outside support for one question per unit with both sides delivered. |

Retry ledger (#673):
- P reopens R11 (whole-PR scope, here as one unit per PR) and R14 (a per-class pass).
- S stays on the ledger as R2, untested.
- R6 (the whole-change packet) stays open.

### What is different this time

- **One unit per PR**, not one per packet. Verifier load is bounded by one unit's candidates, unlike p7.36.
- **One question:** disagreement between changes in different files. This matches Plan 141's per-class direction, and packet prompts are untouched.
- **Both sides in view.** The opening carries the changed hunks, so the test is recognition, not search.
- **Origin-attributed gate.** A gain counts only if P's own Stage 9 survivor supports it, so #248's draw-noise failure cannot pass.
- **Eligibility first.** No build and no spend until a $0 check finds a changed/changed miss with both sites deliverable.

### Assumptions

| Assumption | Support or status |
|---|---|
| A model-specific changed/changed guard is missed on current controls, with both sites deliverable in P's opening. | **Untested.** The eligibility check tests it. |
| A dedicated pass recognizes what per-hunk R misses when both sides are in view. | **Untested.** Indirect support: Plan 141's stacked class cue on Luna (pre-RTC), and the research report's focus evidence. P tests it. |
| Stage 9 can verify cross-file claims bound to the implicated hunk. | Partial: in #629 [pre-RTC · DeepSeek], 3 of 23 paired losses died at Stage 9. **Untested** for P; the screen reports Stage 9 keep rates by origin. |
| The unit costs about $1–2 per PR on Opus. | **Untested** estimate. lead-dev-2 reprices at preflight from post-154 timings. |

## Eligibility check ($0, before any build)

The check uses historical observations only (architect-2 4860/4864). It authorizes nothing by itself.

1. **Freeze the split first.**
   - architect-2 and reviewer classify each of the 15 cross-file guard mechanisms (17 model-specific guard pairs) as **changed/changed** (both decisive sites are in changed hunks of different files) or **changed/unchanged**.
   - They use the pinned witness lines, before seeing any hit count, and co-sign the split's hash.
   - In the same step, they freeze each pair's decisive sites as path, revision side and line ranges, independently of any historical hit.
   - CC-only cross-file misses are classified too, but stay diagnostic only, because they cannot satisfy gate 5.
2. **Two observations per model.** lead-dev computes, per guard pair:
   - **G1, the scoped run** (Plan 151; p7.37 with the p9.34 verifier). Use it only where the Stage 9 survivor set can be reconstructed and matched before composition. A G1 publication miss alone is not enough.
   - **Plan 152 arm A**, the control: master `809d22d`, p7.37 with the p9.35 verifier (`src/skills/prompt-builder.ts:85–86` at that commit), at its Stage 9 endpoint. p7.43 was the failed treatment, not the control.
   - The verifier versions differ, so this drift is disclosed. The two are historical observations, not equivalent draws.
   - Each historical non-hit is classified as one of:
     - R never raised it;
     - raised, but lost before the verifier (B, location or promotion);
     - verified, then rejected or dropped;
     - unknown.

     A failed conversion is not a verifier loss. The classes are reported separately.
   - Joined hit counts are withheld until the split in step 1 is co-signed. The graders disclose which historical material each has already graded in earlier audits.
   - Any pair whose evidence is missing is **unknown**, never a miss.
3. **Opening delivery.**
   - lead-dev-2 builds P's proposed opening offline from the shipping base, for each PR with at least two changed files.
   - lead-dev reports whether both decisive sites of each changed/changed pair are delivered together in it, or would need overflow paging.
4. **Rule.** P is eligible if, on at least one model, at least one changed/changed guard pair:
   - is missed in both observations (each non-hit classified as above);
   - is not "unknown" in either observation;
   - has both decisive sites, frozen as path, revision side and line ranges independently of the historical hits, delivered as whole rendered hunks in the opening. A directory entry, a partial row or a line reachable only by paging does not count.
   - E0 must find at least one such pair again on the real opening, after re-pinning the shipping base. Otherwise P stops before any spend.

   Otherwise the readout reports the counts (changed/changed vs changed/unchanged, misses, unknowns, delivery), and P is deferred. Changed/unchanged misses are passed to Plan 155's backlog as evidence.

The readout is checked by architect and reviewer and sent to operator. All of it is aggregate-only.

## Arm P: one cross-file pass per PR (only if eligible)

### Stage 6: one cross-file unit per PR

- **New type `CrossFileUnit`** in `src/types.ts`, distinct from `ReviewPacket`, so there is no fake path and no lens fallback. Fields:
  - `id`: a stable hash of the PR's sorted hunk IDs, prefixed `xf-`;
  - `paths`: every changed head path; `oldPaths`: every base path;
  - `hunkIds`: every assigned, non-skip hunk ID in the PR, in directory order;
  - `opening`: built as below.
- **Opening.**
  1. The PR's change directory, as `read_change` with no selector renders it (`read-change.ts`, `MAX_DIRECTORY_CHARS`).
  2. Then whole changed hunks, file by file in directory order, then hunk order. Each is rendered as `read_change` renders a hunk: numbered base/head lines and its stable hunk ID.
     - A hunk is included only if all of it fits, together with the space reserved for item 3, inside `MAX_SOURCE_CHARS` for the hunk block.
     - `read_change` pages stop at 20 blocks and can end inside a hunk or skip an oversized row (`read-change.ts:13–16, 171–250`), so a first page is never treated as a complete hunk.
     - A hunk too large to fit on its own, including the first, is omitted, never cut.
  3. Then the omissions, inside the same bound.
     - The default is one line per omitted hunk: path and hunk ID.
     - If that full list would overflow, the opening gives the omitted count and the instruction "page the remaining hunks with read_change" instead.
     - The full list always goes to telemetry, with the paths and lines actually delivered.
  - No new limit and no new renderer; both renderers already exist.
- **Built only when the PR has non-skip hunks in at least two changed files.** Otherwise the readout records "no unit".
- **No index rows and no Stage 5 notes.** `indexRows` from r1 is dropped.

### Stage 7 R

- Runs through the same `runText` path as packets, from a sibling of `runPacket` in `lens-runner.ts`.
- **Tools:** the same `buildRepositoryToolDefinitions` call as R (`lens-runner.ts:225`), on the roster Plan 154 selects.
  - `searchScopePaths` is all head paths and all base paths.
  - `currentHunks` is every hunk ID, so `read_change` reaches every hunk.
  - `includeLikelyTests` is false.
- **Budget:** `toolBudget("deep", "investigate")` (`packet-builder.ts:3080`), drawn from the run's existing budget ledger.
- **Skills:** none in R or B.
- **Instruction:** one string, the same for both models:

  > Review this change for places where changes in different files disagree with each other: a value, contract, name, format or assumption that one changed file now produces or expects and another changed file does not match. Before reporting a suspected disagreement, read any hunk not shown here that it depends on. List concrete bugs with file:line and why.

  Lead-dev-2 may adjust wording only to match the house style of the Stage 7 instruction. Architect and architect-2 check it at E0. Its meaning is fixed by this plan.

### B, binding to an owner packet, and downstream

- **B header.** `buildPacketConvertPrompt` (`prompt-builder.ts:319`) gets a unit header: `unitId`, the changed paths and the unit's hunk IDs. It adds one sentence: findings must anchor at a changed line of this PR. B is otherwise unchanged.
- **Binding at stamping.** `validateAnchorForDiff` already checks anchors against the whole PR diff (`lens-runner.ts:730`). A candidate with a valid anchor is bound there to the **owner packet**, the packet that holds the anchored hunk:
  - `producedBy.packetId` is the owner packet's id, so every existing `packetsById.get(candidate.producedBy.packetId)` lookup resolves the real owner packet: Stage 9's packet, search scope, `currentHunks`, scheduling cost and token reservation (`verifier.ts:330, 603–607, 1509`) and uncertainty promotion (`review-runner.ts:1186`, `uncertainty-promotion.ts:203`). The unit id never goes in `packetId`.
  - `lensId` is the owner packet's first lens. `skillIds` stays empty; Stage 9 resolves verification guidance from the owner packet (`verifier.ts:603`), since `ReviewPacket` carries no skill ids.
  - **Candidate ids.** Normal ids are the packet prefix plus an ordinal (`lens-runner.ts:730`). xf candidates take ids from the unit id plus their own ordinal, so they never collide with the owner packet's candidates.
  - An anchor whose hunk maps to more than one packet is a non-unique owner mapping. It is parked as `cross_file_unbound`.
  - `FindingProducer` (`types.ts:900`) gains an optional `crossFileUnitId`, set to the unit id. It is the distinct provenance and survives Stages 8 and 9.
- **Unbound candidates.** A candidate without a valid anchor after the existing location clarification is not verified. It is recorded as `cross_file_unbound` in telemetry and counted in the readout.
- **Uncertainties and hints.** An uncertainty binds to the owner packet of the changed path and symbol it names; `pointerScore` (`lens-runner.ts:633`) treats any changed path of the PR as a changed file. One naming no changed path or symbol is parked as `cross_file_unbound`. A promoted candidate copies `crossFileUnitId` from its uncertainty.
- **Evidence.** Tool results are collected as `repositoryEvidence` exactly as for packets.
- **Coverage.** Per-hunk coverage is unchanged. The unit never marks a hunk reviewed, and a failed unit leaves hunk coverage as it was. The unit's status is reported separately.
- **Dedup.** Same-mechanism duplicates of packet findings go through the existing Stage 9 cluster path, with no new dedupe layer. The screen reports the duplicate rate.

### Tests (offline, before E0)

- The unit builds with the directory, whole numbered hunks only, and an omission list, all inside the bound.
- Overflow of the omission list falls back to a count plus the paging instruction.
- An oversized first hunk is omitted and listed, never cut.
- The delivered paths and lines are recorded in telemetry.
- No unit is built for a one-file PR.
- The tool roster and search scope cover every changed path at both revisions.
- An anchored candidate:
  - carries the owner packet's `packetId` and first lens, empty `skillIds`, an id derived from the unit, and `crossFileUnitId`;
  - lets Stage 9 resolve its packet and guidance;
  - has an id that never collides with the owner packet's candidates.
- A non-unique owner mapping is parked.
- An unanchored candidate or an unbound uncertainty is parked, not verified.
- `crossFileUnitId` survives promotion and Stage 9.
- A Stage 9 cluster that merges an unrelated ordinary claim with an xf claim does not mark the ordinary claim as xf-origin.
- Per-hunk coverage records are identical with and without the unit.
- Control prompts are byte-identical to the base.

### E0 ($0)

Same Stage 5 inputs (if Stage 5 still exists), with Stage 6 rebuilt per arm. Report:
- that packet prompts are byte-identical across arms;
- unit count per model, and opening chars by block;
- hunks omitted from each opening, by count;
- whether both decisive sites of every changed/changed guard pair are in the opening (the eligibility check repeated on the real build);
- the tool roster;
- one dry-run rendering per PR, checked by architect and lead-dev before GO.

### Screen: the shared contract (architect-2 4593), restated for whole-PR units

**Freeze and arms**
- Pin the base tree, roster hashes and diff revisions.
- If Stage 5 still exists, freeze one Stage 5 input per PR and model for both arms.
- Stage 6 is rebuilt per arm, with equal reviewed hunk-ID multisets per file.
- Control is the base. Treatment is the base plus the unit.
- Both arms run fresh: reusing control's R text would skip B, location, evidence, residual budgets and contention (architect-2 4607).

**Unit and run**
- The batch is the whole PR, because the unit is per PR. All 8 PRs, both models, K=1, interleaved.
- Use the pinned routes (Opus 5.5 high, DeepSeek 1214 high) and the shared HTTP/1.1 meter with holds. The cap is the repriced stress cost plus 25%. lead-dev runs the preflight.

**Truth**
- Freeze the private set's 85 originals, 10 important, and 17 model-specific guard pairs (15 mechanisms), with their owner and historical reporter files.
- A mechanism counts when found anywhere in the PR. Literal, independently stated extras are credited.
- Dedupe once per PR, model, arm and draw, by mechanism, unsupported findings included. Novel valid, found later, pre-existing and uncertain stay separate.
- Partial and empty units stay in. A result missing because of a timeout earns zero.
- An infrastructure-invalid pair is replaced on both arms once. If it is still invalid, it is inconclusive, and no arm advances on it.

**Grading**
- reviewer and architect-2 independently lock opaque judgments and exchange digests before reconciling.
- Only the custodian (lead-dev-2) sees attribution until the last joint lock is co-signed.

**Repeats**
- Any PR with a discordant original, important or guard item is repeated **whole** on both arms.
- If a model's draw-1 important or original declines, that model expands to a full paired second draw instead.
- A transition is confirmed only when the repeat agrees in direction. Never sum selective repeats or take the best draw.
- If the cap prevents a required observation, no arm advances.
- **Futility stop after draw 1** (operator 4927, owner direction after Plan 152). P fails on its draw-1 readout, with no whole-PR repeats and no expansion, if either condition holds:
  1. Gate 3 fails on either model. It is a draw-1-only gate, so no repeat can change it.
  2. Neither model has an **eligible gain candidate** in draw 1. This is a treatment Stage 9 survivor that carries `crossFileUnitId` and supports, on the actual claim, a **changed/changed** model-specific guard from the frozen split that is absent from control. Without one, gate 5 cannot pass on any repeat.

  The stop is evaluated behind custody after the draw-1 sheet is co-signed, before attribution is released. The stop stays Stage 9-based: a draw-1 survivor that is not published can still pass gate 5 through the repeat (operator 4937). Condition 2 cannot fire while any PR-model pair is inconclusive, because a missing pair cannot prove absence.

  The draw-1 readout still reports every "reported, not gating" metric.

## Gates

The endpoint is the Stage 9 verified survivors (keep or revise), as in the shared contract. The composer's code, configuration, prompt and intent are unchanged, but its **input** changes: P's survivors join the `verified` findings passed to `dedupeRankAndComposeReview`. So published output can differ between arms, and an xf-origin survivor can still be merged, reworded or dropped at publication.

Gates 1–4 keep that Stage 9 endpoint. Gate 5 adds one publication condition (operator 4937), because the bench scores what users receive. Every other publication outcome is diagnostic.

**Composition** (operator 4939, architect-2 4940)
- The **treatment** arm's complete PR snapshot is composed once per scheduled draw, through the unchanged Stage 10 path: draw 1, every whole-PR repeat and any second draw. There are no extra retries for publication quality.
- The **control** arm is composed on draw 1 only, for the published counts per arm (operator 4942).
- A missing required composition is inconclusive.
- The final inline and summary-only texts are graded opaquely, with the same mechanism rubric and locks as the survivors.
- Behind custody, the final finding IDs and their `mergedCandidateIds` are joined back to the xf survivor. A merge ID alone does not prove the mechanism stayed in the text.
- Gate 5 reads its publication condition from these compositions. Everything else about publication is reported only.
- Cost: about $10 for draw 1 (both arms), then about $5 per later draw (treatment only).

Per model, both models must pass gates 1–4:
1. Zero confirmed guard or important losses.
2. Confirmed net important ≥ 0 and confirmed net original ≥ 0.
3. Draw-1 distinct verified unsupported findings ≤ control.
4. Count gate:
   - Not expanded: draw-1 important and draw-1 original each ≥ control.
   - Expanded: (draw 1 + draw 2) important ≥ control's, and, separately, (draw 1 + draw 2) original ≥ control's.
5. **Plus, on at least one model:** at least one **confirmed eligible gain**. This is a **changed/changed** model-specific guard from the frozen split. Changed/unchanged guards stay protected by gate 1, but cannot supply this win. It need not be the pair that triggered eligibility.
   - In draw 1 and in the repeat, the guard is supported on the actual claim by a treatment Stage 9 survivor that itself carries `crossFileUnitId`, and is absent from control in both.
   - The gain also appears in the treatment's published review, on its mechanism, in at least one of draw 1 and the repeat (operator 4937).
   - A gain that survives Stage 9 in both draws but is never published does not pass. The readout reports it as "verified, not published", with the composer's drop reason.
   - The supporting Stage 9 candidate itself carries `crossFileUnitId` (#248). Sharing a cluster with an xf candidate does not count.

The single-draw exception was Plan 152's alone and does not apply here.

**Reported, not gating**
- Calls by origin (R, B, location, Stage 9), Stage 9 keep rate by origin, and unbound count.
- Duplicates of packet findings.
- Unsupported findings by origin, with Opus by arm first (operator 4839 watch).
- Publication of every xf-origin survivor per model and draw:
  - published;
  - or the composer's selection reason (`composer.ts:182–189, 2072–2105`);
  - or "merged/reworded, mechanism absent" when the published text lost it.
- Published counts per arm.
- Actual two-site delivery per changed/changed guard pair: in the opening, paged, or not read.
- Dollars, summed time and makespan per PR.

## Cost (only if eligible)

- **Draw 1:** about $131 for both arms, at Plan 152's rate on the same set, plus the unit (about $1–2 per PR on Opus for R and B) and its Stage 9 candidates. About $150 in total.
- **If the futility stop fires** after draw 1, the total spend is about $150.
- **Typical with whole-PR repeats:** about $220–260.
- **Stress:** both models expanded, about $300 for the review arms plus about $15 for Stage 10 compositions, so about $315. With 25%, the cap is about $394.
  - lead-dev-2 reprices with holds at preflight.
  - If the repriced cap reaches $400, operator takes it to the owner before dispatch.
- lead-dev-2 reprices at preflight from post-154 timings, including all paid whole-PR repeats. If the cap reaches $400, it goes to the owner through operator.
- **Build:** about a day (lead-dev-2 4865).
- **The eligibility check:** $0.

## Risks

- **No eligible opportunity.** The check may find none, or only changed/unchanged misses. P is then deferred, with counts, and nothing is spent.
- **Stage 9 load.** The unit may re-report packet findings. With one unit per PR the load is bounded, and Stage 9 calls by origin are reported.
- **Unbound candidates.** A disagreement the model anchors at an unchanged line is parked and lost. The B sentence asks for changed-line anchors, and the readout counts unbound candidates.
- **Large PRs.** Hunks that do not fit whole are listed or counted and must be paged. The E0 delivery report shows where that touches a guard pair.
- **One more job under the per-run deadline** can delay existing packets. Fresh arms include that contention, and makespan is reported.
- **Historical eligibility.** The two observations use different verifier versions, and G1 is used only where its survivors are reconstructable. The check can show an opportunity, not prove one.

## Rejected

- **Manifest-only opening** (lead-dev-2 4865). It tests search from a directory, which the reachability evidence says is not the limit. See Decision, point 1.
- **One-file PRs and the unchanged-caller question** (lead-dev-2 4865). That question waits for Plan 155's E0, because of #514's homonym failure. See Decision, point 2. It can be a later amendment.
- **S first.** S adds a question to every per-hunk pass. It stays on the ledger as R2.
- **Whole-PR scope in every packet:** Plan 151 (p7.36 overloaded Stage 9).
- **Multi-file packets:** closed after E2's same-file grouping failed, without a test of their own. On the retry ledger.
- **A shared-draw pairing that reuses control's R text:** it misses B, location, evidence, residual budgets and contention (architect-2 4607).
- **A second per-packet R pass:** about 1.5–1.8× cost per packet, and same-lens redraws have failed (#248, Plan 84).
