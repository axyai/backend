/**
 * Notes edited together: each note open on this copy of the server is a room holding its Yjs document, the people (connections) in it, and their cursors. The document speaks the standard Yjs sync and awareness protocols (y-protocols), carried on the chat's live connection (yjs.gateway.ts) as binary frames tagged with the panel's id.
 *
 * The shared document is the one source of truth while a note is shared (yjs/collaboration.ts decides when). Every change is stored as it arrives (yjs_updates) and folded into a snapshot now and then (yjs-persistence.service.ts); a moment after the changes stop, the document is saved into the panel's versions by the shared version rule (panels/version-rule.ts), so `GET /panels/:id`, History, and the assistant read what the note says. A note that was never shared is seeded from its newest version the first time it is opened; a note changed while it was not shared (the plan stopped allowing it, then allowed it again) is brought up to date from its versions; a restore replaces the document's content as one change everyone sees.
 *
 * Limits: one change at most MAX_UPDATE_BYTES, a document at most MAX_DOC_BYTES; past either the change is refused with `doc.refused` and the page reads the note again. People who can only read the chat get the document and cursors and nothing they send is applied. A cursor is checked and rebuilt by the server: only a selection (two relative positions) and the person's name from their account go out to others. Contents are never logged.
 */
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { PrismaService } from '../prisma/prisma.service';
import { PanelsService } from '../panels/panels.service';
import { LiveEvents } from './live-events.service';
import {
  docKind,
  sharedKindOf,
  sharedKindOfContent,
  type SharedKind,
} from './shared-doc';
import { YjsPersistenceService, errorKind } from './yjs-persistence.service';
import {
  COMPACT_AFTER_UPDATES,
  DOC_IDLE_MS,
  FLUSH_MAX_WAIT_MS,
  FLUSH_QUIET_MS,
  MAX_AWARENESS_BYTES,
  MAX_DOC_BYTES,
  MAX_UPDATE_BYTES,
} from './live-limits';
import type { LiveBus } from './live-bus';

/** A binary frame's first number: what it carries. */
export const FRAME_SYNC = 0;
export const FRAME_AWARENESS = 1;

/** One connection in a note's room, as the gateway hands it over. */
export interface DocPeer {
  id: string;
  userId: string;
  name: string;
  /** Whether this person may change the note (they write in the chat); read on every frame, so a change of role applies at once. */
  canWrite: boolean;
  sendBinary(frame: Uint8Array): void;
  sendJson(event: Record<string, unknown>): void;
}

export type DocRefusal =
  'too_large' | 'read_only' | 'plan' | 'missing' | 'crowded';

export const REFUSALS: Record<DocRefusal, string> = {
  too_large:
    'This note has reached its size limit, so your last change was not kept. Split it into two notes to keep writing.',
  read_only: 'You can read this note but not change it.',
  plan: "Editing this note together needs the chat owner's plan to include collaboration. It saves as before.",
  missing: 'That note does not exist any more.',
  crowded: 'Too many notes are open in this tab. Close one to open another.',
};

interface AwarenessEntry {
  clock: number;
  state: Record<string, unknown> | null;
  /** The connection that announced it, or null for another copy's. */
  owner: string | null;
}

interface Room {
  panelId: string;
  chatId: string;
  /** What the document holds (shared-doc.ts): a note, or a code panel's source; read with the panel when the room loads. */
  kind: SharedKind;
  name: string;
  doc: Y.Doc;
  peers: Map<string, { peer: DocPeer; clients: Set<number> }>;
  awareness: Map<number, AwarenessEntry>;
  ready: Promise<boolean>;
  /** The encoded size last measured, and the bytes applied since. */
  size: number;
  grown: number;
  /** Changes stored since the last compaction. */
  stored: number;
  writes: Promise<void>;
  failedWrites: number;
  /** Who opened the unsaved stretch (credited with a new version), and who changed the note last. */
  firstAuthor: string | null;
  lastAuthor: string | null;
  /** Everyone who changed the note in the unsaved stretch, kept on the version it is saved into (panel_versions.contributors). */
  authors: Set<string>;
  dirtySince: number | null;
  flushTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  flushing: Promise<unknown> | null;
  closed: boolean;
}

