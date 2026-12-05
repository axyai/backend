import {
  Injectable,
  Optional,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDto, VerifyRegistrationDto } from './dto/register.dto';
import {
  LoginDto,
  VerifyLoginDto,
  VerifyTwoFactorDto,
  CheckUsernameDto,
} from './dto/login.dto';
import {
  LoginResponse,
  TokenResponse,
  JwtPayload,
  TwoFactorChallenge,
} from './interfaces/auth.interface';
import { OtpService } from './otp.service';
import { TwoFactorService } from './two-factor.service';
import { AccessPolicyService } from './access-policy.service';
import { Request } from 'express';
import { AccountSuspended } from './suspension';
import { NotificationTriggers } from '../notifications/notification-triggers.service';

/** Refresh tokens are stored as this hash, never as issued, so reading the table does not hand out working tokens. */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Matches a refresh token's row whether it was stored hashed (now) or as issued (rows written before hashing; they expire within 30 days and this second form can go then). */
function storedAs(token: string): { in: string[] } {
  return { in: [hashRefreshToken(token), token] };
}

/** How long the email step of a two-factor sign-in stays good. */
const TWO_FACTOR_CHALLENGE_SECONDS = 300;

const START_AGAIN = 'That sign-in ran out. Start again with your email.';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private otpService: OtpService,
    private twoFactorService: TwoFactorService,
    /** Who may sign up and sign in: a platform setting the root administrator changes in the panel (access-policy.service.ts). */
    private accessPolicy: AccessPolicyService,
    /** Tells the person about a sign-in from a new device (notifications/; always on). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {}

  async checkUsername(
    checkUsernameDto: CheckUsernameDto,
  ): Promise<{ available: boolean }> {
    const { username } = checkUsernameDto;
    const existingUser = await this.prisma.user.findUnique({
      where: { username },
    });
    return { available: !existingUser };
  }

  async initiateRegistration(
    registerDto: RegisterDto,
  ): Promise<{ message: string }> {
    const { email, username, full_name } = registerDto;

    await this.accessPolicy.assertAllowed(email);

    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [{ email }, { username }],
      },
    });

    if (existingUser) {
      if (existingUser.email === email) {
        throw new ConflictException(
          'User with this email already exists. Please login instead.',
        );
      }
      if (existingUser.username === username) {
        throw new ConflictException('Username is already taken');
      }
    }

    await this.otpService.sendOtp(email, 'register', {
      username,
      full_name,
      email,
    });

    return { message: 'Verification code sent to your email' };
  }

  async verifyRegistration(
    verifyRegistrationDto: VerifyRegistrationDto,
    req: Request,
  ): Promise<LoginResponse> {
    const { email, username, full_name, otp } = verifyRegistrationDto;

    // Verify OTP (single-use — deleted on success by OtpService)
    const otpResult = await this.otpService.verifyOtp(email, otp, 'register');
    if (!otpResult.valid) {
      throw new UnauthorizedException('Invalid or expired verification code');
    }

    // Double-check OTP data integrity
    const otpData = otpResult.data;
    if (
      otpData.email !== email ||
      otpData.username !== username ||
      otpData.full_name !== full_name
    ) {
      throw new BadRequestException('Registration data mismatch');
    }

    // Final race-condition check
    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [{ email }, { username }],
      },
    });
    if (existingUser) {
      throw new ConflictException(
        'User with this email or username already exists',
      );
    }

    // Create user
    const user = await this.prisma.user.create({
      data: { email, username, full_name },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        subscription_tier: true,
        subscription_status: true,
        created_at: true,
        updated_at: true,
        last_login_at: true,
      },
    });

    // A new account gets its tokens the same way a sign-in does, so there is one place that mints them.
    const tokens = await this.generateTokens(user, req);

    return { user, ...tokens };
  }

  async initiateLogin(loginDto: LoginDto): Promise<{ message: string }> {
    const { email } = loginDto;

    await this.accessPolicy.assertAllowed(email);

    // Check if user exists
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      throw new UnauthorizedException(
        'No account found with this email. Please sign up first.',
      );
    }
    // Before any code is mailed: a suspended account is told so, and where to write.
    if (user.suspended_at) throw new AccountSuspended();

    // Send OTP (this will automatically delete any existing OTP for this email/purpose)
    await this.otpService.sendOtp(email, 'login');

    return { message: 'Login code sent to your email' };
  }

  async verifyLogin(
    verifyLoginDto: VerifyLoginDto,
    req: Request,
  ): Promise<LoginResponse | TwoFactorChallenge> {
    const { email, otp } = verifyLoginDto;

    // Verify OTP
    const otpResult = await this.otpService.verifyOtp(email, otp, 'login');
    if (!otpResult.valid) {
      throw new UnauthorizedException('Invalid or expired login code');
    }

    // Find user
    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    if (user.suspended_at) throw new AccountSuspended();

    // An account with two-factor on gets no session from the email code alone: it gets a short-lived challenge to answer with its authenticator.
    const security = await this.prisma.userSecurity.findUnique({
      where: { user_id: user.id },
      select: { two_factor_enabled: true, two_factor_secret: true },
    });
    if (security?.two_factor_enabled && security.two_factor_secret) {
      return {
        two_factor_required: true,
        challenge_token: this.jwtService.sign(
          { sub: user.id, typ: 'two_factor', jti: randomUUID() },
          { expiresIn: TWO_FACTOR_CHALLENGE_SECONDS },
        ),
        expires_in: TWO_FACTOR_CHALLENGE_SECONDS,
      };
    }

    return this.completeLogin(user, req);
  }

  /** The second step of a sign-in with two-factor on: the challenge from the email step, answered with an authenticator code or a backup code (each backup code works once). */
  async verifyTwoFactor(
    dto: VerifyTwoFactorDto,
    req: Request,
  ): Promise<LoginResponse> {
    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify<JwtPayload>(dto.challenge_token);
    } catch {
      throw new UnauthorizedException(START_AGAIN);
    }
    if (payload.typ !== 'two_factor' || !payload.jti) {
      throw new UnauthorizedException(START_AGAIN);
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    const security = user
      ? await this.prisma.userSecurity.findUnique({
          where: { user_id: user.id },
        })
      : null;
    if (!user || !security?.two_factor_enabled || !security.two_factor_secret) {
      throw new UnauthorizedException(START_AGAIN);
    }
    if (user.suspended_at) throw new AccountSuspended();

    const code = dto.code.trim();
    // Counted for the account, across challenges and copies, before the code is looked at (two-factor.service.ts).
    const valid = await this.twoFactorService.tryCode(user.id, async () => {
      if (/^\d{6}$/.test(code))
        return this.twoFactorService.verifyToken(
          security.two_factor_secret!,
          code,
        );
      if (!this.twoFactorService.verifyBackupCode(code, security.backup_codes))
        return false;
      // The code is spent in the same statement that checks it is still there, so two requests with one code cannot both pass.
      const remaining = this.twoFactorService.removeBackupCode(
        code,
        security.backup_codes,
      );
      const spent = await this.prisma.userSecurity.updateMany({
        where: {
          user_id: user.id,
          backup_codes: { equals: security.backup_codes },
        },
        data: { backup_codes: remaining },
      });
      return spent.count === 1;
    });

    if (!valid) {
      throw new UnauthorizedException(
        'That code is not right. Check your authenticator app and try again.',
      );
    }

    // The challenge is spent: a second use of it, on this copy or another, is refused even inside its five minutes.
    if (
      !(await this.twoFactorService.spendChallenge(
        payload.jti,
        TWO_FACTOR_CHALLENGE_SECONDS,
      ))
    )
      throw new UnauthorizedException(START_AGAIN);
    return this.completeLogin(user, req);
  }

  /** The end of every sign-in: stamps the time, opens a session, and hands out its tokens. */
  private async completeLogin(
    user: {
      id: string;
      email: string;
      username: string;
      full_name: string;
      avatar_url: string | null;
      subscription_tier: string;
      subscription_status: string;
    },
    req: Request,
  ): Promise<LoginResponse> {
    await this.prisma.user.update({
      where: { id: user.id },
      data: { last_login_at: new Date() },
    });

    const tokens = await this.generateTokens(user, req);
    const agent = req.headers['user-agent'] || null;
    const device = this.parseUserAgent(agent ?? '');
    void this.notify?.signedIn({
      userId: user.id,
      userAgent: agent,
      ip: req.ip || null,
      browser: device.browser,
      os: device.os,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        full_name: user.full_name,
        avatar_url: user.avatar_url,
        subscription_tier: user.subscription_tier,
        subscription_status: user.subscription_status,
      },
      ...tokens,
    };
  }

  async refreshToken(
    refreshToken: string,
    req: Request,
  ): Promise<TokenResponse> {
    // Find refresh token
    const tokenRecord = await this.prisma.refreshToken.findFirst({
      where: {
        token: storedAs(refreshToken),
        is_revoked: false,
        expires_at: {
          gt: new Date(),
        },
      },
      include: {
        user: true,
      },
    });

    if (!tokenRecord) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
    if (tokenRecord.user.suspended_at) throw new AccountSuspended();

    // Revoke the old token in one conditional statement: of two refreshes with one token at once, only the one that revokes it gets a new pair.
    const revoked = await this.prisma.refreshToken.updateMany({
      where: { id: tokenRecord.id, is_revoked: false },
      data: { is_revoked: true },
    });
    if (revoked.count !== 1) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // The new pair belongs to the session the old one did. A token whose session was ended is already revoked, so it never reaches here.
    return this.generateTokens(tokenRecord.user, req, tokenRecord.session_id);
  }

  // ─── Logout ───────────────────────────────────────────────────────

  /** Signing out ends the session: its refresh tokens are revoked and its row is removed, so its access token stops working at once. */
  async logout(
    userId: string,
    refreshTokenRaw: string,
    sessionId?: string | null,
  ): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: {
        user_id: userId,
        token: storedAs(refreshTokenRaw),
      },
      data: {
        is_revoked: true,
      },
    });
    if (!sessionId) return;
    await this.prisma.refreshToken.updateMany({
      where: { user_id: userId, session_id: sessionId, is_revoked: false },
      data: { is_revoked: true },
    });
    await this.prisma.userSession.deleteMany({
      where: { id: sessionId, user_id: userId },
    });
  }

  // ─── Token Validation ─────────────────────────────────────────────

  async validateRefreshToken(
    rawToken: string,
    userId: string,
  ): Promise<boolean> {
    const record = await this.prisma.refreshToken.findFirst({
      where: {
        token: storedAs(rawToken),
        user_id: userId,
        is_revoked: false,
        expires_at: {
          gt: new Date(),
        },
      },
    });
    return !!record;
  }

  // ─── Core Token Generation ────────────────────────────────────────

  /**
   * Mints an access and a refresh token for one session. A sign-in opens a new session; a refresh passes the session its old token belonged to and stays in it. Both tokens carry the session's id (`sid`), and the refresh token's row points at it, so ending the session ends both.
   */
  async generateTokens(
    user: { id: string; email: string; username: string },
    req: Request,
    sessionId?: string | null,
  ): Promise<TokenResponse> {
    const session = await this.openSession(user.id, req, sessionId);

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      username: user.username,
      sid: session.id,
    };

    const accessToken = this.jwtService.sign(
      { ...payload, typ: 'access', jti: randomUUID() },
      {
        expiresIn: 604800, // 7 days in seconds (process.env.JWT_EXPIRATION)
      },
    );
    const refreshToken = this.jwtService.sign(
      { ...payload, typ: 'refresh', jti: randomUUID() },
      {
        expiresIn: 2592000, // 30 days in seconds (process.env.JWT_REFRESH_EXPIRATION)
      },
    );

    await this.saveRefreshToken(refreshToken, user.id, req, session.id);

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: 604800, // 7 days in seconds
    };
  }

  async saveRefreshToken(
    token: string,
    userId: string,
    req: Request,
    sessionId?: string | null,
  ): Promise<void> {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // 30 days

    await this.prisma.refreshToken.create({
      data: {
        token: hashRefreshToken(token),
        user_id: userId,
        expires_at: expiresAt,
        user_agent: req.headers['user-agent'] || null,
        ip_address: req.ip || null,
        session_id: sessionId ?? null,
      },
    });
  }

  async revokeRefreshToken(token: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { token: storedAs(token) },
      data: { is_revoked: true },
    });
  }

  // ─── Session Management ───────────────────────────────────────────

  /**
   * The session a new pair of tokens belongs to: the one named (a refresh), which must still exist for this person, or a new one when none is named (a sign-in, or a token from before tokens named their session). Each sign-in is its own session, so two browsers behind one address are two rows that can be ended one at a time.
   */
  async openSession(
    userId: string,
    req: Request,
    sessionId?: string | null,
  ): Promise<{ id: string }> {
    const userAgent = req.headers['user-agent'] || '';
    const ipAddress =
      req.ip ||
      req.headers['x-forwarded-for']?.toString().split(',')[0] ||
      null;

    if (sessionId) {
      const kept = await this.prisma.userSession.updateMany({
        where: { id: sessionId, user_id: userId },
        data: { last_active: new Date(), ip_address: ipAddress },
      });
      if (kept.count === 1) return { id: sessionId };
      // The session was ended while its token was being refreshed: the refresh ends with it rather than opening a new session the person never signed in to.
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const { browser, os, deviceName } = this.parseUserAgent(userAgent);
    const session = await this.prisma.userSession.create({
      data: {
        user_id: userId,
        device_name: deviceName,
        browser,
        os,
        ip_address: ipAddress,
        location: null,
      },
    });
    return { id: session.id };
  }

  private parseUserAgent(userAgent: string): {
    browser: string | null;
    os: string | null;
    deviceName: string | null;
  } {
    if (!userAgent) {
      return { browser: null, os: null, deviceName: null };
    }

    let browser: string | null = null;
    let os: string | null = null;

    // Detect browser (order matters — check more specific first)
    if (userAgent.includes('Firefox')) browser = 'Firefox';
    else if (userAgent.includes('Edg/')) browser = 'Edge';
    else if (userAgent.includes('Chrome')) browser = 'Chrome';
    else if (userAgent.includes('Safari')) browser = 'Safari';
    else if (userAgent.includes('Opera') || userAgent.includes('OPR'))
      browser = 'Opera';

    // Detect OS
    if (userAgent.includes('Windows')) os = 'Windows';
    else if (userAgent.includes('Mac OS X')) os = 'macOS';
    else if (userAgent.includes('Android')) os = 'Android';
    else if (
      userAgent.includes('iOS') ||
      userAgent.includes('iPhone') ||
      userAgent.includes('iPad')
    )
      os = 'iOS';

    const deviceName = browser && os ? `${os} - ${browser}` : null;

    return { browser, os, deviceName };
  }
}
