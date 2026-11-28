/**
 * Who a live connection belongs to, by the rule every HTTP route uses (auth/strategies/jwt.strategy.ts): an access token (never a refresh token), signed and unexpired, whose person exists, and whose session (`sid`, a `user_sessions` row) still exists; a token without a session passes only outside production. The person's id always comes from the token, never from anything the client sends.
 */
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../prisma/prisma.service';

export interface LiveIdentity {
  userId: string;
  /** The `user_sessions` row the token belongs to; null for a token without one (outside production only). */
  sessionId: string | null;
  /** When the token stops being valid, in milliseconds. */
  expiresAt: number;
  name: string;
  username: string | null;
  avatarUrl: string | null;
}

export type IdentityRefusal = 'token' | 'session';

interface TokenClaims {
  sub: string;
  sid: string | null;
  exp: number;
}

/** The token's claims when it is a valid, unexpired access token, else null. */
export function readAccessToken(
  jwtService: JwtService,
  token: string | null | undefined,
  production: boolean,
): TokenClaims | null {
  if (!token) return null;
  try {
    const payload = jwtService.verify<{
      sub?: unknown;
      typ?: unknown;
      sid?: unknown;
      exp?: unknown;
    }>(token);
    if (payload.typ !== 'access' || typeof payload.sub !== 'string')
      return null;
    const sid =
      typeof payload.sid === 'string' && payload.sid ? payload.sid : null;
    if (!sid && production) return null;
    const exp =
      typeof payload.exp === 'number' ? payload.exp : Number.POSITIVE_INFINITY;
    return { sub: payload.sub, sid, exp };
  } catch {
    return null;
  }
}

/** The person behind `token`, or why they are refused: `token` (invalid, expired, a refresh token, or an unknown person) or `session` (the session was ended). */
export async function identify(
  jwtService: JwtService,
  prisma: PrismaService,
  token: string | null | undefined,
  production: boolean,
): Promise<LiveIdentity | IdentityRefusal> {
  const claims = readAccessToken(jwtService, token, production);
  if (!claims) return 'token';
  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: {
      id: true,
      username: true,
      full_name: true,
      avatar_url: true,
      ...(claims.sid
        ? { sessions: { where: { id: claims.sid }, select: { id: true } } }
        : {}),
    },
  });
  if (!user) return 'token';
  const sessions = (user as { sessions?: { id: string }[] }).sessions;
  if (claims.sid && !sessions?.length) return 'session';
  return {
    userId: user.id,
    sessionId: claims.sid,
    expiresAt: claims.exp * 1000,
    name: user.full_name || user.username || 'Someone',
    username: user.username ?? null,
    avatarUrl: user.avatar_url ?? null,
  };
}

/** Whether the session a connection was opened in still exists. */
export async function sessionAlive(
  prisma: PrismaService,
  identity: Pick<LiveIdentity, 'userId' | 'sessionId'>,
): Promise<boolean> {
  if (!identity.sessionId) return true;
  const row = await prisma.userSession.findFirst({
    where: { id: identity.sessionId, user_id: identity.userId },
    select: { id: true },
  });
  return Boolean(row);
}
