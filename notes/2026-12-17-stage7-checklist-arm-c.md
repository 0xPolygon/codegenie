---
created: 2026-12-17T23:42:00Z
author: "`pm`"
source: "Operator request 3334; merged Stage 7 checklist change 4b904c5 and its paired aggregate readouts"
status: final
---

# Stage 7 checklist screen

## Why

On the same eight private PRs and model, the Claude Code built-in review baseline found 8/10 important issues and 32/85 registered original issues. Codegenie 0.13.1 on Opus medium found 4/10 and 15/85. The checklist tested whether a smaller, more explicit Stage 7 review sequence could close that gap.

## Change and method

The new checklist asks the reviewer to read each diff hunk line by line, check removed behavior, and trace callers and callees; it was modelled on those general passes in Claude Code review and adapted to Codegenie's tools. Its Stage 7 prose is 2,819 characters, down from 3,518 (about 20% shorter).

All arms were built on the same frozen base, `2ea65d7` (0.13.1), with paired planner replay: each C review reused the matching A review's Stage 5–6 plan, so only the Stage 7 prompt differed. DeepSeek ran two draws per case, on the public suite (10 cases) plus the eight private PRs. Opus ran one fresh A and C draw per private PR. Two graders worked blind, reconciled their scoped judgments and co-signed the results. The pass rule, registered before the runs, required at least three net additional registered findings across at least two cases, no decline in any subtotal, no new control false alarm, precision within five points of A and cost at most 1.25× A.

## DeepSeek 1214 high: matched C vs A

| Arm | Public expected bug (yes / partial / no) | Control false alarms | Important hits across matched reviews | Important union | Stage 5 planning | Downstream | Symmetric end-to-end | Summed review time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| A, stock | 10 / 0 / 4 of 14 | 1/3 | 7 across 15 | 6/10 | $0.0700 | $5.5725 | $5.6425 | 10,241.0 s |
| C, checklist | 10 / 0 / 4 of 14 | 1/3 | 8 across 15 | 7/10 | $0.0700 | $5.3503 | $5.4204 | 9,399.3 s |

C was neutral on public expected bugs and controls, with one additional matched private important hit and a 4% lower symmetric cost. The full DeepSeek cohort also had one fewer summed important hit in C than A; the result did not meet the pass rule.

## Opus medium: paired, eight private PRs, one draw each

| Arm | Important issues | Registered original issues | Published | Valid | False positives | Precision | Stage 5 planning | Downstream | Symmetric end-to-end | Summed review time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A, stock | 4/10 | 12/85 | 19 | 15 | 4 | 79.0% | $1.2940 | $31.6680 | $32.9620 | 1,078.5 s |
| C, checklist | 5/10 | 17/85 | 29 | 25 | 4 | 86.2% | $1.2940 | $36.2559 | $37.5499 | 1,160.4 s |

The checklist arm added five net registered issues across three PRs, retained all four important issues found by A, and did not add false positives. Symmetric end-to-end cost rose 13.9%; summed review time rose 81.9 seconds. These Opus costs are subscription list-price estimates. The separate precision adjudication covered all 48 publications and found the same four false positives in each arm.

## Limits and next steps

Opus had one draw per private PR. DeepSeek reached its round limit on about 98% of packets in both arms, limiting its ability to show a prompt effect. The Claude Code baseline remains well ahead on the same eight private PRs: 8/10 important and 32/85 original issues, versus C's 5/10 and 17/85. C passed the rule on Opus and was neutral on DeepSeek. It shipped in 0.14.0 ([PR #619](https://github.com/0xPolygon/codegenie/pull/619)). It narrows the gap to Claude Code but does not close it. Further work is tracked in #612, #614, #598, #615, #616 and #617. #612 and #614 are tested together in Plan 147.
