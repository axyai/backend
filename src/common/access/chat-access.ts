/**
 * The one place that answers "may this person read, write in, invite to, or own this chat", and the same for the things that live in a chat (messages, panels, PDFs, highlights, and recordings). A chat's owner is `chats.created_by`. A row in `chat_participants` lets a person read and write in it. A chat that belongs to a project is also open to that project's people: every active member can read it, and editors, admins, and the project's owner can write in it. Only the chat's owner can invite to it or delete it.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  isProjectMemberRole,
  projectRoleAllows,
  type ProjectRole,
} from './project-access';
import { LIVE_CHAT, hiddenRow, inTrash } from './trash';

export type ChatAction = 'read' | 'write' | 'invite' | 'own';

export const CHAT_NOT_FOUND =
  'That chat does not exist, or you do not have access to it.';

const REFUSED: Record<ChatAction, string> = {
  read: CHAT_NOT_FOUND,
  write:
    "You can read this chat but not change it. Ask the project's owner or an admin for editor access.",
  invite: "Only the chat's owner can invite people to it.",
  own: "Only the chat's owner can do that.",
};

export interface ChatAccess {
  chatId: string;
  ownerId: string | null;
  projectId: string | null;
  isOwner: boolean;
  isParticipant: boolean;
  /** The person's role in the chat's project, or null when the chat has no project or they are not an active member of it. */
  projectRole: ProjectRole | null;
}

export function chatAccessAllows(
  access: ChatAccess | null,
  action: ChatAction,
): boolean {
  if (!access) return false;
  if (action === 'own' || action === 'invite') return access.isOwner;
  if (access.isOwner || access.isParticipant) return true;
  // Through the project: reading needs any role, writing needs the role that may change the project.
  return projectRoleAllows(access.projectRole, action);
}

/** Returns null when the chat does not exist or is in the trash (itself or through its project): a trashed chat is gone for everyone, its owner included, except through the trash routes (trash/trash.service.ts). */
export async function getChatAccess(
  prisma: PrismaService,
  userId: string,
  chatId: string,
): Promise<ChatAccess | null> {
  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    select: {
      id: true,
      created_by: true,
      project_id: true,
      deleted_at: true,
      participants: { where: { user_id: userId }, select: { id: true } },
      project: {
        select: {
          created_by: true,
          deleted_at: true,
          members: {
            where: { user_id: userId, status: 'active' },
            select: { role: true },
          },
        },
      },
    },
  });
  if (!chat || inTrash(chat, chat.project)) return null;

  let projectRole: ProjectRole | null = null;
  if (chat.project) {
    if (chat.project.created_by === userId) {
      projectRole = 'owner';
    } else if (chat.project.members.length > 0) {
      // A stored role that is not one of the known three counts as viewer, the least it could mean.
      const stored = chat.project.members[0].role;
      projectRole = isProjectMemberRole(stored) ? stored : 'viewer';
    }
  }
  return {
    chatId: chat.id,
    ownerId: chat.created_by,
    projectId: chat.project_id,
    isOwner: chat.created_by !== null && chat.created_by === userId,
    isParticipant: chat.participants.length > 0,
    projectRole,
  };
}

/** Of these chats, the ones this person may read now, by getChatAccess's rule in one query: their own, ones they take part in, and ones in a project they created or are an active member of; none in the trash. For lists that mention chats by name (a library's papers), so a person removed from a chat stops seeing it there. */
export async function readableChatIds(
  prisma: PrismaService,
  userId: string,
  chatIds: string[],
): Promise<Set<string>> {
  if (!chatIds.length) return new Set();
  const rows = await prisma.chat.findMany({
    where: {
      id: { in: chatIds },
      ...LIVE_CHAT,
      OR: [
        { created_by: userId },
        { participants: { some: { user_id: userId } } },
        { project: { is: { created_by: userId } } },
        {
          project: {
            is: { members: { some: { user_id: userId, status: 'active' } } },
          },
        },
      ],
    },
    select: { id: true },
  });
  return new Set((rows ?? []).map((row) => row.id));
}

/** Answers 404 when the chat is missing or the person cannot see it, and 403 when they can see it but may not take the action. */
export async function assertChatAccess(
  prisma: PrismaService,
  userId: string,
  chatId: string,
  action: ChatAction,
): Promise<ChatAccess> {
  const access = await getChatAccess(prisma, userId, chatId);
  if (!chatAccessAllows(access, 'read')) {
    throw new NotFoundException(CHAT_NOT_FOUND);
  }
  if (!chatAccessAllows(access, action)) {
    throw new ForbiddenException(REFUSED[action]);
  }
  return access as ChatAccess;
}

