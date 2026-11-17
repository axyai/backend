import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ProjectMembersService } from './project-members.service';
import { CreateProjectMemberDto } from './dto/create-project-member.dto';
import { InviteProjectMemberDto } from './dto/invite-project-member.dto';
import { AcceptProjectInviteDto } from './dto/accept-project-invite.dto';
import { UpdateProjectMemberDto } from './dto/update-project-member.dto';
import { ProjectIdQuery } from './dto/list-project-members.query';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@Controller('project-members')
export class ProjectMembersController {
  constructor(private readonly projectMembersService: ProjectMembersService) {}

  @Post()
  create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateProjectMemberDto,
  ) {
    return this.projectMembersService.create(userId, {
      projectId: dto.project_id,
      userId: dto.user_id,
      role: dto.role,
    });
  }

  @Get()
  findAll(@CurrentUser('id') userId: string, @Query() query: ProjectIdQuery) {
    return this.projectMembersService.findAll(userId, query.projectId);
  }

  /** Sends mail, so it has its own tight limit. The link in the mail is built from the site's own address only. */
  @Throttle({ default: { ttl: 3_600_000, limit: 10 } })
  @Post('invite')
  invite(
    @CurrentUser('id') userId: string,
    @Body() dto: InviteProjectMemberDto,
  ) {
    return this.projectMembersService.invite(userId, dto);
  }

  @Get('invites')
  listInvites(
    @CurrentUser('id') userId: string,
    @Query() query: ProjectIdQuery,
  ) {
    return this.projectMembersService.listInvites(query.projectId, userId);
  }

  @Post('accept')
  accept(
    @CurrentUser('id') userId: string,
    @Body() dto: AcceptProjectInviteDto,
  ) {
    return this.projectMembersService.acceptInvite(userId, dto.token);
  }

  @Delete(':id')
  remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.projectMembersService.remove(id, userId);
  }

  @Patch(':id')
  update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProjectMemberDto,
  ) {
    return this.projectMembersService.update(id, userId, dto);
  }
}
