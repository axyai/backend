import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  assertChatAccess,
  assertHighlightAccess,
  assertMessageAccess,
  assertPanelAccess,
  assertPdfAccess,
  getChatAccess,
} from './chat-access';
import { canJoinRoom, parseRoomName } from './room-access';
import { ids, world } from './fake-prisma.testing-spec';

describe('chat access', () => {
  const { prisma } = world();

  it('knows the owner, a participant, and an outsider', async () => {
    expect(await getChatAccess(prisma, ids.owner, ids.chat)).toMatchObject({
      isOwner: true,
      isParticipant: true,
      projectId: ids.project,
    });
    expect(
      await getChatAccess(prisma, ids.participant, ids.chat),
    ).toMatchObject({ isOwner: false, isParticipant: true });
    expect(await getChatAccess(prisma, ids.stranger, ids.chat)).toMatchObject({
      isOwner: false,
      isParticipant: false,
    });
    expect(await getChatAccess(prisma, ids.owner, ids.missing)).toBeNull();
  });

  it('lets the owner and participants read and write', async () => {
    for (const userId of [ids.owner, ids.participant]) {
      for (const action of ['read', 'write'] as const) {
        await expect(
          assertChatAccess(prisma, userId, ids.chat, action),
        ).resolves.toBeDefined();
      }
    }
  });

  it('lets only the owner invite, with 403 for a participant and for a project admin', async () => {
    await expect(
      assertChatAccess(prisma, ids.owner, ids.chat, 'invite'),
    ).resolves.toBeDefined();
    for (const userId of [ids.participant, ids.admin]) {
      await expect(
        assertChatAccess(prisma, userId, ids.chat, 'invite'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it("opens a project's chat to the project's people: everyone active reads, editors and admins write, viewers get 403 on writing", async () => {
    for (const userId of [ids.admin, ids.editor, ids.viewer]) {
      await expect(
        assertChatAccess(prisma, userId, ids.chat, 'read'),
      ).resolves.toMatchObject({ isOwner: false, isParticipant: false });
    }
    for (const userId of [ids.admin, ids.editor]) {
      await expect(
        assertChatAccess(prisma, userId, ids.chat, 'write'),
      ).resolves.toBeDefined();
    }
    await expect(
      assertChatAccess(prisma, ids.viewer, ids.chat, 'write'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    for (const userId of [ids.admin, ids.editor, ids.viewer]) {
      await expect(
        assertChatAccess(prisma, userId, ids.chat, 'own'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('does not open a chat to an inactive project member, or a chat outside any project to project people', async () => {
    await expect(
      assertChatAccess(prisma, ids.inactive, ids.chat, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertChatAccess(prisma, ids.admin, ids.otherChat, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps owner-only actions for the owner, with 403 for a participant', async () => {
    await expect(
      assertChatAccess(prisma, ids.owner, ids.chat, 'own'),
    ).resolves.toBeDefined();
    await expect(
      assertChatAccess(prisma, ids.participant, ids.chat, 'own'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('answers 404 to an outsider and for a missing chat', async () => {
    await expect(
      assertChatAccess(prisma, ids.stranger, ids.chat, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertChatAccess(prisma, ids.owner, ids.missing, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('checks messages, panels, PDFs, and highlights through their chat', async () => {
    await expect(
      assertMessageAccess(prisma, ids.participant, ids.message, 'read'),
    ).resolves.toMatchObject({ row: { chat_id: ids.chat } });
    await expect(
      assertMessageAccess(prisma, ids.participant, ids.otherMessage, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertMessageAccess(prisma, ids.participant, ids.missing, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertPanelAccess(prisma, ids.stranger, ids.panel, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertPdfAccess(prisma, ids.participant, ids.otherPdf, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertHighlightAccess(
        prisma,
        ids.participant,
        ids.otherHighlight,
        'write',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertHighlightAccess(prisma, ids.participant, ids.highlight, 'write'),
    ).resolves.toMatchObject({ row: { created_by: ids.participant } });
  });
});

describe('room access', () => {
  const { prisma } = world();

  it('accepts only well-formed room names', () => {
    expect(parseRoomName(`chat:${ids.chat}`)).toEqual({
      scope: 'chat',
      id: ids.chat,
    });
    expect(parseRoomName('chat:not-an-id')).toBeNull();
    expect(parseRoomName(`panel:${ids.panel}`)).toBeNull();
  });

  it('lets people into the rooms they can read, and nobody else', async () => {
    expect(await canJoinRoom(prisma, ids.participant, `chat:${ids.chat}`)).toBe(
      true,
    );
    expect(await canJoinRoom(prisma, ids.stranger, `chat:${ids.chat}`)).toBe(
      false,
    );
    expect(await canJoinRoom(prisma, ids.viewer, `chat:${ids.chat}`)).toBe(
      true,
    );
    expect(await canJoinRoom(prisma, ids.inactive, `chat:${ids.chat}`)).toBe(
      false,
    );
    expect(
      await canJoinRoom(prisma, ids.viewer, `project:${ids.project}`),
    ).toBe(true);
    expect(
      await canJoinRoom(prisma, ids.inactive, `project:${ids.project}`),
    ).toBe(false);
    expect(await canJoinRoom(prisma, ids.participant, `pdf:${ids.pdf}`)).toBe(
      true,
    );
    expect(
      await canJoinRoom(prisma, ids.participant, `pdf:${ids.otherPdf}`),
    ).toBe(false);
    expect(await canJoinRoom(prisma, ids.owner, `chat:${ids.missing}`)).toBe(
      false,
    );
  });
});
