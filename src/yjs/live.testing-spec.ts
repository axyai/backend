/**
 * Test helpers only (the name keeps it out of the build and the test list). Copies of the live server (yjs.gateway.ts) on real HTTP servers on free ports, talking to each other through an in-memory bus that carries exactly what Redis would, over one in-memory database built on the access world (common/access/fake-prisma.testing-spec.ts); and a page's side of the connection on a real WebSocket. Nothing connects to a database, Redis, or anything outside this process.
 */
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { ids, world } from '../common/access/fake-prisma.testing-spec';
import type { PrismaService } from '../prisma/prisma.service';
import { PanelsService } from '../panels/panels.service';
import type { PlanLimitsService } from '../common/plan-limits.service';
import { YjsGateway, LIVE_PROTOCOL } from './yjs.gateway';
import { LiveEvents } from './live-events.service';
import {
  FRAME_AWARENESS,
  FRAME_SYNC,
  LiveDocsService,
  decodeFrame,
  encodeFrame,
} from './live-docs.service';
import { YjsPersistenceService } from './yjs-persistence.service';
import { MemoryBusHub } from './live-bus';

export const SECRET = 'a-test-secret-that-is-long-enough';
export const NOTE_ID = '9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a';
export const CODE_ID = '9b9b9b9b-9b9b-49b9-89b9-9b9b9b9b9b9b';
export const GRAPH_ID = '8c8c8c8c-8c8c-48c8-88c8-8c8c8c8c8c8c';

export const names: Record<string, string> = {
  [ids.owner]: 'Emmy Noether',
  [ids.participant]: 'Carl Friedrich Gauss',
  [ids.viewer]: 'Sofia Kovalevskaya',
  [ids.editor]: 'Leonhard Euler',
  [ids.stranger]: 'Bernhard Riemann',
};

type Row = Record<string, unknown>;

