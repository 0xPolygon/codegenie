# Plan 145: local model catalog and `codegenie models sync` (#583)

Status: revision 2. It folds in `architect-2`'s four corrections (message 2178) and the settled User-Agent and version query (`lead-dev` 2180, `operator` 2181). It waits for a final pass from `architect-2`; `operator` assigns the build after approval. Base: master 06bd2d3, pi-ai 1.10.0.
Owner decisions (2026-12-14, relayed by `operator`):
- build `codegenie models sync`, which writes `<CODEGENIE_HOME>/models.json`;
- pi-ai's built-in list always wins, and a local entry only fills an id pi-ai lacks;
- a missing or invalid price is unknown, never zero;
- the file cannot set baseUrl, headers or auth;
- the GitHub Action uses the built-in list only;
- telemetry records the pi-ai version, the file hash and the resolved entry.

## Decision

`codegenie models sync` copies entries from the pi.dev catalog shard for each supported provider and API. **The first cut supports only `openrouter` + `openai-completions`.** That is the version-matched catalog Pi's own coding agent overlays on the same built-in list. Sync keeps only chat models whose `(provider, id)` is missing from pi-ai's built-in list. It writes them, through an allowlist and validation, to `models.json`.

At load, `getCodegeniePiModels` appends the valid entries to their built-in provider. It does so only for ids the built-in list still lacks, so a stale file is harmless after a pi-ai bump.

Reasoning levels and transport compat come from each entry's own explicit pi.dev data. That data is projected into a recursively allowlisted local form. Nothing is inherited from a sibling. A level map is completed with `null` for every level it omits. A reasoning model with no stated usable level is not loaded.

A local model's cost comes only from the provider's billed total. Catalog prices of local entries are display only, and each component is shown as unknown unless it is positive. Without a billed total the call's cost is unknown. That unknown reaches the review summary, eval caps and repeat aggregates; it is never counted as zero.

### Facts this rests on (checked 2026-12-14)

- **pi.dev shard.** `GET https://pi.dev/api/models/providers/openrouter?types=chat&pi-version=1.10.0` with `User-Agent: codegenie/0.11.0 (pi-ai/1.10.0)`. `lead-dev` tested this keyless on 2026-12-14 (2180).
  - It returns the same body (SHA-256 9a8a7b6b…) and catalog revision as Pi 1.10.0's own UA; that revision's minimum client version is 1.7.1.
  - **The `pi-version` query selects the catalog; a codegenie-first UA does not.** Controls: `pi-version=0.0.1` returns 404 (no compatible catalog), `pi-version=invalid` returns 400, and the query takes precedence over the UA. This is pinned in Pi's `scripts/model-catalog-protocol.ts`.
  - My own earlier GET used Pi's UA. Codegenie never sends it (`operator` 2181).
  - `PI_AI_VERSION` is exported from `@earendil-works/pi-ai`.
  - It returned 200 with a JSON array of 540 entries: 415 chat, 77 image and 48 classifier. The server ignored `types=chat`.
  - It sent `last-modified` and `etag` headers.
  - The array contains `deepseek/deepseek-v4.1-flash-1214` in pi's Model shape: `api: "openai-completions"`, `reasoning: true`, `thinkingLevelMap {off:"none", low, high, max; minimal/medium/xhigh: null}`, `maxTokens 393216`, `cost {input 0.15, output 0.6, cacheRead 0.003, cacheWrite 0}`, and `compat {thinkingFormat:"openrouter", supportsStrictMode, sendSessionAffinityHeaders, requiresReasoningContentOnAssistantMessages}`.
  - The protocol is in `pi-coding-agent/dist/core/remote-catalog-provider.js`: `requestCatalog`, `withRemoteCatalog`. It says pi.dev "serves the newest catalog published for a minimum version at or below" the client version in the User-Agent. So the entries are vetted for this pi-ai client.
- **Endpoints differ per API** (`architect-2` 2178, and my count of the shard). In pi-ai 1.10.0's OpenRouter shard:
  - 392 chat `openai-completions` entries use `https://openrouter.ai/api/v1`;
  - 23 chat `anthropic-messages` entries use `https://openrouter.ai/api`.

  `provider.baseUrl` is `/api/v1` for both. Eight other built-in providers have chat models but no `provider.baseUrl`. So the provider's base URL is not a trusted endpoint for every API.
