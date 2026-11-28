/**
 * Where shared documents are kept: `yjs_documents` holds one snapshot per room (the whole document, its history collected), and `yjs_updates` the changes since, one row per change as it arrives, so nothing typed is lost if the server stops before the next snapshot. A room is read as its snapshot plus every change after it. Compaction folds the changes into a new snapshot and deletes exactly the rows it folded, under a Postgres advisory lock on the room, so two copies of the server compacting or seeding the same room at once cannot lose or double anything. Contents are never logged; only room names and counts are.
 */
import { Injectable, Logger } from '@nestjs/common';
import * as Y from 'yjs';
import { PrismaService } from '../prisma/prisma.service';

/** An error's code or class, never its message: a database error's message can quote the row it was writing. */
export const errorKind = (error: unknown) =>
  (error as { code?: string })?.code ??
  (error as Error)?.name ??
  'unknown error';

type Tx = Pick<PrismaService, 'yjsDocument' | 'yjsUpdate' | '$executeRaw'>;

export interface StoredRoom {
  /** The snapshot and every change after it, merged; null for a room never written. */
  state: Uint8Array | null;
  /** The ids of the change rows read (what a compaction may delete). */
  updateIds: string[];
  /** When the room last changed, and who changed it last. */
  lastChangeAt: Date | null;
  lastAuthor: string | null;
}

@Injectable()
export class YjsPersistenceService {
  private readonly logger = new Logger(YjsPersistenceService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Runs `work` holding the room's lock, inside one transaction. */
  async withRoomLock<T>(
    room: string,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`yjs:${room}`}))`;
      return work(tx);
    });
  }

  /** The room as stored. */
  async read(room: string, tx: Tx = this.prisma): Promise<StoredRoom> {
    const [snapshot, updates] = await Promise.all([
      tx.yjsDocument.findUnique({
        where: { room_name: room },
        select: { doc_data: true, updated_at: true },
      }),
      tx.yjsUpdate.findMany({
        where: { room_name: room },
        orderBy: { created_at: 'asc' },
        select: {
          id: true,
          update_data: true,
          created_at: true,
          created_by: true,
        },
      }),
    ]);
    const parts: Uint8Array[] = [];
    if (snapshot?.doc_data?.length)
      parts.push(new Uint8Array(snapshot.doc_data));
    for (const row of updates ?? [])
      parts.push(new Uint8Array(row.update_data));
    const last = updates?.length ? updates[updates.length - 1] : null;
    return {
      state: parts.length ? Y.mergeUpdates(parts) : null,
      updateIds: (updates ?? []).map((row) => row.id),
      lastChangeAt: last?.created_at ?? snapshot?.updated_at ?? null,
      lastAuthor: last?.created_by ?? null,
    };
  }

  /** Stores one change. */
  async append(
    room: string,
    update: Uint8Array,
    userId: string | null,
    tx: Tx = this.prisma,
  ): Promise<void> {
    await tx.yjsUpdate.create({
      data: {
        room_name: room,
        update_data: Buffer.from(update),
        created_by: userId,
      },
    });
  }

  /** Folds the room's changes into its snapshot, with history collected, and deletes the rows folded. Returns the snapshot's size in bytes. */
  async compact(room: string): Promise<number> {
    try {
      return await this.withRoomLock(room, async (tx) => {
        const stored = await this.read(room, tx);
        if (!stored.state) return 0;
        const doc = new Y.Doc({ gc: true });
        Y.applyUpdate(doc, stored.state);
        const data = Y.encodeStateAsUpdate(doc);
        const vector = Y.encodeStateVector(doc);
        doc.destroy();
        await tx.yjsDocument.upsert({
          where: { room_name: room },
          update: {
            doc_data: Buffer.from(data),
            state_vector: Buffer.from(vector),
          },
          create: {
            room_name: room,
            doc_data: Buffer.from(data),
            state_vector: Buffer.from(vector),
          },
        });
        if (stored.updateIds.length)
          await tx.yjsUpdate.deleteMany({
            where: { id: { in: stored.updateIds } },
          });
        this.logger.log(
          `Compacted ${room}: ${stored.updateIds.length} changes into ${data.length} bytes.`,
        );
        return data.length;
      });
    } catch (error) {
      this.logger.error(`Could not compact ${room}: ${errorKind(error)}`);
      return 0;
    }
  }

  /** Forgets a room for good (its panel was deleted for good). */
  async forget(room: string): Promise<void> {
    await this.prisma.yjsUpdate.deleteMany({ where: { room_name: room } });
    await this.prisma.yjsDocument.deleteMany({ where: { room_name: room } });
  }
}
