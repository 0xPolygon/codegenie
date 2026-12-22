import { createPromptBuilder } from '../../dist/skills/prompt-builder.js';
import { DEFAULT_TRACE_DEPENDENTS } from '../../dist/config/schema.js';

const kinds = ['initial', 'tool-continuation', 'repair', 'finalize'];
const phases = ['review', 'convert'];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isPhasedTemplates = (templates) => isPlainObject(templates) && phases.every((phase) => own(templates, phase) && isPlainObject(templates[phase]));

// pi-runner passes the originating request's templateVersion to every kind.
// Derive the review and convert versions from the actual packet and product builder.
export function derivePacketTemplates(packets, builder = createPromptBuilder({}, { toolSurface: 'current' })) {
  if (!Array.isArray(packets)) throw new Error('invalid packet template input');
  return packets.map((packet) => {
    if (!packet || typeof packet.id !== 'string' || !packet.id || !Array.isArray(packet.hunks)) throw new Error('invalid packet');
    const reviewTemplate = builder.buildPacketReviewTextPrompt({ packet }).templateVersion;
    const convertTemplate = builder.buildPacketConvertPrompt({ packet, reviewText: '' }).templateVersion;
    return {
      packetId: packet.id,
      templates: {
        review: Object.fromEntries(kinds.map((kind) => [kind, reviewTemplate])),
        convert: Object.fromEntries(kinds.map((kind) => [kind, convertTemplate]))
      }
    };
  }).sort((a, b) => a.packetId < b.packetId ? -1 : a.packetId > b.packetId ? 1 : 0);
}

export function derivePacketTemplatesForConfig(packets, config) {
  const toolSurface = config?.review?.toolSurface ?? 'current';
  if (!['current', 'six'].includes(toolSurface)) throw new Error('invalid packet template configuration');
  const traceDependents = config?.review?.traceDependents ?? DEFAULT_TRACE_DEPENDENTS;
  if (!['off', 'leads'].includes(traceDependents)) throw new Error('invalid packet template configuration');
  return derivePacketTemplates(packets, createPromptBuilder({}, { toolSurface, traceDependents }));
}

export function validatePacketTemplates(bindings, packetIds, { toolSurface = 'current', traceDependents } = {}) {
  if (!['current', 'six'].includes(toolSurface)) throw new Error('packet template binding mismatch');
  const suffix = toolSurface === 'six' ? '-six.1' : '';
  if (traceDependents !== undefined && !['off', 'leads'].includes(traceDependents)) throw new Error('packet template binding mismatch');
  const traces = traceDependents === 'off' ? [''] : ['', '-dep.1'];
  const legacyVersions = ['p7.20', 'p7.21', 'p7.22', 'p7.23', 'p7.26', 'p7.27', 'p7.34', 'p7.35'];
  if (toolSurface === 'current') legacyVersions.push('p7.28', 'p7.29', 'p7.32', 'p7.33');
  const legacyAllowed = legacyVersions.flatMap((value) => traces.map((trace) => value + suffix + trace));
  const phasedAllowed = { review: ['p7.36', 'p7.37'], convert: ['p7c.1'] };
  if (toolSurface === 'current') phasedAllowed.review.push('p7.38');
  if (!Array.isArray(bindings) || !Array.isArray(packetIds) || !packetIds.length || new Set(packetIds).size !== packetIds.length || bindings.length !== packetIds.length) throw new Error('packet template binding mismatch');
  const ids = new Set();
  let mode;
  let phasedReviewVersion;
  for (const binding of bindings) {
    if (!binding || typeof binding.packetId !== 'string' || !packetIds.includes(binding.packetId) || ids.has(binding.packetId) || !isPlainObject(binding.templates)) throw new Error('packet template binding mismatch');
    ids.add(binding.packetId);
    const phased = isPhasedTemplates(binding.templates);
    if (mode === undefined) mode = phased ? 'phased' : 'legacy';
    else if (mode !== (phased ? 'phased' : 'legacy')) throw new Error('packet template binding mismatch');
    if (phased) {
      if (Object.keys(binding.templates).length !== phases.length) throw new Error('packet template binding mismatch');
      for (const phase of phases) {
        const phaseTemplates = binding.templates[phase];
        if (!isPlainObject(phaseTemplates) || Object.keys(phaseTemplates).length !== kinds.length) throw new Error('packet template binding mismatch');
        for (const kind of kinds) {
          const value = phaseTemplates[kind];
          if (!own(phaseTemplates, kind) || !phasedAllowed[phase].includes(value) || value !== phaseTemplates.initial) throw new Error('packet template binding mismatch');
        }
      }
      if (phasedReviewVersion === undefined) phasedReviewVersion = binding.templates.review.initial;
      else if (phasedReviewVersion !== binding.templates.review.initial) throw new Error('packet template binding mismatch');
    } else {
      if (Object.keys(binding.templates).length !== kinds.length) throw new Error('packet template binding mismatch');
      for (const kind of kinds) {
        const value = binding.templates[kind];
        if (!own(binding.templates, kind) || !legacyAllowed.includes(value) || value !== binding.templates.initial) throw new Error('packet template binding mismatch');
      }
    }
  }
}

