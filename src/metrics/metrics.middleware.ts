import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service';

/** Times every request and records it under its route pattern once the answer has been sent. The scrape of /metrics itself is left out. */
@Injectable()
export class MetricsMiddleware implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      if (req.path === '/metrics') return;
      // Express sets `route` on the request once a handler matched; its path is the pattern, such as /chats/:id.
      const matched: unknown = (req as { route?: unknown }).route;
      const route =
        matched && typeof matched === 'object' && 'path' in matched
          ? matched.path
          : undefined;
      this.metrics.observeRequest(
        req.method,
        typeof route === 'string' ? route : 'unmatched',
        res.statusCode,
        Number(process.hrtime.bigint() - start) / 1e9,
      );
    });
    next();
  }
}
