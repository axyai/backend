import {
  Body,
  Controller,
  Delete,
  Get,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ProjectsService } from './projects.service';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { assertProjectAccess } from '../common/access/project-access';
import { TrashService } from '../trash/trash.service';

@Controller('projects')
export class ProjectsController {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly prisma: PrismaService,
    /** Deleting moves the project, with its chats, to the trash (trash/trash.service.ts). */
    @Optional() trash?: TrashService,
  ) {
    this.trash = trash ?? new TrashService(prisma);
  }

  private readonly trash: TrashService;

  @Post()
  create(@CurrentUser('id') userId: string, @Body() dto: CreateProjectDto) {
    return this.projectsService.create(userId, dto);
  }

  @Get()
  findAll(@CurrentUser('id') userId: string) {
    return this.projectsService.findAllByUser(userId);
  }

  @Get(':id')
  async findOne(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertProjectAccess(this.prisma, userId, id, 'read');
    return this.projectsService.findOne(id, userId);
  }

  @Get(':id/quota')
  async getQuota(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertProjectAccess(this.prisma, userId, id, 'read');
    return this.projectsService.getQuotaSnapshot(id);
  }

  @Patch(':id')
  async update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProjectDto,
  ) {
    await assertProjectAccess(this.prisma, userId, id, 'write');
    return this.projectsService.update(id, dto);
  }

  /** Moves the project and its chats to the trash, its owner only: `{ kind: "project", id, trashed: true, deleted_at, purge_at }`. */
  @Delete(':id')
  remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trash.moveProject(userId, id);
  }
}
