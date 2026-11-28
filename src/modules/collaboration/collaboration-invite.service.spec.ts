import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import {
  CollaborationInviteService,
  inviteLink,
} from './collaboration-invite.service';
import type { CollaborationEmailService } from './collaboration-email.service';
import { siteUrls } from '../../common/site';
import { fakePrisma } from '../../common/access/fake-prisma.testing-spec';

describe('CollaborationInviteService', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  function setup() {
    const { prisma, mocks } = fakePrisma();
    const email = {
      sendChatInvite: jest.fn().mockResolvedValue(undefined),
      sendProjectInvite: jest.fn().mockResolvedValue(undefined),
    };
    const service = new CollaborationInviteService(
      prisma,
      email as unknown as CollaborationEmailService,
    );
    return { service, mocks, email };
  }

  it('builds the link from the site address only', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_NAME = 'axya.org';
    delete process.env.FRONTEND_URL;
    const { service, mocks, email } = setup();
    mocks.workspaceInvite.create.mockResolvedValue({ id: 'invite' });
    mocks.chat.findUnique.mockResolvedValue({ title: 'Notes' });

    const { token } = await service.createInvite({
      resourceType: 'chat',
      resourceId: 'chat-1',
      email: 'someone@example.org',
      invitedBy: 'user-1',
    });

    const sent = (email.sendChatInvite.mock.calls as unknown[][])[0][0] as {
      inviteUrl: string;
    };
    expect(sent.inviteUrl).toBe(`https://axya.org/invite?token=${token}`);
    expect(inviteLink('abc')).toBe(`${siteUrls().frontend}/invite?token=abc`);
  });

  describe('acceptInvite', () => {
    const token = 'a'.repeat(48);
    const pending = {
      id: 'invite',
      resource_type: 'project',
      resource_id: 'project-1',
      email: 'someone@example.org',
      invited_by: 'user-1',
      status: 'pending',
      expires_at: new Date(Date.now() + 60_000),
    };

    it('treats an invitation for the other kind of resource as missing, without using it up', async () => {
      const { service, mocks } = setup();
      mocks.workspaceInvite.findUnique.mockResolvedValue(pending);
      await expect(
        service.acceptInvite(token, 'user-2', 'chat'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.workspaceInvite.update).not.toHaveBeenCalled();
      expect(
        (mocks.workspaceInvite.findUnique.mock.calls as unknown[][])[0][0],
      ).toEqual({
        where: { token_hash: createHash('sha256').update(token).digest('hex') },
      });
    });

    it('refuses someone signed in with another address, and leaves the invitation pending when the check refuses', async () => {
      const { service, mocks } = setup();
      mocks.workspaceInvite.findUnique.mockResolvedValue(pending);
      mocks.user.findUnique.mockResolvedValueOnce({
        email: 'other@example.org',
      });
      await expect(
        service.acceptInvite(token, 'user-2', 'project'),
      ).rejects.toBeInstanceOf(ForbiddenException);

      mocks.user.findUnique.mockResolvedValueOnce({
        email: 'Someone@Example.org',
      });
      await expect(
        service.acceptInvite(token, 'user-2', 'project', () =>
          Promise.reject(new ForbiddenException('no')),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.workspaceInvite.update).not.toHaveBeenCalled();
    });
  });
});
