import { expect, it } from 'vitest';
// @ts-expect-error Development-only ESM has no emitted types.
import { derivePacketTemplates, derivePacketTemplatesForConfig, expectedPacketTemplate, resolveExpectedCall, validatePacketTemplates, verifyPacketCalls } from '../evals/runner/packet-templates.mjs';

const packet = (id: string, truncated: boolean) => ({ id, hunks: [{ hunkId: id, lines: [], truncated }], prSummary: '', path: 'a', language: 'javascript', lenses: [], labels: [], contextText: '', relevantTests: [], toolBudget: 3 });
const kinds = ['initial', 'tool-continuation', 'repair', 'finalize'];
const phases = ['review', 'convert'] as const;

it('derives review (p7.38) and convert (p7c.1) phased bindings across configs and keeps p7.36 manifests admitted', () => {
  const candidateDependents = [{ path: 'consumer.ts', lineRange: [1, 3], contract: 'Status', text: 'unchanged consumer' }];
  const packets = [
    packet('ordinary', false),
    { ...packet('shortened', true), candidateDependents: [] },
    { ...packet('ordinary-with-lead', false), candidateDependents }
  ];
  for (const review of [
    { traceDependents: 'off' },
    { traceDependents: 'leads' }
  ]) {
    const bindings = derivePacketTemplatesForConfig(packets, { review });
    for (const id of packets.map((item) => item.id)) {
      expect(expectedPacketTemplate(bindings, id, 'initial', 'review')).toBe('p7.38');
      expect(expectedPacketTemplate(bindings, id, 'initial', 'convert')).toBe('p7c.1');
      expect(expectedPacketTemplate(bindings, id, 'initial')).toBeUndefined();
    }
    expect(() => validatePacketTemplates(bindings, packets.map((item) => item.id), review)).not.toThrow();
  }
  const bindings = derivePacketTemplates([packet('ordinary', false), packet('shortened', true)]);
  const oldPhased = structuredClone(bindings);
  for (const entry of oldPhased) {
    for (const kind of kinds) entry.templates.review[kind] = 'p7.36';
  }
  expect(() => validatePacketTemplates(oldPhased, ['ordinary', 'shortened'])).not.toThrow();
  expect(() => validatePacketTemplates(oldPhased, ['ordinary', 'shortened'], { toolSurface: 'six' })).not.toThrow();
  const priorRelease = structuredClone(bindings);
  for (const entry of priorRelease) {
    for (const kind of kinds) entry.templates.review[kind] = 'p7.37';
  }
  expect(() => validatePacketTemplates(priorRelease, ['ordinary', 'shortened'])).not.toThrow();
  const mixedPhased = structuredClone(bindings);
  for (const kind of kinds) mixedPhased[0].templates.review[kind] = 'p7.36';
  expect(() => validatePacketTemplates(mixedPhased, ['ordinary', 'shortened'])).toThrow('binding mismatch');
  const badRepair = structuredClone(bindings);
  badRepair[0].templates.review.repair = 'p7c.1';
  expect(() => validatePacketTemplates(badRepair, ['ordinary', 'shortened'])).toThrow('binding mismatch');
  const swappedPhases = structuredClone(bindings);
  for (const kind of kinds) {
    swappedPhases[0].templates.review[kind] = 'p7c.1';
    swappedPhases[0].templates.convert[kind] = 'p7.38';
  }
  expect(() => validatePacketTemplates(swappedPhases, ['ordinary', 'shortened'])).toThrow('binding mismatch');
});

it('resolves expected calls by packetId, kind, and stage7Phase and fails closed on missing phase', () => {
  const bindings = derivePacketTemplates([packet('ordinary', false), packet('shortened', true)]);
  validatePacketTemplates(bindings, ['ordinary', 'shortened']);
  for (const kind of kinds) {
    const expectedCalls = [{ stage: 7, kind, templateVersion: 'generic' }];
    expect(resolveExpectedCall(expectedCalls, { stage: 7, kind, packetId: 'ordinary', stage7Phase: 'review' }, bindings).templateVersion).toBe('p7.38');
    expect(resolveExpectedCall(expectedCalls, { stage: 7, kind, packetId: 'ordinary', stage7Phase: 'convert' }, bindings).templateVersion).toBe('p7c.1');
    expect(resolveExpectedCall(expectedCalls, { stage: 7, kind, packetId: 'ordinary' }, bindings)).toEqual({});
    expect(resolveExpectedCall(expectedCalls, { stage: 7, kind, packetId: 'foreign', stage7Phase: 'review' }, bindings)).toEqual({});
  }
  expect(expectedPacketTemplate(bindings, 'unknown', 'initial', 'review')).toBeUndefined();
});

