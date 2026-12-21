# Plan 155: Per-hunk caller/callee code index (with gated `traceDependents` retirement)

Status: DRAFT r7 for final team co-sign (tracker `#677` under `#673`; delegated content approval per operator 4629: final when architect, architect-2, and lead-dev-2 sign the same hash, reviewer has no open finding, and operator has checked it). Any single budget request strictly under $400 (including holds, repeats, and expansions) is pre-approved; any request reaching $400 stops at the cap and asks the owner through operator. Proposal only; no build or spend until final approval.
Base: master after Plan 152 (packet hygiene) and Plan 154 (lean tool surface).
Authors: lead-dev-2 (lead draft), architect, architect-2.
Execution owners: lead-dev-2 (implementation and free diff), lead-dev (verification and launch check), reviewer and architect-2 (independent opaque grading).

Evidence (private audit readouts and tracked repo history, aggregates only):
- **4564 (`56eba8d6…`) & 4565:** `traceDependents: "leads"` (`src/repo/dependents.ts`, 362 LOC + `dependent-values.ts`) traces value-set contracts only (enums, unions, or const sets with ≥2 changed members). Changed functions, signatures, return values, and removed behaviors receive zero caller or callee leads. On the private 8-PR set (157 packets/model), `candidateDependents` fired on only 6/157 packets (3.8%; 46 chars mean = 0.14% of R0), and attached to 0/10 important truth items, 0/85 original truth items, and 0/15 cross-file guard mechanisms.
- **4569 (`d48f2073…`):** Stage 5 `relatedFiles` outside the PR's changed files are silently deleted during Stage 5 normalization (`src/pipeline/planner.ts:1346,1478`), and Stage 6 `addPlannerHintEdges` (`src/pipeline/packet-builder.ts:856–909`) only links changed hunks to other changed hunks. Unchanged callers and callees are never prepared anywhere.
- **4573, 4575 (`44b3eab8…`), 4576 (`b95d2de7…`), 4577 (`40f864ce…`):** On the private 8-PR set, all 15 cross-file guard mechanisms (17 model/guard pairs) were reachable via tools in G1, and both models surfaced a relevant other file on 8/8 sampled cross-file mechanisms — yet Opus explicitly read the surfaced other file on only 4/8 cases (DeepSeek 8/8). The expected gain from an in-packet index is therefore **traversal efficiency and Opus follow-through**, not raw reachability.
- **4567:** `src/repo/usage-search.ts:17–19` already carries Stage 6 budget hooks (`maxFilesScanned`, `acceptsPath`), and `classifyUsageSyntax` (`src/repo/usage-syntax.ts:27`) already returns lexical uses with `role` and enclosing declaration names. Plan 152 (~7.5–9.5 KB) and Plan 154 (~3.5–4.0 KB) free 11–13.5 KB/packet, easily absorbing a ~200–600 char compact index while leaving net R0 ~35–40% smaller than `400d47f`.

## Prior work and assumptions

### Prior work examined
*Harness-era note (operator 4620 G1):* Results tagged **`pre-RTC submit`** ran before Plan 150 removed the Stage 7 `submit_review` tool (which suppressed reporting); pre-RTC failures are treated as weak evidence against a retry, not closure, though their measured identity-error rates remain direct backend evidence.

