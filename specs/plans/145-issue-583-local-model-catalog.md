# Plan 145: local model catalog and `codegenie models sync` (#583)

Status: draft for one review pass (`architect-2`). Base: master 06bd2d3, pi-ai 1.10.0.
Owner decisions (2026-12-14, relayed by `operator`):
- build `codegenie models sync`, which writes `<CODEGENIE_HOME>/models.json`;
- pi-ai's built-in list always wins, and a local entry only fills an id pi-ai lacks;
- a missing or invalid price is unknown, never zero;
- the file cannot set baseUrl, headers or auth;
- the GitHub Action uses the built-in list only;
- telemetry records the pi-ai version, the file hash and the resolved entry.

## Decision

`codegenie models sync` copies entries from the pi.dev catalog shard for each provider. That is the version-matched catalog Pi's own coding agent overlays on the same built-in list. Sync keeps only chat models whose `(provider, id)` is missing from pi-ai's built-in list. It writes them, through an allowlist and validation, to `models.json`.

At load, `getCodegeniePiModels` appends the valid entries to their built-in provider. It does so only for ids the built-in list still lacks, so a stale file is harmless after a pi-ai bump.

Reasoning levels and transport compat come from each entry's own explicit pi.dev data. Nothing is inherited from a sibling. A reasoning model without explicit levels is not loaded.

A local model's cost comes only from the provider's billed total. Catalog prices of local entries are never used to estimate cost. Without a billed total the call's cost is unknown.

### Facts this rests on (checked 2026-12-14)

- **pi.dev shard.** `GET https://pi.dev/api/models/providers/openrouter?types=chat` with the User-Agent `pi/1.10.0 (linux; node/v26.14.0; x64)`.
  - This is `formatUserAgent({ userAgent: "detailed", version: PI_AI_VERSION })`, both exported from `@earendil-works/pi-ai`.
  - It returned 200 with a JSON array of 540 entries: 415 chat, 77 image and 48 classifier. The server ignored `types=chat`.
  - It sent `last-modified` and `etag` headers.
  - The array contains `deepseek/deepseek-v4.1-flash-1214` in pi's Model shape: `api: "openai-completions"`, `reasoning: true`, `thinkingLevelMap {off:"none", low, high, max; minimal/medium/xhigh: null}`, `maxTokens 393216`, `cost {input 0.15, output 0.6, cacheRead 0.003, cacheWrite 0}`, and `compat {thinkingFormat:"openrouter", supportsStrictMode, sendSessionAffinityHeaders, requiresReasoningContentOnAssistantMessages}`.
  - The protocol is in `pi-coding-agent/dist/core/remote-catalog-provider.js`: `requestCatalog`, `withRemoteCatalog`. It says pi.dev "serves the newest catalog published for a minimum version at or below" the client version in the User-Agent. So the entries are vetted for this pi-ai client.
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
- **Unknown cost is already partly supported.** `run-artifacts.ts:912` and `:950` count `unknownCostCalls` when `record.costUSD === undefined`. But `review-runner.ts:1605` sums `usage.costUSD ?? 0`, and the summary omits cost only when the sum is 0 (`:1670`). Eval `maxCostUSD` treats an undefined metric as "skipped" (`eval-scoring.ts:932`).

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
   - Use the entry's own `thinkingLevelMap` and `compat` from the pi.dev shard, exactly as pi vetted them for this client version.
   - Fail closed: an entry with `reasoning: true` must have a `thinkingLevelMap` with at least one level other than `off` that is not `null`. Otherwise sync skips it with reason `levels-not-stated`, and the loader rejects it the same way if the file was hand-edited.
   - Why: a bare `reasoning: true` makes pi advertise every ordinary level. Codegenie's `normalizeReasoningLevel` (`src/provider/reasoning.ts`) and `assertReasoningSupported` pass anything through when the supported list is empty, so the guard must live at the catalog boundary.
   - With explicit levels, `:level` handling for local models is the same as for built-in ones (normalization among stated levels: `medium` becomes `high`, `xhigh` becomes `max`, as for 1017 today).
2. **Prices.**
   - Sync stores the shard's `cost` and sets `price: "listed"` only when `input` and `output` are finite and greater than 0. Otherwise it sets `price: "unknown"`. Zero is treated as missing because pi's converter zero-fills.
   - At runtime, for any call on a local model, the cost is the provider's billed total when `usage.cost.totalFromProvider === true`. Otherwise all cost fields are dropped (`costUSD` undefined). Listed prices are display only (`provider models`), labelled "listed base rate".
   - Unknown cost is never summed as zero:
     - the review summary omits `usage.costUSD` and reports `usage.unknownCostCalls` when any provider call had unknown cost;
     - the markdown renderer prints "cost unknown for N calls";
     - eval `maxCostUSD` with an unknown cost is `fail` ("cost unknown"), not `skipped`.
   - Campaign caps keep settling on provider-billed spend, as today.