/** The access world plus users, sessions, messages, panels with versions, and the two Yjs tables, in memory. */
export function memoryDatabase() {
  const w = world();
  const { mocks } = w;
  const sessions = new Map<string, string>();
  const messages: Row[] = [];
  const yjsDocuments: Row[] = [];
  const yjsUpdates: Row[] = [];
  let tick = 0;
  const stamp = () => new Date(Date.now() + tick++);
  const panels: Row[] = [
    {
      id: NOTE_ID,
      chat_id: ids.chat,
      type: 'note',
      title: 'Invariants',
      created_by: ids.owner,
      created_at: new Date(0),
      last_modified_at: new Date(0),
      last_modified_by: ids.owner,
      is_active: true,
    },
    {
      id: CODE_ID,
      chat_id: ids.chat,
      type: 'code',
      title: 'Code',
      created_by: ids.owner,
      created_at: new Date(0),
      last_modified_at: new Date(0),
      last_modified_by: ids.owner,
      is_active: true,
    },
    {
      id: GRAPH_ID,
      chat_id: ids.chat,
      type: 'graph',
      title: 'Graph',
      created_by: ids.owner,
      created_at: new Date(0),
      last_modified_at: new Date(0),
      last_modified_by: ids.owner,
      is_active: true,
    },
  ];
  const versions: Row[] = [
    {
      id: 'v1',
      panel_id: NOTE_ID,
      version_number: 1,
      content: JSON.stringify({
        format: 'axya.note',
        version: 1,
        doc: {
          type: 'doc',
          content: [
            {
              type: 'heading',
              attrs: { level: 2 },
              content: [{ type: 'text', text: 'Hilbert' }],
            },
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Every ' },
                { type: 'text', text: 'invariant', marks: [{ type: 'bold' }] },
                { type: 'text', text: ' ring is finitely generated: ' },
                { type: 'inlineMath', attrs: { latex: 'k[V]^G' } },
              ],
            },
          ],
        },
      }),
      created_at: new Date(Date.now() - 3_600_000),
      created_by: ids.owner,
      is_current: false,
      is_diff: false,
      is_original: true,
      parent_version_id: null,
    },
  ];

  mocks.user.findUnique.mockImplementation(
    (args: {
      where: { id: string };
      select?: { sessions?: { where: { id: string } } };
    }) => {
      const name = names[args.where.id];
      if (!name) return Promise.resolve(null);
      const sid = args.select?.sessions?.where.id;
      return Promise.resolve({
        id: args.where.id,
        username: name.split(' ').pop()!.toLowerCase(),
        full_name: name,
        avatar_url: null,
        ...(sid
          ? {
              sessions:
                sessions.get(sid) === args.where.id ? [{ id: sid }] : [],
            }
          : {}),
      });
    },
  );
  mocks.userSession.findFirst.mockImplementation(
    (args: { where: { id: string; user_id: string } }) =>
      Promise.resolve(
        sessions.get(args.where.id) === args.where.user_id
          ? { id: args.where.id }
          : null,
      ),
  );
  mocks.message.findFirst.mockImplementation(
    (args: { where: { id?: string; chat_id: string } }) =>
      Promise.resolve(
        messages.find(
          (m) => m.id === args.where.id && m.chat_id === args.where.chat_id,
        ) ?? null,
      ),
  );
  mocks.message.findMany.mockImplementation(
    (args: {
      where: { chat_id: string; created_at: { gt: Date } };
      take: number;
    }) =>
      Promise.resolve(
        messages
          .filter(
            (m) =>
              m.chat_id === args.where.chat_id &&
              (m.created_at as Date) > args.where.created_at.gt,
          )
          .sort(
            (a, b) =>
              (a.created_at as Date).getTime() -
              (b.created_at as Date).getTime(),
          )
          .slice(0, args.take),
      ),
  );
  mocks.message.findUnique.mockImplementation(
    (args: { where: { id: string } }) =>
      Promise.resolve(messages.find((m) => m.id === args.where.id) ?? null),
  );

  const newest = (panelId: string) =>
    versions
      .filter((v) => v.panel_id === panelId)
      .sort(
        (a, b) => (b.version_number as number) - (a.version_number as number),
      )[0] ?? null;
  mocks.panel.findUnique.mockImplementation(
    (args: { where: { id: string }; include?: unknown }) => {
      const panel = panels.find((p) => p.id === args.where.id);
      if (!panel) return Promise.resolve(null);
      const top = newest(panel.id as string);
      return Promise.resolve({
        ...panel,
        versions: top ? [top] : [],
        creator: null,
        last_modifier: null,
      });
    },
  );
  mocks.panel.update.mockImplementation(
    (args: { where: { id: string }; data: Row }) => {
      const panel = panels.find((p) => p.id === args.where.id)!;
      Object.assign(panel, args.data);
      return Promise.resolve(panel);
    },
  );
  mocks.panelVersion.findUnique.mockImplementation(
    (args: { where: { id: string } }) =>
      Promise.resolve(versions.find((v) => v.id === args.where.id) ?? null),
  );
  mocks.panelVersion.findFirst.mockImplementation(
    (args: { where: { panel_id: string } }) =>
      Promise.resolve(newest(args.where.panel_id)),
  );
  mocks.panelVersion.update.mockImplementation(
    (args: { where: { id: string }; data: Row }) => {
      const version = versions.find((v) => v.id === args.where.id)!;
      Object.assign(version, args.data);
      return Promise.resolve(version);
    },
  );
  mocks.panelVersion.updateMany.mockImplementation(
    (args: {
      where: { panel_id: string; is_current?: boolean };
      data: Row;
    }) => {
      const hit = versions.filter(
        (v) =>
          v.panel_id === args.where.panel_id &&
          (args.where.is_current === undefined ||
            v.is_current === args.where.is_current),
      );
      hit.forEach((v) => Object.assign(v, args.data));
      return Promise.resolve({ count: hit.length });
    },
  );
  mocks.panelVersion.create.mockImplementation((args: { data: Row }) => {
    const row = {
      id: `v${versions.length + 1}`,
      is_diff: false,
      is_original: false,
      ...args.data,
    };
    versions.push(row);
    return Promise.resolve(row);
  });
  mocks.panelVersion.findMany.mockImplementation(
    (args: { where: { panel_id: string } }) =>
      Promise.resolve(
        versions.filter((v) => v.panel_id === args.where.panel_id),
      ),
  );
  mocks.panelReference.findMany.mockResolvedValue([]);

  mocks.yjsDocument.findUnique.mockImplementation(
    (args: { where: { room_name: string } }) =>
      Promise.resolve(
        yjsDocuments.find((d) => d.room_name === args.where.room_name) ?? null,
      ),
  );
  mocks.yjsDocument.upsert.mockImplementation(
    (args: { where: { room_name: string }; create: Row; update: Row }) => {
      const found = yjsDocuments.find(
        (d) => d.room_name === args.where.room_name,
      );
      if (found) Object.assign(found, args.update, { updated_at: stamp() });
      else yjsDocuments.push({ ...args.create, updated_at: stamp() });
      return Promise.resolve({});
    },
  );
  mocks.yjsDocument.deleteMany.mockImplementation(
    (args: { where: { room_name: string } }) => {
      for (let i = yjsDocuments.length - 1; i >= 0; i -= 1)
        if (yjsDocuments[i].room_name === args.where.room_name)
          yjsDocuments.splice(i, 1);
      return Promise.resolve({ count: 1 });
    },
  );
  mocks.yjsUpdate.findMany.mockImplementation(
    (args: { where: { room_name: string } }) =>
      Promise.resolve(
        yjsUpdates.filter((u) => u.room_name === args.where.room_name),
      ),
  );
  mocks.yjsUpdate.create.mockImplementation((args: { data: Row }) => {
    yjsUpdates.push({ id: `u${tick}`, ...args.data, created_at: stamp() });
    return Promise.resolve({});
  });
  mocks.yjsUpdate.deleteMany.mockImplementation(
    (args: { where: { id?: { in: string[] }; room_name?: string } }) => {
      for (let i = yjsUpdates.length - 1; i >= 0; i -= 1) {
        const row = yjsUpdates[i];
        if (
          (args.where.id && args.where.id.in.includes(row.id as string)) ||
          (args.where.room_name && row.room_name === args.where.room_name)
        )
          yjsUpdates.splice(i, 1);
      }
      return Promise.resolve({ count: 1 });
    },
  );

  // One room lock at a time, as Postgres's advisory lock would hold them.
  let lock: Promise<unknown> = Promise.resolve();
  const prisma = new Proxy(w.prisma as unknown as Record<string, unknown>, {
    get: (target, key: string) => {
      if (key === '$transaction')
        return (run: (tx: unknown) => Promise<unknown>) => {
          const next = lock.then(() => run(prisma));
          lock = next.catch(() => undefined);
          return next;
        };
      if (key === '$executeRaw' || key === '$queryRaw')
        return () => Promise.resolve(1);
      return target[key];
    },
  }) as unknown as PrismaService;

  const chats = w.chats as {
    id: string;
    created_by: string | null;
    project_id: string | null;
    participants: string[];
  }[];
  return {
    mocks,
    chats,
    prisma,
    sessions,
    messages,
    panels,
    versions,
    yjsDocuments,
    yjsUpdates,
  };
}