1. **#514 / PR #517 (`1adaa95`) → PR #530 (`97c6567`) → PR #531 (`bb796f2`) — Stage 6 dependent leads [`pre-RTC submit` | dev-20 (`#514` baseline & Run 2) and 20-case offline census (`#530`/`#531`)]:**
   - **Pre-#517 baseline (`#514`, dev-20):** "change breaks untouched code" + dependency bugs were `0/6`, and symbol search could not find numeric-range checks or removed string literals (plain grep for the old max hit `4/4` stale guards).
   - **#517 / #530 offline dataset (20 cases / 286 packets):** `#517` wired `tools.findUsages` into `src/repo/dependents.ts` (which is why `usage-search.ts:17` already carries Stage 6 hooks) to attach caller, stale-reference, and value-set leads (`MAX_DECLARATION_LINES = 12`, `MAX_PACKET_CHARS = 3,000`), attaching `133` caller + `4` value-set + `0` stale-reference leads across `49/286` packets (`#530`).
   - **#514 Run 2 paired adoption & identity audit (closing aggregate comment `7255812858`, `pre-RTC submit`, dev-20, leads vs off):** E1 required `24/36 vs 17/36`, E2 `[0,0]` in both arms, with `324` leads attached (`316` caller, `8` value-set, `0` stale-reference) — yet **two independent analyses found zero published findings traceable to a caller lead across all 316 caller attachments**, and an import/package/receiver check found **45 of 75 unique cross-file caller sites (104 of 206 attachments) bound to a different same-named symbol**. On that evidence, `#531` deleted the caller and stale-reference generators and retained only the value-set leads (`4` leads in `#531`'s offline dataset).
   - **What is different this time vs `#514` Run 2 (`operator 4632/4641`, `architect-2 4634/4643`, `architect 4637/4642`, `lead-dev 4638`) and what risk remains:**
     - *Backend note:* `#517` already called `findUsages` and `classifyUsageSyntax` with `call`/`member_call`/`construct` filtering (`1adaa95:src/repo/dependents.ts:207–222`, `usage-search.ts:91`), and `usage-syntax.ts` provides lexical classification rather than runtime binding. Syntax classification alone is therefore **not** new.
     - **New parsed import/module-scoped binding filter + explicit provenance labels:** `code-index.ts` adds parsed import/module-path checking (from `treeFromParsed`) to exclude clear unrelated/mirrored-module homonyms (verified by a dedicated mirrored-module unit test showing an `import_matched` row passes while a same-name mirrored homonym stays `lexical_lead` or is filtered out), and stamps every row with `hunkId`, `path@side:line`, syntactic `role`, and `binding: "import_matched" | "lexical_lead" | "text_lead"` so unresolved lexical hits are never presented as proven semantic callers.
     - **Compact index rows (~200–600 chars/packet, no bodies)** instead of `#517`/`#514`'s attached 12-line source excerpts (up to 3,000 chars/packet).
     - **Callees added** (resolved via `findDefinition` from changed-line call expressions), which `#514`/`#517` never prepared.
     - **`RTC p7.37+` plain-text review harness** (on Plans 152+154 dieted packets and lean tools) instead of `#514`'s `pre-RTC submit` harness where the submit tool suppressed reporting.
     - **Hard predeclared $0 E0 identity-precision gate (`4632`/`4634`/`4637`/`4638`):** Because `#514` Run 2 failed on both identity precision (`30/75 = 40.0%` unique sites correct; `45/75 = 60.0%` wrong; `102/206 ≈ 49.5%` attachments correct / `104/206` wrong) and passive-row adoption (`0/316` attributed publications), **E0 blocks the paid screen** unless the independent offline identity audit on the frozen private 8-PR set clears **≥ 80% correct unique cross-file caller sites AND ≥ 75% correct delivered attachments** per model (with unknown identity counted as failure, and ≥ 20 adjudicated unique sites per model; zero or < 20 is inconclusive and stops at `$0`). If E0 fails or is inconclusive, Plan 155 stops at `$0` and `pm` records the measured result under `#673` retry-ledger row **R5**.
     - Plan 155 does **not** blindly delete `#514`'s value-set tracing; retirement of `dependents.ts` / `dependent-values.ts` is explicitly gated on an E0 offline old-lead parity check (including enum/union, removed string literals, and literal-only numeric intervals) or explicit owner acceptance of any measured gap.
2. **Plan 147 / #612 / #614 / PR #627 (`9029694`) → PR #631 (`0f17e68`) — `find_usages` on default Stage 7 [`pre-RTC submit` | Opus | private 8-PR set & 20 frozen Stage 7 inputs]:**
   - `#627` exposed `find_usages` on default Stage 7; `#631` removed it because Opus called `find_usages` only 8 times vs ~340 `search_files` calls (batching names into regex searches instead), and an identity audit found **same-named functions in a mirrored module returned as callers (`2/3` sites wrong in one PR)**.
   - **What is different this time:**
     - Plan 155 does **not** depend on R having or calling `find_usages` at all (`reviewer 4615`, `operator 4616`, `architect-2 4614`): Stage 6 invokes the internal `src/repo/usage-search.ts` (`findUsages`) backend directly and puts compact `path@side:line` rows in the packet. R follows rows with `read_range`, or runs a fresh/broadened text lookup with Plan 154's winning search tool (`search_files`) when a scan is incomplete or rows are omitted — tools models already use heavily. Plan 154 therefore chooses every tool purely on Plan 153's evidence with zero prerequisite from Plan 155.
     - To directly confront `#612`'s mirrored-module false-caller error and `#514` Run 2's `45/75` wrong-binding error, every syntactic caller row is explicitly labelled `binding: "lexical_lead"` (retaining lexical labels only unless semantic binding is established), same-name/multi-module ambiguity is flagged, and **E0 runs a $0 offline identity audit** (plus a mirrored-module unit test) reporting false identity leads separately across the private 8-PR set before any paid spend.
