# Changelog

## 0.17.0

Codegenie removes the model planning stage and gives every review packet the full investigation budget. The default review token limit rises from 32 million to 48 million, with 15% reserved for verification and composition.

**Reviews cost more.** Stages 7–9 cost about 15–19% more in our paired runs. In one run of the public benchmark, recall reached 46.0%, up from 37.4% on the previous build. That comparison covers all changes between the tested builds. [Public benchmark #629](https://github.com/0xPolygon/codegenie/issues/629)

### Changed

- Every packet has repository tools, a target of 6 investigation rounds with a hard limit of 12, and budgets of 160,000 result characters and 4,000 discovery characters before `budgetBoost`. This includes packets with mechanical changes. Configured file priority still controls review order. A packet's context can include more source when its changes share an enclosing symbol. [#700](https://github.com/0xPolygon/codegenie/issues/700)
- Codegenie derives review intent from the PR or commit title. The new token default changes the review cache key, so the first review at that default recomputes model outputs. [PR #705](https://github.com/0xPolygon/codegenie/pull/705)
- Every enabled custom lens is now assigned to every file it fits. Matching skills supply `False Positives` and `Safe Patterns` to the verifier. Since 0.16.0, Stage 7 uses built-in review instructions, and `Checks` and `Examples` from skill files are unused. [#686](https://github.com/0xPolygon/codegenie/issues/686)
- When no enabled lens fits a file, the fallback to the default lenses is recorded in telemetry and no longer appears in the report. [#686](https://github.com/0xPolygon/codegenie/issues/686)
- `llm.stages.plan` and a `plan` entry in `--stage-models` or the Action's `stage-models` are accepted and ignored with one warning. [#686](https://github.com/0xPolygon/codegenie/issues/686)

### Added

- Added a maintainers' tool-evaluation harness with public cases and offline checks for delivered repository evidence. [PR #698](https://github.com/0xPolygon/codegenie/pull/698)

### Fixed

- `read_change` returns the change overview with a note when a tool call requests function context without choosing a file or hunk. [#682](https://github.com/0xPolygon/codegenie/issues/682)
- Verified findings no longer carry stand-ins such as `x` or `placeholder` as a title, failure mode, impact or verification. The original finding's text is used instead, or, for a finding promoted from an open question, the verifier is asked for real text. [#683](https://github.com/0xPolygon/codegenie/issues/683)
- Programs that run reviews concurrently in one process no longer risk degraded code parsing from a Tree-sitter startup race. The CLI and GitHub Action were unaffected. [#714](https://github.com/0xPolygon/codegenie/issues/714)

### Removed

- Retired the experimental six-tool surface. Codegenie uses the standard tools and warns that the old `review.toolSurface` setting is ignored. [PR #698](https://github.com/0xPolygon/codegenie/pull/698)
- The `runStats.plannerCoverage` field in JSON output and the "Planner coverage" line in the Markdown report. [#686](https://github.com/0xPolygon/codegenie/issues/686)

## 0.16.0

### Changed

- Stage 7 now runs as a two-phase review-then-convert loop (`p7.37` plain-text review followed by `p7c.1` structured conversion to `submit_review`), removing skill text from Stage 7 while Stage 9 selects `False Positives` and `Safe Patterns` using the originating packet's lenses and language; Stage 9 test-coverage guidance (`p9.35`) now requires a concrete test defect (false/ineffective assertion or fixture, bypassed protection, or unpinned moved boundary) and rejects requests for extra coverage when production code is correct. Each Stage 7 review covers its assigned hunks and the bugs they cause. [PR #669](https://github.com/0xPolygon/codegenie/pull/669)
- Stage 7 and Stage 9 prompts now report documentation, comments, docstrings, README/CHANGELOG entries, examples, specs/plans, runbooks, and config docs that contradict inspected code at head (including unchanged doc comments made stale by a changed symbol) or another statement in the change, at default severity low (higher only for false security or safety guarantees), while excluding omissions, future designs, unverifiable external facts, and pure grammar/style. [#652](https://github.com/0xPolygon/codegenie/issues/652)
- Removed the legacy forced-submit `tool_choice` path (`llm.forceSubmitToolChoice`, forced-submit option mapping, and forced-probe downgrade telemetry); all submit calls now use automatic tool choice with existing host validation and retry nudges. Existing configs containing `llm.forceSubmitToolChoice` continue to load with the retired key ignored. [#665](https://github.com/0xPolygon/codegenie/issues/665)
- Review tools now recover from bounded results: an over-limit search glob suggests a verified file from the packet, diff and range reads continue past an omitted oversized row, searches return match-centered fragments, and an exhausted result budget asks the model to submit and name any required source it could not read. Budgets and tool schemas are unchanged. [PR #668](https://github.com/0xPolygon/codegenie/pull/668)

### Fixed

- When at least one Stage 9 verification completes, candidates whose transport or stream retries are exhausted are suppressed and recorded in coverage, and the completed findings publish as a partial review. Invalid HTTP/2 frames and unexpected stream events are retried within the existing attempt budget. A run still fails if every verification ends in a transport failure. [PR #650](https://github.com/0xPolygon/codegenie/pull/650)
- Forced finalization and mid-session field repair on adaptive Anthropic routes (direct and OpenRouter) now keep wire tool declarations byte-identical (instead of narrowing to the submit tool or swapping its schema/description mid-session), return explicit `is_error` tool results for refused repository calls during finalization, and set `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` with the `thinking-binding-controls-2026-08-01` beta so preserved thinking stays valid. Other routes retain submit-only finalization. [#661](https://github.com/0xPolygon/codegenie/issues/661)
- Anthropic models served by OpenRouter now receive the selected adaptive-thinking effort in top-level `output_config.effort`. [#659](https://github.com/0xPolygon/codegenie/issues/659)
- HTTP 429 rate-limit retries without a usable `Retry-After` header now use exponential equal-jitter backoff on a multi-second scale (5–10 s, 10–20 s, 20–40 s, capped at 60 s) instead of sub-second full jitter, while still honoring `Retry-After`, task aborts, soft deadlines, and review budgets. [#649](https://github.com/0xPolygon/codegenie/issues/649)

## 0.15.2

### Fixed

- The Action and the repository workflows pin Node.js to 26.15.1, which fixes CVE-2026-143945. Before this change, `node-version: "26"` could select v26.15.0 from the runner tool cache. [Node.js advisory](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability) · [PR #646](https://github.com/0xPolygon/codegenie/pull/646)

## 0.15.1

### Fixed

- Credential redaction for `Authorization:` headers now bounds masking to the header value where the value boundary is clear (preserving trailing source code and exact placeholders; ambiguous escaped source is still masked to the end of the line). Embedded JSON and CLI JSON output are scrubbed structurally before serialization. [#639](https://github.com/0xPolygon/codegenie/issues/639)

## 0.15.0

### Changed

- Stage 7 reviews on the default tool surface get a map of the PR's changed files and trace callers with `search_files`. [PR #627](https://github.com/0xPolygon/codegenie/pull/627)
- Default-surface Stage 7 `search_files` calls without a `contextMode` return each match's enclosing function and line range. TypeScript and JavaScript use the innermost function or method. [PR #633](https://github.com/0xPolygon/codegenie/pull/633)
- Removed two Stage 10 publication gates that never fired in stored runs: low-confidence anchorless demotion and the merged-confidence lift. Published output is unchanged. [PR #626](https://github.com/0xPolygon/codegenie/pull/626)

### Fixed

- A published finding's `suggestedFix` and `suggestedTest` now carry only the advice its composed body publishes. Advice the composer withheld no longer reappears in those fields. [#635](https://github.com/0xPolygon/codegenie/issues/635)
- When a guarded merge falls back to a template body, each accepted member's distinct verified impact now stays in the published finding. Before this, only the representative's impact was published. [#636](https://github.com/0xPolygon/codegenie/issues/636)
- Stage 7 packets marked `incomplete` now always record an `incompleteReason` (derived from forced finalization or tool availability when the model omits `noFindingReason`) in `packet_review_incomplete` telemetry, packet results, and `coverage.unreviewedHunksByPath`. [#634](https://github.com/0xPolygon/codegenie/issues/634)

## 0.14.0

### Changed

- Stage 7 uses a checklist to review every diff hunk, check removed behavior, and trace callers and callees. Changed-file directories mark assigned hunks with `[assigned]`. [PR #619](https://github.com/0xPolygon/codegenie/pull/619)
- Prompts omit guidance that does not apply to the request and skill headings with no content. [PR #609](https://github.com/0xPolygon/codegenie/pull/609)
- Dependencies updated to their latest versions: typebox 1.4.9, web-tree-sitter 0.27.3, and (dev) @types/node 26.6.12, tsx 4.23.16, vitest 5.1.2.

## 0.13.1

### Changed

- Stage 9 and Stage 10 prompts send the promotion, collected-evidence and attention-reconciliation instructions only when they apply to the request; applicable text is unchanged. [PR #604](https://github.com/0xPolygon/codegenie/pull/604)
- The Stage 10 merge instruction matches the merge guard: merge only the same defect, and only within a supplied group or between overlapping inline locations in the same file and side. [PR #607](https://github.com/0xPolygon/codegenie/pull/607)

### Fixed

- Findings that Stage 9 verified but rated below `minConfidence` publish summary-only instead of being suppressed. They use only report capacity left after the findings that would already publish, so they never displace one. [PR #605](https://github.com/0xPolygon/codegenie/pull/605)
- Finding bodies no longer say "synthesis was unavailable" when composition succeeded; a real composition failure is still reported once at the top of the review. [PR #606](https://github.com/0xPolygon/codegenie/pull/606)

## 0.13.0

0.12.1 was prepared but never published; its changes ship here.

### Changed

- DeepSeek V4.1 Flash 1214 at `high` is the recommended model in the README and example workflow. Example workflow job timeouts are raised to 100 minutes to cover the review hard limit.
- Raised the default review token ceiling from 8 million to 32 million; per-packet investigation limits still govern normal reviews. [#592](https://github.com/0xPolygon/codegenie/issues/592) · [PR #594](https://github.com/0xPolygon/codegenie/pull/594) · [PR #601](https://github.com/0xPolygon/codegenie/pull/601)
- Raised the default review soft time limit (`review.maxTime`) from 30 to 45 minutes (derived 2× hard limit is now 90 minutes). [PR #601](https://github.com/0xPolygon/codegenie/pull/601)
- Removed model-facing per-packet budget text and soft-target wrap-up notices; investigation rounds and runtime backstops govern Stage 7 and Stage 9 without prompt-side budget countdowns. [PR #601](https://github.com/0xPolygon/codegenie/pull/601)

### Fixed

- Composition no longer merges unrelated findings. A proposed merge is accepted only when the findings share a verification cluster or finding group, or have overlapping inline locations on the same file and side; rejected merges are recorded in telemetry. [#599](https://github.com/0xPolygon/codegenie/issues/599) · [PR #600](https://github.com/0xPolygon/codegenie/pull/600)
- Reviews that exhaust their verification budget now finish as partial and retain findings from completed verification. [PR #593](https://github.com/0xPolygon/codegenie/pull/593)
- Packets that fail before a retry is blocked by budget remain failed. The coverage summary identifies pre-dispatch budget skips only when they account for every missing hunk. [PR #595](https://github.com/0xPolygon/codegenie/pull/595)

## 0.12.0

### Added

- Opt in to GitHub approvals and change requests from a bot identity. Codegenie carries open findings across pushes, reports machine-readable verdicts, and lists test-only findings with test-file anchors as non-blocking notes. [Original PR #40](https://github.com/0xPolygon/codegenie/pull/40) · [PR #587](https://github.com/0xPolygon/codegenie/pull/587)
- Review footers show the model used, its configured reasoning effort when applicable, and the review cost. Catalog estimates are labeled and unavailable costs display as unknown. [PR #589](https://github.com/0xPolygon/codegenie/pull/589)
- Codegenie ships a version-matched OpenRouter catalog so the CLI and GitHub Action can use models such as DeepSeek V4.1 Flash 1214 without a separate sync. [#583](https://github.com/0xPolygon/codegenie/issues/583) · [PR #591](https://github.com/0xPolygon/codegenie/pull/591)
- `codegenie models sync` adds newer OpenRouter models to the local CLI catalog from Pi's version-matched catalog. Built-in entries take precedence. This update bumps `@earendil-works/pi-ai` from 1.8.0 to 1.10.0 and refreshes the model list. [#583](https://github.com/0xPolygon/codegenie/issues/583) · [PR #584](https://github.com/0xPolygon/codegenie/pull/584)
- `read_change` is available on the default tool surface so reviewers and verifiers can inspect function-level change context. [#572](https://github.com/0xPolygon/codegenie/issues/572) · [PR #573](https://github.com/0xPolygon/codegenie/pull/573)

### Changed

- Bounded source reads prioritize complete changed lines and report delivered ranges when results are sparse. [#499](https://github.com/0xPolygon/codegenie/issues/499) · [PR #560](https://github.com/0xPolygon/codegenie/pull/560)
- Published research notes cover recognition failures, calibration, and the instruction-trim comparison. [#562](https://github.com/0xPolygon/codegenie/issues/562) · [PR #563](https://github.com/0xPolygon/codegenie/pull/563) · [PR #566](https://github.com/0xPolygon/codegenie/pull/566) · [PR #567](https://github.com/0xPolygon/codegenie/pull/567) · [PR #571](https://github.com/0xPolygon/codegenie/pull/571) · [PR #574](https://github.com/0xPolygon/codegenie/pull/574) · [PR #575](https://github.com/0xPolygon/codegenie/pull/575)
- Published aggregate results for the Stage 7 context ladder and the three-model review comparison. [#562](https://github.com/0xPolygon/codegenie/issues/562) · [PR #577](https://github.com/0xPolygon/codegenie/pull/577) · [PR #578](https://github.com/0xPolygon/codegenie/pull/578) · [PR #579](https://github.com/0xPolygon/codegenie/pull/579) · [PR #580](https://github.com/0xPolygon/codegenie/pull/580) · [PR #582](https://github.com/0xPolygon/codegenie/pull/582)

### Fixed

- DeepSeek reviews on OpenRouter can use eligible providers under account guardrails. Codegenie prefers known providers, excludes endpoints that declare sub-8-bit quantization by default, and explains routing-policy refusals when OpenRouter reports the reason. [#585](https://github.com/0xPolygon/codegenie/issues/585) · [PR #586](https://github.com/0xPolygon/codegenie/pull/586)
- Repository tools explain when a hunk ID was supplied where a packet selector is required. [#500](https://github.com/0xPolygon/codegenie/issues/500) · [PR #559](https://github.com/0xPolygon/codegenie/pull/559)
- The development eval runner can continue after a provider failure that recovered within the review. [#569](https://github.com/0xPolygon/codegenie/issues/569) · [PR #570](https://github.com/0xPolygon/codegenie/pull/570)
- Updated the repository's pnpm resolution for affected `ws` 8.x dependencies to 8.23.0. [Dependabot #15](https://github.com/0xPolygon/codegenie/security/dependabot/15) · [PR #565](https://github.com/0xPolygon/codegenie/pull/565)

## 0.11.0

### Added

- The agent skill provides commands for each supported review target, including local changes, branches, commits and pull requests. [#541](https://github.com/0xPolygon/codegenie/issues/541) · [PR #548](https://github.com/0xPolygon/codegenie/pull/548)
- Use `--base` with `--staged` or `--uncommitted` to review committed and local changes together. Add `--include-untracked` to include non-ignored untracked files in an uncommitted review. [#542](https://github.com/0xPolygon/codegenie/issues/542) · [PR #549](https://github.com/0xPolygon/codegenie/pull/549)
- Supply a description and review hints with `--context <file|->`. Input is read from stdin only when `-` is specified. [#543](https://github.com/0xPolygon/codegenie/issues/543) · [PR #555](https://github.com/0xPolygon/codegenie/pull/555)

### Changed

- Updated `@earendil-works/pi-ai` to 1.8.0 and refreshed the model catalog. [PR #557](https://github.com/0xPolygon/codegenie/pull/557)

### Fixed

- Packets skipped because their token reservation was denied now make the review incomplete instead of failed. [#552](https://github.com/0xPolygon/codegenie/issues/552) · [PR #555](https://github.com/0xPolygon/codegenie/pull/555)
- Local review snapshots preserve same-size unstaged edits when file and index timestamps coincide. [#547](https://github.com/0xPolygon/codegenie/issues/547) · [PR #551](https://github.com/0xPolygon/codegenie/pull/551)
- Files whose names start with `-` can be read and reviewed safely. [#546](https://github.com/0xPolygon/codegenie/issues/546) · [PR #554](https://github.com/0xPolygon/codegenie/pull/554)
- Cache preflight protects tracked files and Git metadata from eviction, including pathspec-like names and symlinked cache locations. [#553](https://github.com/0xPolygon/codegenie/issues/553) · [PR #556](https://github.com/0xPolygon/codegenie/pull/556)

### Release process

- Signed version tags can stage npm releases through Trusted Publishing. The package owner must complete the setup in [RELEASING.md](RELEASING.md) before using the workflow. [PR #16](https://github.com/0xPolygon/codegenie/pull/16)

## 0.10.0

### Changed

- Stage 7 uses shorter review instructions and skill guidance. Reviewers can continue examining a packet after repository tool calls without the former early close-out instruction. [#515](https://github.com/0xPolygon/codegenie/issues/515) · [PR #516](https://github.com/0xPolygon/codegenie/pull/516) · [PR #520](https://github.com/0xPolygon/codegenie/pull/520)
- Reviews now attach bounded value-set dependent leads by default when changed values may affect unchanged repository code. Set `review.traceDependents = "off"` to disable them. Leads are context for checking failures caused or made reachable by the change. [#514](https://github.com/0xPolygon/codegenie/issues/514) · [PR #525](https://github.com/0xPolygon/codegenie/pull/525) · [PR #530](https://github.com/0xPolygon/codegenie/pull/530) · [PR #531](https://github.com/0xPolygon/codegenie/pull/531)
- Updated `@earendil-works/pi-ai` to 1.7.0 and refreshed the model catalog. [PR #523](https://github.com/0xPolygon/codegenie/pull/523)

### Fixed

- Stage 9 can make one additional same-request attempt after two consecutive whitespace stream-guard aborts, subject to the existing deadline, admission and budget limits. Other stream cutoffs keep their existing retry behavior. [#475](https://github.com/0xPolygon/codegenie/issues/475) · [PR #528](https://github.com/0xPolygon/codegenie/pull/528)

### Removed

- Removed the experimental `review.adaptiveThinking` toggle and its CLI flags. Dynamic effort remains in use. Existing configuration files with the key still load and ignore its value. [#485](https://github.com/0xPolygon/codegenie/issues/485)
- Removed the experimental `review.stage7Instructions` and `review.changeChecks` options. Stored `stage7Instructions = "v1"` and `changeChecks = false` are ignored; `stage7Instructions = "v2"` and `changeChecks = true` produce a retired-option error. [#503](https://github.com/0xPolygon/codegenie/issues/503) · [PR #513](https://github.com/0xPolygon/codegenie/pull/513) · [#504](https://github.com/0xPolygon/codegenie/issues/504) · [PR #521](https://github.com/0xPolygon/codegenie/pull/521)

### Development

- The development-only eval runner supports per-case stage model selections and evidence-based blind scoring, including optional findings and unavailable historical studies. The npm package excludes `evals/`. [#487](https://github.com/0xPolygon/codegenie/issues/487) · [PR #497](https://github.com/0xPolygon/codegenie/pull/497) · [#502](https://github.com/0xPolygon/codegenie/issues/502) · [PR #509](https://github.com/0xPolygon/codegenie/pull/509) · [PR #510](https://github.com/0xPolygon/codegenie/pull/510)
- Blind exports refuse registered slot identifiers in projected sheets, including short IDs. Offline provider fixtures were updated for Pi 1.6.1, and review request plumbing was simplified. [PR #492](https://github.com/0xPolygon/codegenie/pull/492) · [PR #489](https://github.com/0xPolygon/codegenie/pull/489) · [PR #490](https://github.com/0xPolygon/codegenie/pull/490)
- Removed unused experiment and provider code and refreshed the project documentation. [PR #534](https://github.com/0xPolygon/codegenie/pull/534)

## 0.9.8

### Changed

- Stage 10 classifies rejected composer submissions from structured validation diagnostics. A length error counts as `summary_overflow` only when it targets the top-level summary, and missing findings and misplaced source citations get their own labels. The `missing_summary` and `missing_composed_findings_parameter` failure reasons are retired. [#466](https://github.com/0xPolygon/codegenie/issues/466) · [PR #470](https://github.com/0xPolygon/codegenie/pull/470)

### Removed

- `review.adaptiveSecondPass` was removed (an experimental opt-in, off by default). A blind campaign found no recall gain from the extra Stage 7 passes. Configs that set it now fail validation with an unknown-key error; delete the key. [#248](https://github.com/0xPolygon/codegenie/issues/248) · [PR #479](https://github.com/0xPolygon/codegenie/pull/479)

### Development

- The development-only eval runner keeps a bounded, redacted health-probe diagnostic and shares its transport checks with planner captures. The npm package excludes `evals/`. [#461](https://github.com/0xPolygon/codegenie/issues/461) · [PR #471](https://github.com/0xPolygon/codegenie/pull/471) · [PR #474](https://github.com/0xPolygon/codegenie/pull/474)

## 0.9.7

### Fixed

- `search_files` can suggest a corrected call to search for the exact text when a regular expression fails to parse. [#454](https://github.com/0xPolygon/codegenie/issues/454)
- A confirmed provider outage ends the review early when a planner, packet review, or verifier call exhausts its retry limit. The CLI and GitHub Action name the provider and model and include the redacted provider message when available. Final composition retains its deterministic fallback. [#459](https://github.com/0xPolygon/codegenie/issues/459)
- Codegenie classifies explicit content-policy errors in HTTP 200 streams across providers and policy refusals detected in OpenRouter HTTP 5xx responses as `provider_policy_block`. These requests stop retrying, and Codegenie records the upstream provider when OpenRouter reports it. [#348](https://github.com/0xPolygon/codegenie/issues/348)

### Changed

- Tool-argument whitespace guard diagnostics count whitespace by its position relative to JSON strings. The guard still enforces the same limit. [#456](https://github.com/0xPolygon/codegenie/issues/456)
- The development-only eval runner aliases registered hunk IDs in blind-sheet prose using a consistent alias within each sheet. The npm package excludes `evals/`. [#462](https://github.com/0xPolygon/codegenie/issues/462)

### Removed

- `review.assignedEffects` was removed (it was an experimental opt-in, off by default). Configs that set it now fail validation with an unknown-key error. Delete the key. [#464](https://github.com/0xPolygon/codegenie/issues/464)

## 0.9.6

### Telemetry

- OpenAI-format streams that end without provider usage now leave token and cost fields absent. Provider-reported zero stays zero. Run and per-stage summaries include `usageUnknownCalls`. Unknown calls still count toward the model-call limit and contribute no tokens to Codegenie's local token budget. [#436](https://github.com/0xPolygon/codegenie/issues/436) · [PR #438](https://github.com/0xPolygon/codegenie/pull/438)

### Providers

- Direct `anthropic` Messages requests with adaptive thinking now send the selected effort in top-level `output_config.effort`. This aligns request encoding on the direct route and causes a one-time local model-call cache miss there. [#443](https://github.com/0xPolygon/codegenie/issues/443) · [PR #446](https://github.com/0xPolygon/codegenie/pull/446) · [Pi #12464](https://github.com/earendil-works/pi/issues/12464) · [Removal tracker #432](https://github.com/0xPolygon/codegenie/issues/432)

### Development

- Source checkouts include the eval campaign launcher's accounting, blinded export, and offline qualification, plus stream-terminal evidence for individual provider attempts. The npm package excludes `evals/`. [#427](https://github.com/0xPolygon/codegenie/issues/427) · [PR #440](https://github.com/0xPolygon/codegenie/pull/440) · [PR #444](https://github.com/0xPolygon/codegenie/pull/444) · [#439](https://github.com/0xPolygon/codegenie/issues/439) · [PR #445](https://github.com/0xPolygon/codegenie/pull/445)

## 0.9.5

### Repository tools

- Source-selector descriptions show the supported object shapes and where to put filters. When a malformed call has an unambiguous correction, the `invalid_args` response includes the corrected call. This covers `find_definition` and `find_likely_tests` on the default surface and `find_usages` and `search_files` on the six-tool surface. [#425](https://github.com/0xPolygon/codegenie/issues/425)

### Providers

- Direct OpenAI Responses now declares tools at the top level and sends the selected reasoning effort on each request, matching the existing `openai-codex` workaround. ChatGPT sign-in already sent the selected effort and now declares tools at the top level too. [#431](https://github.com/0xPolygon/codegenie/issues/431) · [Pi #12464](https://github.com/earendil-works/pi/issues/12464) · [Removal tracker #432](https://github.com/0xPolygon/codegenie/issues/432)

### Experimental review option

- Set `review.assignedEffects = true` to try structured effect reporting for the changed hunks assigned to each review packet. The option defaults to off, and its effect on review quality is unmeasured. [#405](https://github.com/0xPolygon/codegenie/issues/405)

### Development

- Source checkouts include a development entry point under `evals/runner` for running one pinned public eval case. It is excluded from the npm package. [#429](https://github.com/0xPolygon/codegenie/pull/429)

## 0.9.4

### Repository tool fixes

- `read_definition` accepts a directory scope on the selected revision, with bounded discovery and cursors. Dotted names in `find_symbol_mentions` now match qualified member references.
- Empty cursors start at the first page; invalid or mismatched cursors explain how to recover. Search reports unclosed regular-expression groups with guidance. Tool descriptions clarify selector requirements.
- Budget refusals are consistently recorded as rejected rather than errors. Invalid tool arguments are retained in redacted telemetry for diagnosis, and interrupted argument streams record the available tool and partial progress.

### Review quality

- Oversized patch packets prioritize changed lines and identify omitted ranges. Import and export changes receive bounded repository tools when needed.
- Generated-file detection checks leading comments rather than matching marker text embedded in source. Fallback composition can combine same-cause findings across hunks when they cite each other; promoted questions can use their verified evidence during composition.
- Verification scheduling telemetry records the effective concurrency and reservation mode.
- Composition removes invalid or redundant references where it can do so safely, reducing avoidable fallback reports while retaining source evidence.

### Security

- Packet, source and repair-text caps move boundaries out of recognized or registered credentials rather than splitting them. Selection and packing budgets retain their original decisions; complete examples remain available to the model.
- Persisted telemetry and debug records redact credentials in property names as well as values, preserving all values when redacted names collide. These protections cover recognized patterns and registered secrets; they do not promise redaction of every possible secret format.

### Provider and CLI

- Review model selection accepts provider-qualified model names with any configured provider. Local reviews accept Git ancestry expressions such as `HEAD~1`. The authentication-status command lists authenticated providers.

### Portable tool schemas

- Repository tools, submissions and repair requests use a more portable schema subset. Line ranges retain their `[start, end]` shape, and runtime validation continues to enforce range and repair constraints. Some planner, verifier and repair request schemas change; live compatibility with every provider has not been tested.

## 0.9.3

- `openai-codex` now declares tools at the top level and sends the selected reasoning effort directly on each request. In tests, this restored reported reasoning on most tool turns for two of three fixtures. The third reported reasoning on one of five draws with either format. OpenRouter request bodies matched the previous release byte for byte. [Codegenie #385](https://github.com/0xPolygon/codegenie/pull/385), [Pi #12361](https://github.com/earendil-works/pi/issues/12361), [Codex #47843](https://github.com/openai/codex/issues/47843).

## 0.9.2

### Repository tool fixes

- Source reads, definitions, symbol mentions, outlines, searches, and diff windows give absolute line numbers and file lengths when showing source. Bounded reads keep whole lines, report the delivered span, and point to the first unread location. Diff windows report positions on both revisions.
- A definition is `found` only when verified. Text matches are labelled as unverified leads. A bounded scan with no verified declaration can now report `lookupStatus: "incomplete"` in both `find_definition` and `read_definition`, with a locator when available. This replaces some previous `ambiguous` and `unavailable` results. Telemetry consumers should handle the new value.
- Search and file listings can continue with cursors, and clipped test references point to the next source location. Tool results distinguish incomplete discovery from backend and caller delivery limits. Search errors show how to escape literal characters in regular expressions. A path glob that selects no tracked files has its own message, and source-selector errors show the expected object form.
- When a tool result cannot fit, the runner returns a typed budget refusal in place of a sliced status line or a successful result with no deliverable evidence. An exhausted result pool stops further tool calls and tells the reviewer to submit. When a local target is reached, the notice reports the hard calls, rounds, and result characters remaining on both surfaces. Previously cached model calls miss once because the runner message version changed.

### Review quality

- Concrete open questions can use remaining verification slots, ranked by proximity to changed code. The default cap is four promotions per review, scaled by `review.budgetBoost`. This can add verifier calls.
- Questions the verifier conclusively refutes, including exact copies, stay out of reader attention. Unresolved concerns keep their original question when a rewrite adds no resolution.
- When model composition is unavailable, fallback output groups reports at the same changed line and category into one finding. It preserves the individual reports and withholds conflicting fixes. Supported test-file fixes can appear in the test section.
- Packet building can recover verified symbol context when the planner points to the wrong file. In the experimental six-tool mode, completion is scoped to the packet's assigned changed lines. Sibling hunks are available as context, and an unresolved sibling concern can be carried forward as a question.

### Experimental six-tool surface

- Set `review.toolSurface = "six"` to try `read_change`, `read_range`, `read_definition`, `find_usages`, `search_files`, and `list_files` during review and verification. The development comparison favored keeping `current`, which remains the default and recommended setting.
- `read_change` lists changed files and hunks, and can return numbered base and head rows with enclosing function context. A hunk ID can be paired with its matching path, including the old path on a rename.
- `read_range` supports small whole-file reads and paged declaration maps for larger files without explicit bounds. Unambiguous bounds nested in `source` are normalized. `read_definition` pages declaration locations, recognizes object-literal methods, and reports directory selectors as invalid. `find_usages` reports lexical TypeScript and Go uses with enclosing declarations and binding evidence, with text-only leads marked separately. Search supports literal and regular-expression queries.

### Provider selection

- `codegenie use` and `codegenie provider use` accept `--provider <name>`, `provider/model`, and `provider:model`. All three use fuzzy matching within the selected provider and preserve `:reasoning` suffixes. For example, `codegenie use openai-codex/luna:high` sets the default to the matching Codex model.
- With an unqualified name, the command lists close matches from other providers. A best-rank tie across providers keeps your current provider if it is among them. Otherwise the command asks you to choose explicitly. A scoped match also reports tied models within the selected provider.

### Security

- Redact registered and recognized credentials before truncating telemetry diagnostics and debug previews to prevent fragments at those caps. Persisted records also redact escaped forms of registered credentials and multiline components of at least six characters. Repair-prompt diagnostics longer than 2,000 characters apply credential redaction before truncation.
- Updated transitive dependencies in the Vitest test stack to versions that address reported vulnerabilities.

### Evaluation and tests

- Expanded the public Codegenie, Pi, and goinfer cases, corrected oracle labels and compatibility controls, added verifier analyses and offline tools for partial receipts and source adjudication, froze a reproducible 20-case development and 31-case confirmation split, and removed incidental retry jitter from integration tests.

## 0.9.1

- **Breaking:** Remove `--depth` from CLI commands, `review.depth` from user and repository TOML and eval cases, and `depth` from GitHub Action inputs. Legacy provider `settings.json` files still load. Codegenie silently ignores `defaultDepth` and drops it on the next save. The `run.json` depth field still records `null`.
- Review local changes with `codegenie review --staged` (HEAD to index) or `codegenie review --uncommitted` (HEAD to tracked working tree). Both use local snapshots and disallow GitHub posting. Use `git add -N <path>` to include a new file in an uncommitted review.
- The GitHub Action accepts `stage-models` alongside `model` to set model and reasoning for plan, review, verify, and compose. Missing fields inherit the global selection. An authorized comment that selects a configured alias applies that alias to every stage.
- Public eval cases `go-11`, `pi-n2`, and `pi-n3` remain available for exploratory reviews and are excluded from clean-control and required-detection scoring in future comparisons.

## 0.9.0

- Reviews use one mode. The removed `--depth` and `review.depth` settings (`light`, `normal`, and `deep`) are accepted and ignored with a warning for one release; reviews use the former normal behavior and `run.json` records depth as null.
- The targeted Stage 8 follow-up was removed. The planner no longer skips eligible hunks.
- Published findings no longer include the original-assessments appendix. Composition sources retain the original assessments when telemetry is enabled; ordinary telemetry-off reviews do not retain them separately.
- Reports distinguish shown and omitted unresolved questions. Findings are grouped by severity and then ordered by file and line. Low-confidence findings admitted by the verified exception move to `summaryOnlyFindings` below the inline confidence floor; the floor is applied before inline-slot accounting.
- Streamed tool arguments are bounded. Stage 6 `degradedHunks` now counts real context loss and is not comparable across this change. Sliced context is recorded in the Stage 6 `pipeline_metrics` event rather than exposed as `slicedContextHunks` in the public budget summary.
- `final-review.json` can include `health.verificationCandidateCount`. The `human-attention-notes.json` artifact advances from schema version 3 to 4: always-empty legacy suppression and fallback fields are removed, while `keptForOutputGroupIds` remains.
- Bedrock Claude uses automatic tool choice. `forceSubmitToolChoice=false` also selects automatic choice for Bedrock models; other Bedrock models retain the named default.
- Advanced user-scoped `llm.stages` settings can override model and reasoning for plan, review, verify, and compose; run statistics include optional `stageModels` when used. Mixed-model quality is unmeasured and no model mix is recommended.
- Run retention only prunes authenticated, expired managed runs. A per-user HMAC seal from the run's configured home binds the resolved runs root, run ID, inode, and expiry. The live window is three times the greater of the effective per-run `maxTime` and 30 minutes (90-minute minimum; `--max-time` is honored). If the key path is in a Git worktree or is not a regular file, sealing and pruning are disabled with a warning. Unsealed legacy runs, runs using a different key, and runs whose resolved root changed are preserved and may require manual cleanup. Caller-selected artifact directories are not pruned; the prune event records the deletion count and a bounded name sample.
- Adaptive Stage 7 cache draws have separate cache identities, so cached supplemental reviews no longer reuse the primary draw.
- Invalid or inaccessible review targets now produce concise CLI usage errors instead of internal pipeline diagnostics.
- Provider credentials for reviews, evals and recommendation judging use the same resolved Codegenie home as configuration.
- Public eval labels and pins were corrected, and lexical matcher results require source adjudication.