- **Pi's compat schemas are open objects.** `schema-builders.js` sets `open: true`, so passing Pi's compat check still admits unknown nested keys.

  In the shard, the nested fields under `openai-completions` chat entries are only these:
  - `compat.{thinkingFormat, supportsStrictMode, sendSessionAffinityHeaders, requiresReasoningContentOnAssistantMessages, supportsMidConvoSystemMessages, cacheControlFormat}`;
  - `inputLimits.images.resize.{maxWidth, maxHeight, maxBytes, jpegQuality}`;
  - `thinkingLevelMap.<level>`;
  - `cost.{input, output, cacheRead, cacheWrite, tiers[]}`.
- **Pi fills omitted levels.** pi-ai 1.10.0's `getSupportedThinkingLevels` treats an omitted ordinary level as supported (`architect-2` 2178). A map with only `high` would advertise `low`, `medium` and the rest.
- **Sibling inheritance would have been wrong here.** The built-in 1017 entry has `maxTokens 943718` and `cost 0.045/0.25`. 1214 has `393216` and `0.15/0.6`.
- **Prices.**
  - 126 of the 540 shard entries have a missing or zero input or output price. Pi's OpenRouter price converter zero-fills missing rates and drops OpenRouter's UTC peak tiers (`lead-dev` 2176).
  - OpenRouter lists peak overrides for 1214 that double the base rate.
  - For OpenRouter, pi uses the billed total when the response carries it (`usage.cost.totalFromProvider`). `pi-runner.ts:1904` already records `costFromProvider`.
- **models.dev and OpenRouter `/api/v1/models`.** Both state the effort levels for 1214 (`none, low, high, max`). Neither carries pi's transport compat. The DeepSeek-on-OpenRouter path needs `requiresReasoningContentOnAssistantMessages`, and codegenie's own override (`src/provider/models-override.ts:45`) adds `thinkingFormat` and routing but not that flag.
- **Model lookups.** All model lookups go through `getCodegeniePiModels` (`src/provider/pi-ai-models.ts:66`) or the module singleton `piModels` (`pi-ai-models.ts:5`). Callers:
  - `provider-services.ts`: 125, 213, 1031, 1064;
  - `config-loader.ts:566`;
  - `pi-runner.ts:1083`, the review adapter, which the Action also uses.
- **Nothing reads `modelsPath` today** (`paths.ts:14`).
- **Unknown cost is already partly supported.** `run-artifacts.ts:912` and `:950` count `unknownCostCalls` when `record.costUSD === undefined`. But `review-runner.ts:1605` sums `usage.costUSD ?? 0`, and the summary omits cost only when the sum is 0 (`:1670`). Eval `maxCostUSD` treats an undefined metric as "skipped" (`eval-scoring.ts:932`). The eval cost metric reads `costProfile.totalCostUSD` (`eval-scoring.ts:1010`). That is the partial sum of known calls (`run-artifacts.ts:1102`), even though `unknownCostCalls` sits beside it. `aggregateRepeatScores` adds a missing execution cost as 0 (`eval-scoring.ts:586`).

## Rejected alternatives

- **models.dev as the source**, the owner's first suggestion. It has no transport compat, so synced DeepSeek-on-OpenRouter entries would silently break the reasoning-content replay. Adding compat ourselves means guessing or keeping a family table, which is the sibling inheritance `architect-2` warned against. No fallback to models.dev either: a fallback that yields broken entries is worse than a sync error.
- **OpenRouter `/api/v1/models`.** Same compat gap, and OpenRouter only. Its tiered prices are better than pi.dev's base rates, but local entries never use catalog prices (rule 2 below), so that advantage doesn't matter here.
- **Template or sibling inheritance (`"like"`).** Superseded by explicit per-model data. The 1214 numbers above show it would have inherited the wrong limits and prices.
- **Pi's `models.json` format and loader.** It defines whole providers: base URLs, headers, token interpolation and executable key sources (`lead-dev` 2176). That is too much power, and it breaks the no-baseUrl/headers/auth rule.
- **Pi's `withRemoteCatalog` runtime overlay.**
  - Its `mergeModels` lets the remote entry win on an id collision, the opposite of the owner's rule.
  - It refreshes at runtime every 4 h, while the rule here is explicit sync only.
- **Erroring on collisions, or a separate `prune` command.** The owner chose ignore on collision. Sync prunes as a side effect (rule 5).

