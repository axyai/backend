import { AuditService, REDACTED, redact } from './audit.service';
import type { PrismaService } from '../prisma/prisma.service';

const actor = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'admin@axya.org',
};
const req = {
  ip: '203.0.113.9',
  headers: {
    'user-agent': 'jest',
    authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
  },
};

describe('the audit writer', () => {
  it('never keeps a secret by its field name, at any depth', () => {
    const kept = JSON.stringify(
      redact({
        two_factor_secret: 'JBSWY3DPEHPK3PXP',
        backup_codes: ['ABCD-1234'],
        access_token: 'whatever',
        refresh_token: 'whatever',
        challenge_token: 'whatever',
        token_hash: 'abc',
        password: 'hunter2',
        api_key: 'k',
        sealed_key: 'v1.a.b.c',
        otp: '123456',
        code: '654321',
        nested: {
          deeper: { stripe_secret_key: 'x', authorization: 'y', cookie: 'z' },
        },
      }),
    );
    for (const secret of [
      'JBSWY3DPEHPK3PXP',
      'ABCD-1234',
      'hunter2',
      'v1.a.b.c',
      '123456',
      '654321',
      'whatever',
    ]) {
      expect(kept).not.toContain(secret);
    }
    expect(kept).toContain(REDACTED);
  });

  it('never keeps a value that looks like a credential, whatever its field is called', () => {
    const values = [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
      'sk-or-v1-abcdefghijklmnopqrstuv',
      'sk_live_abcdefghijklmnop',
      'whsec_abcdefghijkl',
      'Bearer something',
    ];
    const kept = JSON.stringify(redact({ note: values, label: values[1] }));
    for (const value of values) expect(kept).not.toContain(value);
  });

  it('keeps counts and plain facts, including token counts', () => {
    expect(
      redact({
        input_tokens: 12,
        output_tokens: 3,
        backup_codes_remaining: 4,
        two_factor_enabled: false,
        domains: ['axya.org'],
        at: new Date('2026-11-12T00:00:00Z'),
      }),
    ).toEqual({
      input_tokens: 12,
      output_tokens: 3,
      backup_codes_remaining: 4,
      two_factor_enabled: false,
      domains: ['axya.org'],
      at: '2026-11-12T00:00:00.000Z',
    });
  });

  it('stores who, what, on what, from where, how it ended, and the before and after', () => {
    const row = AuditService.rowFor({
      actor,
      action: 'admin.access.update',
      target: {
        type: 'platform_setting',
        id: 'sign_up_access',
        label: 'Who may sign up',
      },
      before: { mode: 'restricted', domains: ['axya.org'] },
      after: { mode: 'open', domains: [] },
      outcome: 'done',
      risk: 'high',
      req,
    });
    expect(row).toMatchObject({
      user_id: actor.id,
      action: 'admin.access.update',
      resource: 'platform_setting',
      resource_id: 'sign_up_access',
      ip_address: '203.0.113.9',
      user_agent: 'jest',
      status: 'done',
      risk_level: 'high',
      metadata: {
        actor_email: 'admin@axya.org',
        target_label: 'Who may sign up',
        before: { mode: 'restricted', domains: ['axya.org'] },
        after: { mode: 'open', domains: [] },
      },
    });
    // The request's own headers are never copied into the row.
    expect(JSON.stringify(row)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('never throws when the database refuses the write', async () => {
    const prisma = {
      auditLog: { create: jest.fn().mockRejectedValue(new Error('down')) },
    } as unknown as PrismaService;
    const service = new AuditService(prisma);
    await expect(
      service.record({
        actor,
        action: 'admin.confirm',
        target: { type: 'admin' },
      }),
    ).resolves.toBeUndefined();
  });
});