const ORIGIN_LOAD = 'load';
const ORIGIN_SERVER = 'server';
const ORIGIN_BUS = 'bus';

export const roomName = (panelId: string) => `panel:${panelId}`;

/** A binary frame: what it carries, the panel, then the protocol's own bytes. */
export function encodeFrame(
  kind: number,
  panelId: string,
  body: Uint8Array,
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, kind);
  encoding.writeVarString(encoder, panelId);
  encoding.writeUint8Array(encoder, body);
  return encoding.toUint8Array(encoder);
}

export function decodeFrame(
  data: Uint8Array,
): { kind: number; panelId: string; body: Uint8Array } | null {
  try {
    const decoder = decoding.createDecoder(data);
    const kind = decoding.readVarUint(decoder);
    const panelId = decoding.readVarString(decoder);
    const body = decoding.readTailAsUint8Array(decoder);
    return { kind, panelId, body };
  } catch {
    return null;
  }
}

/** A relative position as Yjs writes it to JSON, with nothing else in it. */
function relativePosition(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const id = (entry: unknown) => {
    if (entry === null || entry === undefined) return null;
    if (typeof entry !== 'object') return undefined;
    const { client, clock } = entry as Record<string, unknown>;
    return Number.isSafeInteger(client) &&
      Number.isSafeInteger(clock) &&
      (client as number) >= 0 &&
      (clock as number) >= 0
      ? { client, clock }
      : undefined;
  };
  const type = id(input.type);
  const item = id(input.item);
  if (type === undefined || item === undefined) return null;
  const tname = input.tname;
  if (
    tname !== undefined &&
    tname !== null &&
    (typeof tname !== 'string' || tname.length > 64)
  )
    return null;
  const assoc = input.assoc;
  if (assoc !== undefined && assoc !== 0 && assoc !== -1 && assoc !== 1)
    return null;
  return {
    ...(type ? { type } : {}),
    ...(typeof tname === 'string' ? { tname } : {}),
    ...(item ? { item } : {}),
    ...(typeof assoc === 'number' ? { assoc } : {}),
  };
}

/** What a client announced, reduced to what others may see: its selection, and the name from its account. Null when it carries nothing allowed. */
export function sanitizeAwareness(
  raw: string,
  person: { userId: string; name: string },
): Record<string, unknown> | null | undefined {
  if (raw.length > MAX_AWARENESS_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const cursorIn = (parsed as Record<string, unknown>).cursor;
  let cursor: { anchor: unknown; head: unknown } | null = null;
  if (cursorIn && typeof cursorIn === 'object') {
    const anchor = relativePosition(
      (cursorIn as Record<string, unknown>).anchor,
    );
    const head = relativePosition((cursorIn as Record<string, unknown>).head);
    if (anchor && head) cursor = { anchor, head };
  }
  return { user: { id: person.userId, name: person.name }, cursor };
}

function encodeAwareness(
  entries: [number, number, Record<string, unknown> | null][],
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const [client, clock, state] of entries) {
    encoding.writeVarUint(encoder, client);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, JSON.stringify(state));
  }
  return encoding.toUint8Array(encoder);
}

function decodeAwareness(body: Uint8Array): [number, number, string][] | null {
  try {
    const decoder = decoding.createDecoder(body);
    const count = decoding.readVarUint(decoder);
    if (count > 16) return null;
    const out: [number, number, string][] = [];
    for (let i = 0; i < count; i += 1) {
      const client = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const state = decoding.readVarString(decoder);
      out.push([client, clock, state]);
    }
    return out;
  } catch {
    return null;
  }
}

