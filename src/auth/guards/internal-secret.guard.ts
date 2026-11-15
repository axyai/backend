import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';

@Injectable()
export class InternalSecretGuard implements CanActivate {
  constructor(private configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const secret = this.configService.get<string>('INTERNAL_API_SECRET');

    if (!secret) {
      throw new UnauthorizedException('Internal API secret not configured');
    }

    const timestamp = request.headers['x-internal-timestamp'] as
      string | undefined;
    const signature = request.headers['x-internal-signature'] as
      string | undefined;

    if (!timestamp || !signature) {
      throw new UnauthorizedException();
    }

    const drift = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (isNaN(drift) || drift > 30) {
      throw new UnauthorizedException();
    }

    const path: string =
      (request.route as { path?: string } | undefined)?.path ??
      request.url.split('?')[0];
    const method: string = request.method;
    const message = `${timestamp}.${method}.${path}`;
    const expected = createHmac('sha256', secret).update(message).digest('hex');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');

    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      throw new UnauthorizedException();
    }

    return true;
  }
}
