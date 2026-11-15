import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../interfaces/auth.interface';
import { SuspendedToken } from '../suspension';

/** How stale a session's "last active" time may get before a request refreshes it. */
const SESSION_TOUCH_MS = 5 * 60_000;

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly production: boolean;

  constructor(
    private prisma: PrismaService,
    configService: ConfigService,
  ) {
    const secret = configService.get<string>('JWT_SECRET');
    if (!secret) {
      throw new Error('FATAL: JWT_SECRET environment variable is required.');
    }
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
    });
    this.production = configService.get<string>('NODE_ENV') === 'production';
  }

  async validate(payload: JwtPayload) {
    // Only an access token signs requests. A refresh token carries the same signature and would otherwise pass for 30 days, and a token minted before this claim existed is refused so its holder refreshes once and gets a typed pair.
    if (payload.typ !== 'access') {
      throw new UnauthorizedException('Sign in to continue.');
    }

    // A token without a session was minted before tokens belonged to one. Production refuses it, so its holder refreshes once and gets a pair that does; elsewhere it passes, for the sessions tests mint.
    if (!payload.sid && this.production) {
      throw new UnauthorizedException('Sign in to continue.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        username: true,
        full_name: true,
        avatar_url: true,
        bio: true,
        created_at: true,
        subscription_tier: true,
        subscription_status: true,
        suspended_at: true,
        // The token's own session, when it names one: no row means the session was ended, from this device or another.
        ...(payload.sid
          ? {
              sessions: {
                where: { id: payload.sid },
                select: { id: true, last_active: true },
              },
            }
          : {}),
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found or account deactivated');
    }

    const { sessions, suspended_at, ...person } = user as typeof user & {
      sessions?: { id: string; last_active: Date }[];
    };
    // A suspended account's sessions are ended when it is suspended; this refuses a token without a session (outside production) too.
    if (suspended_at) throw new SuspendedToken();
    if (!payload.sid) return { ...person, session_id: null };

    const session = sessions?.[0];
    if (!session) {
      throw new UnauthorizedException('This session was ended. Sign in again.');
    }
    // "Last active" is kept to the nearest few minutes, so a busy page is not a write per request.
    if (Date.now() - session.last_active.getTime() > SESSION_TOUCH_MS) {
      void this.prisma.userSession
        .updateMany({
          where: { id: session.id },
          data: { last_active: new Date() },
        })
        .catch(() => undefined);
    }
    return { ...person, session_id: session.id };
  }
}
