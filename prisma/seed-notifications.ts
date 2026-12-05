/**
 * Writes one notification row for a seed, as the server would have raised it: its category and its rank come from the kind (src/notifications/notification-kinds.ts), and it is never due to be mailed, so seeding never sends anything. Every row has a fixed id and is written with upsert, so a seed that calls this stays safe to run twice. Seeds call it directly with their Prisma client; the app itself raises rows only through NotificationsService.raise (src/notifications/notifications.service.ts).
 */
import type { PrismaClient } from '../generated/prisma/client';
import {
  categoryOf,
  rankOf,
  type NotificationKind,
} from '../src/notifications/notification-kinds';

export interface SeedNotification {
  /** A fixed id, so a second run updates the row. */
  id: string;
  /** Who it is for. */
  user_id: string;
  kind: NotificationKind;
  /** Who did it; null for one nobody sent (a paper read, a plan limit, security). */
  actor_id?: string | null;
  /** Up to three people in a grouped row, newest first; defaults to the actor. */
  actor_ids?: string[];
  /** Set only when the row leads into the thing: the list hides a row whose chat, project, panel, paper, or library the person cannot see. */
  chat_id?: string | null;
  project_id?: string | null;
  panel_id?: string | null;
  pdf_id?: string | null;
  library_id?: string | null;
  /** What it is about when that is not a relation: "chat:<id>" for a thing in the trash, "plan:messages", "project:<id>" for an invitation. */
  subject?: string | null;
  /** After the actor's name when there is an actor ("wrote 3 messages in “Title”"), a whole sentence when there is none. */
  title: string;
  excerpt?: string | null;
  /** A path in the app: /chat/<id>?message=<id>, /chat/<id>?pdf=<id>&page=<n>, /project/<id>, /trash, /settings/usage, /settings/security. */
  link?: string | null;
  /** For a grouped row: kind and thing, as the server writes it ("chat.message:<chat id>"), with `count` events in it. */
  group_key?: string | null;
  count?: number;
  /** For a once-only event, the key the server raises it under ("plan:messages:2026-11:near"), so the server does not raise it again. */
  dedupe_key?: string | null;
  read?: boolean;
  occurred_at: Date;
}

export async function seedNotification(
  prisma: PrismaClient,
  row: SeedNotification,
): Promise<void> {
  const read = row.read ?? false;
  const data = {
    user_id: row.user_id,
    kind: row.kind,
    category: categoryOf(row.kind),
    rank: read ? 0 : rankOf(row.kind),
    actor_id: row.actor_id ?? null,
    actor_ids: row.actor_ids ?? (row.actor_id ? [row.actor_id] : []),
    chat_id: row.chat_id ?? null,
    project_id: row.project_id ?? null,
    panel_id: row.panel_id ?? null,
    pdf_id: row.pdf_id ?? null,
    library_id: row.library_id ?? null,
    subject: row.subject ?? null,
    title: row.title,
    excerpt: row.excerpt ?? null,
    link: row.link ?? null,
    group_key: row.group_key ?? null,
    count: row.count ?? 1,
    dedupe_key: row.dedupe_key ?? null,
    read_at: read ? row.occurred_at : null,
    dismissed_at: null,
    email_due_at: null,
    created_at: row.occurred_at,
    occurred_at: row.occurred_at,
  };
  // The server already raised this once-only event for real: the seed leaves it to that row.
  if (row.dedupe_key) {
    const real = await prisma.notification.findFirst({
      where: {
        user_id: row.user_id,
        dedupe_key: row.dedupe_key,
        id: { not: row.id },
      },
      select: { id: true },
    });
    if (real) return;
  }
  await prisma.notification.upsert({
    where: { id: row.id },
    update: data,
    create: { id: row.id, ...data },
  });
}
