import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TransportAdmissionError } from '../src/llm/transport-admission.js';
// @ts-expect-error Development-only ESM has no emitted types.
import { makePhysicalTransport } from '../evals/runner/physical-fetch.mjs';
// @ts-expect-error Development-only ESM has no emitted types.
import { CampaignLedger } from '../evals/runner/ledger.mjs';
// @ts-expect-error Development-only ESM has no emitted types.
import { validateTerminal } from '../evals/runner/terminal.mjs';

function fixture(dir: string) {
  const telemetry = path.join(dir, 'telemetry');
  mkdirSync(path.join(telemetry, 'stages/06-packets/packets'), { recursive: true });
  const runId = 'run-1', prefix = 'one/attempt-01';
  const events: Array<Record<string, unknown>> = [{ runId, eventId: 'ev-1', stage: 7, message: 'structured_submission_accepted', data: { packetId: 'packet' } }];
  const models: Array<Record<string, unknown>> = [{ runId, callId: 'mc-1', stage: 7, cacheStatus: 'disabled', status: 'ok', inputTokens: 1, outputTokens: 2, totalTokens: 3 }];
  const tools: Array<Record<string, unknown>> = [{ runId, toolCallId: 'tc-1', status: 'error', errorCode: 'invalid_args' }];
  writeFileSync(path.join(telemetry, 'run.json'), JSON.stringify({ runId, outcome: { status: 'completed_full' } }));
  writeFileSync(path.join(telemetry, 'stages/06-packets/packets/packet.json'), JSON.stringify({ id: 'packet' }));
  const ledger = new CampaignLedger(path.join(dir, 'ledger.sqlite'), { binding: 'b', limitMicros: 2_000_000 });
  ledger.reservePhysical({ id: `${prefix}/mc-1/physical-1`, logicalId: `${prefix}/mc-1`, kind: 'initial', provider: 'openrouter' });
  ledger.settlePhysical({ id: `${prefix}/mc-1/physical-1`, httpStatus: 200, providerCostMicros: 1, costConfirmed: true,
    usageEvidence: { usagePresent: true, costPresent: true, inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
  const save = () => {
    writeFileSync(path.join(telemetry, 'telemetry.json'), JSON.stringify({ runId, events: events.length, packets: { generated: 1 }, modelCalls: { totalRecords: models.length }, toolCalls: { totalCalls: tools.length } }));
    for (const [name, rows] of [['events', events], ['model-calls', models], ['tool-calls', tools]] as const) writeFileSync(path.join(telemetry, `${name}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
  };
  return { events, models, tools, ledger, prefix, save, check: (priorRecoveredResets = 0) => validateTerminal({ runDir: dir, attemptPrefix: prefix, ledger, expectedPacketIds: ['packet'], priorRecoveredResets }) };
}

describe('campaign terminal evidence', () => {
  it('refuses a swapped stage model or native effort before selection', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-stage-')), f = fixture(dir);
    const expectedCalls = [{ stage: 7, kind: 'initial', provider: 'openrouter', modelId: 'openai/gpt-6.1-terra', reasoningSelected: 'high' }];
    const llm = { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoning: 'high', stages: { review: { model: 'openrouter/openai/gpt-6.1-terra', reasoning: 'high' } } };
    const check = () => validateTerminal({ runDir: dir, attemptPrefix: f.prefix, ledger: f.ledger, expectedPacketIds: ['packet'], expectedCalls });
    try {
      Object.assign(f.models[0]!, { kind: 'initial', provider: 'openrouter', model: 'openai/gpt-6.1-terra', reasoningSelected: 'high' });
      writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ effectiveConfig: { llm } })); f.save();
      expect(check()).toMatchObject({ packets: 1 });
      llm.stages.review.model = 'openrouter/openai/gpt-6-luna';
      writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ effectiveConfig: { llm } }));
      expect(check).toThrow('effective stage binding mismatch');
      llm.stages.review.model = 'openrouter/openai/gpt-6.1-terra';
      writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ effectiveConfig: { llm } }));
      f.models[0]!.reasoningSelected = 'low'; f.save();
      expect(check).toThrow('native stage binding mismatch');
      expectedCalls.push({ ...expectedCalls[0]!, kind: 'initial', purpose: 'location_clarification', reasoningSelected: 'low' } as typeof expectedCalls[number]);
      f.models[0]!.workerId = 'location-finding';
      mkdirSync(path.join(dir, 'telemetry/debug/llm-calls'), { recursive: true });
      writeFileSync(path.join(dir, 'telemetry/debug/llm-calls/mc-1.request.json'), JSON.stringify({ request: { promptTemplateVersion: 'location-clarification-v1' } }));
      f.save(); expect(check()).toMatchObject({ packets: 1 });
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('enforces phased Stage 7 review/convert stage bindings and rejects missing or mismatched phases', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-stage7-phased-')), f = fixture(dir);
    const expectedCalls = [
      { stage: 7, kind: 'initial', stage7Phase: 'review', provider: 'openrouter', modelId: 'openai/gpt-6.1-terra', reasoningSelected: 'high' },
      { stage: 7, kind: 'initial', stage7Phase: 'convert', provider: 'openrouter', modelId: 'openai/gpt-6.1-terra', reasoningSelected: 'high' }
    ];
    const llm = { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoning: 'high', stages: { review: { model: 'openrouter/openai/gpt-6.1-terra', reasoning: 'high' } } };
    const check = () => validateTerminal({ runDir: dir, attemptPrefix: f.prefix, ledger: f.ledger, expectedPacketIds: ['packet'], expectedCalls });
    try {
      Object.assign(f.models[0]!, { kind: 'initial', stage7Phase: 'review', provider: 'openrouter', model: 'openai/gpt-6.1-terra', reasoningSelected: 'high' });
      writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ effectiveConfig: { llm } })); f.save();
      expect(check()).toMatchObject({ packets: 1 });
      delete f.models[0]!.stage7Phase; f.save();
      expect(check).toThrow('native stage binding mismatch');
      f.models[0]!.stage7Phase = 'convert'; f.save();
      expect(check()).toMatchObject({ packets: 1 });
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('requires each packet submit and accounts typed tool errors without stopping', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-'));
    const f = fixture(dir);
    try {
      f.save(); expect(f.check()).toMatchObject({ packets: 1, physicalStarts: 1 });
      f.models[0]!.retryReason = 'usage_limit'; f.save(); expect(() => f.check()).toThrow('provider quota denial'); delete f.models[0]!.retryReason;
      f.tools[0]!.errorCode = 'budget_exhausted'; f.save(); expect(f.check()).toMatchObject({ packets: 1 });
      f.tools[0]!.errorCode = 'unavailable'; f.save(); expect(f.check()).toMatchObject({ packets: 1 });
      rmSync(path.join(dir, 'telemetry/stages/06-packets/packets/packet.json'));
      expect(() => f.check()).toThrow('packet inventory');
      writeFileSync(path.join(dir, 'telemetry/stages/06-packets/packets/packet.json'), JSON.stringify({ id: 'packet' }));
      f.models[0]!.outputTokens = 20; f.models[0]!.totalTokens = 21; f.save();
      expect(() => f.check()).toThrow('usage differ');
      f.models[0]!.outputTokens = 2; f.models[0]!.totalTokens = 3;
      f.tools[0]!.errorCode = 'timeout'; f.save(); expect(() => f.check()).toThrow('tool failure');
      f.tools[0]!.errorCode = 'invalid_args'; f.events.length = 0; f.save(); expect(() => f.check()).toThrow('packet submit missing');
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('stops on missing telemetry or usage and permits only a linked typed harness abort', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-usage-'));
    const f = fixture(dir);
    try {
      f.save(); writeFileSync(path.join(dir, 'telemetry/tool-calls.jsonl'), ''); expect(() => f.check()).toThrow('row count');
      f.models[0]!.totalTokens = undefined; f.save(); expect(() => f.check()).toThrow('model usage');
      const limit = { trigger: 'whitespace_run', limitChars: 4096, observedChars: 4097, toolArgumentChars: 4097, contentIndex: 0 };
      Object.assign(f.models[0]!, { status: 'aborted', errorCode: 'llm_call_failed', retryReason: 'tool_argument_stream_limit', toolArgumentStreamLimit: limit });
      f.ledger.db.prepare("UPDATE physical SET state='unknown',charge=400000,evidence_json=NULL WHERE logical_id=?").run(`${f.prefix}/mc-1`);
      f.events.push({ runId: 'run-1', eventId: 'ev-2', stage: 7, message: 'model_tool_argument_stream_limit', data: { callId: 'mc-1', ...limit } });
      f.save(); expect(f.check()).toMatchObject({ modelCalls: 1 });
      f.ledger.db.prepare("UPDATE physical SET charge=0 WHERE logical_id=?").run(`${f.prefix}/mc-1`);
      expect(() => f.check()).toThrow('model usage');
      f.ledger.db.prepare("UPDATE physical SET charge=400000 WHERE logical_id=?").run(`${f.prefix}/mc-1`);
      f.models[0]!.packetId = 'packet'; f.models[0]!.structuredRequestId = 'request';
      f.save(); expect(() => f.check()).toThrow('model usage');
      f.events[1]!.data = { callId: 'mc-1', packetId: 'packet', structuredRequestId: 'request', ...limit };
      f.save(); expect(f.check()).toMatchObject({ modelCalls: 1 });
      f.events[1]!.data = { callId: 'other' }; f.save(); expect(() => f.check()).toThrow('model usage');
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('requires matching failed-stream evidence for HTTP-200 infrastructure retry', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-provider-evidence-'));
    const f = fixture(dir);
    try {
      writeFileSync(path.join(dir, 'telemetry/run.json'), JSON.stringify({ runId: 'run-1', outcome: { status: 'failed' } }));
      Object.assign(f.models[0]!, { status: 'transient_error', errorCode: 'llm_call_failed' }); f.save();
      const check = () => validateTerminal({ runDir: dir, attemptPrefix: f.prefix, ledger: f.ledger, expectedPacketIds: ['packet'], failureCallId: 'mc-1' });
      expect(() => check()).toThrow('transient failure evidence missing');
      for (const terminal of ['body_reset', 'provider_error_event']) {
        f.ledger.db.prepare('UPDATE physical SET stream_terminal=?').run(terminal); expect(check()).toMatchObject({ status: 'failed' });
      }
      for (const terminal of ['done', 'local_cancel', 'unknown', null]) {
        f.ledger.db.prepare('UPDATE physical SET stream_terminal=?').run(terminal); expect(() => check()).toThrow('transient failure evidence missing');
      }
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('accepts a real physical reset after finish when the exact retry and submit succeed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-finish-reset-')), f = fixture(dir);
    try {
      f.ledger.db.prepare('DELETE FROM physical').run(); f.models.length = 0;
      const keyFingerprint = f.ledger.fingerprint('synthetic-key');
      f.ledger.bindKeyBaseline({ usageMicros: 0, keyFingerprint, evidenceSHA256: 'a'.repeat(64) });
      f.ledger.recordKeySnapshot({ boundaryId: 'one', usageMicros: 0, observedMs: 0, keyFingerprint, evidenceSHA256: 'b'.repeat(64) });
      const call = { callId: 'failed', provider: 'openrouter', modelId: 'model', reasoningSelected: 'high', templateVersion: 'p7', kind: 'initial' };
      const expected = { ...call, api: 'openai-completions', destination: 'https://synthetic.invalid/chat', wireEffort: 'high' };
      let sent = false;
      const transport = makePhysicalTransport({ ledger: f.ledger, call, expected, attemptPrefix: f.prefix, AdmissionError: TransportAdmissionError,
        fetchImpl: async () => new Response(new ReadableStream({ pull(controller) {
          if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n')); }
          else controller.error(new Error('synthetic reset before usage'));
        } }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
      const response = await transport.fetch(expected.destination, { method: 'POST', headers: { authorization: 'Bearer synthetic-key' }, body: JSON.stringify({ model: 'model', reasoning: { effort: 'high' } }) });
      await expect(response.text()).rejects.toThrow('synthetic reset');
      transport.onUsage({ source: 'terminal', terminal: 'error', costFromProvider: false });
      const failed = `${f.prefix}/failed/physical-1`;
      expect(f.ledger.db.prepare('SELECT stream_terminal,state,charge FROM physical WHERE id=?').get(failed)).toEqual({ stream_terminal: 'body_reset', state: 'unknown', charge: 400_000 });
      const success = `${f.prefix}/success/physical-1`;
      f.ledger.reservePhysical({ id: success, logicalId: `${f.prefix}/success`, kind: 'initial', provider: 'openrouter' });
      f.ledger.settlePhysical({ id: success, httpStatus: 200, providerCostMicros: 1, costConfirmed: true, usageEvidence: { usagePresent: true, costPresent: true, inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
      const common = { runId: 'run-1', stage: 7, kind: 'initial', workerId: 'worker', packetId: 'packet', structuredRequestId: 'request', cacheStatus: 'disabled' };
      f.models.push({ ...common, attempt: 1, callId: 'failed', status: 'transient_error' }, { ...common, attempt: 2, callId: 'success', status: 'ok', inputTokens: 1, outputTokens: 2, totalTokens: 3 });
      f.save(); expect(f.check()).toMatchObject({ recoveredResets: 1, physicalStarts: 2 });
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('accepts a recovered held stream reset, but stops on failed retry or three resets', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'eval-terminal-reset-'));
    const f = fixture(dir);
    try {
      f.models.length = 0;
      f.ledger.db.prepare('DELETE FROM physical').run();
      const addReset = (index: number) => {
        const request = `request-${index}`, failed = `reset-${index}`, good = `success-${index}`;
        f.models.push({ runId: 'run-1', stage: 7, kind: 'initial', workerId: 'worker', packetId: 'packet', structuredRequestId: request, attempt: 1, callId: failed, cacheStatus: 'disabled', status: 'transient_error' });
        f.models.push({ runId: 'run-1', stage: 7, kind: 'initial', workerId: 'worker', packetId: 'packet', structuredRequestId: request, attempt: 2, callId: good, cacheStatus: 'disabled', status: 'ok', inputTokens: 1, outputTokens: 2, totalTokens: 3 });
        for (const [call, success] of [[failed, false], [good, true]] as const) {
          const id = `${f.prefix}/${call}/physical-1`;
          f.ledger.reservePhysical({ id, logicalId: `${f.prefix}/${call}`, kind: 'initial', provider: 'openrouter' });
          f.ledger.settlePhysical(success ? { id, httpStatus: 200, providerCostMicros: 1, costConfirmed: true, usageEvidence: { usagePresent: true, costPresent: true, inputTokens: 1, outputTokens: 2, totalTokens: 3 } } : { id, httpStatus: 200 });
          if (!success) f.ledger.recordStreamTerminal(id, 'body_reset');
        }
      };
      addReset(1); f.save(); expect(f.check()).toMatchObject({ recoveredResets: 1 });
      f.ledger.db.prepare("UPDATE physical SET stream_terminal='provider_error_event' WHERE logical_id=?").run(`${f.prefix}/reset-1`);
      expect(f.check()).toMatchObject({ recoveredResets: 1 });
      f.ledger.db.prepare('UPDATE physical SET http_status=503,stream_terminal=NULL WHERE logical_id=?').run(`${f.prefix}/reset-1`);
      expect(f.check()).toMatchObject({ recoveredResets: 1 });
      expect(() => f.check(2)).toThrow('too many recovered');
      f.ledger.db.prepare('UPDATE physical SET http_status=200 WHERE logical_id=?').run(`${f.prefix}/reset-1`);
      for (const terminal of ['unknown', 'local_cancel', 'done', null]) {
        f.ledger.db.prepare('UPDATE physical SET stream_terminal=? WHERE logical_id=?').run(terminal, `${f.prefix}/reset-1`);
        expect(() => f.check()).toThrow('model usage missing');
      }
      f.ledger.db.prepare("UPDATE physical SET stream_terminal='body_reset' WHERE logical_id=?").run(`${f.prefix}/reset-1`);
      expect(() => f.check(2)).toThrow('too many recovered');
      f.models.splice(1, 0, { runId: 'run-1', stage: 7, kind: 'repair', workerId: 'worker', packetId: 'packet', structuredRequestId: 'request-1', attempt: 1, callId: 'intervening', cacheStatus: 'disabled', status: 'ok', inputTokens: 1, outputTokens: 2, totalTokens: 3 });
      const intervening = `${f.prefix}/intervening/physical-1`;
      f.ledger.reservePhysical({ id: intervening, logicalId: `${f.prefix}/intervening`, kind: 'repair', provider: 'openrouter' });
      f.ledger.settlePhysical({ id: intervening, httpStatus: 200, providerCostMicros: 1, costConfirmed: true, usageEvidence: { usagePresent: true, costPresent: true, inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
      f.save(); expect(() => f.check()).toThrow('model usage missing');
      f.models.splice(1, 1); f.ledger.db.prepare('DELETE FROM physical WHERE id=?').run(intervening); f.save();
      const successRow = f.ledger.db.prepare('SELECT * FROM physical WHERE logical_id=?').get(`${f.prefix}/success-1`);
      f.ledger.db.prepare("UPDATE physical SET http_status=503,state='unknown',charge=400000,evidence_json=NULL WHERE logical_id=?").run(`${f.prefix}/success-1`);
      expect(() => f.check()).toThrow('model usage missing');
      f.ledger.db.prepare('UPDATE physical SET http_status=?,state=?,charge=?,evidence_json=? WHERE logical_id=?').run(successRow.http_status, successRow.state, successRow.charge, successRow.evidence_json, `${f.prefix}/success-1`);
      f.models[1]!.status = 'transient_error'; f.save(); expect(() => f.check()).toThrow('model usage missing');
      f.models[1]!.status = 'ok'; addReset(2); f.save(); expect(f.check()).toMatchObject({ recoveredResets: 2 });
      addReset(3); f.save(); expect(() => f.check()).toThrow('too many recovered');
    } finally { f.ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
