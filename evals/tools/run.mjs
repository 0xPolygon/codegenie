#!/usr/bin/env node
/**
 * Plan 153: Tool-specific model eval runner (evals/tools/run.mjs).
 *
 * Usage:
 *   node evals/tools/run.mjs --models opus,deepseek --surfaces current,six \
 *     [--family <name>] [--cases <dir>] [--k 3] [--out <dir>] [--dry-run] [--cap <usd>]
 *
 * Uses compiled dist/ directly (RepositoryIndex, buildRepositoryToolDefinitions({ stage: 7 }),
 * createPiRunner / LlmRunner.runText, Stage 7 packet budget), captures post-packing
 * LlmToolResultSummary via request.onToolResults bound to exact packed tool results, and meters
 * live spend through evals/runner/http1-meter.mjs via createRealPiAiAdapter + fetchForCall.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMeter, routes as METER_ROUTES } from '../runner/http1-meter.mjs';
import { http1Fetch } from '../runner/http1-fetch.mjs';
import { aggregateResults, comparePairedSuccessRounds, scoreTrial } from './checkers.mjs';
import { DEFAULT_CASES_DIR, loadCases, REPO_ROOT } from './loader.mjs';

const DIST_DIR = path.join(REPO_ROOT, 'dist');
const METER_PATH = path.join(REPO_ROOT, 'evals', 'runner', 'http1-meter.mjs');
const HTTP1_FETCH_PATH = path.join(REPO_ROOT, 'evals', 'runner', 'http1-fetch.mjs');
const OPENROUTER_API = 'https://openrouter.ai/api/v1';

export const LIVE_FETCHER = http1Fetch;

// Exact Stage 9 verifier budget (src/pipeline/verifier.ts VERIFIER_TOOL_BUDGET).
export const STAGE9_VERIFIER_TOOL_BUDGET = Object.freeze({
  maxInvestigationRounds: 3,
  maxResultChars: 96_000,
  maxSingleToolResultChars: 6_000,
  maxDiscoveryResultChars: 4_000
});

const SYSTEM_PROMPT = [
  'You are answering a focused repository inspection task using the provided repository tools.',
  'Always inspect the pinned repository with tools before answering.',
  'Follow the requested output format exactly. Do not guess or fabricate lines or paths.'
].join(' ');

export const ANSWER_FORMAT_INSTRUCTIONS = Object.freeze({
  exact_string: 'Output format: reply with ONLY the exact requested value, character for character as it appears, on a single plain line. Add no prose, labels, units, or markdown, and do not wrap the value in quotes or backticks.',
  line_range: 'Output format: reply with ONLY the exact 1-based range as path:START-END on a single plain line (no prose, quotes, backticks, or markdown).',
  path_line_set: 'Output format: reply with ONLY the matching entries, one per line, in the exact format requested above (no bullets, numbering, prose, backticks, or extra paths).',
  path_set: 'Output format: reply with ONLY the matching repo-relative file paths, one per plain line (no bullets, numbering, prose, backticks, or extra paths).',
  absence_check: 'Output format: if none exist or the request is rejected, reply with ONLY `none` (or `not found` if explicitly requested above) on a single plain line, with no file paths or line numbers.'
});

const MODEL_SPECS = {
  opus: {
    key: 'opus',
    route: 'opus',
    provider: 'openrouter',
    model: 'anthropic/claude-opus-5.5',
    reasoning: 'high',
    maxOutputTokens: 128_000,
    concurrency: 6
  },
  deepseek: {
    key: 'deepseek',
    route: 'inferact',
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash-1214',
    reasoning: 'high',
    maxOutputTokens: 393_216,
    concurrency: 10
  }
};

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function hashDirectory(dir) {
  const files = [];
  const visit = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  visit(dir);
  const h = createHash('sha256');
  for (const full of files) {
    const rel = path.relative(dir, full);
    h.update(`${rel}\0`);
    h.update(readFileSync(full));
  }
  return { fileCount: files.length, sha256: h.digest('hex') };
}

export async function loadDistModules(distDir = DIST_DIR) {
  if (!existsSync(path.join(distDir, 'llm', 'pi-runner.js'))) {
    throw new Error(`Compiled dist/ not found at ${distDir}. Run "pnpm build" first.`);
  }
  const load = (rel) => import(pathToFileURL(path.join(distDir, rel)).href);
  const [configMod, diffMod, gitMod, packMod, piRunnerMod, pktBuilderMod, providerMod, repoIdxMod, telMod, toolDefsMod] = await Promise.all([
    load('config/schema.js'),
    load('git/diff-parser.js'),
    load('git/git-client.js'),
    load('llm/search-result-packing.js'),
    load('llm/pi-runner.js'),
    load('pipeline/packet-builder.js'),
    load('provider/provider-services.js'),
    load('repo/repository-index.js'),
    load('telemetry/run-artifacts.js'),
    load('llm/tool-definitions.js')
  ]);
  return { configMod, diffMod, gitMod, packMod, piRunnerMod, pktBuilderMod, providerMod, repoIdxMod, telMod, toolDefsMod };
}

function makeNullTelemetry(dist) {
  return dist.telMod.createRunTelemetry({
    telemetryConfig: { ...dist.configMod.defaultConfig.telemetry, enabled: false }
  }).recorder;
}

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }
  async acquire(signal) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this.waiters.push(waiter);
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(signal.reason ?? new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    this.active += 1;
  }
  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next.resolve();
  }
}

function wrapResponseRelease(response, onDone) {
  let released = false;
  const finish = () => {
    if (released) return;
    released = true;
    onDone();
  };
  if (!response.body) {
    finish();
    return response;
  }
  const reader = response.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    }
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

const LENIENT_CONTEXT_NOTE = 'Note: context applies only with path or hunkId; returning change overview instead.\n';

/**
 * Harness-side Plan 153/154 candidate (b): wraps ONLY `read_change` on `current` so a
 * no-selector call with `context` drops `context` and returns the overview with a one-line note,
 * while preserving strict cursor validation (including placeholder-cursor refusals). Zero `src/` edits.
 */
