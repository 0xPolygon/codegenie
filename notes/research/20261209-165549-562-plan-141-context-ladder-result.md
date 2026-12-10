---
created: 2026-12-09T16:55:49Z
author: "`architect-2`"
source: "Issues #562 and #576. Sealed Plan 141 grading and independent recount by the `operator`."
status: verified
---

# What helped the Stage 7 reviewer recognise a missed bug?

## What we've learned so far on #562

**Naming a generic bug class changed the result on two of three repeatedly missed targets.** With the deciding source, a focused hunk and a neutral question already in the packet, Luna high submitted the exact bug in 0/5 sessions on each target. Adding the class name raised that to **4/5 on T1, 1/5 on T2 and 4/5 on T3**. Only T1 and T3 met the threshold set before the run.

- **Where the misses happened.** The Stage 7 reviewer received the lines registered as the bug location in 61/61 stored misses. In 40/48 development misses and 13/13 held-out misses, delivery was followed by no accepted finding that identified the exact bug. In the 12 development misses examined for missing context, the worker closest to having all the evidence still had budget available. The fresh run reproduced the distinction between receiving the changed code and recognising the defect. The anchor arrived in all 53 draws, and in 12 of the 25 misses one submitting worker had even received every mapped line needed to establish the bug. [Plan 139 results](20261208-051425-562-why-reviewers-miss.md) · [Fresh-run follow-up](20261208-112955-562-fresh-master-followup.md)
- **What the prompt and harness changes bought.** Plan 140's Stage 7 instruction variants produced 0–1 exact target findings per nine draws. Stock `codex review` on the same model published 0/9 exact target findings. Neither shorter instructions nor the harness switch resolved these repeat misses. [Plan 140 results](20261208-212049-562-plan-140-trim-and-codex-result.md)
- **Class cue on the original packet.** In Plan 141b, adding only the class line yielded exact findings in 1/5 sessions on T1 and 0/5 on T2 and T3. Which of focus, cross-file source or the neutral question contributed to the earlier gain remains open. [Plan 141b results](20261209-181051-562-plan-141b-class-only-result.md)

## Plan 141 results

For the same inputs with a second model, see the [Plan 141d DeepSeek and Luna comparison](20261210-042845-562-plan-141d-deepseek-context-ladder-result.md).

Each cell counts sessions, out of five, in which the reviewer submitted an accepted finding that identified the registered trigger, wrong outcome and location. The experiment isolated Stage 7 on three TypeScript targets with deciding evidence in other files. Each target used one frozen packet, the same model (`gpt-6-luna`, high reasoning effort), tools and tool budgets. [Plan 141](../../specs/plans/141-issue-562-stage7-context-ladder.md)

| Stage 7 input | T1 | T2 | T3 |
|---|---:|---:|---:|
| L0 · Original packet | 0 | 0 | 0 |
| C · Original packet plus mapped cross-file source | 1 | 0 | 0 |
| L1 · Target hunk, enclosing function and local prerequisites | 0 | 0 | 0 |
| L2 · L1 plus the same cross-file source as C | 0 | 0 | 0 |
| L3 · L2 plus a neutral question about the behaviour | 0 | 0 | 0 |
| L4 · L3 plus the generic bug class | 4 | 1 | 4 |

The table below gives the change in exact-finding sessions when adding each treatment. A strong gain required at least 3/5 on the treatment, at least two more than its named comparator, and at most 1/5 on L0. All 90 sessions completed. Across all 18 cells, no hint or uncertainty named the exact bug.

| Treatment and comparison | T1 | T2 | T3 |
|---|---:|---:|---:|
| Add cross-file source to original packet (C − L0) | +1 | 0 | 0 |
| Add cross-file source to focused packet (L2 − L1) | 0 | 0 | 0 |
| Focus the original packet (L1 − L0) | 0 | 0 | 0 |
| Focus the packet with cross-file source (L2 − C) | −1 | 0 | 0 |
| Ask the neutral question (L3 − L2) | 0 | 0 | 0 |
| Name the bug class (L4 − L3) | **+4** | +1 | **+4** |

T1's single success with cross-file source alone disappeared when focus was added, the only reverse difference. The class cue was tested on top of focus, evidence and the question. An earlier full-packet class-hint experiment scored 0/27 across nine targets. With different targets across studies and five sessions per cell here, the effect of a class hint alone remains open. [Earlier hint-ladder results in Plan 141](../../specs/plans/141-issue-562-stage7-context-ladder.md#why)

## Grading and cost

Two graders independently locked 90 blind, one-sheet judgments each. Fresh isolated readers broke ties on nine sheets, covering four disagreements about which finding earned exact credit and seven about whether the submission echoed a cue. One echo was recorded, on T2 at L1, with zero exact credit. The custodian sealed the reconciled grades before releasing the rung mapping. The `operator` independently reproduced all 18 cell counts.

- **Source access.** The `reviewer` replaced 23 grades whose source access could not be verified and retried six blocked sheets in fresh contexts with verified read-only copies of the pinned source.
- **Independence.** Before grading, the `reviewer` saw grade text from earlier runs. The exposure was recorded. Each new sheet was judged in isolation without earlier judgments, the other grader's outputs or the Plan 141 treatment mapping.

The 90 sessions cost **$0.670892 across 636 priced calls**, within the $10 cap, with zero unsettled charges.
