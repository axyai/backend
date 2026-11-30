/**
 * What the HTTP side tells the live connection (yjs.gateway.ts): something changed in a chat, someone's access may have changed, a session ended, a chat was deleted. Routes call these after their write succeeded; each call goes to this copy's connections and, through the bus, to every other copy's. None of them throws or waits on the network, so a route never fails or slows because the live layer did; without a gateway bound (a test, a script) they do nothing.
 */
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SOURCES_INCLUDE } from '../ai/sources';
import { PANEL_REFERENCES_INCLUDE } from '../ai/panel-context';
import type { BusHeader } from './live-bus';
import { errorKind } from './yjs-persistence.service';
import { REPLY_TEXT_EVERY_MS } from './live-limits';

const AUTHOR = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

/** The message row every list route returns (messages.service.ts), so a page maps a live message exactly as a listed one. */
export const MESSAGE_ROW_INCLUDE = {
  user: AUTHOR,
  sources: SOURCES_INCLUDE,
  panel_references: PANEL_REFERENCES_INCLUDE,
} as const;

export type PanelChange =
  'created' | 'renamed' | 'deleted' | 'saved' | 'restored';
/** `ready` and `read-failed` are the server finishing reading a paper's text, with its `text_status` (and `total_pages` and `text_notice`, or `text_error`); `progress` is a scan being read a few pages at a time (`optical_done` of `optical_total`). */
export type PaperChange =
  'added' | 'renamed' | 'deleted' | 'ready' | 'read-failed' | 'progress';

/** `progress` is one more piece of a recording transcribed (`pieces_done`, `pieces_total`), `ready` and `failed` its transcript finishing (with `error` when it failed), `stills` the stills of a video being taken, and `seekable` its file written again with a seek index, so a player holding the old file reads it again. */
export type RecordingChange =
  | 'added'
  | 'renamed'
  | 'deleted'
  | 'progress'
  | 'ready'
  | 'failed'
  | 'stills'
  | 'seekable';

/** Hands a streamed reply's events to the chat; `end` runs when the stream closes. */
export interface ReplyRelay {
  event(event: { type: string } & Record<string, unknown>): void;
  end(): Promise<void>;
}

/** Who did something, as the page names them. */
export interface Actor {
  user_id: string;
  name: string;
}

@Injectable()
export class LiveEvents {
  private readonly logger = new Logger(LiveEvents.name);
  private sink: ((header: BusHeader) => void) | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** The gateway binds itself here once. */
  bind(sink: (header: BusHeader) => void) {
    this.sink = sink;
  }

  private send(header: BusHeader) {
    try {
      this.sink?.(header);
    } catch (error) {
      this.logger.warn(`A live event was not delivered: ${errorKind(error)}`);
    }
  }

  /** An event for everyone connected to the chat. */
  chat(chatId: string, event: { type: string } & Record<string, unknown>) {
    this.send({ kind: 'chat', chat_id: chatId, event });
  }

  /** Reads a stored message as the list routes return it and sends it to the chat. */
  message(
    chatId: string,
    messageId: string,
    type: 'message.created' | 'message.updated' | 'reply.finished',
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    if (!this.sink) return Promise.resolve();
    return this.prisma.message
      .findUnique({ where: { id: messageId }, include: MESSAGE_ROW_INCLUDE })
      .then((row) => {
        // A message deleted between its write and this read is not sent: the page was already told it is gone.
        if (row && row.chat_id === chatId && !row.deleted_at)
          this.chat(chatId, { type, message: row, ...extra });
      })
      .catch((error: unknown) =>
        this.logger.warn(`A live message was not sent: ${errorKind(error)}`),
      );
  }

  messageDeleted(chatId: string, messageId: string) {
    this.chat(chatId, { type: 'message.deleted', message_id: messageId });
  }

  chatUpdated(chat: {
    id: string;
    title: string;
    project_id: string | null;
    updated_at: Date;
  }) {
    this.chat(chat.id, {
      type: 'chat.updated',
      chat: {
        id: chat.id,
        title: chat.title,
        project_id: chat.project_id,
        updated_at: chat.updated_at,
      },
    });
  }

  panel(
    chatId: string,
    panelId: string,
    change: PanelChange,
    by: string | null,
    extra: Record<string, unknown> = {},
  ) {
    this.chat(chatId, {
      type: 'panel.changed',
      panel_id: panelId,
      change,
      by,
      ...extra,
    });
  }

  paper(
    chatId: string,
    pdfId: string,
    change: PaperChange,
    by: string | null,
    extra: Record<string, unknown> = {},
  ) {
    this.chat(chatId, {
      type: 'paper.changed',
      pdf_id: pdfId,
      change,
      by,
      ...extra,
    });
  }

  recording(
    chatId: string,
    recordingId: string,
    change: RecordingChange,
    by: string | null,
    extra: Record<string, unknown> = {},
  ) {
    this.chat(chatId, {
      type: 'recording.changed',
      recording_id: recordingId,
      change,
      by,
      ...extra,
    });
  }

