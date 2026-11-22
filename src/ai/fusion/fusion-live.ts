
export interface FusionRelay {
  event(event: { type: string } & Record<string, unknown>): void;
  end(): void;
}

export function fusionRelay(
  live: any,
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
