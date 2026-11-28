/**
 * The live connection: one WebSocket per open chat at `/live?chat=<id>`, carrying everything that happens in the chat as it happens (who is here, who is typing, messages, replies as they are written, edits, renames, panels, papers) and the notes edited together (live-docs.service.ts). It is the one Yjs server; the plain one that answered on the same path without saving was removed.
 *
 * Authentication is the HTTP routes' rule (yjs-auth.ts): the access token travels in the `Sec-WebSocket-Protocol` header as `bearer.<token>` beside the protocol `axya.live.v1` (never in the address, which proxies log), the person comes from the token, a token without a session passes only outside production, and the connection is closed when the token expires (4401, unless the page sent a fresh one), when its session is ended (4402), when the person loses access to the chat (4403), and when the chat is deleted (4404). Access is the HTTP routes' own check (common/access/chat-access.ts), at the start, every minute, and at once when a route reports a change (live-events.service.ts). The browser's origin must be one the API allows (common/cors.ts). Frames are limited per connection and per person (live-limits.ts); a page that floods is closed (4429) and reconnects after a pause.
 *
 * With several copies of the server, every event and every note's change crosses through Redis (live-bus.ts) so it reaches people connected to another copy; with one copy it stays in this process. Nothing a person typed is ever logged: logs carry ids and counts only.
 */
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { PrismaService } from '../prisma/prisma.service';
import { PlanLimitsService } from '../common/plan-limits.service';
import { isAllowedOrigin } from '../common/cors';
import { chatAccessAllows, getChatAccess } from '../common/access/chat-access';
import { LIVE_MESSAGE } from '../common/access/trash';
import { identify, sessionAlive, type LiveIdentity } from './yjs-auth';
import {
  busFromEnvironment,
  SoloBus,
  type BusHeader,
  type LiveBus,
  type PresenceEntry,
} from './live-bus';
import { LiveEvents, MESSAGE_ROW_INCLUDE } from './live-events.service';
import { LiveReplies } from './live-replies';
import { sharedKindOf } from './shared-doc';
import { LiveDocsService, REFUSALS, type DocPeer } from './live-docs.service';
import { liveNotesAllowed } from './collaboration';
import { TokenBucket } from './rate-limit';
import { errorKind } from './yjs-persistence.service';
import {
  BYTES_BURST,
  BYTES_RATE,
  CATCHUP_LIMIT,
  CLOSE,
  CONNECTION_BURST,
  CONNECTION_RATE,
  HELLO_TIMEOUT_MS,
  MAX_CONNECTIONS_PER_PERSON_CHAT,
  MAX_DOC_BYTES,
  MAX_DOCS_PER_CONNECTION,
  MAX_FRAME_BYTES,
  MAX_UPDATE_BYTES,
  PERSON_BURST,
  PERSON_RATE,
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_TTL_MS,
  RECHECK_MS,
  TICK_MS,
  TYPING_EVERY_MS,
  TYPING_TTL_MS,
} from './live-limits';

export const LIVE_PATH = '/live';
export const LIVE_PROTOCOL = 'axya.live.v1';
const TOKEN_PREFIX = 'bearer.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A page that cannot keep up (this much unsent) is dropped and reconnects. */
const MAX_BUFFERED_BYTES = 8_000_000;

export interface Connection {
  id: string;
  ws: WebSocket;
  chatId: string;
  projectId: string | null;
  identity: LiveIdentity;
  canWrite: boolean;
  /** What this connection was last told about editing notes together. */
  liveNotes: boolean;
  ready: boolean;
  alive: boolean;
  closed: boolean;
  frames: TokenBucket;
  bytes: TokenBucket;
  lastTyping: number;
  docs: Set<string>;
  peer: DocPeer;
  timers: NodeJS.Timeout[];
}

type Json = Record<string, unknown>;

/** The token a page put in Sec-WebSocket-Protocol, if any. */
export function tokenFromProtocols(
  header: string | string[] | undefined,
): string | null {
  const values = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((value) => value.trim());
  const entry = values.find((value) => value.startsWith(TOKEN_PREFIX));
  return entry ? entry.slice(TOKEN_PREFIX.length) : null;
}

