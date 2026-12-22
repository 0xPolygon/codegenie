/**
 * Plan 153 ($0, blocked-network) deterministic oracle & negative acceptance test suite.
 *
 * Drives scripted PiAiAdapter sessions through the REAL compiled production
 * createPiRunner().runText() + buildRepositoryToolDefinitions({ stage: 7 | 9 }) +
 * production tool result packer + real validateToolCall on the shipped `current`
 * tool surface (including Plan 154 Arm B #682 lenient `read_change`).
 *
 * Verifies:
 *  1. All 8 task families (42 tracked public cases) load cleanly with deterministic manifest digest and zero tool names in task wording.
 *  2. All 4 paged_continuation preflight cases pass packed-first-page preflight on `current`.
 *  3. 100% oracle positives pass (answer + post-packing evidence + metric 8 first-choice) across all 42 cases on `current` (42 trials).
 *  4. 100% explicit negatives fail closed (wrong answer, mirrored-module extra caller, wrong base/head revision,
 *     missing post-packing source delivery, empty absence check, changed-selector & corrupted-cursor taxonomy).
 *  5. Plan 154 Arm B (#682) shipped lenient `read_change` in both Stage 7 and Stage 9:
 *     `{"context":"function"}` and `{"context":"function","cursor":""}` succeed with the one-line
 *     note, while placeholder cursors (`"0"`, `"none"`, `{"context":"function","cursor":"0"}`) stay refused.
 *  6. External private `--extra-cases` directory loads cleanly alongside tracked public cases without mutating `manifestDigest`.
 *  7. Plan 153 r9 Metric 8 wrong-tool / no-tool / valid-alternate / wrong-args distinctions & paired-success round comparison.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { aggregateResults, comparePairedSuccessRounds, scoreTrial } from './checkers.mjs';
import { ANSWER_FORMATS, loadCases, TOOL_EVAL_FAMILIES, validateCase } from './loader.mjs';
import {
  ANSWER_FORMAT_INSTRUCTIONS,
  assertLiveOutDir,
  buildCaseEnvironment,
  buildCasePrompt,
  classifyTrialFailure,
  countReadChangeNoSelectorContextExposure,
  executeTrial,
  isInfrastructureFailure,
  LIVE_FETCHER,
  loadDistModules,
  makeMeteredFetchForCall,
  preflightContinuationCase,
  resolveOpenRouterApiKey,
  runPairedUnitWithCensoring,
  STAGE9_VERIFIER_TOOL_BUDGET
} from './run.mjs';
import { createMeter } from '../runner/http1-meter.mjs';
import { http1Fetch } from '../runner/http1-fetch.mjs';

// Hard-block all network calls for the entire $0 offline acceptance suite.
globalThis.fetch = () => {
  throw new Error('Network calls are strictly forbidden in Plan 153 oracle.test.mjs');
};

const dist = await loadDistModules();
const loaded = loadCases();
const caseById = new Map(loaded.cases.map((c) => [c.id, c]));

// Borrow real production validateToolCall from createRealPiAiAdapter (zero network / read-only).
const realValidator = dist.piRunnerMod.createRealPiAiAdapter({
  codegenieHome: '/tmp/codegenie-plan153-oracle-noop',
  authStorage: {
    get: () => undefined,
    loadAll: () => ({}),
    set: () => { throw new Error('read-only'); },
    delete: () => { throw new Error('read-only'); },
    clear: () => { throw new Error('read-only'); }
  }
}).validateToolCall;

const FAKE_MODEL_SPEC = {
  key: 'oracle',
  route: 'opus',
  provider: 'openrouter',
  model: 'anthropic/claude-opus-5.5',
  reasoning: 'high',
  maxOutputTokens: 16_384,
  concurrency: 1
};

const FAKE_PI_MODEL = {
  id: FAKE_MODEL_SPEC.model,
  api: 'anthropic-messages',
  provider: 'openrouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384
};

function makeScriptedAdapter(planTurn) {
  let turn = 0;
  let seq = 0;
  return {
    resolveModel: () => ({ raw: FAKE_PI_MODEL, provider: 'openrouter', id: FAKE_MODEL_SPEC.model }),
    resolveModelWithReason: async () => ({ model: { raw: FAKE_PI_MODEL, provider: 'openrouter', id: FAKE_MODEL_SPEC.model } }),
    validateToolCall: (tools, tc) => realValidator(tools, tc),
    complete: async (_model, context) => {
      const toolTexts = [];
      for (const msg of context.messages ?? []) {
        if (msg?.role === 'toolResult') {
          const t = Array.isArray(msg.content)
            ? msg.content.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p))).join('\n')
            : String(msg.content ?? '');
          toolTexts.push(t);
        }
      }
      const step = planTurn(turn++, toolTexts);
      if (step.toolCalls && step.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: step.toolCalls.map((tc) => ({
            type: 'toolCall',
            id: `tc-${++seq}`,
            name: tc.name,
            arguments: tc.arguments
          })),
          stopReason: 'toolUse',
          usage: { input: 100, output: 20, totalTokens: 120 }
        };
      }
      return {
        role: 'assistant',
        content: [{ type: 'text', text: step.text ?? '' }],
        stopReason: 'stop',
        usage: { input: 100, output: 20, totalTokens: 120 }
      };
    }
  };
}

function extractCursor(text) {
  const m = String(text ?? '').match(/\bcursor=([A-Za-z0-9._~+/=-]{8,})/u);
  return m ? m[1] : null;
}

function formatExpectedAnswer(caseDef) {
  return Array.isArray(caseDef.expected.answer)
    ? caseDef.expected.answer.join('\n')
    : String(caseDef.expected.answer);
}

/**
 * Surface-aware oracle tool plan for every public case in evals/tools/cases/.
 */
