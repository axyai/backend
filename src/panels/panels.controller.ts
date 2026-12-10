import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PanelsService, type PanelRights } from './panels.service';
import { CreatePanelDto } from './dto/create-panel.dto';
import { UpdatePanelDto } from './dto/update-panel.dto';
import { UpdatePanelContentDto } from './dto/update-panel-content.dto';
import {
  PanelImageQuery,
  VersionDiffQuery,
  VersionHistoryQuery,
} from './dto/panel-queries';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../modules/storage/storage.service';
import { isChatPictureKey } from '../common/config/storage.config';
import { PlanLimitsService } from '../common/plan-limits.service';
import {
  assertChatAccess,
  assertPanelAccess,
  chatAccessAllows,
  type ChatAccess,
} from '../common/access/chat-access';
import { LiveEvents } from '../yjs/live-events.service';
import { LiveDocsService } from '../yjs/live-docs.service';
import { liveNotesAllowed } from '../yjs/collaboration';
import { sharedKindOf } from '../yjs/shared-doc';
import { TrashService } from '../trash/trash.service';

/** What the asker may do with the chat's panels: everyone who reads the chat reads them, people who write in it edit them, and a panel's creator or the chat's owner may delete it for good. */
const rightsOf = (userId: string, access: ChatAccess): PanelRights => ({
  userId,
  canEdit: chatAccessAllows(access, 'write'),
  isChatOwner: access.isOwner,
});

/** The kinds of panel that come with a plan's `tools` (the pricing table's "Desmos, whiteboard, and Manim"); notes and code are on every plan. */
const TOOL_KINDS = new Set(['graph', 'whiteboard']);

@Controller('panels')
export class PanelsController {
  /** The plan's entitlements (common/plan-limits.service.ts); replaced in tests. */
  plans: PlanLimitsService;

  constructor(
    private readonly panelsService: PanelsService,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    /** Tells everyone in the chat about a new, renamed, saved, restored, or deleted panel. */
    @Optional() private readonly live?: LiveEvents,
    /** The notes edited together (yjs/live-docs.service.ts). */
    @Optional() private readonly liveDocs?: LiveDocsService,
    /** Deleting moves the panel to the trash (trash/trash.service.ts). */
    @Optional() trash?: TrashService,
  ) {
    this.plans = new PlanLimitsService(prisma);
    this.trash = trash ?? new TrashService(prisma, undefined, live, liveDocs);
  }

  private readonly trash: TrashService;

  /** Whether this panel is a note or code panel edited together live (yjs/shared-doc.ts): then its shared document is its content, and saves come from the server (panels/version-rule.ts). */
  private async isLiveNote(row: { type: string; chat_id: string }) {
    if (!this.liveDocs || !sharedKindOf(row.type)) return false;
    return liveNotesAllowed(this.prisma, this.plans, row.chat_id);
  }

  @Post()
  async create(@CurrentUser('id') userId: string, @Body() dto: CreatePanelDto) {
    const access = await assertChatAccess(
      this.prisma,
      userId,
      dto.chat_id,
      'write',
    );
    // Making a graph or a whiteboard needs a plan with tools; reading and editing one someone else made stays open to everyone in the chat.
    if (TOOL_KINDS.has(dto.type))
      await this.plans.assertEntitled(userId, 'tools', {
        action: 'Upgrade to make one here.',
      });
    const panel = await this.panelsService.create(
      userId,
      dto,
      rightsOf(userId, access),
    );
    this.live?.panel(dto.chat_id, panel.id, 'created', userId, {
      title: panel.title,
      kind: panel.kind,
    });
    return panel;
  }

  @Get('chat/:chatId')
  async findAllByChat(
    @CurrentUser('id') userId: string,
    @Param('chatId', ParseUUIDPipe) chatId: string,
  ) {
    const access = await assertChatAccess(this.prisma, userId, chatId, 'read');
    return this.panelsService.findAllByChat(chatId, rightsOf(userId, access));
  }

  /** What the asker may do with the chat's panels, for a page that must know before there is any panel to ask about. */
  @Get('chat/:chatId/access')
  async chatAccess(
    @CurrentUser('id') userId: string,
    @Param('chatId', ParseUUIDPipe) chatId: string,
  ) {
    const access = await assertChatAccess(this.prisma, userId, chatId, 'read');
    const rights = rightsOf(userId, access);
    return { can_edit: rights.canEdit, is_chat_owner: rights.isChatOwner };
  }

