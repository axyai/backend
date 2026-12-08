/**
 * `POST /chats/:id/messages/stream`, the chat route the new frontend uses: the server stores the person's message, reads the conversation from the database, streams the answer as server-sent events, and stores the reply itself, so it is the only writer of assistant messages here. Declared in the AI module because it is the assistant's route, though its path sits under chats.
 *
 * The wire format, as TeXeR's editor stream: a `: open` comment, then one event per message as `event: <type>\ndata: <json>\n\n`, where the JSON also carries `type`; a `: keep-alive` comment every 15 seconds. Events: `meta` first (the stored question's id and who answers), `text` deltas, `notice` (the conversation was trimmed to fit), `usage`, then `done` with the stored reply, or `error` with a plain sentence.
 */
import {
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Optional,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { assertChatAccess } from '../common/access/chat-access';
import { AiChatService, type ChatEvent } from './ai-chat.service';
import { StreamMessageDto } from './dto/ai-layer.dto';
import { LiveEvents } from '../yjs/live-events.service';
import { LiveDocsService } from '../yjs/live-docs.service';
import {
  FusionService,
  type FusionEvent,
  type PreparedFusion,
} from './fusion/fusion.service';
import { fusionRelay } from './fusion/fusion-live';

/** How often an idle stream sends a comment, so proxies do not close it. */
export const HEARTBEAT_MS = 15_000;

/** One event on the wire. */
export const sseFrame = (event: ChatEvent | FusionEvent) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

@Controller('chats')
export class AiChatController {
  constructor(
    private readonly chat: AiChatService,
    private readonly prisma: PrismaService,
    /** Everyone else in the chat sees the question and the reply as it is written (yjs/live-events.service.ts). */
    @Optional() private readonly live?: LiveEvents,
    /** Notes edited together, saved before a question that carries them is read. */
    @Optional() private readonly liveDocs?: LiveDocsService,
    /** Several models at once, then one fused answer, when the body asks for it (fusion/fusion.service.ts). */
    @Optional() private readonly fusion?: FusionService,
  ) {}

  /**
   * Who may ask, and with which key, is settled before the stream starts, so a refusal is an ordinary HTTP error with nothing stored: 404 for a chat the caller cannot see, 403 for one they may only read, 402 with `code: "no_key"` when nothing can answer, 409 with `code: "duplicate"` for a retried message, and 429 with `code: "rate_limited"` past the per-person limits. Closing the request aborts the call at the provider: Stop in the browser stops the model, not only the display.
   */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post(':id/messages/stream')
  async stream(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Body() body: StreamMessageDto,
    @Req() req: Request,
    @Res() res: Response,
    /** The asker's own live connection (`?live=<connection id>`), which reads the reply from this stream and is left out of the chat's copy of it. */
    @Query('live') liveConnection?: string,
  ): Promise<void> {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    if (this.liveDocs && body.panels?.length)
      await Promise.all(
        body.panels.map((panel) => this.liveDocs!.saveNow(panel.panel_id)),
      );
    const fusing = body.fusion !== undefined;
    if (fusing && !this.fusion)
      throw new ServiceUnavailableException(
        'Fusion is not available on this server.',
      );
    const prepared = fusing
      ? await this.fusion!.prepare(userId, chatId, body)
      : await this.chat.prepare(userId, chatId, body);
    const except =
      typeof liveConnection === 'string' &&
      /^[0-9a-f-]{36}$/i.test(liveConnection)
        ? liveConnection
        : null;
    const relay = await this.live?.replyRelay({
      chatId,
      userId,
      except,
      clientMessageId: body.client_message_id ?? null,
    });
    const fusionLive =
      fusing && this.live ? fusionRelay(this.live, chatId, except) : null;

    const abort = new AbortController();
    const stop = () => abort.abort();
    // The response closing before the answer ends means the reader stopped it or went away.
    res.on('close', () => {
      if (!res.writableFinished) stop();
    });
    req.on('aborted', stop);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(': open\n\n');
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n');
    }, HEARTBEAT_MS);
    const send = (event: ChatEvent | FusionEvent) => {
      relay?.event(event);
      fusionLive?.event(event);
      if (abort.signal.aborted || res.writableEnded) return;
      res.write(sseFrame(event));
    };
    try {
      if (fusing)
        await this.fusion!.run(prepared as PreparedFusion, send, abort.signal);
      else await this.chat.run(prepared, send, abort.signal);
    } finally {
      fusionLive?.end();
      void relay?.end();
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
  }
}