export function expectedPacketTemplate(bindings, packetId, kind, stage7Phase) {
  const item = bindings?.find((entry) => entry.packetId === packetId);
  if (!item || !isPlainObject(item.templates)) return undefined;
  if (isPhasedTemplates(item.templates)) {
    if (!phases.includes(stage7Phase)) return undefined;
    const phaseTemplates = item.templates[stage7Phase];
    return own(phaseTemplates, kind) ? phaseTemplates[kind] : undefined;
  }
  if (stage7Phase !== undefined) return undefined;
  return own(item.templates, kind) ? item.templates[kind] : undefined;
}

export function resolveExpectedCall(expectedCalls, call, packetBindings) {
  const matching = expectedCalls.filter((item) =>
    item.stage === call.stage &&
    item.kind === call.kind &&
    (item.purpose ?? null) === (call.purpose ?? null) &&
    (item.stage7Phase === undefined || item.stage7Phase === call.stage7Phase)
  );
  const packetCall = packetBindings !== undefined && call.stage === 7 && call.purpose !== 'location_clarification';
  const template = packetCall ? expectedPacketTemplate(packetBindings, call.packetId, call.kind, call.stage7Phase) : undefined;
  return matching.length === 1 && (!packetCall || template !== undefined) ? { ...matching[0], ...(packetCall ? { templateVersion: template } : {}) } : {};
}

export function verifyPacketCalls({ bindings, packetIds, calls, modelCalls, readDebug }) {
  validatePacketTemplates(bindings, packetIds);
  if (!Array.isArray(calls) || !Array.isArray(modelCalls)) throw new Error('packet call evidence mismatch');
  const phased = isPhasedTemplates(bindings[0]?.templates);
  const ordinary = modelCalls.filter((row) => {
    if (row.stage !== 7) return false;
    if (typeof row.callId !== 'string' || !row.callId) throw new Error('packet call evidence mismatch');
    const debug = readDebug(row.callId);
    if (debug?.request?.promptTemplateVersion === 'location-clarification-v1') {
      if (row.packetId !== undefined || typeof row.candidateId !== 'string' || !row.candidateId || row.workerId !== `location-${row.candidateId}`) throw new Error('packet call evidence mismatch');
      return false;
    }
    if (typeof row.packetId !== 'string' || !row.packetId) throw new Error('packet call evidence mismatch');
    return true;
  });
  const seen = new Set(), covered = new Set();
  for (const call of calls) {
    const expected = call && expectedPacketTemplate(bindings, call.packetId, call.kind, call.stage7Phase);
    if (!call || typeof call.callId !== 'string' || !call.callId || seen.has(call.callId) || typeof expected !== 'string' || expected !== call.templateVersion) throw new Error('packet call evidence mismatch');
    if (phased && !phases.includes(call.stage7Phase)) throw new Error('packet call evidence mismatch');
    seen.add(call.callId); covered.add(call.packetId);
    const rows = ordinary.filter((row) => row.callId === call.callId);
    const debug = readDebug(call.callId);
    if (rows.length !== 1 || rows[0].packetId !== call.packetId || rows[0].kind !== call.kind || debug?.request?.promptTemplateVersion !== call.templateVersion) throw new Error('packet call evidence mismatch');
    if (phased && (rows[0].stage7Phase !== call.stage7Phase || debug?.stage7Phase !== call.stage7Phase)) throw new Error('packet call evidence mismatch');
  }
  if (ordinary.length !== calls.length || covered.size !== packetIds.length || packetIds.some((id) => !covered.has(id))) throw new Error('packet call evidence mismatch');
}
