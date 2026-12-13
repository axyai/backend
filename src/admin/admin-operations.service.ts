import { Injectable } from '@nestjs/common';
import { purgeAt } from '../common/access/trash';
import {
  readWatch,
  TRASH_LAST_PURGE,
  type PurgeRecord,
} from '../common/watch-records';
import { STALE_READ_MS as STALE_SOURCE_MS } from '../connections/linked-sources.service';
import { OPTICAL_LEASE_MS } from '../modules/pdf/optical-reading.service';
import { STALE_READ_MS as STALE_PAPER_MS } from '../modules/pdf/pdf-reading.service';
import { LEASE_MS as RECORDING_LEASE_MS } from '../modules/recordings/recording-worker.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ISSUED_UPLOAD_GRACE_MS,
  MAX_DELETE_ATTEMPTS,
} from '../trash/storage-cleanup.service';
import { num, personFields, personOf, windowStart } from './admin-time';

/**
 * What the operators' Operations page reads: the background work (reading papers, scans read page by page, recordings, linked sources) and what storage cleanup and the trash are waiting on, so a stuck or failed job is seen. Counts, titles, states, the sentence a failure gave, and times; never a paper's text, a transcript, a file's address, or a signed link. A stored object is shown by the folder of its key, never the key's file name or an address that opens it.
 */

/** The folder a stored key is in: everything before its last part, so the file itself is never named. */
export function folderOf(key: string): string {
  const cut = key.lastIndexOf('/');
  return cut > 0 ? key.slice(0, cut) : '';
}

type Timing = {
  kind: string;
  done: bigint;
  median: number | null;
  p90: number | null;
};
const timing = (rows: Timing[]) =>
  rows.map((row) => ({
    kind: row.kind,
    done: num(row.done),
    median_seconds: row.median === null ? null : Math.round(num(row.median)),
    p90_seconds: row.p90 === null ? null : Math.round(num(row.p90)),
  }));

@Injectable()
export class AdminOperationsService {
  constructor(private readonly prisma: PrismaService) {}

  async summary() {
    const now = Date.now();
    const [papers, recordings, connections, storage, trash] = await Promise.all(
      [
        this.papers(now),
        this.recordings(now),
        this.connections(now),
        this.storage(now),
        this.trash(),
      ],
    );
    return {
      generated_at: new Date(now).toISOString(),
      papers,
      recordings,
      connections,
      storage,
      trash,
    };
  }

  /** Papers by text state and how they are read, the failed ones, reads that stopped, the scans waiting to be read, and how long reads took in the last 30 days. */
  private async papers(now: number) {
    const stale = new Date(now - STALE_PAPER_MS);
    const opticalStale = now - OPTICAL_LEASE_MS;
    const since30 = windowStart(30, now);
    const [states, failed, stuck, optical, times] = await Promise.all([
      this.prisma.pDF.groupBy({
        by: ['text_status', 'text_source'],
        where: { deleted_at: null },
        _count: { _all: true },
      }),
      this.prisma.pDF.findMany({
        where: { deleted_at: null, text_status: 'failed' },
        select: {
          id: true,
          file_name: true,
          text_error: true,
          text_attempts: true,
          text_source: true,
          text_started_at: true,
          uploaded_at: true,
          uploader: { select: personFields },
        },
        orderBy: { uploaded_at: 'desc' },
        take: 50,
      }),
      this.prisma.pDF.count({
        where: {
          deleted_at: null,
          text_status: 'pending',
          text_source: 'layer',
          OR: [
            { text_started_at: { lt: stale } },
            { text_started_at: null, uploaded_at: { lt: stale } },
          ],
        },
      }),
      this.prisma.pDF.findMany({
        where: {
          deleted_at: null,
          text_status: 'pending',
          text_source: 'optical',
        },
        select: {
          id: true,
          file_name: true,
          optical_total: true,
          optical_done: true,
          optical_claimed_at: true,
          text_attempts: true,
          uploaded_at: true,
          uploader: { select: personFields },
        },
        orderBy: { uploaded_at: 'asc' },
        take: 50,
      }),
      this.prisma.$queryRaw<
        Timing[]
      >`SELECT text_source AS kind, count(*) AS done, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM parsed_at - text_started_at)) AS median, percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM parsed_at - text_started_at)) AS p90 FROM pdfs WHERE text_status = 'ready' AND parsed_at >= ${since30} AND text_started_at IS NOT NULL AND parsed_at >= text_started_at GROUP BY 1`,
    ]);
    return {
      by_state: states.map((row) => ({
        status: row.text_status,
        source: row.text_source,
        count: row._count._all,
      })),
      stuck,
      failed: failed.map((row) => ({
        id: row.id,
        title: row.file_name,
        error: row.text_error,
        attempts: row.text_attempts,
        source: row.text_source,
        at: row.text_started_at ?? row.uploaded_at,
        person: personOf(row.uploader),
      })),
      optical_queue: optical.map((row) => ({
        id: row.id,
        title: row.file_name,
        done: row.optical_done,
        total: row.optical_total,
        attempts: row.text_attempts,
        uploaded_at: row.uploaded_at,
        claimed_at: row.optical_claimed_at,
        // Nobody holds it, or its holder stopped renewing: the next sweep of any copy takes it.
        waiting:
          !row.optical_claimed_at ||
          row.optical_claimed_at.getTime() < opticalStale,
        person: personOf(row.uploader),
      })),
      timing: timing(times),
    };
  }

