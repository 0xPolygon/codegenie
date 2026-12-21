# Plan 151: Scope Stage 7 review to the assigned hunks (Stage 9 throughput for Plan 150)

Status: plan only (owner directive, operator 4229). Nothing here is implemented in this round.
Base: PR #669 `peter/150-stage7-rtc` @ `64e3ca4` (Plan 150 review-then-convert).
Evidence:
- the #629 canary and the private 8-PR external set (H1, the graded K=1 selected traces);
- the step-1 forensic audit (lead-dev-2, 4233);
- the independent check (architect-2, 4224/4227/4230);
- this architect's trace counts.

Only aggregates appear here; the case-level evidence stays in private directories.

## Decision

Change one string. The Stage 7 review (R) instruction

    Review this change. List concrete bugs with file:line and why.

becomes

    Review the assigned hunks in this change. List concrete bugs in them or caused by them, with file:line and why.

Nothing else changes. That covers B (conversion), Stage 9, the composer, budgets, gates and clustering. It is one prompt for both models and adds no threshold or knob. The append-only invariant is untouched because only the content of the first user message changes.

## Why: what the data shows

RTC's extra Stage 9 load is not uncertainty promotion, low-confidence candidates or B splitting. It is the same defects being reported again by many packets.

| H1, 8 PRs, sums | Opus master | Opus RTC | DeepSeek master | DeepSeek RTC |
|---|---|---|---|---|
| total cost (summed model-call telemetry) | $45.9 | $91.1 | $3.52 | $9.14 |
| Stage 9 cost / calls | $11.9 / 295 | $43.7 / 1,069 | $1.23 / 888 | $3.99 / 2,770 |
| Stage 9 candidates | 78 | 327 | 152 | 539 |
| uncertainty-promoted | 12 | 20 | 22 | 21 |
| on a different file from their packet | 4 | 65 | 35 | 362 |
| Stage 9 reject rate | ~30% | ~60% | ~30% | ~48% |
| incomplete verifications | 0 | 0 | 0 | 86 (one run) |

Settled billing for the selected RTC runs is $92.15 (Opus) and $9.20 (DeepSeek). Stage 9 candidates are input candidates. Scheduled representatives after the lane limit are 72→287 (Opus) and 142→530 (DeepSeek).

1. **Repetition across packets is the dominant source on DeepSeek, and a real one on Opus.**
   - Each packet's R sees the whole-PR change directory, and the instruction says "Review this change". The working hypothesis is that R therefore reviews the whole PR from every packet. G1 tests this.
   - On DeepSeek RTC, 358 of 539 candidates sit in *other packets' changed files*. 344 of those fall in target files reported from several packets, with up to 28 packets on one file.
   - Matched by stated failure, not by location: in just two DeepSeek cases, 15 recurring claims account for 140 candidates and 745 Stage 9 calls. In two Opus cases, 10 recurring claims account for 30 candidates and 131 calls.
   - The change directory already marks the packet's own hunks `[assigned]` and calls the rest "optional context". The instruction overrides that.
   - Stage 6 packets are disjoint by hunk: no hunk belongs to two packets in any of the 40 audited reviews. So every hunk has an owning packet that reviews it. Disjointness alone does not prove that each cross-packet report duplicates the owner's.
   - B only sees the packet header, so it leaves these findings without anchors. Unanchored findings went 56→416 on DeepSeek and 19→124 on Opus.
   - Stage 7 location calls (all of them, not only those for out-of-packet findings) went 38→448 on DeepSeek and 7→130 on Opus.
2. **The repetition also costs recall.**
   - DeepSeek RTC had 27 gross losses against master (15 original, 12 NEW). 5 original and 1 NEW were raised in Stage 7 and then lost where duplicates crowded the pipeline:
     - **Composer pre-trim:** 3 original and 1 NEW. The composer's input cap (`MAX_COMPOSER_FINDINGS` = 40, applied before grouping) dropped them while copies of a few bugs filled it. About 75 verified findings were pre-trimmed in total.
     - **Never verified:** 2 original. Stage 9 never dispatched them because the run ran out of time.
   - That exposure (5 original) is larger than the net original deficit of −4. It is not a promise of recovery: earlier completion or less crowding need not publish all six.
   - The only run with incomplete verifications hit the 45-minute run limit. It hit neither the token limit nor any per-item limit.
     - Duplicates and location calls pushed that run's Stage 7 to 35.5 minutes, against 18.0 on master, so Stage 9 started at 36.2 minutes.
     - Stage 9 had 170 scheduled representatives and called 85 of them before the 45-minute dispatch cutoff. The other 85 got zero calls, and one more timed out after 7 calls.
   - The remaining DeepSeek losses:
     - 1 original was published but not credited.
     - 2 NEW were rejected by Stage 9.
     - 18 had no clear equivalent candidate: 9 original and 9 NEW. This includes one issue that R stated and B left out. Single-draw variance is the main suspect.