3. **Security.**
   - Stored entry fields are an allowlist: `id, name, api, reasoning, thinkingLevelMap, input, inputLimits, cost, price, contextWindow, maxTokens, compat, promptCache, samplingParams, samplingParamsByThinkingLevel`.
   - These are rejected: `baseUrl`, `headers`, `provider` inside an entry (the provider is the section key), `type` other than chat, and any unknown key. The zod schema is `.strict()`.
   - At load:
     - the provider key must be a built-in provider id;
     - `api` must equal the `api` of at least one built-in chat model of that provider;
     - `compat` must validate against `CompatSchemasByApi[api]` from `@earendil-works/pi-ai/providers/compat-schema`, which has no URL, header or credential fields;
     - `baseUrl` is set from the built-in provider (`provider.baseUrl`) and never read from the file.
   - Auth is the provider's own, unchanged.
   - The Action calls `disableLocalCatalog()` as the first statement of its entrypoint, so its review adapter sees only the built-in list even when a `models.json` exists.
   - Sync is a network call only when invoked explicitly. It sends no credential.
4. **Telemetry.** `run.json` gains:
   - `modelCatalog.piAi`: `PI_AI_VERSION`.
   - `modelCatalog.local`: null, or `{ sha256, schemaVersion, source, syncedAt, syncedForPiAi, loaded, shadowed, rejected, warnings }`. The sha256 covers the exact bytes read at load. The load is memoized once per process, so a mid-run edit cannot change it.
   - `modelCatalog.modelsUsed`: for each `provider/id` that made a provider call, `{ source: "builtin" | "local", entry }`. `entry` is the effective Model after `applyModelOverrides`, with `headers` removed.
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
        "reasoning": true, "thinkingLevelMap": { "off": "none", "low": "low", "high": "high", "max": "max",
        "minimal": null, "medium": null, "xhigh": null }, "input": ["text", "image"],
        "cost": { "input": 0.15, "output": 0.6, "cacheRead": 0.003, "cacheWrite": 0 }, "price": "listed",
        "contextWindow": 1048576, "maxTokens": 393216, "compat": { "...": "as served" } } ]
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
export function localCatalogModels(provider: string, builtin: readonly Model<Api>[], providerBaseUrl: string): Model<Api>[];
export function isLocalModel(provider: string, id: string): boolean;
export const localModelsFileSchema: z.ZodType<...>;                                 // shared by load and sync
```

`localCatalogModels`:
- filters out ids already in `builtin`;
- builds `{ ...entry, type: "chat", provider, baseUrl: providerBaseUrl, label: "synced" }`;
- drops the `price` key from the object handed to pi, while `isLocalModel` and the status keep it;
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
type SyncReport = { perProvider: Record<string, { status: "updated" | "no-catalog" | "failed"; added: string[];
  nowBuiltIn: string[]; skipped: { id: string; reason: string }[]; error?: string }> };
```

Which providers are synced:
- with no arguments, every built-in provider whose `checkAuth` reports configured;
- `--all`, every built-in provider;
- explicit ids may also be given, and must be built-in ids.

Request: `GET https://pi.dev/api/models/providers/<id>?types=chat` with:
- `User-Agent: formatUserAgent({ userAgent: "detailed", version: PI_AI_VERSION })`;
- `accept: application/json`;
- a 15 s timeout per provider;
- concurrency 4;
- no `If-None-Match` in the first version.

Responses:
- **200:** parse an array, or `{models: [...]}`, or an object of values, as pi's `parseCatalog` does. Then:
  - keep entries where `type` is absent or `"chat"`;
  - drop built-in ids, counting them as `nowBuiltIn` if they were in the old section;
  - validate, with failures as `skipped`;
  - replace the section.
- **404 or 501:** remove the section (`no-catalog`).
- **Anything else, or a network error:** keep the old section, mark `failed`, and exit non-zero after writing the other providers.

The file is written atomically (temp file in the home directory, then rename) with mode 0600.

CLI:
- `codegenie provider sync-models [provider...] [--all]`, plus an argv rewrite `models sync` → `provider sync-models` in `src/cli/provider-command.ts`, next to the `use` rewrite at `:28`.
- The provider command tree is declared twice, in `provider-command.ts:46` and `review-command.ts:118`. Add the subcommand to both, or confirm which is live.
- Output: one line per provider (`openrouter: +1 (deepseek/deepseek-v4.1-flash-1214), 0 now built in, 0 skipped`), then the file path.

## Implementation steps (one PR, branch `peter/583`)

