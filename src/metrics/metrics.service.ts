import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { monitorEventLoopDelay, type IntervalHistogram } from 'perf_hooks';

/** Upper bounds of the request-duration buckets, in seconds. */
const BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

interface RouteStat {
  count: number;
  sum: number;
  buckets: number[];
}

/**
 * Counts what an operator needs to see to know when the API is struggling: requests and how long they took by method, route pattern, and status; how late the event loop runs; memory; and uptime. Written by hand in Prometheus's text format, because it is a page of text and not worth a dependency. Routes are recorded as their pattern (/chats/:id), never the address requested, so the metrics name no chat, project, or person.
 */
@Injectable()
export class MetricsService implements OnModuleDestroy {
  private readonly routes = new Map<string, RouteStat>();
  private readonly loop: IntervalHistogram;
  private readonly startedAt = Date.now();

  constructor() {
    this.loop = monitorEventLoopDelay({ resolution: 20 });
    this.loop.enable();
  }

  onModuleDestroy() {
    this.loop.disable();
  }

  observeRequest(
    method: string,
    route: string,
    status: number,
    seconds: number,
  ): void {
    const key = `${method}\u0000${route}\u0000${status}`;
    let stat = this.routes.get(key);
    if (!stat) {
      // A cap, so requests for addresses that match no route cannot grow the table without limit (they all share the one "unmatched" label anyway).
      if (this.routes.size >= 2000) return;
      stat = { count: 0, sum: 0, buckets: BUCKETS.map(() => 0) };
      this.routes.set(key, stat);
    }
    stat.count += 1;
    stat.sum += seconds;
    BUCKETS.forEach((limit, index) => {
      if (seconds <= limit) stat.buckets[index] += 1;
    });
  }

  /** The current values in Prometheus's text exposition format. */
  render(): string {
    const lines: string[] = [
      '# HELP axya_api_request_duration_seconds How long requests took, by method, route pattern, and status.',
      '# TYPE axya_api_request_duration_seconds histogram',
    ];
    for (const [key, stat] of this.routes) {
      const [method, route, status] = key.split('\u0000');
      const labels = `method="${method}",route="${escapeLabel(route)}",status="${status}"`;
      BUCKETS.forEach((limit, index) => {
        lines.push(
          `axya_api_request_duration_seconds_bucket{${labels},le="${limit}"} ${stat.buckets[index]}`,
        );
      });
      lines.push(
        `axya_api_request_duration_seconds_bucket{${labels},le="+Inf"} ${stat.count}`,
        `axya_api_request_duration_seconds_sum{${labels}} ${stat.sum.toFixed(6)}`,
        `axya_api_request_duration_seconds_count{${labels}} ${stat.count}`,
      );
    }

    const memory = process.memoryUsage();
    lines.push(
      '# HELP axya_api_event_loop_delay_seconds How late the event loop runs: its mean and 99th percentile since the last scrape.',
      '# TYPE axya_api_event_loop_delay_seconds gauge',
      `axya_api_event_loop_delay_seconds{quantile="mean"} ${nanosToSeconds(this.loop.mean)}`,
      `axya_api_event_loop_delay_seconds{quantile="0.99"} ${nanosToSeconds(this.loop.percentile(99))}`,
      '# HELP axya_api_memory_bytes Memory the process holds.',
      '# TYPE axya_api_memory_bytes gauge',
      `axya_api_memory_bytes{kind="rss"} ${memory.rss}`,
      `axya_api_memory_bytes{kind="heap_used"} ${memory.heapUsed}`,
      '# HELP axya_api_uptime_seconds Seconds since the process started.',
      '# TYPE axya_api_uptime_seconds gauge',
      `axya_api_uptime_seconds ${Math.round((Date.now() - this.startedAt) / 1000)}`,
    );
    // Each scrape reads the delay since the one before it.
    this.loop.reset();
    return lines.join('\n') + '\n';
  }
}

function nanosToSeconds(nanos: number): string {
  return Number.isFinite(nanos) ? (nanos / 1e9).toFixed(6) : '0';
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}
