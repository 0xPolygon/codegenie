import { afterEach, describe, expect, it } from "vitest";
import { clearRegisteredSecretsForTests, credentialSafeCut, redactThenTruncate, registerSecret, stripCredentials, stripCredentialsAtSink, stripCredentialsWithSummary } from "../src/telemetry/redaction.js";
import { truncateDiagnostic } from "../src/util/errors.js";

afterEach(clearRegisteredSecretsForTests);

describe("persisted property names", () => {
  const first = "synthetic-credential-a";
  const second = "synthetic-credential-b";
  const marker = "[redacted:secret]";

  it("reserves literal names and allocates suffixes independently of insertion order", () => {
    registerSecret(first);
    registerSecret(second);
    const entries = [[second, "second"], [marker, "literal"], [first, "first"], [marker + "#2", "literal suffix"]];
    const redacted = stripCredentialsAtSink(Object.fromEntries(entries));
    expect(Object.entries(redacted)).toEqual([
      [marker + "#4", "second"], [marker, "literal"], [marker + "#3", "first"], [marker + "#2", "literal suffix"]
    ]);
    expect(stripCredentialsAtSink(Object.fromEntries([...entries].reverse()))).toEqual(redacted);
    expect(Object.entries(stripCredentialsAtSink(redacted))).toEqual(Object.entries(redacted));
    expect(stripCredentialsAtSink({ [second]: 2, [first]: 1 })).toEqual({ [marker]: 1, [marker + "#2"]: 2 });
  });

  it("counts nested key and value redactions while preserving model-facing names", () => {
    registerSecret(first);
    const input = { nested: { [first]: first } };
    expect(stripCredentialsWithSummary(input)).toEqual({
      value: { nested: { [marker]: marker } },
      summary: { applied: true, markerCounts: { secret: 2 } }
    });
    expect(stripCredentials(input)).toEqual({ nested: { [first]: marker } });
    expect(input).toEqual({ nested: { [first]: first } });
  });

  it("preserves own __proto__ properties without changing the output's prototype", () => {
    const input = { ["__proto__"]: { kept: "literal" } };
    const redacted = stripCredentialsAtSink(input);
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
    expect(Object.hasOwn(redacted, "__proto__")).toBe(true);
    expect(JSON.stringify(redacted)).toBe(JSON.stringify(input));
    expect(JSON.stringify(stripCredentials(input))).toBe("{}");
  });
});

describe("model-facing credential cuts", () => {
  it.each([
    "sk-" + "A1b2".repeat(400),
    "Authorization: Bearer " + "A1b2".repeat(400),
    "https://" + "A1b2".repeat(400) + "@example.invalid"
  ])("retreats through a long recognized span and preserves cuts at its endpoints", (credential) => {
    const prefix = "before ";
    const text = prefix + credential + "\nafter";
    const end = prefix.length + (credential.startsWith("https:") ? credential.indexOf("@") + 1 : credential.length);
    expect(credentialSafeCut(text, prefix.length)).toBe(prefix.length);
    expect(credentialSafeCut(text, prefix.length + 800)).toBe(prefix.length);
    expect(credentialSafeCut(text, end)).toBe(end);
  });

  it("retreats through overlapping registered values and ignores sink-only components", () => {
    registerSecret("ABCDEF");
    registerSecret("CDEFGH");
    registerSecret("header\nstandaloneComponent\nfooter");
    expect(credentialSafeCut("prefix ABCDEFGH suffix", 14)).toBe(7);
    expect(credentialSafeCut("prefix standaloneComponent suffix", 13)).toBe(13);
  });

  it("keeps real regex word boundaries and intact ordinary field names", () => {
    const looksLikeToken = "xsk-" + "a".repeat(900);
    expect(credentialSafeCut(looksLikeToken, 700)).toBe(700);
    const name = "field".repeat(50);
    expect(credentialSafeCut(name, 200)).toBe(200);
  });

  it("finds eligible starts inside URL and JWT runs without mistaking a long ordinary run for a credential", () => {
    const prefix = "123.";
    const url = "https://synthetic-credential@example.invalid";
    expect(credentialSafeCut(prefix + url, prefix.length + 13)).toBe(prefix.length);
    const jwt = "eyJ" + ["a", "b", "c"].map(letter => letter.repeat(20)).join(".");
    expect(credentialSafeCut("label-" + jwt, 25)).toBe("label-".length);
    const ordinary = "word.".repeat(100_000) + "eyJ-".repeat(100_000);
    expect(credentialSafeCut(ordinary, 200)).toBe(200);
  });
});

