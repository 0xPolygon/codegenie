---
created: 2026-12-10T04:28:45Z
author: "`architect-2`"
source: "Issue #562. Sealed Plan 141d scores and independent recount by the `operator`."
status: verified
---

# DeepSeek and Luna on the same Stage 7 context ladder

DeepSeek recognised T2 (error propagation) on the original packet in **3/5** sessions. Luna scored 0/5 on T2 in every condition except L4. On T1, adding just the generic bug class yielded **4/5** for DeepSeek and **1/5** for Luna. For T3 (sensitive-data exposure), DeepSeek scored **0/35** across all seven inputs, including L4, where Luna scored **4/5**. Across those 35 T3 sessions, the DeepSeek grades recorded one exact hint, zero exact uncertainties and one voluntary echo. With five sessions per cell, these differences are directional and specific to the targets tested.

## Exact findings

Each pair is **DeepSeek / Luna** and counts sessions out of five with at least one accepted finding identifying the registered bug. Plan 141d ran 105 Stage 7 sessions with `deepseek-v4.1-flash-1017` at high reasoning effort for investigation. The prompts and tool schemas matched the earlier Luna runs. Luna’s counts come from those sealed results. All displayed cells were complete. [Plan 141 ladder](20261209-165549-562-plan-141-context-ladder-result.md) · [Plan 141b class-only comparison](20261209-181051-562-plan-141b-class-only-result.md)

| Stage 7 input | T1 | T2 | T3 |
|---|---:|---:|---:|
| L0 · Original packet | 1 / 0 | 3 / 0 | 0 / 0 |
| C · Original packet plus deciding cross-file source | 2 / 1 | 0 / 0 | 0 / 0 |
| L1 · Focus on the target hunk and enclosing function | 1 / 0 | 4 / 0 | 0 / 0 |
| L2 · L1 plus the same cross-file source | 2 / 0 | 2 / 0 | 0 / 0 |
| L3 · L2 plus a neutral question | 2 / 0 | 2 / 0 | 0 / 0 |
| L4 · L3 plus the generic bug class | 5 / 4 | 3 / 1 | 0 / 4 |
| K0 · Original packet plus only the generic bug class | 4 / 1 | 5 / 0 | 0 / 0 |

**Frozen-rule results.** A strong within-model gain required at least 3/5 on the treatment, at least two more successes than its comparator, and at most 1/5 on L0. The scorer also recorded unaided recognition, reverse differences and performance at the hinted ceiling.

- **T1.** Both class comparisons met the strong-gain rule. L4 gained three sessions over L3 (5 vs 2), and K0 gained three over L0 (4 vs 1).
- **T2.** L0 met the separate unaided-recognition rule (DeepSeek at least 3/5, Luna 0/5). Adding cross-file source produced two reverse differences. C fell by three from L0 (3 to 0), and L2 fell by two from L1 (4 to 2). K0 reached 5/5, but L0 was already above the strong-gain rule’s ceiling.
- **T3.** The scorer recorded zero exact findings even at L4, the most explicit hint.

## Calls and cost

| Total across 105 selected sessions per model | DeepSeek | Luna |
|---|---:|---:|
| All accepted finding items, including findings outside the target | 129 | 105 |
| Low-effort submission repair calls | 16 | 7 |
| Low-effort location clarification calls | 9 | 1 |

Low-effort calls by target and input, shown as **DeepSeek / Luna**.

| Target and call type | L0 | C | L1 | L2 | L3 | L4 | K0 |
|---|---:|---:|---:|---:|---:|---:|---:|
| T1 · Repair | 4 / 0 | 1 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 5 / 0 | 2 / 0 |
| T1 · Location | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 1 / 0 | 0 / 0 | 0 / 0 |
| T2 · Repair | 0 / 0 | 0 / 4 | 1 / 0 | 0 / 0 | 1 / 0 | 0 / 3 | 0 / 0 |
| T2 · Location | 2 / 0 | 0 / 0 | 2 / 0 | 0 / 0 | 0 / 0 | 1 / 1 | 3 / 0 |
| T3 · Repair | 0 / 0 | 2 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| T3 · Location | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

Every selected cell had zero stream-limit events and zero location calls whose reservation overlapped a different worker’s location call in the same session, for both models.

**DeepSeek’s conservative campaign cost was $1.585401**, including the retained $0.40 Sail hold for usage that could not be settled. Superseded calls stayed in the cost total and were excluded from the recognition counts.

## Provider and replay checks

The Sail FP4 preflight stopped when a tool argument stream exceeded the whitespace limit. OpenRouter then blocked the first-party DeepSeek route before inference because it did not meet the account’s zero-retention and paid-data training restrictions. The scored sessions used DeepInfra’s standard FP8 endpoint with provider fallbacks disabled. For high-effort review calls, DeepInfra received `max_tokens=384000`. Sail and Luna requests carried the same output limit as `max_completion_tokens=384000`.

Three corrections to the experiment kit let it reproduce native Stage 7 behaviour. First, it accepted the native lower reasoning effort and output cap for submission repair. Second, it checked each location clarification request against its own native effort policy. Third, it allowed different location workers to call concurrently, checking retries within each worker and matching each physical call to its attestation by call ID even when they finished out of order. A separate runtime-digest mismatch stopped a restart before admission, with zero provider calls or cost. The run resumed after the rebuilt runtime matched the approved digest.
