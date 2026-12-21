/**
 * Plan 153 ($0, blocked-network) deterministic oracle & negative acceptance test suite.
 *
 * Drives scripted PiAiAdapter sessions through the REAL compiled production
 * createPiRunner().runText() + buildRepositoryToolDefinitions({ stage: 7 | 9 }) +
 * production tool result packer + real validateToolCall on BOTH `current` and `six` surfaces.
 *
 * Verifies:
 *  1. All 8 task families load cleanly with deterministic manifest digest and zero tool names in task wording.
 *  2. All 3 paged_continuation subcases pass packed-first-page preflight on both `current` and `six`.
 *  3. 100% oracle positives pass (answer + post-packing evidence + metric 8 first-choice) across all 29 cases on both surfaces.
 *  4. 100% explicit negatives fail closed (wrong answer, mirrored-module extra caller, wrong base/head revision,
 *     missing post-packing source delivery, empty absence check, changed-selector & corrupted-cursor taxonomy,
 *     all 5 Stage 7/9 read_change context-without-selector and placeholder-cursor refusal shapes from 4708,
 *     and Plan 153 r9 Metric 8 wrong-tool / no-tool / valid-alternate / wrong-args distinctions).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateResults, comparePairedSuccessRounds } from './checkers.mjs';
import { loadCases, TOOL_EVAL_FAMILIES } from './loader.mjs';
import { buildCaseEnvironment, executeTrial, loadDistModules, preflightContinuationCase } from './run.mjs';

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
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: {} }] }
        : { text: ans };

    case 'cd-05-stage9-function-context':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { path: 'src/skills/prompt-builder.ts', hunkId: 'b42c0491', context: 'function' } }] }
        : { text: ans };

    case 'cd-06-stage9-context-no-selector-control':
      return (t) => t === 0
        ? { toolCalls: [{ name: 'read_change', arguments: { context: 'function' } }] }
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

    default:
      throw new Error(`No oracle plan defined for case ${caseDef.id}`);
  }
}

test('all 8 Plan 153 families are present with deterministic manifest digest', () => {
  const presentFamilies = new Set(loaded.cases.map((c) => c.family));
  for (const fam of TOOL_EVAL_FAMILIES) {
    assert(presentFamilies.has(fam), `Missing family ${fam}`);
  }
  assert.equal(loaded.cases.length, 29, `Expected 29 cases, got ${loaded.cases.length}`);
  const reloaded = loadCases();
  assert.equal(reloaded.manifestDigest, loaded.manifestDigest);
});

test('all 3 paged_continuation subcases pass packed-first-page preflight on current and six', async () => {
  const contCases = loaded.cases.filter((c) => c.continuationPreflight);
  assert.equal(contCases.length, 3, 'Expected all 3 explicit continuation subcases');
  for (const surface of ['current', 'six']) {
    for (const c of contCases) {
      const pf = await preflightContinuationCase(c, surface, dist);
      assert.equal(pf.ok, true, `Preflight failed for ${c.id} on ${surface}: ${JSON.stringify(pf)}`);
      assert.equal(pf.hasCursor, true);
      assert.equal(pf.omitsTarget, true);
    }
  }
});

test('100% oracle positives pass through real production runner + packer on current and six', async () => {
  const allTrials = [];
  for (const surface of ['current', 'six']) {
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
      caseDef: c, surface: 'six', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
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

  // 8. All 5 Stage 7 & Stage 9 read_change refusal shapes from 4708 fail closed under incumbent (a)
  {
    const baseCase = caseById.get('cd-04-stage9-overview-empty');
    const refusalShapes = [
      { context: 'function' },
      { context: 'function', cursor: '' },
      { context: 'function', cursor: '0' },
      { cursor: 'none' },
      { cursor: '0' }
    ];
    for (const stage of [7, 9]) {
      const stagedCase = { ...baseCase, stage };
      const env = await buildCaseEnvironment(stagedCase, 'current', dist);
      for (const shape of refusalShapes) {
        const trial = await executeTrial({
          caseDef: stagedCase, surface: 'current', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist, env,
          adapter: makeScriptedAdapter((t) => t === 0
            ? { toolCalls: [{ name: 'read_change', arguments: shape }] }
            : { text: '45' })
        });
        assert.equal(trial.pass, false, `Shape ${JSON.stringify(shape)} at stage ${stage} must fail incumbent`);
        assert.equal(trial.hadInvalidArgsError, true, `Shape ${JSON.stringify(shape)} at stage ${stage} must record invalid_args`);
      }
    }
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
    caseDef: ls1, surface: 'six', modelSpec: FAKE_MODEL_SPEC, draw: 1, dist,
    adapter: makeScriptedAdapter((t) => {
      if (t === 0) return { toolCalls: [{ name: 'find_usages', arguments: { name: 'toolBudget', pathGlob: 'src/pipeline/**' } }] };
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
