import { createPromptBuilder } from '../../dist/skills/prompt-builder.js';
import { DEFAULT_TRACE_DEPENDENTS } from '../../dist/config/schema.js';

const kinds = ['initial', 'tool-continuation', 'repair', 'finalize'];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

// pi-runner passes the originating request's templateVersion to every kind.
// Derive the originating version from the actual packet and product builder.
export function derivePacketTemplates(packets, builder = createPromptBuilder({}, { toolSurface: 'current' })) {
  if (!Array.isArray(packets)) throw new Error('invalid packet template input');
  return packets.map((packet) => {
    if (!packet || typeof packet.id !== 'string' || !packet.id || !Array.isArray(packet.hunks)) throw new Error('invalid packet');
    const template = builder.buildPacketReviewPrompt({ packet, skills: [] }).templateVersion;
    return { packetId: packet.id, templates: Object.fromEntries(kinds.map((kind) => [kind, template])) };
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
  const versions = ['p7.20', 'p7.21', 'p7.22', 'p7.23', 'p7.26', 'p7.27', 'p7.34', 'p7.35'];
  if (toolSurface === 'current') versions.push('p7.28', 'p7.29', 'p7.32', 'p7.33');
  const allowed = versions.flatMap((value) => traces.map((trace) => value + suffix + trace));
  if (!Array.isArray(bindings) || !Array.isArray(packetIds) || !packetIds.length || new Set(packetIds).size !== packetIds.length || bindings.length !== packetIds.length) throw new Error('packet template binding mismatch');
  const ids = new Set();
  for (const binding of bindings) {
    if (!binding || typeof binding.packetId !== 'string' || !packetIds.includes(binding.packetId) || ids.has(binding.packetId) || !binding.templates || Object.keys(binding.templates).length !== kinds.length) throw new Error('packet template binding mismatch');
    ids.add(binding.packetId);
    for (const kind of kinds) {
      const value = binding.templates[kind];
      if (!own(binding.templates, kind) || !allowed.includes(value) || value !== binding.templates.initial) throw new Error('packet template binding mismatch');
    }
  }
}

export function expectedPacketTemplate(bindings, packetId, kind) {
  const item = bindings?.find((entry) => entry.packetId === packetId);
  return item && own(item.templates, kind) ? item.templates[kind] : undefined;
}

export function resolveExpectedCall(expectedCalls, call, packetBindings) {
  const matching = expectedCalls.filter((item) => item.stage === call.stage && item.kind === call.kind && (item.purpose ?? null) === (call.purpose ?? null));
  const packetCall = packetBindings !== undefined && call.stage === 7 && call.purpose !== 'location_clarification';
  const template = packetCall ? expectedPacketTemplate(packetBindings, call.packetId, call.kind) : undefined;
  return matching.length === 1 && (!packetCall || template !== undefined) ? { ...matching[0], ...(packetCall ? { templateVersion: template } : {}) } : {};
}

export function verifyPacketCalls({ bindings, packetIds, calls, modelCalls, readDebug }) {
  validatePacketTemplates(bindings, packetIds);
  if (!Array.isArray(calls) || !Array.isArray(modelCalls)) throw new Error('packet call evidence mismatch');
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
    const expected = call && expectedPacketTemplate(bindings, call.packetId, call.kind);
    if (!call || typeof call.callId !== 'string' || !call.callId || seen.has(call.callId) || typeof expected !== 'string' || expected !== call.templateVersion) throw new Error('packet call evidence mismatch');
    seen.add(call.callId); covered.add(call.packetId);
    const rows = ordinary.filter((row) => row.callId === call.callId);
    if (rows.length !== 1 || rows[0].packetId !== call.packetId || rows[0].kind !== call.kind || readDebug(call.callId)?.request?.promptTemplateVersion !== call.templateVersion) throw new Error('packet call evidence mismatch');
  }
  if (ordinary.length !== calls.length || covered.size !== packetIds.length || packetIds.some((id) => !covered.has(id))) throw new Error('packet call evidence mismatch');
}
