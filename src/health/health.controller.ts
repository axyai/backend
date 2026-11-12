import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Two probes, both public and outside the rate limit. `/health` says the process is up and is what the hosting platform's health check calls. `/ready` answers 200 only when the database answers, and is what an uptime monitor should watch. Neither says anything about configuration.
 */
@Public()
@SkipThrottle()
@Controller()
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException('The database is not answering.');
    }
    return { status: 'ready' };
  }
}
