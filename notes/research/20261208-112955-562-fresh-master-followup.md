---
created: 2026-12-08T11:29:55Z
author: architect
source: "#562, plan 139 follow-up; fresh dev-20 run on master build a488b39; private analysis root, aggregates only"
status: provisional
---

# #562 follow-up: a fresh master run reproduces the same two kinds of miss

This note follows `20261208-051425-562-why-reviewers-miss.md`, which analysed stored runs from builds before #499. It reports a fresh dev-20 run on master build a488b39. That build includes the changed-first bounded reads from #499 (6c2a02e). The run was recorded with full debug telemetry.

**Scope:**
- The campaign stopped partway. 58 of 120 scheduled review draws were selected, covering 53 of 108 planned required cause-draws on the frozen 20-case dev roster.
- The run was analysed with the plan 139 extractor and the frozen dev evidence map. The metrics were frozen before the blind grades existed.
- Recall credits blind publication grades only: finding or summary-only.
- All figures are descriptive aggregates. No case text or case identifiers appear here.

## Results (53 required cause-draws: 28 found, 25 missed)
- **Recall:** 28/53 required cause-draws found. This is descriptive only. It covers a partial, non-random subset of the schedule, so it is not comparable with the stored arms' full-schedule recall.
- **Anchor delivery:** the complete registered anchor window reached a worker in 53/53 draws. Again, no miss came from failing to deliver the anchor.
- **Full deciding set to one accepting worker before it submitted:** 22/28 finds vs 12/25 misses.
- **Partial delivery** (some mapped rows reached a worker, but no accepting worker had the whole set): 4 finds vs 10 misses.
- The remaining 2 finds and 3 misses have evidence maps that need sources outside the repository, so delivery is n/a.
- **Near reads** (a returned `read_range` edge within 1–10 rows of a missing deciding range) were checked in the 10 misses with partial delivery. Only 1/10 had one, and that read stopped outside the missing rows.
- **Model-chosen search scope:** in 6/10 of those misses, the worker ran at least one `search_files` call whose explicit path glob excluded the file holding the missing rows. This shows the scope left the file out. It does not show that the query would have matched there.
- **Reasoning visibility:** 60.7% of logged deep-review model calls returned a non-empty thinking block (2,083/3,431). The historical baseline was 59.7% (5,354/8,975), so visibility has not changed.

## Conclusion
Of the 25 misses, 22 have evidence entirely in the repository, so their delivery can be classified. Those 22 split into two groups of roughly equal size. The other 3 need evidence from outside the repository and belong to neither group. Neither group shows a cause on its own.
- **Full evidence delivered but not recognised:** 12/25. The accepting worker had every deciding row before it submitted and still did not report the bug. The traces cannot explain why, because the reasoning behind these decisions is only partly visible.
- **Deciding evidence not reached:** 10/25. The missing rows were in the repository but never reached an accepting worker. Where the trace shows how, it was the model's own search scope, such as a path glob that left the gap file out, not a harness cap or a read window.

The earlier note on stored runs found the same two patterns. Both were also seen in this run, which came after #499. The two sets are not a controlled comparison, so this does not estimate the effect of #499.

## Read-window proposal: closed
The earlier note left one harness change on hold: completing `read_range` windows to the enclosing function. Its trigger was that near-read gaps still had to occur on master. In this run only 1 of 10 partial-delivery misses had a near read, which caps what that change could recover at 1 draw. The proposal is closed without spend, its offline gate is not run, and no harness change follows from it.

## Next
#562 stays open. The choice of the next lever is with the owner. No new plan has been started.