it('verifies phased packet calls, failing closed on swapped review/convert initial versions and keeping location_clarification', () => {
  const bindings = derivePacketTemplates([packet('ordinary', false), packet('shortened', true)]);
  const calls = phases.flatMap((stage7Phase) => ['ordinary', 'shortened'].map((packetId) => ({
    callId: `mc-${stage7Phase}-${packetId}`,
    packetId,
    kind: 'initial',
    stage7Phase,
    templateVersion: expectedPacketTemplate(bindings, packetId, 'initial', stage7Phase)
  })));
  const modelCalls: { callId: string; packetId?: string; kind: string; stage: number; stage7Phase?: string; candidateId?: string; workerId?: string }[] =
    calls.map(({ callId, packetId, kind, stage7Phase }) => ({ callId, packetId, kind, stage: 7, stage7Phase }));
  const debug = new Map(calls.map((call) => [call.callId, { stage7Phase: call.stage7Phase, request: { promptTemplateVersion: call.templateVersion } }]));
  const verify = (observed = calls, models = modelCalls) => verifyPacketCalls({
    bindings,
    packetIds: ['ordinary', 'shortened'],
    calls: observed,
    modelCalls: models,
    readDebug: (id: string) => debug.get(id)
  });
  expect(() => verify()).not.toThrow();

  // New p7.38 review slots must fail closed if an observed call reports p7.36.
  const staleReviewCalls = calls.map((item) => item.stage7Phase === 'review' ? { ...item, templateVersion: 'p7.36' } : item);
  expect(() => verify(staleReviewCalls)).toThrow('packet call evidence');

  // Old pinned p7.36 phased manifests remain verifiable and fail closed against p7.38 calls.
  const oldBindings = structuredClone(bindings);
  for (const entry of oldBindings) {
    for (const kind of kinds) entry.templates.review[kind] = 'p7.36';
  }
  const oldDebug = new Map(staleReviewCalls.map((call) => [call.callId, { stage7Phase: call.stage7Phase, request: { promptTemplateVersion: call.templateVersion } }]));
  expect(() => verifyPacketCalls({
    bindings: oldBindings,
    packetIds: ['ordinary', 'shortened'],
    calls: staleReviewCalls,
    modelCalls,
    readDebug: (id: string) => oldDebug.get(id)
  })).not.toThrow();
  expect(() => verifyPacketCalls({
    bindings: oldBindings,
    packetIds: ['ordinary', 'shortened'],
    calls,
    modelCalls,
    readDebug: (id: string) => debug.get(id)
  })).toThrow('packet call evidence');

  // Swapping review and convert initial template versions must fail closed.
  const swappedVersions = calls.map((item) => ({
    ...item,
    templateVersion: item.templateVersion === 'p7.38' ? 'p7c.1' : 'p7.38'
  }));
  expect(() => verify(swappedVersions)).toThrow('packet call evidence');

  // Swapping stage7Phase on modelCalls or omitting stage7Phase must fail closed.
  const swappedModelPhase = modelCalls.map((row, index) => index === 0 ? { ...row, stage7Phase: 'convert' } : row);
  expect(() => verify(calls, swappedModelPhase)).toThrow('packet call evidence');
  const missingPhase = calls.map(({ stage7Phase: _omitted, ...rest }) => rest);
  expect(() => verify(missingPhase as typeof calls)).toThrow('packet call evidence');

  // Other integrity checks: wrong packet, omission, duplicate ID, extra call.
  const wrongPacket = modelCalls.map((row, index) => index === 0 ? { ...row, packetId: 'shortened' } : row);
  expect(() => verify(calls, wrongPacket)).toThrow('packet call evidence');
  expect(() => verify(calls.slice(1))).toThrow('packet call evidence');
  expect(() => verify([...calls, calls[0]!])).toThrow('packet call evidence');
  expect(() => verify(calls, modelCalls.slice(1))).toThrow('packet call evidence');
  debug.set('mc-extra', { stage7Phase: 'review', request: { promptTemplateVersion: 'p7.38' } });
  expect(() => verify(calls, [...modelCalls, { callId: 'mc-extra', kind: 'initial', stage: 7 } as typeof modelCalls[number]])).toThrow('packet call evidence');

  // Location clarification exception remains intact.
  debug.set('mc-location', { stage7Phase: undefined as unknown as 'review', request: { promptTemplateVersion: 'location-clarification-v1' } });
  expect(() => verify(calls, [...modelCalls, { callId: 'mc-location', kind: 'initial', stage: 7, candidateId: 'candidate', workerId: 'location-candidate' } as typeof modelCalls[number]])).not.toThrow();
});

