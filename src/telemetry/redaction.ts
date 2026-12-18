const registeredSecrets = new Set<string>();
// Multiline component lines are redacted at telemetry sinks.
const sinkOnlySecrets = new Set<string>();

const URL_USERINFO_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi;
const AUTH_HEADER_START_PATTERN = /\bAuthorization(?:\\?['"])?[ \t]*:[ \t]*/gi;
const AUTH_PLACEHOLDER_CORE =
  String.raw`(?:\$\{[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Za-z_][A-Za-z0-9_.-]*>|\[redacted(?::[a-z0-9_-]+)?\])`;
const AUTH_PRESERVED_VALUE_RE = new RegExp(
  String.raw`^(?:[A-Za-z][A-Za-z0-9_-]*[ \t]+)?${AUTH_PLACEHOLDER_CORE}$`,
  "i"
);
const AUTH_PRESERVED_UNQUOTED_Y = new RegExp(
  String.raw`(?:[A-Za-z][A-Za-z0-9_-]*[ \t]+)?${AUTH_PLACEHOLDER_CORE}`,
  "iy"
);
const AUTH_SCHEME_CONCAT_RE = /^[A-Za-z][A-Za-z0-9_-]*[ \t]+$/;
const AUTH_SIBLING_FIELD_Y =
  /[ \t]*(?:,[ \t]*(?:['"][^'"\r\n]+['"]|[A-Za-z_$][\w$]*)[ \t]*:|,[ \t]*\.\.\.[A-Za-z_$][\w$]*|\})/y;
const AUTH_OBJECT_KEY_RE = /^authorization$/i;
const DATA_FENCE_OPEN_RE = /(^|\r?\n)(`{4,})untrusted-data label=([^\r\n]+)\r?\n/g;
const TOKEN_ASSIGNMENT_PATTERN =
  /\b(?:(api[_-]?key|apikey|secret|token|password|passwd)(\s*[:=]\s*['"]?)|(authorization)(\s*=\s*['"]?))(?!\[redacted(?::[a-z0-9_-]+)?\])([^\s'",}]{6,})/gi;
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
    const credentialContext = /(?:\bBearer\s+|\bAuthorization\s*:\s*|\b(?:api[_-]?key|apikey|secret|token|password|passwd|authorization)\s*[:=]\s*['"]?)$/iu.test(context)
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

function stripValue(input: unknown, active: WeakSet<object>, sink: boolean, allowStructured = true): unknown {
  if (typeof input === "string") {
    return stripString(input, sink, active, allowStructured);
  }

  if (Array.isArray(input)) {
    if (active.has(input)) {
      return "[redacted:circular]";
    }
    active.add(input);
    try {
      return input.map((item) => stripValue(item, active, sink, allowStructured));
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
      const scrubEntryValue = (key: string, value: unknown): unknown => {
        if (typeof value === "string" && AUTH_OBJECT_KEY_RE.test(key)) {
          const scrubbed = stripPlainString(value, sink);
          return scrubbed.trim().length > 0 && !AUTH_PRESERVED_VALUE_RE.test(scrubbed.trim())
            ? "[redacted:pattern]"
            : scrubbed;
        }
        return stripValue(value, active, sink, allowStructured);
      };
      if (sink) {
        const names = redactSinkKeys(entries);
        return Object.fromEntries(entries.map(([key, value]) => [
          names.get(key) ?? key, scrubEntryValue(key, value)
        ]));
      }

      const output: Record<string, unknown> = {};
      for (const [key, value] of entries) {
        output[key] = scrubEntryValue(key, value);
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
    const redacted = stripPlainString(key, true);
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

function stripString(input: string, sink: boolean, active: WeakSet<object>, allowStructured: boolean): string {
  if (allowStructured) {
    const fenced = scrubFencedString(input, active, sink);
    if (fenced !== null) return fenced;
    const json = scrubJsonPayload(input, active, sink);
    if (json !== null) return json;
  }
  return stripPlainString(input, sink);
}

function stripPlainString(input: string, sink: boolean): string {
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

function scrubJsonPayload(raw: string, active: WeakSet<object>, sink: boolean): string | null {
  const trimmed = raw.trim();
  if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const before = JSON.stringify(parsed);
  const scrubbed = stripValue(parsed, active, sink, false);
  if (JSON.stringify(scrubbed) === before) return raw;
  const indent = /^\s*[\[{]\r?\n([ \t]+)/.exec(raw)?.[1];
  const lead = raw.slice(0, raw.length - raw.trimStart().length);
  const trail = raw.slice(raw.trimEnd().length);
  return lead + (indent ? JSON.stringify(scrubbed, null, indent) : JSON.stringify(scrubbed)) + trail;
}

function scrubFencedString(input: string, active: WeakSet<object>, sink: boolean): string | null {
  if (!input.includes("untrusted-data label=")) return null;
  DATA_FENCE_OPEN_RE.lastIndex = 0;
  let out = "", cursor = 0, found = false, match: RegExpExecArray | null;
  while ((match = DATA_FENCE_OPEN_RE.exec(input)) !== null) {
    const bodyStart = match.index + match[0].length;
    const closeRe = new RegExp(`\\r?\\n${match[2]!}(?=\\r?\\n|$)`, "g");
    closeRe.lastIndex = Math.max(0, bodyStart - 1);
    const closeMatch = closeRe.exec(input);
    if (!closeMatch) break;
    found = true;
    out += stripPlainString(input.slice(cursor, bodyStart), sink);
    const body = closeMatch.index >= bodyStart ? input.slice(bodyStart, closeMatch.index) : "";
    out += scrubJsonPayload(body, active, sink) ?? stripPlainString(body, sink);
    const closeStart = Math.max(bodyStart, closeMatch.index);
    cursor = closeMatch.index + closeMatch[0].length;
    out += input.slice(closeStart, cursor);
    DATA_FENCE_OPEN_RE.lastIndex = cursor;
  }
  return found ? out + stripPlainString(input.slice(cursor), sink) : null;
}

type AuthHeaderSpan = { start: number; redactFrom: number; end: number };

function scanQuotedEnd(text: string, start: number, quote: string): { end: number; closed: boolean; closeLen: number } {
  const escaped = quote.length === 2;
  const qChar = escaped ? quote[1]! : quote;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== "`" && (ch === "\r" || ch === "\n")) return { end: i, closed: false, closeLen: 0 };
    if (ch === "\\") {
      if (!escaped) { i++; continue; }
      let bs = 0;
      while (i + bs < text.length && text[i + bs] === "\\") bs++;
      if (text[i + bs] === qChar && bs % 4 === 1) return { end: i + bs - 1, closed: true, closeLen: 2 };
      i += bs + (bs % 2 === 1 && i + bs < text.length ? 1 : 0) - 1;
      continue;
    }
    if (ch === qChar) return escaped ? { end: i, closed: false, closeLen: 0 } : { end: i, closed: true, closeLen: 1 };
  }
  return { end: text.length, closed: false, closeLen: 0 };
}

function scanLineEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && text[i] !== "\r" && text[i] !== "\n") i++;
  return i;
}

function isFoldedContinuation(line: string): boolean {
  if (!/^[ \t]+\S/.test(line)) return false;
  const trimmed = line.trim();
  return !/^(?:[}\])]|\/\/|\/\*|\.\.\.|['"]?[A-Za-z0-9_$-]+['"]?\s*:|(?:return|const|let|var|if|for|while|function|async|await|import|export|throw|try|catch)\b)/.test(trimmed);
}

function extendFoldedLines(text: string, lineEnd: number): number {
  let end = lineEnd;
  while (end < text.length) {
    const nl = text[end] === "\r" && text[end + 1] === "\n" ? 2 : (text[end] === "\n" || text[end] === "\r") ? 1 : 0;
    if (nl === 0) break;
    const nextStart = end + nl;
    const nextEnd = scanLineEnd(text, nextStart);
    if (!isFoldedContinuation(text.slice(nextStart, nextEnd))) break;
    end = nextEnd;
  }
  return end;
}

function findAuthHeaderSpans(text: string): AuthHeaderSpan[] {
  const spans: AuthHeaderSpan[] = [];
  AUTH_HEADER_START_PATTERN.lastIndex = 0;
  let cachedLineEnd = -1;
  const getLineEnd = (pos: number): number => (pos < cachedLineEnd ? cachedLineEnd : (cachedLineEnd = scanLineEnd(text, pos)));

  let match: RegExpExecArray | null;
  while ((match = AUTH_HEADER_START_PATTERN.exec(text)) !== null) {
    const start = match.index;
    const valueStart = start + match[0].length;
    const prev = start > 0 ? text[start - 1]! : "";
    let prevBs = 0;
    while (start - 2 - prevBs >= 0 && text[start - 2 - prevBs] === "\\") prevBs++;
    const prevEscaped = prevBs % 2 === 1 && (prev === '"' || prev === "'");
    const enclosingQuote = !/['"]/.test(match[0])
      ? (prevEscaped ? `\\${prev}` : (prev === '"' || prev === "'" || prev === "`") ? prev : null)
      : null;
    const next = text[valueStart] ?? "";
    const nextEscaped = text.startsWith('\\"', valueStart) ? '\\"' : text.startsWith("\\'", valueStart) ? "\\'" : null;
    const valueQuote = !enclosingQuote
      ? (nextEscaped ?? ((next === '"' || next === "'" || next === "`") ? next : null))
      : null;
    const quote = enclosingQuote ?? valueQuote;

    if (quote) {
      const contentStart = valueQuote ? valueStart + valueQuote.length : valueStart;
      const { end, closed, closeLen } = scanQuotedEnd(text, contentStart, quote);
      if (closed) {
        const raw = text.slice(contentStart, end);
        const afterQuote = end + closeLen;
        const isConcat = AUTH_SCHEME_CONCAT_RE.test(raw) && /^[ \t]*\+/.test(text.slice(afterQuote, afterQuote + 16));
        if (raw.trim().length > 0 && !isConcat && !AUTH_PRESERVED_VALUE_RE.test(raw)) {
          spans.push({ start, redactFrom: contentStart, end });
        }
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, afterQuote);
        continue;
      }
    }

    const lineEnd = getLineEnd(valueStart);
    AUTH_PRESERVED_UNQUOTED_Y.lastIndex = valueStart;
    const preserved = AUTH_PRESERVED_UNQUOTED_Y.exec(text);
    if (preserved && preserved.index + preserved[0].length <= lineEnd) {
      const afterPreserved = preserved.index + preserved[0].length;
      AUTH_SIBLING_FIELD_Y.lastIndex = afterPreserved;
      const sibling = AUTH_SIBLING_FIELD_Y.exec(text);
      if (sibling && sibling.index + sibling[0].length <= lineEnd) {
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, afterPreserved);
        continue;
      }
      let wsEnd = afterPreserved;
      while (wsEnd < lineEnd && (text[wsEnd] === " " || text[wsEnd] === "\t")) wsEnd++;
      if (wsEnd === lineEnd && extendFoldedLines(text, lineEnd) === lineEnd) {
        AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, lineEnd);
        continue;
      }
    }

    let wsEnd = valueStart;
    while (wsEnd < lineEnd && (text[wsEnd] === " " || text[wsEnd] === "\t")) wsEnd++;
    const foldedEnd = extendFoldedLines(text, lineEnd);
    if (wsEnd < lineEnd || foldedEnd > lineEnd) spans.push({ start, redactFrom: valueStart, end: foldedEnd });
    AUTH_HEADER_START_PATTERN.lastIndex = Math.max(AUTH_HEADER_START_PATTERN.lastIndex, foldedEnd);
  }
  return spans;
}

function redactAuthHeaders(text: string): string {
  const spans = findAuthHeaderSpans(text);
  if (spans.length === 0) return text;
  let out = "", offset = 0;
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
