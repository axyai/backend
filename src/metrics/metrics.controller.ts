import {
  Controller,
  Get,
  Header,
  Headers,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { timingSafeEqual } from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { MetricsService } from './metrics.service';

/**
 * GET /metrics, for a Prometheus scraper. It needs "Authorization: Bearer <METRICS_TOKEN>". Without the setting the route does not exist in production (404), and is open in development so it can be looked at. It is public to the sign-in guard because a scraper has no session; the token is its proof.
 */
@Public()
@SkipThrottle()
@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  scrape(@Headers('authorization') authorization?: string): string {
    const token = this.config.get<string>('METRICS_TOKEN');
    if (!token) {
      if (this.config.get<string>('NODE_ENV') === 'production') {
        throw new NotFoundException();
      }
      return this.metrics.render();
    }
    const given = Buffer.from(
      (authorization ?? '').replace(/^Bearer\s+/i, '').trim(),
    );
    const expected = Buffer.from(token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException();
    }
    return this.metrics.render();
  }
}