it('joins repeated initial calls on the same packet by call ID and phase', () => {
  const bindings = derivePacketTemplates([packet('shortened', true)]);
  const calls = [
    { callId: 'mc-1', packetId: 'shortened', kind: 'initial', stage7Phase: 'review', templateVersion: 'p7.38' },
    { callId: 'mc-2', packetId: 'shortened', kind: 'initial', stage7Phase: 'convert', templateVersion: 'p7c.1' }
  ];
  const modelCalls = calls.map(({ callId, packetId, kind, stage7Phase }) => ({ callId, packetId, kind, stage: 7, stage7Phase }));
  const debug = new Map(calls.map((call) => [call.callId, { stage7Phase: call.stage7Phase, request: { promptTemplateVersion: call.templateVersion } }]));
  const verify = (observed = calls) => verifyPacketCalls({
    bindings,
    packetIds: ['shortened'],
    calls: observed,
    modelCalls,
    readDebug: (id: string) => debug.get(id)
  });
  expect(() => verify()).not.toThrow();
  expect(() => verify([calls[0]!, { ...calls[1]!, callId: calls[0]!.callId }])).toThrow('packet call evidence mismatch');
  expect(() => verify([calls[0]!])).toThrow('packet call evidence mismatch');
});

it('preserves the legacy pinned-manifest reader and rejects swaps between legacy slots', () => {
  const ids = ['ordinary', 'shortened'];
  const binding = (packetId: string, version: string) => ({
    packetId,
    templates: Object.fromEntries(kinds.map((kind) => [kind, version]))
  });
  const slots = [
    [binding('ordinary', 'p7.26'), binding('shortened', 'p7.27')],
    [binding('ordinary', 'p7.28'), binding('shortened', 'p7.29')],
    [binding('ordinary', 'p7.32'), binding('shortened', 'p7.33')],
    [binding('ordinary', 'p7.34'), binding('shortened', 'p7.35')]
  ];
  for (const [index, bindings] of slots.entries()) {
    expect(() => validatePacketTemplates(bindings, ids)).not.toThrow();
    const calls = bindings.flatMap(({ packetId, templates }) => kinds.map(kind => ({
      callId: `${packetId}:${kind}`, packetId, kind, templateVersion: templates[kind]
    })));
    const modelCalls = calls.map(({ callId, packetId, kind }) => ({ callId, packetId, kind, stage: 7 }));
    const expected = new Map(calls.map(call => [call.callId, call.templateVersion]));
    const verify = (observed: typeof calls) => verifyPacketCalls({ bindings, packetIds: ids, calls: observed, modelCalls,
      readDebug: (id: string) => ({ request: { promptTemplateVersion: expected.get(id) } }) });
    expect(() => verify(calls)).not.toThrow();
    const other = slots[(index + 1) % slots.length]!;
    const swapped = calls.map(call => ({ ...call, templateVersion: other.find(b => b.packetId === call.packetId)!.templates[call.kind] }));
    expect(() => verify(swapped)).toThrow('packet call evidence mismatch');
    for (const call of calls) {
      const slotCalls = [{ stage: 7, kind: call.kind, templateVersion: 'generic' }];
      expect(resolveExpectedCall(slotCalls, { ...call, stage: 7 }, bindings).templateVersion).toBe(call.templateVersion);
    }
  }
  const retired = [binding('ordinary', 'p7.16'), binding('shortened', 'p7.17')];
  expect(() => validatePacketTemplates(retired, ids)).toThrow('binding mismatch');
  const sixLegacy = [binding('ordinary', 'p7.34-six.1'), binding('shortened', 'p7.35-six.1')];
  expect(() => validatePacketTemplates(sixLegacy, ids, { toolSurface: 'six', traceDependents: 'off' })).not.toThrow();
  const sixWrong = [binding('ordinary', 'p7.32-six.1'), binding('shortened', 'p7.35-six.1')];
  expect(() => validatePacketTemplates(sixWrong, ids, { toolSurface: 'six', traceDependents: 'off' })).toThrow('binding mismatch');
});