  /** Recordings by state, the failed ones, the ones being worked on, the seek-index queue, and how long the last 30 days' took from upload to ready. */
  private async recordings(now: number) {
    const stale = now - RECORDING_LEASE_MS;
    const since30 = windowStart(30, now);
    const [states, seek, failed, working, seekQueue, times] = await Promise.all(
      [
        this.prisma.recording.groupBy({
          by: ['status'],
          where: { deleted_at: null },
          _count: { _all: true },
        }),
        this.prisma.recording.groupBy({
          by: ['seek_status'],
          where: { deleted_at: null },
          _count: { _all: true },
        }),
        this.prisma.recording.findMany({
          where: { deleted_at: null, status: 'failed' },
          select: {
            id: true,
            title: true,
            kind: true,
            error: true,
            attempts: true,
            updated_at: true,
            creator: { select: personFields },
          },
          orderBy: { updated_at: 'desc' },
          take: 50,
        }),
        this.prisma.recording.findMany({
          where: {
            deleted_at: null,
            status: { in: ['queued', 'transcribing'] },
          },
          select: {
            id: true,
            title: true,
            kind: true,
            status: true,
            pieces_done: true,
            pieces_total: true,
            claimed_at: true,
            created_at: true,
            creator: { select: personFields },
          },
          orderBy: { created_at: 'asc' },
          take: 50,
        }),
        this.prisma.recording.findMany({
          where: { deleted_at: null, seek_status: 'pending' },
          select: {
            id: true,
            title: true,
            kind: true,
            claimed_at: true,
            created_at: true,
            creator: { select: personFields },
          },
          orderBy: { created_at: 'asc' },
          take: 50,
        }),
        this.prisma.$queryRaw<
          Timing[]
        >`SELECT kind, count(*) AS done, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM ready_at - created_at)) AS median, percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM ready_at - created_at)) AS p90 FROM recordings WHERE status = 'ready' AND ready_at >= ${since30} AND ready_at >= created_at GROUP BY 1`,
      ],
    );
    const held = (claimed: Date | null) =>
      !!claimed && claimed.getTime() >= stale;
    return {
      by_status: states.map((row) => ({
        status: row.status,
        count: row._count._all,
      })),
      seek: seek
        .filter((row) => row.seek_status !== 'none')
        .map((row) => ({ status: row.seek_status, count: row._count._all })),
      failed: failed.map((row) => ({
        id: row.id,
        title: row.title,
        kind: row.kind,
        error: row.error,
        attempts: row.attempts,
        at: row.updated_at,
        person: personOf(row.creator),
      })),
      working: working.map((row) => ({
        id: row.id,
        title: row.title,
        kind: row.kind,
        status: row.status,
        done: row.pieces_done,
        total: row.pieces_total,
        since: row.created_at,
        held: held(row.claimed_at),
        person: personOf(row.creator),
      })),
      seek_queue: seekQueue.map((row) => ({
        id: row.id,
        title: row.title,
        kind: row.kind,
        since: row.created_at,
        held: held(row.claimed_at),
        person: personOf(row.creator),
      })),
      timing: timing(times),
    };
  }

  /** Connected accounts and linked sources by provider and state, the sources whose last read failed or stopped, and the accounts that need to be connected again. */
  private async connections(now: number) {
    const stale = now - STALE_SOURCE_MS;
    const [accounts, sources, failed, reading, reconnect] = await Promise.all([
      this.prisma.connection.groupBy({
        by: ['provider', 'status'],
        _count: { _all: true },
      }),
      this.prisma.linkedSource.groupBy({
        by: ['provider', 'status'],
        _count: { _all: true },
      }),
      this.prisma.linkedSource.findMany({
        where: { status: 'failed' },
        select: {
          id: true,
          title: true,
          provider: true,
          error: true,
          read_at: true,
          updated_at: true,
          connection_id: true,
          adder: { select: personFields },
        },
        orderBy: { updated_at: 'desc' },
        take: 50,
      }),
      this.prisma.linkedSource.findMany({
        where: { status: 'reading' },
        select: {
          id: true,
          title: true,
          provider: true,
          files_done: true,
          files_total: true,
          claimed_at: true,
          updated_at: true,
          adder: { select: personFields },
        },
        orderBy: { updated_at: 'asc' },
        take: 50,
      }),
      this.prisma.connection.findMany({
        where: { status: { not: 'active' } },
        select: {
          id: true,
          provider: true,
          status: true,
          last_error: true,
          updated_at: true,
          user: { select: personFields },
        },
        orderBy: { updated_at: 'desc' },
        take: 50,
      }),
    ]);
    const group = (
      rows: { provider: string; status: string; _count: { _all: number } }[],
    ) =>
      rows.map((row) => ({
        provider: row.provider,
        status: row.status,
        count: row._count._all,
      }));
    return {
      accounts: group(accounts),
      sources: group(sources),
      failed: failed.map((row) => ({
        id: row.id,
        title: row.title,
        provider: row.provider,
        error: row.error,
        read_at: row.read_at,
        at: row.updated_at,
        disconnected: row.connection_id === null,
        person: personOf(row.adder),
      })),
      // A read in progress whose lease has gone stale stopped part way; the next sweep takes it again.
      stopped: reading
        .filter((row) => !row.claimed_at || row.claimed_at.getTime() < stale)
        .map((row) => ({
          id: row.id,
          title: row.title,
          provider: row.provider,
          done: row.files_done,
          total: row.files_total,
          since: row.claimed_at ?? row.updated_at,
          person: personOf(row.adder),
        })),
      reading: reading.length,
      reconnect: reconnect.map((row) => ({
        id: row.id,
        provider: row.provider,
        status: row.status,
        error: row.last_error,
        at: row.updated_at,
        person: personOf(row.user),
      })),
    };
  }

