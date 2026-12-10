import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  let metrics: MetricsService;
  beforeEach(() => {
    metrics = new MetricsService();
  });
  afterEach(() => {
    metrics.onModuleDestroy();
  });

  it('records requests under their route pattern with cumulative buckets', () => {
    metrics.observeRequest('GET', '/chats/:id', 200, 0.03);
    metrics.observeRequest('GET', '/chats/:id', 200, 0.8);
    const text = metrics.render();
    const labels = 'method="GET",route="/chats/:id",status="200"';
    expect(text).toContain(
      `axya_api_request_duration_seconds_bucket{${labels},le="0.025"} 0`,
    );
    expect(text).toContain(
      `axya_api_request_duration_seconds_bucket{${labels},le="0.05"} 1`,
    );
    expect(text).toContain(
      `axya_api_request_duration_seconds_bucket{${labels},le="1"} 2`,
    );
    expect(text).toContain(
      `axya_api_request_duration_seconds_bucket{${labels},le="+Inf"} 2`,
    );
    expect(text).toContain(
      `axya_api_request_duration_seconds_count{${labels}} 2`,
    );
    expect(text).toContain('axya_api_uptime_seconds ');
    expect(text).toContain('axya_api_memory_bytes{kind="rss"} ');
  });

  it('escapes label values and stops adding series past its cap', () => {
    metrics.observeRequest('GET', 'a"b\\c', 200, 0.01);
    expect(metrics.render()).toContain('route="a\\"b\\\\c"');
    for (let i = 0; i < 2100; i++) {
      metrics.observeRequest('GET', `/r${i}`, 200, 0.01);
    }
    const series = metrics
      .render()
      .split('\n')
      .filter((line) =>
        line.startsWith('axya_api_request_duration_seconds_count'),
      );
    expect(series.length).toBe(2000);
  });
});

describe('MetricsController', () => {
  const metrics = { render: () => 'ok\n' } as unknown as MetricsService;
  const controller = (env: Record<string, string | undefined>) =>
    new MetricsController(metrics, {
      get: (name: string) => env[name],
    } as unknown as ConfigService);

  it('does not exist in production without a token, and is open in development', () => {
    expect(() => controller({ NODE_ENV: 'production' }).scrape()).toThrow(
      NotFoundException,
    );
    expect(controller({ NODE_ENV: 'development' }).scrape()).toBe('ok\n');
  });

  it('needs the bearer token when one is set', () => {
    const guarded = controller({
      NODE_ENV: 'production',
      METRICS_TOKEN: 'scrape-token',
    });
    expect(() => guarded.scrape()).toThrow(UnauthorizedException);
    expect(() => guarded.scrape('Bearer wrong-token!')).toThrow(
      UnauthorizedException,
    );
    expect(() => guarded.scrape('Bearer scrape-token-and-more')).toThrow(
      UnauthorizedException,
    );
    expect(guarded.scrape('Bearer scrape-token')).toBe('ok\n');
  });
});
