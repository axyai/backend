import {
  Injectable,
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../common/email/email.service';
import * as crypto from 'crypto';
import { sharedAttempts } from '../common/attempt-counter';
import {
  wrapEmailTemplate,
  otpCodeBlock,
} from '../common/email/email-template';

@Injectable()
export class OtpService {
  private static readonly MAX_FAILED_ATTEMPTS = 5;
  private static readonly LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
  private static readonly OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
  private static readonly RATE_LIMIT_MS = 20 * 1000; // 20 seconds
  /** Codes one address can be sent, over an hour and over a day, whoever asks: so nobody can fill a person's inbox, or spend Axya's mail, by asking again and again from many connections. */
  static readonly CODES_PER_ADDRESS = [
    { max: 5, windowMs: 60 * 60 * 1000 },
    { max: 10, windowMs: 24 * 60 * 60 * 1000 },
  ] as const;
  /** Codes one connection can ask for in an hour, to any addresses: so nobody can mail code after code to a list of strangers. */
  static readonly CODES_PER_CONNECTION = { max: 20, windowMs: 60 * 60 * 1000 };

  /** Wrong codes, counted across every copy of the server (common/attempt-counter.ts); replaced in tests. */
  attempts = sharedAttempts();

  constructor(
    private prisma: PrismaService,
    private email: EmailService,
  ) {}

  /**
   * Generate a cryptographically secure 6-digit OTP.
   * Uses Node.js crypto.randomInt which is CSPRNG-backed.
   */
  generateOtp(): string {
    return crypto.randomInt(100000, 999999).toString();
  }

  /** Takes one code from what a connection may ask for in an hour, or refuses with 429 and how long to wait. The controller calls it before anything else on the routes that send a code. */
  async takeSender(ip: string | undefined): Promise<void> {
    const { max, windowMs } = OtpService.CODES_PER_CONNECTION;
    const taken = await this.attempts.take(
      `otp-ip:${ip || 'unknown'}`,
      max,
      windowMs,
    );
    if (!taken.ok)
      throw OtpService.tooMany(
        'Too many codes were asked for from this connection.',
        taken.retryMs,
      );
  }

  /** A 429 with a sentence that says how long to wait. */
  static tooMany(sentence: string, retryMs: number): HttpException {
    const minutes = Math.max(1, Math.ceil(retryMs / 60_000));
    const wait =
      minutes >= 90
        ? `${Math.ceil(minutes / 60)} hours`
        : minutes === 1
          ? 'a minute'
          : `${minutes} minutes`;
    return new HttpException(
      {
        statusCode: 429,
        code: 'rate_limited',
        retry_after: Math.ceil(retryMs / 1000),
        message: `${sentence} Try again in ${wait}.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  async sendOtp(
    email: string,
    purpose: 'login' | 'register',
    data?: any,
  ): Promise<void> {
    const rateLimitKey = `${purpose}:${email}`;

    // Rate limiting: one code to an address every twenty seconds, across every copy of the server.
    const sent = await this.attempts.take(
      `otp-send:${rateLimitKey}`,
      1,
      OtpService.RATE_LIMIT_MS,
    );
    if (!sent.ok) {
      throw new BadRequestException({
        message: 'Rate limit exceeded',
        secondsRemaining: Math.max(1, Math.ceil(sent.retryMs / 1000)),
      });
    }

    // Then the longer limits on one address, counted for sign-in and sign-up together.
    for (const { max, windowMs } of OtpService.CODES_PER_ADDRESS) {
      const capped = await this.attempts.take(
        `otp-mail:${windowMs}:${email.toLowerCase()}`,
        max,
        windowMs,
      );
      if (!capped.ok)
        throw OtpService.tooMany(
          'Too many codes have been sent to this address.',
          capped.retryMs,
        );
    }

    const otp = this.generateOtp();

    // Delete ALL existing OTPs for this email+purpose before creating new one.
    // This ensures only one valid OTP exists at a time and prevents table bloat.
    await this.prisma.otp.deleteMany({
      where: { email, purpose },
    });

    // The count of wrong codes is kept when a new code is sent. Asking for a code is public and takes only the address, so starting the count over here would give whoever asks five more guesses every twenty seconds; the count ends with a right code, or fifteen minutes after the last wrong one.

    // Store new OTP
    await this.prisma.otp.create({
      data: {
        email,
        otp,
        purpose,
        data: data ? JSON.stringify(data) : null,
      },
    });

    // Send email
    const isLogin = purpose === 'login';
    const subject = isLogin ? 'Your Login Code' : 'Your Verification Code';
    const heading = isLogin
      ? 'Your login code is'
      : 'Your verification code is';
    const text = isLogin
      ? `Your login code is: ${otp}. It will expire in 10 minutes.`
      : `Your verification code is: ${otp}. It will expire in 10 minutes.`;

    const html = wrapEmailTemplate({
      preheader: `Your Axya code is ${otp}`,
      content: `
        <h1 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 600; color: #e5e5e5; text-align: center;">${heading}</h1>
        ${otpCodeBlock(otp)}
        <p style="margin: 0 0 8px 0; font-size: 14px; color: #999999; text-align: center;">This code expires in 10 minutes.</p>
        <p style="margin: 0; font-size: 13px; color: #666666; text-align: center;">If you didn&rsquo;t request this, you can safely ignore this email.</p>
      `,
    });

    // Outside production the mail service writes the message to the log instead of sending it, and the code is read from there.
    const handled = await this.email.send({ to: email, subject, text, html });
    if (!handled) {
      throw new Error('Failed to send verification email');
    }
  }

  async verifyOtp(
    email: string,
    otp: string,
    purpose: 'login' | 'register',
  ): Promise<{ valid: boolean; data?: any }> {
    const rateLimitKey = `${purpose}:${email}`;

    // Brute-force protection: the guess is counted before the code is looked at, in one step across every copy, so guesses sent all at once cannot all slip under the limit; a right code clears the count.
    const taken = await this.attempts.take(
      `otp:${rateLimitKey}`,
      OtpService.MAX_FAILED_ATTEMPTS,
      OtpService.LOCKOUT_DURATION_MS,
    );
    if (!taken.ok) {
      const minutesLeft = Math.max(1, Math.ceil(taken.retryMs / 60000));
      throw new BadRequestException(
        `Too many failed attempts. Please try again in ${minutesLeft} minutes.`,
      );
    }

    // Find the OTP record
    const otpRecord = await this.prisma.otp.findFirst({
      where: { email, purpose, otp },
      orderBy: { created_at: 'desc' },
    });

    if (!otpRecord) return { valid: false };

    // Check if OTP is expired (10 minutes)
    const now = new Date();
    const expiryTime = new Date(
      otpRecord.created_at.getTime() + OtpService.OTP_EXPIRY_MS,
    );

    if (now > expiryTime) {
      // Delete expired OTP
      await this.prisma.otp
        .delete({ where: { id: otpRecord.id } })
        .catch(() => {});
      return { valid: false };
    }

    // OTP is valid — delete it immediately to prevent replay attacks.
    // This is the CRITICAL fix: OTPs are single-use only.
    await this.prisma.otp.deleteMany({ where: { email, purpose } });

    // Clear failed attempts on success
    await this.attempts.clear(`otp:${rateLimitKey}`);

    // Parse data if it exists
    const parsedData = otpRecord.data ? JSON.parse(otpRecord.data) : undefined;

    return { valid: true, data: parsedData };
  }
}
