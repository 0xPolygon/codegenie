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
    const pathOk = !expPath || actPath === expPath || text.includes(expPath);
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

const ABSENCE_CHECK_TOOLS = ['search_files', 'find_usages', 'find_symbol_mentions', 'list_files', 'find_definition', 'read_definition'];

/**
 * Normalize a recursive directory glob (e.g. "", "**", "src/", "src/**") to its covered directory
 * prefix (without leading/trailing slashes), or return null if the glob restricts filenames/extensions
 * (e.g. "src/*.ts", "src/**\/*.md") and therefore cannot prove general directory coverage.
 */
function recursiveScopeDirectory(rawGlob) {
  if (rawGlob === undefined || rawGlob === null) return '';
  const trimmed = String(rawGlob).trim().replace(/^\.?\//u, '');
  if (trimmed === '' || trimmed === '**' || trimmed === '**/*' || trimmed === '*') return '';
  const stripped = trimmed.replace(/(?:\/\*\*\/\*|\/\*\*|\/\*|\/)+$/u, '');
  // Reject remaining wildcards, brace/character classes, or filename/extension filters.
  if (/[*?[\]{}]/u.test(stripped)) return null;
  // If the original glob had a trailing single-level wildcard without "**" (e.g. "src/*.ts"),
  // stripped already rejected "*.ts"; also reject "src/*" (single-level only, misses nested files).
  if (/\/\*$/u.test(trimmed) && !/\/\*\*\/\*$/u.test(trimmed)) return null;
  return stripped;
}

function scopeCoversPrefix(argGlob, requiredPrefix) {
  const reqDir = recursiveScopeDirectory(requiredPrefix);
  const argDir = recursiveScopeDirectory(argGlob);
  if (reqDir === null || argDir === null) return false;
  if (argDir === '') return true; // Repo-wide scope covers any required prefix.
  return reqDir === argDir || reqDir.startsWith(`${argDir}/`);
}

function escapeRegexLiteral(str) {
  return str.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
}

/**
 * Check whether an actual search/symbol query covers the required identifier/target without
 * narrowing it to a longer/sibling identifier (e.g. "fooSibling" must NOT satisfy "foo").
 * Permits exact symbol names, literal queries, optional word-boundary / call-paren wrappers,
 * and top-level regex alternations where a branch matches the exact target.
 */
function queryCoversTarget(rec, requiredTarget) {
  const target = String(requiredTarget ?? '').trim();
  if (!target) return false;

  // Symbol-name tools require exact identifier equality (no prefix/substring match).
  if (['find_usages', 'find_symbol_mentions', 'find_definition', 'read_definition'].includes(rec.tool)) {
    const sym = String(rec.args?.name ?? rec.args?.symbolName ?? '').trim();
    return sym === target;
  }

  // Text search tool: evaluate exact literal or admissible regex equivalent (including wider alternation).
  const rawQuery = String(rec.args?.query ?? '').trim();
  if (!rawQuery) return false;
  if (rec.args?.mode === 'literal') {
    return rawQuery === target || rawQuery === `${target}(`;
  }

  const branchMatchesTarget = (branch) => {
    const b = branch.trim();
    if (!b) return false;
    // Strip optional outer non-capturing/capturing group parens around a single branch.
    const unwrapped = b.replace(/^\((?:\?:)?([^()]+)\)$/u, '$1').trim();
    const esc = escapeRegexLiteral(target);
    // Admissible exact or call-site equivalents: target, \btarget\b, target\(, \btarget\s*\(
    const exactForms = new Set([
      target,
      esc,
      `\\b${target}\\b`,
      `\\b${esc}\\b`,
      `${target}\\(`,
      `${esc}\\(`,
      `\\b${target}\\(`,
      `\\b${esc}\\(`,
      `${target}\\s*\\(`,
      `${esc}\\s*\\(`,
      `\\b${target}\\s*\\(`,
      `\\b${esc}\\s*\\(`
    ]);
    return exactForms.has(unwrapped);
  };

  // Strip a single outer grouping wrapper before splitting top-level "|" alternation branches.
  const outer = rawQuery.startsWith('(') && rawQuery.endsWith(')')
    ? rawQuery.slice(1, -1).replace(/^\?:/u, '')
    : rawQuery;
  const branches = outer.split('|');
  return branches.some(branchMatchesTarget);
}

function isExplicitZeroResult(rec, content) {
  if (rec.summary?.deliveryStatus === 'empty') return true;
  if (rec.summary?.lookupStatus === 'not_found' || rec.summary?.lookupStatus === 'file_missing') return true;
  if (/^\s*\[\s*\]\s*(?:\n|$)/u.test(content)) return true;
  return /\b(?:0\s+(?:matches|paths|usages|results)|no\s+matches|no\s+tracked\s+files\s+match|delivered\s+(?:matches|paths):\s*0|delivered\s+0\s+of\s+0)\b/iu.test(content);
}

function matchesAbsenceEvidence(rec, req) {
  if (rec.summary?.status !== 'ok') return false;
  if (!ABSENCE_CHECK_TOOLS.includes(rec.tool)) return false;
  const content = String(rec.visibleContent ?? '');
  if (!content.trim()) return false;
  if (rec.summary?.truncated === true || rec.summary?.degraded === true) return false;
  if (/scanComplete["']?\s*:\s*false|truncated|incomplete/iu.test(content) && !/truncated\s*[:=]\s*false/iu.test(content)) {
    return false;
  }
  const sides = observedSidesForRecord(rec);
  if (req.side && !sides.has(req.side)) return false;

  const zeroResult = isExplicitZeroResult(rec, content);

  if (req.glob) {
    // Path-absence checks require list_files (or search_files) whose glob covers the exact required directory or a wider ancestor.
    if (!['list_files', 'search_files'].includes(rec.tool)) return false;
    const argGlob = rec.tool === 'list_files' ? rec.args?.glob : rec.args?.pathGlob;
    if (argGlob === undefined || !scopeCoversPrefix(argGlob, req.glob)) return false;
    const reqDir = recursiveScopeDirectory(req.glob);
    const argDir = recursiveScopeDirectory(argGlob);
    const isExactScope = argDir === reqDir;
    if (isExactScope) {
      // Exact-target path listing MUST report zero paths / empty delivery.
      if (!zeroResult) return false;
    } else {
      // Wider complete ancestor listing certifies absence only if no listed path falls inside reqDir.
      const hitRe = new RegExp(`["']?${escapeRegexLiteral(reqDir)}(?:/|["'\\s])`, 'u');
      if (!zeroResult && hitRe.test(content)) return false;
    }
  }
  if (req.pathPrefix) {
    const argScope = rec.tool === 'list_files'
      ? rec.args?.glob
      : (rec.args?.pathGlob ?? rec.args?.path ?? '');
    if (!scopeCoversPrefix(argScope, req.pathPrefix)) return false;
  }
  if (req.query) {
    if (rec.tool === 'list_files') return false;
    if (!queryCoversTarget(rec, req.query)) return false;
    const rawQuery = String(rec.args?.query ?? rec.args?.name ?? rec.args?.symbolName ?? '').trim();
    const isWiderAlternation = rec.tool === 'search_files' && rec.args?.mode !== 'literal' && rawQuery.includes('|');
    if (!isWiderAlternation) {
      // Exact-target query MUST produce an empty delivery / zero-result body (a non-empty match disproves absence).
      if (!zeroResult) return false;
    } else if (!zeroResult) {
      // Wider alternation search: certify absence only if zero match lines contain the required target token.
      const matchLines = content.split('\n').filter((ln) => /^\d+:\d+\b/u.test(ln));
      const targetRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegexLiteral(req.query)}(?![A-Za-z0-9_$])`, 'u');
      if (matchLines.some((ln) => targetRe.test(ln))) return false;
    }
  }
  // If neither req.query nor req.glob was specified, still require explicit zero-result / empty delivery.
  if (!req.query && !req.glob && !zeroResult) return false;
  return true;
}

/**
 * Score post-packing evidence strictly against what reached the model via onToolResults + packed messages.
 * @param {object} caseDef
 * @param {Array<{id:string, tool:string, args:object, summary:object, visibleContent:string}>} toolTranscript
 */
export function scorePostPackingEvidence(caseDef, toolTranscript) {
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
    // Empty output alone cannot certify absence: require an ok search/usage/list tool call
    // on the required side, scope, and target query/glob that was NOT truncated/degraded/incomplete.
    const missing = [];
    for (const req of caseDef.expected.evidence) {
      const checked = okRecords.some((rec) => matchesAbsenceEvidence(rec, req));
      if (!checked) missing.push(req);
    }
    return { pass: missing.length === 0, evidenceKind: kind, missing };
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
  const evidence = failedTrial ? { pass: false, evidenceKind: caseDef.evidenceKind, reason: failureReason ?? 'trial_failed' } : scorePostPackingEvidence(caseDef, toolTranscript);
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
      return expectedPairs.length > 0 && expectedPairs.every((pair) => {
        const [p, ln] = pair.split(':');
        return content.includes(pair) || (content.includes(p) && new RegExp(`\\b${ln}\\b`, 'u').test(content));
      });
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
        caseDef.expected.evidence.some((ev) => dr.path.replace(/^\.?\//u, '') === ev.path.replace(/^\.?\//u, '') && dr.side === ev.side)
      );
    }
    if (caseDef.evidenceKind === 'packed_fact') {
      return caseDef.expected.evidence.some((ev) => String(rec.visibleContent ?? '').includes(ev.contains));
    }
    if (caseDef.evidenceKind === 'absence_checked') {
      return caseDef.expected.evidence.some((ev) => matchesAbsenceEvidence(rec, ev));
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
    for (const t of list) {
      for (const [c, n] of Object.entries(t.rawErrorCountsByCode)) rawErrors[c] = (rawErrors[c] ?? 0) + n;
      for (const k of Object.keys(contErrors)) contErrors[k] += t.continuationErrors[k] ?? 0;
      for (const [tool, n] of Object.entries(t.toolChoiceDistribution)) toolDist[tool] = (toolDist[tool] ?? 0) + n;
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
      toolChoiceDistribution: toolDist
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
