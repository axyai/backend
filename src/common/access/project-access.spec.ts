import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  assertProjectAccess,
  canGrantProjectRole,
  getProjectAccess,
  projectRoleAllows,
} from './project-access';
import { ids, world } from './fake-prisma.testing-spec';

describe('project access', () => {
  const { prisma } = world();

  it.each([
    [ids.owner, 'owner'],
    [ids.admin, 'admin'],
    [ids.editor, 'editor'],
    [ids.viewer, 'viewer'],
    [ids.inactive, null],
    [ids.stranger, null],
  ])('gives %s the role %s', async (userId, role) => {
    const access = await getProjectAccess(prisma, userId, ids.project);
    expect(access?.role).toBe(role);
  });

  it('returns null for a project that does not exist', async () => {
    expect(await getProjectAccess(prisma, ids.owner, ids.missing)).toBeNull();
  });

  it('allows each action from the lowest role that may take it', () => {
    expect(projectRoleAllows('viewer', 'read')).toBe(true);
    expect(projectRoleAllows('viewer', 'write')).toBe(false);
    expect(projectRoleAllows('editor', 'write')).toBe(true);
    expect(projectRoleAllows('editor', 'invite')).toBe(false);
    expect(projectRoleAllows('admin', 'invite')).toBe(true);
    expect(projectRoleAllows('editor', 'manage_members')).toBe(false);
    expect(projectRoleAllows('admin', 'manage_members')).toBe(true);
    expect(projectRoleAllows('admin', 'own')).toBe(false);
    expect(projectRoleAllows('owner', 'own')).toBe(true);
    expect(projectRoleAllows(null, 'read')).toBe(false);
  });

  it('never lets anyone grant a role above their own', () => {
    expect(canGrantProjectRole('editor', 'editor')).toBe(false);
    expect(canGrantProjectRole('editor', 'viewer')).toBe(false);
    expect(canGrantProjectRole('viewer', 'viewer')).toBe(false);
    expect(canGrantProjectRole('admin', 'admin')).toBe(true);
    expect(canGrantProjectRole('owner', 'admin')).toBe(true);
  });

  it('answers 404 to someone outside the project and for a missing project', async () => {
    await expect(
      assertProjectAccess(prisma, ids.stranger, ids.project, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertProjectAccess(prisma, ids.inactive, ids.project, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      assertProjectAccess(prisma, ids.owner, ids.missing, 'read'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers 403 to a member who may see the project but not take the action', async () => {
    await expect(
      assertProjectAccess(prisma, ids.viewer, ids.project, 'write'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      assertProjectAccess(prisma, ids.admin, ids.project, 'own'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      assertProjectAccess(prisma, ids.editor, ids.project, 'write'),
    ).resolves.toMatchObject({ role: 'editor', ownerId: ids.owner });
  });
});