  /** Someone's access may have changed: the connections named are checked again at once, and those no longer allowed are closed. */
  recheck(scope: {
    chatId?: string;
    projectId?: string;
    userId?: string;
    sessionId?: string;
  }) {
    this.send({
      kind: 'recheck',
      ...(scope.chatId ? { chat_id: scope.chatId } : {}),
      ...(scope.projectId ? { project_id: scope.projectId } : {}),
      ...(scope.userId ? { user_id: scope.userId } : {}),
      ...(scope.sessionId ? { session_id: scope.sessionId } : {}),
    });
  }

  /** The reply someone asked for, told to everyone else in the chat as it is written (`except` is the asker's own connection, which reads it from its stream): `reply.started`, `reply.sources`, `reply.text` with the offset each piece starts at, every REPLY_TEXT_EVERY_MS, then `reply.finished` with the stored reply. The question itself goes out as `message.created` first. */
  async replyRelay(input: {
    chatId: string;
    userId: string;
    except: string | null;
    clientMessageId: string | null;
  }): Promise<ReplyRelay | null> {
    if (!this.sink) return null;
    const person = await this.prisma.user
      .findUnique({
        where: { id: input.userId },
        select: { full_name: true, username: true },
      })
      .catch(() => null);
    const askedBy: Actor = {
      user_id: input.userId,
      name: person?.full_name || person?.username || 'Someone',
    };
    const except = input.except ?? undefined;
    const started = new Date();
    let question: string | null = null;
    let parent: string | null = null;
    let text = '';
    let sent = 0;
    let timer: NodeJS.Timeout | null = null;
    let finished = false;
    // Everything the relay sends goes out in order: the question's row is read from the database first, and nothing about its reply may overtake it.
    let queue: Promise<void> = Promise.resolve();
    const later = (send: () => void | Promise<void>) => {
      queue = queue.then(send, send);
    };
    const flushText = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!question || sent >= text.length) return;
      const event = {
        type: 'reply.text',
        user_message_id: question,
        offset: sent,
        delta: text.slice(sent),
        except,
      };
      later(() => this.chat(input.chatId, event));
      sent = text.length;
    };
    const finish = (
      row: { id: string } | null,
      outcome: string,
      error?: string,
    ) => {
      finished = true;
      flushText();
      const asked = question;
      if (row)
        later(() =>
          this.message(input.chatId, row.id, 'reply.finished', {
            user_message_id: asked,
            outcome,
            ...(error ? { error } : {}),
            except,
          }),
        );
      else
        later(() =>
          this.chat(input.chatId, {
            type: 'reply.finished',
            user_message_id: asked,
            message: null,
            outcome,
            ...(error ? { error } : {}),
            except,
          }),
        );
    };
    return {
      event: (event) => {
        if (finished) return;
        switch (event.type) {
          case 'meta':
            question = String(event.user_message_id);
            parent = (event.parent_message_id as string | null) ?? question;
            {
              const asked = question;
              if (!event.regenerate_of)
                later(() =>
                  this.message(input.chatId, asked, 'message.created', {
                    client_message_id: input.clientMessageId,
                    except,
                  }),
                );
              later(() =>
                this.chat(input.chatId, {
                  type: 'reply.started',
                  user_message_id: asked,
                  regenerate_of: event.regenerate_of ?? null,
                  asked_by: askedBy,
                  model_name: event.model_name ?? null,
                  except,
                }),
              );
            }
            return;
          case 'sources':
            if (question) {
              const sources = {
                type: 'reply.sources',
                user_message_id: question,
                sources: event.sources,
                except,
              };
              later(() => this.chat(input.chatId, sources));
            }
            return;
          case 'text':
            text += typeof event.delta === 'string' ? event.delta : '';
            timer ??= setTimeout(flushText, REPLY_TEXT_EVERY_MS);
            return;
          case 'done':
            return finish(
              event.assistant_message as { id: string },
              'complete',
            );
          case 'error':
            return finish(
              (event.assistant_message as { id: string } | null) ?? null,
              'failed',
              typeof event.message === 'string' ? event.message : '',
            );
          default:
            return;
        }
      },
      end: async () => {
        if (finished || !question) return;
        // Stopped: the run stored what arrived (with status "stopped") and sent nothing more, so the stored reply is looked up.
        const stopped = await this.prisma.message
          .findFirst({
            where: {
              chat_id: input.chatId,
              role: 'assistant',
              parent_message_id: parent,
              created_at: { gte: started },
            },
            orderBy: { created_at: 'desc' },
            select: { id: true },
          })
          .catch(() => null);
        finish(stopped, 'stopped');
      },
    };
  }

  /** The chat is gone: its people are told, then their connections close. */
  chatDeleted(chatId: string) {
    this.send({ kind: 'chat-deleted', chat_id: chatId });
  }
}
