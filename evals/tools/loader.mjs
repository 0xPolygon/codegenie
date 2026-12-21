import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const TOOL_EVAL_FAMILIES = [
  'literal_search',
  'caller_lookup',
  'multi_name_discovery',
  'bounded_range',
  'enclosing_symbol',
  'paged_continuation',
  'clipped_diff',
  'path_discovery'
];

export const ANSWER_FORMATS = ['path_line_set', 'path_set', 'line_range', 'exact_string', 'absence_check'];
export const EVIDENCE_KINDS = ['full_source', 'packed_fact', 'absence_checked', 'rejected_control'];
export const CASE_SOURCES = ['hand_written', 'trace_mined', 'control'];

const SHA_RE = /^[0-9a-f]{40}$/u;
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');
export const DEFAULT_CASES_DIR = path.join(HERE, 'cases');

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function collectYamlFiles(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  const visit = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && /\.(?:yml|yaml)$/u.test(entry.name)) files.push(full);
    }
  };
  visit(dir);
  return files;
}

export function resolveRepoCheckout(repoKey, repoMap = {}) {
  if (repoMap[repoKey]) return path.resolve(repoMap[repoKey]);
  if (repoKey === 'codegenie') return REPO_ROOT;
  if (path.isAbsolute(repoKey)) return repoKey;
  const cached = path.join(process.env.HOME ?? '', '.cache', 'codegenie', 'public-evals', repoKey);
  if (existsSync(cached)) return cached;
  throw new Error(`Cannot resolve pinned repo checkout for "${repoKey}". Pass --repo-map ${repoKey}=<path>.`);
}