describe("redaction before text caps", () => {
  const secret = "uniqueCredentialABCDEFGHIJKL987654321";
  it("redacts multiline secret components of at least six characters on either page", () => {
    registerSecret("BEGIN\nshort-key-123\nEND");
    expect(stripCredentialsAtSink("BEGIN\nshort-key-123")).not.toContain("short-key-123");
    expect(stripCredentialsAtSink("short-key-123\nEND")).not.toContain("short-key-123");
    registerSecret("-----BEGIN PRIVATE KEY-----\nYWJjZGVmZ2hpamtsbW5vcA==\n-----END PRIVATE KEY-----");
    expect(stripCredentialsAtSink("YWJjZGVmZ2hpamtsbW5vcA==\n-----END PRIVATE KEY-----")).not.toContain("YWJjZGVmZ2hpamtsbW5vcA==");
    registerSecret("BEGIN\nX\nlong-secret-line");
    expect(stripCredentialsAtSink("BEGIN\nX\n")).toContain("X"); // Components below the existing six-character registration floor remain visible.
    expect(stripCredentialsAtSink("X\nlong-secret-line")).not.toContain("long-secret-line");
  });
  it.each([1, 4, 13, 20, 0])("does not persist a registered secret with %i characters before the old 2,000-character cut", before => {
    registerSecret(secret);
    const diagnostic = "x".repeat(2_000 - before) + secret + "y".repeat(2_100);
    const output = truncateDiagnostic(diagnostic);
    expect(output).not.toContain(secret);
    expect(output).not.toContain(secret.slice(0, Math.max(before, 4)));
    expect(output.length).toBeLessThanOrEqual(2_000 + "\n[validation error truncated by codegenie]".length);
  });
  it.each([
    "sk-" + "A1b2C3d4".repeat(4),
    "ghp_" + "A1b2C3d4".repeat(4),
    "eyJ" + "a".repeat(18) + "." + "b".repeat(20) + "." + "c".repeat(20),
    "Bearer " + "A1b2C3d4".repeat(4)
  ])("redacts an unregistered pattern before any boundary can split it", token => {
    const result = redactThenTruncate("x".repeat(65) + " " + token + "!".repeat(200), 90, "...");
    expect(result).not.toContain(token.slice(0, 12));
    expect(result.length).toBeLessThanOrEqual(90);
  });
  it("handles multiple secrets, an intact secret, and a registered partial tail", () => {
    registerSecret(secret); registerSecret("secondCredential987654321");
    const value = "first " + secret + " " + "x".repeat(70) + " " + "secondCredential987654321" + "!".repeat(200);
    const result = redactThenTruncate(value, 100, "...");
    expect(result).not.toContain(secret); expect(result).not.toContain("secondCredential");
    expect(redactThenTruncate("before " + secret + " after", 200)).toBe("before [redacted:secret] after");
    expect(redactThenTruncate("hello " + secret.slice(0, 13) + " rest", 19, "")).not.toContain(secret.slice(0, 13));
    registerSecret("!ABCD EFGH");
    expect(redactThenTruncate("hello !ABCD E and more", 12)).not.toContain("!ABCD ");
  });
  it("redacts overlapping registered values before either replacement obscures the other", () => {
    registerSecret("ABCDEF"); registerSecret("CDEFGH");
    expect(stripCredentialsAtSink("prefix ABCDEFGH suffix")).toBe("prefix [redacted:secret] suffix");
  });
  it("preserves ordinary text and identifier boundaries and does not split surrogate pairs", () => {
    registerSecret(secret);
    expect(redactThenTruncate("ordinary short text", 200, "...")).toBe("ordinary short text");
    expect(redactThenTruncate("a  z", 3)).toBe("a  ");
    const marker = "\n[validation error truncated by codegenie]";
    expect(truncateDiagnostic("x".repeat(3_000))).toBe("x".repeat(2_000) + marker);
    const hash = "abcdef0123456789".repeat(8);
    expect(redactThenTruncate(hash, 32, "...")).toBe(hash.slice(0, 29) + "...");
    expect(redactThenTruncate("prefix😀suffix", 8, "…")).toBe("prefix…");
  });
  it.each([2_000, 2_001, 2_020])("preserves the original plain diagnostic boundary at %i characters", length => {
    const value = "x".repeat(length);
    const marker = "\n[validation error truncated by codegenie]";
    expect(truncateDiagnostic(value)).toBe(length <= 2_000 ? value : value.slice(0, 2_000).trimEnd() + marker);
  });
  it("keeps the existing UTF-16 boundary for ordinary repair diagnostics", () => {
    const value = "x".repeat(1_999) + "😀" + "z";
    expect(truncateDiagnostic(value)).toBe(value.slice(0, 2_000) + "\n[validation error truncated by codegenie]");
  });
});

