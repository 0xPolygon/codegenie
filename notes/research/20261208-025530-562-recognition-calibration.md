---
created: 2026-12-08T02:55:30Z
author: pm
source: owner request (2026-12-08); aggregate calibration report in [#562](https://github.com/0xPolygon/codegenie/issues/562#issuecomment-7504076948)
status: verified
---

# Recognition calibration: limits of stored reasoning

## Calibration agreement

Two rounds covered eight draws each. Agreement on where a bug was lost was 6/6 in both rounds. Agreement on why a silent miss happened was 1/4 in round 1, then 4/6 in round 2, below the round-2 pass bar of 5/6. That explanation is not reliably measurable from the stored notes.

All disagreements were summarized from partial reasoning summaries as “noticed something nearby” versus “did not notice.” The calibration could not establish a consistent distinction for why a silent miss occurred.

## What the stored data supports

The loss point is measurable. Exact submissions, explicit dismissals, and verification rejections are also recoverable from stored records, with written reasons for the dismissals and rejections. These observations do not make the reviewer’s private reasoning observable.

The reviewer’s custody audit passed with two small documented deviations. The dev panel and held-out set were untouched during calibration.

## Approved next steps

Panel coding stopped under plan 139 §6 after the round-2 P4 sub-state gate failed. Next steps are:

1. Classify loss points only on the 108 stored dev draws, as a declared deviation from plan 139 §6.
2. Run one fresh dev-20 on current master with full debug telemetry.

The owner approved these steps. This note reports calibration aggregates only; it contains no case text or case identifiers.