/** Checks access to the chat a row belongs to, answering with the row's own 404 message when the row is missing or its chat is hidden from the person. */
async function assertChatOf<T extends { chat_id: string }>(
  prisma: PrismaService,
  userId: string,
  row: T | null,
  action: ChatAction,
  notFound: string,
): Promise<{ row: T; access: ChatAccess }> {
  if (!row) throw new NotFoundException(notFound);
  const access = await getChatAccess(prisma, userId, row.chat_id);
  if (!chatAccessAllows(access, 'read')) {
    throw new NotFoundException(notFound);
  }
  if (!chatAccessAllows(access, action)) {
    throw new ForbiddenException(REFUSED[action]);
  }
  return { row, access: access as ChatAccess };
}

export const MESSAGE_NOT_FOUND =
  'That message does not exist, or you do not have access to it.';
export const PANEL_NOT_FOUND =
  'That panel does not exist, or you do not have access to it.';
export const PDF_NOT_FOUND =
  'That PDF does not exist, or you do not have access to it.';
export const HIGHLIGHT_NOT_FOUND =
  'That highlight does not exist, or you do not have access to it.';
export const RECORDING_NOT_FOUND =
  'That recording does not exist, or you do not have access to it.';

/** A deleted message is gone for everyone here, as if it never was; `deleted` asks for one that is deleted instead, which only putting it back does. */
export async function assertMessageAccess(
  prisma: PrismaService,
  userId: string,
  messageId: string,
  action: ChatAction,
  deleted = false,
) {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      chat_id: true,
      user_id: true,
      role: true,
      deleted_at: true,
      deleted_by: true,
    },
  });
  const found =
    message && Boolean(message.deleted_at) === deleted ? message : null;
  return assertChatOf(prisma, userId, found, action, MESSAGE_NOT_FOUND);
}

export async function assertPanelAccess(
  prisma: PrismaService,
  userId: string,
  panelId: string,
  action: ChatAction,
) {
  const panel = await prisma.panel.findUnique({
    where: { id: panelId },
    select: {
      id: true,
      chat_id: true,
      created_by: true,
      type: true,
      is_active: true,
      deleted_at: true,
    },
  });
  // A panel in the trash is gone for everyone here: it cannot be read, saved, or deleted again except through the trash routes.
  const live = panel && !hiddenRow(panel) ? panel : null;
  return assertChatOf(prisma, userId, live, action, PANEL_NOT_FOUND);
}

export async function assertPdfAccess(
  prisma: PrismaService,
  userId: string,
  pdfId: string,
  action: ChatAction,
) {
  const pdf = await prisma.pDF.findUnique({
    where: { id: pdfId },
    select: {
      id: true,
      chat_id: true,
      uploaded_by: true,
      s3_key: true,
      is_active: true,
      deleted_at: true,
    },
  });
  // A paper in the trash is gone for everyone here, as a trashed panel is.
  const live = pdf && !hiddenRow(pdf) ? pdf : null;
  return assertChatOf(prisma, userId, live, action, PDF_NOT_FOUND);
}

export async function assertRecordingAccess(
  prisma: PrismaService,
  userId: string,
  recordingId: string,
  action: ChatAction,
) {
  const recording = await prisma.recording.findUnique({
    where: { id: recordingId },
    select: {
      id: true,
      chat_id: true,
      created_by: true,
      title: true,
      status: true,
      deleted_at: true,
    },
  });
  // A recording in the trash is gone for everyone here, as a trashed paper is.
  const live = recording && !recording.deleted_at ? recording : null;
  return assertChatOf(prisma, userId, live, action, RECORDING_NOT_FOUND);
}

export async function assertHighlightAccess(
  prisma: PrismaService,
  userId: string,
  highlightId: string,
  action: ChatAction,
) {
  const highlight = await prisma.pDFHighlight.findUnique({
    where: { id: highlightId },
    select: {
      id: true,
      created_by: true,
      pdf_id: true,
      pdf: { select: { chat_id: true, is_active: true, deleted_at: true } },
    },
  });
  const row =
    highlight && !hiddenRow(highlight.pdf)
      ? { ...highlight, chat_id: highlight.pdf.chat_id }
      : null;
  return assertChatOf(prisma, userId, row, action, HIGHLIGHT_NOT_FOUND);
}