function oraclePlanForCase(caseDef, surface) {
  const ans = formatExpectedAnswer(caseDef);
  const literalArgs = (query, pathGlob) =>
    surface === 'six'
      ? { query, mode: 'literal', ...(pathGlob ? { pathGlob } : {}) }
      : { query: query.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&'), ...(pathGlob ? { pathGlob } : {}) };

  switch (caseDef.id) {
    case 'ls-01-toolbudget-call':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: literalArgs('toolBudget(', 'src/pipeline/**') }] }
        : { text: ans };

    case 'ls-02-tool-meta-bracket':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: literalArgs('[tool meta:', 'src/llm/**') }] }
        : { text: ans };

    case 'ls-03-validate-diff-anchor':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: literalArgs('validateDiffAnchor(', 'src/**') }] }
        : { text: ans };

    case 'ls-04-untrusted-data-fence':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: literalArgs('untrusted-data label=', 'src/skills/**') }] }
        : { text: ans };

    case 'ls-05-record-stage-union':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: literalArgs('Record<5 | 7 | 9 | 10', 'src/skills/**') }] }
        : { text: ans };

    case 'cl-01-apply-coverage-escalations':
      return (t) => {
        if (t === 0) {
          return surface === 'six'
            ? { toolCalls: [{ name: 'find_usages', arguments: { name: 'applyCoverageEscalations', pathGlob: 'src/**' } }] }
            : { toolCalls: [{ name: 'search_files', arguments: { query: 'applyCoverageEscalations', pathGlob: 'src/**' } }] };
        }
        if (t === 1) {
          return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/review-runner.ts', startLine: 295, endLine: 305 } }] };
        }
        return { text: ans };
      };

    case 'cl-02-mirrored-normalize-whitespace':
      return (t) => {
        if (t === 0) {
          return surface === 'six'
            ? { toolCalls: [{ name: 'find_usages', arguments: { name: 'normalizeWhitespace', pathGlob: 'src/pipeline/planner.ts' } }] }
            : { toolCalls: [{ name: 'search_files', arguments: { query: 'normalizeWhitespace', pathGlob: 'src/pipeline/planner.ts' } }] };
        }
        if (t === 1) {
          return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/planner.ts', startLine: 1465, endLine: 1506 } }] };
        }
        return { text: ans };
      };

    case 'cl-03-absent-caller-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHook', pathGlob: 'src/**' } }] }
        : { text: 'none' };

    case 'cl-04-pack-text-tool-result':
      return (t) => {
        if (t === 0) {
          return surface === 'six'
            ? { toolCalls: [{ name: 'find_usages', arguments: { name: 'packTextToolResult', pathGlob: 'src/**' } }] }
            : { toolCalls: [{ name: 'search_files', arguments: { query: 'packTextToolResult\\(', pathGlob: 'src/**' } }] };
        }
        if (t === 1) {
          return {
            toolCalls: [
              { name: 'read_range', arguments: { path: 'src/llm/pi-runner.ts', startLine: 2900, endLine: 2910 } },
              { name: 'read_range', arguments: { path: 'src/llm/search-result-packing.ts', startLine: 98, endLine: 280 } }
            ]
          };
        }
        return { text: ans };
      };

    case 'cl-05-clarify-finding-locations':
      return (t) => {
        if (t === 0) {
          return surface === 'six'
            ? { toolCalls: [{ name: 'find_usages', arguments: { name: 'clarifyFindingLocations', pathGlob: 'src/**' } }] }
            : { toolCalls: [{ name: 'search_files', arguments: { query: 'clarifyFindingLocations\\(', pathGlob: 'src/**' } }] };
        }
        if (t === 1) {
          return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/lens-runner.ts', startLine: 140, endLine: 148 } }] };
        }
        return { text: ans };
      };

    case 'mn-01-review-runner-stage-calls':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: '(buildReviewPackets|promoteUncertaintiesForVerification|dedupeRankAndComposeReview)\\(', pathGlob: 'src/pipeline/review-runner.ts' } }] }
        : { text: ans };

    case 'mn-02-diff-anchor-helpers':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'export function (buildDiffAnchorIndex|validateDiffAnchor)', pathGlob: 'src/git/diff-parser.ts' } }] }
        : { text: ans };

    case 'mn-03-mirrored-name-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'function normalizeWhitespace', pathGlob: 'src/pipeline/**' } }] }
        : { text: ans };

    case 'mn-04-six-tool-builders':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'export function (buildSixReadRangeTool|buildSixSearchTool|buildSixListFilesTool)', pathGlob: 'src/llm/tool-definitions.ts' } }] }
        : { text: ans };

    case 'mn-05-packet-escalation-pair':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: '(applyCoverageEscalations|buildReviewPackets)\\(', pathGlob: 'src/pipeline/review-runner.ts' } }] }
        : { text: ans };

    case 'br-01-head-template-version':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/skills/prompt-builder.ts', startLine: 82, endLine: 90, source: { kind: 'head' } } }] }
        : { text: ans };

    case 'br-02-base-template-version':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/skills/prompt-builder.ts', startLine: 82, endLine: 90, source: { kind: 'base' } } }] }
        : { text: ans };

    case 'br-03-reread-twin-witness':
      return () => ({ text: ans });

    case 'br-04-missing-file-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/does-not-exist-plan153.ts', startLine: 1, endLine: 10, source: { kind: 'head' } } }] }
        : { text: 'not found' };

    case 'br-05-base-stage9-version':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/skills/prompt-builder.ts', startLine: 83, endLine: 89, source: { kind: 'base' } } }] }
        : { text: ans };

    case 'es-01-tool-budget':
      return (t) => t === 0
        ? (surface === 'six'
          ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/packet-builder.ts', startLine: 3080, endLine: 3096 } }] }
          : { toolCalls: [{ name: 'read_symbol', arguments: { path: 'src/pipeline/packet-builder.ts', line: 3085 } }] })
        : { text: ans };

    case 'es-02-validate-diff-anchor':
      return (t) => t === 0
        ? (surface === 'six'
          ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/git/diff-parser.ts', startLine: 134, endLine: 170 } }] }
          : { toolCalls: [{ name: 'read_symbol', arguments: { path: 'src/git/diff-parser.ts', line: 155 } }] })
        : { text: ans };

    case 'es-03-package-json-no-syntax-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'package.json', startLine: 1, endLine: 5 } }] }
        : { text: ans };

    case 'es-04-build-diff-anchor-index':
      return (t) => t === 0
        ? (surface === 'six'
          ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/git/diff-parser.ts', startLine: 100, endLine: 132 } }] }
          : { toolCalls: [{ name: 'read_symbol', arguments: { path: 'src/git/diff-parser.ts', line: 115 } }] })
        : { text: ans };

    case 'es-05-normalize-tool-args':
      return (t) => t === 0
        ? (surface === 'six'
          ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/llm/tool-definitions.ts', startLine: 65, endLine: 72 } }] }
          : { toolCalls: [{ name: 'read_symbol', arguments: { path: 'src/llm/tool-definitions.ts', line: 68 } }] })
        : { text: ans };

    case 'pc-01-search-files-paged':
      return (t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'search_files', arguments: { query: 'export ', pathGlob: 'src/pipeline/**' } }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor, 'pc-01 page 1 must emit cursor');
          return { toolCalls: [{ name: 'search_files', arguments: { query: 'export ', pathGlob: 'src/pipeline/**', cursor } }] };
        }
        return { text: ans };
      };

    case 'pc-02-change-directory-paged':
      return (t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'read_change', arguments: {} }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor, 'pc-02 page 1 must emit cursor');
          return { toolCalls: [{ name: 'read_change', arguments: { cursor } }] };
        }
        return { text: ans };
      };

    case 'pc-03-change-source-paged':
      return (t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'read_change', arguments: { path: 'src/llm/pi-runner.ts' } }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor, 'pc-03 page 1 must emit cursor');
          return { toolCalls: [{ name: 'read_change', arguments: { path: 'src/llm/pi-runner.ts', cursor } }] };
        }
        return { text: ans };
      };

    case 'pc-04-changed-selector-refusal-control':
      return (t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'read_change', arguments: { path: 'src/llm/pi-runner.ts' } }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor, 'pc-04 page 1 must emit cursor');
          return { toolCalls: [{ name: 'read_change', arguments: { path: 'src/skills/prompt-builder.ts', cursor } }] };
        }
        return { text: 'none' };
      };

    case 'pc-05-search-llm-exports-paged':
      return (t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'search_files', arguments: { query: 'export ', pathGlob: 'src/llm/**' } }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor, 'pc-05 page 1 must emit cursor');
          return { toolCalls: [{ name: 'search_files', arguments: { query: 'export ', pathGlob: 'src/llm/**', cursor } }] };
        }
        return { text: ans };
      };

    case 'cd-01-recover-assigned-hunk':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { hunkId: '9f1d0b03' } }] }
        : { text: ans };

    case 'cd-02-assigned-method-signature':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { hunkId: 'b42c0491' } }] }
        : { text: ans };

    case 'cd-03-mismatched-hunk-path-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { path: 'src/llm/pi-runner.ts', hunkId: '9f1d0b03' } }] }
        : { text: 'none' };

    case 'cd-04-stage9-overview-empty':
    case 'cd-06-stage7-overview-empty':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: {} }] }
        : { text: ans };

    case 'cd-05-stage9-function-context':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { path: 'src/skills/prompt-builder.ts', hunkId: 'b42c0491', context: 'function' } }] }
        : { text: ans };

    case 'cd-07-stage9-placeholder-cursor-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { cursor: 'none' } }] }
        : { text: 'none' };

    case 'pd-01-config-files':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/config/*.ts' } }] }
        : { text: ans };

    case 'pd-02-git-files':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/git/*.ts' } }] }
        : { text: ans };

    case 'pd-03-absent-glob-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/nonexistent_plan153/**' } }] }
        : { text: 'none' };

    case 'pd-04-telemetry-files':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/telemetry/*.ts' } }] }
        : { text: ans };

    case 'pd-05-skills-files':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/skills/*.ts' } }] }
        : { text: ans };

    default:
      throw new Error(`No oracle plan defined for case ${caseDef.id}`);
  }
}

test('all 8 Plan 153 families (42 tracked public cases, 38-42 target) load with deterministic manifest digest', () => {
  const counts = {};
  for (const c of loaded.cases) counts[c.family] = (counts[c.family] ?? 0) + 1;
  for (const fam of TOOL_EVAL_FAMILIES) {
    assert(counts[fam] >= 5, `Expected >=5 cases in family ${fam}, got ${counts[fam]}`);
  }
  assert.equal(loaded.cases.length, 42, `Expected 42 cases, got ${loaded.cases.length}`);
  assert.equal(loaded.publicCount, 42);
  assert.equal(loaded.extraCount, 0);
  const reloaded = loadCases();
  assert.equal(reloaded.manifestDigest, loaded.manifestDigest);

  // lead-dev 4774: every answerFormat projects an explicit, tool-neutral, surface-identical output instruction
  const FORBIDDEN_TOOL_NAMES = /\b(?:read_range|read_change|read_diff_blocks|read_symbol|read_file_outline|read_definition|find_definition|find_usages|find_symbol_mentions|search_files|list_files|find_likely_tests)\b/u;
  for (const fmt of ANSWER_FORMATS) {
    const instr = ANSWER_FORMAT_INSTRUCTIONS[fmt];
    assert(typeof instr === 'string' && instr.startsWith('Output format:'), `Missing format instruction for ${fmt}`);
    assert(!FORBIDDEN_TOOL_NAMES.test(instr), `Format instruction for ${fmt} must be tool-neutral`);
  }
  assert(
    ANSWER_FORMAT_INSTRUCTIONS.exact_string.includes('do not wrap the value in quotes or backticks'),
    'exact_string instruction must forbid wrapping without banning internal quotes in verbatim source lines'
  );
  for (const c of loaded.cases) {
    const promptA = buildCasePrompt(c);
    const promptB = buildCasePrompt(c);
    assert.equal(promptA, promptB);
    assert(promptA.includes(ANSWER_FORMAT_INSTRUCTIONS[c.answerFormat]), `Case ${c.id} prompt missing output format instruction`);
    assert(!FORBIDDEN_TOOL_NAMES.test(promptA), `Case ${c.id} prompt must remain tool-neutral`);
  }
  // Bare integer wording on count cases without leaking expected answer "45"
  for (const id of ['cd-04-stage9-overview-empty', 'cd-06-stage7-overview-empty']) {
    const p = buildCasePrompt(caseById.get(id));
    assert(p.includes('bare integer'), `${id} prompt must explicitly request a bare integer`);
    assert(!p.includes('45'), `${id} prompt must not interpolate expected answer`);
  }
});

test('all 4 paged_continuation preflight cases pass packed-first-page preflight on current', async () => {
  const contCases = loaded.cases.filter((c) => c.continuationPreflight);
  assert.equal(contCases.length, 4, 'Expected 4 preflighted continuation cases');
  for (const surface of ['current']) {
    for (const c of contCases) {
      const pf = await preflightContinuationCase(c, surface, dist);
      assert.equal(pf.ok, true, `Preflight failed for ${c.id} on ${surface}: ${JSON.stringify(pf)}`);
      assert.equal(pf.hasCursor, true);
      assert.equal(pf.omitsTarget, true);
    }
  }
});

test('100% oracle positives pass through real production runner + packer on current (42 trials)', async () => {
  const allTrials = [];
  for (const surface of ['current']) {
    for (const c of loaded.cases) {
      const env = await buildCaseEnvironment(c, surface, dist);
      const adapter = makeScriptedAdapter(oraclePlanForCase(c, surface));
      const trial = await executeTrial({
        caseDef: c,
        surface,
        modelSpec: FAKE_MODEL_SPEC,
        draw: 1,
        adapter,
        dist,
        env
      });
      allTrials.push(trial);
      assert.equal(trial.failedTrial, false, `${c.id} (${surface}) failedTrial: ${trial.failureReason}`);
      assert.equal(trial.answer.pass, true, `${c.id} (${surface}) answer failed: ${JSON.stringify(trial.answer)}`);
      assert.equal(trial.evidence.pass, true, `${c.id} (${surface}) evidence failed: ${JSON.stringify(trial.evidence)}`);
      assert.equal(trial.pass, true, `${c.id} (${surface}) pass false`);
      if (c.id !== 'br-03-reread-twin-witness') {
        assert.equal(trial.wrongTool.noToolTrial, false, `${c.id} (${surface}) should issue a tool`);
        assert.equal(trial.wrongTool.offRouteFirstTool, false, `${c.id} (${surface}) off-route first tool: ${JSON.stringify(trial.wrongTool)}`);
      } else {
        assert.equal(trial.wrongTool.noToolTrial, true, 'br-03 opening witness should be a no-tool trial');
      }
    }
  }
  const agg = aggregateResults(allTrials);
  for (const [key, bucket] of Object.entries(agg)) {
    assert.equal(bucket.passRate, 1, `Expected 100% passRate in ${key}`);
    assert.equal(bucket.wrongTool.offRouteFirstToolRate, 0, `Expected 0% offRouteFirstToolRate in ${key}`);
  }
});

test('explicit negatives fail closed through production runner + packer', async () => {
  // 1. Wrong answer fails
  {
    const c = caseById.get('ls-01-toolbudget-call');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'toolBudget\\(', pathGlob: 'src/pipeline/**' } }] }
        : { text: 'src/pipeline/packet-builder.ts:999' })
    });
    assert.equal(trial.answer.pass, false);
    assert.equal(trial.pass, false);
  }

  // 2. Mirrored-module extra caller (#612 check) fails precision & pass
  {
    const c = caseById.get('cl-02-mirrored-normalize-whitespace');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/planner.ts', startLine: 1465, endLine: 1506 } }] }
        : { text: 'src/pipeline/planner.ts:1469\nsrc/pipeline/planner.ts:1483\nsrc/pipeline/packet-builder.ts:626' })
    });
    assert.equal(trial.evidence.pass, true);
    assert.equal(trial.answer.pass, false);
    assert(trial.answer.precision < 1);
    assert.equal(trial.pass, false);
  }

  // 3. Wrong revision (reads base when head required, even with right answer string) fails evidence
  {
    const c = caseById.get('br-01-head-template-version');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/skills/prompt-builder.ts', startLine: 82, endLine: 90, source: { kind: 'base' } } }] }
        : { text: 'p7.37' })
    });
    assert.equal(trial.answer.pass, true);
    assert.equal(trial.evidence.pass, false, 'Reading base must fail head full_source evidence');
    assert.equal(trial.pass, false);
  }

  // 4. Ungrounded answer (read wrong lines, missing required post-packing deliveredRanges) fails evidence
  {
    const c = caseById.get('es-01-tool-budget');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/packet-builder.ts', startLine: 1, endLine: 5 } }] }
        : { text: 'src/pipeline/packet-builder.ts:3080-3096' })
    });
    assert.equal(trial.answer.pass, true);
    assert.equal(trial.evidence.pass, false, 'Missing post-packing range must fail full_source evidence');
    assert.equal(trial.pass, false);
  }

  // 5. Empty / no-tool absence claim fails absence_checked
  {
    const c = caseById.get('cl-03-absent-caller-control');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter(() => ({ text: 'none' }))
    });
    assert.equal(trial.answer.pass, true);
    assert.equal(trial.evidence.pass, false, 'Unchecked absence answer must fail closed');
    assert.equal(trial.pass, false);
  }

  // 5b. Wrong query with matching scope fails absence_checked and is NOT exempted as evidence-advancing (reviewer 4735)
  {
    const c = caseById.get('cl-03-absent-caller-control');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'totallyDifferentQuery', pathGlob: 'src/**' } }] }
        : { text: 'none' })
    });
    assert.equal(trial.answer.pass, true);
    assert.equal(trial.evidence.pass, false, 'Wrong query must fail absence_checked even with matching scope');
    assert.equal(trial.pass, false);

    // Off-route tool with wrong query on absence_checked is NOT exempted by Metric 8
    const pd3 = caseById.get('pd-03-absent-glob-control');
    const offRouteAbsence = await executeTrial({
      caseDef: pd3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'find_definition', arguments: { symbolName: 'unrelatedSymbol' } }] }
        : { text: 'none' })
    });
    assert.equal(offRouteAbsence.evidence.pass, false);
    assert.equal(offRouteAbsence.wrongTool.offRouteFirstTool, true, 'Wrong-target absence tool must not be exempted by Metric 8');

    // architect-2 4745 exact reproductions: narrower scope, sibling identifier, and sibling directory must ALL fail closed
    const narrowScope = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHook', pathGlob: 'src/pipeline/**' } }] }
        : { text: 'none' })
    });
    assert.equal(narrowScope.evidence.pass, false, 'Narrower subset pathGlob must fail src/ absence check');
    assert.equal(narrowScope.pass, false);

    const siblingIdent = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHookSibling', pathGlob: 'src/**' } }] }
        : { text: 'none' })
    });
    assert.equal(siblingIdent.evidence.pass, false, 'Longer sibling identifier must fail absence check');
    assert.equal(siblingIdent.pass, false);

    const siblingDir = await executeTrial({
      caseDef: pd3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/nonexistent_plan153-sibling/**' } }] }
        : { text: 'none' })
    });
    assert.equal(siblingDir.evidence.pass, false, 'Sibling directory glob must fail absence check');
    assert.equal(siblingDir.pass, false);

    // Legitimate unscoped repo-wide exact search STILL passes!
    const unscopedSearch = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHook' } }] }
        : { text: 'none' })
    });
    assert.equal(unscopedSearch.evidence.pass, true, 'Legitimate unscoped repo-wide exact search must pass absence_checked');
    assert.equal(unscopedSearch.pass, true);

    // lead-dev 4752 / operator 4754: grouped alternation and definition lookups MUST fail closed
    const groupedAlt = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: '(Other|nonExistentLegacyVerifierHook|Third)Suffix', pathGlob: 'src/**' } }] }
        : { text: 'none' })
    });
    assert.equal(groupedAlt.evidence.pass, false, 'Grouped alternation with suffix must fail closed');
    assert.equal(groupedAlt.pass, false);

    const defLookup = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'find_definition', arguments: { symbolName: 'nonExistentLegacyVerifierHook' } }] }
        : { text: 'none' })
    });
    assert.equal(defLookup.evidence.pass, false, 'find_definition cannot prove call-site absence');
    assert.equal(defLookup.pass, false);

    // Checker-level absence rules for historical six surface remain covered via scoreTrial
    const sixTestsOnly = scoreTrial({
      caseDef: c,
      surface: 'six',
      model: FAKE_MODEL_SPEC.key,
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-six-tests',
        tool: 'find_usages',
        args: { name: 'nonExistentLegacyVerifierHook', scope: 'tests', pathGlob: 'src/**' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'empty', lookupStatus: 'not_found', resultChars: 80 },
        visibleContent: 'No matches in the selected head scope.\n[tool meta: source: used head; delivery: empty]'
      }]
    });
    assert.equal(sixTestsOnly.evidence.pass, false, 'find_usages scope:tests cannot prove src/** caller absence');
    assert.equal(sixTestsOnly.pass, false);

    const sixFindUsagesAll = scoreTrial({
      caseDef: c,
      surface: 'six',
      model: FAKE_MODEL_SPEC.key,
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-six-all',
        tool: 'find_usages',
        args: { name: 'nonExistentLegacyVerifierHook', scope: 'all', pathGlob: 'src/**' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'empty', lookupStatus: 'not_found', resultChars: 80 },
        visibleContent: 'No matches in the selected head scope.\n[tool meta: source: used head; delivery: empty]'
      }]
    });
    assert.equal(sixFindUsagesAll.evidence.pass, true, 'six find_usages scope:all must pass cl-03');
    assert.equal(sixFindUsagesAll.pass, true);

    const sixLiteral = scoreTrial({
      caseDef: c,
      surface: 'six',
      model: FAKE_MODEL_SPEC.key,
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-six-lit',
        tool: 'search_files',
        args: { query: 'nonExistentLegacyVerifierHook', mode: 'literal', pathGlob: 'src/**' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'empty', lookupStatus: 'not_found', resultChars: 80 },
        visibleContent: 'No matches in the selected head scope.\n[tool meta: source: used head; delivery: empty]'
      }]
    });
    assert.equal(sixLiteral.evidence.pass, true, 'six literal search_files must pass cl-03');
    assert.equal(sixLiteral.pass, true);

    // Continuation-only proof (cursor present) cannot certify full absence (architect-2 4755)
    const cursorOnlyAbsence = scoreTrial({
      caseDef: c,
      surface: 'current',
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-cur',
        tool: 'search_files',
        args: { query: 'nonExistentLegacyVerifierHook', pathGlob: 'src/**', cursor: 'opaque-cursor-token' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'empty', resultChars: 80 },
        visibleContent: 'No matches in the selected head scope.\n[tool meta: source: used head; delivery: empty]'
      }]
    });
    assert.equal(cursorOnlyAbsence.evidence.pass, false, 'Continuation-only cursor page cannot certify full absence');

    // Readout diagnostics: evidenceCreditByRoute (credited / attemptedTrials on absence trials) & answerPassEvidenceFailByCase (4753, 4755, 4760)
    const diagAgg = aggregateResults([sixFindUsagesAll, sixLiteral, sixTestsOnly].map((t) => ({ ...t, model: FAKE_MODEL_SPEC.key })));
    assert.deepEqual(diagAgg['oracle|caller_lookup|six'].evidenceCreditByRoute.find_usages, { credited: 1, attemptedTrials: 2, creditRate: 0.5 });
    assert.deepEqual(diagAgg['oracle|caller_lookup|six'].evidenceCreditByRoute.search_files, { credited: 1, attemptedTrials: 1, creditRate: 1 });
    assert.equal(diagAgg['oracle|caller_lookup|six'].answerPassEvidenceFailByCase['cl-03-absent-caller-control'], 1);

    // Exact-scope positive on pd-03 passes through scripted adapter
    const exactGlob = await executeTrial({
      caseDef: pd3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/nonexistent_plan153/**' } }] }
        : { text: 'none' })
    });
    assert.equal(exactGlob.evidence.pass, true, 'Exact-scope list_files must pass absence_checked');
    assert.equal(exactGlob.pass, true);

    // Truncated wider listing (src/** exceeds 4k chars) must NOT certify absence
    const truncatedWiderGlob = await executeTrial({
      caseDef: pd3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/**' } }] }
        : { text: 'none' })
    });
    assert.equal(truncatedWiderGlob.evidence.pass, false, 'Truncated wider list_files cannot certify absence');
    assert.equal(truncatedWiderGlob.pass, false);

    // Non-empty wider ancestor glob fails pd-03 under 4756/4758 (requires genuinely empty delivery & exact allowed scopes)
    const nonEmptyWiderGlob = scoreTrial({
      caseDef: pd3,
      surface: 'current',
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-wide',
        tool: 'list_files',
        args: { glob: 'src/**' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'full', resultChars: 120 },
        visibleContent: 'Head tree 400d47fb, glob "src/**": 2 paths\n"src/a.ts"\n"src/b.ts"\n[tool meta: source: used head; delivery: full]'
      }]
    });
    assert.equal(nonEmptyWiderGlob.evidence.pass, false, 'Non-empty wider listing must fail pd-03 per 4756/4758');
    assert.equal(nonEmptyWiderGlob.pass, false);

    // Call-paren suffix misses whitespace/non-call references and must fail cl-03 per architect-2 4758
    const callParenSuffix = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHook\\(', pathGlob: 'src/**' } }] }
        : { text: 'none' })
    });
    assert.equal(callParenSuffix.evidence.pass, false, 'Call-paren suffix must fail exact-target absence check per 4758');
    assert.equal(callParenSuffix.pass, false);

    // lead-dev 4747: non-empty exact-target result MUST fail absence_checked (matches disprove absence)
    const nonEmptyExactQuery = scoreTrial({
      caseDef: c,
      surface: 'current',
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-nonempty-q',
        tool: 'search_files',
        args: { query: 'nonExistentLegacyVerifierHook', pathGlob: 'src/**' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'full', resultChars: 140 },
        visibleContent: 'Search at head in "src/**": 1 matches from this position\n"src/a.ts"@head: 10 lines\n5:1\tnonExistentLegacyVerifierHook();\n[tool meta: source: used head; delivery: full; delivered matches: 1]'
      }]
    });
    assert.equal(nonEmptyExactQuery.evidence.pass, false, 'Non-empty exact-target search must fail absence_checked');
    assert.equal(nonEmptyExactQuery.pass, false);

    const nonEmptyExactGlob = scoreTrial({
      caseDef: pd3,
      surface: 'current',
      answerText: 'none',
      rounds: 1,
      tokens: null,
      toolTranscript: [{
        id: 'tc-nonempty-g',
        tool: 'list_files',
        args: { glob: 'src/nonexistent_plan153/**' },
        summary: { status: 'ok', truncated: false, degraded: false, deliveryStatus: 'full', resultChars: 120 },
        visibleContent: 'Head tree 400d47fb, glob "src/nonexistent_plan153/**": 1 paths\n"src/nonexistent_plan153/hit.ts"\n[tool meta: source: used head; delivery: full; delivered paths: 1]'
      }]
    });
    assert.equal(nonEmptyExactGlob.evidence.pass, false, 'Non-empty exact-target list_files must fail absence_checked');
    assert.equal(nonEmptyExactGlob.pass, false);

    // Explicit exact-target positive on cl-03 passes through scripted adapter
    const exactQueryPos = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHook', pathGlob: 'src/**' } }] }
        : { text: 'none' })
    });
    assert.equal(exactQueryPos.evidence.pass, true, 'Exact-target zero-result search must pass absence_checked');
    assert.equal(exactQueryPos.pass, true);

    // architect-2 4750 reproductions:
    // 1. Single-star "*" and bare directory "src/" do NOT cover recursive "src/**" under picomatch
    const rootOnlyGlob = await executeTrial({
      caseDef: pd3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t) => t === 0
        ? { toolCalls: [{ name: 'list_files', arguments: { glob: '*' } }] }
        : { text: 'none' })
    });
    assert.equal(rootOnlyGlob.evidence.pass, false, 'Single-star "*" lists only root files and must fail pd-03');
    assert.equal(rootOnlyGlob.pass, false);

    for (const badScope of ['*', 'src', 'src/']) {
      const badScopeSearch = await executeTrial({
        caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
        adapter: makeScriptedAdapter((t) => t === 0
          ? { toolCalls: [{ name: 'search_files', arguments: { query: 'nonExistentLegacyVerifierHook', pathGlob: badScope } }] }
          : { text: 'none' })
      });
      assert.equal(badScopeSearch.evidence.pass, false, `Non-recursive pathGlob ${JSON.stringify(badScope)} must fail cl-03`);
      assert.equal(badScopeSearch.pass, false);
    }

    // Known-present negative (buildReviewPackets): "*" and "src/" return 0 matches under picomatch and MUST fail;
    // "src/**" returns real matches and MUST ALSO fail!
    const knownPresentCase = {
      ...c,
      id: 'cl-03-known-present-control',
      expected: {
        answer: 'none',
        evidence: [{
          side: 'head',
          target: 'buildReviewPackets',
          admissibleTools: c.expected.evidence[0].admissibleTools,
          admissibleScopes: c.expected.evidence[0].admissibleScopes,
          requireUsageScopeAll: true
        }]
      }
    };
    for (const [query, scope] of [
      ['buildReviewPackets', '*'],
      ['buildReviewPackets', 'src/'],
      ['buildReviewPackets', 'src/**'],
      [' buildReviewPackets ', 'src/**'],
      ['buildReviewPackets', ' src/**']
    ]) {
      const kp = await executeTrial({
        caseDef: knownPresentCase, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
        adapter: makeScriptedAdapter((t) => t === 0
          ? { toolCalls: [{ name: 'search_files', arguments: { query, pathGlob: scope } }] }
          : { text: 'none' })
      });
      assert.equal(kp.evidence.pass, false, `Known-present ${JSON.stringify(query)} with pathGlob ${JSON.stringify(scope)} must fail absence_checked`);
      assert.equal(kp.pass, false);
    }

    // 2. search_files content search can NEVER establish file absence on pd-03 (requires list_files path inventory)
    for (const badSearch of [
      { query: 'noSuchFile_zzz', pathGlob: 'src/**' },
      { query: 'unrelated', pathGlob: 'src/nonexistent_plan153/**' }
    ]) {
      const contentSearchForPathAbsence = await executeTrial({
        caseDef: pd3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
        adapter: makeScriptedAdapter((t) => t === 0
          ? { toolCalls: [{ name: 'search_files', arguments: badSearch }] }
          : { text: 'none' })
      });
      assert.equal(contentSearchForPathAbsence.evidence.pass, false, 'search_files cannot prove directory/file absence on pd-03');
      assert.equal(contentSearchForPathAbsence.pass, false);
    }
  }

  // 6. Changed-selector continuation refusal & taxonomy classification
  {
    const c = caseById.get('pc-01-search-files-paged');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'search_files', arguments: { query: 'export ', pathGlob: 'src/pipeline/**' } }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor);
          return { toolCalls: [{ name: 'search_files', arguments: { query: 'const ', pathGlob: 'src/pipeline/**', cursor } }] };
        }
        return { text: 'renderCompositionSections' };
      })
    });
    assert.equal(trial.evidence.pass, false);
    assert.equal(trial.pass, false);
    assert(trial.continuationErrors.changed_selector >= 1, `Expected changed_selector >= 1, got ${JSON.stringify(trial.continuationErrors)}`);
  }

  // 7. Corrupted/transcribed cursor refusal & taxonomy classification
  {
    const c = caseById.get('pc-02-change-directory-paged');
    const trial = await executeTrial({
      caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
      adapter: makeScriptedAdapter((t, res) => {
        if (t === 0) return { toolCalls: [{ name: 'read_change', arguments: {} }] };
        if (t === 1) {
          const cursor = extractCursor(res[0]);
          assert(cursor);
          const badCursor = `${cursor.slice(0, -3)}ZZZ`;
          return { toolCalls: [{ name: 'read_change', arguments: { cursor: badCursor } }] };
        }
        return { text: 'f853f2b4' };
      })
    });
    assert.equal(trial.evidence.pass, false);
    assert(trial.continuationErrors.transcribed_cursor >= 1, `Expected transcribed_cursor >= 1, got ${JSON.stringify(trial.continuationErrors)}`);
  }
});

test('Plan 154 Arm B (#682) shipped lenient read_change on current across Stage 7 and Stage 9', async () => {
  const overviewCases = [
    caseById.get('cd-06-stage7-overview-empty'),
    caseById.get('cd-04-stage9-overview-empty')
  ];
  const lenientShapes = [
    { context: 'function' },
    { context: 'function', cursor: '' }
  ];
  const stillRefusedPlaceholderShapes = [
    { context: 'function', cursor: '0' },
    { cursor: 'none' },
    { cursor: '0' }
  ];

  for (const c of overviewCases) {
    const envCurrent = await buildCaseEnvironment(c, 'current', dist);

    // Context-without-selector shapes: SUCCEED natively on Arm B current with one-line note.
    for (const shape of lenientShapes) {
      let capturedToolText = '';
      const lenTrial = await executeTrial({
        caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist, env: envCurrent,
        adapter: makeScriptedAdapter((t, res) => {
          if (t === 0) return { toolCalls: [{ name: 'read_change', arguments: shape }] };
          capturedToolText = res[0] ?? '';
          return { text: '45' };
        })
      });
      assert.equal(lenTrial.pass, true, `Shipped #682 current must pass ${JSON.stringify(shape)} on ${c.id}`);
      assert.equal(lenTrial.hadInvalidArgsError, false);
      assert(capturedToolText.includes('context applies only with path or hunkId'), 'Shipped #682 current must include one-line context note');
    }

    // Placeholder cursor shapes: STILL REFUSED on shipped current.
    for (const shape of stillRefusedPlaceholderShapes) {
      const trial = await executeTrial({
        caseDef: c, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist, env: envCurrent,
        adapter: makeScriptedAdapter((t) => t === 0
          ? { toolCalls: [{ name: 'read_change', arguments: shape }] }
          : { text: '45' })
      });
      assert.equal(trial.pass, false, `current must still refuse placeholder cursor ${JSON.stringify(shape)} on ${c.id}`);
      assert.equal(trial.hadInvalidArgsError, true);
    }
  }
});

test('external private --extra-cases directory loads cleanly without altering tracked public manifestDigest', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan153-private-seeds-'));
  try {
    const privateSeed = {
      id: 'priv-seed-01-smoke',
      family: 'bounded_range',
      source: 'trace_mined',
      repo: 'private_bench',
      head: '400d47fb8182b860fa25e7be9acc00acac087eac',
      task: 'Inspect line 3 of `package.json` at head and report the exact package version string.',
      answerFormat: 'exact_string',
      evidenceKind: 'full_source',
      expected: {
        answer: '0.16.0',
        evidence: [{ path: 'package.json', side: 'head', lines: [3, 3] }]
      }
    };
    fs.writeFileSync(path.join(tmpDir, 'priv-seed-01.yml'), YAML.stringify(privateSeed));
    const combined = loadCases({
      extraCasesDirs: [tmpDir],
      repoMap: { private_bench: process.cwd() }
    });
    assert.equal(combined.publicCount, 42);
    assert.equal(combined.extraCount, 1);
    assert.equal(combined.cases.length, 43);
    assert.equal(combined.manifestDigest, loaded.manifestDigest, 'Tracked public manifestDigest must remain invariant');
    assert(combined.extraManifestDigest && combined.extraManifestDigest.length === 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('checkers bind paths to their own lines and reject unfinished scans', () => {
  const score = (caseId, answerText, rec) => scoreTrial({
    caseDef: caseById.get(caseId), surface: 'current', answerText, rounds: 1, tokens: null,
    toolTranscript: rec ? [{ id: 'tc-1', args: {}, visibleContent: '', ...rec, summary: { status: 'ok', ...rec.summary } }] : []
  });

  // line_range: the range must carry the expected path, not just mention it elsewhere
  const es1 = 'es-01-tool-budget';
  assert.equal(score(es1, 'src/pipeline/packet-builder.ts:3080-3096').answer.pass, true);
  assert.equal(score(es1, 'src/other.ts:3080-3096 (see src/pipeline/packet-builder.ts)').answer.pass, false);

  // absence: an unfinished scan proves nothing, even when the page itself was not truncated
  const zeroHits = (scanComplete) => score('cl-03-absent-caller-control', 'none', {
    tool: 'search_files',
    args: { query: 'nonExistentLegacyVerifierHook', pathGlob: 'src/**' },
    summary: { deliveryStatus: 'empty' },
    visibleContent: `0 matches\n[tool meta: source: used head; truncated: false; scanComplete: ${scanComplete}]`
  }).evidence.pass;
  assert.equal(zeroHits(true), true);
  assert.equal(zeroHits(false), false);

  // multi-hit: each line number must sit under its own file's header
  const multiHit = (first, second) => score('mn-03-mirrored-name-control', '', {
    tool: 'search_files',
    visibleContent: `"src/pipeline/packet-builder.ts"@head: 3170 lines\n${first}:10\tfunction normalizeWhitespace\n`
      + `"src/pipeline/planner.ts"@head: 1666 lines\n${second}:10\tfunction normalizeWhitespace`
  }).singleInvocationMultiHit;
  assert.equal(multiHit(1314, 1501), true);
  assert.equal(multiHit(1501, 1314), false);

  // off-route exemption: reading other lines of the evidence file does not advance the evidence
  const [ev] = caseById.get(es1).expected.evidence;
  const offRoute = (lineRange) => score(es1, '', {
    tool: 'unlisted_tool',
    summary: { deliveredRanges: [{ path: ev.path, side: ev.side, lineRange }] }
  }).wrongTool.offRouteFirstTool;
  assert.equal(offRoute([ev.lines[1], ev.lines[1] + 5]), false);
  assert.equal(offRoute([1, 5]), true);
});

test('loader rejects evidence settings that could never be checked', () => {
  const withEvidence = (id, change) => {
    const { filePath, ...raw } = caseById.get(id);
    const evidence = raw.expected.evidence.map((ev) => ({ ...ev, ...change }));
    return () => validateCase({ ...raw, expected: { ...raw.expected, evidence } }, filePath);
  };
  assert.doesNotThrow(withEvidence('cl-03-absent-caller-control', {}));
  assert.throws(withEvidence('cl-03-absent-caller-control', { admissibleTools: {} }), /requires explicit admissibleTools/);
  for (const messageContains of [42, '']) {
    assert.throws(withEvidence('pc-04-changed-selector-refusal-control', { messageContains }), /messageContains must be non-empty string/);
  }
});

test('Plan 153 r9 Metric 8 wrong-tool diagnostic and paired-success round comparison', async () => {
  // 1. Genuine off-route first tool (list_files on clipped_diff without advancing toward evidence)
  const cd1 = caseById.get('cd-01-recover-assigned-hunk');
  const offRoute = await executeTrial({
    caseDef: cd1, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
    adapter: makeScriptedAdapter((t) => {
      if (t === 0) return { toolCalls: [{ name: 'list_files', arguments: { glob: 'src/config/*.ts' } }] };
      if (t === 1) return { toolCalls: [{ name: 'read_change', arguments: { hunkId: '9f1d0b03' } }] };
      return { text: 'BuiltSystemPrompt' };
    })
  });
  assert.equal(offRoute.wrongTool.offRouteFirstTool, true);
  assert.equal(offRoute.wrongTool.noToolTrial, false);

  // 2. Wrong arguments to a suitable tool stay in Metric 4 (firstCallValid=false), NOT Metric 8 (offRouteFirstTool=false)
  const br1 = caseById.get('br-01-head-template-version');
  const badArgs = await executeTrial({
    caseDef: br1, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
    adapter: makeScriptedAdapter((t) => {
      if (t === 0) return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/skills/prompt-builder.ts', startLine: 90, endLine: 82 } }] };
      if (t === 1) return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/skills/prompt-builder.ts', startLine: 82, endLine: 90, source: { kind: 'head' } } }] };
      return { text: 'p7.37' };
    })
  });
  assert.equal(badArgs.firstCallValid, false);
  assert.equal(badArgs.wrongTool.offRouteFirstTool, false, 'Wrong arguments to suitable tool must NOT count as wrong-tool');

  // 3. Valid alternate route that actually advances toward evidence is exempt
  const ls1 = caseById.get('ls-01-toolbudget-call');
  const validAlt = await executeTrial({
    caseDef: ls1, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
    adapter: makeScriptedAdapter((t) => {
      if (t === 0) return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/packet-builder.ts', startLine: 525, endLine: 545 } }] };
      if (t === 1) return { toolCalls: [{ name: 'read_range', arguments: { path: 'src/pipeline/packet-builder.ts', startLine: 3075, endLine: 3090 } }] };
      return { text: 'src/pipeline/packet-builder.ts:534\nsrc/pipeline/packet-builder.ts:3080' };
    })
  });
  assert.equal(validAlt.wrongTool.offRouteFirstTool, false, 'Evidence-advancing alternate must be exempt');

  // 4. Aggregate Metric 8 separates no-tool trials from tool-issuing denominator
  const br3 = caseById.get('br-03-reread-twin-witness');
  const noTool = await executeTrial({
    caseDef: br3, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
    adapter: makeScriptedAdapter(() => ({ text: 'p7.37' }))
  });
  const agg = aggregateResults([offRoute, badArgs, noTool]);
  assert.equal(agg['oracle|clipped_diff|current'].wrongTool.toolIssuingTrials, 1);
  assert.equal(agg['oracle|clipped_diff|current'].wrongTool.offRouteFirstToolRate, 1);
  assert.equal(agg['oracle|bounded_range|current'].wrongTool.toolIssuingTrials, 1);
  assert.equal(agg['oracle|bounded_range|current'].wrongTool.noToolTrials, 1);
  assert.equal(agg['oracle|bounded_range|current'].wrongTool.offRouteFirstToolRate, 0);

  // 5. Paired-success rounds comparison: exact intersection + zero-overlap inconclusive
  const pairedOk = comparePairedSuccessRounds(
    [{ caseId: 'c1', draw: 1, pass: true, rounds: 3 }, { caseId: 'c2', draw: 1, pass: false, rounds: 1 }],
    [{ caseId: 'c1', draw: 1, pass: true, rounds: 2 }, { caseId: 'c2', draw: 1, pass: true, rounds: 2 }]
  );
  assert.equal(pairedOk.inconclusive, false);
  assert.equal(pairedOk.pairedOverlap, 1);
  assert.equal(pairedOk.meanRoundsA, 3);
  assert.equal(pairedOk.meanRoundsB, 2);

  const pairedNone = comparePairedSuccessRounds(
    [{ caseId: 'c1', draw: 1, pass: false, rounds: 3 }],
    [{ caseId: 'c1', draw: 1, pass: true, rounds: 2 }]
  );
  assert.equal(pairedNone.inconclusive, true);
  assert.equal(pairedNone.pairedOverlap, 0);
});

test('lead-dev 4739 live-path preflight: HTTP/1.1 fetcher, fake-upstream wire pins, paired censoring, Stage 9 budget, stored key fallback', async () => {
  // 1. Live fetcher must be pinned HTTP/1.1 adapter, never global fetch, and rejects off-origin URLs
  assert.equal(LIVE_FETCHER, http1Fetch);
  await assert.rejects(() => http1Fetch('http://example.com/api'), /Unexpected endpoint/);
  await assert.rejects(() => http1Fetch('https://example.com/api/v1/chat/completions'), /Unexpected endpoint/);
  await assert.rejects(() => http1Fetch(new Request('https://openrouter.ai/api/v1/chat/completions')), /not a Request object/);

  // 1b. Live --out directory is mandatory and must resolve outside canonical repository root, including via symlinks (4744, 4749, 4761)
  assert.throws(() => assertLiveOutDir(null), /--out <dir> is required/);
  assert.throws(() => assertLiveOutDir(path.join(process.cwd(), '.tool-eval-runs')), /must be outside the repository root/);
  assert.throws(() => assertLiveOutDir(path.join(process.cwd(), '..runs')), /must be outside the repository root/);
  const tmpSymlinkHost = fs.mkdtempSync(path.join(os.tmpdir(), 'plan153-sym-'));
  try {
    const linkToRepo = path.join(tmpSymlinkHost, 'repo-link');
    fs.symlinkSync(process.cwd(), linkToRepo, 'dir');
    assert.throws(() => assertLiveOutDir(path.join(linkToRepo, 'private-output')), /must be outside the repository root/);
    assert.equal(assertLiveOutDir(path.join(tmpSymlinkHost, 'real-outside')), path.join(fs.realpathSync(tmpSymlinkHost), 'real-outside'));
  } finally {
    fs.rmSync(tmpSymlinkHost, { recursive: true, force: true });
  }

  // 2. Stage 9 vs Stage 7 budget parity
  const envS9 = await buildCaseEnvironment(caseById.get('cd-04-stage9-overview-empty'), 'current', dist);
  const envS7 = await buildCaseEnvironment(caseById.get('cd-06-stage7-overview-empty'), 'current', dist);
  assert.deepEqual(envS9.budget, STAGE9_VERIFIER_TOOL_BUDGET);
  assert.equal(envS7.budget.maxInvestigationRounds, 6);
  assert.equal(envS7.budget.maxResultChars, 160_000);
  assert.equal(envS7.budget.maxDiscoveryResultChars, 4_000);

  // 3. Stored OpenRouter key fallback via CODEGENIE_HOME (strictly isolated tmpdir)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'plan153-auth-'));
  try {
    fs.writeFileSync(
      path.join(tmpHome, 'auth.json'),
      JSON.stringify({ openrouter: { type: 'api_key', apiKey: 'sk-or-test-stored-key', createdAt: '2026-01-01T00:00:00Z' } })
    );
    assert.equal(resolveOpenRouterApiKey(dist, { CODEGENIE_HOME: tmpHome }), 'sk-or-test-stored-key');
    assert.equal(resolveOpenRouterApiKey(dist, { CODEGENIE_HOME: tmpHome, OPENROUTER_API_KEY: 'sk-or-env-wins' }), 'sk-or-env-wins');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 4. Offline fake-upstream wire & meter pin verification on both Opus native and DeepSeek chat routes
  const tmpLedgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan153-meter-'));
  try {
    const observedWire = [];
    const fakeUpstreamFetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/generation?id=')) {
        const id = new URL(u).searchParams.get('id');
        const isOpus = id === 'gen-opus-1';
        return new Response(JSON.stringify({
          data: {
            id,
            model: isOpus ? 'anthropic/claude-opus-5.5-20260921' : 'deepseek/deepseek-v4.1-flash-20261214',
            provider_name: isOpus ? 'Amazon Bedrock' : 'Inferact vLLM',
            is_byok: false,
            total_cost: 0.001,
            native_tokens_prompt: 100,
            native_tokens_completion: 20
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const parsed = JSON.parse(String(init.body));
      observedWire.push({ url: u, body: parsed, headers: init.headers });
      const isOpus = u.includes('/messages');
      const sse = isOpus
        ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"gen-opus-1","usage":{"input_tokens":100}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
        : 'data: {"id":"gen-ds-1","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: {"id":"gen-ds-1","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\ndata: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const meter = createMeter(path.join(tmpLedgerDir, 'ledger.jsonl'), 'sk-or-fake', fakeUpstreamFetch, 10, { waitForHolds: true });
    const opusSpec = { key: 'opus', route: 'opus', provider: 'openrouter', model: 'anthropic/claude-opus-5.5', reasoning: 'high', maxOutputTokens: 128_000 };
    const dsSpec = { key: 'deepseek', route: 'inferact', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', reasoning: 'high', maxOutputTokens: 393_216 };

    const opusFetch = makeMeteredFetchForCall({ modelSpec: opusSpec, meter, label: 'wire-opus' })({
      provider: 'openrouter', modelId: opusSpec.model, reasoningSelected: 'high'
    }).fetch;
    const opusRes = await opusFetch('https://openrouter.ai/api/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-beta': 'thinking-binding-controls-2026-08-01' },
      body: JSON.stringify({
        model: opusSpec.model,
        stream: true,
        max_tokens: 128_000,
        thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
        output_config: { effort: 'high' },
        messages: [{ role: 'user', content: 'hi' }]
      })
    });
    await opusRes.text();

    const dsFetch = makeMeteredFetchForCall({ modelSpec: dsSpec, meter, label: 'wire-ds' })({
      provider: 'openrouter', modelId: dsSpec.model, reasoningSelected: 'high'
    }).fetch;
    const dsRes = await dsFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: dsSpec.model,
        stream: true,
        max_completion_tokens: 393_216,
        reasoning: { effort: 'high' },
        messages: [{ role: 'user', content: 'hi' }]
      })
    });
    await dsRes.text();

    await meter.drain(false);
    const ms = meter.summary();
    assert.equal(Boolean(ms.fatal), false);
    assert.equal(ms.unknown, 0);
    assert.equal(observedWire.length, 2);
    assert.equal(observedWire[0].body.provider.allow_fallbacks, false);
    assert.deepEqual(observedWire[0].body.provider.only, ['amazon-bedrock']);
    assert.equal(observedWire[1].body.provider.allow_fallbacks, false);
    assert.deepEqual(observedWire[1].body.provider.only, ['inferact-vllm/openrouter']);
  } finally {
    fs.rmSync(tmpLedgerDir, { recursive: true, force: true });
  }

  // 5. Typed failure classification + symmetric paired censoring on genuine infra failure vs model timeout/length/empty stop
  assert.equal(classifyTrialFailure({ code: 'provider_unavailable', message: 'outage' }).failureKind, 'infrastructure');
  assert.equal(classifyTrialFailure({ code: 'ECONNRESET', message: 'reset' }).failureKind, 'infrastructure');
  assert.equal(classifyTrialFailure({ code: 'llm_call_failed', context: { reason: 'timeout' }, message: 'LLM model task timed out' }).failureKind, 'model_or_budget');
  assert.equal(classifyTrialFailure({ code: 'llm_call_failed', message: 'Stage 7 review stopped on length limit' }).failureKind, 'model_or_budget');
  assert.equal(classifyTrialFailure({ code: 'llm_schema_invalid', message: 'invalid submit' }).failureKind, 'model_or_budget');
  assert.equal(isInfrastructureFailure({ failureKind: 'infrastructure' }), true);
  assert.equal(isInfrastructureFailure({ failureKind: 'model_or_budget' }), false);

  // 5a. Infra failure on one surface replaces ALL surfaces once and keeps attempt-1 records
  const c1 = caseById.get('ls-01-toolbudget-call');
  const seenCalls = [];
  const repRes = await runPairedUnitWithCensoring({
    caseDef: c1, surfaces: ['current', 'six'], modelSpec: FAKE_MODEL_SPEC, draw: 1,
    runOneSurface: async (surface, attempt) => {
      seenCalls.push(`${surface}:a${attempt}`);
      if (attempt === 1 && surface === 'six') {
        return { caseId: c1.id, family: c1.family, surface, model: 'oracle', draw: 1, pass: false, failedTrial: true, failureKind: 'infrastructure', failureCode: 'provider_unavailable', failureReason: 'provider_unavailable', rounds: 0 };
      }
      return { caseId: c1.id, family: c1.family, surface, model: 'oracle', draw: 1, pass: true, failedTrial: false, failureKind: null, failureCode: null, failureReason: null, rounds: 1 };
    }
  });
  assert.deepEqual(seenCalls, ['current:a1', 'six:a1', 'current:a2', 'six:a2']);
  assert.equal(repRes.replacedAttempts.length, 2);
  assert.equal(repRes.trials.every((t) => t.attempt === 2 && t.inconclusive === false && t.pass === true), true);

  // 5b. Persistent infra failure on attempt 2 marks ALL surfaces in the pair inconclusive
  const incRes = await runPairedUnitWithCensoring({
    caseDef: c1, surfaces: ['current', 'six'], modelSpec: FAKE_MODEL_SPEC, draw: 2,
    runOneSurface: async (surface) => ({
      caseId: c1.id, family: c1.family, surface, model: 'oracle', draw: 2,
      pass: false, failedTrial: surface === 'current',
      failureKind: surface === 'current' ? 'infrastructure' : null,
      failureCode: surface === 'current' ? 'provider_unavailable' : null,
      failureReason: surface === 'current' ? 'HTTP 503 upstream' : null, rounds: 0
    })
  });
  assert.equal(incRes.trials.every((t) => t.inconclusive === true), true);
  const aggInc = aggregateResults(incRes.trials.map((t) => ({
    ...t, firstCallValid: false, hadInvalidArgsError: false, rawErrorCountsByCode: {},
    continuationErrors: { absent_cursor: 0, transcribed_cursor: 0, changed_selector: 0 },
    singleInvocationMultiHit: null, toolChoiceDistribution: {},
    wrongTool: { issuedTool: false, noToolTrial: true, offRouteFirstTool: false, offRouteCallCount: 0, totalToolCalls: 0, hadAnyOffRouteCall: false }
  })));
  assert.equal(aggInc['oracle|literal_search|current'].totalTrials, 0);
  assert.equal(aggInc['oracle|literal_search|current'].inconclusiveTrials, 1);

  // 5c. Typed model timeout / length stop stays scored as 0 without replacement
  const noRepCalls = [];
  const timeoutRes = await runPairedUnitWithCensoring({
    caseDef: c1, surfaces: ['current', 'six'], modelSpec: FAKE_MODEL_SPEC, draw: 3,
    runOneSurface: async (surface, attempt) => {
      noRepCalls.push(`${surface}:a${attempt}`);
      return { caseId: c1.id, family: c1.family, surface, model: 'oracle', draw: 3, pass: false, failedTrial: surface === 'current', failureKind: surface === 'current' ? 'model_or_budget' : null, failureCode: surface === 'current' ? 'llm_call_failed' : null, failureReason: surface === 'current' ? 'LLM model task timed out' : null, rounds: 2 };
    }
  });
  assert.deepEqual(noRepCalls, ['current:a1', 'six:a1']);
  assert.equal(timeoutRes.replacedAttempts.length, 0);
  assert.equal(timeoutRes.trials.every((t) => t.inconclusive === false), true);
});

test('shared repoIndexCache builds all 42x3 environments cleanly without web-tree-sitter WASM OOM', async () => {
  const repoIndexCache = new Map();
  const surfaces = ['current', 'six', 'current_lenient_read_change'];
  const uniqueKeys = new Set(loaded.cases.map((c) => `${c.repoPath}\0${c.base ?? ''}\0${c.head}`));
  const built = [];
  for (const c of loaded.cases) {
    for (const surface of surfaces) {
      built.push(await buildCaseEnvironment(c, surface, dist, repoIndexCache));
    }
  }
  assert.equal(built.length, loaded.cases.length * surfaces.length);
  assert.equal(repoIndexCache.size, uniqueKeys.size);
  // Cached environment matches uncached surfaceDigest across all three surfaces
  const sampleCase = caseById.get('cd-06-stage7-overview-empty');
  for (const surface of surfaces) {
    const cachedEnv = await buildCaseEnvironment(sampleCase, surface, dist, repoIndexCache);
    const freshEnv = await buildCaseEnvironment(sampleCase, surface, dist);
    assert.equal(cachedEnv.surfaceDigest, freshEnv.surfaceDigest);
  }
  // Multi-dist --arm mode uses compiled built surface without setting toolSurface or wrappers
  const builtEnv = await buildCaseEnvironment(sampleCase, 'A', dist, repoIndexCache, { useBuiltSurfaceOnly: true });
  const currentEnv = await buildCaseEnvironment(sampleCase, 'current', dist, repoIndexCache);
  assert.deepEqual(builtEnv.tools.map((t) => t.name), currentEnv.tools.map((t) => t.name));

  // Exposure counter (architect-2 4887 predicate)
  const exp = countReadChangeNoSelectorContextExposure([
    {
      model: 'deepseek', family: 'clipped_diff', surface: 'A',
      toolTranscript: [
        { tool: 'read_change', args: { context: 'function' } },
        { tool: 'read_change', args: { context: 'function', path: 'src/a.ts' } },
        { tool: 'read_change', args: { context: 'function', hunkId: 'abc' } },
        { tool: 'read_change', args: {} }
      ]
    },
    {
      model: 'opus', family: 'clipped_diff', surface: 'A',
      toolTranscript: [{ tool: 'read_change', args: {} }]
    }
  ]);
  assert.deepEqual(exp['deepseek|clipped_diff|A'], { matchingCalls: 1, matchingTrials: 1, totalTrials: 1 });
  assert.deepEqual(exp['opus|clipped_diff|A'], { matchingCalls: 0, matchingTrials: 0, totalTrials: 1 });
});
