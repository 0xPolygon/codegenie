# Plan 149: give tool-less Stage 7 packets one lookup round (#598)

**Decision: option (c), done as a deletion.** Remove the `simple` review profile. Packets that were simple become `standard` and get its light budget: one investigation round (the runner's hard ceiling is two), 48,000 result chars and 2,000 discovery chars. The tools are the read-only Stage 7 set that #627 shipped. One rule disappears and none is added. Measure with a frozen Stage 7 replay of only the formerly tool-less packets, not a paired Mudit-8 run. No model calls happen before the render proof is approved.

## Evidence (stored runs, no model calls)
| set | tool-less packets per arm | what they are | deletion-only | outcome |
|---|---:|---|---:|---|
| Checklist screen, DeepSeek, 18 cases × 2 draws | 47/412 | 36 Markdown, 2 JSON, 9 TypeScript | 2 | 35 no findings, 11 with candidates, 1 incomplete with no reason; 40 raised a question |
| Plan 147, Opus, 8 private PRs | 14/157, in 4 PRs (10 in one) | docs, one constant, one file shape repeated across copies | 0 | 0 incomplete |

- Only 2 of the 85 registered originals anchor inside a tool-less hunk, and neither is important. Each needs source outside the hunk: a doc sentence that unchanged code contradicts, and a duplicated constant. Neither is a deletion. On the public 10, the tool-less hunks are docs and changelogs and contain no expected bug.
- The #614 file map already reaches these packets (Plan 147 step 1, #627). `readChangePromptDirectory(currentHunks, false)` shows them which other files changed, with no paging and no tools. They still can't open those files or any unchanged code, so the checklist's "check removed behavior" and "trace callers" steps stay impossible. With a round, the same map arrives with paging instructions.
- Opus Stage 7 cost per packet is $0.05 for a simple packet (one call) and $0.14 for a standard-light one. Shipping adds about 14 × $0.09 ≈ $1.3 to the private-8 review set, which is +4% on A's $32.96.

## Rejected
- **(a) Investigate profile for deletion hunks.** It reaches 2 of 412 packets and none on Opus, adds a new special case, and gives two rounds where one lookup is needed. (c) already gives those hunks a round.
- **(b) Normalize incomplete-without-reason.** It occurred once in 47, never on Opus, and affects only reporting. (c) removes its trigger ("a limit stopped you"). Ticket it separately if it persists after (c).
- **Paired Mudit-8 Opus run (C's design, about $84).** Four of the 8 PRs contain no tool-less packet, so their pair is noise. At most 2 registered originals, and no important ones, are reachable, so C's "+3 originals on ≥2 PRs" can't pass even with a perfect result. The noise from 143 unchanged packets would also swamp a signal of 2 issues. Running only the 4 affected PRs (about $52) has the same problem.

## Change (lead-dev, one commit)
1. `src/types.ts:546`: `ReviewProfile = "standard" | "investigate"`.
2. `src/pipeline/packet-builder.ts`:
   - `packetReviewProfile` returns `"standard"` after the investigate checks. Drop the light/mechanical branch and its inputs `hasRelatedChangedContext` and `hasOmittedChangedLines` (lines 417–418 and 425–436).
   - Delete the module-binding upgrade and its `packet_module_binding_tools_enabled` event (439–451). `reviewProfile = initialProfile`, and the related-context nudge stays.
   - Delete the "sliced with no review tools" contextLoss term and its comment (487, 494), and the simple branch of `toolBudget` (3081–3083).
   - In `shouldKeepCodeReviewLens`, drop `reviewProfile` and keep `!isMechanicalPacket(planned)`. This is a declared routing change: non-mechanical light TypeScript packets now keep `core/code-review`, as light packets with related context already did.
3. Delete `src/pipeline/module-binding-change.ts` and `tests/module-binding-change.test.ts`. `packet-builder.ts:440` is the only caller.
4. `src/util/packet-tools.ts`: `return packet.toolBudget.maxInvestigationRounds > 0`, picking only `toolBudget`.
5. Tests:
   - `tests/pipeline-phase5.test.ts` (84, 3401, 4725, 5941) and `tests/language-release-gate.test.ts:115`: light packets now expect `standard` with budget {1, 48,000, 2,000}.
   - The submit-only render tests (8098, 8128) keep the tool-less path by setting `maxInvestigationRounds: 0` on a standard packet.
   - Run `pnpm check` and `pnpm test`.
   - Deleting the now-unreachable tool-less render path is a follow-up after a pass, so that the render proof stays exact.

## Measure: frozen Stage 7 replay
Use the out-of-tree replay kit (the Plan 141 pattern), with no src changes and nothing merged. A is master; B is A plus the change.
- **Free proof.** For each case, build Stage 1–6 packets on both builds from the archived planner captures (the Plan 147 A captures for Opus, the checklist-screen captures for DeepSeek).
  - Packets outside A's tool-less set must be byte-identical across builds, and so must their rendered Stage 7 prompts.
  - Every selected packet must be `standard`/light with one round in B.
  - The reviewer approves the proof before any spend.
- **Sessions.** Run Stage 7 only, on the selected packets, interleaved A/B under one ledger:
  - Opus medium, direct Anthropic, cache off: 14 packets × K=3 per arm, about $8.
  - DeepSeek 1214 high: the 47 packet-draws × K=1 per arm, under $1. This set holds both deletion-only packets.
  - Cap: **$12** including holds. Stop only for the cap or pin drift.
- **Grading.** Two blind graders lock, then reconcile.
  - Each candidate is graded valid, FP or unclear.
  - Credit any registered issue of that PR, or the public expected bug, once per packet per arm.
  - Apply the R1–R5 rules and the signed precedents.

**Pass rule (C's guards; C's recall clause replaced because its bar can't be reached here).** B ships if all of these hold:
1. **No loss.** Every registered issue that A credits in at least one draw, B also credits in at least one draw. This is C's no-important-decline clause, applied to every registered issue.
2. **Precision.** B's candidate precision is at least A's Plan 147 publication precision minus 5 points (≥74.0%), and B adds no FP on a public case. Pre-verifier candidates make this the stricter test.
3. **Cost.** Projected Opus end-to-end cost is at most 1.25× A: $32.96 plus 14 × the measured per-packet Stage 7 delta.

Report without gating: registered credits per draw, the incomplete-without-reason count, how B spent its round (lookups on removed symbols, unchanged code, callers) and Stage 7 time. On a fail, keep the `simple` profile and close #598 with this data.

## Risks
- K is small and the set is tool-less packets only. Stages 9 and 10 don't run, so a candidate gain isn't yet a publication gain. The next routine eval confirms that no simple packets remain and shows the cost.
- The declared lens change bundles with the tool change for the 9 TypeScript packets.