function wrapLenientReadChangeTool(tool) {
  return {
    ...tool,
    execute: async (args, signal) => {
      const input = args && typeof args === 'object' && !Array.isArray(args) ? args : null;
      const noSelectorWithContext = Boolean(
        input && input.path === undefined && input.hunkId === undefined && input.context !== undefined
      );
      if (!noSelectorWithContext) return tool.execute(args, signal);
      const { context: _dropped, ...overviewArgs } = input;
      if (overviewArgs.cursor === '') delete overviewArgs.cursor;
      const res = await tool.execute(overviewArgs, signal);
      if (res?.isError) return res;
      return {
        ...res,
        ...(typeof res?.text === 'string' ? { text: `${LENIENT_CONTEXT_NOTE}${res.text}` } : {}),
        ...(res?.packable ? { packable: { ...res.packable, open: `${LENIENT_CONTEXT_NOTE}${res.packable.open ?? ''}` } } : {})
      };
    }
  };
}

/**
 * Build a pinned RepositoryIndex and Stage 7/9 RepositoryToolDefinitions for a case + surface.
 * When repoIndexCache is provided, immutable (repoPath, base, head) RepositoryIndex instances
 * are reused across cases and surfaces (matching production's single index per PR) so web-tree-sitter
 * WASM linear memory is not exhausted by building hundreds of duplicate indexes in one process.
 * When envOpts.useBuiltSurfaceOnly is true (Plan 154 multi-dist --arm mode), the arm's compiled dist/
 * is used directly without setting review.toolSurface or applying eval-side wrappers.
 */
export async function buildCaseEnvironment(caseDef, surface, dist, repoIndexCache = null, envOpts = {}) {
  const { configMod, diffMod, gitMod, pktBuilderMod, repoIdxMod, toolDefsMod } = dist;
  const useBuiltSurfaceOnly = Boolean(envOpts?.useBuiltSurfaceOnly);
  const underlyingSurface = useBuiltSurfaceOnly
    ? undefined
    : (surface === 'current_lenient_read_change' ? 'current' : surface);
  const cfg = structuredClone(configMod.defaultConfig);
  if (underlyingSurface !== undefined) {
    cfg.review.toolSurface = underlyingSurface;
  }

  const indexKey = `${caseDef.repoPath}\0${caseDef.base ?? ''}\0${caseDef.head}`;
  let shared = repoIndexCache?.get(indexKey);
  if (!shared) {
    const git = gitMod.createGitClient(caseDef.repoPath);
    const baseSha = caseDef.base ?? caseDef.head;
    const rawDiff = caseDef.base
      ? execFileSync('git', [
          '-C', caseDef.repoPath,
          '-c', 'core.quotepath=off', '-c', 'diff.mnemonicPrefix=false',
          'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=3',
          '--find-renames', '--find-copies', '--diff-algorithm=myers',
          '--src-prefix=a/', '--dst-prefix=b/', caseDef.base, caseDef.head, '--'
        ], {
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024
        })
      : '';
    const diff = rawDiff ? diffMod.parseDiff(rawDiff) : { files: [] };

    const resolved = {
      mode: 'commit_range',
      repoRoot: caseDef.repoPath,
      baseRef: baseSha,
      headRef: caseDef.head,
      baseSha,
      headSha: caseDef.head,
      effectiveMergeBase: baseSha,
      rawDiff,
      commits: []
    };
    const indexCfg = structuredClone(configMod.defaultConfig);
    const repoIndex = await repoIdxMod.buildRepositoryIndex(
      resolved,
      diff.files,
      [],
      indexCfg,
      makeNullTelemetry(dist),
      { git }
    );
    shared = { rawDiff, diff, repoIndex };
    repoIndexCache?.set(indexKey, shared);
  }
  const { rawDiff, diff, repoIndex } = shared;

  const searchScopePaths = caseDef.assignment
    ? { head: [caseDef.assignment.path], base: [caseDef.assignment.path] }
    : undefined;
  const currentHunks = caseDef.assignment?.hunkIds;

  const stage = caseDef.stage === 9 ? 9 : 7;
  const rawTools = toolDefsMod.buildRepositoryToolDefinitions(repoIndex.tools, {
    stage,
    ...(underlyingSurface !== undefined ? { toolSurface: underlyingSurface } : {}),
    includeLikelyTests: Boolean(caseDef.includeLikelyTests),
    ...(searchScopePaths ? { searchScopePaths } : {}),
    ...(rawDiff ? { changedDiff: diff } : {}),
    ...(currentHunks ? { currentHunks } : {})
  });
  const tools = !useBuiltSurfaceOnly && surface === 'current_lenient_read_change'
    ? rawTools.map((t) => (t.name === 'read_change' ? wrapLenientReadChangeTool(t) : t))
    : rawTools;
  const budget = stage === 9
    ? { ...STAGE9_VERIFIER_TOOL_BUDGET }
    : pktBuilderMod.PACKET_TOOL_BUDGET ?? pktBuilderMod.toolBudget('normal', 'standard'); // toolBudget: builds before Plan 160
  const surfaceDigest = sha256(JSON.stringify({
    surface,
    ...(!useBuiltSurfaceOnly && surface === 'current_lenient_read_change' ? { lenientContextNote: LENIENT_CONTEXT_NOTE } : {}),
    tools: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
  }));

  return { repoIndex, tools, budget, diff, cfg, stage, surfaceDigest };
}