3. **R cost on DeepSeek is the binding constraint.**
   - DeepSeek R alone costs $4.15, against $3.52 for the whole master review. It used 5.81M reasoning tokens against 1.94M for master Stage 7.
   - All location calls together cost $0.40 on DeepSeek and $4.83 on Opus.
   - A Stage 9-only fix cannot get DeepSeek near master. Scoping R cuts R, location, B, Stage 9 and the composer together.
4. **Ruled out as main causes:**
   - B splitting: where R used top-level numbering, only 6/106 DeepSeek and 7/115 Opus conversions produced more candidates than numbered items, for +10/+9 in total.
   - Low-confidence candidates: those actually verified went 25→15 on DeepSeek and 14→21 on Opus.
   - Promotion: flat.
   - Per-item verifier depth: calls per completed verification are 4.10→3.72 (Opus) and 6.25→6.24 (DeepSeek).
5. **Opus's remaining excess is mostly distinct claims in the packet's own file.**
   - Own-hunk candidates went 57→204, and their keep rate fell from 79% to 37%.
   - Opus R writes "Minor" or "Nit" sections in 28% of packets, and B converts those items into findings.
   - Low-severity candidates still carry real recall: 18 candidates matched an original issue and 10 a NEW one. This is part of where the Opus gain comes from (originals 20→35 at flat precision).
   - The plan does not touch these (see Rejected alternatives).

## Why this wording

- "the assigned hunks" names what the change directory already labels `[assigned]`, and the `review-hunks` block holds exactly those hunks. `lens-runner.ts:219` builds the directory for every packet whenever the repository tools provide it, which production always does.
- "in them or caused by them, with file:line" keeps cross-file bugs reportable when they trace to this packet's hunks. That covers interactions, broken callers and stale docs. This matters because 11/40 (DeepSeek) and 6/54 (Opus) of the distinct valid RTC issues came *only* from different-file candidates.
- What it stops is reporting another packet's hunk *as if it were this packet's*. The owning packet reviews that hunk.
- The change *replaces* words and adds no guidance block. Plan 148 and #515 showed that added guidance hurts Opus.

## Rejected alternatives

- **Pre-Stage 9 dedupe by location** (path+line+category):
  - Same anchor does not mean same defect. Several location groups mix kept and rejected claims.
  - A shared verdict is the "silent correlated kill" that Plan 87 forbids.
  - Even an ideal location key leaves Opus at 266 vs 71 candidates and DeepSeek at 301 vs 125.
  - It cuts neither R nor location cost.
- **Model-judged semantic grouping before Stage 9:** adds a model step and new code. It still shares verdicts, and it leaves DeepSeek R cost alone.
- **Dropping different-file candidates:** loses the cross-file-only issues listed above.
- **Confidence or severity filters:** new thresholds, and low-confidence volume is not the cause. DeepSeek B does inflate severity (165 high vs 10), but Stage 9 revises nearly all of it down (4 high survivors). Any change there is a separate question.
- **B prompt change** (no split, minor items stay notes):
  - Splitting is minor, as shown above.
  - Demoting R's minor or low-severity items would drop real recall: on Opus, 18 low-severity candidates matched an original issue and 10 a NEW one.
  - Filtering by category (e.g. maintainability) is a new rule.
  - Stage 9 is the precision filter that already handles these.
- **Removing the change directory from R:** this is the navigation that finds the cross-file-only issues.
- **Raising the run limit, verifier concurrency or the composer cap:** keeps the waste, changes budgets (an invariant), and adds cost.
- **Grouping in the composer before pre-trim** (`composer.ts:107-108`):
  - This is a real ordering weakness on master as well: the cap can evict distinct verified issues while copies of one bug fill it.
  - It is not the RTC cause, and fixing it is a separate composer change with its own input-size question.
  - It is sent to pm as a follow-up. G1 reports pre-trim drops; if distinct issues are still pre-trimmed after scoping, that follow-up becomes the next plan.

## Interfaces and files (for the later implementation round)

- `src/skills/prompt-builder.ts`:
  - `STAGE7_REVIEW_INSTRUCTION` gets the new string.
  - `PROMPT_TEMPLATE_VERSIONS[7]` goes from `"p7.36"` to `"p7.37"`.
  - In the ledger entry "Stage 7 plain-text review", add Plan 151 and this readout's aggregates as evidence.
  - `STAGE7_CONVERT_PROMPT_VERSION` stays `"p7c.1"` because B is unchanged.
- Expected-string, version and snapshot updates only:
  - `tests/stage7-review-then-convert.test.ts`
  - `tests/pipeline-phase5.test.ts` and its snapshot
  - `tests/__snapshots__/review-context-pipeline.test.ts.snap`
  - `tests/append-only-conversation.test.ts`
  - `tests/verifier.test.ts`
  - `tests/eval-packet-templates.test.ts`
  - `tests/eval-expected-calls.test.ts`
  - `tests/eval-campaign-driver.test.ts`
  - `evals/runner/packet-templates.mjs:44` (`phasedAllowed.review` pins `p7.36`).
