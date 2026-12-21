# Plan 153: Tool-specific model evals (`evals/tools/`)

Status: DRAFT r9 for final team co-sign (tracker `#675` under `#673`; delegated content approval per operator 4629: final when architect, architect-2, and lead-dev-2 sign the same hash, reviewer has no open finding, and operator has checked it). Any single budget request strictly under $400 (including holds and reruns) is pre-approved; any request reaching $400 stops at the cap and asks the owner through operator. Proposal only; no build or spend until final approval.
Base: master `400d47f` (0.16.0; code-identical to `e82379c`).
Authors: lead-dev-2 (lead draft), architect, architect-2.
Execution owners: lead-dev (suite owner and trace-mined seeds), lead-dev-2 (harness build), reviewer (checkable answer keys).

Evidence (private audit readouts and tracked repo history, aggregates only):
- **4564 (`56eba8d6…`):** On `400d47f`, Stage 7 R receives `toolSurface: "current"` on 80/80 packets per model. `tools[]` JSON is 29.4% (Opus) / 28.1% (DeepSeek) of R0 (`9,371–10,740` chars). `current` has regex-only `search_files` (no literal mode; `find_symbol_mentions` is stripped at Stage 7, `tool-definitions.ts:476`), `read_range` lacks the `six`-surface bounds rescue and small-file/map mode, both `read_change` and legacy `read_diff_blocks` ship, three symbol tools overlap, and `PATH_DISCOVERY_GUIDANCE` repeats three times.
- **4576 (`b95d2de7…`) & 4581:** DeepSeek cursor continuations failed 5/6 `read_change` calls in E2 and 15/17 calls in G1 (10/12 `read_change`, 5/5 `search_files`). Upper-proxy friction rounds (refusals, empty or redundant results) were 6/348 (Opus) and 21/502 (DeepSeek).
- **4578 (`0879b0dc…`):** Seven trace-mined failure seeds with controls, covering directory/source continuation, literal punctuation, repo-relative scope, reread vs missing-source twins, assigned-source recovery, and unchanged call sites.

## Prior work and assumptions

### Prior work examined
*Harness-era note (operator 4620 G1):* Results tagged **`pre-RTC submit`** ran before Plan 150 removed the Stage 7 `submit_review` tool (which suppressed reporting); pre-RTC failures are treated as weak evidence against a retry, not closure.

1. **Plan 147 / #612 / #614 / PR #627 (`9029694`) → PR #631 (`0f17e68`) — Stage 7 caller discovery [`pre-RTC submit` | Opus | private 8-PR set & 20 frozen Stage 7 inputs]:**
   - `#627` replaced `find_symbol_mentions` with `find_usages` on default Stage 7 (`current`) alongside showing the change map.
   - **Result:** On the paired Opus run, Opus called `find_usages` only **8 times vs ~340 `search_files` calls** (Opus batches multiple symbol names into one `search_files` regex alternation per round; a "find_usages first" prompt line moved first-choice share only `1/14 → 2/16`, and multi-symbol `find_usages` was batched `0/2`). An offline identity audit also found same-named functions in a mirrored module returned as callers (`2/3` sites wrong in one PR). The actual recall gain came from the change map.
   - `#631` removed `find_usages` from default Stage 7 by filtering out `find_symbol_mentions` at `tool-definitions.ts:476` — unintentionally leaving Stage 7 `current` with **zero literal text search tool** (`search_files` on `current` is POSIX ERE only).
   - **Implication for Plan 153:** Do **not** assume `find_usages` beats `search_files` on Opus or DeepSeek, and separate *availability* from *usage* (`#612`/`#631` had correct tiny `find_usages` samples yet no candidate depended on them). Plan 153 includes both a single-symbol caller family (with mirrored same-name module real-consumer disambiguation) and a dedicated **multi-name discovery family** where regex batching is allowed — because a tool surface that wins single-symbol lookups while breaking Opus's multi-name batching will regress in production.