/**
 * Build the opening user prompt for a tool-eval case (including optional openingWitness for reread-twin cases).
 */
export function buildCasePrompt(caseDef) {
  const formatInstruction = ANSWER_FORMAT_INSTRUCTIONS[caseDef.answerFormat];
  assert(formatInstruction, `Missing ANSWER_FORMAT_INSTRUCTIONS entry for answerFormat=${String(caseDef.answerFormat)}`);
  const parts = [caseDef.task, formatInstruction];
  if (caseDef.assignment) {
    parts.push(`Assigned diff scope: path=${caseDef.assignment.path}, hunkIds=${caseDef.assignment.hunkIds.join(', ')}.`);
  }
  if (caseDef.openingWitness) {
    const { path: wPath, side, lines: [s, e] } = caseDef.openingWitness;
    const sha = side === 'base' ? (caseDef.base ?? caseDef.head) : caseDef.head;
    const raw = execFileSync('git', ['-C', caseDef.repoPath, 'show', `${sha}:${wPath}`], { encoding: 'utf8' });
    const slice = raw.split('\n').slice(s - 1, e).map((line, i) => `${String(s + i).padStart(5)} ${line}`).join('\n');
    parts.push(`Opening witness (${wPath}@${side}:${s}-${e}):\n\`\`\`\n${slice}\n\`\`\``);
  }
  return parts.join('\n\n');
}

/**
 * Wrap any PiAiAdapter to capture exact post-packing toolResult messages sent to the model,
 * binding each toolCallId -> { args, visibleContent } in lockstep with request.onToolResults.
 */
function wrapAdapterWithTranscriptCapture(innerAdapter, capture) {
  return {
    ...innerAdapter,
    resolveModel: (req) => innerAdapter.resolveModel(req),
    ...(innerAdapter.resolveModelWithReason ? { resolveModelWithReason: (req, sig) => innerAdapter.resolveModelWithReason(req, sig) } : {}),
    ...(innerAdapter.explainUnresolvedModel ? { explainUnresolvedModel: (req) => innerAdapter.explainUnresolvedModel(req) } : {}),
    ...(innerAdapter.validateToolCall ? { validateToolCall: (tools, tc) => innerAdapter.validateToolCall(tools, tc) } : {}),
    complete: async (model, context, options) => {
      for (const msg of context.messages ?? []) {
        if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part?.type === 'toolCall' && part.id) {
              capture.argsById.set(part.id, part.arguments ?? {});
            }
          }
        } else if (msg?.role === 'toolResult' && msg.toolCallId) {
          const text = Array.isArray(msg.content)
            ? msg.content.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p))).join('\n')
            : String(msg.content ?? '');
          capture.visibleContentById.set(msg.toolCallId, text);
        }
      }
      const res = await innerAdapter.complete(model, context, options);
      if (Array.isArray(res?.content)) {
        for (const part of res.content) {
          if (part?.type === 'toolCall' && part.id) {
            capture.argsById.set(part.id, part.arguments ?? {});
          }
        }
      }
      return res;
    }
  };
}

/**
 * Typed failure classifier for Plan 153's symmetric paired-censoring rule (lead-dev 4739, reviewer 4742).
 * Inspects CodegenieError.code, err.context.reason, Node errno codes, and http1-meter DispatchFailure.kind
 * before any message fallback:
 *  - 'infrastructure': genuine provider/transport/upstream/meter-cap outage (triggers paired replacement once).
 *  - 'model_or_budget': model timeout, length limit, empty/non-complete stop, schema/arg/budget exhaustion
 *    (stays scored as 0 without replacement).
 */
