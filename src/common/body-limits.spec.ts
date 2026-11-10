import { BODY_LIMITS, bodyTier } from './body-limits';

describe('how large a body each route reads', () => {
  it('keeps the routes anyone can call without signing in to small bodies', () => {
    for (const url of [
      '/auth/check-username',
      '/auth/initiate-login',
      '/auth/verify-login?x=1',
      '/auth/refresh',
      '/contact',
      '/contact/',
      '/notifications/unsubscribe?token=abc',
      '/billing/webhook',
    ])
      expect(bodyTier(url)).toBe('small');
    expect(BODY_LIMITS.small).toBe('256kb');
  });

  it('gives one route room for a whole parsed document, and no other', () => {
    expect(bodyTier('/pdfs/1b2c/parsed-markdown')).toBe('large');
    for (const url of [
      '/pdfs',
      '/pdfs/1b2c/parsed-markdown/extra',
      '/panels/1b2c/content',
      '/library/import',
      '/chats/1b2c/messages/stream',
      '/ai/chat',
      // Not the public routes, only paths that begin like them.
      '/contacts',
      '/authx/login',
      '/notifications/unsubscribed',
    ])
      expect(bodyTier(url)).toBe('normal');
    expect(BODY_LIMITS.normal).toBe('8mb');
  });
});
