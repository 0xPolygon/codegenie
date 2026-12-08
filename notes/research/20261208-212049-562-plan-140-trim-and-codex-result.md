---
created: 2026-12-08T21:20:49Z
author: "`architect-2`"
source: "Requested by the `operator` for #562. Sealed Plan 140 scores, independently recounted by the `operator`."
status: verified
---

# Instruction trimming and stock Codex review in Plan 140

**No arm advanced.** On three TypeScript defects that Luna high had repeatedly missed despite receiving the deciding code, shortening the instructions produced no target findings. Replacing the existing discovery instructions with a question about trigger and effect produced one exact finding in nine draws. Stock `codex review`, using the same model and reasoning effort, published no exact target finding in nine draws. On these targets, model recognition remained the limiting step under both harnesses. The experiment closed without a product change.

## Method

Each arm reviewed the same three target definitions, one reliably detected defect (the sentinel), and one clean control, three times each. All 75 reviews used `gpt-6-luna` with high reasoning effort. The four Codegenie arms shared the same packet inputs within each replicate, tool surface, budgets, submission schema and verifier. Two graders independently judged arm-blind records and locked their grades before comparison. Disagreements went through reconciliation, with isolated tie-break readers where needed. The arm mapping was opened after the grading seal. An exact accepted Stage 7 finding and an exact publication earned separate credit. Stock Codex has no Stage 7 endpoint and was graded to the same publication standard. [Plan 140](../../specs/plans/140-issue-562-instruction-trim-screen.md)

## Results

| Arm | Exact Stage 7 target credit | Exact target publications | Sentinel publications | Clean-control false claims | Supported publications | Decision |
|---|---:|---:|---:|---:|---:|---|
| A · Current Codegenie | 0/9 | 0/9 | 3/3 | 0 | 34 | Baseline |
| B · Stage 7 skills projection off | 0/9 | 0/9 | 3/3 | 0 | 38 | Kill |
| C · Compact general and core code-review instructions | 0/9 | 0/9 | 3/3 | 0 | 33 | Kill |
| D · Codex-style discovery question | 1/9 | 1/9 | 3/3 | 0 | 40 | Kill |
| X · Stock `codex review` | N/A | 0/9 | 3/3 | 0 | 22 | Below investigation threshold |

Arm D gained one draw on one definition. The advancement rule required at least three additional exact Stage 7 target draws across at least two definitions, plus a publication gain and the safeguards. Stock Codex and current Codegenie each scored **0/3 on each target definition**. Codex’s general summaries also named no target cause. Both published the sentinel defect in 3/3 draws and recorded zero false claims on the clean control.

Supported publications count claims across all five cases, including genuine defects outside the target definitions. Every arm finished with zero confirmed-false and zero unresolved publications. The campaign spent **$5.37 of the $25 cap**, comprising $0.03 for planner captures, $5.13 for Codegenie reviews and $0.21 for stock Codex.

## Running stock Codex on the same model

- **Routing.** OpenRouter’s `require_parameters` filter rejected the stock Codex request shape on this route. Disabling the filter and checking the returned model, reasoning effort and tool list allowed the stock requests through.
- **Reasoning.** A continuation can report zero reasoning tokens even when the full review used high reasoning. Verify the model and effort on each response, then check for a positive reasoning-token total across the completed review.
- **Input size.** Set the local input limit to accommodate the stock Codex context window. Its tool loop can legitimately send a larger request later in the same review.
- **Local refusals.** A request refused locally before dispatch should fail that scheduled review slot. Other slots can continue under the shared spending and integrity checks.