describe("Authorization header redaction (#639)", () => {
  it.each([
    ["raw Bearer", "Authorization: Bearer private-token-value", "Authorization: Bearer [redacted:pattern]"],
    ["raw Basic", "Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic [redacted:pattern]"],
    ["raw Token", "Authorization: Token ghp_12345678901234567890", "Authorization: Token [redacted:pattern]"],
    ["Rails Token params", 'Authorization: Token token="abc123", nonce="xyz789"', "Authorization: Token [redacted:pattern]"],
    ["raw ApiKey", "Authorization: ApiKey my-api-key-999999", "Authorization: ApiKey [redacted:pattern]"],
    ["raw OAuth 1.0a", 'Authorization: OAuth realm="Photos", oauth_consumer_key="dpf43", oauth_signature="tR3+Ty81"', "Authorization: OAuth [redacted:pattern]"],
    ["raw unschemed", "Authorization: raw-secret-token-value", "Authorization: [redacted:pattern]"],
    ["raw unschemed short", "Authorization: k", "Authorization: [redacted:pattern]"],
    ["auth= assignment", 'const authorization = "my-secret-val";', 'const authorization = "[redacted:pattern]";'],
    ["JSON quoted Bearer", '{"Authorization": "Bearer short-tok", "Accept": "*/*"}', '{"Authorization": "Bearer [redacted:pattern]", "Accept": "*/*"}'],
    ["JSON escaped Bearer+newline", '"Authorization: Bearer secret123\\n  content-type: text/plain"', '"Authorization: Bearer [redacted:pattern]\\n  content-type: text/plain"'],
    ["JSON escaped pre-redacted", '"Authorization: Bearer [redacted:pattern]\\n  content-type: text/plain"', '"Authorization: Bearer [redacted:pattern]\\n  content-type: text/plain"'],
    ["curl -H Bearer", 'curl -H "Authorization: Bearer my-secret-token" -X POST https://api.example.com/v1/boxes', 'curl -H "Authorization: Bearer [redacted:pattern]" -X POST https://api.example.com/v1/boxes'],
    ["curl -H Basic", "curl -H 'Authorization: Basic dXNlcjpwYXNz' https://api.example.com", "curl -H 'Authorization: Basic [redacted:pattern]' https://api.example.com"],
    ["stderr multi-word unquoted Bearer", "HTTP 401 Authorization: Bearer super-secret-token while calling /v1/run", "HTTP 401 Authorization: Bearer [redacted:pattern]"],
    ["multi-part unquoted Bearer", "Authorization: Bearer secret-part-1 secret-part-2", "Authorization: Bearer [redacted:pattern]"],
    ["short Bearer token", "Authorization: Bearer k", "Authorization: Bearer [redacted:pattern]"],
    ["TS template literal", 'const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });', 'const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });'],
    ["TS string concat", 'headers: { Authorization: "Bearer " + apiKey, "X-Trace": traceId }', 'headers: { Authorization: "Bearer " + apiKey, "X-Trace": traceId }'],
    ["Shell curl $TOKEN", 'curl -sS -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" "$URL/v1/boxes"', 'curl -sS -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" "$URL/v1/boxes"'],
    ["Shell curl ${TOKEN}", 'curl -H "Authorization: Bearer ${TOKEN}" --max-time 10 "$ENDPOINT"', 'curl -H "Authorization: Bearer ${TOKEN}" --max-time 10 "$ENDPOINT"'],
    ["Doc placeholder", "Pass `Authorization: Bearer <token>` and `Content-Type: application/json`.", "Pass `Authorization: Bearer <token>` and `Content-Type: application/json`."],
    ["Already registered secret exact", "Authorization: Bearer [redacted:secret]", "Authorization: Bearer [redacted:secret]"],
    ["Already registered secret + trailing material", "Authorization: Bearer [redacted:secret] extra-secret-value", "Authorization: Bearer [redacted:secret] [redacted:pattern]"],
    ["Unschemed marker + trailing material", "Authorization: [redacted:secret] leaked-secret-value", "Authorization: [redacted:secret] [redacted:pattern]"],
    ["Unschemed $TOKEN + leaked secret", "Authorization: $TOKEN leaked-secret-value", "Authorization: [redacted:pattern]"],
    ["Scheme-prefixed $TOKEN + leaked secret", "Authorization: Bearer $TOKEN leaked-secret-value", "Authorization: Bearer [redacted:pattern]"],
    ["Scheme-prefixed ${TOKEN} + leaked secret", "Authorization: Bearer ${TOKEN} leaked-secret-value", "Authorization: Bearer [redacted:pattern]"],
    ["Scheme-prefixed <token> + leaked secret", "Authorization: Bearer <token> leaked-secret-value", "Authorization: Bearer [redacted:pattern]"],
    ["Exact unschemed $TOKEN", "Authorization: $TOKEN", "Authorization: $TOKEN"],
    ["Exact unschemed $TOKEN before delimiter", 'headers: { Authorization: $TOKEN, "content-type": "application/json" }', 'headers: { Authorization: $TOKEN, "content-type": "application/json" }'],
    ["Exact scheme-prefixed $TOKEN", "Authorization: Bearer $TOKEN", "Authorization: Bearer $TOKEN"],
    ["Folded continuation after $TOKEN", "Authorization: Bearer $TOKEN\n  leaked-folded-secret\nHost: example.com", "Authorization: Bearer [redacted:pattern]\nHost: example.com"],
    ["JS quoted literal + trailing", 'fetch(u, { headers: { Authorization: "Bearer test-token" }, method: "POST", body: "{}" })', 'fetch(u, { headers: { Authorization: "Bearer [redacted:pattern]" }, method: "POST", body: "{}" })'],
    ["TS unquoted id + trailing", 'headers: { Authorization: authHeader, "content-type": "application/json" }, body', 'headers: { Authorization: [redacted:pattern], "content-type": "application/json" }, body'],
    ["TS type req", "type Req = { Authorization: string; body: unknown };", "type Req = { Authorization: [redacted:pattern]; body: unknown };"],
    ["JSON-escaped object", '{\\"Authorization\\": \\"Bearer secret-123\\", \\"Accept\\": \\"*/*\\"}', '{\\"Authorization\\": \\"Bearer [redacted:pattern]\\", \\"Accept\\": \\"*/*\\"}'],
    ["JSON-escaped template", '{\\"Authorization\\": `Bearer ${token}`, \\"content-type\\": \\"application/json\\"}', '{\\"Authorization\\": `Bearer ${token}`, \\"content-type\\": \\"application/json\\"}'],
    ["Digest raw", 'Authorization: Digest username="Mufasa", realm="http-auth@example.org", response="6629fae49393a05397450978507c4ef1"', "Authorization: Digest [redacted:pattern]"],
    ["Digest quoted JS", 'headers: { Authorization: "Digest username=\\"Mufasa\\", response=\\"6629fae4\\"", Accept: "*/*" }', 'headers: { Authorization: "Digest [redacted:pattern]", Accept: "*/*" }'],
    ["Digest curl single-quoted", "curl -H 'Authorization: Digest username=\"Mufasa\", response=\"6629fae4\"' https://api.example.com", "curl -H 'Authorization: Digest [redacted:pattern]' https://api.example.com"],
    ["AWS SigV4 raw", "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024", "Authorization: AWS4-HMAC-SHA256 [redacted:pattern]"],
    ["AWS SigV4 quoted JSON", '{"Authorization": "AWS4-HMAC-SHA256 Credential=AKIA..., SignedHeaders=host, Signature=deadbeef", "Host": "s3.amazonaws.com"}', '{"Authorization": "AWS4-HMAC-SHA256 [redacted:pattern]", "Host": "s3.amazonaws.com"}'],
    ["Hawk raw", 'Authorization: Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE+NPoym+WwjeHzjAGXUtLNIxmo1vpMofpLAE="', "Authorization: Hawk [redacted:pattern]"],
    ["Hawk curl escaped quotes", 'curl -H "Authorization: Hawk id=\\"dh37\\", mac=\\"6R4rV5iE\\"" https://api.example.com', 'curl -H "Authorization: Hawk [redacted:pattern]" https://api.example.com'],
    ["Negotiate raw", "Authorization: Negotiate YIIFegYGKwYBBQUCoIIFbjCCBWqgJDAiBgkqhkiC9xIBAgIGCSqGSIb3EgECAgYKKwYBBAGCNwICHg==", "Authorization: Negotiate [redacted:pattern]"],
    ["Negotiate quoted", 'headers: { Authorization: "Negotiate YIIFeg==", Accept: "*/*" }', 'headers: { Authorization: "Negotiate [redacted:pattern]", Accept: "*/*" }'],
    ["NTLM raw", "Authorization: NTLM TlRMTVNTUAADAAAAGAAYAHIAAAAYABgAigAAABQAFABAAAAADgAOAFQAAAAWABYAYgAAAAAAAACiAAAABYKIogUBKAoAAAAP", "Authorization: NTLM [redacted:pattern]"],
    ["Unknown scheme raw", "Authorization: CustomScheme part1=secretA part2=secretB", "Authorization: [redacted:pattern]"],
    ["Unknown scheme quoted", 'headers: { Authorization: "CustomScheme part1=secretA part2=secretB", Accept: "*/*" }', 'headers: { Authorization: "[redacted:pattern]", Accept: "*/*" }'],
    ["Multi-part Bearer in quotes", 'headers: { Authorization: "Bearer tok1 tok2", Accept: "*/*" }', 'headers: { Authorization: "Bearer [redacted:pattern]", Accept: "*/*" }'],
    ["Literal secret in backtick", 'headers: { Authorization: `Bearer hardcoded-secret-123`, Accept: "*/*" }', 'headers: { Authorization: `Bearer [redacted:pattern]`, Accept: "*/*" }'],
    ["Mixed literal+interp backtick", 'headers: { Authorization: `Bearer hardcoded-secret-${id}`, Accept: "*/*" }', 'headers: { Authorization: `Bearer [redacted:pattern]`, Accept: "*/*" }'],
    ["Mixed $VAR+literal in quotes", 'curl -H "Authorization: Bearer $API_TOKEN leaked-secret" https://api.example.com', 'curl -H "Authorization: Bearer [redacted:pattern]" https://api.example.com'],
    ["Non-header identifier suffix", 'const reAuthorization: string = "ok";', 'const reAuthorization: string = "ok";']
  ])("redacts only the secret value and preserves trailing code: %s", (_label, input, expected) => {
    expect(stripCredentials(input)).toBe(expected);
    // Redaction must be idempotent across repeated passes (e.g. model-facing then sink).
    expect(stripCredentialsAtSink(stripCredentials(input))).toBe(expected);
  });

  it("redacts multi-line folded and backtick header values without eating subsequent headers or sibling JS properties", () => {
    const foldedDigest = [
      'Authorization: Digest username="Mufasa",',
      '  realm="http-auth@example.org",',
      '  response="6629fae49393a05397450978507c4ef1"',
      "Content-Type: application/json"
    ].join("\n");
    expect(stripCredentials(foldedDigest)).toBe("Authorization: Digest [redacted:pattern]\nContent-Type: application/json");

    const foldedAws4 = [
      "Authorization: AWS4-HMAC-SHA256",
      "  Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,",
      "  SignedHeaders=host;x-amz-date,",
      "  Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024",
      "Host: s3.amazonaws.com"
    ].join("\n");
    expect(stripCredentials(foldedAws4)).toBe("Authorization: [redacted:pattern]\nHost: s3.amazonaws.com");

    const multilineBacktick = 'headers: { Authorization: `Digest username="Mufasa",\n  response="6629fae4"`, Accept: "*/*" }';
    expect(stripCredentials(multilineBacktick)).toBe('headers: { Authorization: `Digest [redacted:pattern]`, Accept: "*/*" }');

    const multilineJsObject = 'const headers = {\n  Authorization: authHeader,\n  "content-type": "application/json",\n};';
    expect(stripCredentials(multilineJsObject)).toBe('const headers = {\n  Authorization: [redacted:pattern],\n  "content-type": "application/json",\n};');
  });

  it("keeps credentialSafeCut retreats bounded to the token instead of retreating through trailing code", () => {
    const line = 'const res = fetch(u, { headers: { Authorization: "Bearer secret-token-123", "content-type": "application/json" }, body });';
    const insideToken = line.indexOf("token-123");
    const afterToken = line.indexOf('"content-type"') + 5;
    expect(credentialSafeCut(line, insideToken)).toBe(line.indexOf("Authorization"));
    expect(credentialSafeCut(line, afterToken)).toBe(afterToken);
  });

  it("keeps persisted JSON payloads valid when sink redaction encounters Authorization headers", () => {
    const payloads = [
      { text: "Authorization: Bearer secret-token-123\nContent-Type: application/json", secret: "secret-token-123", keep: "Content-Type: application/json" },
      { text: 'line 1\nAuthorization: Digest username="Mufasa", response="6629fae4"\nContent-Type: application/json', secret: "6629fae4", keep: "Content-Type: application/json" },
      { text: 'line 1\nAuthorization: Digest username="Mufasa", response="6629fae4"', secret: "6629fae4", keep: "line 1" },
      { text: 'headers: { Authorization: "Digest username=\\"Mufasa\\", response=\\"6629fae4\\"", Accept: "*/*" }\nconst x = 1;', secret: "6629fae4", keep: 'Accept: "*/*"' },
      { text: 'const r = await fetch(u, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body });', secret: null, keep: "Bearer ${token}" },
      { text: "line 1\nAuthorization: AWS4-HMAC-SHA256\n  Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,\n  Signature=deadbeef1234\nHost: s3.amazonaws.com", secret: "deadbeef1234", keep: "Host: s3.amazonaws.com" }
    ];
    for (const payload of payloads) {
      const embeddedJson = JSON.stringify([{ path: "src/client.ts", text: payload.text }], null, 2);
      const redactedWrapper = stripCredentialsAtSink({ prompt: `prefix\n${embeddedJson}\nsuffix` });
      const extracted = redactedWrapper.prompt.slice("prefix\n".length, -"\nsuffix".length);
      const parsed = JSON.parse(extracted) as Array<{ path: string; text: string }>;
      expect(parsed[0]!.path).toBe("src/client.ts");
      expect(parsed[0]!.text).toContain(payload.keep);
      if (payload.secret) expect(parsed[0]!.text).not.toContain(payload.secret);
    }
  });

  it("preserves compact JSON objects with following siblings across both model-facing and sink passes", () => {
    const alreadyMasked = {
      body: "line 1\nAuthorization: Digest [redacted:pattern]",
      path: "file.ts",
      startLine: 12
    };
    const compactMasked = JSON.stringify(alreadyMasked);
    expect(stripCredentials(compactMasked)).toBe(compactMasked);
    expect(stripCredentialsAtSink(compactMasked)).toBe(compactMasked);
    expect(JSON.parse(stripCredentials(compactMasked))).toEqual(alreadyMasked);
    expect(JSON.parse(stripCredentialsAtSink(compactMasked))).toEqual(alreadyMasked);

    const compactCases = [
      {
        input: { body: 'line 1\nAuthorization: Digest username="Mufasa", response="6629fae4"', path: "file.ts", startLine: 12 },
        expected: { body: "line 1\nAuthorization: Digest [redacted:pattern]", path: "file.ts", startLine: 12 }
      },
      {
        input: { body: "prefix Authorization: Negotiate YIIFeg==", path: "auth.ts", ok: true },
        expected: { body: "prefix Authorization: Negotiate [redacted:pattern]", path: "auth.ts", ok: true }
      },
      {
        input: {
          body: "line 1\nAuthorization: AWS4-HMAC-SHA256\n  Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,\n  Signature=deadbeef1234",
          path: "s3.ts",
          startLine: 4
        },
        expected: { body: "line 1\nAuthorization: [redacted:pattern]", path: "s3.ts", startLine: 4 }
      },
      {
        input: { body: 'HTTP 401 Authorization: Hawk id="dh37", mac="6R4rV5iE"', next: "keep-me", count: 2 },
        expected: { body: "HTTP 401 Authorization: Hawk [redacted:pattern]", next: "keep-me", count: 2 }
      },
      {
        input: { body: "line 1\nAuthorization: CustomScheme a=1 b=2", path: "custom.ts" },
        expected: { body: "line 1\nAuthorization: [redacted:pattern]", path: "custom.ts" }
      }
    ];
    for (const { input, expected } of compactCases) {
      const compact = JSON.stringify(input);
      const modelOut = stripCredentials(compact);
      const sinkOut = stripCredentialsAtSink(compact);
      expect(JSON.parse(modelOut)).toEqual(expected);
      expect(JSON.parse(sinkOut)).toEqual(expected);
      // Idempotency on the already-masked compact JSON.
      expect(stripCredentials(modelOut)).toBe(modelOut);
      expect(stripCredentialsAtSink(sinkOut)).toBe(sinkOut);
    }
  });

  it("scans many Authorization headers on one line in linear time", () => {
    const repeatedCompactJson = '{"h":"Authorization: Bearer [redacted:secret]"},'.repeat(5_000);
    const repeatedDelimited = "Authorization: Bearer [redacted:secret], ".repeat(5_000);
    const repeatedTokens = "Authorization: Bearer tok123, ".repeat(5_000);
    const started = Date.now();
    expect(stripCredentials(repeatedCompactJson)).toBe(repeatedCompactJson);
    expect(stripCredentials(repeatedDelimited)).toBe(repeatedDelimited);
    expect(stripCredentials(repeatedTokens)).toBe("Authorization: Bearer [redacted:pattern], ".repeat(5_000));
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
