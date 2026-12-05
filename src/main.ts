import { environmentProblem, loadEnvFiles } from './common/env';
// Before anything else is imported, because modules read the environment as they load.
loadEnvFiles();
// A server whose environment is misspelt, or missing where it is hosted, would run with the development stand-ins on; it says so and stops.
const problem = environmentProblem();
if (problem) {
  console.error(`FATAL: ${problem}`);
  process.exit(1);
}
// Error reporting (off unless SENTRY_DSN is set) starts before Nest and Express load, so it can see them.
import './instrument';

import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { corsOriginCallback } from './common/cors';
import {
  json,
  urlencoded,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { BODY_LIMITS, bodyTier, type BodyTier } from './common/body-limits';
import { YjsGateway } from './yjs/yjs.gateway';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true, // Enable raw body for Stripe webhooks
  });

  // Behind the hosting platform's proxy every request arrives from the proxy's address, so rate limits keyed on the address would be shared by everyone. Trust exactly the proxy hops in front of the server (one on Railway, none locally), so the address is the client's and cannot be set by a header the client sends.
  app.set(
    'trust proxy',
    Number(
      process.env.TRUST_PROXY_HOPS ??
        (process.env.NODE_ENV === 'production' ? 1 : 0),
    ),
  );

  // Lets open sockets and pending writes finish when the platform stops the server for a deploy.
  app.enableShutdownHooks();

  // Configure body parser with raw body support for webhooks. A body is parsed before the rate limit and the sign-in check, so each route reads only as much as it needs (common/body-limits.ts).
  const parsers = Object.fromEntries(
    (Object.keys(BODY_LIMITS) as BodyTier[]).map((tier) => [
      tier,
      json({
        limit: BODY_LIMITS[tier],
        verify: (req: any, res, buf) => {
          // Webhooks are checked against a signature over the exact bytes sent.
          if (
            req.url?.includes('/billing/webhook') ||
            req.url?.includes('/students/webhook')
          ) {
            req.rawBody = buf;
          }
        },
      }),
    ]),
  ) as Record<BodyTier, ReturnType<typeof json>>;
  app.use((req: Request, res: Response, next: NextFunction) =>
    parsers[bodyTier(req.url ?? '')](req, res, next),
  );
  // No route takes a form; the API is JSON.
  app.use(urlencoded({ extended: true, limit: BODY_LIMITS.small }));

  // Browser origins come from the one address setting (DOMAIN_NAME), not from a list kept here.
  app.enableCors({
    origin: corsOriginCallback,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    // A 429's wait in seconds, so a page counts down the real time rather than guessing.
    exposedHeaders: ['Retry-After'],
  });

  const port = process.env.PORT ?? 2341;
  const server = await app.listen(port);

  // The live connection (chats as they happen, notes edited together) answers upgrades at /live on the same server.
  app.get(YjsGateway).attach(server);

  console.log(`🚀 Application is running on: http://localhost:${port}`);
  console.log(`🔌 Live connections on: ws://localhost:${port}/live`);
}
bootstrap();