2. **Six-tool surface (#283 / PRs #289, #290, #292, #313, #315, #318, #365), `dev135`, and `#384` [`pre-RTC submit` | low-reasoning model on 20 cases (`dev135`); 48 reviews (`#384`)]:**
   - Built `six` (`read_change`, `read_range` with bounds rescue + file maps, `read_definition`, `find_usages`, `search_files` with `mode: "literal" | "regex"`, `list_files`).
   - **Result:** `dev135` (`2/13` vs `5/13`) confounded `six` with prompt edits and near-zero reasoning; `#384` factorial (`9/18` vs `9/18`) did not reproduce the deficit. Neither isolates individual tools on `RTC p7.37` Opus 5.5 + DeepSeek 1214.
3. **Opus harness ablation (`lead-dev 3961`) [`pre-RTC submit` | Opus | 2 targets × 3 effort levels × 2 draws = 12 first turns]:**
   - A plain whole-file prompt without tools got 12/12 on turn 1 while the real Stage 7 opening got 1/12 (mostly lookup-only), showing harness/tool shape can push models into fetching instead of reviewing.
   - **Implication:** Plan 153 isolates *tool-use friction* (errors, retries, paging failures, literal escaping); it cannot prove a surface doesn't suppress reviewing in full packets, which is why Plan 154 still requires a paired `RTC` Stage 7→9 review screen after Plan 153.
4. **Stage 7 budget audit (`#561`) [`pre-RTC submit` | 160 stored reviews, model split unreported in closing aggregate]:**
   - `61/61` misses already had their anchor delivered (`3/61` hard-limit pressure for misses vs `9/75` for finds), showing tool budget was not the primary recall bottleneck.
5. **$0 setup & tool audit (`operator 4562`; `4564`, `4576`, `4578`) [`RTC p7.37` | Opus 5.5 & DeepSeek 1214 | E2 fresh-A 80 packets & G1 private 8-PR set]:**
   - Measured real RTC tool friction: DeepSeek cursor continuations failed `5/6` `read_change` calls in E2 and `15/17` in G1 (`10/12` `read_change`, `5/5` `search_files`), while exact previously returned tokens with unchanged arguments succeeded `3/3` per model. Upper-proxy friction rounds were `6/348` Opus and `21/502` DeepSeek.
6. **Existing offline contract tests (`tests/text-tool-contracts`, `search-reliability`, `usage-search`, `six-tool-guidance`, `portable-tool-schemas`) and `PROMPT_TEMPLATE_WHY_LEDGER` (`prompt-builder.ts:124–160`) [deterministic offline]:**
   - Contract tests prove deterministic backend invariants against synthetic callers; they do not measure live model argument errors, cursor drops, or tool selection.

Retry ledger ([#673](https://github.com/0xPolygon/codegenie/issues/673#issuecomment-7915464709)): Plan 153 provides the per-family model benchmark that gates R4 (`find_usages`) and all tool-surface candidates in Plan 154.

### Assumptions and verification status

| Assumption | Evidence / Status | $0 verification / guard |
|---|---|---|
| Real tool friction (literal escaping, cursor drops, bounds errors) reproduces in short standalone tasks | **Partially supported** (`4576`, `4578`: DeepSeek 5/6 E2 & 15/17 G1 cursor failures, regex escapes); standalone reproduction rate is **untested** | Run `oracle.test.mjs` offline; report observed reproduction rate (`failures/3`) on the first `current` baseline run without requiring it to pass harness acceptance |
| Public-repo tasks (`codegenie`, `pi`) reflect tool-friction shapes seen on the private 8-PR set | **Untested** for shell/large-monorepo edge cases | Run the 7 private-repo seeds (`4578`) via `--cases <private-dir>` alongside the public suite |
| `LlmRunner.runText` + `onToolResults` captures exact post-packing deliveries | **Verified in code** (`llm-runner.ts:146`, `pi-runner.ts:1131–1142, 1203`) | `oracle.test.mjs` runs scripted positives and pre-packing-dropped negatives through the real runner and packer |
| Per-tool wins on short tasks transfer without hurting full-PR review | **Untested** (3961 shows harness shape can suppress review) | Plan 154 requires a full paired Stage 7→9 review screen on both models after Plan 153 |
| Short tool trials average ~2–4 R calls (~$0.05–0.09 Opus, ~$0.003–0.006 DeepSeek) | **Forecast** from E2 Arm A per-call rates (`$0.036`/call Opus, `$0.002`/call DeepSeek) | Reprice from a small authorized smoke trial before the full 4-surface Plan 154 campaign |

## Decision

Build a lightweight, rerunnable, deterministic per-tool model evaluation suite under `evals/tools/`, invoked by one command supporting one or multiple interleaved surfaces:

```bash
node evals/tools/run.mjs --models opus,deepseek --surfaces current,six [--family <name>] [--cases <dir>]
```

- Runs short, self-contained repository-navigation tasks against pinned public repositories (`evals/public/codegenie`, `evals/public/pi`, or a private `--cases <dir>` outside git) using the compiled `dist/` `RepositoryIndex`, `buildRepositoryToolDefinitions({ stage: 7, toolSurface })`, and `LlmRunner.runText` Stage 7 tool loop.
- **Stage scope:** Plan 153 measures tools under Stage 7 (`stage: 7`) options. Stage 9 uses the same builder without Stage 7's `find_symbol_mentions` strip; Stage 9 tool behavior is measured by Plan 154's paired review screen, not by Plan 153.
- Scores every trial deterministically (no human grading) on first-call validity, post-packing evidence actually delivered to the model, and exact answer correctness, at K=3 trials per case, model, and surface.
- Adds **nothing to `src/`**, introduces no new tunable constants or product flags, and runs on demand (not in default CI).
- Plan 153 is built in parallel with Plan 152 and **gates Plan 154** (selecting each tool family's winning variant across `current`, `six`, and candidate surfaces before any tool change enters a review screen or PR).

## Rejected alternatives

- **Judging tool surfaces only inside full PR review screens:** Too slow (~2 h) and expensive (~$200+) per iteration, and conflates tool ergonomics with bug recognition and Stage 9 verification.
- **Assuming `find_usages` or `six` wins without per-tool model measurements:** Directly contradicted by `#631` (Opus 8 `find_usages` vs ~340 `search_files`; `2/3` mirrored-module caller errors) and confounded pre-RTC `dev135`.
- **Adding a custom tool loop or mock tool adapter inside `evals/tools/`:** Risks drifting from production schema validation, result packing, cursor binding, and budget enforcement. Reusing compiled `dist/` tests the exact wire contract.
- **Requiring human grading or running in default CI:** Human grading prevents on-demand pre-merge checks; default CI would incur recurring provider spend and route sensitivity.
- **Using forced failure reproduction or "within binomial noise at K=3" as deterministic acceptance tests (architect-2 4581):** Neither is deterministic; acceptance uses scripted oracle positives and explicit negatives run through the production runner and packer, while trace-mined reproduction frequency is reported.

## Case schema and frozen invariants

Each case is a YAML file under `evals/tools/cases/<family>/<case-id>.yml` (or under `--cases <dir>` for private repositories kept out of git).

```yaml
id: literal-call-paren-01
family: literal_search        # task family (independent of tool name)
source: hand_written          # hand_written | trace_mined | control
repo: codegenie               # pinned repo key under evals/public/ (or local path in --cases)
base: <commit-sha>            # optional; required for diff tasks
head: <commit-sha>            # required pinned revision
assignment:                   # optional; required for diff tasks
  path: src/...
  hunkIds: ["<hunkId>"]
openingWitness:               # optional; required for reread-twin tasks
  path: src/...
  side: head
  lines: [10, 40]
task: >
  Find every committed line at head matching the literal text "foo(" under src/repo/.
  Return one path:line per line, sorted.
answerFormat: path_line_set   # path_line_set | line_range | exact_string | absence_check
evidenceKind: full_source     # full_source | packed_fact | absence_checked | rejected_control
expected:
  answer:
    - src/repo/example.ts:42
  evidence:
    - path: src/repo/example.ts
      side: head
      lines: [42, 42]
```

Frozen invariants per case (architect-2 4581, lead-dev 4602):
1. **Tool-name-independent task wording:** Tasks state *what* repository fact to find, never *which* tool to call, and wording is identical for both models and every tested surface.
2. **Pinned revisions, diff assignment, and opening witnesses:** Non-diff tasks pin `head`; diff tasks pin `base`, `head`, and assigned `path`/`hunkIds`; reread-twin tasks explicitly bind their opening witness ranges delivered before round 1.
3. **Identical budgets:** Every model and surface runs with the exact same Stage 7 normal-coverage `toolBudget` (`toolBudget("normal", "standard")` from `dist/pipeline/packet-builder.js`) and per-pass timeout.
4. **Post-packing evidence contract by case type (lead-dev 4602):** Because `LlmTextResult` returns only `text`, `finalizeReason`, and `investigationRounds`, the harness captures post-packing `LlmToolResultSummary` through `request.onToolResults` and binds it to the actual tool-result/request transcript (`llm-runner.ts:146`, `pi-runner.ts:1131–1142, 1203`). Evidence is scored strictly against what reached the model:
   - **`full_source`:** Complete line delivery covering the pinned `path@side:lines` (excerpts do not satisfy full-line delivery).
   - **`packed_fact`:** For manifest, path-discovery, and usage-location tasks where complete source ranges are unnecessary, a pinned key row/fact present in the visible packed tool output.
   - **`absence_checked`:** For absence/not-found tasks, checked scope and completion metadata (`scanComplete` / complete revision scope); empty output alone cannot certify absence.
   - **`rejected_control`:** For changed-selector or crossed-scope negative controls, explicit error/refusal code and unchanged scope distinct from source delivery.
   - **Revision equality:** Check actual `base` vs `head` observation on tool deliveries even when the answer strings on both revisions coincide.
5. **Valid alternate routes count:** Any sequence of tool calls on the active surface that satisfies the post-packing evidence contract and produces the exact expected answer passes.

## Case sources and task families

Target initial tracked suite: **~38–42 cases** across **8 task families** (adding a dedicated multi-name discovery family and three explicit cursor-continuation subcases per operator 4620 and lead-dev 4622):

| Task family | Hand-written (~4–5/family) | Trace-mined seeds (`4578`, re-authored on public repos) | Controls |
|---|---|---|---|
| Literal text & punctuation search | Exact calls with `(`, `{`, `[`, `.`, regex metachars | Literal punctuation failure seed | Valid POSIX ERE regex |
| Caller / usage lookup (single-symbol) | Unchanged callers, method calls, test-only callers, **same-name mirrored-module real-consumer disambiguation (#612: wrong module fails even with identical name & matching syntax)** | Unchanged call sites seed | Renamed / non-existent symbol (checked absence) |
| **Multi-name batched discovery (`#612`/`#631`, `4620`, `4622`)** | Locate multiple named call sites in one file/module (tool-neutral; e.g., pinned `codegenie@400d47f` seed in `src/pipeline/review-runner.ts` for `buildReviewPackets`, `promoteUncertaintiesForVerification`, and `dedupeRankAndComposeReview` at lines `301`, `340`, `387`, excluding imports — scripted `current` oracle uses one scoped `search_files` ERE alternation; valid alternate routes earn full answer credit) | Opus regex-alternation batching pattern (`#612`) | Near-name / mirrored-module call-site identity control (lexical match vs linked caller) |
| Bounded range & file reading | Exact lines A–B, base vs head revision, large file slice | Reread vs missing-source twin seed | Out-of-bounds / missing path |
| Enclosing symbol / definition | Enclosing declaration of line N, definition in another file | — | Symbol in syntax-less file |
| **Paged result continuation (3 subcases, `4620`, `4622`)** | Three explicit subcases: **(1) paged `search_files`**, **(2) `read_change` directory overview**, **(3) `read_change(path)` source**. Each subcase preflights the production-packed first page to prove the target row is actually omitted and a continuation is usable on both variants, then grades the next pinned row/side and successful continuation | DeepSeek directory, source & search continuation seeds (`5/6` E2, `15/17` G1 vs `3/3` exact-arg control) | Scripted exact token + unchanged selectors (positive control); changed-selector and wrong-revision typed refusals (negative controls) |
| Clipped diff & change manifest | Recover clipped diff row, list changed ranges | Assigned-source recovery seed | Crossed-scope refusal |
| Path discovery & globbing | Nested glob with braces, dotfiles, repo-relative scope | Repo-relative scope seed | Empty-match glob (checked absence) |

- Private-repo seeds (`4578`, `0879b0dc…`) stay in a private directory and execute unchanged via `--cases <private-dir>`. Their structural failure patterns are re-authored on pinned public repos (`evals/public/codegenie`, `evals/public/pi`) for the tracked `evals/tools/cases/` suite.
- `reviewer` authors and verifies the deterministic answer keys and expected post-packing evidence against the pinned checkouts before the first paid run.

## Harness design, interfaces and files

No files in `src/` are modified or added. All code lives under `evals/tools/` (plus one tracked shared HTTP/1.1 meter module under `evals/runner/`):

| File | Role |
|---|---|
| `evals/tools/run.mjs` | CLI entry point (`--models`, `--surfaces`, `--family`, `--cases`, `--k 3`, `--out`). Loads compiled `dist/`, verifies repo checkout SHAs, builds pinned `RepositoryIndex`, interleaves K=3 trials across models and surfaces via `LlmRunner.runText` with `onToolResults` transcript binding, meters spend, and records repo checkout, built `dist`, case and surface digests, draw IDs, output ceilings, effort, and routes in output. |
| `evals/tools/loader.mjs` | Parses and validates YAML cases, resolves pinned checkouts (`evals/public/*` or `--cases`), and fails closed on dirty or mismatched SHAs. |
| `evals/tools/checkers.mjs` | Deterministic scorers for `path_line_set` (recall & precision), `line_range`, `exact_string`, and `absence_check`, plus post-packing evidence verification (`full_source`, `packed_fact`, `absence_checked`, `rejected_control`, `base` vs `head` check) and `firstCallValid` inspection. |
| `evals/tools/oracle.test.mjs` | Offline zero-spend acceptance test (`node --test evals/tools/oracle.test.mjs`) driving a scripted adapter through the **production `LlmRunner.runText` and result packer** so both positives and negatives detect pre-packing false credits. |
| `evals/runner/http1-meter.mjs` | Tracked, privacy-clean shared HTTP/1.1 provider meter (exact reviewed bytes from `37d321ff` plus the clean-EOF Inferact fix, reusing `evals/runner/ledger.mjs` conventions without any private paths or settings) so `evals/tools/run.mjs` is self-contained inside git. |
| `evals/tools/cases/**/*.yml` | Tracked public-repo YAML cases and answer keys. |

Reused directly from compiled `dist/`:
- `buildRepositoryIndex` (`dist/repo/repository-index.js`)
- `buildRepositoryToolDefinitions({ stage: 7, toolSurface, ... })` (`dist/llm/tool-definitions.js`)
- `createPiRunner` / `LlmRunner.runText` (`dist/llm/pi-runner.js`)
- `toolBudget` (`dist/pipeline/packet-builder.js`)

## Metrics, K=3 rule and deterministic acceptance

### Metrics recorded per `model × family × surface` (and per case)
1. **Answer correctness** (exact match or set F1 = 1.0, plus set recall/precision for `path_line_set` — in mirrored-module caller tasks, distinguishes listing lexical matches from identifying the real consumer so wrong-module matches fail even with identical names and syntax).
2. **Post-packing evidence delivered** (exact match to case `evidenceKind` and `base`/`head` revision).
3. **First-call validity** (no schema/invalid-args error on round 1).
4. **Trial-level invalid-argument / schema error rate** (`trials with ≥1 error / all trials`, distinct from raw error counts so extra calls never dilute the rate), plus raw error counts by code (`invalid_args`, `invalid_search_regex`, scope errors) and **continuation failure taxonomy** (scoring **absent-cursor**, **transcribed/corrupted-cursor**, and **changed-selector** errors separately per `lead-dev 4622`).
5. **Empty or misleading result count** (0-match or truncated/omitted results requiring retry).
6. **Retries** (repeated or corrected calls after an error or empty result).
7. **Rounds and tokens to answer** (compared strictly on the actual paired successful `(case, draw)` intersection across surfaces; zero overlap is treated as **inconclusive** for a family change), **single-invocation multi-hit delivery** (for the multi-name discovery family: whether one tool call produced useful evidence for all requested names, reported alongside total rounds and exact answer), and **actual tool uptake distribution** (diagnostic only — separates availability from usage per `#612`/`#631`, never penalizes a valid alternate route).
8. **Wrong-tool choice rate (diagnostic only, stratified by family, model, and surface; `reviewer 4648/4654`, `operator 4649`, `architect-2 4650`):**
   - Primary denominator: **trials with an off-route first tool choice / trials issuing a tool**, with **no-tool trials reported separately**, using predeclared acceptable first-step operations per case (including legitimate navigation or paging).
   - Companion denominators: total off-route tool calls / total tool calls and trials with ≥1 off-route call / all trials.
   - Any valid alternate route that actually advances toward or satisfies the case's pinned post-packing evidence is credited as allowed (never counted as wrong-tool); wrong arguments to a suitable tool stay in metric 4 (argument/schema errors). Diagnostic only, not a selection gate while correctness remains the gate.

### K=3 rule
- Every case runs **3 independent trials** per `(model, surface)` with interleaved surface dispatch across all listed `--surfaces` so provider drift hits surfaces symmetrically.
- Report `successes / 3` per case and pooled per task family.
- **Failed trials** (timeouts, length stops, empty answers, exhaustion failures) stay in every denominator and score `0`. Infrastructure-invalidated pairs are replaced once on all compared surfaces; a pair still invalid after replacement stays **inconclusive** and cannot supply a pass or win at the family gate.

### Deterministic acceptance for Plan 153 itself ($0, before any paid run)
1. **Oracle positives (through production runner + packer):** Every case in `evals/tools/cases/` passes (`answer = pass`, `evidence = pass`) when driven by a scripted adapter through `LlmRunner.runText` and the real production tool executors/packer on the pinned checkout.
2. **Explicit negatives (through production runner + packer):** Every checker fails closed on scripted negative mutations:
   - **wrong answer** (missing/extra `path:line`, wrong range, wrong string);
   - **wrong revision** (observed `base` when `head` is required, or vice versa, even if strings match);
   - **incomplete or pre-packing-dropped source** (correct final text without post-packing delivery of the pinned evidence, or empty output for `absence_checked`).
3. **Trace-mined reporting:** On the first paid baseline run against `current`, report the observed reproduction frequency (`failures / 3` per model) of each trace-mined pattern. Reproduction is reported, not required as a harness gate.

## How Plan 154 and future tool PRs consume Plan 153

- **Plan 154 selection gate (per task family and model, against `current`):**
  - Total correctness (`answer && evidence`) non-inferior, with failed trials kept in denominators and unresolved infrastructure pairs kept inconclusive;
  - Trial-level invalid-argument / schema error rate (`trials with ≥1 error / all trials`) no worse (with raw error counts reported alongside);
  - Rounds to answer no worse on the actual paired successful `(case, draw)` intersection (zero paired overlap is inconclusive for a family change);
  - **Tie rules (aligned with Plan 154 and architect-2 4607):**
    - **Incumbent stays on ties** for variants that change behavior or add a tool (e.g., `find_usages`, `read_range` variant, cursor errors);
    - **Consolidation wins ties on both models** where the candidate removes a duplicate tool (the symbol and diff families), because deleting code at equal quality is the owner's standing preference;
  - After selecting per-family winners, rerun the full assembled surface through Plan 153 on both models before Plan 154's review screen.
- **Ongoing tool PR hygiene:** Run `node evals/tools/run.mjs --models opus,deepseek --surfaces <surface>` on demand before any tool PR merges, pasting the aggregate summary table in the PR body.

## Build order, cost and owners

### Build order (parallel with Plan 152)
1. **Harness, tracked meter & checkers (`lead-dev-2`, ~3–4 h):** Implement `evals/runner/http1-meter.mjs` and `evals/tools/{run,loader,checkers,oracle.test}.mjs` reusing `dist/`.
2. **Public cases & keys (`lead-dev` + `reviewer`, ~2–3 h):** Author ~35–40 public-repo YAML cases (including public re-authorings of the 7 `4578` seeds, controls, and `#612` mirrored-module caller cases) + private `--cases` mirror for internal checks.
3. **Offline acceptance (`lead-dev-2` + `lead-dev`, $0):** Run `node --test evals/tools/oracle.test.mjs` verifying 100% oracle positives and 100% wrong-answer / wrong-revision / incomplete-source negatives through the production runner/packer, plus zero network calls in dry-run.
4. **Small smoke trial & reprice, then baseline run (paid, after owner sign-off):** Reprice from a small authorized smoke trial, then run `current`, `six`, candidate, and assembled validation at K=3 to feed Plan 154.

### Cost and wall-time forecast (unverified forecast from E2 Arm A rates: Opus `$0.036`/R-call, DeepSeek `$0.002`/R-call; repriced after smoke trial)
- Per short tool trial (~10–12 KB prompt, 2–4 R calls): **Opus ~$0.05–$0.09**, **DeepSeek ~$0.003–$0.006**.
- **Two-surface comparison** (40 cases × K=3 × 2 models × 2 surfaces = 240 trials/model): **Opus ~$12–$22 + DeepSeek ~$1–$2 = ~$13–$24**.
- **Each additional surface pass** (e.g., `candidate` and `assembled` validation for Plan 154): **~$7–$12**; full 4-pass Plan 154 campaign (`current` + `six` + `candidate` + assembled) is **~$27–$48** before rerun reserves (Plan 154 budgets ~$40–$60).
- **Single-surface PR regression check:** **~$7–$12**.
- **Wall time (unverified forecast):** ~3–5 min per two-surface run at 6 Opus / 10 Inferact slots if Opus averages ~1.1–3.8 s/call across 480–960 calls; slower service times scale linearly and will be calibrated on the smoke trial.

## Risks and verification gaps

- **Public-repo transferability:** Public repos (`codegenie`, `pi`) may not reproduce every private-repo failure mode (e.g., shell scripts or large monorepo directories). Running the private `--cases` directory alongside the tracked public suite closes this gap without leaking private data into git.
- **K=3 variance on borderline prompts:** Three trials per case have wide binomial intervals per single case; gating on pooled per-family totals across ~5 cases (~15 trials/family/model) stabilizes the signal while keeping runs cheap.
- **Stage 7 vs Stage 9 tool conditions:** Plan 153 tests tools under Stage 7 options and short prompts without 33 KB packet distraction. Plan 154 therefore still requires a full paired Stage 7→9 review screen before shipping.
