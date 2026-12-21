# Plan 158 — Retest same-file grouping after the review fixes (conditional)

**Conditional plan #680 under #673.** Content approval requires matching signatures from architect, architect-2 and lead-dev-2, no open reviewer finding and operator review (4629). Evidence below is aggregate only (messages 4484, 4518, 4563, 4576, 4583, 4593 and 4606).

## Decision and trigger

Keep the current packet boundaries by default. Revisit grouping once after the packet, tool and caller/callee changes in Plans 152–155 have landed and the decisions on 156 and 157 are recorded. The question is whether fewer same-file packets can now save calls, dollars and processing time without losing verified findings on either model.

Before reopening the experiment, show the operator what changed in the evidence available for the earlier confirmed losses. If the only difference is shorter prompt text, keep grouping closed. The operator checks the trigger under the delegated approval in 4629. The free checks below must also pass before any paid run. A failed check leaves master unchanged.

Pin the resulting master as A. Branch G from A and change **only the grouping rule**. Keep the same prompts, versions, tools, context limits, planner decisions, coverage rules and per-packet budgets on both arms. Do not replay the old grouping commit (`44c6816b`). It also removed duplicate prompt fields, which Plan 152 handles separately. No multi-file packets, extra reviewer, mode flag, new limit or model-specific rule.

## Why

E2 measured grouping together with render changes. On the private 8-PR set the packet count fell from 157 to 114 per model. The 32 files whose partition changed covered 138 hunks and went from 80 to 37 packets. The earlier #629 projection went from 565 to 371 packets on 40 cases and from 34 to 21 on the two reruns (599 to 392 combined). Those are projections for the old inputs.

| E2 on the changed files | Opus | DeepSeek |
|---|---:|---:|
| Calls / hunk | −38.0% | −31.5% |
| Cost / hunk | −35.2% | −26.9% |
| Summed time / hunk | −35.0% | −28.4% |
| First-draw original hits | 18 → 21 | 28 → 20 |
| First-draw important hits | 4 → 5 | 4 → 3 |
| First-draw unsupported mechanisms | 3 → 4 | 8 → 7 |
| Confirmed regressions | 1 | 6 |
| Unstable comparisons | 7 | 18 |

Both models failed E2. Observed wall spans increased slightly on both. The corrected R call counts exclude location calls (428 → 228 and 583 → 345 respectively). The same per-packet budgets now served more changes at once. In 90 of 138 hunks the packet kind changed to `file-diff`. None switched to `whole-file`. Net unique context lines shrank for 64 and 56 hunks respectively. Two confirmed DeepSeek losses intersected missing witness lines. Another loss involved a conversion timeout on repeat. These observations cannot separate less attention from lost context or draw variance.

## Prior work and assumptions

