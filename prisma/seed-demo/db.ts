/**
 * Bulk writing for the demonstration seed. The development database is across a network, so writing thousands of rows one query at a time would take many minutes; instead each table is written with one `INSERT ... ON CONFLICT DO UPDATE` per few hundred rows. Every value is sent as text and cast to the column's own type, read once from information_schema, so dates, JSON, arrays, and decimals all arrive exactly. Rows are keyed by their fixed ids, so writing the same rows twice leaves one copy.
 */
import type { PrismaClient } from '../../generated/prisma/client';

export type Row = Record<string, unknown>;

const columnTypes = new Map<string, Map<string, string>>();

/** The SQL type to cast a text parameter to, for each column of `table`. */
async function typesOf(db: PrismaClient, table: string) {
  const known = columnTypes.get(table);
  if (known) return known;
  const rows = await db.$queryRaw<
    { column_name: string; udt_name: string }[]
  >`SELECT column_name, udt_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`;
  if (!rows.length) throw new Error(`The table ${table} does not exist.`);
  const map = new Map<string, string>();
  for (const r of rows)
    map.set(
      r.column_name,
      r.udt_name.startsWith('_') ? `${r.udt_name.slice(1)}[]` : r.udt_name,
    );
  columnTypes.set(table, map);
  return map;
}

/** A scalar as text; anything else as its JSON. */
function scalar(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint')
    return String(v);
  return JSON.stringify(v);
}

const pgArray = (values: unknown[]) =>
  `{${values
    .map((v) =>
      v === null
        ? 'NULL'
        : `"${scalar(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
    )
    .join(',')}}`;

/** A value as the text Postgres reads for the column's type. */
function text(value: unknown, type: string): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date)
    return value.toISOString().replace('T', ' ').replace('Z', '');
  if (type === 'jsonb' || type === 'json') return JSON.stringify(value);
  if (type.endsWith('[]')) return pgArray(value as unknown[]);
  return scalar(value);
}

/**
 * Inserts the rows, or updates them where a row with the same key exists. `key` is the conflict target (the primary key by default); `keep` lists columns a second run leaves as they are (for a row someone may have changed since). Every row must have the same columns.
 */
export async function upsert(
  db: PrismaClient,
  table: string,
  rows: Row[],
  options: { key?: string[]; keep?: string[]; nothing?: boolean } = {},
): Promise<number> {
  if (!rows.length) return 0;
  const types = await typesOf(db, table);
  const columns = Object.keys(rows[0]);
  for (const c of columns)
    if (!types.has(c)) throw new Error(`${table} has no column ${c}.`);
  const key = options.key ?? ['id'];
  const keep = new Set([...(options.keep ?? []), ...key]);
  const update = columns.filter((c) => !keep.has(c));
  const perBatch = Math.max(1, Math.floor(20_000 / columns.length));
  let written = 0;
  for (let i = 0; i < rows.length; i += perBatch) {
    const batch = rows.slice(i, i + perBatch);
    const params: (string | null)[] = [];
    const tuples = batch.map((row) => {
      const cells = columns.map((c) => {
        params.push(text(row[c], types.get(c)!));
        return `$${params.length}::${types.get(c)}`;
      });
      return `(${cells.join(',')})`;
    });
    const conflict =
      options.nothing || update.length === 0
        ? 'DO NOTHING'
        : `DO UPDATE SET ${update.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')}`;
    const sql = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(',')}) VALUES ${tuples.join(',')} ON CONFLICT (${key.map((c) => `"${c}"`).join(',')}) ${conflict}`;
    written += await db.$executeRawUnsafe(sql, ...params);
  }
  return written;
}