@Injectable()
export class LiveDocsService implements OnModuleDestroy {
  private readonly logger = new Logger(LiveDocsService.name);
  private readonly rooms = new Map<string, Room>();
  private bus: LiveBus | null = null;
  /** How long after the last change a note is saved, the longest it waits, and how long an empty room stays; shortened in tests. */
  timing = {
    quiet: FLUSH_QUIET_MS,
    maxWait: FLUSH_MAX_WAIT_MS,
    idle: DOC_IDLE_MS,
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly persistence: YjsPersistenceService,
    private readonly panels: PanelsService,
    private readonly events: LiveEvents,
  ) {}

  /** The gateway hands over the bus when it starts listening. */
  useBus(bus: LiveBus) {
    this.bus = bus;
  }

  /** How many notes this copy holds open, for tests and health. */
  get openRooms(): number {
    return this.rooms.size;
  }

  /* ---------- Opening and closing a room ---------- */

  private open(panelId: string, chatId: string): Room {
    const existing = this.rooms.get(panelId);
    if (existing && !existing.closed) {
      if (existing.idleTimer) clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
      return existing;
    }
    const doc = new Y.Doc({ gc: true });
    const room: Room = {
      panelId,
      chatId,
      kind: 'note',
      name: roomName(panelId),
      doc,
      peers: new Map(),
      awareness: new Map(),
      ready: Promise.resolve(false),
      size: 0,
      grown: 0,
      stored: 0,
      writes: Promise.resolve(),
      failedWrites: 0,
      firstAuthor: null,
      authors: new Set(),
      lastAuthor: null,
      dirtySince: null,
      flushTimer: null,
      idleTimer: null,
      flushing: null,
      closed: false,
    };
    doc.on('update', (update: Uint8Array, origin: unknown) =>
      this.changed(room, update, origin),
    );
    room.ready = this.load(room).then(
      () => true,
      (error: unknown) => {
        this.logger.error(`Could not open ${room.name}: ${errorKind(error)}`);
        this.close(room, false);
        return false;
      },
    );
    this.rooms.set(panelId, room);
    return room;
  }

  /** Reads the room under its lock, seeding a note that was never shared and bringing one changed while it was not shared up to date. */
  private async load(room: Room) {
    const panel = await this.panels.findOne(room.panelId, {
      userId: '',
      canEdit: false,
      isChatOwner: false,
    });
    room.kind = sharedKindOf(panel.type) ?? 'note';
    const shape = docKind(room.kind);
    const saved = shape.from(panel.current_content);
    const savedAt = new Date(panel.saved_at).getTime();
    let serverChange: Uint8Array | null = null;
    let docIsNewer = false;
    let lastAuthor: string | null = null;
    await this.persistence.withRoomLock(room.name, async (tx) => {
      const stored = await this.persistence.read(room.name, tx);
      if (stored.state) Y.applyUpdate(room.doc, stored.state, ORIGIN_LOAD);
      lastAuthor = stored.lastAuthor;
      if (!stored.state) {
        shape.write(room.doc, saved, ORIGIN_LOAD);
        serverChange = Y.encodeStateAsUpdate(room.doc);
      } else if (!shape.same(shape.read(room.doc), saved)) {
        if (stored.lastChangeAt && savedAt > stored.lastChangeAt.getTime()) {
          const before = Y.encodeStateVector(room.doc);
          shape.write(room.doc, saved, ORIGIN_LOAD);
          serverChange = Y.encodeStateAsUpdate(room.doc, before);
        } else docIsNewer = true;
      }
      if (serverChange)
        await this.persistence.append(room.name, serverChange, null, tx);
    });
    if (serverChange)
      this.bus?.publish(
        { kind: 'doc-update', panel_id: room.panelId },
        serverChange,
      );
    room.size = Y.encodeStateAsUpdate(room.doc).length;
    if (docIsNewer) {
      room.lastAuthor = lastAuthor;
      room.firstAuthor = lastAuthor;
      if (lastAuthor) room.authors.add(lastAuthor);
      this.markDirty(room);
    }
  }