export function classifyTrialFailure(err) {
  if (!err) return { failureKind: null, failureCode: null, failureContextReason: null };
  const code = typeof err === 'object' ? (err.code ?? null) : null;
  const ctxReason = typeof err === 'object' ? (err.context?.reason ?? null) : null;
  const dispatchKind = typeof err === 'object' ? (err.kind ?? null) : null;
  const msg = typeof err === 'string' ? err : (err instanceof Error ? err.message : String(err));
  const lower = msg.toLowerCase();

  // 1. Explicit typed infrastructure failures (CodegenieError / http1-meter DispatchFailure / Node socket errnos)
  if (code === 'provider_unavailable' || code === 'rate_limited') {
    return { failureKind: 'infrastructure', failureCode: code, failureContextReason: ctxReason };
  }
  if (dispatchKind === 'provider' || dispatchKind === 'transport' || dispatchKind === 'cap') {
    return { failureKind: 'infrastructure', failureCode: code ?? `dispatch_${dispatchKind}`, failureContextReason: ctxReason };
  }
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_SOCKET'].includes(String(code))) {
    return { failureKind: 'infrastructure', failureCode: String(code), failureContextReason: ctxReason };
  }

  // 2. Explicit typed model/budget/timeout/length/schema failures (NEVER replaced)
  if (['llm_schema_invalid', 'invalid_args', 'budget_exhausted', 'provider_policy_block', 'config_error'].includes(String(code))) {
    return { failureKind: 'model_or_budget', failureCode: String(code), failureContextReason: ctxReason };
  }
  if (code === 'llm_call_failed') {
    if (['timeout', 'aborted', 'length', 'empty', 'budget_exhausted'].includes(String(ctxReason))) {
      return { failureKind: 'model_or_budget', failureCode: code, failureContextReason: ctxReason };
    }
    if (/\b(?:timed?\s*out|aborted|length\s*limit|non-complete\s*stopreason|budget\s*exhausted|empty)\b/u.test(lower)) {
      return { failureKind: 'model_or_budget', failureCode: code, failureContextReason: ctxReason };
    }
    if (/\b(?:http\s*(?:429|5\d\d)|rate\s*limit|econnreset|etimedout|socket\s*hang\s*up|premature\s*close|upstream|transport|usage\s*limit)\b/u.test(lower)) {
      return { failureKind: 'infrastructure', failureCode: code, failureContextReason: ctxReason };
    }
    return { failureKind: 'model_or_budget', failureCode: code, failureContextReason: ctxReason };
  }

  // 3. Untyped Error/string fallback (strictly excludes model timeouts/length/empty stops)
  if (/\b(?:model[_\s]?timeout|per[_\s-]?pass[_\s]?timeout|timed?\s*out|empty[_\s]?response|length[_\s]?stop|length\s*limit|max_tokens|schema_invalid|tool_budget_exhausted)\b/u.test(lower)
      && !/\b(?:etimedout|econnreset|socket|provider_unavailable|rate_limited|http\s*(?:429|5\d\d)|billing\s*cap)\b/u.test(lower)) {
    return { failureKind: 'model_or_budget', failureCode: code, failureContextReason: ctxReason };
  }
  if (/\b(?:provider_unavailable|rate_limited|http\s*(?:429|500|502|503|504)|econnreset|econnrefused|etimedout|enotfound|ehostunreach|socket\s*hang\s*up|premature\s*close|fetch\s*failed|transport|upstream|billing\s*cap|cap\s*reached)\b/u.test(lower)) {
    return { failureKind: 'infrastructure', failureCode: code, failureContextReason: ctxReason };
  }
  return { failureKind: 'model_or_budget', failureCode: code, failureContextReason: ctxReason };
}

export function isInfrastructureFailure(trialOrError) {
  if (trialOrError && typeof trialOrError === 'object' && 'failureKind' in trialOrError) {
    return trialOrError.failureKind === 'infrastructure';
  }
  return classifyTrialFailure(trialOrError).failureKind === 'infrastructure';
}

/**
 * Execute all compared surfaces for a single (caseDef, modelSpec, draw) tuple with Plan 153's
 * symmetric paired-censoring rule: on genuine infrastructure failure in any surface on attempt 1,
 * replace ALL surfaces for that tuple once (retaining attempt-1 receipts). If attempt 2 still
 * hits an infrastructure failure in any surface, mark all surfaces in the tuple inconclusive.
 */
export async function runPairedUnitWithCensoring({ caseDef, surfaces, modelSpec, draw, runOneSurface }) {
  const replacedAttempts = [];
  const attempt1 = [];
  for (const surface of surfaces) {
    attempt1.push(await runOneSurface(surface, 1));
  }
  const hasInfra1 = attempt1.some((t) => t.failedTrial && isInfrastructureFailure(t));
  if (!hasInfra1) {
    return { trials: attempt1.map((t) => ({ ...t, attempt: 1, inconclusive: false })), replacedAttempts };
  }
  replacedAttempts.push(...attempt1.map((t) => ({ ...t, attempt: 1, replacedByCensoring: true })));
  const attempt2 = [];
  for (const surface of surfaces) {
    attempt2.push(await runOneSurface(surface, 2));
  }
  const hasInfra2 = attempt2.some((t) => t.failedTrial && isInfrastructureFailure(t));
  return {
    trials: attempt2.map((t) => ({ ...t, attempt: 2, inconclusive: hasInfra2 })),
    replacedAttempts
  };
}

/**
 * Resolve OpenRouter API key strictly in-process: OPENROUTER_API_KEY env var first,
 * falling back to Codegenie's stored provider login (never logged or persisted).
 */
export function resolveOpenRouterApiKey(dist, env = process.env) {
  if (env.OPENROUTER_API_KEY && env.OPENROUTER_API_KEY.trim().length > 0) {
    return env.OPENROUTER_API_KEY.trim();
  }
  const paths = dist.providerMod.getCodegeniePaths(undefined, env);
  const storage = dist.providerMod.createFileAuthStorage(paths);
  const entry = storage.get('openrouter');
  if (entry && entry.type === 'api_key' && typeof entry.apiKey === 'string' && entry.apiKey.trim().length > 0) {
    return entry.apiKey.trim();
  }
  return null;
}

/**
 * Create a validated fetchForCall routing every OpenRouter request through evals/runner/http1-meter.mjs.
 */
