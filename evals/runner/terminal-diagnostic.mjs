import { redactThenTruncate } from '../../dist/telemetry/redaction.js';

// Validator errors can include untrusted input or paths; never emit raw credentials.
export function terminalDiagnostic(error) {
  const message = error instanceof Error ? error.message : 'Terminal validation failed';
  return redactThenTruncate(message, 500).replace(/[\s\p{Cc}]+/gu, ' ').trim() || 'Terminal validation failed';
}
