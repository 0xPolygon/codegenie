const registeredSecrets = new Set<string>();
// Multiline component lines are redacted at telemetry sinks.
const sinkOnlySecrets = new Set<string>();

const URL_USERINFO_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi;
const AUTH_HEADER_START_PATTERN = /(?:\b|(?<=\\[nrt]))Authorization(?:\\?['"])?[ \t]*:[ \t]*/gi;
const AUTH_SINGLE_TOKEN_SCHEME_Y = /(?:Bearer|Basic|Token|ApiKey|Bot)[ \t]+/iy;
const AUTH_MULTI_PART_SCHEME_Y =
  /(?:Digest|AWS4-HMAC-SHA256|Hawk|Negotiate|NTLM|OAuth)(?:[ \t]+|(?=$|\r|\n|\\[nr]|"))/iy;
const AUTH_QUOTED_SCHEME_RE =
  /^(?:Bearer|Basic|Token|ApiKey|Bot|Digest|AWS4-HMAC-SHA256|Hawk|Negotiate|NTLM|OAuth)[ \t]+/i;
const AUTH_SCHEME_ONLY_RE =
  /^(?:Bearer|Basic|Token|ApiKey|Bot|Digest|AWS4-HMAC-SHA256|Hawk|Negotiate|NTLM|OAuth)[ \t]+$/i;
const AUTH_KEY_VALUE_PARAM_Y = /[A-Za-z0-9_-]+=(?:\\?['"]|[A-Za-z0-9_-]|[^=\s]*[,;])/y;
const AUTH_SINGLE_TOKEN_Y = /[^\s'"`,})\];<>\\]+/y;
const AUTH_REDACTED_MARKER_RE = /^\[redacted(?::[a-z0-9_-]+)?\]$/i;
const AUTH_REDACTED_MARKER_Y = /\[redacted(?::[a-z0-9_-]+)?\]/iy;
const AUTH_PRESERVED_PLACEHOLDER_SRC =
  String.raw`(?:\$\{[^}\r\n]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Za-z_][^>\r\n]*>|\[redacted(?::[a-z0-9_-]+)?\])`;
const AUTH_PRESERVED_PLACEHOLDER_Y = new RegExp(
  String.raw`${AUTH_PRESERVED_PLACEHOLDER_SRC}(?=$|[\s'"` + "`" + String.raw`,})\];<>\\])`,
  "iy"
);
const AUTH_PRESERVED_QUOTED_VALUE_RE = new RegExp(
  String.raw`^(?:(?:Bearer|Basic|Token|ApiKey|Bot|Digest|AWS4-HMAC-SHA256|Hawk|Negotiate|NTLM|OAuth)[ \t]+)?${AUTH_PRESERVED_PLACEHOLDER_SRC}$`,
  "i"
);
const TOKEN_ASSIGNMENT_PATTERN =
  /\b(?:(api[_-]?key|apikey|secret|token|password|passwd)(\s*[:=]\s*['"]?)|(authorization)(\s*=\s*['"]?))(?!\[redacted(?::[a-z0-9_-]+)?\])([^\s'",}\\]{6,})/gi;
const GITHUB_TOKEN_PATTERN = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g;
const GITHUB_PAT_PATTERN = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const OPENAI_STYLE_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{20,}\b/g;
const AWS_ACCESS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const BEARER_VALUE_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}={0,2}\b/gi;
const CREDENTIAL_RULES: Array<[RegExp, string]> = [
  [URL_USERINFO_PATTERN, "$1[redacted]@"],
  [TOKEN_ASSIGNMENT_PATTERN, "$1$3$2$4[redacted:pattern]"], [GITHUB_TOKEN_PATTERN, "[redacted:pattern]"],
  [GITHUB_PAT_PATTERN, "[redacted:pattern]"], [OPENAI_STYLE_TOKEN_PATTERN, "[redacted:pattern]"],
  [AWS_ACCESS_KEY_PATTERN, "[redacted:pattern]"], [JWT_PATTERN, "[redacted:pattern]"],
  [BEARER_VALUE_PATTERN, "$1[redacted:pattern]"]
];
// Retry neither of these unbounded patterns at every separator in a long
// token. If the earliest eligible start fails, a later start in the same
// run cannot match. Capture the actual credential without the skipped prefix.
const BOUNDARY_SCAN_PATTERNS = new Map([
  [URL_USERINFO_PATTERN, new RegExp(
    String.raw`(?<![a-z0-9+.-])(?:(?!\b[a-z])[a-z0-9+.-])*(${URL_USERINFO_PATTERN.source})`, "gi")],
  [JWT_PATTERN, new RegExp(
    String.raw`(?<![A-Za-z0-9_-])(?:(?!\beyJ)[A-Za-z0-9_-])*(${JWT_PATTERN.source})`, "g")]
]);

export function registerSecret(value: string | undefined | null): void {
  if (typeof value !== "string") {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length >= 6) {
    registeredSecrets.add(trimmed);
    addSecretVariants(sinkOnlySecrets, trimmed);
    if (/[\r\n]/u.test(trimmed)) {
      for (const line of trimmed.split(/\r?\n|\r/u)) {
        const component = line.trim();
        if (component.length >= 6) addSecretVariants(sinkOnlySecrets, component);
      }
    }
  }
}

function addSecretVariants(target: Set<string>, value: string): void {
  target.add(value);
  // Verifier repair serializes angle-bracket escapes into persisted requests.
  const escaped = value.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  target.add(escaped);
  target.add(JSON.stringify(escaped).slice(1, -1));
}

export function clearRegisteredSecretsForTests(): void {
  registeredSecrets.clear();
  sinkOnlySecrets.clear();
}

export function stripCredentials<T>(input: T): T {
  return stripValue(input, new WeakSet(), false) as T;
}

/** Retreat a model-facing cut to the start of any credential it would split. */
export function credentialSafeCut(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;

  const spans: Array<[start: number, end: number]> = [];
  for (const secret of registeredSecrets) {
    for (let start = text.indexOf(secret); start >= 0 && start < index; start = text.indexOf(secret, start + 1)) {
      spans.push([start, start + secret.length]);
    }
  }
  for (const span of findAuthHeaderSpans(text)) {
    if (span.start >= index) break;
    spans.push([span.start, span.end]);
  }
  // Run patterns on the original text to preserve word boundaries and detect
  // values that extend beyond a fixed lookaround window.
  for (const [pattern] of CREDENTIAL_RULES) {
    const scan = BOUNDARY_SCAN_PATTERNS.get(pattern);
    for (const match of text.matchAll(scan ?? pattern)) {
      const end = match.index + match[0].length;
      const start = scan ? end - match[1]!.length : match.index;
      if (start >= index) break;
      spans.push([start, end]);
    }
  }

  // Moving a cut can enter another overlapping span. Walk backwards so each
  // earlier span is checked at the new boundary before it is returned.
  spans.sort(([a], [b]) => b - a);
  for (const [start, end] of spans) {
    if (start < index && index < end) index = start;
  }
  return index;
}

/** Include additional component and encoded variants only for persisted output. */
export function stripCredentialsAtSink<T>(input: T): T {
  return stripValue(input, new WeakSet(), true) as T;
}

/** Redact before applying a character cap, including incomplete credential tails. */
export function redactThenTruncate(text: string, maxChars: number, marker = "", preserveUtf16Boundary = false): string {
  const redacted = stripCredentialsAtSink(text);
  const limit = Math.max(0, Math.floor(maxChars));
  if (redacted.length <= limit) return redacted;
  const suffix = marker.slice(0, limit);
  let end = Math.max(0, limit - suffix.length);
  // Do not cut between the UTF-16 halves of a code point.
  if (!preserveUtf16Boundary && end > 0 && /[\uD800-\uDBFF]/u.test(redacted[end - 1]!) && /[\uDC00-\uDFFF]/u.test(redacted[end] ?? "")) end--;
  let prefix = redacted.slice(0, end);
  if (suffix) prefix = prefix.trimEnd();
  let registeredStart = prefix.length;
  for (const secret of [...registeredSecrets, ...sinkOnlySecrets]) {
    for (let size = Math.min(secret.length - 1, prefix.length); size >= 4; size--) {
      if (prefix.endsWith(secret.slice(0, size))) { registeredStart = Math.min(registeredStart, prefix.length - size); break; }
    }
  }
  const tail = /[A-Za-z0-9._~+/=_-]+$/u.exec(prefix);
  let redactStart = registeredStart;
  if (tail) {
    const token = tail[0];
    const credentialPrefix = /^(?:sk-|gh[pousr]_|github_pat_|AKIA|eyJ)/u.test(token);
    const context = prefix.slice(0, tail.index);
    const credentialContext =
      /(?:\b(?:Bearer|Basic|Token|ApiKey|Bot|Digest|AWS4-HMAC-SHA256|Hawk|Negotiate|NTLM|OAuth)\s+|\bAuthorization\s*:\s*['"]?|\b(?:api[_-]?key|apikey|secret|token|password|passwd|authorization)\s*[:=]\s*['"]?)$/iu.test(context)
      || /^(?:api[_-]?key|apikey|secret|token|password|passwd|authorization)=/iu.test(token);
    if (credentialPrefix || credentialContext) redactStart = Math.min(redactStart, tail.index);
  }
  if (redactStart < prefix.length) {
    const replacement = "[REDACTED]".slice(0, Math.max(0, limit - suffix.length));
    prefix = prefix.slice(0, Math.min(redactStart, Math.max(0, limit - suffix.length - replacement.length))) + replacement;
  }
  const final = stripCredentialsAtSink(prefix);
  let finalEnd = Math.max(0, limit - suffix.length);
  if (!preserveUtf16Boundary && finalEnd > 0 && /[\uD800-\uDBFF]/u.test(final[finalEnd - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(final[finalEnd] ?? "")) finalEnd--;
  return final.slice(0, finalEnd) + suffix;
}

export type RedactionSummary = {
  applied: boolean;
  markerCounts: Record<string, number>;
};

export function stripCredentialsWithSummary<T>(input: T): { value: T; summary: RedactionSummary } {
  const value = stripCredentialsAtSink(input);
  const markerCounts = countRedactionMarkers(stableInspectableText(value));
  return {
    value,
    summary: {
      applied: Object.keys(markerCounts).length > 0,
      markerCounts
    }
  };
}

function stripValue(input: unknown, active: WeakSet<object>, sink: boolean): unknown {
  if (typeof input === "string") {
    return stripString(input, sink);
  }

  if (Array.isArray(input)) {
    if (active.has(input)) {
      return "[redacted:circular]";
    }
    active.add(input);
    try {
      return input.map((item) => stripValue(item, active, sink));
    } finally {
      active.delete(input);
    }
  }

  if (input && typeof input === "object") {
    if (active.has(input)) {
      return "[redacted:circular]";
    }
    active.add(input);

    try {
      if (input instanceof Date) {
        return input.toISOString();
      }

      const entries = Object.entries(input);
      if (sink) {
        const names = redactSinkKeys(entries);
        return Object.fromEntries(entries.map(([key, value]) => [
          names.get(key) ?? key, stripValue(value, active, true)
        ]));
      }

      const output: Record<string, unknown> = {};
      for (const [key, value] of entries) {
        output[key] = stripValue(value, active, false);
      }
      return output;
    } finally {
      active.delete(input);
    }
  }

  return input;
}

function redactSinkKeys(entries: Array<[string, unknown]>): Map<string, string> {
  const used = new Set<string>();
  const changed = new Map<string, string>();
  for (const [key] of entries) {
    const redacted = stripString(key, true);
    if (redacted === key) used.add(key);
    else changed.set(key, redacted);
  }

  // Reserve literal keys before allocating suffixes. Sort only allocation,
  // then emit properties in the caller's original order.
  const nextSuffix = new Map<string, number>();
  for (const key of [...changed.keys()].sort()) {
    const redacted = changed.get(key)!;
    let name = redacted;
    if (used.has(name)) {
      let suffix = nextSuffix.get(redacted) ?? 2;
      do {
        name = `${redacted}#${suffix++}`;
      } while (used.has(name));
      nextSuffix.set(redacted, suffix);
    }
    changed.set(key, name);
    used.add(name);
  }
  return changed;
}

function stripString(input: string, sink: boolean): string {
  if (!sink) {
    let output = input;
    for (const secret of registeredSecrets) output = output.split(secret).join("[redacted:secret]");
    output = redactAuthHeaders(output);
    for (const [pattern, replacement] of CREDENTIAL_RULES) output = output.replace(pattern, replacement);
    return output;
  }
  // Match all registered values against the original input: replacing one
  // first can otherwise hide an overlapping secret from later replacements.
  const spans: Array<[number, number]> = [];
  for (const secret of [...registeredSecrets, ...sinkOnlySecrets]) {
    for (let start = input.indexOf(secret); start >= 0; start = input.indexOf(secret, start + 1)) spans.push([start, start + secret.length]);
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let output = "", offset = 0;
  for (let i = 0; i < spans.length; i++) {
    const [start, firstEnd] = spans[i]!;
    let end = firstEnd;
    while (i + 1 < spans.length && spans[i + 1]![0] < end) end = Math.max(end, spans[++i]![1]);
    output += input.slice(offset, start) + "[redacted:secret]";
    offset = end;
  }
  output += input.slice(offset);

  output = redactAuthHeaders(output);
  for (const [pattern, replacement] of CREDENTIAL_RULES) output = output.replace(pattern, replacement);
  return output;
}

type AuthHeaderSpan = { start: number; redactFrom: number; end: number };

function countBackslashes(text: string, idx: number): number {
  let bs = 0;
  while (idx + bs < text.length && text[idx + bs] === "\\") bs++;
  return bs;
}

function countPrecedingBackslashes(text: string, idx: number): number {
  let bs = 0;
  while (idx - 1 - bs >= 0 && text[idx - 1 - bs] === "\\") bs++;
  return bs;
}

function isEscapedNewline(text: string, idx: number): boolean {
  return text[idx] === "\\" && (text[idx + 1] === "n" || text[idx + 1] === "r")
    && countPrecedingBackslashes(text, idx) % 2 === 0;
}

function scanQuotedAuthEnd(text: string, start: number, quote: string): { end: number; closed: boolean } {
  let i = start;
  const allowMultiline = quote === "`";
  while (i < text.length) {
    const ch = text[i]!;
    if (!allowMultiline && (ch === "\r" || ch === "\n")) return { end: i, closed: false };
    if (ch === "\\") {
      const bs = countBackslashes(text, i);
      const next = text[i + bs];
      if (bs === 1 && (next === "n" || next === "r")) return { end: i, closed: false };
      if (quote === '\\"' && next === '"' && bs % 4 === 1) return { end: i + bs - 1, closed: true };
      if (bs % 2 === 1 && i + bs < text.length) {
        i += bs + 1;
        continue;
      }
      i += bs;
      continue;
    }
    if (quote === '\\"' && ch === '"') return { end: i, closed: false };
    if (quote !== '\\"' && ch === quote) return { end: i, closed: true };
    i++;
  }
  return { end: i, closed: false };
}

function execSticky(pattern: RegExp, text: string, start: number, limit: number): RegExpExecArray | null {
  pattern.lastIndex = start;
  const match = pattern.exec(text);
  if (!match || match.index + match[0].length > limit) return null;
  return match;
}

function isHorizontalWhitespaceOnly(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const ch = text[i]!;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function skipHorizontalWhitespace(text: string, start: number, end: number): number {
  let i = start;
  while (i < end && (text[i] === " " || text[i] === "\t")) i++;
  return i;
}

function scanAuthSegmentEnd(text: string, start: number, stopAtUnescapedDoubleQuote: boolean): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\r" || ch === "\n") return i;
    if (ch === "\\") {
      const bs = countBackslashes(text, i);
      const next = text[i + bs];
      if (bs === 1 && (next === "n" || next === "r")) return i;
      i += bs + (bs % 2 === 1 && i + bs < text.length ? 1 : 0);
      continue;
    }
    if (stopAtUnescapedDoubleQuote && ch === '"') return i;
    i++;
  }
  return i;
}

function isFoldedAuthContinuationLine(line: string): boolean {
  if (!/^[ \t]+\S/.test(line)) return false;
  const trimmed = line.trim();
  if (/^(?:[}\])]|\/\/|\/\*|\.\.\.)/.test(trimmed)) return false;
  if (/^(?:(?:\\?['"])?[A-Za-z0-9_$-]+(?:\\?['"])?)\s*:/.test(trimmed)) return false;
  if (/^(?:return|const|let|var|if|for|while|function|async|await|import|export|throw|try|catch)\b/.test(trimmed)) return false;
  return true;
}

function extendFoldedAuthLines(text: string, pos: number, stopAtUnescapedDoubleQuote: boolean): number {
  let end = pos;
  while (end < text.length) {
    let nlLen = 0;
    if (text[end] === "\r" && text[end + 1] === "\n") nlLen = 2;
    else if (text[end] === "\n" || text[end] === "\r") nlLen = 1;
    else if (isEscapedNewline(text, end)) nlLen = 2;
    else break;

    const nextStart = end + nlLen;
    const nextEnd = scanAuthSegmentEnd(text, nextStart, stopAtUnescapedDoubleQuote);
    if (!isFoldedAuthContinuationLine(text.slice(nextStart, nextEnd))) break;
    end = nextEnd;
  }
  return end;
}

function advanceDoubleQuoteState(text: string, from: number, to: number, inDoubleQuote: boolean): boolean {
  let i = from;
  let state = inDoubleQuote;
  while (i < to) {
    const ch = text[i]!;
    if (ch === "\r" || ch === "\n") {
      state = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      const bs = countBackslashes(text, i);
      i += bs + (bs % 2 === 1 && i + bs < to ? 1 : 0);
      continue;
    }
    if (!state && ch === "'" && i + 2 < to && text[i + 1] === '"' && text[i + 2] === "'") {
      i += 3;
      continue;
    }
    if (ch === '"') state = !state;
    i++;
  }
  return state;
}

function isCodeDelimiter(ch: string): boolean {
  return ch === "," || ch === "}" || ch === ")" || ch === "]" || ch === ";";
}

function handleLeadingPlaceholder(
  text: string,
  headerStart: number,
  valueStart: number,
  placeholderText: string,
  lineEnd: number,
  valueInDoubleQuote: boolean
): AuthHeaderSpan | null {
  const afterPlaceholder = valueStart + placeholderText.length;
  const afterSpaces = skipHorizontalWhitespace(text, afterPlaceholder, lineEnd);

  // Preserve an exact placeholder (immediately terminated by a code delimiter,
  // or at EOL without folded continuation lines).
  if (afterSpaces < lineEnd && isCodeDelimiter(text[afterSpaces]!)) {
    return null;
  }
  const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
  if (afterSpaces >= lineEnd && foldedEnd === lineEnd) {
    return null;
  }

  // If the prefix is an existing redaction marker (e.g. `[redacted:secret]`)
  // followed by extra material, preserve the marker and redact the suffix
  // (idempotently skipping a lone trailing `[redacted:...]`).
  if (AUTH_REDACTED_MARKER_RE.test(placeholderText) && afterSpaces < foldedEnd) {
    const trailingMarker = execSticky(AUTH_REDACTED_MARKER_Y, text, afterSpaces, foldedEnd);
    if (trailingMarker && isHorizontalWhitespaceOnly(text, afterSpaces + trailingMarker[0].length, foldedEnd)) {
      return null;
    }
    return { start: headerStart, redactFrom: afterSpaces, end: foldedEnd };
  }

  return { start: headerStart, redactFrom: valueStart, end: foldedEnd };
}

function findAuthHeaderSpans(text: string): AuthHeaderSpan[] {
  const spans: AuthHeaderSpan[] = [];
  AUTH_HEADER_START_PATTERN.lastIndex = 0;
  let quoteCursor = 0;
  let inDoubleQuote = false;
  let cachedSegmentEnd = -1;
  let cachedSegmentStopAtQuote = false;

  const getSegmentEnd = (from: number, stopAtQuote: boolean): number => {
    if (from < cachedSegmentEnd && cachedSegmentStopAtQuote === stopAtQuote) {
      return cachedSegmentEnd;
    }
    cachedSegmentEnd = scanAuthSegmentEnd(text, from, stopAtQuote);
    cachedSegmentStopAtQuote = stopAtQuote;
    return cachedSegmentEnd;
  };

  let match: RegExpExecArray | null;
  while ((match = AUTH_HEADER_START_PATTERN.exec(text)) !== null) {
    const headerStart = match.index;
    if (headerStart > 0 && /[A-Za-z0-9_]/.test(text[headerStart - 1]!)) {
      if (headerStart < 2 || countPrecedingBackslashes(text, headerStart - 1) % 2 === 0) continue;
    }

    inDoubleQuote = advanceDoubleQuoteState(text, quoteCursor, headerStart, inDoubleQuote);
    quoteCursor = headerStart;

    const valueStart = headerStart + match[0].length;
    const hasKeyCloseQuote = /['"]/.test(match[0]);

    let enclosingQuote: string | null = null;
    if (!hasKeyCloseQuote && headerStart > 0) {
      if (headerStart >= 2 && text[headerStart - 1] === '"' && countPrecedingBackslashes(text, headerStart - 1) % 2 === 1) {
        enclosingQuote = '\\"';
      } else if (text[headerStart - 1] === '"' || text[headerStart - 1] === "'" || text[headerStart - 1] === "`") {
        enclosingQuote = text[headerStart - 1]!;
      }
    }

    let valueQuote: string | null = null;
    let contentStart = valueStart;
    if (!enclosingQuote) {
      if (text.startsWith('\\"', valueStart)) {
        valueQuote = '\\"';
        contentStart = valueStart + 2;
      } else if (text[valueStart] === '"' || text[valueStart] === "'" || text[valueStart] === "`") {
        valueQuote = text[valueStart]!;
        contentStart = valueStart + 1;
      }
    }

    const activeQuote = enclosingQuote ?? valueQuote;
    if (activeQuote) {
      let { end, closed } = scanQuotedAuthEnd(text, contentStart, activeQuote);
      if (activeQuote === "`" && !closed) {
        end = getSegmentEnd(contentStart, inDoubleQuote);
      }
      if (!closed) {
        end = extendFoldedAuthLines(text, end, inDoubleQuote);
      }
      const raw = text.slice(contentStart, end);
      if (raw.trim().length === 0 || AUTH_SCHEME_ONLY_RE.test(raw) || AUTH_PRESERVED_QUOTED_VALUE_RE.test(raw)) {
        continue;
      }
      const schemeMatch = AUTH_QUOTED_SCHEME_RE.exec(raw);
      const redactFrom = schemeMatch ? contentStart + schemeMatch[0].length : contentStart;
      spans.push({ start: headerStart, redactFrom, end });
      AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, end);
      continue;
    }

    // Track whether the value itself lives inside an unescaped double-quoted
    // string (e.g. compact JSON), so an unescaped closing `"` stops the span.
    const valueInDoubleQuote = advanceDoubleQuoteState(text, quoteCursor, contentStart, inDoubleQuote);
    inDoubleQuote = valueInDoubleQuote;
    quoteCursor = contentStart;

    const lineEnd = getSegmentEnd(contentStart, valueInDoubleQuote);

    if (isHorizontalWhitespaceOnly(text, contentStart, lineEnd)) {
      const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
      if (foldedEnd > lineEnd) {
        spans.push({ start: headerStart, redactFrom: contentStart, end: foldedEnd });
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, foldedEnd);
      }
      continue;
    }

    const singleScheme = execSticky(AUTH_SINGLE_TOKEN_SCHEME_Y, text, contentStart, lineEnd);
    if (singleScheme) {
      const afterScheme = contentStart + singleScheme[0].length;
      const placeholder = execSticky(AUTH_PRESERVED_PLACEHOLDER_Y, text, afterScheme, lineEnd);
      if (placeholder) {
        const span = handleLeadingPlaceholder(text, headerStart, afterScheme, placeholder[0], lineEnd, valueInDoubleQuote);
        if (span) {
          spans.push(span);
          AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, span.end);
        }
        continue;
      }
      const tokMatch = execSticky(AUTH_SINGLE_TOKEN_Y, text, afterScheme, lineEnd);
      if (tokMatch && !execSticky(AUTH_KEY_VALUE_PARAM_Y, text, afterScheme, lineEnd)) {
        const tokenEnd = afterScheme + tokMatch[0].length;
        const afterSpaces = skipHorizontalWhitespace(text, tokenEnd, lineEnd);
        if (afterSpaces < lineEnd && isCodeDelimiter(text[afterSpaces]!)) {
          spans.push({ start: headerStart, redactFrom: afterScheme, end: tokenEnd });
          AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, tokenEnd);
          continue;
        }
        if (afterSpaces >= lineEnd) {
          const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
          const end = foldedEnd > lineEnd ? foldedEnd : tokenEnd;
          spans.push({ start: headerStart, redactFrom: afterScheme, end });
          AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, end);
          continue;
        }
      }
      const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
      if (foldedEnd > afterScheme) {
        spans.push({ start: headerStart, redactFrom: afterScheme, end: foldedEnd });
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, foldedEnd);
      }
      continue;
    }

    const multiScheme = execSticky(AUTH_MULTI_PART_SCHEME_Y, text, contentStart, lineEnd);
    if (multiScheme) {
      const afterScheme = contentStart + multiScheme[0].length;
      const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
      if (foldedEnd === lineEnd) {
        const restStart = skipHorizontalWhitespace(text, afterScheme, lineEnd);
        if (restStart >= lineEnd) continue;
        const placeholder = execSticky(AUTH_PRESERVED_PLACEHOLDER_Y, text, restStart, lineEnd);
        if (placeholder && isHorizontalWhitespaceOnly(text, restStart + placeholder[0].length, lineEnd)) {
          continue;
        }
      }
      const redactFrom = /[ \t]$/.test(multiScheme[0]) ? afterScheme : contentStart;
      spans.push({ start: headerStart, redactFrom, end: foldedEnd });
      AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, foldedEnd);
      continue;
    }

    const unschemedPlaceholder = execSticky(AUTH_PRESERVED_PLACEHOLDER_Y, text, contentStart, lineEnd);
    if (unschemedPlaceholder) {
      const span = handleLeadingPlaceholder(text, headerStart, contentStart, unschemedPlaceholder[0], lineEnd, valueInDoubleQuote);
      if (span) {
        spans.push(span);
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, span.end);
      }
      continue;
    }

    const singleToken = execSticky(AUTH_SINGLE_TOKEN_Y, text, contentStart, lineEnd);
    if (singleToken) {
      const tokenEnd = contentStart + singleToken[0].length;
      const afterSpaces = skipHorizontalWhitespace(text, tokenEnd, lineEnd);
      const nextCh = afterSpaces < lineEnd ? text[afterSpaces]! : "";
      if (afterSpaces >= lineEnd || isCodeDelimiter(nextCh)) {
        let end = tokenEnd;
        if (afterSpaces >= lineEnd) {
          const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
          if (foldedEnd > lineEnd) end = foldedEnd;
        }
        spans.push({ start: headerStart, redactFrom: contentStart, end });
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, end);
        continue;
      }
    }

    const foldedEnd = extendFoldedAuthLines(text, lineEnd, valueInDoubleQuote);
    spans.push({ start: headerStart, redactFrom: contentStart, end: foldedEnd });
    AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, foldedEnd);
  }
  return spans;
}

function redactAuthHeaders(text: string): string {
  const spans = findAuthHeaderSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let offset = 0;
  for (const span of spans) {
    out += text.slice(offset, span.redactFrom) + "[redacted:pattern]";
    offset = span.end;
  }
  return out + text.slice(offset);
}

function stableInspectableText(input: unknown): string {
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return String(input);
  }
}

function countRedactionMarkers(input: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const match of input.matchAll(/\[redacted(?::([a-z0-9_-]+))?\]/gi)) {
    const key = match[1] ?? "url-userinfo";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