export type MemoryDatabase = ReturnType<typeof memoryDatabase>;

/** Whose plans include collaboration, by person. */
export function fakePlans(collaborators: Set<string>) {
  return {
    allowance: (userId: string) =>
      Promise.resolve({
        entitlements: { collaboration: collaborators.has(userId) },
      }),
  } as unknown as PlanLimitsService;
}

export interface Copy {
  gateway: YjsGateway;
  events: LiveEvents;
  docs: LiveDocsService;
  panels: PanelsService;
  persistence: YjsPersistenceService;
  url: string;
  server: Server;
  close(): Promise<void>;
}

/** One copy of the server on a free port, on the shared database and bus. */
export async function startCopy(
  db: MemoryDatabase,
  hub: MemoryBusHub,
  plans: PlanLimitsService,
): Promise<Copy> {
  const jwt = new JwtService({ secret: SECRET });
  const events = new LiveEvents(db.prisma);
  const persistence = new YjsPersistenceService(db.prisma);
  const panels = new PanelsService(db.prisma);
  const docs = new LiveDocsService(db.prisma, persistence, panels, events);
  docs.timing = { quiet: 80, maxWait: 400, idle: 50 };
  const config = { get: () => 'test' } as unknown as ConfigService;
  const gateway = new YjsGateway(jwt, db.prisma, plans, events, docs, config);
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  gateway.attach(server, hub.connect());
  const { port } = server.address() as AddressInfo;
  return {
    gateway,
    events,
    docs,
    panels,
    persistence,
    server,
    url: `ws://127.0.0.1:${port}/live`,
    close: async () => {
      gateway.onModuleDestroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export function token(
  userId: string,
  options: { sid?: string; typ?: string; expiresIn?: number } = {},
) {
  return new JwtService({ secret: SECRET }).sign(
    {
      sub: userId,
      typ: options.typ ?? 'access',
      ...(options.sid ? { sid: options.sid } : {}),
    },
    { expiresIn: options.expiresIn ?? 900 },
  );
}

type Json = Record<string, unknown>;

/** A page's side: the socket, everything it heard, and helpers to wait for what it expects. */
export class Page {
  readonly json: Json[] = [];
  readonly binary: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;
  opened = false;
  failed = false;
  private waiters: (() => void)[] = [];
  readonly ws: WebSocket;

  constructor(
    url: string,
    chatId: string,
    accessToken: string | null,
    origin = 'http://localhost:2340',
  ) {
    const protocols = [
      LIVE_PROTOCOL,
      ...(accessToken ? [`bearer.${accessToken}`] : []),
    ];
    this.ws = new WebSocket(`${url}?chat=${chatId}`, protocols, {
      headers: { Origin: origin },
    });
    this.ws.on('open', () => {
      this.opened = true;
      this.wake();
    });
    this.ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) this.binary.push(new Uint8Array(data));
      else this.json.push(JSON.parse(data.toString()) as Json);
      this.wake();
    });
    this.ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
      this.wake();
    });
    this.ws.on('error', () => {
      this.failed = true;
      this.wake();
    });
  }

  private wake() {
    const waiting = this.waiters;
    this.waiters = [];
    waiting.forEach((resolve) => resolve());
  }

  /** Waits until `test` holds, or fails after `ms`. */
  async until<T>(
    test: () => T | undefined | null | false,
    ms = 2_000,
    what = 'the expected message',
  ): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = test();
      if (value) return value;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for ${what}.`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 50));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  next(
    type: string,
    ms?: number,
    where: (event: Json) => boolean = () => true,
  ) {
    return this.until(
      () => this.json.find((event) => event.type === type && where(event)),
      ms,
      `"${type}"`,
    );
  }

  saw(type: string) {
    return this.json.filter((event) => event.type === type);
  }

  async closedWith(ms = 2_000) {
    return (await this.until(() => this.closed, ms, 'the socket to close'))
      .code;
  }

  send(event: Json) {
    this.ws.send(JSON.stringify(event));
  }

  sendBinary(frame: Uint8Array) {
    this.ws.send(frame, { binary: true });
  }

  /** Connects and says hello; resolves on welcome. */
  async ready(hello: Json = {}) {
    await this.until(
      () => this.opened || this.closed,
      2_000,
      'the socket to open',
    );
    if (this.closed) throw new Error(`closed ${this.closed.code}`);
    this.send({ type: 'hello', ...hello });
    return this.next('welcome');
  }

  close() {
    this.ws.close();
  }
}

/** A page's copy of a shared note, synced over its Page with the standard protocol. */
export class NotePage {
  readonly doc = new Y.Doc();
  synced = false;

  constructor(
    readonly page: Page,
    readonly panelId: string,
  ) {
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === this) return;
      const encoder = encoding.createEncoder();
      syncProtocol.writeUpdate(encoder, update);
      page.sendBinary(
        encodeFrame(FRAME_SYNC, panelId, encoding.toUint8Array(encoder)),
      );
    });
    page.ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) return;
      const frame = decodeFrame(new Uint8Array(data));
      if (!frame || frame.panelId !== panelId || frame.kind !== FRAME_SYNC)
        return;
      const decoder = decoding.createDecoder(frame.body);
      const encoder = encoding.createEncoder();
      const type = syncProtocol.readSyncMessage(
        decoder,
        encoder,
        this.doc,
        this,
      );
      if (type === syncProtocol.messageYjsSyncStep2) this.synced = true;
      if (encoding.length(encoder) > 0)
        page.sendBinary(
          encodeFrame(FRAME_SYNC, panelId, encoding.toUint8Array(encoder)),
        );
    });
  }

  /** Joins the note and runs the sync both ways. */
  async join() {
    this.page.send({ type: 'doc.join', panel_id: this.panelId });
    await this.page.next(
      'doc.joined',
      2_000,
      (event) => event.panel_id === this.panelId,
    );
    const encoder = encoding.createEncoder();
    syncProtocol.writeSyncStep1(encoder, this.doc);
    this.page.sendBinary(
      encodeFrame(FRAME_SYNC, this.panelId, encoding.toUint8Array(encoder)),
    );
    await this.page.until(() => this.synced, 2_000, 'the note to sync');
  }

  sendAwareness(entries: [number, number, string][]) {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, entries.length);
    for (const [client, clock, state] of entries) {
      encoding.writeVarUint(encoder, client);
      encoding.writeVarUint(encoder, clock);
      encoding.writeVarString(encoder, state);
    }
    this.page.sendBinary(
      encodeFrame(
        FRAME_AWARENESS,
        this.panelId,
        encoding.toUint8Array(encoder),
      ),
    );
  }

  /** The awareness states this page heard, decoded. */
  awareness(): [number, number, Json | null][] {
    const out: [number, number, Json | null][] = [];
    for (const data of this.page.binary) {
      const frame = decodeFrame(data);
      if (
        !frame ||
        frame.kind !== FRAME_AWARENESS ||
        frame.panelId !== this.panelId
      )
        continue;
      const decoder = decoding.createDecoder(frame.body);
      const count = decoding.readVarUint(decoder);
      for (let i = 0; i < count; i += 1)
        out.push([
          decoding.readVarUint(decoder),
          decoding.readVarUint(decoder),
          JSON.parse(decoding.readVarString(decoder)) as Json | null,
        ]);
    }
    return out;
  }

  text() {
    return this.doc.getXmlFragment('default').toJSON();
  }
}

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
