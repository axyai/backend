/**
 * How the copies of the backend tell each other what happened, so a person connected to one copy hears what was done on another. With `REDIS_URL` set, every copy publishes on one Redis channel and hears every other copy; without it there is one copy and nothing to tell. A message is a JSON header (what happened, to which chat or note) and an optional binary body (a note's change), and carries the copy's id so a copy ignores its own.
 */
import { randomUUID } from 'crypto';
import { RedisPubSub } from './redis-pubsub';

/** Everything that crosses between copies. */
export type BusHeader =
  /** An event for everyone connected to a chat (yjs.gateway.ts `ChatEvent`). */
  | { kind: 'chat'; chat_id: string; event: Record<string, unknown> }
  /** Check again who may stay: everyone in a chat, everyone in a project's chats, or one person's connections. */
  | {
      kind: 'recheck';
      chat_id?: string;
      project_id?: string;
      user_id?: string;
      session_id?: string;
    }
  /** A chat was deleted: tell its people, then close their connections. */
  | { kind: 'chat-deleted'; chat_id: string }
  /** A note's change (the body), already stored. */
  | { kind: 'doc-update'; panel_id: string }
  /** A note's cursors and selections (the body, an awareness update). */
  | { kind: 'doc-awareness'; panel_id: string }
  /** A copy's people in a chat, sent when they change and every so often, so a copy that stops is forgotten. */
  | {
      kind: 'presence';
      chat_id: string;
      people: PresenceEntry[];
    }
  /** A copy just started serving a chat and asks the others who they have there. */
  | { kind: 'presence-query'; chat_id: string };

export interface PresenceEntry {
  user_id: string;
  name: string;
  username: string | null;
  avatar_url: string | null;
  connections: number;
}

/** `from` is the id of the copy that published. */
export type BusHandler = (
  header: BusHeader,
  body: Uint8Array | null,
  from: string,
) => void;

export interface LiveBus {
  readonly instanceId: string;
  /** Whether other copies can hear this one. */
  readonly shared: boolean;
  publish(header: BusHeader, body?: Uint8Array | null): void;
  subscribe(handler: BusHandler): void;
  close(): void;
}

const SEPARATOR = 0x0a;

export function encodeBusMessage(
  from: string,
  header: BusHeader,
  body?: Uint8Array | null,
): Buffer {
  const head = Buffer.from(JSON.stringify({ from, header }));
  return body
    ? Buffer.concat([head, Buffer.from([SEPARATOR]), Buffer.from(body)])
    : head;
}

export function decodeBusMessage(
  payload: Buffer,
): { from: string; header: BusHeader; body: Uint8Array | null } | null {
  const at = payload.indexOf(SEPARATOR);
  try {
    const parsed = JSON.parse(
      (at < 0 ? payload : payload.subarray(0, at)).toString('utf8'),
    ) as { from?: unknown; header?: unknown };
    if (
      typeof parsed.from !== 'string' ||
      !parsed.header ||
      typeof parsed.header !== 'object'
    )
      return null;
    return {
      from: parsed.from,
      header: parsed.header as BusHeader,
      body: at < 0 ? null : new Uint8Array(payload.subarray(at + 1)),
    };
  } catch {
    return null;
  }
}

/** One copy alone: nothing to tell anyone. */
export class SoloBus implements LiveBus {
  readonly instanceId = randomUUID();
  readonly shared = false;
  publish(): void {}
  subscribe(): void {}
  close(): void {}
}

/** Several copies through Redis. */
export class RedisBus implements LiveBus {
  readonly instanceId = randomUUID();
  readonly shared = true;
  private readonly handlers: BusHandler[] = [];
  private readonly link: RedisPubSub;

  constructor(url: string, channel = 'axya:live') {
    this.link = new RedisPubSub(url, channel, (payload) =>
      this.deliver(payload),
    );
  }

  private deliver(payload: Buffer) {
    const message = decodeBusMessage(payload);
    if (!message || message.from === this.instanceId) return;
    for (const handler of this.handlers)
      handler(message.header, message.body, message.from);
  }

  publish(header: BusHeader, body?: Uint8Array | null): void {
    this.link.publish(encodeBusMessage(this.instanceId, header, body));
  }

  subscribe(handler: BusHandler): void {
    this.handlers.push(handler);
  }

  close(): void {
    this.link.close();
  }
}

/** Several copies in one process, for tests: what one publishes, every other hears, through the same encoding Redis carries. */
export class MemoryBusHub {
  private readonly buses: MemoryBus[] = [];
  connect(): MemoryBus {
    const bus = new MemoryBus(this);
    this.buses.push(bus);
    return bus;
  }
  send(from: MemoryBus, payload: Buffer) {
    for (const bus of this.buses) if (bus !== from) bus.receive(payload);
  }
}

export class MemoryBus implements LiveBus {
  readonly instanceId = randomUUID();
  readonly shared = true;
  private readonly handlers: BusHandler[] = [];
  constructor(private readonly hub: MemoryBusHub) {}
  publish(header: BusHeader, body?: Uint8Array | null): void {
    this.hub.send(this, encodeBusMessage(this.instanceId, header, body));
  }
  receive(payload: Buffer) {
    const message = decodeBusMessage(payload);
    if (!message || message.from === this.instanceId) return;
    for (const handler of this.handlers)
      handler(message.header, message.body, message.from);
  }
  subscribe(handler: BusHandler): void {
    this.handlers.push(handler);
  }
  close(): void {}
}

/** The bus for this copy: Redis when `REDIS_URL` is set, else alone. */
export function busFromEnvironment(): LiveBus {
  const url = process.env.REDIS_URL?.trim();
  return url ? new RedisBus(url) : new SoloBus();
}