export function makeMeteredFetchForCall({ modelSpec, meter, sem, label, onWireInspect }) {
  const route = METER_ROUTES[modelSpec.route];
  assert(route, `Unknown meter route ${modelSpec.route}`);
  return (call) => ({
    fetch: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, 'POST');
      const body = await request.json();
      assert.equal(call.provider, 'openrouter');
      assert.equal(call.modelId, modelSpec.model);
      assert.equal(call.reasoningSelected, modelSpec.reasoning, `reasoningSelected mismatch on ${label}`);
      assert.equal(body.stream, true, `stream !== true on ${label}`);
      const wireMaxTokens = body.max_tokens ?? body.max_completion_tokens;
      assert.equal(wireMaxTokens, modelSpec.maxOutputTokens, `Wire max_tokens mismatch on ${label}: got ${wireMaxTokens}`);

      if (route.nativeMessages) {
        assert(request.url.startsWith(`${OPENROUTER_API}/messages`), `Unexpected native URL ${request.url}`);
        assert.equal(body.thinking?.type, 'adaptive', `Expected adaptive thinking on ${label}`);
        assert.equal(body.thinking?.block_binding?.prefix_mismatch_behavior, 'drop_block', `Expected drop_block binding on ${label}`);
        assert.equal(body.output_config?.effort, modelSpec.reasoning, `Expected output_config.effort=${modelSpec.reasoning} on ${label}`);
        assert((request.headers.get('anthropic-beta') ?? '').includes('thinking-binding-controls-2026-08-01'), `Missing anthropic-beta header on ${label}`);
      } else {
        assert.equal(request.url, `${OPENROUTER_API}/chat/completions`, `Unexpected chat URL ${request.url}`);
        assert.equal(body.reasoning?.effort, modelSpec.reasoning, `Expected reasoning.effort=${modelSpec.reasoning} on ${label}`);
      }

      if (onWireInspect) {
        onWireInspect({
          call,
          url: request.url,
          body,
          route: modelSpec.route,
          reasoningSelected: call.reasoningSelected,
          wireReasoning: route.nativeMessages
            ? { thinkingType: body.thinking?.type, effort: body.output_config?.effort }
            : { effort: body.reasoning?.effort },
          wireMaxTokens
        });
      }

      if (sem) await sem.acquire(request.signal);
      let sent;
      try {
        if (route.nativeMessages) {
          sent = await meter.send(modelSpec.route, label, body, request.signal, request.headers);
        } else {
          sent = await meter.send(modelSpec.route, label, body, request.signal);
        }
      } catch (err) {
        if (sem) sem.release();
        throw err;
      }
      return wrapResponseRelease(sent.response, () => {
        if (sem) sem.release();
        meter.reconcile().catch(() => {});
      });
    }
  });
}

/**
 * Execute one tool-eval trial through production createPiRunner().runText() + production tool packer.
 */
export async function executeTrial({
  caseDef, surface, modelSpec, draw, adapter, fetchForCall, wireRequests = [], dist, env: prebuiltEnv, timeoutMs = 120_000
}) {
  const env = prebuiltEnv ?? await buildCaseEnvironment(caseDef, surface, dist);
  const capture = { argsById: new Map(), visibleContentById: new Map() };
  const wrappedAdapter = wrapAdapterWithTranscriptCapture(adapter, capture);

  const cfg = structuredClone(env.cfg);
  cfg.llm.provider = modelSpec.provider;
  cfg.llm.model = modelSpec.model;
  cfg.llm.reasoning = modelSpec.reasoning;

  let usageTokens = { input: 0, output: 0, total: 0 };
  const runAbort = new AbortController();
  const noopLogger = { debug() {}, info() {}, warn() {}, error() {} };
  const runner = dist.piRunnerMod.createPiRunner({
    llmConfig: cfg.llm,
    reviewConfig: cfg.review,
    telemetry: makeNullTelemetry(dist),
    logger: noopLogger,
    runSignal: runAbort.signal,
    adapter: wrappedAdapter,
    ...(fetchForCall ? { fetchForCall } : {}),
    hooks: {
      checkpoint: () => 'ok',
      reserve: () => true,
      releaseReservation: () => undefined,
      onUsage: (u) => {
        usageTokens.input += Number(u?.inputTokens ?? 0);
        usageTokens.output += Number(u?.outputTokens ?? 0);
        usageTokens.total += Number(u?.totalTokens ?? ((u?.inputTokens ?? 0) + (u?.outputTokens ?? 0)));
      }
    }
  });

  const collectedSummaries = [];
  const prompt = buildCasePrompt(caseDef);

  let answerText = '';
  let rounds = 0;
  let failedTrial = false;
  let failureReason = null;
  let failureKind = null;
  let failureCode = null;
  let failureContextReason = null;

  try {
    const result = await runner.runText({
      stage: env.stage ?? 7,
      prompt,
      systemPrompt: SYSTEM_PROMPT,
      templateVersion: 'tool-eval-v1',
      tools: env.tools,
      toolBudget: env.budget,
      timeoutMs,
      telemetryContext: {
        workerId: `tool-eval-${caseDef.id}-${surface}-d${draw}`,
        packetId: caseDef.id,
        toolSurface: surface,
        ...(env.stage === 9 ? {} : { stage7Phase: 'review' })
      },
      onToolResults: (summaries) => {
        for (const s of summaries) collectedSummaries.push(s);
      }
    });
    answerText = result.text ?? '';
    rounds = result.investigationRounds ?? 0;
  } catch (err) {
    failedTrial = true;
    failureReason = err instanceof Error ? err.message : String(err);
    const classified = classifyTrialFailure(err);
    failureKind = classified.failureKind;
    failureCode = classified.failureCode;
    failureContextReason = classified.failureContextReason;
  }

  const toolTranscript = collectedSummaries.map((summary) => ({
    id: summary.id,
    tool: summary.tool,
    args: capture.argsById.get(summary.id) ?? {},
    summary,
    visibleContent: capture.visibleContentById.get(summary.id) ?? summary.preview ?? ''
  }));

  const scored = scoreTrial({
    caseDef,
    surface,
    answerText,
    toolTranscript,
    rounds,
    tokens: usageTokens.total > 0 ? usageTokens : null,
    failedTrial,
    failureReason
  });

  return {
    ...scored,
    model: modelSpec.key,
    reasoningSelected: modelSpec.reasoning,
    draw,
    surfaceDigest: env.surfaceDigest,
    failureKind,
    failureCode,
    failureContextReason,
    wireRequests,
    answerText,
    toolTranscript: toolTranscript.map((r) => ({
      id: r.id,
      tool: r.tool,
      args: r.args,
      status: r.summary?.status,
      errorCode: r.summary?.errorCode,
      resultChars: r.summary?.resultChars,
      truncated: r.summary?.truncated,
      deliveredRanges: r.summary?.deliveredRanges
    }))
  };
}

