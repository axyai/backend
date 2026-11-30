/**
 * The connections store in memory, for the specs: the same rules as the database one (one account per provider for each person, a state taken once, a lease on a read, a retired file kept while a message cites it), with what it holds open to the tests. `cited` stands in for message_sources: a file id put there counts as cited by a message.
 */
import { randomUUID } from 'node:crypto';
import type {
  ConnectionRow,
  ConnectionsStore,
  FileRow,
  NewFile,
  NewPassage,
  SavedConnection,
  SourceRow,
  StateRow,
} from './connections.store';

export class MemoryConnectionsStore implements ConnectionsStore {
  connections: ConnectionRow[] = [];
  states = new Map<string, StateRow>();
  sources: SourceRow[] = [];
  files: Array<FileRow & { text: string | null }> = [];
  passages = new Map<string, NewPassage[]>();
  cited = new Set<string>();
  now: () => Date = () => new Date();

  connection(userId: string, provider: string) {
    return Promise.resolve(
      this.connections.find(
        (row) => row.user_id === userId && row.provider === provider,
      ) ?? null,
    );
  }
  connectionById(id: string) {
    return Promise.resolve(
      this.connections.find((row) => row.id === id) ?? null,
    );
  }
  connectionsOf(userId: string) {
    return Promise.resolve(
      this.connections.filter((row) => row.user_id === userId),
    );
  }
  saveConnection(row: SavedConnection) {
    const at = this.connections.findIndex(
      (entry) =>
        entry.user_id === row.user_id && entry.provider === row.provider,
    );
    // Connecting again keeps a sync's own state, as the database's upsert does.
    const saved: ConnectionRow = {
      ...(at >= 0 ? this.connections[at] : {}),
      ...row,
      id: at >= 0 ? this.connections[at].id : randomUUID(),
      created_at: at >= 0 ? this.connections[at].created_at : this.now(),
      refreshed_at: null,
    };
    if (at >= 0) this.connections[at] = saved;
    else this.connections.push(saved);
    return Promise.resolve(saved);
  }
  updateConnection(id: string, patch: Partial<ConnectionRow>) {
    const row = this.connections.find((entry) => entry.id === id);
    if (row) Object.assign(row, patch);
    return Promise.resolve();
  }
  deleteConnection(id: string) {
    this.connections = this.connections.filter((row) => row.id !== id);
    let kept = 0;
    for (const source of this.sources)
      if (source.connection_id === id) {
        source.connection_id = null;
        kept += 1;
      }
    return Promise.resolve(kept);
  }
  reattachSources(userId: string, provider: string, connectionId: string) {
    for (const source of this.sources)
      if (
        source.added_by === userId &&
        source.provider === provider &&
        source.connection_id === null
      )
        source.connection_id = connectionId;
    return Promise.resolve();
  }

  putState(row: StateRow) {
    this.states.set(row.id, row);
    return Promise.resolve();
  }
  takeState(id: string) {
    const row = this.states.get(id) ?? null;
    this.states.delete(id);
    return Promise.resolve(row);
  }
  sweepStates(now: Date) {
    for (const [id, row] of this.states)
      if (row.expires_at.getTime() < now.getTime()) this.states.delete(id);
    return Promise.resolve();
  }

  createSource(data: Parameters<ConnectionsStore['createSource']>[0]) {
    const row: SourceRow = {
      ...data,
      id: randomUUID(),
      adder_name: 'Leonhard Euler',
      revision: null,
      status: 'reading',
      error: null,
      files_total: 0,
      files_done: 0,
      changes: null,
      skipped: [],
      claimed_at: null,
      read_at: null,
      created_at: this.now(),
    };
    this.sources.push(row);
    return Promise.resolve({ ...row });
  }
  source(id: string) {
    const row = this.sources.find((entry) => entry.id === id);
    return Promise.resolve(row ? { ...row } : null);
  }
  sourcesOf(owner: { chatId: string } | { projectId: string }) {
    return Promise.resolve(
      this.sources
        .filter((row) =>
          'chatId' in owner
            ? row.chat_id === owner.chatId
            : row.project_id === owner.projectId,
        )
        .map((row) => ({ ...row })),
    );
  }
  updateSource(id: string, patch: Partial<SourceRow>) {
    const row = this.sources.find((entry) => entry.id === id);
    if (row) Object.assign(row, patch);
    return Promise.resolve();
  }
  claimSource(id: string, staleBefore: Date, now: Date) {
    const row = this.sources.find((entry) => entry.id === id);
    if (!row) return Promise.resolve(false);
    if (row.claimed_at && row.claimed_at.getTime() >= staleBefore.getTime())
      return Promise.resolve(false);
    Object.assign(row, { claimed_at: now, status: 'reading', error: null });
    return Promise.resolve(true);
  }
  deleteSource(id: string) {
    const keys = this.files.flatMap((file) =>
      file.source_id === id && file.s3_key ? [file.s3_key] : [],
    );
    this.files = this.files.filter((file) => file.source_id !== id);
    this.sources = this.sources.filter((row) => row.id !== id);
    return Promise.resolve(keys);
  }

  currentFiles(sourceId: string) {
    return Promise.resolve(
      this.files
        .filter((file) => file.source_id === sourceId && file.current)
        .sort((a, b) => a.path.localeCompare(b.path)),
    );
  }
  fileCounts(sourceIds: string[]) {
    const counts = new Map<string, number>();
    for (const file of this.files)
      if (file.current && sourceIds.includes(file.source_id))
        counts.set(file.source_id, (counts.get(file.source_id) ?? 0) + 1);
    return Promise.resolve(counts);
  }
  file(id: string) {
    return Promise.resolve(this.files.find((file) => file.id === id) ?? null);
  }
  currentVersionOf(file: FileRow) {
    if (file.current) return Promise.resolve(null);
    return Promise.resolve(
      this.files.find(
        (entry) =>
          entry.source_id === file.source_id &&
          entry.external_id === file.external_id &&
          entry.current,
      ) ?? null,
    );
  }
  addFile(file: NewFile, passages: NewPassage[]) {
    const row = {
      ...file,
      id: randomUUID(),
      current: true,
      created_at: this.now(),
    };
    this.files.push(row);
    this.passages.set(row.id, passages);
    return Promise.resolve(row);
  }
  retireFile(id: string) {
    const row = this.files.find((file) => file.id === id);
    if (!row) return Promise.resolve(null);
    this.passages.delete(id);
    if (this.cited.has(id)) {
      row.current = false;
      return Promise.resolve(null);
    }
    this.files = this.files.filter((file) => file.id !== id);
    return Promise.resolve(row.s3_key);
  }
}
