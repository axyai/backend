/**
 * The signed-in person's notifications: the list, the live stream, read and dismissed state, settings, mutes, and this browser's push subscription. Every route reads and changes only the caller's own rows; another person's row answers 404. Unsubscribing from a mail is the one public pair of routes: its signed link is the authority.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  BadRequestException,
  GoneException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { CATEGORY_TEXT } from './notification-kinds';
import { NotificationStream } from './notification-stream.service';
import { NotificationsService } from './notifications.service';
import { readUnsubscribe } from './unsubscribe-token';
import {
  MarkReadDto,
  PushEndpointDto,
  PushSubscriptionDto,
  ReadAllDto,
  UnsubscribeDto,
  UpdateNotificationSettingsDto,
} from './dto/notifications.dto';

/** When the request's bearer token expires, in milliseconds; the guard has already checked it. */
function tokenExpiry(req: Request): number | null {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

const int = (value: unknown, fallback: number) => {
  const n = Number(value);
  return value === undefined || value === '' || !Number.isFinite(n)
    ? fallback
    : Math.floor(n);
};

@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly stream: NotificationStream,
    private readonly config: ConfigService,
  ) {}

  /** `?limit=` (1 to 100), `?offset=`, `?category=`, `?unread=1`. */
  @Get()
  list(
    @CurrentUser('id') userId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('category') category?: string,
    @Query('unread') unread?: string,
  ) {
    return this.notifications.list(userId, {
      limit: int(limit, 30),
      offset: int(offset, 0),
      category: category || undefined,
      unread: unread === '1' || unread === 'true',
    });
  }

  @Get('unread')
  async unread(@CurrentUser('id') userId: string) {
    return { unread: await this.notifications.unreadCount(userId) };
  }

  /** The live stream: `hello` with the unread count, then `notification`, `notification.read`, and `notification.dismissed` as they happen, and `closed` with a reason before the server ends it. */
  @Get('stream')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async live(
    @CurrentUser() user: { id: string; session_id: string | null },
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const unread = await this.notifications.unreadCount(user.id);
    this.stream.open(
      res,
      {
        userId: user.id,
        sessionId: user.session_id ?? null,
        expiresAt: tokenExpiry(req),
      },
      { type: 'hello', unread },
    );
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  readAll(@CurrentUser('id') userId: string, @Body() body: ReadAllDto) {
    return this.notifications.readAll(userId, body.category);
  }

  @Get('settings')
  settings(@CurrentUser('id') userId: string) {
    return this.notifications.settings(userId);
  }

  @Patch('settings')
  updateSettings(
    @CurrentUser('id') userId: string,
    @Body() body: UpdateNotificationSettingsDto,
  ) {
    return this.notifications.updateSettings(userId, body);
  }

  @Get('mutes/:type/:id')
  muted(
    @CurrentUser('id') userId: string,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.notifications.muted(userId, this.muteType(type), id);
  }

  @Put('mutes/:type/:id')
  mute(
    @CurrentUser('id') userId: string,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.notifications.mute(userId, this.muteType(type), id, true);
  }

  @Delete('mutes/:type/:id')
  unmute(
    @CurrentUser('id') userId: string,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.notifications.mute(userId, this.muteType(type), id, false);
  }

  private muteType(type: string): 'chat' | 'project' {
    if (type === 'chat' || type === 'project') return type;
    throw new BadRequestException('Only a chat or a project can be muted.');
  }

  @Post('push/subscriptions')
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  subscribe(
    @CurrentUser('id') userId: string,
    @Body() body: PushSubscriptionDto,
    @Req() req: Request,
  ) {
    return this.notifications.subscribe(
      userId,
      {
        endpoint: body.endpoint,
        p256dh: body.keys?.p256dh,
        auth: body.keys?.auth,
        expiration_time: body.expirationTime ?? null,
      },
      req.headers['user-agent'] ?? null,
    );
  }

  @Delete('push/subscriptions')
  unsubscribePush(
    @CurrentUser('id') userId: string,
    @Body() body: PushEndpointDto,
  ) {
    return this.notifications.unsubscribePush(userId, body.endpoint);
  }

  private claims(token: unknown) {
    const check = readUnsubscribe(
      this.config.get<string>('JWT_SECRET') ?? '',
      token,
    );
    if (!check.ok)
      throw check.reason === 'expired'
        ? new GoneException(
            'This unsubscribe link has expired. Change your mail in notification settings.',
          )
        : new BadRequestException('This unsubscribe link is not valid.');
    return check.claims;
  }

  /** What an unsubscribe link would turn off, for the page that asks before pressing. Public. */
  @Public()
  @Get('unsubscribe')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  describeUnsubscribe(@Query('token') token?: string) {
    const claims = this.claims(token);
    return { category: claims.c, label: CATEGORY_TEXT[claims.c].label };
  }

  /** One press turns that mail off, signed in or not (also the one-click target of the List-Unsubscribe header, which posts here). Public. */
  @Public()
  @Post('unsubscribe')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  unsubscribe(
    @Query('token') queryToken: string | undefined,
    @Body() body: UnsubscribeDto,
  ) {
    return this.notifications.unsubscribe(
      this.claims(body?.token ?? queryToken),
    );
  }

  @Patch(':id')
  markRead(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: MarkReadDto,
  ) {
    return this.notifications.markRead(userId, id, body.read);
  }

  @Delete(':id')
  dismiss(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.notifications.dismiss(userId, id);
  }
}
