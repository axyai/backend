
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;

/** A project in use. */
export const LIVE_PROJECT = {
  deleted_at: null,
} satisfies any;

/** A chat in use: not trashed itself, and not in a trashed project. */
export const LIVE_CHAT = {
  deleted_at: null,
  NOT: [{ project: { is: { deleted_at: { not: null } } } }],
} satisfies any;

/** A panel in use, for a query already confined to a chat that is in use (after an access check). */
export const LIVE_PANEL = {
  is_active: true,
  deleted_at: null,
} satisfies any;

/** A paper in use, for a query already confined to a chat that is in use (after an access check). */
export const LIVE_PDF = {
  is_active: true,
  deleted_at: null,
} satisfies any;

/** A recording in use, for a query already confined to a chat that is in use (after an access check). */
export const LIVE_RECORDING = {
  deleted_at: null,
} satisfies any;

/** A message in the thread: not deleted. A deleted message keeps its row for TRASH_DAYS days so it can be put back (messages/messages.service.ts), and until then it is gone from every list, count, history given to a model, and live catch-up; message-reads.spec.ts fails when a read forgets this. */
export const LIVE_MESSAGE = {
  deleted_at: null,
} satisfies any;

/** A paper in use whose chat is in use too, for a query that crosses chats (a library's link, admin counts). */
export const LIVE_PDF_ANYWHERE = {
  ...LIVE_PDF,
  chat: LIVE_CHAT,
} satisfies any;

/** A panel in use whose chat is in use too. */
export const LIVE_PANEL_ANYWHERE = {
  ...LIVE_PANEL,
  chat: LIVE_CHAT,
} satisfies any;

type Stamped = { deleted_at?: Date | null } | null | undefined;

/** Whether a row read with its `deleted_at` (and for a chat, its project's) is in the trash. Rows read without the columns count as in use. */
export function inTrash(row: Stamped, ...containers: Stamped[]): boolean {
  return Boolean(
    row?.deleted_at || containers.some((container) => container?.deleted_at),
  );
}

/** For a panel or a paper: hidden when either flag says so. */
export function hiddenRow(
  row: { is_active?: boolean | null; deleted_at?: Date | null } | null,
): boolean {
  return !row || row.is_active === false || Boolean(row.deleted_at);
}

/** When something trashed at `deletedAt` is deleted for good. */
export function purgeAt(deletedAt: Date): Date {
  return new Date(deletedAt.getTime() + TRASH_MS);
}

/** Whole days left before it is deleted for good, never below zero; a day that has started counts. */
export function daysLeft(deletedAt: Date, now = new Date()): number {
  return Math.max(
    0,
    Math.ceil((purgeAt(deletedAt).getTime() - now.getTime()) / 86_400_000),
  );
}

/** Trashed before this moment means due for deletion for good. */
export function purgeCutoff(now = new Date()): Date {
  return new Date(now.getTime() - TRASH_MS);
}
