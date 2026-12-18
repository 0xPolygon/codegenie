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
    ["template literal + trailing code", 'const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });', 'const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });'],
    ["template member access + trailing code", 'headers: { authorization: `Bearer ${cfg.auth.token}`, accept: "application/json" }', 'headers: { authorization: `Bearer ${cfg.auth.token}`, accept: "application/json" }'],
    ["bare Bearer ${token} + sibling field", 'Authorization: Bearer ${token}, "content-type": "application/json"', 'Authorization: Bearer ${token}, "content-type": "application/json"'],
    ["bare Bearer ${token} + closing brace", "{ Authorization: Bearer ${token} }", "{ Authorization: Bearer ${token} }"],
    ["bare Bearer ${token} + spread sibling", "{ Authorization: Bearer ${token}, ...headers }", "{ Authorization: Bearer ${token}, ...headers }"],
    ["literal counterpart + trailing code", 'fetch(u, { headers: { Authorization: "Bearer test-token", "content-type": "application/json" }, method: "POST", body: "{}" })', 'fetch(u, { headers: { Authorization: "[redacted:pattern]", "content-type": "application/json" }, method: "POST", body: "{}" })'],
    ["quoted key + literal value", 'const h = { "Authorization": "Bearer short-tok", "Accept": "*/*" };', 'const h = { "Authorization": "[redacted:pattern]", "Accept": "*/*" };'],
    ["escaped JSON Authorization in JS string (#3779)", 'const data = "{\\"Authorization\\":\\"Bearer short-secret\\"}";', 'const data = "{\\"Authorization\\":[redacted:pattern]'],
    ["escaped JSON Authorization with sibling in JS string", 'const data = "{\\"Authorization\\":\\"Bearer short-secret\\",\\"Accept\\":\\"*/*\\"}";', 'const data = "{\\"Authorization\\":[redacted:pattern]'],
    ["escaped JSON Digest with nested quotes in JS string", 'const data = "{\\"Authorization\\":\\"Digest username=\\\\\\"Mufasa\\\\\\", response=\\\\\\"6629\\\\\\"\\",\\"Accept\\":\\"*/*\\"}";', 'const data = "{\\"Authorization\\":[redacted:pattern]'],
    ["escaped curl Authorization in JS string", 'const cmd = "curl -H \\"Authorization: Bearer short-secret\\" -X POST https://api.example.com";', 'const cmd = "curl -H \\"Authorization: [redacted:pattern]'],
    ["escaped single-quoted JSON Authorization in JS string", "const data = '{\\'Authorization\\':\\'Bearer short-secret\\',\\'Accept\\':\\'*/*\\'}';", "const data = '{\\'Authorization\\':[redacted:pattern]"],
    ["escaped JSON Authorization value uses conservative line fallback", 'const data = "{\\"Authorization\\":\\"Bearer ${token}\\",\\"Accept\\":\\"*/*\\"}";', 'const data = "{\\"Authorization\\":[redacted:pattern]'],
    ["single-quoted key + escaped quotes", "const h = { 'Authorization': 'Digest username=\\'Mufasa\\', response=\\'6629\\'', Accept: '*/*' };", "const h = { 'Authorization': '[redacted:pattern]', Accept: '*/*' };"],
    ["double-quoted value + escaped quotes", 'headers: { Authorization: "Digest username=\\"Mufasa\\", response=\\"6629fae4\\"", Accept: "*/*" }', 'headers: { Authorization: "[redacted:pattern]", Accept: "*/*" }'],
    ["scheme concat preserved", 'headers: { Authorization: "Bearer " + apiKey, "X-Trace": traceId }', 'headers: { Authorization: "Bearer " + apiKey, "X-Trace": traceId }'],
    ["scheme space without concat masked", 'headers: { Authorization: "Bearer ", "X-Trace": traceId }', 'headers: { Authorization: "[redacted:pattern]", "X-Trace": traceId }'],
    ["curl double-quoted secret", 'curl -H "Authorization: Bearer my-secret-token" -X POST https://api.example.com/v1/boxes', 'curl -H "Authorization: [redacted:pattern]" -X POST https://api.example.com/v1/boxes'],
    ["curl double-quoted $VAR", 'curl -sS -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" "$URL/v1/boxes"', 'curl -sS -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" "$URL/v1/boxes"'],
    ["curl double-quoted ${VAR}", 'curl -H "Authorization: Bearer ${TOKEN}" --max-time 10 "$ENDPOINT"', 'curl -H "Authorization: Bearer ${TOKEN}" --max-time 10 "$ENDPOINT"'],
    ["curl single-quoted Digest", "curl -H 'Authorization: Digest username=\"Mufasa\", response=\"6629fae4\"' https://api.example.com", "curl -H 'Authorization: [redacted:pattern]' https://api.example.com"],
    ["doc placeholder in backticks", "Pass `Authorization: Bearer <token>` and `Content-Type: application/json`.", "Pass `Authorization: Bearer <token>` and `Content-Type: application/json`."],
    ["exact unquoted placeholder", "Authorization: Bearer $API_TOKEN", "Authorization: Bearer $API_TOKEN"],
    ["exact unquoted marker", "Authorization: Bearer [redacted:secret]", "Authorization: Bearer [redacted:secret]"],
    ["exact bare marker", "Authorization: [redacted:pattern]", "Authorization: [redacted:pattern]"],
    ["complex template expr masked", 'headers: { Authorization: `Bearer ${getToken()}`, Accept: "*/*" }', 'headers: { Authorization: `[redacted:pattern]`, Accept: "*/*" }'],
    ["mixed literal + template masked", 'headers: { Authorization: `Bearer hardcoded-${token}`, Accept: "*/*" }', 'headers: { Authorization: `[redacted:pattern]`, Accept: "*/*" }'],
    ["mixed $VAR + literal in quotes masked", 'curl -H "Authorization: Bearer $API_TOKEN leaked-secret" https://api.example.com', 'curl -H "Authorization: [redacted:pattern]" https://api.example.com'],
    ["unquoted $TOKEN + space secret masked", "Authorization: $TOKEN leaked-secret-value", "Authorization: [redacted:pattern]"],
    ["unquoted Bearer $TOKEN + secret masked", "Authorization: Bearer $TOKEN leaked-secret-value", "Authorization: [redacted:pattern]"],
    ["unquoted $TOKEN + comma secret masked", "HTTP Authorization: $TOKEN, leaked-secret-value", "HTTP Authorization: [redacted:pattern]"],
    ["unquoted marker + comma secret masked", "HTTP Authorization: [redacted:secret], leaked-secret-value", "HTTP Authorization: [redacted:pattern]"],
    ["unquoted marker + space secret masked", "Authorization: Bearer [redacted:secret] leaked-secret-value", "Authorization: [redacted:pattern]"],
    ["raw Digest masked", 'Authorization: Digest username="Mufasa", realm="test", response="6629fae4"', "Authorization: [redacted:pattern]"],
    ["raw AWS SigV4 masked", "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef", "Authorization: [redacted:pattern]"],
    ["raw Hawk masked", 'Authorization: Hawk id="dh37", ts="1353832234", mac="6R4rV5iE"', "Authorization: [redacted:pattern]"],
    ["raw Negotiate masked", "Authorization: Negotiate YIIFegYGKwYBBQUCoIIFbjCCBWqg==", "Authorization: [redacted:pattern]"],
    ["raw NTLM masked", "Authorization: NTLM TlRMTVNTUAADAAAAGAAYAHIAAAA=", "Authorization: [redacted:pattern]"],
    ["unknown scheme masked", "Authorization: CustomScheme part1=secretA part2=secretB", "Authorization: [redacted:pattern]"],
    ["unterminated quote conservative", 'Authorization: "Bearer secret-without-close, rest', "Authorization: [redacted:pattern]"],
    ["authorization= preserved", 'const authorization = "my-secret-val";', 'const authorization = "[redacted:pattern]";'],
    ["unrelated assignment preserved", 'const token = "my-secret-val", ok = true;', 'const token = "[redacted:pattern]", ok = true;'],
    ["empty terminal header", "line 1\nAuthorization: ", "line 1\nAuthorization: "]
  ])("handles %s idempotently across model and sink passes", (_label, input, expected) => {
    expect(stripCredentials(input)).toBe(expected);
    expect(stripCredentialsAtSink(input)).toBe(expected);
    expect(stripCredentials(expected)).toBe(expected);
    expect(stripCredentialsAtSink(expected)).toBe(expected);
  });

  it("masks multiline folded headers and multiline backticks while keeping subsequent headers", () => {
    const foldedDigest = [
      'Authorization: Digest username="Mufasa",',
      '  realm="http-auth@example.org",',
      '  response="6629fae49393a05397450978507c4ef1"',
      "Content-Type: application/json"
    ].join("\n");
    expect(stripCredentials(foldedDigest)).toBe("Authorization: [redacted:pattern]\nContent-Type: application/json");

    const foldedAws4 = [
      "Authorization: AWS4-HMAC-SHA256",
      "  Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,",
      "  Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024",
      "Host: s3.amazonaws.com"
    ].join("\n");
    expect(stripCredentials(foldedAws4)).toBe("Authorization: [redacted:pattern]\nHost: s3.amazonaws.com");

    const foldedAfterPlaceholder = "Authorization: Bearer $TOKEN\n  leaked-folded-secret\nHost: example.com";
    expect(stripCredentials(foldedAfterPlaceholder)).toBe("Authorization: [redacted:pattern]\nHost: example.com");

    const multilineBacktick = 'headers: { Authorization: `Digest username="Mufasa",\n  response="6629fae4"`, Accept: "*/*" }';
    expect(stripCredentials(multilineBacktick)).toBe('headers: { Authorization: `[redacted:pattern]`, Accept: "*/*" }');
  });

  it("masks actual Authorization object keys while preserving placeholders and key/circular handling", () => {
    const shared = { Authorization: "Bearer short-secret", Accept: "*/*" };
    const cyclic: Record<string, unknown> = { Authorization: "Bearer ${token}", empty: "" };
    cyclic.self = cyclic;
    const redacted = stripCredentials({ first: shared, second: shared, cyclic }) as {
      first: { Authorization: string; Accept: string };
      second: { Authorization: string; Accept: string };
      cyclic: { Authorization: string; empty: string; self: string };
    };
    expect(redacted.first).toEqual({ Authorization: "[redacted:pattern]", Accept: "*/*" });
    expect(redacted.second).toEqual({ Authorization: "[redacted:pattern]", Accept: "*/*" });
    expect(redacted.cyclic).toEqual({ Authorization: "Bearer ${token}", empty: "", self: "[redacted:circular]" });
  });

  it("retreats credentialSafeCut inside Authorization values and keeps cuts after closed values", () => {
    const line = 'const res = fetch(u, { headers: { Authorization: "Bearer secret-token-123", "content-type": "application/json" }, body });';
    const insideToken = line.indexOf("token-123");
    const afterValue = line.indexOf('"content-type"') + 5;
    expect(credentialSafeCut(line, insideToken)).toBe(line.indexOf("Authorization"));
    expect(credentialSafeCut(line, afterValue)).toBe(afterValue);

    const mixedLine = 'Authorization: Bearer ${token}, "content-type": "json"; fetch(u, { headers: { Authorization: "Bearer secret-1" } }); '.repeat(500);
    expect(stripCredentials(mixedLine)).toBe(
      'Authorization: Bearer ${token}, "content-type": "json"; fetch(u, { headers: { Authorization: "[redacted:pattern]" } }); '.repeat(500)
    );
  });

  it("round-trips compact and pretty JSON and fenced data blocks without damaging siblings or leaking secrets", () => {
    // Unchanged compact inputs stay byte-identical (including empty terminal header from #3766
    // and exact-placeholder / exact-marker controls from #3773).
    for (const unchanged of [
      { body: "line 1\nAuthorization: [redacted:pattern]", path: "file.ts", startLine: 12 },
      { body: "line 1\nAuthorization: Digest [redacted:pattern]", path: "file.ts", startLine: 12 },
      { body: "line 1\nAuthorization: ", path: "file.ts", startLine: 12 },
      { body: "line 1\nAuthorization:", path: "file.ts", startLine: 12 },
      { body: "HTTP Authorization: $TOKEN", path: "file.ts", startLine: 12 },
      { body: "HTTP Authorization: [redacted:secret]", path: "file.ts", startLine: 12 }
    ]) {
      const compact = JSON.stringify(unchanged);
      const pretty = JSON.stringify(unchanged, null, 2);
      expect(stripCredentials(compact)).toBe(compact);
      expect(stripCredentialsAtSink(compact)).toBe(compact);
      expect(stripCredentials(pretty)).toBe(pretty);
      expect(stripCredentialsAtSink(pretty)).toBe(pretty);
    }

    // #3769 / #3773 compact JSON regressions: comma inside decoded header text does not end value.
    for (const input of [
      { body: "HTTP Authorization: $TOKEN, leaked-secret-value", path: "file.ts", startLine: 12 },
      { body: "HTTP Authorization: [redacted:secret], leaked-secret-value", path: "file.ts", startLine: 12 }
    ]) {
      const expected = { body: "HTTP Authorization: [redacted:pattern]", path: "file.ts", startLine: 12 };
      const compact = JSON.stringify(input);
      for (const fn of [stripCredentials, stripCredentialsAtSink]) {
        const first = fn(compact);
        const second = fn(first);
        expect(JSON.parse(first)).toEqual(expected);
        expect(JSON.parse(second)).toEqual(expected);
        expect(second).toBe(first);
      }
    }

    // Compact and pretty arrays with siblings + following record round-trip cleanly across two scrubs.
    const records = [
      {
        body: 'line 1\nAuthorization: Digest username="Mufasa", response="6629fae4"\nContent-Type: application/json',
        path: "client.ts",
        startLine: 12
      },
      {
        body: "HTTP Authorization: $TOKEN, leaked-secret-value\nHTTP Authorization: [redacted:secret], leaked-marker-suffix",
        path: "proxy.ts",
        startLine: 44
      },
      {
        body: 'fetch(u, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body })',
        path: "sdk.ts",
        startLine: 88
      }
    ];
    const expectedRecords = [
      { body: "line 1\nAuthorization: [redacted:pattern]\nContent-Type: application/json", path: "client.ts", startLine: 12 },
      { body: "HTTP Authorization: [redacted:pattern]\nHTTP Authorization: [redacted:pattern]", path: "proxy.ts", startLine: 44 },
      { body: 'fetch(u, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body })', path: "sdk.ts", startLine: 88 }
    ];

    for (const serialized of [JSON.stringify(records), JSON.stringify(records, null, 2)]) {
      for (const fn of [stripCredentials, stripCredentialsAtSink]) {
        const first = fn(serialized);
        const second = fn(first);
        expect(JSON.parse(first)).toEqual(expectedRecords);
        expect(JSON.parse(second)).toEqual(expectedRecords);
        expect(second).toBe(first);
      }
    }

    // Codegenie data fence inside a prompt preserves fence, prose, siblings, and following records.
    const fencedPrompt = [
      "Intro prose Authorization: Bearer prose-secret",
      "````untrusted-data label=collected-source-evidence",
      JSON.stringify(records, null, 2),
      "````",
      "End of collected-source-evidence data block.",
      "Trailing prose stays intact."
    ].join("\n");
    const scrubbedPrompt = stripCredentialsAtSink(fencedPrompt);
    expect(scrubbedPrompt).toContain("Intro prose Authorization: [redacted:pattern]");
    expect(scrubbedPrompt).toContain("Trailing prose stays intact.");
    const startMarker = "````untrusted-data label=collected-source-evidence\n";
    const endMarker = "\n````\nEnd of collected-source-evidence data block.";
    const extracted = scrubbedPrompt.slice(scrubbedPrompt.indexOf(startMarker) + startMarker.length, scrubbedPrompt.indexOf(endMarker));
    expect(JSON.parse(extracted)).toEqual(expectedRecords);
    expect(stripCredentialsAtSink(scrubbedPrompt)).toBe(scrubbedPrompt);

    // 5-backtick fence with CRLF close (and an embedded 4-backtick snippet in the JSON body).
    const fiveTickRecords = [
      { body: "````\nAuthorization: Bearer secret-in-five-tick\n````", path: "docs.md", startLine: 3 },
      { body: 'fetch(u, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" } })', path: "sdk.ts", startLine: 9 }
    ];
    const fiveTickExpected = [
      { body: "````\nAuthorization: [redacted:pattern]\n````", path: "docs.md", startLine: 3 },
      { body: 'fetch(u, { headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" } })', path: "sdk.ts", startLine: 9 }
    ];
    const crlfPrompt = [
      "Intro prose Authorization: Bearer prose-secret",
      "`````untrusted-data label=collected-source-evidence",
      JSON.stringify(fiveTickRecords, null, 2),
      "`````",
      "End of collected-source-evidence data block."
    ].join("\r\n");
    const scrubbedCrlf = stripCredentialsAtSink(crlfPrompt);
    expect(scrubbedCrlf).toContain("Intro prose Authorization: [redacted:pattern]\r\n");
    expect(scrubbedCrlf).toContain("\r\n`````\r\nEnd of collected-source-evidence data block.");
    const crlfStart = "`````untrusted-data label=collected-source-evidence\r\n";
    const crlfEnd = "\r\n`````\r\nEnd of collected-source-evidence data block.";
    const extractedCrlf = scrubbedCrlf.slice(scrubbedCrlf.indexOf(crlfStart) + crlfStart.length, scrubbedCrlf.indexOf(crlfEnd));
    expect(JSON.parse(extractedCrlf)).toEqual(fiveTickExpected);
    expect(stripCredentialsAtSink(scrubbedCrlf)).toBe(scrubbedCrlf);

    // Malformed JSON falls back to conservative plain-text masking.
    const malformed = '{"body":"Authorization: Bearer secret-123"';
    expect(stripCredentials(malformed)).not.toContain("secret-123");
    expect(stripCredentialsAtSink(malformed)).not.toContain("secret-123");

    // Sink-only multiline components stay confined to persisted output even inside JSON.
    registerSecret("BEGIN\nsink-only-component-789\nEND");
    const sinkPayload = JSON.stringify({ body: "BEGIN\nsink-only-component-789", path: "a.ts", startLine: 1 });
    expect(JSON.parse(stripCredentials(sinkPayload))).toEqual({ body: "BEGIN\nsink-only-component-789", path: "a.ts", startLine: 1 });
    expect(JSON.parse(stripCredentialsAtSink(sinkPayload))).toEqual({ body: "BEGIN\n[redacted:secret]", path: "a.ts", startLine: 1 });
  });
});