  @Get(':id')
  async findOne(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const { access } = await assertPanelAccess(this.prisma, userId, id, 'read');
    return this.panelsService.findOne(id, rightsOf(userId, access));
  }

  @Patch(':id')
  async update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePanelDto,
  ) {
    const { row } = await assertPanelAccess(this.prisma, userId, id, 'write');
    const renamed = await this.panelsService.rename(id, dto.title);
    this.live?.panel(row.chat_id, id, 'renamed', userId, { title: dto.title });
    return renamed;
  }

  /** Autosave comes here a few times a minute while someone types, so it has room above the general limit. */
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @Patch(':id/content')
  async updateContent(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePanelContentDto,
  ) {
    const { row } = await assertPanelAccess(this.prisma, userId, id, 'write');
    // A note edited together has one source of truth, its shared document: "Save a version" seals the document as it is, and any other save is refused so it cannot write over what the others typed.
    if (await this.isLiveNote(row)) {
      if (!dto.checkpoint)
        throw new ConflictException({
          message:
            'This note is being edited together live, so it saves by itself. Open it again to keep editing.',
          code: 'live',
        });
      const sealed = await this.liveDocs!.checkpoint(id, row.chat_id, userId);
      if (sealed) return sealed;
    }
    const saved = await this.panelsService.saveContent(
      row,
      userId,
      dto.content,
      { checkpoint: dto.checkpoint, base: dto.base },
    );
    if (!saved.unchanged || dto.checkpoint)
      this.live?.panel(row.chat_id, id, 'saved', userId, {
        revision: saved.revision,
        version_number: saved.version_number,
        version_open: saved.version_open,
        saved_at: saved.saved_at,
      });
    return saved;
  }

  @Get(':id/versions')
  async getVersionHistory(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: VersionHistoryQuery,
  ) {
    await assertPanelAccess(this.prisma, userId, id, 'read');
    return this.panelsService.listVersions(id, query.limit);
  }

  @Get(':id/versions/:versionId')
  async getVersion(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    const { row } = await assertPanelAccess(this.prisma, userId, id, 'read');
    return this.panelsService.getVersion(row, versionId);
  }

  @Get(':id/versions/:versionId/diff')
  async getVersionDiff(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Query() query: VersionDiffQuery,
  ) {
    const { row } = await assertPanelAccess(this.prisma, userId, id, 'read');
    return this.panelsService.diff(row, versionId, query.compareWith);
  }

  @Post(':id/restore/:versionId')
  async restoreVersion(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    const { row } = await assertPanelAccess(this.prisma, userId, id, 'write');
    const restored = await this.panelsService.restore(id, versionId, userId);
    // In a note edited together, the restored content replaces the shared document for everyone, as one change.
    if (await this.isLiveNote(row))
      await this.liveDocs!.replace(id, restored.content, userId);
    this.live?.panel(row.chat_id, id, 'restored', userId, {
      revision: restored.revision,
      version_number: restored.version_number,
      version_open: restored.version_open,
      saved_at: restored.saved_at,
    });
    return restored;
  }

  /** A short-lived address for a picture on a whiteboard. Only a picture uploaded to this panel's chat is signed, so a key from elsewhere reveals nothing. */
  @Get(':id/image')
  async imageUrl(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PanelImageQuery,
  ) {
    const { row } = await assertPanelAccess(this.prisma, userId, id, 'read');
    if (!isChatPictureKey(query.key, row.chat_id))
      throw new NotFoundException('That picture is not part of this chat.');
    const expiresIn = 3600;
    return {
      url: await this.storage.generatePresignedViewUrl(query.key, expiresIn),
      expires_in: expiresIn,
    };
  }

  /** Moves the panel to the trash; anyone who may write in the chat may. Answers `{ id, deleted: true, kind: "panel", trashed: true, deleted_at, purge_at }`; the chat hears `panel.changed` with change "deleted" and `trash: "moved"`. */
  @Delete(':id')
  async remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { ...(await this.trash.movePanel(userId, id)), deleted: true };
  }

  /** Erasing a panel and its history cannot be undone, so only its creator or the chat's owner may; its stored pictures go with it. The app deletes for good only from the trash (DELETE /trash/panel/:id); this older route stays for scripts. */
  @Delete(':id/permanent')
  permanentlyDelete(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trash.deletePanelNow(userId, id);
  }
}
