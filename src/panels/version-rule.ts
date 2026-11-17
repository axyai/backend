/**
 * When a save becomes a new version of a panel, and when it only brings the working version up to date.
 *
 * A panel's newest version is either open or sealed. An open version (`is_current` true) is the one being worked on: a save by the person who opened it, within five minutes of their last save into it, rewrites it in place, and its `created_at` moves to that save, so it reads as "saved at". Anything else starts a new version:
 *
 * - the first save after a pause of five minutes or more,
 * - a save by someone else than the person who opened the working version (each person's work is its own version, so nobody's edits are ever written over),
 * - the first save after the newest version was sealed.
 *
 * A version is sealed, and never changes again, when it is restored from an older one (the restore is a new sealed version), when someone presses "Save a version" (a save with `checkpoint`), and when the panel is attached to a question (the question points at that exact version). A sealed panel has no open version; its content is its highest-numbered version.
 *
 * At most `MAX_VERSIONS` are kept per panel: past that the oldest go, except any version a question points at.
 *
 * A note edited together live (yjs/collaboration.ts decides when) has one source of truth, the shared document; the server saves it into the panel's versions a moment after each change (yjs/live-docs.service.ts), never the browsers. Those saves follow `sharedSaveTarget`: the open version is rewritten in place whoever typed, since several people typing at once is one piece of work, and a new version starts after a pause of five minutes, after a seal ("Save a version", a restore, attaching the panel to a question), or when there is no open version. A new version is credited to the person whose change opened it; the panel's "last changed by" is whoever changed it last.
 */

/** How long a pause starts a new version. */
export const VERSION_PAUSE_MS = 5 * 60_000;

/** How many versions a panel keeps. */
export const MAX_VERSIONS = 100;

export interface OpenVersion {
  created_by: string | null;
  /** When it was last saved into. */
  created_at: Date;
  /** Whether saves may still change it. */
  is_current: boolean;
}

/** Whether a save by `userId` at `now` rewrites the newest version in place or starts a new one. */
export function saveTarget(
  newest: OpenVersion | null,
  userId: string,
  now: Date,
): 'in-place' | 'new' {
  if (!newest || !newest.is_current) return 'new';
  if (newest.created_by !== userId) return 'new';
  if (now.getTime() - newest.created_at.getTime() >= VERSION_PAUSE_MS)
    return 'new';
  return 'in-place';
}

/** Whether a save of a shared note's document rewrites the newest version in place or starts a new one; who saves does not matter. */
export function sharedSaveTarget(
  newest: OpenVersion | null,
  now: Date,
): 'in-place' | 'new' {
  if (!newest || !newest.is_current) return 'new';
  if (now.getTime() - newest.created_at.getTime() >= VERSION_PAUSE_MS)
    return 'new';
  return 'in-place';
}

/** The version numbers to delete so at most `keep` remain, oldest first, never one in `pinned` (a question points at it) and never the newest. */
export function versionsToPrune(
  versions: readonly { id: string; version_number: number }[],
  pinned: ReadonlySet<string>,
  keep = MAX_VERSIONS,
): string[] {
  if (versions.length <= keep) return [];
  const oldestFirst = [...versions].sort(
    (a, b) => a.version_number - b.version_number,
  );
  const excess = versions.length - keep;
  const drop: string[] = [];
  for (const version of oldestFirst.slice(0, -1)) {
    if (drop.length >= excess) break;
    if (!pinned.has(version.id)) drop.push(version.id);
  }
  return drop;
}
