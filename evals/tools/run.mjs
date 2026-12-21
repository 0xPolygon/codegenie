#!/usr/bin/env node
/**
 * Plan 153: Tool-specific model eval runner (evals/tools/run.mjs).
 *
 * Usage:
 *   node evals/tools/run.mjs --models opus,deepseek --surfaces current,six \
 *     [--family <name>] [--cases <dir>] [--k 3] [--out <dir>] [--dry-run] [--cap <usd>]
 *
 * Uses compiled dist/ directly (RepositoryIndex, buildRepositoryToolDefinitions({ stage: 7 }),
 * createPiRunner / LlmRunner.runText, toolBudget("normal", "standard")), captures post-packing
 * LlmToolResultSummary via request.onToolResults bound to exact packed tool results, and meters
 * live spend through evals/runner/http1-meter.mjs via createRealPiAiAdapter + fetchForCall.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMeter, routes as METER_ROUTES } from '../runner/http1-meter.mjs';
import { aggregateResults, comparePairedSuccessRounds, scoreTrial } from './checkers.mjs';
import { DEFAULT_CASES_DIR, loadCases, REPO_ROOT } from './loader.mjs';

const DIST_DIR = path.join(REPO_ROOT, 'dist');
const METER_PATH = path.join(REPO_ROOT, 'evals', 'runner', 'http1-meter.mjs');
const OPENROUTER_API = 'https://openrouter.ai/api/v1';

const SYSTEM_PROMPT = [
  'You are answering a focused repository inspection task using the provided repository tools.',
  'Always inspect the pinned repository with tools before answering.',
  'Follow the requested output format exactly. Do not guess or fabricate lines or paths.'
].join(' ');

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
  const [configMod, diffMod, gitMod, packMod, piRunnerMod, pktBuilderMod, repoIdxMod, telMod, toolDefsMod] = await Promise.all([
    load('config/schema.js'),
    load('git/diff-parser.js'),
    load('git/git-client.js'),
    load('llm/search-result-packing.js'),
    load('llm/pi-runner.js'),
    load('pipeline/packet-builder.js'),
    load('repo/repository-index.js'),
    load('telemetry/run-artifacts.js'),
    load('llm/tool-definitions.js')
  ]);
  return { configMod, diffMod, gitMod, packMod, piRunnerMod, pktBuilderMod, repoIdxMod, telMod, toolDefsMod };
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

/**
 * Build a pinned RepositoryIndex and Stage 7 RepositoryToolDefinitions for a case + surface.
 */
export async function buildCaseEnvironment(caseDef, surface, dist) {
  const { configMod, diffMod, gitMod, pktBuilderMod, repoIdxMod, toolDefsMod } = dist;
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
  const cfg = structuredClone(configMod.defaultConfig);
  cfg.review.toolSurface = surface;

  const repoIndex = await repoIdxMod.buildRepositoryIndex(
    resolved,
    diff.files,
    [],
    cfg,
    makeNullTelemetry(dist),
    { git }
  );

  const searchScopePaths = caseDef.assignment
    ? { head: [caseDef.assignment.path], base: [caseDef.assignment.path] }
    : undefined;
  const currentHunks = caseDef.assignment?.hunkIds;

  const stage = caseDef.stage === 9 ? 9 : 7;
  const tools = toolDefsMod.buildRepositoryToolDefinitions(repoIndex.tools, {
    stage,
    toolSurface: surface,
    includeLikelyTests: Boolean(caseDef.includeLikelyTests),
    ...(searchScopePaths ? { searchScopePaths } : {}),
    ...(rawDiff ? { changedDiff: diff } : {}),
    ...(currentHunks ? { currentHunks } : {})
  });
  const budget = pktBuilderMod.toolBudget('normal', 'standard');
  const surfaceDigest = sha256(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))));

  return { repoIndex, tools, budget, diff, cfg, stage, surfaceDigest };
}

/**
 * Build the opening user prompt for a tool-eval case (including optional openingWitness for reread-twin cases).
 */
