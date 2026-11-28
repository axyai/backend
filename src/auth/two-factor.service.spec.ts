import { ConfigService } from '@nestjs/config';
import * as speakeasy from 'speakeasy';
import { normalizeBackupCode, TwoFactorService } from './two-factor.service';

function serviceWith(env: Record<string, string | undefined>) {
  return new TwoFactorService({
    get: (name: string) => env[name],
  } as unknown as ConfigService);
}

const SECRET = 'a-sealing-secret-of-at-least-32-chars';

describe('TwoFactorService', () => {
  const base32 = speakeasy.generateSecret({ length: 32 }).base32;
  const code = () => speakeasy.totp({ secret: base32, encoding: 'base32' });

  it('stores an authenticator secret sealed, and still checks codes against it', () => {
    const service = serviceWith({ AI_KEY_SECRET: SECRET });
    const stored = service.sealForStorage(base32);
    expect(stored).not.toContain(base32);
    expect(stored.startsWith('v1.')).toBe(true);
    expect(service.verifyToken(stored, code())).toBe(true);
    expect(service.verifyToken(stored, '000000')).toBe(false);
  });

  it('does not open a secret sealed under another server secret', () => {
    const stored = serviceWith({ AI_KEY_SECRET: SECRET }).sealForStorage(
      base32,
    );
    const other = serviceWith({
      AI_KEY_SECRET: 'another-sealing-secret-of-32-characters',
    });
    expect(other.verifyToken(stored, code())).toBe(false);
  });

  it('still reads a secret stored before secrets were sealed', () => {
    const service = serviceWith({ AI_KEY_SECRET: SECRET });
    expect(service.verifyToken(base32, code())).toBe(true);
  });

  it('refuses to set up two-factor in production without a sealing secret, and stores as given elsewhere', () => {
    expect(() =>
      serviceWith({ NODE_ENV: 'production' }).sealForStorage(base32),
    ).toThrow('Two-factor sign-in cannot be set up on this server yet.');
    expect(
      serviceWith({ NODE_ENV: 'development' }).sealForStorage(base32),
    ).toBe(base32);
  });

  it('matches a backup code however it is typed, and removes only that one', () => {
    const service = serviceWith({});
    const hashed = service.hashBackupCodes(['A1B2C3D4', 'E5F6A7B8']);
    expect(normalizeBackupCode(' a1b2-c3d4 ')).toBe('A1B2C3D4');
    expect(service.verifyBackupCode('a1b2 c3d4', hashed)).toBe(true);
    expect(service.verifyBackupCode('FFFFFFFF', hashed)).toBe(false);
    expect(service.removeBackupCode('a1b2-c3d4', hashed)).toEqual(
      service.hashBackupCodes(['E5F6A7B8']),
    );
  });
});