Each step's tests use fixtures. No network and no model calls in tests.

1. **Schema and loader** (`local-models.ts`). Tests:
   - (a) the 1214 fixture loads, and its baseUrl equals the OpenRouter built-in;
   - (b) a fixture entry with id `deepseek/deepseek-v4.1-flash-1017` and different cost is ignored, `getModel` returns built-in values, and `shadowed` is 1;
   - (c) entries with `baseUrl`, `headers`, an unknown key, an unknown provider, an api the provider does not use, invalid compat, or `reasoning:true` with no or all-null levels are each rejected with a reason, while a sibling valid entry still loads;
   - (d) invalid JSON or an unknown schemaVersion gives the built-in list only with one warning;
   - (e) `disableLocalCatalog()` gives state `disabled` and no local models.
2. **Registration** (`pi-ai-models.ts`). Tests:
   - (a) `codegenie use openrouter/deepseek/deepseek-v4.1-flash-1214:high` (provider-services `use` with a fixture home) saves the model with reasoning `high`;
   - (b) `:medium` normalizes to `high` and `:xhigh` to `max`, identical to 1017;
   - (c) `provider models deepseek` lists 1214 with `synced` and its listed price;
   - (d) pi-runner `resolveRealModelWithReason` resolves 1214;
   - (e) `applyModelOverrides` gives the DeepSeek upstream pin, `requiresAutomaticSubmitToolChoice` is true, and `compat.requiresReasoningContentOnAssistantMessages` is true;
   - (f) auth wrapping (redaction registration) still applies to the OpenRouter provider object.
3. **Unknown cost** (`pi-runner.ts` usage normalization near `:1904` and `:4054`, `review-runner.ts:1605` and `:1670`, `markdown-renderer.ts:183`, `eval-scoring.ts:830` and `:1010`). Tests:
   - (a) a local model with `totalFromProvider: true` records the billed cost;
   - (b) a local model with `totalFromProvider: false` and a listed price gets `costUSD` undefined and `unknownCostCalls` 1, and the summary omits `costUSD` and shows the unknown count;
   - (c) eval `maxCostUSD` with an unknown cost is `fail`;
   - (d) a built-in model is unchanged (catalog estimate still used when the provider gives no total).
4. **Telemetry** (`run-artifacts.ts` `run.json`). Test: `modelCatalog.piAi === PI_AI_VERSION`, `local.sha256` equals the fixture's sha256, and `modelsUsed["openrouter/deepseek/deepseek-v4.1-flash-1214"]` is `{source:"local", entry}` with no `headers`. A built-in model shows `source:"builtin"`.
5. **Sync** (`models-sync.ts`, CLI). Use an injected `fetch` returning a shard fixture containing 1017 (built-in), 1214, one image model, one entry with `reasoning:true` and no levels, and one with zero output price. Tests:
   - (a) the file gets only 1214 and the zero-price entry, the latter with `price:"unknown"`, while the image model is dropped and the no-levels entry is skipped with its reason;
   - (b) the User-Agent is exactly the pi-ai detailed form;
   - (c) a prior file containing 1017 reports it as `nowBuiltIn` and removes it;
   - (d) a 404 removes the section, and a 500 keeps the old section and exits non-zero;
   - (e) the write is atomic with mode 0600;
   - (f) `models sync` maps to `provider sync-models`.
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

- **pi.dev catalog contract.** The endpoint is used by Pi's coding agent and is not documented for third parties. We identify with pi-ai's own User-Agent string, the same value pi-ai sends to providers by default. If pi.dev changes or blocks it, sync fails loudly and the existing file keeps working.
- **Forward compatibility after a pi-ai bump.** Entries synced for an older client must work on a newer one (pi's minimum-version protocol). Entries the new compat schema rejects are dropped with a reason.
- **Reproducibility.** The shard is mutable, so a later sync can change an entry. `modelsUsed` records the effective entry, and the file hash is recorded, so a run can be re-resolved.
- **Peak pricing.** Listed base rates understate OpenRouter's peak tiers. They are display only, and cost comes from the billed total.

## Questions

- **`operator` → owner:** is it acceptable for codegenie to read pi.dev's catalog endpoint with the pi-ai User-Agent? This is my recommendation: codegenie is a pi-ai client, and this is the version-matched catalog pi-ai's own agent uses. If not, the fallback is no sync source with compat, and `sync` would have to be dropped or limited to models whose compat a built-in sibling proves. I do not recommend that.
- **`lead-dev` at build time:**
  - confirm which provider command tree is live (`provider-command.ts:46` vs `review-command.ts:118`);
  - confirm that `CompatSchemasByApi` validates through pi-schema's public check function from a public subpath.
