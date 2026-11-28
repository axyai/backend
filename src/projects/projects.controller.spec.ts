import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import type { WorkspaceQuotaService } from '../modules/collaboration/workspace-quota.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import {
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

describe('projects', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let controller: ProjectsController;

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    controller = new ProjectsController(
      new ProjectsService(w.prisma, {} as WorkspaceQuotaService),
      w.prisma,
    );
  });

  it('validates a new project and drops created_by from the body', async () => {
    expect(await pipeErrors(CreateProjectDto, { description: 'x' })).toContain(
      'Give the project a title.',
    );
    const dto = await pipeBody(CreateProjectDto, {
      title: 'Thesis',
      description: 'Chapter drafts',
      created_by: ids.stranger,
    });
    expect(dto).not.toHaveProperty('created_by');
    await controller.create(ids.editor, dto);
    expect(
      firstArg<{ data: { created_by: string } }>(mocks.project.create).data
        .created_by,
    ).toBe(ids.editor);
  });

  it('never lets an update change the owner or the counters', async () => {
    const dto = await pipeBody(UpdateProjectDto, {
      title: 'Renamed',
      created_by: ids.stranger,
      total_tokens_used: 0,
    });
    expect(dto).toEqual({ title: 'Renamed' });
    await controller.update(ids.editor, ids.project, dto);
    const data = firstArg<{ data: Record<string, unknown> }>(
      mocks.project.update,
    ).data;
    expect(data).not.toHaveProperty('created_by');
    expect(data).not.toHaveProperty('total_tokens_used');
  });

  it('lets editors change a project, but not viewers', async () => {
    await expect(
      controller.update(ids.viewer, ids.project, { title: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.update(ids.stranger, ids.project, { title: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets only the owner move a project to the trash, keeping its rows', async () => {
    mocks.project.updateMany.mockResolvedValue({ count: 1 });
    for (const userId of [ids.admin, ids.editor, ids.viewer]) {
      await expect(
        controller.remove(userId, ids.project),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(
      controller.remove(ids.stranger, ids.project),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.project.updateMany).not.toHaveBeenCalled();
    const moved = await controller.remove(ids.owner, ids.project);
    expect(moved).toMatchObject({ kind: 'project', trashed: true });
    expect(mocks.project.delete).not.toHaveBeenCalled();
    expect(mocks.project.deleteMany).not.toHaveBeenCalled();
  });

  it('answers 404 to an inactive member reading the project', async () => {
    await expect(
      controller.findOne(ids.inactive, ids.project),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
