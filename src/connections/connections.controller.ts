import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  PipeTransform,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ConnectionsService, type Signed } from './connections.service';
import { LinkedSourcesService } from './linked-sources.service';
import { ZoteroSyncService } from './zotero/zotero-sync.service';
import { isProviderId, type ProviderId } from './connection-providers';
import {
  AddSourceDto,
  ZoteroPdfDto,
  FinishConnectionDto,
  LinkTargetDto,
  StartConnectionDto,
} from './dto/connections.dto';

/** A provider's id from the path; anything else is a 404, as an unknown route is. */
@Injectable()
export class ProviderPipe implements PipeTransform<string, ProviderId> {
  transform(value: string): ProviderId {
    if (!isProviderId(value)) throw new NotFoundException();
    return value;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A person's connected accounts (connections.service.ts) and choosing from them (linked-sources.service.ts). Every route is the signed-in person's own: nobody reads or uses another person's connection. No answer carries a token.
 */
@Controller('connections')
export class ConnectionsController {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly sources: LinkedSourcesService,
    private readonly zotero: ZoteroSyncService,
  ) {}

  /** `{ entitled, plan, plan_name, providers: [{ id, name, kinds, picks_at_provider, configured, sees, library, connected: { account, connected_at, status, sync } | null }] }`, where `sync` is how Zotero's last sync went (`{ status, error, synced_at, summary }`) or null. */
  @Get()
  overview(@CurrentUser('id') userId: string) {
    return this.connections.overview(userId);
  }

  /** `{ authorize_url }`: where the browser goes to approve. 402 `plan_limit` without the plan, 503 when the provider is not set up on this server. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post(':provider/start')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  start(
    @CurrentUser() user: Signed,
    @Param('provider', ProviderPipe) provider: ProviderId,
    @Body() dto: StartConnectionDto,
    @Req() req: Request,
  ) {
    return this.connections.start(user, provider, dto, req);
  }

  /** Finishes the round trip the site's own page was sent back to: `{ provider, name, account, return_to, source }`, where `source` is the link made from files picked on the way, or null. 400 for a state that is unknown, used, expired, or another session's. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post(':provider/finish')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async finish(
    @CurrentUser() user: Signed,
    @Param('provider', ProviderPipe) provider: ProviderId,
    @Body() dto: FinishConnectionDto,
    @Req() req: Request,
  ) {
    const done = await this.connections.finish(
      user,
      provider,
      { code: dto.code, state: dto.state, picked: dto.picked_file_ids },
      req,
    );
    const { pick, ...answer } = done;
    // Zotero's library comes in as soon as it is connected.
    if (provider === 'zotero') {
      const row = await this.connections.store.connection(user.id, 'zotero');
      if (row) this.zotero.schedule(row.id);
    }
    const source = pick
      ? await this.sources.add(user.id, {
          chat_id: pick.chat_id,
          project_id: pick.project_id,
          provider,
          kind: 'files',
          files: pick.files.map((id) => ({ id })),
        })
      : null;
    return { ...answer, source };
  }

  /** Ends Axya's access at the provider and forgets the account: `{ revoked, kept }`, where `kept` is how many links stay as copies. */
  @Delete(':provider')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @CurrentUser() user: Signed,
    @Param('provider', ProviderPipe) provider: ProviderId,
    @Req() req: Request,
  ) {
    return this.connections.disconnect(user, provider, req);
  }

  /** `{ entries: [{ id, kind, name, detail, size, readable }], manage_url }`: the repositories (`kind=repository`), or a folder's entries (`kind=folder`, `parent` for one below the top). */
  @Get(':provider/places')
  places(
    @CurrentUser('id') userId: string,
    @Param('provider', ProviderPipe) provider: ProviderId,
    @Query('kind') kind?: string,
    @Query('parent') parent?: string,
  ) {
    if (
      parent !== undefined &&
      (typeof parent !== 'string' || parent.length > 300)
    )
      throw new BadRequestException('That is not a folder.');
    return this.sources.places(
      userId,
      provider,
      typeof kind === 'string' ? kind : 'repository',
      parent || null,
    );
  }