  /** Stored objects real deletion could not remove yet (by folder, never by address), upload addresses waiting for their day to pass, and what the last purge run did. */
  private async storage(now: number) {
    const due = new Date(now - ISSUED_UPLOAD_GRACE_MS);
    const [
      deletions,
      retrying,
      gaveUp,
      uploads,
      uploadsDue,
      oldest,
      lastPurge,
    ] = await Promise.all([
      this.prisma.storageDeletion.findMany({
        select: {
          id: true,
          key: true,
          reason: true,
          attempts: true,
          last_error: true,
          next_attempt_at: true,
          gave_up_at: true,
          created_at: true,
        },
        orderBy: [
          { gave_up_at: { sort: 'desc', nulls: 'last' } },
          { next_attempt_at: 'asc' },
        ],
        take: 100,
      }),
      this.prisma.storageDeletion.count({ where: { gave_up_at: null } }),
      this.prisma.storageDeletion.count({
        where: { gave_up_at: { not: null } },
      }),
      this.prisma.issuedUpload.count(),
      this.prisma.issuedUpload.count({ where: { issued_at: { lt: due } } }),
      this.prisma.issuedUpload.findFirst({
        orderBy: { issued_at: 'asc' },
        select: { issued_at: true },
      }),
      readWatch<PurgeRecord>(this.prisma, TRASH_LAST_PURGE),
    ]);
    return {
      deletions: {
        retrying,
        gave_up: gaveUp,
        max_attempts: MAX_DELETE_ATTEMPTS,
        rows: deletions.map((row) => ({
          id: row.id,
          folder: folderOf(row.key),
          reason: row.reason,
          attempts: row.attempts,
          error: row.last_error,
          next_attempt_at: row.gave_up_at ? null : row.next_attempt_at,
          gave_up_at: row.gave_up_at,
          created_at: row.created_at,
        })),
      },
      uploads: {
        waiting: uploads,
        // Past their day: the next purge run looks at these.
        due: uploadsDue,
        grace_hours: ISSUED_UPLOAD_GRACE_MS / 3_600_000,
        next_due_at: oldest
          ? new Date(oldest.issued_at.getTime() + ISSUED_UPLOAD_GRACE_MS)
          : null,
      },
      last_purge: lastPurge,
    };
  }

  /** What is in the trash by kind, and when the first of each is erased. */
  private async trash() {
    const [chats, projects, panels, papers, recordings, messages] =
      await Promise.all([
        this.prisma.chat.aggregate({
          where: { deleted_at: { not: null } },
          _count: { _all: true },
          _min: { deleted_at: true },
        }),
        this.prisma.project.aggregate({
          where: { deleted_at: { not: null } },
          _count: { _all: true },
          _min: { deleted_at: true },
        }),
        this.prisma.panel.aggregate({
          where: { deleted_at: { not: null } },
          _count: { _all: true },
          _min: { deleted_at: true },
        }),
        this.prisma.pDF.aggregate({
          where: { deleted_at: { not: null } },
          _count: { _all: true },
          _min: { deleted_at: true },
        }),
        this.prisma.recording.aggregate({
          where: { deleted_at: { not: null } },
          _count: { _all: true },
          _min: { deleted_at: true },
        }),
        this.prisma.message.aggregate({
          where: { deleted_at: { not: null } },
          _count: { _all: true },
          _min: { deleted_at: true },
        }),
      ]);
    const kinds = [
      { kind: 'project', row: projects },
      { kind: 'chat', row: chats },
      { kind: 'panel', row: panels },
      { kind: 'paper', row: papers },
      { kind: 'recording', row: recordings },
      { kind: 'message', row: messages },
    ].map(({ kind, row }) => {
      const first = row._min.deleted_at;
      return {
        kind,
        count: row._count._all,
        next_erase_at: first ? purgeAt(first) : null,
      };
    });
    const next = kinds
      .map((row) => row.next_erase_at)
      .filter((at): at is Date => at !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    return {
      kinds,
      waiting: kinds.reduce((sum, row) => sum + row.count, 0),
      next_erase_at: next ?? null,
    };
  }
}
