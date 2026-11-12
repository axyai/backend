/**
 * Who may join a live collaboration room. Room names are `chat:<id>`, `project:<id>`, or `pdf:<id>`, and joining one needs the same access as reading the chat, the project, or the PDF's chat over HTTP. The live connection (yjs/yjs.gateway.ts) checks chats with chat-access.ts directly; this stays for any room named this way.
 */
import type { PrismaService } from '../../prisma/prisma.service';
import { chatAccessAllows, getChatAccess } from './chat-access';
import { getProjectAccess, projectRoleAllows } from './project-access';
import { hiddenRow } from './trash';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RoomScope = 'chat' | 'project' | 'pdf';

export function parseRoomName(
  roomName: string,
): { scope: RoomScope; id: string } | null {
  const match = /^(chat|project|pdf):(.+)$/.exec(roomName);
  if (!match || !UUID.test(match[2])) return null;
  return { scope: match[1] as RoomScope, id: match[2] };
}

/** True only when the room name is well formed and the person may read what it names. Any failure, including a database error, refuses. */
export async function canJoinRoom(
  prisma: PrismaService,
  userId: string,
  roomName: string,
): Promise<boolean> {
  const room = parseRoomName(roomName);
  if (!room || !userId) return false;
  try {
    if (room.scope === 'chat') {
      return chatAccessAllows(
        await getChatAccess(prisma, userId, room.id),
        'read',
      );
    }
    if (room.scope === 'project') {
      const access = await getProjectAccess(prisma, userId, room.id);
      return projectRoleAllows(access?.role ?? null, 'read');
    }
    const pdf = await prisma.pDF.findUnique({
      where: { id: room.id },
      select: { chat_id: true, is_active: true, deleted_at: true },
    });
    if (!pdf || hiddenRow(pdf)) return false;
    return chatAccessAllows(
      await getChatAccess(prisma, userId, pdf.chat_id),
      'read',
    );
  } catch {
    return false;
  }
}
