/**
 * SheerID, the student verifier in production. The person fills in SheerID's hosted form for Axya's program (name, school, and, only when the school's records cannot confirm it, a document SheerID reviews); Axya never receives any of it. The form's address carries Axya's reference as the metadata key `axya_ref`, which the program must be told to keep (Metadata Tracking, required). SheerID then calls the webhook (`POST /students/webhook/sheerid`) with the verification's id, signed with the account's Secret Token as the lowercase hex HMAC-SHA256 of the raw body in `X-SheerID-Signature`, and sends the person back to the program's redirect address with the same id, which the settings page hands to `POST /students/confirm`. Either way the outcome is read from SheerID itself (`GET /rest/v2/verification/{id}/details` with the access token), never taken from the request.
 */
import axios from 'axios';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  VerifierError,
  type StudentVerifier,
  type VerifierOutcome,
} from './student-verifier';

export const SHEERID_BASE = 'https://services.sheerid.com';
/** The metadata key the form's address carries Axya's reference in. */
export const REFERENCE_KEY = 'axya_ref';

export interface SheerIdSettings {
  programId: string;
  accessToken: string;
  webhookSecret: string;
  base?: string;
}

/** Whether `signature` is the lowercase hex HMAC-SHA256 of `rawBody` under `secret`, compared in constant time. */
export function sheerIdSigned(
  secret: string,
  rawBody: Buffer,
  signature: string | undefined,
): boolean {
  if (!secret || !signature || !/^[0-9a-f]{64}$/i.test(signature.trim()))
    return false;
  const want = createHmac('sha256', secret).update(rawBody).digest();
  const have = Buffer.from(signature.trim().toLowerCase(), 'hex');
  return have.length === want.length && timingSafeEqual(have, want);
}

/** The outcome in a verification's details: verified only at the success step of this program. */
export function sheerIdOutcome(
  details: unknown,
  programId: string,
  providerRef: string,
): VerifierOutcome {
  const body = (details ?? {}) as {
    programId?: unknown;
    lastResponse?: { currentStep?: unknown; verificationId?: unknown };
    metadata?: Record<string, unknown> | null;
  };
  const step = body.lastResponse?.currentStep;
  const reference = body.metadata?.[REFERENCE_KEY];
  return {
    providerRef,
    reference: typeof reference === 'string' && reference ? reference : null,
    verified: body.programId === programId && step === 'success',
  };
}

export class SheerIdVerifier implements StudentVerifier {
  readonly name = 'sheerid';
  private readonly base: string;

  constructor(private readonly settings: SheerIdSettings) {
    this.base = settings.base ?? SHEERID_BASE;
  }

  start(reference: string) {
    const url = new URL(
      `/verify/${encodeURIComponent(this.settings.programId)}/`,
      this.base,
    );
    url.searchParams.set(REFERENCE_KEY, reference);
    return Promise.resolve({ url: url.toString(), outcome: null });
  }

  async lookup(providerRef: string): Promise<VerifierOutcome> {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(providerRef))
      throw new VerifierError('unknown');
    try {
      const response = await axios.get<unknown>(
        `${this.base}/rest/v2/verification/${providerRef}/details`,
        {
          headers: { Authorization: `Bearer ${this.settings.accessToken}` },
          timeout: 15_000,
          maxContentLength: 1024 * 1024,
        },
      );
      return sheerIdOutcome(
        response.data,
        this.settings.programId,
        providerRef,
      );
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      if (status === 404) throw new VerifierError('unknown');
      if (status === 401 || status === 403) throw new VerifierError('refused');
      throw new VerifierError('unavailable');
    }
  }

  signed(rawBody: Buffer, signature: string | undefined): boolean {
    return sheerIdSigned(this.settings.webhookSecret, rawBody, signature);
  }
}