  /** `{ branches, main }` for a repository. */
  @Get(':provider/branches')
  branches(
    @CurrentUser('id') userId: string,
    @Param('provider', ProviderPipe) provider: ProviderId,
    @Query('repository') repository?: string,
  ) {
    if (
      typeof repository !== 'string' ||
      !repository ||
      repository.length > 200
    )
      throw new BadRequestException('Choose a repository.');
    return this.sources.branches(userId, provider, repository);
  }

  /** What a link would read, before it is added: `{ total, readable, limit, plan_name, truncated, files: [{ path, size, kind, reason }] }`. */
  @Post(':provider/preview')
  @HttpCode(HttpStatus.OK)
  preview(
    @CurrentUser('id') userId: string,
    @Param('provider', ProviderPipe) provider: ProviderId,
    @Body() dto: LinkTargetDto,
  ) {
    return this.sources.preview(userId, provider, { ...dto, provider });
  }
}

/**
 * What chats and projects are linked to (linked-sources.service.ts). Every route checks the person can read, or write in, the chat or the project the link belongs to, and answers 404 when they cannot see it.
 */
@Controller('sources')
export class LinkedSourcesController {
  constructor(private readonly sources: LinkedSourcesService) {}

  /** `{ sources, can_edit }` for `?chat_id=` or `?project_id=`. */
  @Get()
  list(
    @CurrentUser('id') userId: string,
    @Query('chat_id') chatId?: string,
    @Query('project_id') projectId?: string,
  ) {
    const chat =
      typeof chatId === 'string' && UUID.test(chatId) ? chatId : null;
    const project =
      !chat && typeof projectId === 'string' && UUID.test(projectId)
        ? projectId
        : null;
    if (!chat && !project)
      throw new BadRequestException('Say which chat or project.');
    return this.sources.list(userId, { chat_id: chat, project_id: project });
  }

  /** Links a chat or a project and starts reading: the source, with `status: "reading"`. 402 `plan_limit` without the plan, 409 `not_connected` or `reconnect` without a working connection. */
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Post()
  @HttpCode(HttpStatus.CREATED)
  add(@CurrentUser('id') userId: string, @Body() dto: AddSourceDto) {
    return this.sources.add(userId, dto);
  }

  /** One file as the viewer shows it. */
  @Get('files/:fileId')
  file(
    @CurrentUser('id') userId: string,
    @Param('fileId', ParseUUIDPipe) fileId: string,
  ) {
    return this.sources.file(userId, fileId);
  }

  /** Reads the link again; the source, with `status: "reading"`. 409 `disconnected` for a copy. */
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Post(':id/refresh')
  @HttpCode(HttpStatus.OK)
  refresh(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.sources.refresh(userId, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.sources.remove(userId, id);
  }

  /** `{ files, skipped }`: what the link holds now, and what it did not read with why. */
  @Get(':id/files')
  files(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.sources.files(userId, id);
  }
}

/**
 * The Zotero library synced into the person's papers (zotero/zotero-sync.service.ts). How the last sync went is part of `GET /connections`.
 */
@Controller('connections/zotero')
export class ZoteroController {
  constructor(private readonly zotero: ZoteroSyncService) {}

  /** Sync now: `{ status: "syncing" }`, the sync running in the background. 402 `plan_limit` without the plan, 409 `not_connected` or `reconnect`. */
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('sync')
  @HttpCode(HttpStatus.ACCEPTED)
  sync(@CurrentUser('id') userId: string) {
    return this.zotero.syncNow(userId);
  }

  /** Fetches the PDF attached in Zotero to a paper of the person's library into a chat: `{ pdf_id, chat_id, file_name }`. 404 when the paper has no PDF in Zotero, 413 when it is larger than the plan reads. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('items/:itemId/pdf')
  @HttpCode(HttpStatus.CREATED)
  pdf(
    @CurrentUser('id') userId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: ZoteroPdfDto,
  ) {
    return this.zotero.pdfToChat(userId, itemId, dto.chat_id);
  }
}