- No new types, config, telemetry or errors.

## Build order (later round)

1. Change the string, the version and the ledger entry. Update expected strings and snapshots.
   - In `evals/runner/packet-templates.mjs`, keep admitting `p7.36` for old manifests and require `p7.37` for new review slots.
2. Run `pnpm check`, `pnpm build` and `pnpm test`. There is no lint script.
3. Run the offline request gate against the built `dist` (zero spend).
   - **R:** rebuild the requests from the frozen initial inputs (the 4115 packets and the H1 packets). The only allowed diff is the instruction text, plus the version where it is serialized.
   - **B:** from identical frozen R text, the request bodies must hash identically to #669.

## Gates (paid; each needs operator confirmation before spend)

**G1, H1 replay.** Run on the same 8 external PRs, the same pinned providers and the same rubric.
- Arms: scoped RTC only, K=1 per model, each compared with the stored, already graded K=1 master and RTC arms.
- An optional second DeepSeek draw is reported separately. Every gate uses draw 1.
- Grade blind, keeping the existing custody rules.
- Must pass (existing owner rules only):
  - Per model, scoped vs stored RTC, matched original and important counts: union losses ≤ union gains (symmetric).
  - Per model, no net decline vs master in matched original and important counts.
  - Distinct rubric false positives per review, summed per model: ≤ stored RTC.
  - No run-limit incompletes.
- Reported, not blocking:
  - Stage 9 candidates, calls and cost.
  - Different-file candidates.
  - Cost per stage (R, B, location, Stage 9, composer) and total.
  - Wall time.
  - Composer pre-trim drops.
  - How many of the H1 cross-file-only valid issues are still published by any packet.
- Cost about $75–87 at K=1 per model, plus about $4.5–6 for the optional second DeepSeek draw. Wall time is about 1 h at full parallelism.

**G2, the Plan 150 A/B** (29 #629 PRs). Run it with the scoped R in the RTC arm, under the Plan 150 gates as written.

## Cost and load forecast (to be confirmed by G1)

These are scenario estimates, not measurements. They assume the repeated and other-packet candidates measured above go away, at today's per-candidate verifier cost, with the other phases held at $5.72 (Opus) and $0.247 (DeepSeek). R's reasoning drop on DeepSeek is the least certain term.

| per 8 PRs | Opus RTC now → scoped | DeepSeek RTC now → scoped |
|---|---|---|
| R | $29.6 → ~$28–30 | $4.15 → ~$2.5–3.5 |
| B + location | $12.0 → ~$7–9 | $0.75 → ~$0.3–0.4 |
| Stage 9 | $43.7 → ~$30–36 | $3.99 → ~$1.4–1.9 |
| total (component sum) | $91.06 → ~$70.7–80.7 (~1.55–1.75× master) | $9.14 → ~$4.45–6.05 (~1.25–1.7× master) |
| Stage 9 calls | 1,069 → ~750–880 | 2,770 → ~900–1,200 |

- **Opus Stage 9 assumption.** Removing only the different-file candidates saves $8.45, leaving $35.28. The low end of $30–36 also assumes that scoping stops packets re-reporting other packets' hunks in the same file. Most Opus repeats are same-lens claims from different packets. The high end assumes the different-file candidates go plus about half of the other-hunk ones in the same file. B still runs once per packet, so B + location stays at about $7–9.
- Opus will stay well above master because its gain is real extra distinct claims that Stage 9 has to check. Reaching master cost on Opus would mean giving up that recall. Whether the remaining ratio is acceptable is the owner's call.
- **A/B forecast (main run only).** Scale the clean-canary per-review costs: (342/11) × [$2.99 × (1 + 1.55..1.75) + 2 × $0.35 × (1 + 1.25..1.7)] ≈ **$286–314**. At 352 packets this is $294–324. Budget overhead (held reservations, retries, the canary) comes on top. The current paused estimate at today's ratios is $380–410.

## Risks and verification gaps

- **Opus recall sensitivity to wording.** #515, Plan 148 and 3962 all moved Opus with prompt text. G1 is the guard.
- **Cross-file issues.** The audit found one important bug in an *unchanged* interacting file, and the new wording keeps it ("caused by them, with file:line"). It also found one important DeepSeek bug in *another packet's changed hunk* that the owning packet missed. Scoping knowingly gives that case up and relies on the owning packet. G1 reports both classes.
- **Single draws.** H1 is K=1 for Opus, so the per-issue attributions are mechanism matches, not causal proof. Repeated claims were matched by stated failure, not by location, and the numbered-list and minor-heading counts are proxies only.
- **DeepSeek severity inflation in B** is left as it is. It affects scheduling order and the composer's high-severity guarantee only before Stage 9 revision. Out of scope.
- **The 4115 bench** ran single target packets, so it could not show repetition across packets. Its recall evidence is for the unscoped instruction. G1 tests the new wording on a different cohort (H1) and does not re-establish the 4115 result.