## Rules

1. **Reasoning levels and compat.**
   - Use the entry's own `thinkingLevelMap` and `compat` from the pi.dev shard, which pi vetted for this client version.
   - **Complete the map.** The loader sets every one of `off, minimal, low, medium, high, xhigh, max` that the map omits to `null`, and only then asks pi for the supported levels. Sync stores the completed map.
   - **Fail closed.** An entry with `reasoning: true` needs at least one level other than `off` that is not `null` after completion. Otherwise sync skips it with reason `levels-not-stated`, and the loader rejects it the same way if the file was hand-edited.
   - **Why:** pi treats omitted levels as supported. Codegenie's `normalizeReasoningLevel` (`src/provider/reasoning.ts`) and `assertReasoningSupported` pass anything through when the supported list is empty. So the guard must live at the catalog boundary.
   - With the completed map, `:level` handling for local models is the same as for built-in ones: normalization only among stated levels. For the real 1214 map (`low, high, max`), `medium` becomes `high` and `xhigh` becomes `max`, as for 1017 today.
2. **Prices.**
   - Sync stores `listedPrice` only for display. It has `input`, `output`, `cacheRead` and `cacheWrite`, each present only when finite and greater than 0; an absent component means unknown. It also has `tiered: boolean`, true when the shard has `cost.tiers`.
   - Zero is treated as missing because pi's converter zero-fills. A positive input or output rate does not validate the cache rates. For 1214, `cacheWrite: 0` becomes unknown.
   - The Model handed to pi has `cost` set to all zeros. It is never used, because of the next rule.
   - **Runtime.** For any call on a local model, the cost is the provider's billed total when `usage.cost.totalFromProvider === true`; a billed total of 0 is a verified zero. Otherwise all cost fields are dropped (`costUSD` undefined) and the call counts in `unknownCostCalls`.
   - **Unknown is never summed as zero.** It is carried through every consumer:
     - **Review summary** (`review-runner.ts:1605`, `:1670`): count unknown calls; omit `usage.costUSD` and add `usage.unknownCostCalls` when any call is unknown. The markdown renderer (`:183`) prints "cost unknown for N calls".
     - **Cost profile** (`run-artifacts.ts:1102`, `:1192`): keep `totalCostUSD` as the known partial sum for compatibility, and add `costComplete: unknownCostCalls === 0`.
     - **Eval metric** (`eval-scoring.ts:1010`): when `unknownCostCalls > 0`, `metrics.costUSD` is undefined, `metrics.knownCostUSD` holds the partial sum and `metrics.unknownCostCalls` holds the count.
     - **Eval cap** (`metricBudgetResult`, `:830` and `:915`): `unknownCostCalls > 0` gives `fail` with reason "cost unknown". This is distinct from the existing `skipped` "metric unavailable", which stays for replays with no paid stage.
     - **Repeat aggregate** (`aggregateRepeatScores`, `:586`): if any execution has `unknownCostCalls > 0`, then `totals.costUSD` is undefined, `totals.knownCostUSD` is the partial sum and `totals.unknownCostExecutions` is the count. `eval-command.ts:196` prints "cost unknown (N runs)".
   - Campaign caps keep settling on provider-billed spend, as today. For local entries that is the only source.