  private close(room: Room, save: boolean) {
    if (room.closed) return;
    room.closed = true;
    if (room.flushTimer) clearTimeout(room.flushTimer);
    if (room.idleTimer) clearTimeout(room.idleTimer);
    this.rooms.delete(room.panelId);
    const finish = async () => {
      if (save) {
        await room.writes;
        if (room.failedWrites > 0) {
          await this.persistence
            .append(room.name, Y.encodeStateAsUpdate(room.doc), room.lastAuthor)
            .catch((error: unknown) =>
              this.logger.error(
                `Could not store ${room.name}: ${errorKind(error)}`,
              ),
            );
        }
        if (room.dirtySince !== null)
          await this.flush(room).catch(() => undefined);
        await this.persistence.compact(room.name);
      }
      room.doc.destroy();
    };
    void finish();
  }

  /* ---------- People ---------- */

  /** Puts a connection in the note's room and starts the sync: the server's state vector and every cursor go out at once; the page answers with what it has that the server lacks. */
  async join(peer: DocPeer, panelId: string, chatId: string): Promise<boolean> {
    const room = this.open(panelId, chatId);
    if (!(await room.ready) || room.closed) {
      peer.sendJson({
        type: 'doc.refused',
        panel_id: panelId,
        reason: 'missing',
        message: REFUSALS.missing,
      });
      return false;
    }
    room.peers.set(peer.id, {
      peer,
      clients: room.peers.get(peer.id)?.clients ?? new Set(),
    });
    peer.sendJson({
      type: 'doc.joined',
      panel_id: panelId,
      can_edit: peer.canWrite,
    });
    const encoder = encoding.createEncoder();
    syncProtocol.writeSyncStep1(encoder, room.doc);
    peer.sendBinary(
      encodeFrame(FRAME_SYNC, panelId, encoding.toUint8Array(encoder)),
    );
    const states = [...room.awareness.entries()].filter(
      ([, entry]) => entry.state !== null,
    );
    if (states.length)
      peer.sendBinary(
        encodeFrame(
          FRAME_AWARENESS,
          panelId,
          encodeAwareness(
            states.map(([client, entry]) => [client, entry.clock, entry.state]),
          ),
        ),
      );
    return true;
  }

  /** Takes a connection out of a note's room, clearing its cursors for everyone; the last one out lets the room go after a while. */
  leave(peerId: string, panelId: string) {
    const room = this.rooms.get(panelId);
    const member = room?.peers.get(peerId);
    if (!room || !member) return;
    room.peers.delete(peerId);
    const gone: [number, number, null][] = [];
    for (const client of member.clients) {
      const entry = room.awareness.get(client);
      if (!entry || entry.state === null) continue;
      entry.clock += 1;
      entry.state = null;
      gone.push([client, entry.clock, null]);
    }
    if (gone.length) {
      const body = encodeAwareness(gone);
      this.broadcast(room, encodeFrame(FRAME_AWARENESS, panelId, body), null);
      this.bus?.publish({ kind: 'doc-awareness', panel_id: panelId }, body);
    }
    if (room.peers.size === 0 && !room.idleTimer)
      room.idleTimer = setTimeout(
        () => this.close(room, true),
        this.timing.idle,
      );
  }

  /** Every room a connection is in. */
  roomsOf(peerId: string): string[] {
    return [...this.rooms.values()]
      .filter((room) => room.peers.has(peerId))
      .map((room) => room.panelId);
  }

  private broadcast(room: Room, frame: Uint8Array, except: string | null) {
    for (const [id, { peer }] of room.peers)
      if (id !== except) peer.sendBinary(frame);
  }

  private refuse(peer: DocPeer, panelId: string, reason: DocRefusal) {
    peer.sendJson({
      type: 'doc.refused',
      panel_id: panelId,
      reason,
      message: REFUSALS[reason],
    });
  }

  /* ---------- Frames from a page ---------- */

