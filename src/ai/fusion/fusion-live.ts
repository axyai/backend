/**
 * A fusion as everyone else in the chat sees it through the live connection (yjs/live-events.service.ts), beside the reply's own `reply.*` events: `reply.fusion` when the drafts start (who drafts, who writes the answer), `reply.draft` with each lane's text and the offset it starts at, sent every REPLY_TEXT_EVERY_MS, `reply.draft_end` when a draft finishes or fails, and `reply.fusing` when the final model starts (or a single draft is the answer). Each carries the question's id, so a page that has not seen the reply start yet can still place it. The asker's own connection is left out (`except`): it reads the same events from its stream.
 */
import type { LiveEvents } from '../../yjs/live-events.service';
import { REPLY_TEXT_EVERY_MS } from '../../yjs/live-limits';

export interface FusionRelay {
  event(event: { type: string } & Record<string, unknown>): void;
  end(): void;
}

export function fusionRelay(
  live: LiveEvents,
  chatId: string,
  except: string | null,
): FusionRelay {
  let question: string | null = null;
  const lanes = new Map<string, { text: string; sent: number }>();
  let timer: NodeJS.Timeout | null = null;
  const send = (event: { type: string } & Record<string, unknown>) =>
    live.chat(chatId, {
      ...event,
      user_message_id: question,
      except: except ?? undefined,
    });
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!question) return;
    for (const [label, lane] of lanes) {
      if (lane.sent >= lane.text.length) continue;
      send({
        type: 'reply.draft',
        label,
        offset: lane.sent,
        delta: lane.text.slice(lane.sent),
      });
      lane.sent = lane.text.length;
    }
  };
  return {
    event(event) {
      switch (event.type) {
        case 'meta':
          question = String(event.user_message_id);
          return;
        case 'fusion':
          send({
            type: 'reply.fusion',
            source: event.source,
            drafts: event.drafts,
            writer: event.writer,
            calls: event.calls,
          });
          return;
        case 'draft': {
          const label = String(event.label);
          const lane = lanes.get(label) ?? { text: '', sent: 0 };
          lane.text += typeof event.delta === 'string' ? event.delta : '';
          lanes.set(label, lane);
          timer ??= setTimeout(flush, REPLY_TEXT_EVERY_MS);
          return;
        }
        case 'draft_end':
          flush();
          send({
            type: 'reply.draft_end',
            label: event.label,
            status: event.status,
            message: event.message,
            claims: event.claims,
            duration_ms: event.duration_ms,
          });
          return;
        case 'fusing':
          flush();
          send({
            type: 'reply.fusing',
            mode: event.mode,
            drafts: event.drafts,
            message: event.message,
            trimmed: event.trimmed,
            writer: event.writer,
          });
          return;
        case 'done':
        case 'error':
          flush();
          return;
        default:
          return;
      }
    },
    end() {
      flush();
    },
  };
}