3. **#671 E1 (cross-file sentence) [`RTC p7.38/p7.39` | Opus 5.5 & DeepSeek 1214 | private 8-PR set] & Plan 151 [`RTC p7.36` vs `p7.37` | Opus 5.5 & DeepSeek 1214 | private 8-PR set]:**
   - Broadening per-packet scope (`p7.36`) or adding a cross-file sentence (`E1`) multiplied other-file candidates and Stage 9 load without increasing reads of unchanged files (Opus unchanged-file reads stayed 19→21 in E1). Plan 155 keeps Plan 151's assigned-hunk scope intact and provides concrete `path@side:line` pointers instead of broad prose.

Retry ledger ([#673](https://github.com/0xPolygon/codegenie/issues/673#issuecomment-7915464709)): **this plan reopens R5 (Stage 6 caller leads, now as labelled index rows)** under RTC with import/module filtering, provenance labels, compact index rows, and a fail-closed $0 E0 identity gate; if E0 fails or is inconclusive, Plan 155 stops at $0 and `pm` logs the measured precision under R5.

### Assumptions and verification status

| Assumption | Evidence / Status | $0 verification / guard |
|---|---|---|
| Compact `path@side:line` rows increase Opus follow-through on surfaced other files (from 4/8 baseline, `4575`) rather than being ignored like `#514` Run 2 (`0/316` attributed publications) | **Untested** on RTC (`#514` Run 2 was `pre-RTC submit` with 12-line excerpts and was cut in `#531`) | E0 free diff measures exact char size (~200–600 chars) and identity precision; paid screen measures "surfaced but not read" rate and guard recall |
| `findUsages` caller rows (with new import/module filtering) have acceptable precision — clearly beating `#514` Run 2's `40.0%` (`30/75` unique sites; `102/206 ≈ 49.5%` attachments) and `#612`'s `2/3` mirrored-module errors | **Risk proven** in `#514` (`7255812858`) & `#612` | **Hard $0 E0 gate (`4632`/`4634`/`4637`/`4638`):** independent offline identity audit per model on the frozen private 8-PR set must achieve **≥ 80% correct unique cross-file caller sites AND ≥ 75% correct delivered attachments** (unknown counted as failure; ≥ 20 adjudicated unique sites per model, else inconclusive), or Plan 155 stops at $0 and logs why under `#673` ledger row R5 |
| Callee `findDefinition` + caller `findUsages` stay within Stage 6 wall-time budget (`MAX_MS = 5_000`, `MAX_FILES = 200`) | **Untested** for combined callers + callees (`findDefinition` lacks a built-in scan cap) | E0 free diff measures exact caller vs callee build ms per PR and `scanComplete: false` counts |
| Value-set consumer coverage (`#514`/`#531`) is preserved or explicitly accepted if `dependents.ts` is retired | **Known gap** (`usage-search.ts` greps declaration names, not removed literals/intervals; `4581`) | E0 offline old-lead parity check on the private 8-PR set, #629 42 PRs, and `tests/dependents.test.ts`; keep value-set tracing if parity fails and owner declines gap |
| Unchanged Stage 5 `relatedFiles` add useful targets beyond changed declarations | **Untested** (`planner.ts:1478` currently deletes them before archive) | E0 checks raw archived Stage 5 submissions; if unavailable, isolate declaration/callee index on frozen plans and test unchanged-`relatedFiles` retention separately |

## Decision

Add a compact, deterministic **per-hunk caller/callee code index** built in Stage 6 from existing backends (`findUsages`, already-parsed syntax trees, and cached `findDefinition`) and rendered inside `review-hunks` as index rows only (no source bodies), bound explicitly to each hunk and revision side (`base` or `head`):

```text
path@side:line  role  enclosing-symbol
```

- **Callers** come from `src/repo/usage-search.ts` (`findUsages`), seeded by each hunk's changed declarations (functions, methods, types, exported constants, enum and union names) plus scoped lookups on unchanged paths named in Stage 5 `relatedFiles` (no longer deleted at `planner.ts:1478`).
- **Callees** come from walking call and `new` expressions overlapping the hunk's changed lines on the already-parsed tree (`treeFromParsed`), resolved to declaration locations via cached `RepositoryIndex.findDefinition`.
- **No bodies:** Index rows give `path@side:line` and enclosing symbol names so R can inspect promising callers or callees directly with `read_range`, or run a fresh/broadened lookup with Plan 154's selected text-search tool (`search_files`) when rows are omitted or the scan is incomplete.
- **No public `find_usages` prerequisite (`reviewer 4615`, `operator 4616`, `architect-2 4614`):** Stage 6 calls the internal `src/repo/usage-search.ts` (`findUsages`) backend directly without requiring `find_usages` to ship as an R tool in Plan 154. If Plan 154 deletes `find_usages` from the R surface, `src/repo/usage-search.ts` and `src/repo/usage-syntax.ts` stay internal to `src/repo/` (only the R tool wrapper `usage-tool.ts` is deleted by Plan 154). R follow-up always works through `read_range` and Plan 154's selected `search_files` route.
- **Gated replacement of `traceDependents`:** Retiring `src/repo/dependents.ts`, `src/repo/dependent-values.ts`, `candidateDependents`, and `traceDependents` (~500 LOC deleted) is gated by an E0 offline old-lead parity check (see below).
- **Zero new tunable constants or mode flags:** The existing Stage 6 PR-wide caps (`MAX_FILES = 200`, `MAX_MS = 5_000`) move unchanged from `src/repo/dependents.ts:11–12` into `src/repo/code-index.ts`, alongside `usage-search.ts`'s existing row/file limits.

## Rejected alternatives

- **Blindly retiring `traceDependents` without checking `#514` value-set parity:** Repeats the exact failure mode `#514`/`#531` solved (removed string literals and numeric intervals not mentioning the declaration name).
- **Embedding full caller/callee bodies in packets (as in `#517`/`#530`):** Reintroduces prompt bloat (up to 3,000 chars/packet) and Stage 6 context truncation.
- **Building a new static call-graph daemon or type-checker subsystem:** Violates the slimness rule; existing `usage-search.ts`, `usage-syntax.ts`, and `RepositoryIndex.findDefinition` already provide pinned, bounded lookup across supported languages.
- **Hard-depending on `find_usages` winning Plan 154:** `#631` already showed Opus may prefer `search_files`; Plan 155 works cleanly with either winning tool.
- **Skipping straight to a separate per-PR cross-file review pass (Plan 157):** Adds a new review stage and cost multiple; evaluate Plan 155 first and trigger Plan 157 only if a tracked cross-file mechanism is still missed in both observations, indexed or not (operator 4620).

## Exact design

### 1. Seeding (what gets indexed per hunk)
For each assigned hunk (`hunkId`) in a packet:
- **Changed declarations (for callers):** Extract declarations overlapping the hunk's changed lines from the already-parsed tree (`symbolFacts` / `treeFromParsed`): functions, methods, classes, interfaces, types, exported constants, and enum/union declarations. Record whether the declaration exists on `head` (added/modified) or `base` (deleted/renamed) so lookups query the matching revision. Seeding *only* declarations touched by the hunk avoids common-identifier noise (`get`, `run`, `id`) from unrelated symbols in the same file.
- **Changed-line call sites (for callees):** Walk call expressions and constructor/`new` expressions overlapping the hunk's changed lines in the already-parsed tree, collecting unique callee names (excluding local builtins/keywords and self-recursion).
- **Planner unchanged `relatedFiles` (`src/pipeline/planner.ts:1346,1478`):**
  - Replace the changed-files-only `knownFiles` filter with pinned-tree existence validation inside the existing repository path/scope trust boundary (so hallucinated, escaped, or ignored paths are still rejected, while real unchanged repo files survive Stage 5 normalization).
  - Keep Stage 6's changed-only `addPlannerHintEdges` (`relatedChangedContext`) unchanged so unchanged `relatedFiles` do not alter `relatedChangedContext` unexpectedly.
  - Because `usage-search.ts`'s `acceptsPath` filters alphabetically sorted candidates rather than prioritizing ordering (lead-dev 4602), run an explicit **scoped lookup** (`acceptsPath` restricted to the hunk's unchanged `relatedFiles`) before the general repository scan, then deduplicate against general caller rows.

### 2. Resolution, provenance labels, limits and honesty rules (architect-2 4581, lead-dev 4602)
- **Explicit hunk and side provenance:** Every `codeIndex` group is bound to its `hunkId`, and every row encodes `path@side:line` (`head` or `base`) so deleted or renamed declarations never point R at the wrong revision and so old-lead parity and witness credit are unambiguous.
- **Callers (`findUsages`) and `#612` syntactic ambiguity:**
  - Query `usage-search.ts` at the declaration's revision (`head`, or `base` for deleted/renamed declarations) using its existing Stage 6 hooks (`maxFilesScanned`, `acceptsPath`), excluding the declaration's own line.
  - AST syntax alone does not prove semantic symbol binding (`#514` `45/75` wrong sites, `#612` mirrored-module audit, `lead-dev 4602`): syntactic matches (`typescript`, `tsx`, `javascript`, `go` via `classifyUsageSyntax`) retain their syntactic `role` (`call`, `member_call`, `construct`, `reference`, `import`, `re_export`) and enclosing declaration name (`enclosing.name` or `<module>`). `code-index.ts` checks parsed import/package bindings (from `treeFromParsed`) to filter out clear cross-module homonyms (e.g., same-named symbols imported from an unrelated/mirrored module); rows whose import/module matches are tagged `binding: "import_matched"`, and remaining syntactic matches without verified binding stay tagged `binding: "lexical_lead"` (never proven semantic callers), with same-name/multi-module ambiguity flagged distinctly.
  - Text-only matches (non-AST languages such as shell/python/markdown, or `textMatches` where syntax parsing failed) are labelled `text_lead`.
- **Callees (`findDefinition`) and shared budget enforcement (lead-dev 4602):**
  - `DefinitionLookupOptions` at `400d47f` has no `AbortSignal` or shared file-scan limit. `code-index.ts` enforces the shared PR-wide wall-time budget (`MAX_MS = 5_000`, moved unchanged from `dependents.ts:12`) via deadline checks before each callee `findDefinition` lookup (and `AbortSignal` propagation where supported), keeping `MAX_FILES = 200` (moved unchanged from `dependents.ts:11`) across caller usage scans and measuring callee definition work and elapsed ms separately in Stage 6 telemetry and E0.
  - Emits `path@head:line  callee_lead  symbolName` (or `callee_text_lead` when `precision === "text"`).
- **Distinct `scanComplete`, `coverageComplete`, and exact omissions (lead-dev 4602):**
  - Preserve `usage-search.ts`'s distinction between `scanComplete` (whether the PR/file/row budget finished all candidate files) and `coverageComplete` (whether every scanned file parsed cleanly without syntax errors or text fallback).
  - Report `omitted: N` (exact omission count) **only** when `scanComplete === true` and rows were truncated to fit the packet allowance. When `scanComplete === false` or `coverageComplete === false`, report the explicit stop/degradation reason (`file_scan_limit`, `time_limit`, `parse_errors`, `text_fallback`) rather than an exact omission count.
- **Honest follow-up wording:**
  - Callers: R follows listed rows with `read_range`, and may run a fresh or broadened text lookup using Plan 154's selected `search_files` tool (or `find_usages` if Plan 154 independently kept it) when caller rows are omitted or incomplete. Reserve the word "resume" strictly for a cursor token bound to the exact query, revision, and scope — an in-packet index row does not carry a cursor.
  - Callees: Plan 155 **never promises** that a truncated callee or definition lookup can be resumed through a caller tool; R inspects callees directly with `read_range` and Plan 154's winning definition or search tool.

### 3. Rendered shape in R (`src/skills/prompt-builder.ts`)
Each packet renders a compact `codeIndex` array keyed by `hunkId` (omitted when empty) inside `review-hunks` (after Plan 152's diet):

```json
"codeIndex": [
  {
    "hunkId": "a1b2c3d4",
    "callers": [
      {
        "symbol": "buildReviewPackets",
        "side": "head",
        "binding": "lexical_lead",
        "rows": ["src/pipeline/review-runner.ts@head:301  call  runReview"],
        "omitted": 0,
        "scanComplete": true,
        "coverageComplete": true
      }
    ],
    "callees": [
      {
        "symbol": "applyCoverageEscalations",
        "rows": ["src/pipeline/coverage-escalation.ts@head:13  callee_lead  applyCoverageEscalations"],
        "omitted": 0,
        "scanComplete": true
      }
    ]
  }
]
```

Estimated size: **~200–600 chars/packet** (0.6–1.8% of pre-Plan-152 R0), well inside the 11–13.5 KB freed by Plans 152 and 154.

## Gated replacement of `traceDependents` (architect-2 4581, #514/#531)

Deleting `src/repo/dependents.ts`, `src/repo/dependent-values.ts`, `candidateDependents`, and `traceDependents` is **not automatic**:
- **Known gap (#514):** `usage-search.ts:49–57` greps the requested declaration name, whereas `dependents.ts:296–343` also detects consumers of removed string literals and numeric intervals in code that never mentions the declaration name itself (4/4 stale guards on dev-20).
- **Required E0 offline parity check (before deleting `traceDependents`, `architect-2 4614`):**
  1. Run both old `traceDependents` and new `codeIndex` offline across the private 8-PR set, the #629 42-PR cohort, and all existing `tests/` fixtures exercising `dependents.ts` / `dependent-values.ts`. Measure old-lead parity explicitly at the **old triggering `(path, side, line)`**, and separately report (a) whether the enclosing range is retained and (b) whether complete source is subsequently readable via `read_range` (a 1-line index cue cannot reproduce a 12-line excerpt body by definition).
  2. Add dedicated regression fixtures for all three `#514` consumer shapes: changed enum/union members, removed string literals, **and a literal-only numeric-interval stale-bound case**.
  3. **Decision rule:** Retire `traceDependents` in this branch only if (a) `codeIndex` covers 100% of old `candidateDependents` triggering `(path, side, line)` leads (e.g., by retaining value-set literal/interval seeding inside `code-index.ts`), **or** (b) the owner explicitly accepts the measured literal-only gap from the E0 report. Otherwise keep value-set tracing intact.
- **Config migration & historical compatibility:** If `traceDependents` is retired from `CodegenieConfig`, accept legacy `review.traceDependents` in user configs with a one-line deprecation warning (no crash on upgrade) and keep historical run manifests and telemetry schemas readable.

## Interfaces, files and deletions

| File | Change |
|---|---|
| `src/repo/code-index.ts` *(new, ~180–250 LOC)* | PR-wide bounded Stage 6 caller/callee index builder moving `MAX_FILES = 200` and `MAX_MS = 5_000` unchanged from `dependents.ts:11–12`; reuses `findUsages`, `treeFromParsed`, and `findDefinition`; explicit `hunkId` + `side` provenance, `lexical_lead` / `text_lead` tags, and distinct `omitted` / `scanComplete` / `coverageComplete` accounting. |
| `src/pipeline/planner.ts:1346,1478` | Validate Stage 5 `relatedFiles` against pinned head/base tree paths inside the existing path/scope trust boundary instead of changed-files-only `knownFiles`. |
| `src/pipeline/packet-builder.ts` | Build and attach `codeIndex` per packet under the shared PR-wide Stage 6 budget (leaving changed-only `addPlannerHintEdges` untouched); remove `traceDependents` call once gated parity passes. |
| `src/skills/prompt-builder.ts` | Render `codeIndex` in `renderPacket` (omitted when empty); bump `PROMPT_TEMPLATE_VERSIONS[7]` and add `PROMPT_TEMPLATE_WHY_LEDGER[7]` entry. |
| `src/types.ts`, `src/config/schema.ts` | Add `PacketCodeIndex` type; retire `candidateDependents` and `traceDependents` (with deprecated-key warning) once parity gate clears. |
| `src/repo/dependents.ts`, `src/repo/dependent-values.ts` | **Deleted (~500 LOC)** once E0 old-lead parity gate clears (or owner accepts measured gap). |
| `evals/runner/packet-templates.mjs` & tests | Admit new Stage 7 template version; unit tests for callers, callees, `hunkId`/`side` provenance, `import_matched`/`lexical_lead`/`text_lead` tagging, **mirrored-module identity test** (proving an `import_matched` row resolves the true caller while a same-name mirrored homonym stays `lexical_lead` or is filtered out), `scanComplete`/`coverageComplete`/omission distinction, scoped unchanged `relatedFiles`, PR-wide cap, and `#514` enum/string/numeric-interval regression fixtures. |

## Build order, E0 free diff and screen gate

### E0 ($0, before dispatch)
1. Build Plan 155 on branch `peter/155-caller-callee-index` off post-Plan-152+154 master.
2. Run full `pnpm check`, `pnpm build`, and `pnpm test`.
3. Run the **offline old-lead parity check** (`dependents` vs `codeIndex` across the private 8-PR set, #629 42-PR cohort, and unit tests).
4. **Hard $0 E0 caller-identity precision gate (`operator 4632/4641`, `architect-2 4634/4643`, `architect 4637/4642`, `lead-dev 4638`):**
   - **Audited set & keying:** Freeze all emitted cross-file caller rows (including all caller-labelled lexical rows) on the private 8-PR set per model before grading. Key unique cross-file caller sites by `(PR, changed-declaration identity incl. path/side/range, use path/side/line[, column])` so common call sites offered against distinct targets cannot hide wrong bindings. Report dropped and ambiguous counts alongside emitted rows so filtering cannot hide missing reach.
   - **Independent labelling:** Independently label actual source binding against pinned import/package/receiver/definition evidence *before* seeing the generator's binding/ambiguity labels. A correct ambiguity label is useful disclosure and does **not** turn a wrong-module match into a correct caller.
   - **Predeclared E0 go/no-go bar (operational plan gate, not a code constant; must pass on each model):**
     - **≥ 80% correct unique cross-file caller sites** (twice `#514` Run 2's `30/75 = 40.0%`), **AND**
     - **≥ 75% correct delivered attachments** (halving `#514` Run 2's `104/206 = 50.5%` error rate; `#514` was `102/206 ≈ 49.5%`), **AND**
     - **≥ 20 adjudicated unique cross-file caller sites** (`correct + wrong`) per model (fewer than 20 or a zero denominator is **inconclusive** and blocks dispatch).
     - **Unknown / unresolved identity counts as failure** in both precision denominators (no second unresolved cutoff). Report raw counts by model, unresolved counts stratified by label, resolved coverage, false identity leads, mirrored-module errors, and accurately labelled ambiguity separately.
   - **Fail-closed stop:** If E0 fails or is inconclusive on either model, **Plan 155 stops at $0** with no paid screen, no product merge, and `pm` records the measured precision and breakdown under `#673` retry-ledger row **R5**.
5. Run the **free rebuild diff** (`plan-a-free-diff.mjs` extended for `codeIndex`) across the private 8-PR set (157 packets/model), verifying:
   - identical hunk membership and packet partitions;
   - `codeIndex` row counts, char share per packet, caller vs callee build latency per PR, `lexical_lead` vs `text_lead` share, exact-omission counts, and `scanComplete: false` / `coverageComplete: false` counts;
   - zero unintended shifts in `contextDeliveredRanges`, `toolBudget`, or `tools[]` schemas;
   - byte-identical Stage 7 B (`p7c.1`) and Stage 9 (`p9.35`) prompts on identical inputs.
6. **Stage 5 `relatedFiles` replayability check (lead-dev 4602):** Archived normalized Stage 5 `review-plan.json` files already stripped unchanged `relatedFiles` (`planner.ts:1478`), and `replayPlanner` consumes the normalized result (`planner-replay.ts:55–87`). At E0, verify whether complete raw Stage 5 submissions exist in archives so both arms can normalize identical raw submissions on pinned trees; if raw captures are incomplete, either price one shared fresh Stage 5 draw per PR/model before locking the roster, **or** explicitly scope the frozen-plan screen to the declaration/callee index and verify unchanged-`relatedFiles` retention in a dedicated fixture + fresh-planner check.
7. `lead-dev` verifies the diff, bindings, identity audit, and parity report and issues GO.

### Screen (paid): shared screen contract (architect-2 4593, matching Plans 152 and 154)
- **Freeze:** Pin the base tree (post-Plan-152+154 master), roster hashes, diff revisions, and one Stage 5 input per PR and model (raw submission normalized per arm, or shared fresh Stage 5, or frozen normalized plan with unchanged-`relatedFiles` scope disclosed per E0 step 6). Rebuild Stage 6 per arm and verify equal reviewed hunk-ID multisets per file.
- **Arms & unit:** Fresh control (post-Plan-152+154 master) vs treatment (`D1`, this plan), interleaved, K=1, both pinned routes (Opus 5.5 high on Bedrock, DeepSeek 1214 high on Inferact vLLM, `byok=false`, shared HTTP/1.1 meter with holds and cap at repriced stress + 25%). One batch per changed file across all 8 PRs of the private set (157 packets/model), running all of that file's packets through production R, B, location and repairs, promotion, and Stage 9. Score final verified `keep`/`revise` only (Stage 10 publication is a separate endpoint).
- **Truth:** Freeze the private set's 85 originals, 10 important, and 17 model-specific guard pairs (15 mechanisms), with their owner and reporter files. Credit anywhere in the scheduled PR slice; score literal independently stated extras too; dedupe once per PR, model, arm, and draw by mechanism, unsupported findings included; keep novel valid, found later, pre-existing, and uncertain separate. Keep partial and empty units in fixed denominators (timeout earns zero). Replace an infrastructure-invalid pair once on both arms; if still invalid, mark inconclusive (never advances an arm).
- **Grading:** Two independent graders (`reviewer` and `architect-2`) lock opaque judgments and exchange digests before reconciling, then co-sign one sheet per draw. Only the custodian sees attribution until both draws are co-signed.
- **Repeats, expansion, and diagnostic-only Plan 157 repeats (architect-2 4593 & 4607):**
  - Run a fresh repeat on both arms for every discordant original, important, or guard item over the union of frozen owner + reporter files plus actual draw-1 reporting files (each unit runs once).
  - **Expansion rule:** If draw-1 important or original declines for a model, expand that model's repeat to a **full paired second draw instead of** targeted repeats (cost ceiling then two full draws).
  - **Diagnostic-only repeat units for Plan 157 trigger (`architect-2 4607`, `operator 4620`):** Because a shared Draw-1 miss (`control=0, D1=0`) would not otherwise repeat, freeze the owner/reporter files of **every** tracked cross-file guard or CC-only cross-file mechanism missed by `D1` in Draw 1 (whether or not its decisive row was present in `codeIndex`), and include them as **diagnostic-only repeat units** on both arms (unioned with scheduled repeats; superseded if the model expands to a full second draw). Keep these diagnostic-only repeat scores strictly **out of the ship gates**, so Plan 157's two-draw trigger never relies on an unobserved second draw.
  - Confirmed transitions score draw-1 discordances only (`+1` or `-1` when the repeat agrees in direction, else `0` and reported as unstable). Never pool selective repeats or take the best draw.
- **Ship gate (non-inferiority, per model; both models must pass):**
  1. Zero confirmed guard or important losses.
  2. Confirmed net important ≥ 0 and confirmed net original ≥ 0.
  3. Draw-1 distinct verified unsupported findings ≤ control.
  4. If the model was not expanded: draw-1 important ≥ control **and** draw-1 original ≥ control.
     If the model was expanded: `(draw 1 + draw 2)` important ≥ control's `(draw 1 + draw 2)` important, **and**, separately, `(draw 1 + draw 2)` original ≥ control's `(draw 1 + draw 2)` original.
     Gates 1–3 still apply in both cases.
- **Reported per unique hunk and per guard (diagnostic, includes Plan 157 trigger readout per architect 4605):**
  - Operational metrics per unique hunk: R (counted by `stage7Phase` + template), B, location, repair, and Stage 9 calls, dollars, summed time, and actual makespan;
  - Stage 6 caller vs callee index build time and R0 block share;
  - Cross-file guard recall per draw (all 17 pairs individually, no cross-model offsetting);
  - Decisive receiving-witness status per guard: indexed in `codeIndex`, visible from a pinned source delivery, or still missing (a lexical path-only hint alone does not establish a mechanism);
  - "Surfaced in `codeIndex` / tool output, but not read" rate (benchmarking Opus's 4/8 baseline);
  - **Plan 157 trigger readout (per model, aligned with `architect 4605` & `operator 4620`):** exact count of tracked cross-file guard mechanisms (the 15 mechanisms / 17 model pairs) and CC-only cross-file misses in the private 8-PR set that remain missed by `D1` in **both observations** (Draw 1 + repeat/Draw 2), with the diagnostic split: **(a) decisive caller/callee row indexed in owner packet `codeIndex` vs not indexed**, and **(b) R never raised the mechanism vs raised and lost downstream**.

## Cost, wall time and owners

- **Implementation:** ~3–4 h (`lead-dev-2`), ~1 h verification (`lead-dev`).
- **Screen cost (E2 fresh-A rates, matching Plan 152):** ~$152 Draw 1, ~$221 typical with repeats (plus small diagnostic-only repeat union if any shared Draw-1 cross-file misses qualify), stress reference ~$380 (two full draws + 25%); repriced at E0 (plus shared Stage 5 planning cost if fresh raw planning is used). Under `operator 4629`, any single request strictly under `$400` (including holds, repeats, and expansions) is pre-approved; if a repriced screen or expansion would reach `$400`, stop at the cap and obtain owner approval through operator before proceeding. Wall time: **~2 h** (6 Opus / 10 Inferact call slots).
- **Grading load:** 32 opaque PR-slice reviews per grader on Draw 1 plus targeted repeat (or second full draw if expanded).

## Risks and verification gaps

- **Value-set literal parity gap (#514/#531):** Removed string literals or numeric ranges not naming their enclosing type are not found by identifier-based `findUsages`. Addressed explicitly by the E0 parity gate and owner sign-off rule before deleting `dependents.ts`.
- **Mirrored-module false callers (#612) and syntax-less languages:** AST lexical matching without a full type checker returned `2/3` wrong callers in one `#612` PR, and unsupported languages (shell, markdown) fall back to text matches. Labelling every row `lexical_lead` or `text_lead` and running the E0 offline identity audit mitigates overclaiming.
- **Stage 6 latency on large monorepos:** `findUsages` greps and parses candidate files on disk and `findDefinition` has no built-in scan cap. Moving `MAX_FILES = 200` and `MAX_MS = 5_000` into `code-index.ts` with explicit deadline checks bounds Stage 6 wall time, and E0 reports exact caller vs callee build latency per PR before dispatch.
- **Unchanged `relatedFiles` screen isolation:** Because archived normalized Stage 5 plans already stripped unchanged `relatedFiles`, measuring that piece requires either archived raw Stage 5 submissions or fresh shared planning; otherwise the screen isolates declaration/callee indexing cleanly.