3. **Security and endpoints.**
   - **Supported pairs.** `SUPPORTED_LOCAL_APIS = [{ provider: "openrouter", api: "openai-completions" }]` in the first cut. Entries for any other provider or API are skipped by sync and rejected by the loader with reason `unsupported-provider-api`. Sync fetches only supported providers.
   - **Trusted endpoint.** The base URL is derived, never read. It is the unique `baseUrl` shared by all built-in chat models with the same `(provider, api)`, which is `https://openrouter.ai/api/v1` today.
     - The loader checks it is unique. If built-in models of that pair use zero or several URLs, every local entry for the pair is rejected with reason `ambiguous-endpoint`.
     - It never uses `provider.baseUrl` and never reads a URL from the file.
     - Auth is the provider's own, unchanged.
   - **Local representation, recursively strict.** Sync projects each shard row into an allowlisted local form; the loader validates a hand-edited file against the same zod schema, with every object `.strict()`. The schema:

     ```
     id: string; name: string; api: "openai-completions"; reasoning: boolean;
     thinkingLevelMap: { off|minimal|low|medium|high|xhigh|max: string | null }  // all seven keys after completion
     input: ("text"|"image")[]; contextWindow: int > 0; maxTokens: int > 0;
     inputLimits?: { images?: { resize?: { maxWidth?, maxHeight?, maxBytes?, jpegQuality?: int > 0 } } };
     compat?: { thinkingFormat?: "openrouter"; supportsStrictMode?: boolean; sendSessionAffinityHeaders?: boolean;
                requiresReasoningContentOnAssistantMessages?: boolean; supportsMidConvoSystemMessages?: boolean;
                cacheControlFormat?: <the enum Pi's OpenAICompletionsCompat declares> };
     listedPrice: { input?, output?, cacheRead?, cacheWrite?: number > 0; tiered: boolean };
     ```

     - **Compat.** The allowlist is exactly the nested fields the shard uses today for this pair. `thinkingFormat` is limited to `"openrouter"`, the only value the shard uses for this pair. As a second check, `compat` must also pass Pi's `CompatSchemasByApi["openai-completions"]`.
     - **Unrecognized fields.** Any other field at any depth is a rejection: in the file, the loader rejects the entry with reason `unrecognized-field <path>`; in sync, the row is skipped with the same reason. Examples are `baseUrl`, `headers`, `compat.headers`, `compat.baseUrl`, `compat.openRouterRouting` and `samplingParams`.
     - **Allowlist growth** needs a plan change.
     - **What pi receives.** The loader builds pi's Model from this local form plus the derived endpoint:
       `{ ...local minus listedPrice, type: "chat", provider: "openrouter", baseUrl: <derived>, cost: zeros, label: "synced" }`.
       The same local form is what telemetry records.
   - The Action calls `disableLocalCatalog()` as the first statement of its entrypoint, so its review adapter sees only the built-in list even when a `models.json` exists.
   - **Sync** makes network calls only when invoked explicitly. It sends no credential.
   - **User-Agent and version.** Sync identifies codegenie honestly: `User-Agent: codegenie/<codegenie package version> (pi-ai/<PI_AI_VERSION>)`. It selects the version-matched shard with the documented query `pi-version=<PI_AI_VERSION>`. Codegenie never sends Pi's UA, and there is no fallback to it.
4. **Telemetry.** `run.json` gains:
   - `modelCatalog.piAi`: `PI_AI_VERSION`.
   - `modelCatalog.local`: null, or `{ sha256, schemaVersion, source, syncedAt, syncedForPiAi, loaded, shadowed, rejected, warnings }`. The sha256 covers the exact bytes read at load. The load is memoized once per process, so a mid-run edit cannot change it.
   - `modelCatalog.modelsUsed`: for each `provider/id` that made a provider call, `{ source: "builtin" | "local" }`.
  - For local models, it adds `local`, the validated local form as loaded, and `endpoint`, the derived base URL.
  - For both, it adds `overrides`: the compat and routing keys `applyModelOverrides` changed. The built-in entry itself is identified by `piAi`.
5. **Prune.**
   - `sync` rewrites each fetched provider's section from the current shard minus the current built-in ids. Entries that pi-ai now ships disappear and are reported as `now built in: <ids>`.
   - Loading never needs pruning, because shadowed entries are ignored and counted (`shadowed`).
   - `provider models` prints one line when the file was synced for a different pi-ai version: "models.json synced for pi-ai X; run codegenie models sync".

## Interfaces

### `<CODEGENIE_HOME>/models.json` (schemaVersion 1)

```json
{
  "schemaVersion": 1,
  "source": "https://pi.dev/api/models/providers",
  "syncedForPiAi": "1.10.0",
  "syncedAt": "2026-12-14T16:00:00.000Z",
  "providers": {
    "openrouter": {
      "lastModified": 1797256492000,
      "etag": "\"39362311df5959bbfdf20b0aeddef91d\"",
      "models": [ { "id": "deepseek/deepseek-v4.1-flash-1214", "name": "...", "api": "openai-completions",
        "reasoning": true, "thinkingLevelMap": { "off": "none", "minimal": null, "low": "low", "medium": null,
        "high": "high", "xhigh": null, "max": "max" }, "input": ["text", "image"],
        "listedPrice": { "input": 0.15, "output": 0.6, "cacheRead": 0.003, "tiered": false },
        "contextWindow": 1048576, "maxTokens": 393216,
        "inputLimits": { "images": { "resize": { "maxWidth": 2000, "maxHeight": 2000, "maxBytes": 4718592, "jpegQuality": 80 } } },
        "compat": { "thinkingFormat": "openrouter", "supportsStrictMode": true, "sendSessionAffinityHeaders": true,
                    "requiresReasoningContentOnAssistantMessages": true } } ]
    }
  }
}
```