export function buildCasePrompt(caseDef) {
  const parts = [caseDef.task];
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
 * Create a validated fetchForCall routing every OpenRouter request through evals/runner/http1-meter.mjs.
 */
function makeMeteredFetchForCall({ modelSpec, meter, sem, label }) {
  const route = METER_ROUTES[modelSpec.route];
  assert(route, `Unknown meter route ${modelSpec.route}`);
  return (call) => ({
    fetch: async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, 'POST');
      const body = await request.json();
      assert.equal(call.provider, 'openrouter');
      assert.equal(call.modelId, modelSpec.model);
      assert.equal(body.stream, true, `stream !== true on ${label}`);
      const wireMaxTokens = body.max_tokens ?? body.max_completion_tokens;
      assert.equal(wireMaxTokens, modelSpec.maxOutputTokens, `Wire max_tokens mismatch on ${label}: got ${wireMaxTokens}`);

      await sem.acquire(request.signal);
      let sent;
      try {
        if (route.nativeMessages) {
          assert(request.url.startsWith(`${OPENROUTER_API}/messages`), `Unexpected native URL ${request.url}`);
          sent = await meter.send(modelSpec.route, label, body, request.signal, request.headers);
        } else {
          assert.equal(request.url, `${OPENROUTER_API}/chat/completions`, `Unexpected chat URL ${request.url}`);
          sent = await meter.send(modelSpec.route, label, body, request.signal);
        }
      } catch (err) {
        sem.release();
        throw err;
      }
      return wrapResponseRelease(sent.response, () => {
        sem.release();
        meter.reconcile().catch(() => {});
      });
    }
  });
}

/**
 * Execute one tool-eval trial through production createPiRunner().runText() + production tool packer.
 */
