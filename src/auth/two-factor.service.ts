import {
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as speakeasy from 'speakeasy';
import * as QRCode from 'qrcode';
import * as crypto from 'crypto';
import { openSecret, sealSecret } from '../ai/ai-secrets';
import { sharedAttempts } from '../common/attempt-counter';

/** Codes one account may try (authenticator or backup, at sign-in or in settings) before it waits; the wait is counted from the last code tried. */
export const SECOND_FACTOR_TRIES = 5;
export const SECOND_FACTOR_WAIT_MS = 15 * 60_000;

/** The marker a sealed authenticator secret starts with (ai-secrets.ts's format). A stored value without it was written before secrets were sealed and is read as it is. */
const SEALED_PREFIX = 'v1.';

/** The key authenticator secrets are sealed under: derived from AI_KEY_SECRET, the server's secret for what it stores sealed, with its own label so it is not the key that seals model keys. Null when that secret is missing or shorter than 32 characters. */
export function twoFactorSealingKey(
  secret: string | undefined | null,
): Buffer | null {
  if (!secret || secret.length < 32) return null;
  return crypto
    .createHash('sha256')
    .update(`axya-two-factor-secret:${secret}`)
    .digest();
}

/** A backup code as it was issued: upper case, with the spaces and dashes a person may type removed. */
export function normalizeBackupCode(code: string): string {
  return code.replace(/[\s-]+/g, '').toUpperCase();
}

@Injectable()
export class TwoFactorService {
  constructor(private readonly config: ConfigService) {}

  /** Codes tried, counted for each account across every copy of the server (common/attempt-counter.ts); replaced in tests. */
  attempts = sharedAttempts();

  /** Tries one code for an account: counts the try before `check` runs (so codes sent all at once are all counted), refuses with 429 and the wait once SECOND_FACTOR_TRIES have been tried, and forgets the count when the code is right. The one rule for every place a second-factor code is taken: sign-in, turning two-factor on or off, and new backup codes. */
  async tryCode(
    userId: string,
    check: () => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const key = `2fa:${userId}`;
    const taken = await this.attempts.take(
      key,
      SECOND_FACTOR_TRIES,
      SECOND_FACTOR_WAIT_MS,
    );
    if (!taken.ok) {
      const minutes = Math.max(1, Math.ceil(taken.retryMs / 60_000));
      throw new HttpException(
        {
          statusCode: 429,
          code: 'rate_limited',
          retry_after: Math.ceil(taken.retryMs / 1000),
          message: `Too many wrong codes. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const right = await check();
    if (right) await this.attempts.clear(key);
    return right;
  }

  /** True the first time it is called for a sign-in challenge (by its id) on any copy, false after: a challenge opens one session. */
  async spendChallenge(id: string, seconds: number): Promise<boolean> {
    return (await this.attempts.take(`2fa-challenge:${id}`, 1, seconds * 1000))
      .ok;
  }

  private key(): Buffer | null {
    return twoFactorSealingKey(this.config.get<string>('AI_KEY_SECRET'));
  }

  /**
   * The form an authenticator secret is stored in: sealed (AES-256-GCM), so reading the table does not hand out working codes. Without a sealing secret the server refuses in production and stores the secret as it is anywhere else, so two-factor can still be tried on a development machine.
   */
  sealForStorage(secret: string): string {
    const key = this.key();
    if (key) return sealSecret(secret, key);
    if (this.config.get<string>('NODE_ENV') === 'production') {
      throw new ServiceUnavailableException(
        'Two-factor sign-in cannot be set up on this server yet.',
      );
    }
    return secret;
  }

  /** The authenticator secret behind a stored value, or null when it was sealed and cannot be opened. */
  private open(stored: string): string | null {
    if (!stored.startsWith(SEALED_PREFIX)) return stored;
    const key = this.key();
    return key ? openSecret(stored, key) : null;
  }

  /**
   * Generate a secret for TOTP authentication
   */
  generateSecret(email: string) {
    const secret = speakeasy.generateSecret({
      name: `Axya (${email})`,
      issuer: 'Axya',
      length: 32,
    });

    return {
      secret: secret.base32,
      otpauth_url: secret.otpauth_url,
    };
  }

  /**
   * Generate QR code as data URL
   */
  async generateQRCode(otpauth_url: string): Promise<string> {
    try {
      return await QRCode.toDataURL(otpauth_url);
    } catch (error) {
      throw new Error('Failed to generate QR code', { cause: error });
    }
  }

  /**
   * Checks a six-digit code against a stored authenticator secret (sealed or not). One time step either side of now is accepted, for a clock that is a little off.
   */
  verifyToken(stored: string, token: string): boolean {
    const secret = this.open(stored);
    if (!secret) return false;
    return speakeasy.totp.verify({
      secret,
      encoding: 'base32',
      token,
      window: 1,
    });
  }

  /**
   * Generate backup codes
   */
  generateBackupCodes(count: number = 8): string[] {
    const codes: string[] = [];
    for (let i = 0; i < count; i++) {
      // Generate 8-character alphanumeric code
      const code = crypto.randomBytes(4).toString('hex').toUpperCase();
      codes.push(code);
    }
    return codes;
  }

  /**
   * Hash backup codes for storage
   */
  hashBackupCodes(codes: string[]): string[] {
    return codes.map((code) =>
      crypto.createHash('sha256').update(code).digest('hex'),
    );
  }

  /**
   * Verify a backup code
   */
  verifyBackupCode(code: string, hashedCodes: string[]): boolean {
    const hashedInput = crypto
      .createHash('sha256')
      .update(normalizeBackupCode(code))
      .digest('hex');
    return hashedCodes.includes(hashedInput);
  }

  /**
   * Remove a used backup code
   */
  removeBackupCode(code: string, hashedCodes: string[]): string[] {
    const hashedInput = crypto
      .createHash('sha256')
      .update(normalizeBackupCode(code))
      .digest('hex');
    return hashedCodes.filter((hash) => hash !== hashedInput);
  }
}
