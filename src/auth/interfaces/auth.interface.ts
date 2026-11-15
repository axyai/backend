export interface LoginResponse {
  user: {
    id: string;
    email: string;
    username: string;
    full_name: string;
    avatar_url: string | null;
    subscription_tier: string;
    subscription_status: string;
  };
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

/** Sent in place of a session when the account has two-factor sign-in on: the email code was right, and the authenticator code is still owed. The challenge token proves the first step and nothing else; it is good for five minutes and five attempts. */
export interface TwoFactorChallenge {
  two_factor_required: true;
  challenge_token: string;
  expires_in: number;
}

/** What a token is for. An access token signs requests; a refresh token can only be exchanged for a new pair; a two-factor token only proves the email step of a sign-in. All are signed with the same secret, so this claim is what stops one being used as another. */
export type TokenType = 'access' | 'refresh' | 'two_factor';

export interface JwtPayload {
  sub: string;
  email: string;
  username: string;
  typ?: TokenType;
  /** The session (a row of user_sessions) this token belongs to. Ending the session ends the token. */
  sid?: string;
  jti?: string;
  iat?: number;
  exp?: number;
}
