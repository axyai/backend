import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/** Marks a route, or a whole controller, as reachable without signing in. Every other route needs a valid token, because the guard is global: a new route is protected unless it says otherwise. */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