export async function executeTrial({
  caseDef, surface, modelSpec, draw, adapter, fetchForCall, dist, env: prebuiltEnv, timeoutMs = 120_000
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
    draw,
    surfaceDigest: env.surfaceDigest,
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
export async function preflightContinuationCase(caseDef, surface, dist) {
  if (!caseDef.continuationPreflight) return { ok: true, skipped: true };
  const env = await buildCaseEnvironment(caseDef, surface, dist);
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
    surfaces: ['current', 'six'],
    family: null,
    casesDir: DEFAULT_CASES_DIR,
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
    else if (a === '--family') opts.family = argv[++i];
    else if (a === '--cases') opts.casesDir = path.resolve(argv[++i]);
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
  return opts;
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

async function main() {
  const opts = parseCliArgs(process.argv);
  const dist = await loadDistModules(DIST_DIR);
  const distDigest = hashDirectory(DIST_DIR);
  const meterSha256 = sha256(readFileSync(METER_PATH));
  const { cases, manifestDigest } = loadCases({ casesDir: opts.casesDir, family: opts.family, repoMap: opts.repoMap });

  if (opts.dryRun) {
    globalThis.fetch = () => { throw new Error('Network calls are forbidden in --dry-run mode'); };
    const envDigests = {};
    const preflights = [];
    for (const surface of opts.surfaces) {
      const sampleEnv = await buildCaseEnvironment(cases[0], surface, dist);
      envDigests[surface] = sampleEnv.surfaceDigest;
      for (const c of cases) {
        if (c.continuationPreflight) {
          preflights.push({ caseId: c.id, surface, ...(await preflightContinuationCase(c, surface, dist)) });
        }
      }
    }
    const failedPreflights = preflights.filter((p) => !p.ok);
    const report = {
      mode: 'dry_run',
      distDigest,
      meterSha256,
      caseCount: cases.length,
      manifestDigest,
      families: [...new Set(cases.map((c) => c.family))].sort(),
      models: opts.models,
      surfaces: opts.surfaces,
      k: opts.k,
      surfaceDigests: envDigests,
      continuationPreflights: preflights
    };
    console.log(JSON.stringify(report, null, 2));
    if (failedPreflights.length > 0) {
      throw new Error(`Continuation preflight failed for ${failedPreflights.length} case(s)`);
    }
    return;
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is required for live Plan 153 runs (or pass --dry-run).');
  const outDir = opts.outDir ?? path.join(REPO_ROOT, '.tool-eval-runs', new Date().toISOString().replace(/[:.]/gu, '-'));
  mkdirSync(outDir, { recursive: true });
  const homeDir = path.join(outDir, '.codegenie-home');
  mkdirSync(homeDir, { recursive: true });

  const meter = createMeter(path.join(outDir, 'ledger.jsonl'), apiKey, fetch, opts.cap, { waitForHolds: true });

  // Preflight all continuation cases before spending a dollar
  for (const surface of opts.surfaces) {
    for (const c of cases) {
      if (c.continuationPreflight) {
        const pf = await preflightContinuationCase(c, surface, dist);
        assert(pf.ok, `Continuation preflight failed for ${c.id} on ${surface}: ${JSON.stringify(pf)}`);
      }
    }
  }

  const adapters = {};
  const sems = {};
  for (const modelKey of opts.models) {
    const spec = MODEL_SPECS[modelKey];
    assert(spec, `Unknown model key: ${modelKey}`);
    adapters[modelKey] = await resolveRealAdapterForModel(dist, spec, apiKey, homeDir);
    sems[spec.route] ??= new Semaphore(spec.concurrency);
  }

  // Prebuild pinned case environments once per (case, surface)
  const envCache = new Map();
  for (const c of cases) {
    for (const surface of opts.surfaces) {
      envCache.set(`${c.id}|${surface}`, await buildCaseEnvironment(c, surface, dist));
    }
  }

  // Interleave trials across draws, cases, and surfaces so provider drift hits surfaces symmetrically.
  const queuesByModel = Object.fromEntries(opts.models.map((m) => [m, []]));
  for (let draw = 1; draw <= opts.k; draw += 1) {
    for (const caseDef of cases) {
      for (const surface of opts.surfaces) {
        for (const modelKey of opts.models) {
          queuesByModel[modelKey].push({ caseDef, surface, modelSpec: MODEL_SPECS[modelKey], draw });
        }
      }
    }
  }

  const trials = [];
  await Promise.all(opts.models.map(async (modelKey) => {
    const spec = MODEL_SPECS[modelKey];
    const q = queuesByModel[modelKey];
    let cursor = 0;
    const workers = Array.from({ length: spec.concurrency }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= q.length) break;
        const job = q[idx];
        const env = envCache.get(`${job.caseDef.id}|${job.surface}`);
        let trial;
        // Retry once on transient infra/provider failure; mark inconclusive if still failed.
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const label = `p153:${job.caseDef.id}:${job.surface}:${modelKey}:d${job.draw}:a${attempt}`;
          const fetchForCall = makeMeteredFetchForCall({
            modelSpec: spec, meter, sem: sems[spec.route], label
          });
          trial = await executeTrial({
            ...job,
            adapter: adapters[modelKey],
            fetchForCall,
            dist,
            env
          });
          if (!trial.failedTrial) break;
        }
        trials.push(trial);
      }
    });
    await Promise.all(workers);
  }));

  await meter.drain(false);
  const meterSummary = meter.summary();
  const summary = aggregateResults(trials);
  const pairedComparisons = {};
  if (opts.surfaces.length >= 2) {
    const [baseSurface, ...candSurfaces] = opts.surfaces;
    for (const modelKey of opts.models) {
      for (const family of [...new Set(cases.map((c) => c.family))]) {
        for (const candSurface of candSurfaces) {
          const a = trials.filter((t) => t.model === modelKey && t.family === family && t.surface === baseSurface);
          const b = trials.filter((t) => t.model === modelKey && t.family === family && t.surface === candSurface);
          pairedComparisons[`${modelKey}|${family}|${baseSurface}_vs_${candSurface}`] = comparePairedSuccessRounds(a, b);
        }
      }
    }
  }

  const output = {
    schemaVersion: 'plan-153-tool-eval-v1',
    distDigest,
    meterSha256,
    manifestDigest,
    models: opts.models.map((m) => MODEL_SPECS[m]),
    surfaces: opts.surfaces,
    k: opts.k,
    meterSummary,
    summary,
    pairedComparisons,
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
