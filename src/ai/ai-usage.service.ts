/**
 * Records how much of the paid models each person uses, so the operators can see cost and abuse and people can see their own use. One row per call: provider, model, round trips, tokens in and out, how long it took, whether it worked, and whose key paid. Never a message, a file, or any other content. Ported from TeXeR without its dictation fields.
 */
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export type KeySource = 'own' | 'platform' | 'local';

export interface AiUsageEvent {
  userId: string;
  provider?: string | null;
  model?: string | null;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  ok?: boolean;
  keySource?: KeySource | null;
  /** For a call made for a fusion: the stored fused answer it was part of. */
  fusionMessageId?: string | null;
}

@Injectable()
export class AiUsageService {
  private readonly logger = new Logger(AiUsageService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Never throws: a failed write here must not fail the request it describes. The chat waits for it so the row exists before `done` is sent. */
  async record(event: AiUsageEvent): Promise<void> {
    try {
      await this.prisma.aiUsage.create({
        data: {
          user_id: event.userId,
          provider: event.provider ?? null,
          model: event.model ?? null,
          requests: event.requests ?? 1,
          input_tokens: event.inputTokens ?? 0,
          output_tokens: event.outputTokens ?? 0,
          duration_ms: Math.max(0, Math.round(event.durationMs ?? 0)),
          ok: event.ok ?? true,
          key_source: event.keySource ?? null,
          fusion_message_id: event.fusionMessageId ?? null,
        },
      });
    } catch (err) {
      this.logger.error(
        `Could not record AI usage: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** One person's own use from `from` up to `to`: totals, and tokens by provider, model, and whose key paid. */
  async summaryFor(userId: string, from: Date, to: Date) {
    const where = { user_id: userId, created_at: { gte: from, lt: to } };
    const [byModel, totals] = await Promise.all([
      this.prisma.aiUsage.groupBy({
        by: ['provider', 'model', 'key_source'],
        where,
        _sum: { requests: true, input_tokens: true, output_tokens: true },
        _count: { _all: true },
        _max: { created_at: true },
      }),
      this.prisma.aiUsage.aggregate({
        where,
        _sum: { input_tokens: true, output_tokens: true },
        _count: { _all: true },
      }),
    ]);
    return {
      from,
      to,
      totals: {
        calls: totals._count._all,
        input_tokens: totals._sum.input_tokens ?? 0,
        output_tokens: totals._sum.output_tokens ?? 0,
      },
      by_model: byModel
        .map((r) => ({
          provider: r.provider,
          model: r.model,
          key_source: r.key_source,
          calls: r._count._all,
          requests: r._sum.requests ?? 0,
          input_tokens: r._sum.input_tokens ?? 0,
          output_tokens: r._sum.output_tokens ?? 0,
          last_used_at: r._max.created_at,
        }))
        .sort(
          (a, b) =>
            b.input_tokens +
              b.output_tokens -
              (a.input_tokens + a.output_tokens) || b.calls - a.calls,
        ),
    };
  }
}