Load failures:
- **Whole file unreadable** (invalid JSON or an unknown `schemaVersion`): the file is ignored, the built-in list is used alone, and one warning is recorded.
- **Bad entry:** that entry is rejected with a reason, and the others still load.
- **Missing file:** the state is `absent` and nothing warns.
- **Selecting an id that was rejected or ignored:** the existing not-found error gains one line: `models.json: <id> not loaded: <reason>`.

### New module `src/provider/local-models.ts`

```ts
export type LocalCatalogStatus = {
  state: "absent" | "loaded" | "ignored" | "disabled";
  sha256?: string; schemaVersion?: number; source?: string; syncedAt?: string; syncedForPiAi?: string;
  loaded: number; shadowed: number; rejected: { provider: string; id: string; reason: string }[]; warnings: string[];
};
export function disableLocalCatalog(): void;                                        // Action only
export function localCatalogStatus(): LocalCatalogStatus;                           // memoized load
export function localCatalogModels(provider: string, builtin: readonly Model<Api>[]): Model<Api>[]; // derives the endpoint from builtin
export function localCatalogEntry(provider: string, id: string): LocalModelEntry | undefined;     // validated local form, for telemetry and display
export function isLocalModel(provider: string, id: string): boolean;
export const SUPPORTED_LOCAL_APIS: readonly { provider: string; api: string }[];   // [{ provider: "openrouter", api: "openai-completions" }]
export const localModelsFileSchema: z.ZodType<...>;                                 // recursively strict; shared by load and sync
export function projectShardRow(row: unknown): { entry: LocalModelEntry } | { skip: string }; // used by sync
```

`localCatalogModels`:
- filters out ids already in `builtin`;
- rejects entries whose `(provider, api)` is unsupported or whose endpoint is ambiguous;
- builds pi's Model as described in rule 3: completed level map, cost all zeros, derived `baseUrl`, `label: "synced"`;
- returns the entries.

The path is `getCodegeniePaths().modelsPath`.

### `src/provider/pi-ai-models.ts`

Wrap both the singleton and the per-credentials collection, after the existing auth wrapping, as `models.setProvider({ ...provider, getModels, getAllModels })`:
- `getModels()` returns the built-in models plus the local ones;
- `getAllModels()` returns the built-in list from `getAllModels?.() ?? getModels()` plus the local ones.

This applies only to providers that have local entries. No other provider object changes.

### `src/provider/models-sync.ts` and CLI

```ts
export async function syncModels(opts: { providers?: string[]; all?: boolean; fetch?: typeof fetch; now?: () => Date;
  paths?: CodegeniePaths }): Promise<SyncReport>;
type SyncReport = { perProvider: Record<string, { status: "updated" | "failed"; added: string[];
  nowBuiltIn: string[]; skipped: { id: string; reason: string }[]; error?: string }> };
```

Which providers are synced: the providers in `SUPPORTED_LOCAL_APIS`, which is only `openrouter` in the first cut. An explicit unsupported id is an `invalid_args` error that names the supported ones.

Request: `GET https://pi.dev/api/models/providers/<id>?types=chat&pi-version=<PI_AI_VERSION>` with:
- `User-Agent: codegenie/<codegenie package version> (pi-ai/<PI_AI_VERSION>)`. The codegenie version is the one `run.json` already records (`codegenieRuntime.packageVersion`).
- `accept: application/json`;
- a 15 s timeout per provider;
- concurrency 4;
- no `If-None-Match` in the first version.

Responses:
- **200:** parse an array, or `{models: [...]}`, or an object of values, as pi's `parseCatalog` does. Then:
  - keep entries where `type` is absent or `"chat"` and whose `api` is a supported one for the provider;
  - check that each row's `baseUrl` equals the derived endpoint, and skip with `endpoint-mismatch` if not; the URL is then dropped, never stored;
  - project each row through `projectShardRow`;
  - drop built-in ids, counting them as `nowBuiltIn` if they were in the old section;
  - validate, with failures as `skipped`;
  - replace the section.