@Injectable()
export class YjsGateway implements OnModuleDestroy {
  private readonly logger = new Logger(YjsGateway.name);
  private readonly production: boolean;
  private wss: WebSocketServer | null = null;
  private bus: LiveBus = new SoloBus();
  private readonly connections = new Map<string, Connection>();
  private readonly byChat = new Map<string, Set<Connection>>();
  private readonly people = new Map<string, TokenBucket>();
  /** Other copies' people per chat: copy id to its entries and when it last said so. */
  private readonly remotePresence = new Map<
    string,
    Map<string, { people: PresenceEntry[]; at: number }>
  >();
  private readonly intervals: NodeJS.Timeout[] = [];
  /** Replaced in tests. */
  now: () => number = Date.now;
  /** The replies being written, for someone who opens a chat part way through one (live-replies.ts). */
  private readonly replies = new LiveReplies(() => this.now());

  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly plans: PlanLimitsService,
    private readonly events: LiveEvents,
    private readonly docs: LiveDocsService,
    config: ConfigService,
  ) {
    this.production = config.get<string>('NODE_ENV') === 'production';
    this.events.bind((header) => this.handle(header, true));
  }

  /* ---------- Starting ---------- */

  /** Starts answering upgrades on the HTTP server, with the bus from the environment unless one is given (tests). */
  attach(server: Server, bus: LiveBus = busFromEnvironment()) {
    this.bus = bus;
    this.docs.useBus(bus);
    bus.subscribe((header, body, from) => this.fromBus(header, body, from));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: false,
      handleProtocols: (protocols) =>
        protocols.has(LIVE_PROTOCOL) ? LIVE_PROTOCOL : false,
    });
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) =>
      this.upgrade(req, socket, head),
    );
    this.intervals.push(
      setInterval(() => this.tick(), TICK_MS),
      setInterval(() => void this.recheckAll(), RECHECK_MS),
      setInterval(() => this.heartbeat(), PRESENCE_HEARTBEAT_MS),
    );
    for (const interval of this.intervals) interval.unref?.();
    this.logger.log(
      `Live connections on ${LIVE_PATH}${bus.shared ? ', shared with the other copies through Redis' : ''}.`,
    );
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '', 'http://localhost');
    const refuse = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== LIVE_PATH) return refuse('404 Not Found');
    if (!isAllowedOrigin(req.headers.origin)) return refuse('403 Forbidden');
    if (!this.wss) return refuse('503 Service Unavailable');
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.connect(ws, req, url);
    });
  }

  /* ---------- A connection ---------- */

  async connect(ws: WebSocket, req: IncomingMessage, url: URL): Promise<void> {
    const early: [RawData, boolean][] = [];
    const hold = (data: RawData, binary: boolean) => {
      if (early.length < 20) early.push([data, binary]);
    };
    ws.on('message', hold);
    ws.on('error', () => undefined);
    const chatId = url.searchParams.get('chat') ?? '';
    if (!UUID.test(chatId)) return ws.close(CLOSE.missing, 'chat_missing');
    let identity: LiveIdentity | 'token' | 'session';
    let access: Awaited<ReturnType<typeof getChatAccess>> = null;
    try {
      identity = await identify(
        this.jwt,
        this.prisma,
        tokenFromProtocols(req.headers['sec-websocket-protocol']),
        this.production,
      );
      if (typeof identity === 'object')
        access = await getChatAccess(this.prisma, identity.userId, chatId);
    } catch (error) {
      this.logger.warn(
        `A live connection could not be checked: ${errorKind(error)}`,
      );
      return ws.close(1011, 'unavailable');
    }
    if (identity === 'token') return ws.close(CLOSE.token, 'token');
    if (identity === 'session') return ws.close(CLOSE.session, 'session_ended');
    // A chat the person cannot see is answered like a missing one, as over HTTP.
    if (!access || !chatAccessAllows(access, 'read'))
      return ws.close(CLOSE.missing, 'chat_missing');
    const person = identity;
    const same = [...(this.byChat.get(chatId) ?? [])].filter(
      (other) => other.identity.userId === person.userId,
    );
    if (same.length >= MAX_CONNECTIONS_PER_PERSON_CHAT)
      return ws.close(CLOSE.crowded, 'crowded');
    if (ws.readyState !== WebSocket.OPEN) return;

    const conn: Connection = {
      id: randomUUID(),
      ws,
      chatId,
      projectId: access.projectId,
      identity: person,
      canWrite: chatAccessAllows(access, 'write'),
      liveNotes: false,
      ready: false,
      alive: true,
      closed: false,
      frames: new TokenBucket(CONNECTION_BURST, CONNECTION_RATE, this.now),
      bytes: new TokenBucket(BYTES_BURST, BYTES_RATE, this.now),
      lastTyping: 0,
      docs: new Set(),
      peer: null as unknown as DocPeer,
      timers: [],
    };
    conn.peer = {
      id: conn.id,
      userId: person.userId,
      name: person.name,
      get canWrite() {
        return conn.canWrite;
      },
      sendBinary: (frame) => this.sendRaw(conn, frame),
      sendJson: (event) => this.send(conn, event),
    };
    this.connections.set(conn.id, conn);
    if (!this.byChat.has(chatId)) {
      this.byChat.set(chatId, new Set());
      this.bus.publish({ kind: 'presence-query', chat_id: chatId });
    }
    this.byChat.get(chatId)!.add(conn);
    this.scheduleExpiry(conn);
    conn.timers.push(
      setTimeout(() => {
        if (!conn.ready) this.close(conn, CLOSE.timeout, 'no_hello');
      }, HELLO_TIMEOUT_MS),
    );
    ws.off('message', hold);
    ws.on('message', (data: RawData, binary: boolean) => {
      void this.receive(conn, data, binary);
    });
    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('close', () => this.drop(conn));
    for (const [data, binary] of early) await this.receive(conn, data, binary);
  }

  private scheduleExpiry(conn: Connection) {
    const wait = conn.identity.expiresAt - this.now();
    if (!Number.isFinite(wait)) return;
    conn.timers.push(
      setTimeout(
        () => this.close(conn, CLOSE.token, 'token_expired'),
        Math.max(0, Math.min(wait, 2 ** 31 - 1)),
      ),
    );
  }

  private send(conn: Connection, event: Json) {
    this.sendRaw(conn, JSON.stringify(event));
  }

  private sendRaw(conn: Connection, data: string | Uint8Array) {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) return;
    if (conn.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      conn.ws.terminate();
      this.drop(conn);
      return;
    }
    conn.ws.send(data);
  }

  close(conn: Connection, code: number, reason: string) {
    if (conn.closed) return;
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.close(code, reason);
    this.drop(conn);
  }

  private drop(conn: Connection) {
    if (conn.closed) return;
    conn.closed = true;
    for (const timer of conn.timers) clearTimeout(timer);
    for (const panelId of conn.docs) this.docs.leave(conn.id, panelId);
    conn.docs.clear();
    this.connections.delete(conn.id);
    const room = this.byChat.get(conn.chatId);
    room?.delete(conn);
    if (room && room.size === 0) this.byChat.delete(conn.chatId);
    if (conn.ready) this.presenceChanged(conn.chatId);
  }

  /* ---------- Frames from a page ---------- */

  private allowed(conn: Connection, size: number): boolean {
    let person = this.people.get(conn.identity.userId);
    if (!person) {
      person = new TokenBucket(PERSON_BURST, PERSON_RATE, this.now);
      this.people.set(conn.identity.userId, person);
    }
    return conn.frames.take() && conn.bytes.take(size) && person.take();
  }

  async receive(
    conn: Connection,
    data: RawData,
    binary: boolean,
  ): Promise<void> {
    if (conn.closed) return;
    const buffer = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data);
    if (!this.allowed(conn, buffer.length))
      return this.close(conn, CLOSE.rate, 'rate_limited');
    if (binary) {
      if (!conn.ready) return;
      const ok = await this.docs.receive(conn.peer, new Uint8Array(buffer));
      if (!ok) this.close(conn, CLOSE.protocol, 'bad_frame');
      return;
    }
    let message: Json;
    try {
      const parsed: unknown = JSON.parse(buffer.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('not an object');
      message = parsed as Json;
    } catch {
      return this.close(conn, CLOSE.protocol, 'bad_frame');
    }
    switch (message.type) {
      case 'hello':
        return this.hello(conn, message);
      case 'auth':
        return this.reauth(conn, message);
      case 'typing':
      case 'typing.stop':
        return this.typing(conn, message.type === 'typing');
      case 'doc.join':
        return this.joinDoc(conn, message.panel_id);
      case 'doc.leave':
        if (
          typeof message.panel_id === 'string' &&
          conn.docs.delete(message.panel_id)
        )
          this.docs.leave(conn.id, message.panel_id);
        return;
      default:
        return;
    }
  }

  /** The page says it is ready, with the newest message it has (or when it read the thread), and gets who is here and what it missed. */
  private async hello(conn: Connection, message: Json) {
    if (conn.ready) return;
    conn.ready = true;
    const liveNotes = await liveNotesAllowed(
      this.prisma,
      this.plans,
      conn.chatId,
    ).catch(() => false);
    if (conn.closed) return;
    conn.liveNotes = liveNotes;
    this.send(conn, {
      type: 'welcome',
      connection_id: conn.id,
      user_id: conn.identity.userId,
      can_write: conn.canWrite,
      live_notes: liveNotes,
      people: this.peopleIn(conn.chatId),
      limits: {
        typing_every_ms: TYPING_EVERY_MS,
        typing_ttl_ms: TYPING_TTL_MS,
        max_update_bytes: MAX_UPDATE_BYTES,
        max_doc_bytes: MAX_DOC_BYTES,
      },
    });
    this.presenceChanged(conn.chatId);
    await this.catchUp(conn, message.after, message.since);
    // After the stored messages, so the question a reply answers is already on the page: where each reply being written stands.
    if (!conn.closed)
      for (const event of this.replies.replay(conn.chatId))
        this.send(conn, event);
  }

  /** Messages stored since the page's newest (or since it read the thread), oldest first; past CATCHUP_LIMIT the page is told to read the rest itself. */
  private async catchUp(conn: Connection, after: unknown, since: unknown) {
    try {
      let from: Date | null = null;
      if (typeof after === 'string' && UUID.test(after)) {
        // deleted: only the moment of the page's newest message is read, which stands whether or not that message has since been deleted.
        const row = await this.prisma.message.findFirst({
          where: { id: after, chat_id: conn.chatId },
          select: { created_at: true },
        });
        from = row?.created_at ?? null;
      }
      if (!from && typeof since === 'string') {
        const parsed = new Date(since);
        if (!Number.isNaN(parsed.getTime())) from = parsed;
      }
      if (!from) return;
      const rows = await this.prisma.message.findMany({
        where: {
          chat_id: conn.chatId,
          created_at: { gt: from },
          ...LIVE_MESSAGE,
        },
        include: MESSAGE_ROW_INCLUDE,
        orderBy: { created_at: 'asc' },
        take: CATCHUP_LIMIT + 1,
      });
      this.send(conn, {
        type: 'catchup',
        messages: (rows ?? []).slice(0, CATCHUP_LIMIT),
        complete: (rows ?? []).length <= CATCHUP_LIMIT,
      });
    } catch (error) {
      this.logger.warn(`Could not catch a connection up: ${errorKind(error)}`);
    }
  }

  /** A fresh token for the same person keeps the connection past the old token's expiry. */
  private async reauth(conn: Connection, message: Json) {
    const next = await identify(
      this.jwt,
      this.prisma,
      typeof message.token === 'string' ? message.token : null,
      this.production,
    ).catch(() => 'token' as const);
    if (next === 'session')
      return this.close(conn, CLOSE.session, 'session_ended');
    if (next === 'token' || next.userId !== conn.identity.userId)
      return this.close(conn, CLOSE.token, 'token');
    conn.identity = next;
    for (const timer of conn.timers) clearTimeout(timer);
    conn.timers = [];
    this.scheduleExpiry(conn);
  }

  private typing(conn: Connection, on: boolean) {
    if (!conn.ready || !conn.canWrite) return;
    const now = this.now();
    if (on) {
      if (now - conn.lastTyping < TYPING_EVERY_MS) return;
      conn.lastTyping = now;
    } else conn.lastTyping = 0;
    this.handle(
      {
        kind: 'chat',
        chat_id: conn.chatId,
        event: on
          ? {
              type: 'typing',
              user_id: conn.identity.userId,
              name: conn.identity.name,
              except: conn.id,
            }
          : {
              type: 'typing.stop',
              user_id: conn.identity.userId,
              except: conn.id,
            },
      },
      true,
    );
  }

  private async joinDoc(conn: Connection, panelId: unknown) {
    if (!conn.ready || typeof panelId !== 'string' || !UUID.test(panelId))
      return;
    if (conn.docs.has(panelId)) return;
    const refuse = (reason: keyof typeof REFUSALS | 'not_note', text: string) =>
      this.send(conn, {
        type: 'doc.refused',
        panel_id: panelId,
        reason,
        message: text,
      });
    if (conn.docs.size >= MAX_DOCS_PER_CONNECTION)
      return refuse('crowded', REFUSALS.crowded);
    const panel = await this.prisma.panel.findUnique({
      where: { id: panelId },
      select: { chat_id: true, type: true, is_active: true },
    });
    if (!panel || panel.chat_id !== conn.chatId || panel.is_active === false)
      return refuse('missing', REFUSALS.missing);
    if (!sharedKindOf(panel.type))
      return refuse(
        'not_note',
        'Only notes and code panels are edited together live.',
      );
    if (
      !(await liveNotesAllowed(this.prisma, this.plans, conn.chatId).catch(
        () => false,
      ))
    )
      return refuse('plan', REFUSALS.plan);
    if (conn.closed || conn.docs.has(panelId)) return;
    conn.docs.add(panelId);
    if (!(await this.docs.join(conn.peer, panelId, conn.chatId)))
      conn.docs.delete(panelId);
    if (conn.closed) this.docs.leave(conn.id, panelId);
  }

  /* ---------- Presence ---------- */

  private localPeople(chatId: string): PresenceEntry[] {
    const people = new Map<string, PresenceEntry>();
    for (const conn of this.byChat.get(chatId) ?? []) {
      if (!conn.ready) continue;
      const entry = people.get(conn.identity.userId);
      if (entry) entry.connections += 1;
      else
        people.set(conn.identity.userId, {
          user_id: conn.identity.userId,
          name: conn.identity.name,
          username: conn.identity.username,
          avatar_url: conn.identity.avatarUrl,
          connections: 1,
        });
    }
    return [...people.values()];
  }

  /** Everyone in the chat on every copy, one entry a person. */
  peopleIn(chatId: string): PresenceEntry[] {
    const people = new Map<string, PresenceEntry>();
    const add = (entry: PresenceEntry) => {
      const current = people.get(entry.user_id);
      if (current) current.connections += entry.connections;
      else people.set(entry.user_id, { ...entry });
    };
    this.localPeople(chatId).forEach(add);
    const now = this.now();
    for (const [copy, seen] of this.remotePresence.get(chatId) ?? []) {
      if (now - seen.at > PRESENCE_TTL_MS)
        this.remotePresence.get(chatId)?.delete(copy);
      else seen.people.forEach(add);
    }
    return [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private presenceChanged(chatId: string) {
    this.bus.publish({
      kind: 'presence',
      chat_id: chatId,
      people: this.localPeople(chatId),
    });
    this.deliverPresence(chatId);
  }

  private deliverPresence(chatId: string) {
    const conns = this.byChat.get(chatId);
    if (!conns?.size) return;
    const frame = JSON.stringify({
      type: 'presence',
      people: this.peopleIn(chatId),
    });
    for (const conn of conns) if (conn.ready) this.sendRaw(conn, frame);
  }

  private heartbeat() {
    for (const chatId of this.byChat.keys())
      this.bus.publish({
        kind: 'presence',
        chat_id: chatId,
        people: this.localPeople(chatId),
      });
    const now = this.now();
    for (const [chatId, copies] of this.remotePresence) {
      let changed = false;
      for (const [copy, seen] of copies)
        if (now - seen.at > PRESENCE_TTL_MS) {
          copies.delete(copy);
          changed = true;
        }
      if (!copies.size) this.remotePresence.delete(chatId);
      if (changed) this.deliverPresence(chatId);
    }
  }

  /* ---------- Events ---------- */

  /** An event from a route on this copy (`local`) or from another copy: delivered to this copy's connections, and a local one published for the others. */
  handle(header: BusHeader, local: boolean) {
    if (local) this.bus.publish(header);
    switch (header.kind) {
      case 'chat': {
        // Noted even with nobody connected: the next person to open the chat may arrive part way through this reply.
        this.replies.note(
          header.chat_id,
          header.event as { type: string } & Json,
        );
        const conns = this.byChat.get(header.chat_id);
        if (!conns?.size) return;
        const { except, ...event } = header.event as Json & {
          except?: string;
        };
        const frame = JSON.stringify(event);
        for (const conn of conns)
          if (conn.ready && conn.id !== except) this.sendRaw(conn, frame);
        return;
      }
      case 'recheck':
        void this.recheckWhere((conn) =>
          Boolean(
            (header.chat_id && conn.chatId === header.chat_id) ||
            (header.project_id && conn.projectId === header.project_id) ||
            (header.user_id && conn.identity.userId === header.user_id) ||
            (header.session_id &&
              conn.identity.sessionId === header.session_id),
          ),
        );
        return;
      case 'chat-deleted': {
        for (const conn of [...(this.byChat.get(header.chat_id) ?? [])]) {
          this.send(conn, { type: 'chat.deleted', chat_id: header.chat_id });
          this.close(conn, CLOSE.missing, 'chat_deleted');
        }
        return;
      }
      default:
        return;
    }
  }

  private fromBus(header: BusHeader, body: Uint8Array | null, from: string) {
    switch (header.kind) {
      case 'doc-update':
      case 'doc-awareness':
        return this.docs.fromBus(header.kind, header.panel_id, body);
      case 'presence': {
        if (!this.byChat.has(header.chat_id)) return;
        const copies =
          this.remotePresence.get(header.chat_id) ??
          new Map<string, { people: PresenceEntry[]; at: number }>();
        copies.set(from, {
          people: Array.isArray(header.people) ? header.people : [],
          at: this.now(),
        });
        this.remotePresence.set(header.chat_id, copies);
        return this.deliverPresence(header.chat_id);
      }
      case 'presence-query':
        if (this.byChat.has(header.chat_id))
          this.bus.publish({
            kind: 'presence',
            chat_id: header.chat_id,
            people: this.localPeople(header.chat_id),
          });
        return;
      default:
        return this.handle(header, false);
    }
  }

  /* ---------- Checking again ---------- */

  private async recheckWhere(match: (conn: Connection) => boolean) {
    await Promise.all(
      [...this.connections.values()]
        .filter(match)
        .map((conn) => this.recheck(conn)),
    );
  }

  private async recheckAll() {
    await this.recheckWhere(() => true);
  }

  /** The token, the session, access to the chat, and for open notes the plan, checked again; whatever no longer holds closes the connection or the note. */
  async recheck(conn: Connection): Promise<void> {
    if (conn.closed) return;
    try {
      if (this.now() >= conn.identity.expiresAt)
        return this.close(conn, CLOSE.token, 'token_expired');
      if (!(await sessionAlive(this.prisma, conn.identity)))
        return this.close(conn, CLOSE.session, 'session_ended');
      const access = await getChatAccess(
        this.prisma,
        conn.identity.userId,
        conn.chatId,
      );
      if (!access) {
        this.send(conn, { type: 'chat.deleted', chat_id: conn.chatId });
        return this.close(conn, CLOSE.missing, 'chat_deleted');
      }
      if (!chatAccessAllows(access, 'read'))
        return this.close(conn, CLOSE.access, 'access_removed');
      conn.projectId = access.projectId;
      const canWrite = chatAccessAllows(access, 'write');
      if (canWrite !== conn.canWrite) {
        conn.canWrite = canWrite;
        this.send(conn, { type: 'access', can_write: canWrite });
      }
      // The chat owner's plan can change either way while people are here: notes open together close (saved first), or the page learns it may open them together.
      const liveNotes = await liveNotesAllowed(
        this.prisma,
        this.plans,
        conn.chatId,
      );
      if (liveNotes !== conn.liveNotes) {
        conn.liveNotes = liveNotes;
        if (!liveNotes && conn.docs.size) {
          const open = [...conn.docs];
          conn.docs.clear();
          await this.docs.eject(conn.peer, 'plan', open);
        }
        this.send(conn, { type: 'live_notes', allowed: liveNotes });
      }
    } catch (error) {
      // A database that cannot answer right now is not a reason to drop people; the next check runs in a minute.
      this.logger.warn(
        `Could not check a live connection again: ${errorKind(error)}`,
      );
    }
  }

  private tick() {
    this.replies.sweep();
    const frame = JSON.stringify({ type: 'tick' });
    for (const conn of [...this.connections.values()]) {
      if (!conn.alive) {
        conn.ws.terminate();
        this.drop(conn);
        continue;
      }
      conn.alive = false;
      if (conn.ws.readyState === WebSocket.OPEN) conn.ws.ping();
      if (conn.ready) this.sendRaw(conn, frame);
    }
    const online = new Set(
      [...this.connections.values()].map((conn) => conn.identity.userId),
    );
    for (const userId of this.people.keys())
      if (!online.has(userId)) this.people.delete(userId);
  }

  /** How many connections this copy holds, for tests and health. */
  get size(): number {
    return this.connections.size;
  }

  onModuleDestroy() {
    for (const interval of this.intervals) clearInterval(interval);
    for (const conn of [...this.connections.values()])
      this.close(conn, 1012, 'restarting');
    this.wss?.close();
    this.bus.close();
  }
}
