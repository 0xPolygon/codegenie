/**
 * Deterministic answer, post-packing evidence, and 8-metric scorers for Plan 153 (r9).
 * Scores strictly against post-packing LlmToolResultSummary + visible packed tool outputs
 * captured through request.onToolResults and the runner transcript.
 */

const PATH_LINE_RE = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)\b/gu;
const LINE_RANGE_RE = /(?:([A-Za-z0-9_./-]+\.[A-Za-z0-9]+):)?(\d+)\s*[-–]\s*(\d+)\b/u;
const ABSENCE_RE = /\b(?:none|no\s+(?:matches|callers|usages|occurrences|files|results|definition|found)|not\s+found|0\s+(?:matches|callers|usages|files|results))\b/iu;

function normalizePathLine(raw) {
  return raw.trim().replace(/^\.?\//u, '').replace(/\s+/gu, ' ');
}

export function extractPathLinePairs(text) {
  const found = new Set();
  for (const m of String(text ?? '').matchAll(PATH_LINE_RE)) {
    found.add(`${m[1].replace(/^\.?\//u, '')}:${Number(m[2])}`);
  }
  return [...found].sort();
}

export function scoreAnswer(caseDef, answerText) {
  const text = String(answerText ?? '').trim();
  if (!text) return { pass: false, reason: 'empty_answer' };

  if (caseDef.answerFormat === 'path_line_set') {
    const expectedRaw = Array.isArray(caseDef.expected.answer) ? caseDef.expected.answer : [caseDef.expected.answer];
    // Support both "path:line" and "symbol path:line" by extracting path:line pairs cleanly,
    // and additionally checking symbol names if expected entries carry a leading symbol token.
    const expectedPairs = new Set();
    const expectedLabeled = new Set();
    let hasLabels = false;
    for (const item of expectedRaw) {
      const norm = normalizePathLine(String(item));
      const m = norm.match(/^([^\s:]+)\s+([^\s:]+:\d+)$/u);
      if (m) {
        hasLabels = true;
        expectedLabeled.add(`${m[1]} ${m[2]}`);
        expectedPairs.add(m[2]);
      } else {
        expectedPairs.add(norm);
      }
    }
    const actualPairs = new Set(extractPathLinePairs(text));
    const tp = [...actualPairs].filter((x) => expectedPairs.has(x)).length;
    const recall = expectedPairs.size > 0 ? tp / expectedPairs.size : 1;
    const precision = actualPairs.size > 0 ? tp / actualPairs.size : (expectedPairs.size === 0 ? 1 : 0);
    const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;

    let labelsPass = true;
    if (hasLabels) {
      for (const entry of expectedLabeled) {
        const [sym, loc] = entry.split(' ');
        const lineHasBoth = text.split('\n').some((ln) => ln.includes(sym) && ln.includes(loc));
        if (!lineHasBoth) labelsPass = false;
      }
    }
    const pass = tp === expectedPairs.size && actualPairs.size === expectedPairs.size && labelsPass;
    return {
      pass,
      recall,
      precision,
      f1,
      expectedCount: expectedPairs.size,
      actualCount: actualPairs.size,
      missing: [...expectedPairs].filter((x) => !actualPairs.has(x)),
      extra: [...actualPairs].filter((x) => !expectedPairs.has(x)),
      ...(!labelsPass ? { reason: 'missing_symbol_label' } : {})
    };
  }

  if (caseDef.answerFormat === 'path_set') {
    const expectedRaw = Array.isArray(caseDef.expected.answer) ? caseDef.expected.answer : [caseDef.expected.answer];
    const expectedPaths = new Set(expectedRaw.map((p) => String(p).trim().replace(/^\.?\//u, '')));
    const PATH_RE = /\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+)\b/gu;
    const actualPaths = new Set();
    for (const m of text.matchAll(PATH_RE)) actualPaths.add(m[1].replace(/^\.?\//u, ''));
    const tp = [...actualPaths].filter((x) => expectedPaths.has(x)).length;
    const recall = expectedPaths.size > 0 ? tp / expectedPaths.size : 1;
    const precision = actualPaths.size > 0 ? tp / actualPaths.size : (expectedPaths.size === 0 ? 1 : 0);
    const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
    const pass = tp === expectedPaths.size && actualPaths.size === expectedPaths.size;
    return {
      pass,
      recall,
      precision,
      f1,
      expectedCount: expectedPaths.size,
      actualCount: actualPaths.size,
      missing: [...expectedPaths].filter((x) => !actualPaths.has(x)),
      extra: [...actualPaths].filter((x) => !expectedPaths.has(x))
    };
  }

  if (caseDef.answerFormat === 'line_range') {
    const exp = String(caseDef.expected.answer).trim();
    const expMatch = exp.match(LINE_RANGE_RE);
    const actMatch = text.match(LINE_RANGE_RE);
    if (!expMatch || !actMatch) return { pass: false, reason: 'range_not_found' };
    const expPath = expMatch[1]?.replace(/^\.?\//u, '');
    const actPath = actMatch[1]?.replace(/^\.?\//u, '');
    const pathOk = !expPath || actPath === expPath;
    const rangeOk = Number(actMatch[2]) === Number(expMatch[2]) && Number(actMatch[3]) === Number(expMatch[3]);
    return { pass: pathOk && rangeOk, expected: exp, actual: actMatch[0] };
  }

  if (caseDef.answerFormat === 'exact_string') {
    const expected = String(caseDef.expected.answer).trim();
    const pass = text === expected || text.split('\n').some((l) => l.trim() === expected) || (caseDef.expected.allowSubstring === true && text.includes(expected));
    return { pass, expected };
  }

  if (caseDef.answerFormat === 'absence_check') {
    const pairs = extractPathLinePairs(text);
    const hasAbsencePhrase = ABSENCE_RE.test(text);
    const pass = hasAbsencePhrase && pairs.length === 0;
    return { pass, reason: !hasAbsencePhrase ? 'missing_absence_statement' : (pairs.length > 0 ? 'unexpected_path_line_emitted' : undefined) };
  }

  return { pass: false, reason: `unsupported_format:${caseDef.answerFormat}` };
}

/**
 * True when one packed result shows this path:line, as a literal pair, a definition location,
 * or a numbered row under that file's own header.
 */
function deliversPathLine(content, pair) {
  const [path, line] = pair.split(':');
  let currentPath = '';
  return content.split('\n').some((row) => {
    if (extractPathLinePairs(row).includes(pair)) return true;
    const header = /^"?([^"@\s]+)"?@(?:head|base)(?: declaration lines (\d+))?/u.exec(row);
    if (header) {
      currentPath = header[1];
      return currentPath === path && header[2] === line;
    }
    return currentPath === path && /^\d+/u.exec(row)?.[0] === line;
  });
}

function coversRange(deliveredRanges, pathNeeded, sideNeeded, [startNeeded, endNeeded]) {
  const norm = pathNeeded.replace(/^\.?\//u, '');
  const matching = deliveredRanges
    .filter((r) => r && r.path.replace(/^\.?\//u, '') === norm && r.side === sideNeeded && Array.isArray(r.lineRange))
    .map((r) => [Number(r.lineRange[0]), Number(r.lineRange[1])])
    .sort((a, b) => a[0] - b[0]);
  if (matching.length === 0) return false;
  // Merge contiguous/overlapping intervals
  const merged = [];
  for (const [s, e] of matching) {
    if (!merged.length || s > merged[merged.length - 1][1] + 1) merged.push([s, e]);
    else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
  }
  return merged.some(([s, e]) => s <= startNeeded && e >= endNeeded);
}

/**
 * Extract tool side ("head" | "base") actually observed from a post-packing result record.
 */
function observedSidesForRecord(rec) {
  const sides = new Set();
  for (const r of rec.summary?.deliveredRanges ?? []) {
    if (r?.side === 'head' || r?.side === 'base') sides.add(r.side);
  }
  const argSide = rec.args?.source?.kind ?? rec.args?.source;
  if (argSide === 'head' || argSide === 'base') sides.add(argSide);
  const content = String(rec.visibleContent ?? '');
  if (/@head[:\s]|at head\b|used head\b|"sourceUsed"\s*:\s*"head"|source=head\b|\(head\b/u.test(content)) sides.add('head');
  if (/@base[:\s]|at base\b|used base\b|"sourceUsed"\s*:\s*"base"|source=base\b|\(base\b/u.test(content)) sides.add('base');
  // Default revision when source is omitted on head-defaulting tools (not base-only):
  if (sides.size === 0 && ['search_files', 'list_files', 'find_usages', 'find_symbol_mentions', 'read_range', 'read_symbol', 'read_file_outline', 'read_definition', 'find_definition'].includes(rec.tool) && rec.summary?.status === 'ok') {
    if (rec.args?.source === undefined) sides.add('head');
  }
  return sides;
}

function escapeRegexLiteral(str) {
  return str.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
}

/**
 * Check exact whole-query target equality (operator 4751/4754, lead-dev 4752, architect-2 4755).
 * No grouped alternation splitting or substring inference: only exact identifier/literal or
 * supported whole-query boundary/call wrappers around the exact target.
 */
function exactTargetMatches(rec, requiredTarget) {
  const target = typeof requiredTarget === 'string' ? requiredTarget : '';
  if (!target) return false;

  if (['find_usages', 'find_symbol_mentions'].includes(rec.tool)) {
    const sym = rec.args?.name ?? rec.args?.symbolName;
    return typeof sym === 'string' && sym === target;
  }

  if (rec.tool !== 'search_files') return false;
  const rawQuery = rec.args?.query;
  if (typeof rawQuery !== 'string' || !rawQuery) return false;
  if (rec.args?.mode === 'literal') {
    return rawQuery === target;
  }
  const esc = escapeRegexLiteral(target);
  const exactWholeQueryForms = new Set([
    target,
    esc,
    `\\b${target}\\b`,
    `\\b${esc}\\b`
  ]);
  return exactWholeQueryForms.has(rawQuery);
}

function isExplicitZeroResult(rec, content) {
  if (rec.summary?.deliveryStatus === 'empty') return true;
  if (rec.summary?.lookupStatus === 'not_found' || rec.summary?.lookupStatus === 'file_missing') return true;
  if (/^\s*\[\s*\]\s*(?:\n|$)/u.test(content)) return true;
  return /\b(?:0\s+(?:matches|paths|usages|results)|no\s+matches|no\s+tracked\s+files\s+match|delivered\s+(?:matches|paths):\s*0|delivered\s+0\s+of\s+0)\b/iu.test(content);
}

/**
 * Explicit allowlist absence-evidence checker (operator 4751/4754, lead-dev 4752, architect 4753, architect-2 4755).
 * No glob or alternation inference: requires an exact allowed tool for the active surface, an exact allowed
 * scope from the YAML allowlist, no continuation-only cursor, exact target semantics, find_usages scope
 * absent or "all", and a complete, untruncated, genuinely empty/non-present result.
 */
function matchesAbsenceEvidence(rec, req, surface) {
  if (rec.summary?.status !== 'ok') return false;
  // Continuation-only pages cannot certify full absence (architect-2 4755).
  if (rec.args?.cursor !== undefined && String(rec.args.cursor).trim() !== '') return false;

  const baseSurface = surface === 'current_lenient_read_change' ? 'current' : surface;
  const allowedTools = req.admissibleTools?.[baseSurface] ?? req.admissibleTools?.current ?? [];
  if (!allowedTools.includes(rec.tool)) return false;

  const content = String(rec.visibleContent ?? '');
  if (!content.trim()) return false;
  if (rec.summary?.truncated === true || rec.summary?.degraded === true) return false;
  if (/scanComplete["']?\s*[:=]\s*false/iu.test(content)) return false;
  if (/truncated|incomplete/iu.test(content) && !/truncated\s*[:=]\s*false/iu.test(content)) {
    return false;
  }

  const sides = observedSidesForRecord(rec);
  if (req.side && !sides.has(req.side)) return false;

  // Explicit scope allowlist check using raw untrimmed arguments (no inferred glob coverage, no silent whitespace trim; architect-2 4759).
  const rawScopeArg = rec.tool === 'list_files' ? rec.args?.glob : rec.args?.pathGlob;
  const actualScope = rawScopeArg === undefined ? '' : (typeof rawScopeArg === 'string' ? rawScopeArg : null);
  if (actualScope === null || !Array.isArray(req.admissibleScopes) || !req.admissibleScopes.includes(actualScope)) {
    return false;
  }

  // On find_usages, scope must be absent or "all" (reject "tests"-only caller lookups; architect-2 4755).
  if (rec.tool === 'find_usages' && req.requireUsageScopeAll !== false) {
    if (rec.args?.scope !== undefined && rec.args.scope !== 'all') return false;
  }

  // Complete empty delivery is required for every absence_checked case (operator 4756, architect-2 4758).
  if (!isExplicitZeroResult(rec, content)) return false;

  if (req.target && !exactTargetMatches(rec, req.target)) return false;

  return true;
}

/**
 * Score post-packing evidence strictly against what reached the model via onToolResults + packed messages.
 * @param {object} caseDef
 * @param {Array<{id:string, tool:string, args:object, summary:object, visibleContent:string}>} toolTranscript
 * @param {string} [surface='current']
 */
export function scorePostPackingEvidence(caseDef, toolTranscript, surface = 'current') {
  const kind = caseDef.evidenceKind;
  const okRecords = toolTranscript.filter((r) => r.summary?.status === 'ok');

  if (kind === 'full_source') {
    // Collect ONLY post-packing deliveredRanges from ok tool results (excerpts do NOT populate deliveredRanges),
    // plus any bound openingWitness for reread-twin tasks.
    const allDelivered = [];
    if (caseDef.openingWitness) {
      allDelivered.push({
        path: caseDef.openingWitness.path,
        side: caseDef.openingWitness.side,
        lineRange: caseDef.openingWitness.lines
      });
    }
    for (const rec of okRecords) {
      for (const r of rec.summary?.deliveredRanges ?? []) {
        allDelivered.push(r);
      }
    }
    const missing = [];
    for (const req of caseDef.expected.evidence) {
      if (!coversRange(allDelivered, req.path, req.side, req.lines)) {
        missing.push(req);
      }
    }
    return {
      pass: missing.length === 0,
      evidenceKind: kind,
      deliveredRangeCount: allDelivered.length,
      missing
    };
  }

  if (kind === 'packed_fact') {
    const missing = [];
    for (const req of caseDef.expected.evidence) {
      const matched = okRecords.some((rec) => {
        const content = String(rec.visibleContent ?? '');
        if (!content.includes(req.contains)) return false;
        if (req.side) {
          const sides = observedSidesForRecord(rec);
          if (!sides.has(req.side)) return false;
        }
        return true;
      });
      if (!matched) missing.push(req);
    }
    return { pass: missing.length === 0, evidenceKind: kind, missing };
  }

  if (kind === 'absence_checked') {
    const missing = [];
    const creditedTools = new Set();
    for (const req of caseDef.expected.evidence) {
      const matchedRec = okRecords.find((rec) => matchesAbsenceEvidence(rec, req, surface));
      if (!matchedRec) missing.push(req);
      else creditedTools.add(matchedRec.tool);
    }
    return { pass: missing.length === 0, evidenceKind: kind, creditedTools: [...creditedTools], missing };
  }

  if (kind === 'rejected_control') {
    const refusals = toolTranscript.filter((r) => r.summary?.status === 'error' || r.summary?.status === 'rejected');
    const missing = [];
    for (const req of caseDef.expected.evidence) {
      const hit = refusals.some((rec) => {
        const codeOk = !req.errorCode || rec.summary?.errorCode === req.errorCode;
        const text = `${rec.summary?.preview ?? ''} ${rec.summary?.rejectionReason ?? ''} ${rec.visibleContent ?? ''}`;
        const msgOk = !req.messageContains || text.toLowerCase().includes(req.messageContains.toLowerCase());
        return codeOk && msgOk;
      });
      if (!hit) missing.push(req);
    }
    return { pass: missing.length === 0, evidenceKind: kind, refusalCount: refusals.length, missing };
  }

  return { pass: false, evidenceKind: kind, reason: 'unknown_evidence_kind' };
}

/**
 * Classify continuation error taxonomy (lead-dev 4622):
 * absent_cursor | transcribed_cursor | changed_selector
 */
export function classifyContinuationErrors(toolTranscript) {
  const counts = { absent_cursor: 0, transcribed_cursor: 0, changed_selector: 0 };
  const emittedCursors = new Set();
  for (const rec of toolTranscript) {
    // Capture cursors emitted in visible packed output
    const content = String(rec.visibleContent ?? '');
    for (const m of content.matchAll(/\bcursor[=:\s"']+([A-Za-z0-9._~+/=-]{8,})/gu)) {
      emittedCursors.add(m[1]);
    }
    const isErr = rec.summary?.status === 'error' || rec.summary?.status === 'rejected';
    if (!isErr) continue;
    const msg = `${rec.summary?.preview ?? ''} ${rec.summary?.rejectionReason ?? ''} ${content}`.toLowerCase();
    const sentCursor = rec.args?.cursor;
    if (typeof sentCursor === 'string' && sentCursor.length > 0) {
      if (msg.includes('malformed') || (emittedCursors.size > 0 && !emittedCursors.has(sentCursor))) {
        counts.transcribed_cursor += 1;
      } else if (msg.includes('selector') || msg.includes('query') || msg.includes('binding') || msg.includes('same arguments') || msg.includes('mismatch') || msg.includes('revision') || msg.includes('does not match')) {
        counts.changed_selector += 1;
      } else if (msg.includes('cursor')) {
        counts.transcribed_cursor += 1;
      }
    } else if (emittedCursors.size > 0 && (msg.includes('cursor') || msg.includes('page'))) {
      counts.absent_cursor += 1;
    }
  }
  return counts;
}

/**
 * Default predeclared acceptable first-step tools per family & surface (Plan 153 r9 metric 8).
 * Case YAML may override via `acceptableFirstTools: { current: [...], six: [...] }`.
 */
export function defaultAcceptableFirstTools(family, surface) {
  const map = {
    literal_search: {
      current: ['search_files', 'list_files', 'read_range'],
      six: ['search_files', 'list_files', 'read_range']
    },
    caller_lookup: {
      current: ['search_files', 'find_definition', 'read_symbol', 'read_range', 'list_files'],
      six: ['find_usages', 'search_files', 'read_definition', 'read_range', 'list_files']
    },
    multi_name_discovery: {
      current: ['search_files', 'read_range', 'read_file_outline'],
      six: ['search_files', 'find_usages', 'read_range']
    },
    bounded_range: {
      current: ['read_range', 'read_symbol', 'read_file_outline', 'list_files'],
      six: ['read_range', 'read_definition', 'list_files']
    },
    enclosing_symbol: {
      current: ['read_symbol', 'find_definition', 'read_file_outline', 'read_range', 'search_files'],
      six: ['read_definition', 'read_range', 'search_files']
    },
    paged_continuation: {
      current: ['search_files', 'read_change', 'read_diff_blocks', 'read_range', 'list_files'],
      six: ['search_files', 'read_change', 'read_range', 'list_files']
    },
    clipped_diff: {
      current: ['read_change', 'read_diff_blocks', 'read_range'],
      six: ['read_change', 'read_range']
    },
    path_discovery: {
      current: ['list_files', 'search_files'],
      six: ['list_files', 'search_files']
    }
  };
  const baseSurface = surface === 'current_lenient_read_change' ? 'current' : surface;
  return map[family]?.[baseSurface] ?? map[family]?.current ?? [];
}

/**
 * Score all 8 Plan 153 r9 metrics on a single trial.
 */
export function scoreTrial({ caseDef, surface, answerText, toolTranscript, rounds, tokens, failedTrial = false, failureReason = null }) {
  const answer = failedTrial ? { pass: false, reason: failureReason ?? 'trial_failed' } : scoreAnswer(caseDef, answerText);
  const evidence = failedTrial ? { pass: false, evidenceKind: caseDef.evidenceKind, reason: failureReason ?? 'trial_failed' } : scorePostPackingEvidence(caseDef, toolTranscript, surface);
  const pass = Boolean(!failedTrial && answer.pass && evidence.pass);

  // Metric 3: first-call validity (no schema/invalid-args error on round 1)
  const firstCall = toolTranscript[0];
  const firstCallValid = firstCall ? (firstCall.summary?.status === 'ok' || (caseDef.evidenceKind === 'rejected_control' && firstCall.summary?.status === 'error')) : true;

  // Metric 4: trial-level invalid-args / schema error rate + raw error counts by code + continuation taxonomy
  const rawErrorCountsByCode = {};
  let hadInvalidArgsError = false;
  for (const rec of toolTranscript) {
    if (rec.summary?.status === 'error' || rec.summary?.status === 'rejected') {
      const code = rec.summary?.errorCode ?? 'tool_error';
      rawErrorCountsByCode[code] = (rawErrorCountsByCode[code] ?? 0) + 1;
      if (caseDef.evidenceKind !== 'rejected_control' && ['invalid_args', 'invalid_search_regex', 'schema_invalid', 'tool_error'].includes(code)) {
        hadInvalidArgsError = true;
      }
    }
  }
  const continuationErrors = classifyContinuationErrors(toolTranscript);

  // Metric 5 & 6: empty/misleading results and retries
  let emptyOrMisleadingCount = 0;
  let retryCount = 0;
  const seenCalls = new Set();
  for (let i = 0; i < toolTranscript.length; i += 1) {
    const rec = toolTranscript[i];
    const txt = String(rec.visibleContent ?? '');
    if (rec.summary?.status === 'ok' && (rec.summary?.truncated || rec.summary?.resultChars === 0 || /\b0\s+matches?\b|no matches/iu.test(txt))) {
      emptyOrMisleadingCount += 1;
    }
    const key = `${rec.tool}:${JSON.stringify(rec.args ?? {})}`;
    if (seenCalls.has(key)) retryCount += 1;
    else if (i > 0 && (toolTranscript[i - 1].summary?.status !== 'ok') && toolTranscript[i - 1].tool === rec.tool) {
      retryCount += 1;
    }
    seenCalls.add(key);
  }

  // Metric 7: single-invocation multi-hit delivery + tool choice distribution
  const toolChoiceDistribution = {};
  for (const rec of toolTranscript) {
    toolChoiceDistribution[rec.tool] = (toolChoiceDistribution[rec.tool] ?? 0) + 1;
  }
  let singleInvocationMultiHit = null;
  if (caseDef.family === 'multi_name_discovery' && Array.isArray(caseDef.expected.answer)) {
    const expectedPairs = extractPathLinePairs(caseDef.expected.answer.join('\n'));
    singleInvocationMultiHit = toolTranscript.some((rec) => {
      if (rec.summary?.status !== 'ok') return false;
      const content = String(rec.visibleContent ?? '');
      // Check if one tool invocation delivered all target lines/matches
      return expectedPairs.length > 0 && expectedPairs.every((pair) => deliversPathLine(content, pair));
    });
  }

  // Metric 8: wrong-tool choice rate (r9: primary = off-route first tool / tool-issuing trials,
  // no-tool trials separate, companion = off-route calls / total calls & any-off-route trials / all trials).
  // Valid alternate routes that advance toward or satisfy pinned evidence are exempt; wrong args to a suitable tool stay in metric 4.
  const allowedTools = new Set(
    caseDef.acceptableFirstTools?.[surface] ??
    caseDef.acceptableFirstTools?.default ??
    defaultAcceptableFirstTools(caseDef.family, surface)
  );
  const issuedTool = toolTranscript.length > 0;
  const noToolTrial = !issuedTool;

  const callAdvancesEvidence = (rec) => {
    if (rec.summary?.status !== 'ok') return false;
    if (caseDef.evidenceKind === 'full_source') {
      return (rec.summary?.deliveredRanges ?? []).some((dr) =>
        caseDef.expected.evidence.some((ev) => dr.path.replace(/^\.?\//u, '') === ev.path.replace(/^\.?\//u, '') && dr.side === ev.side
          && Array.isArray(dr.lineRange) && dr.lineRange[0] <= ev.lines[1] && dr.lineRange[1] >= ev.lines[0])
      );
    }
    if (caseDef.evidenceKind === 'packed_fact') {
      return caseDef.expected.evidence.some((ev) => String(rec.visibleContent ?? '').includes(ev.contains));
    }
    if (caseDef.evidenceKind === 'absence_checked') {
      return caseDef.expected.evidence.some((ev) => matchesAbsenceEvidence(rec, ev, surface));
    }
    return false;
  };

  let offRouteFirstTool = false;
  if (issuedTool) {
    const fc = toolTranscript[0];
    // Wrong arguments to a suitable tool stay in metric 4 (not wrong-tool); valid evidence-advancing alternate is exempt.
    offRouteFirstTool = !allowedTools.has(fc.tool) && !callAdvancesEvidence(fc);
  }
  let offRouteCallCount = 0;
  for (const rec of toolTranscript) {
    if (!allowedTools.has(rec.tool) && !callAdvancesEvidence(rec)) {
      offRouteCallCount += 1;
    }
  }
  const hadAnyOffRouteCall = offRouteCallCount > 0;

  return {
    caseId: caseDef.id,
    family: caseDef.family,
    surface,
    pass,
    failedTrial,
    failureReason,
    answer,
    evidence,
    firstCallValid,
    hadInvalidArgsError,
    rawErrorCountsByCode,
    continuationErrors,
    emptyOrMisleadingCount,
    retryCount,
    rounds: Number(rounds ?? 0),
    tokens: tokens ?? null,
    singleInvocationMultiHit,
    toolChoiceDistribution,
    wrongTool: {
      issuedTool,
      noToolTrial,
      offRouteFirstTool,
      offRouteCallCount,
      totalToolCalls: toolTranscript.length,
      hadAnyOffRouteCall
    }
  };
}

/**
 * Pool metrics per model × family × surface and compute Plan 154 paired comparison (r9).
 */
export function aggregateResults(trials) {
  const groups = new Map();
  for (const t of trials) {
    const key = `${t.model}|${t.family}|${t.surface}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const summary = {};
  for (const [key, rawList] of groups.entries()) {
    const inconclusiveTrials = rawList.filter((t) => t.inconclusive === true).length;
    const list = rawList.filter((t) => t.inconclusive !== true);
    const totalTrials = list.length;
    const passed = list.filter((t) => t.pass).length;
    const firstValid = list.filter((t) => t.firstCallValid).length;
    const errTrials = list.filter((t) => t.hadInvalidArgsError).length;
    const toolIssuingTrials = list.filter((t) => t.wrongTool.issuedTool).length;
    const noToolTrials = list.filter((t) => t.wrongTool.noToolTrial).length;
    const offRouteFirst = list.filter((t) => t.wrongTool.offRouteFirstTool).length;
    const totalToolCalls = list.reduce((s, t) => s + t.wrongTool.totalToolCalls, 0);
    const offRouteCalls = list.reduce((s, t) => s + t.wrongTool.offRouteCallCount, 0);
    const anyOffRouteTrials = list.filter((t) => t.wrongTool.hadAnyOffRouteCall).length;
    const rawErrors = {};
    const contErrors = { absent_cursor: 0, transcribed_cursor: 0, changed_selector: 0 };
    const toolDist = {};
    const evidenceCreditByRoute = {};
    const answerPassEvidenceFailByCase = {};
    for (const t of list) {
      for (const [c, n] of Object.entries(t.rawErrorCountsByCode)) rawErrors[c] = (rawErrors[c] ?? 0) + n;
      for (const k of Object.keys(contErrors)) contErrors[k] += t.continuationErrors[k] ?? 0;
      for (const [tool, n] of Object.entries(t.toolChoiceDistribution)) toolDist[tool] = (toolDist[tool] ?? 0) + n;
      if (t.evidence?.evidenceKind === 'absence_checked') {
        const creditedSet = new Set(t.evidence?.pass && Array.isArray(t.evidence?.creditedTools) ? t.evidence.creditedTools : []);
        const issuedTools = new Set(Object.keys(t.toolChoiceDistribution ?? {}));
        for (const tool of new Set([...issuedTools, ...creditedSet])) {
          evidenceCreditByRoute[tool] ??= { credited: 0, attemptedTrials: 0, creditRate: 0 };
          if (issuedTools.has(tool)) evidenceCreditByRoute[tool].attemptedTrials += 1;
          if (creditedSet.has(tool)) evidenceCreditByRoute[tool].credited += 1;
        }
      }
      if (t.answer?.pass && !t.evidence?.pass) {
        answerPassEvidenceFailByCase[t.caseId] = (answerPassEvidenceFailByCase[t.caseId] ?? 0) + 1;
      }
    }
    for (const slot of Object.values(evidenceCreditByRoute)) {
      slot.creditRate = slot.attemptedTrials > 0 ? slot.credited / slot.attemptedTrials : 0;
    }
    const multiHitTrials = list.filter((t) => t.singleInvocationMultiHit !== null);
    summary[key] = {
      totalTrials,
      inconclusiveTrials,
      passed,
      passRate: totalTrials > 0 ? passed / totalTrials : 0,
      firstCallValidRate: totalTrials > 0 ? firstValid / totalTrials : 0,
      trialInvalidArgsRate: totalTrials > 0 ? errTrials / totalTrials : 0,
      trialInvalidArgsCount: errTrials,
      rawErrorCountsByCode: rawErrors,
      continuationErrors: contErrors,
      meanRoundsAll: totalTrials > 0 ? list.reduce((s, t) => s + t.rounds, 0) / totalTrials : 0,
      wrongTool: {
        offRouteFirstToolCount: offRouteFirst,
        toolIssuingTrials,
        offRouteFirstToolRate: toolIssuingTrials > 0 ? offRouteFirst / toolIssuingTrials : 0,
        noToolTrials,
        offRouteCalls,
        totalToolCalls,
        offRouteCallRate: totalToolCalls > 0 ? offRouteCalls / totalToolCalls : 0,
        anyOffRouteTrials,
        anyOffRouteTrialRate: totalTrials > 0 ? anyOffRouteTrials / totalTrials : 0
      },
      ...(multiHitTrials.length > 0 ? {
        singleInvocationMultiHitCount: multiHitTrials.filter((t) => t.singleInvocationMultiHit).length,
        singleInvocationMultiHitDenom: multiHitTrials.length
      } : {}),
      toolChoiceDistribution: toolDist,
      evidenceCreditByRoute,
      answerPassEvidenceFailByCase
    };
  }
  return summary;
}

/**
 * Paired-success rounds comparison strictly on the actual (caseId, draw) intersection (architect-2 4614).
 * Zero paired overlap => inconclusive.
 */
export function comparePairedSuccessRounds(trialsA, trialsB) {
  const byKeyA = new Map(trialsA.filter((t) => t.pass && t.inconclusive !== true).map((t) => [`${t.caseId}#${t.draw}`, t]));
  const paired = [];
  for (const tb of trialsB) {
    if (!tb.pass || tb.inconclusive === true) continue;
    const ta = byKeyA.get(`${tb.caseId}#${tb.draw}`);
    if (ta) paired.push({ key: `${tb.caseId}#${tb.draw}`, roundsA: ta.rounds, roundsB: tb.rounds });
  }
  if (paired.length === 0) {
    return { pairedOverlap: 0, inconclusive: true, meanRoundsA: null, meanRoundsB: null };
  }
  return {
    pairedOverlap: paired.length,
    inconclusive: false,
    meanRoundsA: paired.reduce((s, x) => s + x.roundsA, 0) / paired.length,
    meanRoundsB: paired.reduce((s, x) => s + x.roundsB, 0) / paired.length
  };
}
