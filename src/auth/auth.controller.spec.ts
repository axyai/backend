import { Reflector } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';

/** The guard is global, so a route is public only if it says so. This pins down which auth routes say so, and that each of them has its own rate limit: they are the ones that send mail or check a code without a session. */
describe('AuthController route protection', () => {
  const reflector = new Reflector();
  const handler = (name: keyof AuthController) =>
    Object.getOwnPropertyDescriptor(AuthController.prototype, name)?.value as (
      ...args: unknown[]
    ) => unknown;
  const isPublic = (name: keyof AuthController) =>
    reflector.get<boolean>(IS_PUBLIC_KEY, handler(name)) === true;
  const limit = (name: keyof AuthController): unknown =>
    Reflect.getMetadata('THROTTLER:LIMITdefault', handler(name));

  it.each([
    ['checkUsername', 10],
    ['initiateRegistration', 5],
    ['verifyRegistration', 10],
    ['initiateLogin', 5],
    ['verifyLogin', 10],
    ['refresh', 10],
  ] as const)('%s is public and limited to %i a minute', (name, perMinute) => {
    expect(isPublic(name)).toBe(true);
    expect(limit(name)).toBe(perMinute);
  });

  it.each(['logout', 'getProfile'] as const)('%s needs a session', (name) => {
    expect(isPublic(name)).toBe(false);
  });
});
