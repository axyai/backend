/**
 * Who confirms that a person is a student. Axya never sees a document: a verifier runs its own form, and Axya keeps only the outcome (students.service.ts). A verifier names the person's verification by Axya's own reference (the student_verifications row id, a random id that says nothing about the person), so its answer can be matched to the account without any personal detail crossing either way.
 */

/** What a verifier says about one of its verifications. */
export interface VerifierOutcome {
  /** The verifier's own id for the verification. */
  providerRef: string;
  /** Axya's reference, as it was passed to the verifier's form; null when the verifier did not keep it. */
  reference: string | null;
  /** True only when the verifier confirmed the person is a student. */
  verified: boolean;
}

export interface StudentVerifier {
  /** Stored on the row, and named in the panel's numbers. */
  readonly name: string;
  /** Starts a verification for this reference: the address of the verifier's form for the person to open, or null when the verifier decides at once (the development verifier). */
  start(
    reference: string,
  ): Promise<{ url: string | null; outcome: VerifierOutcome | null }>;
  /** Looks a verification up by the verifier's own id, for its webhook or for the id the form hands back on its return address. */
  lookup(providerRef: string): Promise<VerifierOutcome>;
  /** Whether a webhook's body was signed by the verifier; false for a verifier that sends none. */
  signed(rawBody: Buffer, signature: string | undefined): boolean;
}

/** Thrown when the verifier cannot be asked or answers something unusable; the person is told to try again, never why in detail. */
export class VerifierError extends Error {
  constructor(readonly reason: 'unavailable' | 'refused' | 'unknown') {
    super(reason);
    this.name = 'VerifierError';
  }
}