- **Packing must reach the target.** Plan 102 (pre-RTC submit, Opus 4.8 on two Go fixtures) kept symbol/proximity groups intact and combined compatible groups under both caps. Its final report at `f372f73` records 0/1 treatment on a required target in each experimental arm. Only unrelated groups packed there. Independent planner hints also changed profiles. The team removed the experiment before repeated recall testing. Here one frozen plan feeds both arms. At zero spend, join prior targets to the exact affected groups and report actual treatment and profile changes for each.
- **A larger view can hide evidence.** In 4285 (offline RTC `p7.37` render of pre-RTC DeepSeek #629 cases), 12/16 #629 discovery witnesses fit the individual hunk renderings and 3/16 fit an aggregate 12,000-character patch. Paging restored 12/16. That was a whole-change simulation. G respects the per-file patch limit and separates changed rows from auxiliary context. #561 (pre-RTC, 160 stored reviews, model split unreported) found no lost anchor to hard limits in 61 misses. This leaves open whether distant evidence survives grouping.
- **The old saving is measured, the new recall is untested.** E2 (#671, 4518, RTC `p7.37` vs `p7.40` on the private 8-PR set, Opus and DeepSeek) bundled grouping and render cleanup. The earlier table gives its actual costs and losses. In G1 and E2 A (RTC `p7.37` on the full private set and changed subset respectively), DeepSeek matched 15/29 and 8/12 singleton anchors versus 17/42 and 13/35 on grouped packets. Opus reversed direction (4554). These observational counts mix different issues and files. The 4562 audit of those E2 A openings found at most 6/348 Opus and 21/502 DeepSeek rounds wholly occupied by refusals, empty results or rereads. Freeing them cannot be assumed to replace the lost per-hunk work.
- **What changes now.** Plans 152, 154 and 155 can change notes, read paths and caller evidence before packing. E1 (RTC `p7.37` vs `p7.39`, 40 packets per model on the private set, Opus and DeepSeek) restored 25/25 omitted target hunks to the directory yet failed both models' gates. The list and sentence changed together. Neither that result nor the pre-RTC packing failure settles grouping under the new evidence policy. The prompt WHY ledger preserves planner hints, plain review, separate conversion, verification of complete source and composition of supported findings. Keep those policies fixed. Test the two actual missing-source routes offline below and compare merged profiles, attention notes and available investigation rounds per hunk before dispatch. Reprice the new partition with measured component rates. Whether R follows leads and still identifies the defect, and whether B can finish on larger reviews, remain untested until the paired run.

| Assumption | Support and limit | Free check before running |
|---|---|---|
| Packing changes work on the files at risk. | E2 changed 32 files. Pre-RTC Plan 102 missed an intended target. | Compare the actual old and new hunk sets for each target and profile on one shared planner output. |
| New preparation can recover lost evidence. | Untested. E2 lost two decisive witnesses. | Locate each line in the new opening or exercise the real read path from the rendered lead. Never credit a lead as a read. |
| Less repeated work saves money without losing attention. | E2 saved spend and lost recall. Both effects remain untested on this baseline. | Tabulate budget, prompt and expected cost per hunk from the rebuilt packets and receipts. The paid comparison alone tests retention and actual savings. |
| File results transfer to whole PRs. | Untested. Neither earlier experiment priced this interaction with a separate PR pass. | Check stored per-file findings for PR-wide duplicates and promotion competition. Keep any full-PR confirmation separate. |

The [#673 retry ledger](https://github.com/0xPolygon/codegenie/issues/673#issuecomment-7915464709) separates same-file grouping from E3a field removal and the whole-change idea. This plan reopens only grouping.

## Exact change and deletions

In `src/pipeline/packet-builder.ts` (locations at `400d47f`):

1. Keep the per-file call to `groupHunks` at line 208 and the existing order of planned hunks. In `hunkFirstGroups` (1366–1387), append the next hunk whenever `combinedPatchChars(candidate) <= MAX_PATCH_CHARS` (12,000). On overflow emit the current group and start the next with that hunk. An oversized first hunk still forms a singleton with existing clipping and recovery.
2. Delete `MAX_HUNKS_PER_PACKET` at **both** uses. In the configured whole-file and small added-file path (278–313), retain the patch budget and `headContentProbe`. A fitting patch and head give `whole-file`. A fitting patch with a non-fitting head gives `file-diff`. An oversized patch uses the existing degradation reason and greedy split.
3. Delete `NEARBY_GAP_LINES`, `canJoinGroup`, `sameEnclosingSymbol`, `symbolIdentity`, `nearbyHunk` and `hunkProximityRange`. Leave `packetGroup` and `packetKind` intact. Recompute packet IDs, lenses, note union, coverage, related context and tool budgets through the normal builder. A larger group can change each of these.
4. Update `tests/pipeline-phase5.test.ts` and affected snapshots. Prove same-file order and exact hunk coverage across distant symbols, the exact patch limit and overflow, an oversized singleton, skipped hunks, deletions and adjacent files. Cover more than five hunks in the ordinary and configured whole-file paths, including both probe outcomes. Verify omitted ranges, original line numbers and tool recovery. Run `pnpm check`, `pnpm build` and `pnpm test` after approval.

## Free comparison before dispatch

Freeze base and head revisions, planner inputs and output, one plan per PR and model shared by both arms. Rebuild Stage 6 offline on the private 8-PR set and report projections separately on all 42 #629 cases from one pinned build. Verify identical reviewed hunk-ID multisets per file, no drops or duplicates, identical changed rows and clipping metadata, and no cross-file group. Assert the same rendered requests for identical packet inputs. Explain every difference outside the grouping change or stop.

- Lock N per model on the private set. Include every file whose ordered partition or packet kind changes, with all its packets on both arms. Include every such file regardless of price. No eligible units on a model means no paired claim.
- Report by hunk the packet kind, consumer and caller leads, context and omitted ranges, focus notes, lenses, tool budget and opening size. Compare actual delivered source by revision, path, side and line, counting overlaps once. Distinguish fewer lines from losing a decisive line. Check each previous confirmed loss against its own frozen source witnesses. An index entry is a lead, never a delivered body.
- For both earlier direct witness losses require the affected lines visible in G's opening or a correct rendered lead to those lines with a successful offline read through the actual tools and budget. Keep those outcomes separate. If neither route works for either case, stop. Record whether live R actually reads those lines in the paid comparison.

## Screen and decision rules

1. Freeze roster, witnesses, request hashes, prompt and tool versions, routes and output ceilings. Use fresh A and G interleaved on Opus 5.5 high and DeepSeek 1214 high. Run K=1. One batch per N file, with all its packets through production R, B, location, repairs, uncertainty promotion and Stage 9. Record actual promotion limits and selections per file. Compare verified keep/revise findings only. Omit any separate PR-wide pass symmetrically from this file screen.
2. Freeze the private set's 85 originals, 10 important items and 17 model-specific guard pairs (15 mechanisms), with owner and historical reporter files. Show which are in N. Credit a supported mechanism anywhere in the scheduled PR slice. Never infer a loss from output outside it. Grade independently stated extra claims with literal quotes. Deduplicate by mechanism per PR, model, arm and draw, including unsupported claims. Keep novel valid, found later, pre-existing and uncertain distinct.
3. Export opaque reviews including empty and partial units. Two independent graders lock findings against pinned source and the frozen register before exchanging digests and reconciling. Co-sign one joint digest per draw. Only the custodian sees attribution until all required draws are signed. A timeout earns zero for missing findings. Replace an infrastructure-invalid pair once on both sides. A second invalid pair is inconclusive and cannot advance.
4. Repeat every discordant original, important or guard item once on both arms with fresh calls. Use the union of its scheduled owner, historical reporter and actual draw-1 reporting files. Run each paired unit once. If important **or** original totals decline in draw 1, replace selective repeats on that model with one full paired N draw. A draw-1 difference confirmed in the same direction scores +1 for a gain or −1 for a loss. Otherwise score zero and disclose instability. Never pool selective repeats or choose the better draw.
5. Require **all** of the following on each model.
   - On draw 1, strictly fewer calls, lower billed cost and less summed processing time per unique hunk. Count each physical call once, classifying R by `stage7Phase` and template and separating B, location, repairs and verification. Report actual makespan, failures and partials separately. Compare like clocks and route pools.
   - Zero confirmed important or guard losses. Confirmed net important and confirmed net original each ≥ 0. Draw-1 distinct unsupported ≤ A.
   - Important and original counts each ≥ A on draw 1, or, for an expanded model, each ≥ A across the two full draws summed separately. Score quality once per mechanism, never per hunk.
6. Report all confirmed and unstable differences with opening evidence, later source reads, R turns, round exhaustion, B failures and verifier disposition. Split by kind transition and actual witness loss. The previous E2 gate rejected any unstable original. This new rule discloses instability and tests confirmed losses. E2's original verdict stands.

Failure closes grouping. A pass supports a grouping PR for owner review. The file screen cannot measure publication, PR-wide competition or wall-clock savings in production. If a separate PR pass has landed, require a full paired publication check before merge on the same 8 PRs with that pass active on both arms. Use the same grading and quality gates on published results, replace file units by whole PRs and price that check separately.

## Cost, owners and risks

The previous screen cost about $64 for draw 1 and $29 for repeats, about an hour of run time in all. At the old rates two full draws would cost about $128. With 25% margin that implies a $160 cap including holds. Reprice from measured sessions and the locked N before dispatch. A full-PR check if needed starts around $152 for a paired draw through Stage 9 at the earlier baseline rates, plus composition and the separate pass. Reprice those from their receipts, allowing two full draws. Use a shared HTTP/1.1 meter and set the cap to repriced stress plus 25%. Only requests strictly below $400 including holds are pre-approved (4629). Stop at the existing cap and ask the owner through the operator before any request reaching $400, including repeats or expansion.

Lead-dev-2 builds G and the replay and holds attribution. Lead-dev checks the paired inputs, blocked-network run, grading fixtures and ledger before authorizing dispatch. Reviewer and architect-2 grade. Architect checks the report and recommends whether to proceed to operator and owner.

The sample is selected for changed boundaries. Savings on N do not estimate whole-product savings. A correct lead can still go unread, and grouping may increase conversion time or concentrate failure on one expensive packet. Do not compensate by raising budgets, changing instructions or adding another grouping threshold in this experiment.
