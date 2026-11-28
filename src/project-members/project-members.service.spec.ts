import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ProjectMembersService } from './project-members.service';
import { ProjectMembersController } from './project-members.controller';
import { ChatParticipantsController } from '../chat-participants/chat-participants.controller';
import type { CollaborationInviteService } from '../modules/collaboration/collaboration-invite.service';
import type { LiveEvents } from '../yjs/live-events.service';
import type { PlanLimitsService } from '../common/plan-limits.service';
import { UpdateProjectMemberDto } from './dto/update-project-member.dto';
import { InviteProjectMemberDto } from './dto/invite-project-member.dto';
import { AcceptProjectInviteDto } from './dto/accept-project-invite.dto';
import { ProjectIdQuery } from './dto/list-project-members.query';
import {
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

describe('project members', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let service: ProjectMembersService;
  let invites: {
    createInvite: jest.Mock;
    acceptInvite: jest.Mock;
    listInvites: jest.Mock;
  };

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    invites = {
      createInvite: jest.fn().mockResolvedValue({ invite: {}, token: 't' }),
      acceptInvite: jest.fn(),
      listInvites: jest.fn().mockResolvedValue([]),
    };
    service = new ProjectMembersService(
      w.prisma,
      invites as unknown as CollaborationInviteService,
      { chat: jest.fn(), recheck: jest.fn() } as unknown as LiveEvents,
      // The plan check is tested in common/plan-limits.spec.ts; here every owner's plan allows members.
      { assertEntitled: jest.fn() } as unknown as PlanLimitsService,
    );
  });

  describe('PATCH /project-members/:id', () => {
    it('answers 404 to someone outside the project', async () => {
      await expect(
        service.update('m-viewer', ids.stranger, { role: 'admin' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.projectMember.update).not.toHaveBeenCalled();
    });

    it('answers 403 to editors and viewers, who cannot change members', async () => {
      await expect(
        service.update('m-viewer', ids.editor, { role: 'editor' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.update('m-viewer', ids.viewer, { role: 'admin' }),
      ).rejects.toThrow('owner and admins');
      expect(mocks.projectMember.update).not.toHaveBeenCalled();
    });

    it('lets an admin change an editor or viewer, but not another admin', async () => {
      await service.update('m-viewer', ids.admin, { role: 'editor' });
      expect(
        firstArg<{ data: unknown }>(mocks.projectMember.update).data,
      ).toEqual({ role: 'editor' });
      mocks.project.findUnique.mockImplementationOnce(() =>
        Promise.resolve({
          id: ids.project,
          created_by: ids.owner,
          members: [{ role: 'admin' }],
        }),
      );
      mocks.projectMember.findUnique.mockResolvedValueOnce({
        id: 'm-admin-2',
        project_id: ids.project,
        user_id: ids.participant,
        role: 'admin',
        status: 'active',
      });
      await expect(
        service.update('m-admin-2', ids.admin, { role: 'viewer' }),
      ).rejects.toThrow('another admin');
    });

    it("protects the owner's own row from anyone but the owner", async () => {
      mocks.projectMember.findUnique.mockResolvedValueOnce({
        id: 'm-owner',
        project_id: ids.project,
        user_id: ids.owner,
        role: 'admin',
        status: 'active',
      });
      await expect(
        service.update('m-owner', ids.admin, { status: 'inactive' }),
      ).rejects.toThrow("owner's membership");
    });

    it('never lets someone raise their own role', async () => {
      // An admin cannot give anyone, themself included, a role above admin, and an editor cannot manage members at all.
      mocks.projectMember.findUnique.mockResolvedValueOnce({
        id: 'm-self',
        project_id: ids.project,
        user_id: ids.admin,
        role: 'viewer',
        status: 'active',
      });
      await expect(
        service.update('m-self', ids.admin, { role: 'admin' }),
      ).rejects.toThrow('raise your own role');
    });

    it('accepts only known roles and statuses', async () => {
      expect(
        await pipeErrors(UpdateProjectMemberDto, { role: 'owner' }),
      ).toContain('The role must be viewer, editor, or admin.');
      expect(
        await pipeErrors(UpdateProjectMemberDto, { status: 'superuser' }),
      ).toContain('The status must be active or inactive.');
    });
  });

  describe('listing and inviting', () => {
    it('lists members only for people in the project', async () => {
      await expect(
        service.findAll(ids.stranger, ids.project),
      ).rejects.toBeInstanceOf(NotFoundException);
      await service.findAll(ids.viewer, ids.project);
      expect(mocks.projectMember.findMany).toHaveBeenCalled();
      expect(await pipeErrors(ProjectIdQuery, {}, 'query')).toContain(
        'Say which project with projectId.',
      );
    });

    it('lets the owner and admins invite, and not editors or viewers', async () => {
      await service.invite(ids.admin, {
        project_id: ids.project,
        email: 'a@example.org',
        role: 'editor',
      });
      expect(invites.createInvite).toHaveBeenCalledTimes(1);
      await expect(
        service.invite(ids.editor, {
          project_id: ids.project,
          email: 'a@example.org',
          role: 'viewer',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.invite(ids.viewer, {
          project_id: ids.project,
          email: 'a@example.org',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.invite(ids.stranger, {
          project_id: ids.project,
          email: 'a@example.org',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(invites.createInvite).toHaveBeenCalledTimes(1);
    });

    it('drops invited_by from the invite body and user_id from the accept body', async () => {
      const dto = await pipeBody(InviteProjectMemberDto, {
        project_id: ids.project,
        email: 'a@example.org',
        invited_by: ids.stranger,
      });
      expect(dto).not.toHaveProperty('invited_by');
      const accept = await pipeBody(AcceptProjectInviteDto, {
        token: 'a'.repeat(48),
        user_id: ids.stranger,
      });
      expect(accept).toEqual({ token: 'a'.repeat(48) });
      await expect(
        pipeBody(AcceptProjectInviteDto, { token: 'x' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('builds no part of the invitation from request headers', () => {
      for (const [controller, method] of [
        [ProjectMembersController, 'invite'],
        [ChatParticipantsController, 'invite'],
      ] as const) {
        const params = (Reflect.getMetadata(
          ROUTE_ARGS_METADATA,
          controller,
          method,
        ) ?? {}) as Record<string, unknown>;
        const kinds = Object.keys(params).map((key) =>
          Number(key.split(':')[0]),
        );
        expect(kinds).not.toContain(RouteParamtypes.HEADERS);
        expect(kinds).not.toContain(RouteParamtypes.REQUEST);
      }
    });

    it('re-checks the inviter when an invitation is accepted', async () => {
      invites.acceptInvite.mockImplementation(
        async (
          _token: string,
          _userId: string,
          _type: string,
          authorize: (invite: unknown) => Promise<void>,
        ) => {
          const pending = {
            resource_id: ids.project,
            invited_by: ids.viewer,
            metadata: { role: 'editor' },
          };
          await authorize(pending);
          return pending;
        },
      );
      await expect(
        service.acceptInvite(ids.participant, 'a'.repeat(48)),
      ).rejects.toThrow('can no longer add members');
      expect(mocks.projectMember.create).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /project-members/:id', () => {
    it('lets the owner remove someone and anyone leave, and refuses everyone else', async () => {
      await expect(service.remove('m-viewer', ids.admin)).rejects.toThrow(
        'Only the project',
      );
      await expect(
        service.remove('m-viewer', ids.stranger),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.projectMember.delete).not.toHaveBeenCalled();
      await service.remove('m-viewer', ids.viewer);
      await service.remove('m-editor', ids.owner);
      expect(mocks.projectMember.delete).toHaveBeenCalledTimes(2);
    });
  });
});