  /** A binary frame from a connection that joined the note. Returns false for a malformed frame. */
  async receive(peer: DocPeer, frame: Uint8Array): Promise<boolean> {
    const decoded = decodeFrame(frame);
    if (!decoded) return false;
    const room = this.rooms.get(decoded.panelId);
    if (!room || !room.peers.has(peer.id)) return true;
    await room.ready;
    if (room.closed) return true;
    if (decoded.kind === FRAME_SYNC)
      return this.receiveSync(room, peer, decoded.body);
    if (decoded.kind === FRAME_AWARENESS)
      return this.receiveAwareness(room, peer, decoded.body);
    return false;
  }

  private receiveSync(room: Room, peer: DocPeer, body: Uint8Array): boolean {
    let type: number;
    let payload: Uint8Array;
    try {
      const decoder = decoding.createDecoder(body);
      type = decoding.readVarUint(decoder);
      payload = decoding.readVarUint8Array(decoder);
    } catch {
      return false;
    }
    if (type === syncProtocol.messageYjsSyncStep1) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
      encoding.writeVarUint8Array(
        encoder,
        Y.encodeStateAsUpdate(room.doc, payload),
      );
      peer.sendBinary(
        encodeFrame(FRAME_SYNC, room.panelId, encoding.toUint8Array(encoder)),
      );
      return true;
    }
    if (
      type !== syncProtocol.messageYjsSyncStep2 &&
      type !== syncProtocol.messageYjsUpdate
    )
      return false;
    if (!peer.canWrite) {
      // A reader's page never changes the note; anything it sends is dropped, and it is told once why.
      if (payload.length > 2) this.refuse(peer, room.panelId, 'read_only');
      return true;
    }
    if (payload.length > MAX_UPDATE_BYTES) {
      this.refuse(peer, room.panelId, 'too_large');
      return true;
    }
    if (room.size + room.grown + payload.length > MAX_DOC_BYTES) {
      room.size = Y.encodeStateAsUpdate(room.doc).length;
      room.grown = 0;
      if (room.size + payload.length > MAX_DOC_BYTES) {
        this.refuse(peer, room.panelId, 'too_large');
        return true;
      }
    }
    try {
      Y.applyUpdate(room.doc, payload, peer);
    } catch {
      return false;
    }
    return true;
  }

  private receiveAwareness(
    room: Room,
    peer: DocPeer,
    body: Uint8Array,
  ): boolean {
    if (body.length > MAX_AWARENESS_BYTES * 2) return false;
    const entries = decodeAwareness(body);
    if (!entries) return false;
    const member = room.peers.get(peer.id);
    if (!member) return true;
    const out: [number, number, Record<string, unknown> | null][] = [];
    for (const [client, clock, raw] of entries) {
      const owner = room.awareness.get(client)?.owner;
      // A client id belongs to the connection that first announced it; nobody may move someone else's cursor.
      if (owner !== undefined && owner !== peer.id) continue;
      if (!member.clients.has(client)) {
        if (member.clients.size >= 4) continue;
        member.clients.add(client);
      }
      const state = sanitizeAwareness(raw, peer);
      if (state === undefined) continue;
      const current = room.awareness.get(client);
      if (current && clock < current.clock) continue;
      room.awareness.set(client, { clock, state, owner: peer.id });
      out.push([client, clock, state]);
    }
    if (out.length) {
      const encoded = encodeAwareness(out);
      this.broadcast(
        room,
        encodeFrame(FRAME_AWARENESS, room.panelId, encoded),
        peer.id,
      );
      this.bus?.publish(
        { kind: 'doc-awareness', panel_id: room.panelId },
        encoded,
      );
    }
    return true;
  }

  /* ---------- Changes ---------- */

  /** Every change to a room's document, wherever it came from: the people in the room hear it, a change from a page here is stored and told to the other copies, and the note is saved shortly. */
  private changed(room: Room, update: Uint8Array, origin: unknown) {
    if (origin === ORIGIN_LOAD || room.closed) return;
    room.grown += update.length;
    const frame = (() => {
      const encoder = encoding.createEncoder();
      syncProtocol.writeUpdate(encoder, update);
      return encodeFrame(
        FRAME_SYNC,
        room.panelId,
        encoding.toUint8Array(encoder),
      );
    })();
    const from =
      origin && typeof origin === 'object' && 'id' in origin
        ? (origin as DocPeer)
        : null;
    this.broadcast(room, frame, from?.id ?? null);
    if (!from) return;
    room.lastAuthor = from.userId;
    room.firstAuthor ??= from.userId;
    room.authors.add(from.userId);
    room.writes = room.writes
      .then(() => this.persistence.append(room.name, update, from.userId))
      .then(
        () => {
          room.stored += 1;
          if (room.stored >= COMPACT_AFTER_UPDATES) {
            room.stored = 0;
            void this.persistence.compact(room.name);
          }
        },
        (error: unknown) => {
          room.failedWrites += 1;
          this.logger.error(
            `Could not store a change to ${room.name}: ${errorKind(error)}`,
          );
        },
      );
    this.bus?.publish({ kind: 'doc-update', panel_id: room.panelId }, update);
    this.markDirty(room);
  }

  private markDirty(room: Room) {
    const now = Date.now();
    room.dirtySince ??= now;
    if (room.flushTimer) clearTimeout(room.flushTimer);
    const wait = Math.max(
      0,
      Math.min(
        this.timing.quiet,
        this.timing.maxWait - (now - room.dirtySince),
      ),
    );
    room.flushTimer = setTimeout(() => void this.flush(room), wait);
  }

  /** Saves the document into the panel's versions (the shared rule), and tells the chat. */
  private flush(
    room: Room,
    options: { checkpoint?: boolean; by?: string } = {},
  ) {
    const run = async () => {
      if (room.flushTimer) clearTimeout(room.flushTimer);
      room.flushTimer = null;
      if (!options.checkpoint && room.dirtySince === null) return null;
      const author =
        options.by ??
        room.firstAuthor ??
        room.lastAuthor ??
        (await this.lastModifier(room.panelId));
      if (!author) return null;
      room.dirtySince = null;
      room.firstAuthor = null;
      const contributors = [...room.authors];
      room.authors.clear();
      const content = docKind(room.kind).content(room.doc);
      try {
        const saved = await this.panels.saveContent(
          { id: room.panelId, type: room.kind },
          author,
          content,
          {
            shared: true,
            checkpoint: options.checkpoint,
            lastModifiedBy: options.by ?? room.lastAuthor ?? author,
            contributors,
          },
        );
        if (!saved.unchanged || options.checkpoint)
          this.events.panel(room.chatId, room.panelId, 'saved', author, {
            revision: saved.revision,
            version_number: saved.version_number,
            version_open: saved.version_open,
            saved_at: saved.saved_at,
            live: true,
          });
        return saved;
      } catch (error) {
        this.logger.warn(
          `Could not save ${room.name} as a version: ${errorKind(error)}`,
        );
        return null;
      }
    };
    const previous = room.flushing ?? Promise.resolve();
    const next = previous.then(run, run);
    room.flushing = next;
    return next;
  }

  private async lastModifier(panelId: string): Promise<string | null> {
    const row = await this.prisma.panel.findUnique({
      where: { id: panelId },
      select: { last_modified_by: true },
    });
    return row?.last_modified_by ?? null;
  }

  /* ---------- From the HTTP side ---------- */

  /** "Save a version" on a shared note: the document as it is now becomes a sealed version credited to `userId`. Works whether or not this copy holds the note open. */
  async checkpoint(panelId: string, chatId: string, userId: string) {
    const room = this.rooms.get(panelId);
    if (room && !room.closed && (await room.ready)) {
      await room.writes;
      const saved = await this.flush(room, { checkpoint: true, by: userId });
      if (saved) return saved;
    }
    const temp = this.open(panelId, chatId);
    const ready = await temp.ready;
    try {
      if (!ready) return null;
      const saved = await this.flush(temp, { checkpoint: true, by: userId });
      return saved;
    } finally {
      if (temp.peers.size === 0 && !temp.idleTimer)
        temp.idleTimer = setTimeout(
          () => this.close(temp, true),
          this.timing.idle,
        );
    }
  }

  /** Saves now what a note open on this copy has not saved yet, so a question that carries the note reads what is on everyone's screen. */
  async saveNow(panelId: string): Promise<void> {
    const room = this.rooms.get(panelId);
    if (!room || room.closed || !(await room.ready)) return;
    await room.writes;
    if (room.dirtySince !== null) await this.flush(room);
  }

  /** Replaces the note's content for everyone (a restore), as one stored change. */
  async replace(
    panelId: string,
    content: unknown,
    userId: string,
  ): Promise<void> {
    const name = roomName(panelId);
    const room = this.rooms.get(panelId);
    if (room) await room.ready;
    let change: Uint8Array | null = null;
    await this.persistence.withRoomLock(name, async (tx) => {
      const stored = await this.persistence.read(name, tx);
      if (!stored.state && !room) return;
      const doc = new Y.Doc({ gc: true });
      if (stored.state) Y.applyUpdate(doc, stored.state);
      if (room && !room.closed)
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc));
      const before = Y.encodeStateVector(doc);
      const shape = docKind(sharedKindOfContent(content));
      shape.write(doc, shape.from(content), ORIGIN_SERVER);
      change = Y.encodeStateAsUpdate(doc, before);
      doc.destroy();
      await this.persistence.append(name, change, userId, tx);
    });
    if (!change) return;
    if (room && !room.closed) Y.applyUpdate(room.doc, change, ORIGIN_SERVER);
    this.bus?.publish({ kind: 'doc-update', panel_id: panelId }, change);
  }

  /** Forgets a note deleted for good. */
  async forget(panelId: string): Promise<void> {
    const room = this.rooms.get(panelId);
    if (room) {
      for (const { peer } of room.peers.values())
        this.refuse(peer, panelId, 'missing');
      room.peers.clear();
      room.dirtySince = null;
      this.close(room, false);
    }
    await this.persistence.forget(roomName(panelId)).catch(() => undefined);
  }

  /** Takes a connection out of every note, telling it why (the plan stopped allowing it, the note is gone). */
  async eject(
    peer: DocPeer,
    reason: DocRefusal,
    panelIds = this.roomsOf(peer.id),
  ): Promise<void> {
    for (const panelId of panelIds) {
      this.leave(peer.id, panelId);
      // What was typed is saved as a version first, so a page that goes back to saving on its own reads it.
      await this.saveNow(panelId).catch(() => undefined);
      this.refuse(peer, panelId, reason);
    }
  }

  /* ---------- From the other copies ---------- */

  fromBus(
    kind: 'doc-update' | 'doc-awareness',
    panelId: string,
    body: Uint8Array | null,
  ) {
    const room = this.rooms.get(panelId);
    if (!room || room.closed || !body) return;
    void room.ready.then((ready) => {
      if (!ready || room.closed) return;
      if (kind === 'doc-update') {
        try {
          Y.applyUpdate(room.doc, body, ORIGIN_BUS);
        } catch {
          this.logger.warn(
            `A change to ${room.name} from another copy did not apply.`,
          );
        }
        return;
      }
      const entries = decodeAwareness(body);
      if (!entries) return;
      for (const [client, clock, raw] of entries) {
        const current = room.awareness.get(client);
        if (current && (current.owner !== null || clock < current.clock))
          continue;
        let state: Record<string, unknown> | null;
        try {
          state = JSON.parse(raw) as Record<string, unknown> | null;
        } catch {
          continue;
        }
        room.awareness.set(client, { clock, state, owner: null });
      }
      this.broadcast(room, encodeFrame(FRAME_AWARENESS, panelId, body), null);
    });
  }

  /** Before the server stops: every open note is saved and stored. */
  async onModuleDestroy() {
    await Promise.all(
      [...this.rooms.values()].map(async (room) => {
        await room.writes;
        if (room.dirtySince !== null)
          await this.flush(room).catch(() => undefined);
      }),
    );
  }
}