- **404:** "pi.dev has no model catalog compatible with pi-ai <version>". Keep the old section, mark the provider `failed` and exit non-zero.
- **400:** "pi.dev rejected the catalog request (pi-version <version>): <response body, first 200 chars>". Keep the old section, mark the provider `failed` and exit non-zero.
- **Any other non-200, or a network error:** keep the old section, mark the provider `failed`, and exit non-zero.

The file is rewritten only when at least one provider updated. Every failure leaves the existing file working.

The file is written atomically (temp file in the home directory, then rename) with mode 0600.

CLI:
- `codegenie provider sync-models [provider...]`, plus an argv rewrite `models sync` → `provider sync-models` in `src/cli/provider-command.ts`, next to the `use` rewrite at `:28`.
- The provider command tree is declared twice, in `provider-command.ts:46` and `review-command.ts:118`. Add the subcommand to both, or confirm which is live.
- Output: one line per provider (`openrouter: +1 (deepseek/deepseek-v4.1-flash-1214), 0 now built in, 0 skipped`), then the file path.

## Implementation steps (one PR, branch `peter/583`)

Each step's tests use fixtures. No network and no model calls in tests.

1. **Schema, projection and loader** (`local-models.ts`). Tests:
   - (a) the real 1214 fixture, copied verbatim from the 2026-12-14 shard row, projects and loads. Its derived baseUrl is `https://openrouter.ai/api/v1`, it keeps `requiresReasoningContentOnAssistantMessages: true`, and its level map is complete.
   - (b) an entry with id `deepseek/deepseek-v4.1-flash-1017` and different values is ignored; `getModel` returns built-in values and `shadowed` is 1.
   - (c) each of these is rejected with its reason, while a sibling valid entry still loads: top-level `baseUrl`; top-level `headers`; nested `compat.headers`; nested `compat.baseUrl`; `compat.openRouterRouting`; `inputLimits.images.resize.extra`; an unknown provider; `openrouter` + `anthropic-messages` (`unsupported-provider-api`); a provider whose built-in chat models have no base URL (`unsupported-provider-api`, and `ambiguous-endpoint` if the pair is ever added to the allowlist); `reasoning: true` with no levels; `reasoning: true` with all levels null.
   - (d) a high-only map (`{ high: "high" }`) loads as high only: `low`, `medium` and the others are null, `modelThinkingLevels` returns `["high"]`, and `:low` normalizes to `high`.
   - (e) invalid JSON or an unknown schemaVersion gives the built-in list only, with one warning.
   - (f) `disableLocalCatalog()` gives state `disabled` and no local models.
   - (g) with a fake built-in registry where two openai-completions models use different URLs, every local entry for the pair is rejected with `ambiguous-endpoint`.
2. **Registration** (`pi-ai-models.ts`). Tests:
   - (a) `codegenie use openrouter/deepseek/deepseek-v4.1-flash-1214:high` (provider-services `use` with a fixture home) saves the model with reasoning `high`;
   - (b) `:medium` normalizes to `high` and `:xhigh` to `max`, identical to 1017;
   - (c) `provider models deepseek` lists 1214 as `synced`, with listed input, output and cacheRead, and cacheWrite shown as unknown;
   - (d) pi-runner `resolveRealModelWithReason` resolves 1214;
   - (e) `applyModelOverrides` gives the DeepSeek upstream pin, `requiresAutomaticSubmitToolChoice` is true, and `compat.requiresReasoningContentOnAssistantMessages` is true;
   - (f) auth wrapping (redaction registration) still applies to the OpenRouter provider object.
3. **Unknown cost end to end** (`pi-runner.ts` usage normalization near `:1904` and `:4054`; `review-runner.ts`; `run-artifacts.ts` cost profile; `markdown-renderer.ts`; `eval-scoring.ts` `:830`, `:915`, `:1010`, `:586`; `eval-command.ts:196`). Tests:
   - (a) a local model with `totalFromProvider: true` records the billed cost;
   - (b) a local model with `totalFromProvider: true` and total 0 records a verified 0, and an eval cap passes;
   - (c) a known charge plus one unpriced local call (`totalFromProvider: false`): the review summary omits `costUSD` and shows `unknownCostCalls: 1`; the cost profile has `costComplete: false`; the eval metric `costUSD` is undefined with `knownCostUSD` set; `maxCostUSD` is `fail` "cost unknown" even when the known part is under the cap; a repeat aggregate over that execution and a fully known one has `totals.costUSD` undefined and `unknownCostExecutions: 1`;
   - (d) an artifact replay with no paid stage keeps today's `skipped` result;
   - (e) a built-in model is unchanged: the catalog estimate is still used when the provider gives no total.
