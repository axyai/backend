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
  prisma: any,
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
