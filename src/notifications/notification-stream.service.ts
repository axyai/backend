/**
 * The per-person live channel for notifications: `GET /notifications/stream`, a server-sent event stream the bell keeps open in every tab and on every device. It is its own small route rather than a room on the chat's live connection (yjs/yjs.gateway.ts), because that connection is bound to one chat (its address, access check, presence, and catch-up all assume one) and the bell needs nothing but one-way events about one person.
 *
 * Authentication is every HTTP route's: the bearer token checked by the global guard, its session included. A stream closes when its token expires, when its session is ended or the account is suspended (checked every minute and at once when a route says so), and a person holds at most MAX_STREAMS streams on one copy (the oldest goes). With several copies, each event crosses through Redis on its own channel (`axya:notify`) so it reaches the person's streams on every copy; with one copy it stays in this process.
 */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { Response } from 'express';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RedisPubSub } from '../yjs/redis-pubsub';

export const MAX_STREAMS = 8;
const HEARTBEAT_MS = 25_000;
const RECHECK_MS = 60_000;

export interface StreamEvent {
  type: string;
  [key: string]: unknown;
}

interface Client {
  id: string;
  userId: string;
  sessionId: string | null;
  res: Response;
  timers: NodeJS.Timeout[];
  closed: boolean;
}

type BusMessage =
  | { from: string; kind: 'event'; user_id: string; event: StreamEvent }
  | {
      from: string;
      kind: 'close';
      user_id: string;
      session_id?: string;
      reason: string;
    };

@Injectable()
export class NotificationStream implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationStream.name);
  private readonly byPerson = new Map<string, Client[]>();
  private readonly copy = randomUUID();
  private bus: RedisPubSub | null = null;
  private recheckTimer: NodeJS.Timeout | null = null;
  now: () => number = Date.now;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const url = process.env.REDIS_URL?.trim();
    if (url)
      this.bus = new RedisPubSub(url, 'axya:notify', (payload) =>
        this.fromBus(payload),
      );
    this.recheckTimer = setInterval(() => void this.recheckAll(), RECHECK_MS);
    this.recheckTimer.unref();
  }

  onModuleDestroy() {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    for (const clients of this.byPerson.values())
      for (const client of [...clients]) this.end(client, 'restarting');
    this.bus?.close();
  }

  /** How many streams this copy holds, for tests and health. */
  get size(): number {
    let total = 0;
    for (const clients of this.byPerson.values()) total += clients.length;
    return total;
  }

  /** Opens a stream for a signed-in request and keeps it until the browser leaves, the token expires, or the session ends. `hello` is the first event (the unread count). */
  open(
    res: Response,
    person: {
      userId: string;
      sessionId: string | null;
      expiresAt: number | null;
    },
    hello: StreamEvent,
  ): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write('retry: 5000\n: open\n\n');
    const client: Client = {
      id: randomUUID(),
      userId: person.userId,
      sessionId: person.sessionId,
      res,
      timers: [],
      closed: false,
    };
    const list = this.byPerson.get(person.userId) ?? [];
    while (list.length >= MAX_STREAMS) {
      const oldest = list.shift();
      if (oldest) this.end(oldest, 'crowded');
    }
    list.push(client);
    this.byPerson.set(person.userId, list);
    client.timers.push(
      setInterval(() => {
        if (!res.writableEnded) res.write(': keep-alive\n\n');
      }, HEARTBEAT_MS),
    );
    if (person.expiresAt !== null) {
      const wait = Math.max(
        0,
        Math.min(person.expiresAt - this.now(), 2 ** 31 - 1),
      );
      client.timers.push(
        setTimeout(() => this.end(client, 'token_expired'), wait),
      );
    }
    for (const timer of client.timers) timer.unref?.();
    res.on('close', () => this.drop(client));
    this.write(client, { ...hello, connection_id: client.id });
  }

  private write(client: Client, event: StreamEvent) {
    if (client.closed || client.res.writableEnded) return;
    client.res.write(
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    );
  }

  private drop(client: Client) {
    if (client.closed) return;
    client.closed = true;
    for (const timer of client.timers) clearTimeout(timer);
    const list = this.byPerson.get(client.userId);
    if (!list) return;
    const rest = list.filter((entry) => entry !== client);
    if (rest.length) this.byPerson.set(client.userId, rest);
    else this.byPerson.delete(client.userId);
  }

  /** Tells the page why, then ends the stream. */
  private end(client: Client, reason: string) {
    if (client.closed) return;
    this.write(client, { type: 'closed', reason });
    if (!client.res.writableEnded) client.res.end();
    this.drop(client);
  }

  /** An event for every open stream of one person, on every copy. */
  publish(userId: string, event: StreamEvent) {
    this.deliver(userId, event);
    this.toBus({ from: this.copy, kind: 'event', user_id: userId, event });
  }

  private deliver(userId: string, event: StreamEvent) {
    for (const client of [...(this.byPerson.get(userId) ?? [])])
      this.write(client, event);
  }

  /** Ends a person's streams (all, or one session's) on every copy: a suspension, or a session ended. */
  closeFor(userId: string, reason: string, sessionId?: string) {
    this.closeLocal(userId, reason, sessionId);
    this.toBus({
      from: this.copy,
      kind: 'close',
      user_id: userId,
      session_id: sessionId,
      reason,
    });
  }

  private closeLocal(userId: string, reason: string, sessionId?: string) {
    for (const client of [...(this.byPerson.get(userId) ?? [])])
      if (!sessionId || client.sessionId === sessionId)
        this.end(client, reason);
  }

  private toBus(message: BusMessage) {
    try {
      this.bus?.publish(Buffer.from(JSON.stringify(message)));
    } catch (error) {
      this.logger.warn(
        `A notification was not shared with the other copies: ${(error as Error)?.name}`,
      );
    }
  }

  private fromBus(payload: Buffer) {
    try {
      const message = JSON.parse(payload.toString('utf8')) as BusMessage;
      if (
        !message ||
        message.from === this.copy ||
        typeof message.user_id !== 'string'
      )
        return;
      if (message.kind === 'event')
        this.deliver(message.user_id, message.event);
      else if (message.kind === 'close')
        this.closeLocal(message.user_id, message.reason, message.session_id);
    } catch {
      return;
    }
  }

  /** Every stream's session and account checked again: an ended session or a suspended account closes it. */
  async recheckAll(): Promise<void> {
    const people = [...this.byPerson.keys()];
    if (!people.length) return;
    try {
      const rows = await this.prisma.user.findMany({
        where: { id: { in: people } },
        select: {
          id: true,
          suspended_at: true,
          sessions: { select: { id: true } },
        },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const userId of people) {
        const row = byId.get(userId);
        for (const client of [...(this.byPerson.get(userId) ?? [])]) {
          if (!row || row.suspended_at) this.end(client, 'account');
          else if (
            client.sessionId &&
            !row.sessions.some((s) => s.id === client.sessionId)
          )
            this.end(client, 'session_ended');
        }
      }
    } catch (error) {
      this.logger.warn(
        `Could not check the notification streams again: ${(error as Error)?.name}`,
      );
    }
  }
}