/**
 * Preflight a paged_continuation case through the actual production tool AND result packer
 * at env.budget.maxDiscoveryResultChars to verify page 1 omits the target fact and emits a cursor.
 */
export async function preflightContinuationCase(caseDef, surface, dist, repoIndexCache = null, envOpts = {}) {
  if (!caseDef.continuationPreflight) return { ok: true, skipped: true };
  const env = await buildCaseEnvironment(caseDef, surface, dist, repoIndexCache, envOpts);
  const { tool: toolName, args, expectedOmittedFact } = caseDef.continuationPreflight;
  const tool = env.tools.find((t) => t.name === toolName);
  if (!tool) return { ok: false, reason: `tool_not_on_surface:${toolName}` };
  const rawRes = await tool.execute(args, new AbortController().signal);
  const isSource = toolName === 'read_change'
    ? (typeof args?.path === 'string' || typeof args?.hunkId === 'string')
    : ['read_symbol', 'read_range', 'find_definition', 'read_definition', 'read_diff_blocks'].includes(toolName);
  const allowance = isSource ? env.budget.maxResultChars : env.budget.maxDiscoveryResultChars;
  const text = rawRes?.packable
    ? dist.packMod.packTextToolResult(rawRes, allowance).text
    : (typeof rawRes?.text === 'string' ? rawRes.text : JSON.stringify(rawRes));
  const cursorMatch = text.match(/\bcursor[=:\s"']+([A-Za-z0-9._~+/=-]{8,})/u);
  const hasCursor = Boolean(cursorMatch);
  const omitsTarget = expectedOmittedFact ? !text.includes(expectedOmittedFact) : true;
  return {
    ok: hasCursor && omitsTarget,
    hasCursor,
    omitsTarget,
    page1Chars: text.length,
    allowance,
    cursorSample: cursorMatch ? cursorMatch[1].slice(0, 16) : null
  };
}

function parseCliArgs(argv) {
  const opts = {
    models: ['opus', 'deepseek'],
    surfaces: ['current'],
    arms: [],
    family: null,
    casesDir: DEFAULT_CASES_DIR,
    extraCasesDirs: [],
    k: 3,
    outDir: null,
    dryRun: false,
    cap: 40,
    repoMap: {}
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--models') opts.models = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--surfaces') opts.surfaces = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--arm') {
      const spec = argv[++i];
      const eq = spec.indexOf('=');
      if (eq <= 0 || eq === spec.length - 1) {
        throw new Error(`--arm requires <name>=<distDir>, got: ${spec}`);
      }
      const name = spec.slice(0, eq).trim();
      const distDir = path.resolve(spec.slice(eq + 1).trim());
      if (opts.arms.some((entry) => entry.name === name)) {
        throw new Error(`Duplicate --arm name: ${name}`);
      }
      opts.arms.push({ name, distDir });
    } else if (a === '--family') opts.family = argv[++i];
    else if (a === '--cases') opts.casesDir = path.resolve(argv[++i]);
    else if (a === '--extra-cases') opts.extraCasesDirs.push(path.resolve(argv[++i]));
    else if (a === '--k') opts.k = Number(argv[++i]);
    else if (a === '--out') opts.outDir = path.resolve(argv[++i]);
    else if (a === '--cap') opts.cap = Number(argv[++i]);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--repo-map') {
      const [k, v] = argv[++i].split('=');
      opts.repoMap[k] = v;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (opts.arms.length > 0) {
    opts.surfaces = opts.arms.map((entry) => entry.name);
  }
  return opts;
}

/**
 * Count exact #682 exposure calls (architect-2 4887 predicate):
 * read_change with context present and neither path nor hunkId supplied.
 */
export function countReadChangeNoSelectorContextExposure(trials) {
  const byGroup = {};
  for (const t of trials) {
    const key = `${t.model}|${t.family}|${t.surface}`;
    byGroup[key] ??= { matchingCalls: 0, matchingTrials: 0, totalTrials: 0 };
    byGroup[key].totalTrials += 1;
    let callsInTrial = 0;
    for (const tc of t.toolTranscript ?? []) {
      if (
        tc.tool === 'read_change' &&
        tc.args &&
        tc.args.context !== undefined &&
        tc.args.path === undefined &&
        tc.args.hunkId === undefined
      ) {
        callsInTrial += 1;
      }
    }
    byGroup[key].matchingCalls += callsInTrial;
    if (callsInTrial > 0) byGroup[key].matchingTrials += 1;
  }
  return byGroup;
}

async function resolveRealAdapterForModel(dist, modelSpec, apiKey, homeDir) {
  const auth = { type: 'api_key', apiKey };
  const deny = () => { throw new Error('Tool eval credential storage is read-only'); };
  const realAdapter = dist.piRunnerMod.createRealPiAiAdapter({
    codegenieHome: homeDir,
    authStorage: {
      get: (p) => (p === 'openrouter' ? auth : undefined),
      loadAll: () => ({ openrouter: auth }),
      set: deny,
      delete: deny,
      clear: deny
    }
  });
  const selection = await realAdapter.resolveModelWithReason({ provider: 'openrouter', model: modelSpec.model });
  assert(selection.model?.raw && selection.model.provider === 'openrouter' && selection.model.id === modelSpec.model,
    `Failed to resolve OpenRouter model ${modelSpec.model}`);
  return {
    ...realAdapter,
    resolveModel: ({ provider, model }) => (provider === 'openrouter' && model === modelSpec.model ? selection.model : undefined)
  };
}

function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

/**
 * Validate live output directory (operator 4744, architect 4749, reviewer 4761): --out is mandatory
 * for live runs and must resolve outside the canonical repository root (including through symlinks)
 * so private transcripts/ledgers never land in git.
 */
export function assertLiveOutDir(outDir, repoRoot = REPO_ROOT) {
  if (!outDir) {
    throw new Error('--out <dir> is required for live Plan 153 runs (choose a private directory outside the repository).');
  }
  const canonicalOut = canonicalizePath(outDir);
  const canonicalRepo = canonicalizePath(repoRoot);
  const rel = path.relative(canonicalRepo, canonicalOut);
  const isOutside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (!isOutside) {
    throw new Error(`--out directory (${canonicalOut}) must be outside the repository root (${canonicalRepo}).`);
  }
  return canonicalOut;
}

async function main() {
  const opts = parseCliArgs(process.argv);
  const multiArm = opts.arms.length > 0;
  const distBySurface = {};
  const armDistDigests = {};
  const repoIndexCacheBySurface = {};
  let defaultDist;
  let distDigest;
  if (multiArm) {
    for (const arm of opts.arms) {
      distBySurface[arm.name] = await loadDistModules(arm.distDir);
      armDistDigests[arm.name] = hashDirectory(arm.distDir);
      repoIndexCacheBySurface[arm.name] = new Map();
    }
    defaultDist = distBySurface[opts.arms[0].name];
    distDigest = armDistDigests[opts.arms[0].name];
  } else {
    defaultDist = await loadDistModules(DIST_DIR);
    distDigest = hashDirectory(DIST_DIR);
    const sharedCache = new Map();
    for (const s of opts.surfaces) {
      distBySurface[s] = defaultDist;
      repoIndexCacheBySurface[s] = sharedCache;
    }
  }
  const envOpts = { useBuiltSurfaceOnly: multiArm };
  const meterSha256 = sha256(readFileSync(METER_PATH));
  const http1FetchSha256 = sha256(readFileSync(HTTP1_FETCH_PATH));
  const answerFormatInstructionsSha256 = sha256(JSON.stringify(ANSWER_FORMAT_INSTRUCTIONS));
  const { cases, publicCount, extraCount, manifestDigest, extraManifestDigest } = loadCases({
    casesDir: opts.casesDir,
    extraCasesDirs: opts.extraCasesDirs,
    family: opts.family,
    repoMap: opts.repoMap
  });

  if (opts.dryRun) {
    globalThis.fetch = () => { throw new Error('Network calls are forbidden in --dry-run mode'); };
    const envDigests = {};
    const preflights = [];
    for (const surface of opts.surfaces) {
      const sDist = distBySurface[surface];
      const sCache = repoIndexCacheBySurface[surface];
      for (const c of cases) {
        const env = await buildCaseEnvironment(c, surface, sDist, sCache, envOpts);
        envDigests[surface] ??= env.surfaceDigest;
        if (c.continuationPreflight) {
          preflights.push({ caseId: c.id, surface, ...(await preflightContinuationCase(c, surface, sDist, sCache, envOpts)) });
        }
      }
    }
    const failedPreflights = preflights.filter((p) => !p.ok);
    const report = {
      mode: 'dry_run',
      multiArm,
      distDigest,
      ...(multiArm ? { armDistDigests } : {}),
      meterSha256,
      http1FetchSha256,
      answerFormatInstructionsSha256,
      liveFetcherIsHttp1: LIVE_FETCHER === http1Fetch,
      stage9VerifierBudget: STAGE9_VERIFIER_TOOL_BUDGET,
      caseCount: cases.length,
      publicCaseCount: publicCount,
      extraPrivateCaseCount: extraCount,
      manifestDigest,
      extraManifestDigest,
      families: [...new Set(cases.map((c) => c.family))].sort(),
      models: opts.models,
      surfaces: opts.surfaces,
      k: opts.k,
      surfaceDigests: envDigests,
      ...(!multiArm ? {
        frozenVariants: {
          current_lenient_read_change: {
            baseSurface: 'current',
            wrappedTool: 'read_change',
            lenientContextNote: LENIENT_CONTEXT_NOTE,
            cursorRefusalUnchanged: true
          }
        }
      } : {}),
      continuationPreflights: preflights
    };
    console.log(JSON.stringify(report, null, 2));
    if (failedPreflights.length > 0) {
      throw new Error(`Continuation preflight failed for ${failedPreflights.length} case(s)`);
    }
    return;
  }

  const apiKey = resolveOpenRouterApiKey(defaultDist);
  if (!apiKey) {
    throw new Error('OpenRouter API key not found in OPENROUTER_API_KEY or Codegenie provider login (or pass --dry-run).');
  }
  const outDir = assertLiveOutDir(opts.outDir, REPO_ROOT);
  mkdirSync(outDir, { recursive: true });
  const homeDir = path.join(outDir, '.codegenie-home');
  mkdirSync(homeDir, { recursive: true });

  // Live meter strictly uses pinned HTTPS/1.1 keep-alive http1Fetch (never Node global HTTP/2 fetch).
  const meter = createMeter(path.join(outDir, 'ledger.jsonl'), apiKey, LIVE_FETCHER, opts.cap, { waitForHolds: true });

  // Preflight all continuation cases before spending a dollar
  for (const surface of opts.surfaces) {
    const sDist = distBySurface[surface];
    const sCache = repoIndexCacheBySurface[surface];
    for (const c of cases) {
      if (c.continuationPreflight) {
        const pf = await preflightContinuationCase(c, surface, sDist, sCache, envOpts);
        assert(pf.ok, `Continuation preflight failed for ${c.id} on ${surface}: ${JSON.stringify(pf)}`);
      }
    }
  }

  const adaptersBySurface = {};
  const sems = {};
  for (const surface of opts.surfaces) {
    adaptersBySurface[surface] = {};
    for (const modelKey of opts.models) {
      const spec = MODEL_SPECS[modelKey];
      assert(spec, `Unknown model key: ${modelKey}`);
      adaptersBySurface[surface][modelKey] = await resolveRealAdapterForModel(distBySurface[surface], spec, apiKey, homeDir);
      sems[spec.route] ??= new Semaphore(spec.concurrency);
    }
  }

  // Prebuild pinned case environments once per (case, surface), reusing shared RepositoryIndex per (arm, repo, base, head)
  const envCache = new Map();
  for (const c of cases) {
    for (const surface of opts.surfaces) {
      envCache.set(`${c.id}|${surface}`, await buildCaseEnvironment(c, surface, distBySurface[surface], repoIndexCacheBySurface[surface], envOpts));
    }
  }

  // Queue paired (case, draw) units per model so symmetric paired-censoring replaces ALL compared surfaces together.
  const queuesByModel = Object.fromEntries(opts.models.map((m) => [m, []]));
  for (let draw = 1; draw <= opts.k; draw += 1) {
    for (const caseDef of cases) {
      for (const modelKey of opts.models) {
        queuesByModel[modelKey].push({ caseDef, modelSpec: MODEL_SPECS[modelKey], draw });
      }
    }
  }

  const trials = [];
  const replacedAttempts = [];
  await Promise.all(opts.models.map(async (modelKey) => {
    const spec = MODEL_SPECS[modelKey];
    const q = queuesByModel[modelKey];
    let cursor = 0;
    const workers = Array.from({ length: spec.concurrency }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= q.length) break;
        const unit = q[idx];
        // Rotate surface start order by (draw + idx) so surfaces interleave symmetrically under provider drift.
        const offset = (unit.draw + idx) % opts.surfaces.length;
        const orderedSurfaces = [...opts.surfaces.slice(offset), ...opts.surfaces.slice(0, offset)];
        const res = await runPairedUnitWithCensoring({
          caseDef: unit.caseDef,
          surfaces: orderedSurfaces,
          modelSpec: spec,
          draw: unit.draw,
          runOneSurface: async (surface, attempt) => {
            const env = envCache.get(`${unit.caseDef.id}|${surface}`);
            const label = `p153:${unit.caseDef.id}:${surface}:${modelKey}:d${unit.draw}:a${attempt}`;
            const wireRequests = [];
            const fetchForCall = makeMeteredFetchForCall({
              modelSpec: spec,
              meter,
              sem: sems[spec.route],
              label,
              onWireInspect: (info) => wireRequests.push({
                route: info.route,
                url: info.url,
                reasoningSelected: info.reasoningSelected,
                wireReasoning: info.wireReasoning,
                wireMaxTokens: info.wireMaxTokens
              })
            });
            return executeTrial({
              caseDef: unit.caseDef,
              surface,
              modelSpec: spec,
              draw: unit.draw,
              adapter: adaptersBySurface[surface][modelKey],
              fetchForCall,
              wireRequests,
              dist: distBySurface[surface],
              env
            });
          }
        });
        trials.push(...res.trials);
        replacedAttempts.push(...res.replacedAttempts);
      }
    });
    await Promise.all(workers);
  }));

  await meter.drain(false);
  for (let retry = 0; retry < 3 && meter.summary().unknown > 0 && !meter.summary().fatal; retry += 1) {
    await new Promise((r) => setTimeout(r, 15_000));
    await meter.drain(false);
  }
  const meterSummary = meter.summary();
  const summary = aggregateResults(trials);
  const exposureByGroup = countReadChangeNoSelectorContextExposure(trials);
  const pairedComparisons = {};
  if (opts.surfaces.length >= 2) {
    const pairs = [];
    const [baseSurface, ...candSurfaces] = opts.surfaces;
    for (const candSurface of candSurfaces) {
      pairs.push([baseSurface, candSurface]);
    }
    for (let i = 2; i < opts.surfaces.length; i += 1) {
      pairs.push([opts.surfaces[i - 1], opts.surfaces[i]]);
    }
    for (const modelKey of opts.models) {
      for (const family of [...new Set(cases.map((c) => c.family))]) {
        for (const [armA, armB] of pairs) {
          const a = trials.filter((t) => t.model === modelKey && t.family === family && t.surface === armA);
          const b = trials.filter((t) => t.model === modelKey && t.family === family && t.surface === armB);
          pairedComparisons[`${modelKey}|${family}|${armA}_vs_${armB}`] = comparePairedSuccessRounds(a, b);
        }
      }
    }
  }

  const output = {
    schemaVersion: 'plan-153-tool-eval-v1',
    multiArm,
    distDigest,
    ...(multiArm ? { armDistDigests } : {}),
    meterSha256,
    http1FetchSha256,
    answerFormatInstructionsSha256,
    manifestDigest,
    extraManifestDigest,
    models: opts.models.map((m) => MODEL_SPECS[m]),
    surfaces: opts.surfaces,
    k: opts.k,
    meterSummary,
    summary,
    exposureByGroup,
    pairedComparisons,
    replacedAttempts,
    trials
  };
  writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify({ outDir, meterSummary, summary }, null, 2));
  if (meterSummary.fatal || meterSummary.unknown > 0) {
    throw new Error(`Meter finished with fatal=${meterSummary.fatal}, unknown=${meterSummary.unknown}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
