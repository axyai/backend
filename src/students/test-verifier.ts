/**
 * The development verifier: confirms at once, with no form and no service called, so student pricing can be built and tried on a development machine, as the test transcriber does for dictation (speech/test-transcriber.ts). It exists only outside production (students.service.ts decides, and this refuses on its own as well).
 */
import { randomUUID } from 'crypto';
import type { StudentVerifier, VerifierOutcome } from './student-verifier';

export const TEST_VERIFIER = 'test';

export class TestVerifier implements StudentVerifier {
  readonly name = TEST_VERIFIER;

  constructor(
    private readonly production = process.env.NODE_ENV === 'production',
  ) {
    if (production)
      throw new Error('The development verifier does not exist in production.');
  }

  start(reference: string) {
    const outcome: VerifierOutcome = {
      providerRef: `test-${randomUUID()}`,
      reference,
      verified: true,
    };
    return Promise.resolve({ url: null, outcome });
  }

  lookup(providerRef: string): Promise<VerifierOutcome> {
    return Promise.resolve({ providerRef, reference: null, verified: false });
  }

  signed(): boolean {
    return false;
  }
}