export function verifyPinnedRevisions(repoPath, { base, head, requireCleanHead = false }) {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new Error(`Pinned repo checkout does not exist: ${repoPath}`);
  }
  const verifyCommit = (sha, label) => {
    if (!SHA_RE.test(sha)) throw new Error(`Invalid 40-hex ${label} SHA: ${sha}`);
    let out;
    try {
      out = execFileSync('git', ['-C', repoPath, 'cat-file', '-t', sha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch (err) {
      throw new Error(`Pinned ${label} commit ${sha} not present in ${repoPath}: ${err.message}`);
    }
    if (out !== 'commit') throw new Error(`Pinned ${label} ${sha} in ${repoPath} is ${out}, not commit`);
  };
  verifyCommit(head, 'head');
  if (base) verifyCommit(base, 'base');
  if (requireCleanHead) {
    const actualHead = execFileSync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (actualHead !== head) throw new Error(`Checkout ${repoPath} HEAD is ${actualHead}, expected ${head}`);
    const status = execFileSync('git', ['-C', repoPath, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    if (status) throw new Error(`Checkout ${repoPath} is dirty:\n${status}`);
  }
}

function validateEvidenceEntry(entry, evidenceKind, caseId) {
  if (!entry || typeof entry !== 'object') throw new Error(`Case ${caseId}: invalid expected.evidence entry`);
  if (evidenceKind === 'full_source') {
    if (typeof entry.path !== 'string' || !entry.path) throw new Error(`Case ${caseId}: full_source evidence requires path`);
    if (entry.side !== 'head' && entry.side !== 'base') throw new Error(`Case ${caseId}: full_source evidence requires side head|base`);
    if (!Array.isArray(entry.lines) || entry.lines.length !== 2 || !Number.isInteger(entry.lines[0]) || !Number.isInteger(entry.lines[1]) || entry.lines[0] < 1 || entry.lines[0] > entry.lines[1]) {
      throw new Error(`Case ${caseId}: full_source evidence requires valid lines [start, end]`);
    }
  } else if (evidenceKind === 'packed_fact') {
    if (typeof entry.contains !== 'string' || !entry.contains) throw new Error(`Case ${caseId}: packed_fact evidence requires non-empty contains string`);
    if (entry.side !== undefined && entry.side !== 'head' && entry.side !== 'base') {
      throw new Error(`Case ${caseId}: packed_fact side must be head|base when specified`);
    }
  } else if (evidenceKind === 'absence_checked') {
    if (entry.side !== 'head' && entry.side !== 'base') throw new Error(`Case ${caseId}: absence_checked requires side head|base`);
    if (!entry.admissibleTools || typeof entry.admissibleTools !== 'object' || Object.keys(entry.admissibleTools).length === 0) {
      throw new Error(`Case ${caseId}: absence_checked requires explicit admissibleTools per surface`);
    }
    for (const [surf, tools] of Object.entries(entry.admissibleTools)) {
      if (!Array.isArray(tools) || tools.length === 0 || tools.some((t) => typeof t !== 'string' || !t)) {
        throw new Error(`Case ${caseId}: absence_checked admissibleTools.${surf} must be a non-empty string array`);
      }
    }
    if (!Array.isArray(entry.admissibleScopes) || entry.admissibleScopes.length === 0 || entry.admissibleScopes.some((s) => typeof s !== 'string')) {
      throw new Error(`Case ${caseId}: absence_checked requires explicit admissibleScopes string array`);
    }
    if (entry.target !== undefined && (typeof entry.target !== 'string' || !entry.target)) {
      throw new Error(`Case ${caseId}: absence_checked target must be non-empty string`);
    }
    if (entry.absentPathPrefix !== undefined && (typeof entry.absentPathPrefix !== 'string' || !entry.absentPathPrefix)) {
      throw new Error(`Case ${caseId}: absence_checked absentPathPrefix must be non-empty string`);
    }
    if (!entry.target && !entry.absentPathPrefix) {
      throw new Error(`Case ${caseId}: absence_checked requires target or absentPathPrefix`);
    }
  } else if (evidenceKind === 'rejected_control') {
    if (entry.errorCode !== undefined && typeof entry.errorCode !== 'string') throw new Error(`Case ${caseId}: rejected_control errorCode must be string`);
    if (entry.messageContains !== undefined && (typeof entry.messageContains !== 'string' || !entry.messageContains)) {
      throw new Error(`Case ${caseId}: rejected_control messageContains must be non-empty string`);
    }
  }
}

export function validateCase(raw, filePath, repoMap = {}, opts = {}) {
  if (!raw || typeof raw !== 'object') throw new Error(`Invalid YAML object in ${filePath}`);
  const id = raw.id;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,80}$/u.test(id)) {
    throw new Error(`Invalid case id in ${filePath}: ${String(id)}`);
  }
  if (!TOOL_EVAL_FAMILIES.includes(raw.family)) {
    throw new Error(`Case ${id}: unknown family "${raw.family}" (expected one of ${TOOL_EVAL_FAMILIES.join(', ')})`);
  }
  if (!CASE_SOURCES.includes(raw.source)) {
    throw new Error(`Case ${id}: invalid source "${raw.source}"`);
  }
  if (typeof raw.repo !== 'string' || !raw.repo) throw new Error(`Case ${id}: missing repo`);
  if (typeof raw.head !== 'string' || !SHA_RE.test(raw.head)) throw new Error(`Case ${id}: head must be 40-hex commit SHA`);
  if (raw.base !== undefined && (typeof raw.base !== 'string' || !SHA_RE.test(raw.base))) {
    throw new Error(`Case ${id}: base must be 40-hex commit SHA when provided`);
  }
  if (typeof raw.task !== 'string' || raw.task.trim().length < 10) {
    throw new Error(`Case ${id}: missing or too-short task wording`);
  }
  // Enforce tool-name-independent task wording (Plan 153 frozen invariant #1).
  const FORBIDDEN_TOOL_NAMES = /\b(?:read_range|read_change|read_diff_blocks|read_symbol|read_file_outline|read_definition|find_definition|find_usages|find_symbol_mentions|search_files|list_files|find_likely_tests)\b/u;
  if (FORBIDDEN_TOOL_NAMES.test(raw.task)) {
    throw new Error(`Case ${id}: task wording must be tool-name-independent (found tool name in task)`);
  }
  if (!ANSWER_FORMATS.includes(raw.answerFormat)) {
    throw new Error(`Case ${id}: invalid answerFormat "${raw.answerFormat}"`);
  }
  if (!EVIDENCE_KINDS.includes(raw.evidenceKind)) {
    throw new Error(`Case ${id}: invalid evidenceKind "${raw.evidenceKind}"`);
  }
  if (!raw.expected || typeof raw.expected !== 'object') {
    throw new Error(`Case ${id}: missing expected block`);
  }
  if (!Array.isArray(raw.expected.evidence) || raw.expected.evidence.length === 0) {
    throw new Error(`Case ${id}: expected.evidence must be a non-empty array`);
  }
  for (const ev of raw.expected.evidence) validateEvidenceEntry(ev, raw.evidenceKind, id);

  if (raw.assignment !== undefined) {
    if (!raw.base) throw new Error(`Case ${id}: diff assignment requires base SHA`);
    if (typeof raw.assignment.path !== 'string' || !raw.assignment.path) throw new Error(`Case ${id}: assignment.path required`);
    if (!Array.isArray(raw.assignment.hunkIds) || raw.assignment.hunkIds.length === 0) {
      throw new Error(`Case ${id}: assignment.hunkIds must be non-empty array`);
    }
  }
  if (raw.stage !== undefined && raw.stage !== 7 && raw.stage !== 9) {
    throw new Error(`Case ${id}: stage must be 7 or 9 when provided`);
  }
  if (raw.openingWitness !== undefined) {
    const ow = raw.openingWitness;
    if (typeof ow.path !== 'string' || (ow.side !== 'head' && ow.side !== 'base') || !Array.isArray(ow.lines) || ow.lines.length !== 2) {
      throw new Error(`Case ${id}: invalid openingWitness`);
    }
  }

  const repoPath = resolveRepoCheckout(raw.repo, repoMap);
  if (opts.verifyGit !== false) {
    verifyPinnedRevisions(repoPath, { base: raw.base, head: raw.head, requireCleanHead: Boolean(raw.requireCleanHead) });
  }

  const rawText = readFileSync(filePath, 'utf8');
  return {
    ...raw,
    task: raw.task.trim(),
    repoPath,
    filePath,
    caseSHA256: sha256(rawText)
  };
}

export function loadCases({ casesDir = DEFAULT_CASES_DIR, extraCasesDirs = [], family = null, repoMap = {}, verifyGit = true } = {}) {
  const loadDir = (dir) => {
    const files = collectYamlFiles(dir);
    if (files.length === 0) throw new Error(`No YAML case files found under ${dir}`);
    const out = [];
    for (const filePath of files) {
      const parsed = YAML.parse(readFileSync(filePath, 'utf8'));
      out.push(validateCase(parsed, filePath, repoMap, { verifyGit }));
    }
    return out;
  };
  const publicAll = loadDir(casesDir);
  const extraAll = [];
  for (const extraDir of extraCasesDirs) {
    for (const c of loadDir(extraDir)) extraAll.push({ ...c, isExternalPrivate: true });
  }
  const seen = new Set();
  const cases = [];
  for (const c of [...publicAll, ...extraAll]) {
    if (seen.has(c.id)) throw new Error(`Duplicate case id "${c.id}" (${c.filePath})`);
    seen.add(c.id);
    if (family && c.family !== family) continue;
    cases.push(c);
  }
  if (cases.length === 0) throw new Error(`No cases matched filter family=${String(family)} in ${casesDir}`);
  const publicFiltered = cases.filter((c) => !c.isExternalPrivate);
  const extraFiltered = cases.filter((c) => c.isExternalPrivate);
  const manifestDigest = sha256(publicFiltered.map((c) => `${c.id}:${c.caseSHA256}`).join('\n'));
  const extraManifestDigest = extraFiltered.length > 0
    ? sha256(extraFiltered.map((c) => `${c.id}:${c.caseSHA256}`).join('\n'))
    : null;
  return { cases, publicCount: publicFiltered.length, extraCount: extraFiltered.length, manifestDigest, extraManifestDigest };
}
