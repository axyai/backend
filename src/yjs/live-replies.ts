/**
 * The replies being written right now, per chat, so someone who opens a chat part way through a reply is given where it stands instead of an empty "is answering" and then the finished text. The gateway shows every chat event to `note` as it delivers it (events from this copy and, through the bus, from every other copy), and `replay` turns what is in flight into the events a page would have received had it been connected from the start: `reply.started`, `reply.sources`, the text so far as one `reply.text` at offset 0, and for a fusion `reply.fusion`, each lane's draft so far as one `reply.draft` at offset 0, `reply.draft_end` for the lanes that finished, and `reply.fusing`. A reply is forgotten when it finishes, and after STALE_MS without an event, so a stream that died without saying so does not stay here.
 */
type Event = { type: string } & Record<string, unknown>;

interface Lane {
  text: string;
  ended: Event | null;
}

interface InFlight {
  /** Null when a fusion's first events overtook the reply's own start, which follows a database read. */
  started: Event | null;
  sources: Event | null;
  text: string;
  fusion: Event | null;
  lanes: Map<string, Lane>;
  fusing: Event | null;
  touched: number;
}

/** A reply nobody has written to for this long is taken to be over. */
export const STALE_MS = 10 * 60_000;
/** The most text kept for one reply or one lane; past it the page shows what it gets from then on. */
export const MAX_TEXT = 400_000;

/** Text placed at its offset: what is already held past the offset is replaced, and a gap before it (an event that was missed) leaves the text as it was. */
function place(held: string, offset: unknown, delta: unknown): string {
  const at = Number(offset);
  if (typeof delta !== 'string' || !Number.isInteger(at) || at < 0) return held;
  if (at > held.length) return held;
  return (held.slice(0, at) + delta).slice(0, MAX_TEXT);
}

export class LiveReplies {
  private readonly chats = new Map<string, Map<string, InFlight>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Takes one chat event as it is delivered. Anything that is not part of a reply is ignored. */
  note(chatId: string, raw: Event) {
    if (!raw.type.startsWith('reply.')) return;
    const question =
      typeof raw.user_message_id === 'string' ? raw.user_message_id : null;
    if (!question) return;
    const { except: _except, ...event } = raw;
    void _except;
    let replies = this.chats.get(chatId);
    if (event.type === 'reply.finished') {
      replies?.delete(question);
      if (replies && !replies.size) this.chats.delete(chatId);
      return;
    }
    if (!replies) {
      replies = new Map<string, InFlight>();
      this.chats.set(chatId, replies);
    }
    let reply = replies.get(question);
    if (!reply) {
      reply = {
        started: null,
        sources: null,
        text: '',
        fusion: null,
        lanes: new Map(),
        fusing: null,
        touched: this.now(),
      };
      replies.set(question, reply);
    }
    reply.touched = this.now();
    switch (event.type) {
      case 'reply.started':
        reply.started = event;
        return;
      case 'reply.sources':
        reply.sources = event;
        return;
      case 'reply.text':
        reply.text = place(reply.text, event.offset, event.delta);
        return;
      case 'reply.fusion':
        reply.fusion = event;
        return;
      case 'reply.draft': {
        const label = String(event.label);
        const lane = reply.lanes.get(label) ?? { text: '', ended: null };
        lane.text = place(lane.text, event.offset, event.delta);
        reply.lanes.set(label, lane);
        return;
      }
      case 'reply.draft_end': {
        const label = String(event.label);
        const lane = reply.lanes.get(label) ?? { text: '', ended: null };
        lane.ended = event;
        reply.lanes.set(label, lane);
        return;
      }
      case 'reply.fusing':
        reply.fusing = event;
        return;
      default:
        return;
    }
  }

  /** The events that bring a page that has just connected to where each reply in this chat stands, in the order they first happened. */
  replay(chatId: string): Event[] {
    const replies = this.chats.get(chatId);
    if (!replies) return [];
    const out: Event[] = [];
    for (const [question, reply] of replies) {
      if (this.now() - reply.touched > STALE_MS) {
        replies.delete(question);
        continue;
      }
      if (reply.started) out.push(reply.started);
      if (reply.sources) out.push(reply.sources);
      if (reply.fusion) out.push(reply.fusion);
      for (const [label, lane] of reply.lanes) {
        if (lane.text)
          out.push({
            type: 'reply.draft',
            user_message_id: question,
            label,
            offset: 0,
            delta: lane.text,
          });
        if (lane.ended) out.push(lane.ended);
      }
      if (reply.fusing) out.push(reply.fusing);
      if (reply.text)
        out.push({
          type: 'reply.text',
          user_message_id: question,
          offset: 0,
          delta: reply.text,
        });
    }
    if (!replies.size) this.chats.delete(chatId);
    return out;
  }

  /** Forgets every reply left without an event for STALE_MS; the gateway runs it on its minute tick. */
  sweep() {
    for (const [chatId, replies] of this.chats) {
      for (const [question, reply] of replies)
        if (this.now() - reply.touched > STALE_MS) replies.delete(question);
      if (!replies.size) this.chats.delete(chatId);
    }
  }

  /** How many replies are held, for tests. */
  get size() {
    let n = 0;
    for (const replies of this.chats.values()) n += replies.size;
    return n;
  }
}