4. **Telemetry** (`run-artifacts.ts` `run.json`). Test: `modelCatalog.piAi === PI_AI_VERSION`, and `local.sha256` equals the fixture's sha256. `modelsUsed["openrouter/deepseek/deepseek-v4.1-flash-1214"]` has `source: "local"`, the validated local form, the `endpoint` and the `overrides` (the routing pin). A built-in model shows `source: "builtin"` and its overrides.
5. **Sync** (`models-sync.ts`, CLI). Use an injected `fetch` returning a shard fixture containing:
   - 1017 (built-in);
   - 1214;
   - one image model;
   - one anthropic-messages chat row;
   - one entry with `reasoning: true` and no levels;
   - one with zero output price;
   - one with `compat.headers`;
   - one whose `baseUrl` is not the derived endpoint.

   Tests:
   - (a) the file gets only 1214 and the zero-price entry. The zero-price entry has no `listedPrice.output`, and 1214 has no `listedPrice.cacheWrite`. The others are dropped or skipped, each with its reason (`unsupported-provider-api`, `levels-not-stated`, `unrecognized-field compat.headers`, `endpoint-mismatch`). No `baseUrl` is stored.
   - (b) the request carries exactly `User-Agent: codegenie/<version> (pi-ai/<PI_AI_VERSION>)` and the query `pi-version=<PI_AI_VERSION>`, and never a `pi/` product token;
   - (c) `codegenie models sync anthropic` is `invalid_args` naming `openrouter`;
   - (d) a prior file containing 1017 reports it as `nowBuiltIn` and removes it;
   - (e) a 404 and a 400 each print their specific error, keep the old section byte-identical and exit non-zero; a 500 and a network error do the same with a generic error;
   - (f) the write is atomic with mode 0600;
   - (g) `models sync` maps to `provider sync-models`.
6. **Action** (`src/github-action/entrypoint.ts`). Test: with a fixture `models.json` under `CODEGENIE_HOME`, the Action's model resolution for 1214 fails exactly as on master today.
7. **Docs.** Add a README section on `models sync` covering:
   - built-in wins;
   - unknown cost;
   - not used by the Action;
   - the source is pi.dev's catalog for the installed pi-ai version.

   Add one line in the Action docs: built-in catalog only.

## Verification beyond unit tests

- After the build, `lead-dev` or `reviewer` runs a real `codegenie models sync openrouter`. This is free, public and sends no key. Then run `codegenie use openrouter/deepseek/deepseek-v4.1-flash-1214:high` and `codegenie provider models 1214` against a scratch `CODEGENIE_HOME`, using the built `dist` (sandbox note: `tsx` hits listen EPERM).
- A paid smoke review on 1214 is **not** in scope. Catalog presence does not prove that the route or account accepts the model or its tool and effort settings (`lead-dev` 2176). That needs `operator`'s go and a cap.

## Risks

- **pi.dev catalog contract.** The endpoint is used by Pi's coding agent and is not documented for third parties. Sync identifies as codegenie and selects the version-matched catalog with the documented `pi-version` query. If pi.dev changes or blocks the endpoint, sync fails loudly and the existing file keeps working.
- **Narrow first cut.** Only OpenRouter chat over openai-completions is supported. Other providers wait for a plan change that adds their `(provider, api)` pair, their endpoint derivation and their nested allowlist.
- **Forward compatibility after a pi-ai bump.** Entries synced for an older client must work on a newer one (pi's minimum-version protocol). Entries the new compat schema rejects are dropped with a reason.
- **Reproducibility.** The shard is mutable, so a later sync can change an entry. `modelsUsed` records the effective entry, and the file hash is recorded, so a run can be re-resolved.
- **Peak pricing.** Listed base rates understate OpenRouter's peak tiers. They are display only, and cost comes from the billed total.

## Questions

- **`lead-dev`, at build time:**
  - confirm which provider command tree is live (`provider-command.ts:46` vs `review-command.ts:118`);
  - confirm `cacheControlFormat`'s enum from Pi's `OpenAICompletionsCompat`.
