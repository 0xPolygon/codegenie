import { afterEach, expect, it } from 'vitest';
// @ts-expect-error Development-only ESM has no emitted types.
import { terminalDiagnostic } from '../evals/runner/terminal-diagnostic.mjs';

const { clearRegisteredSecretsForTests, registerSecret } = await import('../dist/' + 'telemetry/redaction.js');

afterEach(() => clearRegisteredSecretsForTests());

it('reports validator errors without exposing registered credentials or unbounded text', () => {
  registerSecret('private-validator-credential');
  const result = terminalDiagnostic(new Error(`model usage missing\nprivate-validator-credential ${'x'.repeat(800)}`));
  expect(result).toContain('model usage missing');
  expect(result).not.toContain('private-validator-credential');
  expect(result).not.toContain('\n');
  expect(result.length).toBeLessThanOrEqual(500);
});
