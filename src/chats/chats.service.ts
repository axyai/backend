import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CreateChatDto } from './dto/create-chat.dto';
import { UpdateChatDto } from './dto/update-chat.dto';
import { PrismaService } from '../prisma/prisma.service';
import { SOURCES_INCLUDE } from '../ai/sources';
import { PANEL_REFERENCES_INCLUDE } from '../ai/panel-context';
import { WorkspaceQuotaService } from '../modules/collaboration/workspace-quota.service';
import { assertChatAccess, CHAT_NOT_FOUND } from '../common/access/chat-access';
import { assertProjectAccess } from '../common/access/project-access';
import { LIVE_CHAT, LIVE_MESSAGE, LIVE_PANEL, LIVE_PDF, LIVE_RECORDING } from '../common/access/trash';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';
import { LiveEvents } from '../yjs/live-events.service';
import { AiUsageService } from '../ai/ai-usage.service';

const openrouter = createOpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: process.env.OPENROUTER_API_KEY || '',
});

const TITLE_MODEL = 'openai/gpt-4o-mini';

/** How many of each thing a chat holds, for a list row's glyphs: arXiv papers, other PDFs, notes, graphs, boards, code panels, and recordings. Kinds a chat has none of are left out. */
export type ChatArtifacts = Partial<Record<'arxiv' | 'pdf' | 'note' | 'graph' | 'whiteboard' | 'code' | 'recording', number>>;
function artifactsOf(pdfs: { arxiv_id: string | null }[], panels: { type: string }[], recordings: { id: string }[]): ChatArtifacts {
  const out: ChatArtifacts = {};
  const add = (kind: keyof ChatArtifacts) => (out[kind] = (out[kind] ?? 0) + 1);
  for (const pdf of pdfs) add(pdf.arxiv_id ? 'arxiv' : 'pdf');
  for (const panel of panels) if (panel.type === 'note' || panel.type === 'graph' || panel.type === 'whiteboard' || panel.type === 'code') add(panel.type);
  for (let index = 0; index < recordings.length; index++) add('recording');
  return out;
}

const PERSON = {
  select: {
    id: true,
    username: true,
    full_name: true,
    avatar_url: true,
  },
} as const;

@Injectable()
export class ChatsService {
  private readonly logger = new Logger(ChatsService.name);

  constructor(
    private prisma: PrismaService,
    private readonly quotaService: WorkspaceQuotaService,
    /** Tells everyone in the chat about a rename, a move, or a deletion (yjs/live-events.service.ts). */
    @Optional() private readonly live?: LiveEvents,
  ) {}

  /** Creates a chat owned by `userId`. Putting it in a project needs the right to change that project. */
  async create(userId: string, dto: CreateChatDto) {
    if (dto.project_id) {
      await assertProjectAccess(this.prisma, userId, dto.project_id, 'write');
    }

    // trash: a new chat is in use.
    const chat = await this.prisma.chat.create({
      data: {
        title: dto.title,
        project_id: dto.project_id,
        created_by: userId,
        model_id: dto.model_id || 'gpt-4',
        model_version: dto.model_version || '1.0',
        last_active_at: new Date(),
      },
      include: { creator: PERSON },
    });

    await this.prisma.chatParticipant.create({
      data: { chat_id: chat.id, user_id: userId },
    });

    return chat;
  }

  /** Only chats the person takes part in and that are in use (not in the trash, nor in a trashed project), each with `starred` (the person's own star); by default leaves out the ones they archived for themselves. */
  async findAll(userId: string, includeArchived = false) {
    const rows = await this.prisma.chat.findMany({
      where: {
        ...LIVE_CHAT,
        participants: {
          some: {
            user_id: userId,
            ...(includeArchived ? {} : { is_archived: false }),
          },
        },
      },
      include: {
        creator: PERSON,
        participants: {
          where: { user_id: userId },
          select: { is_archived: true },
        },
        stars: { where: { user_id: userId }, select: { id: true } },
        _count: { select: { messages: { where: LIVE_MESSAGE } } },
        // What the chat holds, for the glyphs a list row shows (`artifacts` below): its papers (arXiv or another PDF), its panels by kind, and its recordings.
        pdfs: { where: LIVE_PDF, select: { arxiv_id: true } },
        panels: { where: LIVE_PANEL, select: { type: true } },
        recordings: { where: LIVE_RECORDING, select: { id: true } },
      },
      orderBy: { last_active_at: 'desc' },
    });
    const healed = await this.healCutTitles(rows);
    return healed.map(({ stars, pdfs, panels, recordings, ...chat }) => ({
      ...chat,
      starred: stars.length > 0,
      artifacts: artifactsOf(pdfs, panels, recordings),
    }));
  }

  /** A title stored cut short with an ellipsis (an older client's cut near 48 letters with "…", or the old fallback's 50 letters with "...") is replaced, once and for good, by the chat's first question whole (its first 200 letters, ending on a word): the lists clip a title to their own width, so a cut is never kept. Only a title that, without its dots, is the start of the chat's own first question changes; a title someone wrote or a model gave is left alone. */
  private async healCutTitles<T extends { id: string; title: string }>(rows: T[]): Promise<T[]> {
    const ELLIPSIS = /\s*(\.\.\.|…)$/;
    const cut = rows.filter((row) => ELLIPSIS.test(row.title));
    if (!cut.length) return rows;
    const firsts = await this.prisma.message.findMany({
      where: { chat_id: { in: cut.map((row) => row.id) }, role: 'user' },
      orderBy: { created_at: 'asc' },
      distinct: ['chat_id'],
      select: { chat_id: true, content: true },
    });
    const whole = (text: string) => text.replace(/\s+/g, ' ').trim();
    const named = new Map<string, string>();
    for (const first of firsts) {
      const row = cut.find((entry) => entry.id === first.chat_id);
      if (!row) continue;
      const stem = whole(row.title.replace(ELLIPSIS, ''));
      // The client names a chat from the words after any slash-command lines; the fallback from the message as written.
      const lines = [whole(first.content), whole(first.content.split('\n').filter((line) => !/^\/\S+/.test(line.trim())).join(' '))];
      const line = lines.find((candidate) => stem && candidate.length > stem.length && candidate.startsWith(stem));
      if (!line) continue;
      named.set(row.id, line.length > 200 ? line.slice(0, 200).replace(/\s+\S*$/, '') : line);
    }
    if (!named.size) return rows;
    await Promise.all([...named].map(([id, title]) => this.prisma.chat.updateMany({ where: { id }, data: { title } })));
    return rows.map((row) => (named.has(row.id) ? { ...row, title: named.get(row.id)! } : row));
  }

  /** Callers check access first (assertChatAccess answers 404 for a trashed chat). `starred` is the reader's own star. */
  async findOne(id: string, userId?: string) {
    // trash: read after assertChatAccess, which refuses a trashed chat.
    const chat = await this.prisma.chat.findUnique({
      where: { id },
      include: {
        creator: PERSON,
        messages: {
          where: LIVE_MESSAGE,
          include: { user: PERSON },
          orderBy: { created_at: 'asc' },
        },
      },
    });

    if (!chat) {
      throw new NotFoundException(CHAT_NOT_FOUND);
    }

    const [named] = await this.healCutTitles([chat]);
    chat.title = named.title;
    const quota = await this.quotaService.getChatQuotaSnapshot(id);
    const starred = userId
      ? (await this.prisma.star.count({
          where: { user_id: userId, chat_id: id },
        })) > 0
      : false;
    return { ...chat, quota, starred };
  }

  /** Everyone who can read the chat, the people a message here can name with @username (the same set notifications/notification-triggers.service.ts tells of a message): its owner, its participants, and for a project's chat the project's owner and active members. Each once, by name. */
  async people(chatId: string) {
    const chat = await this.prisma.chat.findFirst({
      where: { id: chatId, ...LIVE_CHAT },
      select: {
        creator: PERSON,
        participants: { select: { user: PERSON } },
        project: {
          select: {
            creator: PERSON,
            members: { where: { status: 'active' }, select: { user: PERSON } },
          },
        },
      },
    });
    if (!chat) throw new NotFoundException(CHAT_NOT_FOUND);
    const seen = new Map<string, NonNullable<typeof chat.creator>>();
    for (const person of [
      chat.creator,
      ...chat.participants.map((p) => p.user),
      chat.project?.creator,
      ...(chat.project?.members.map((m) => m.user) ?? []),
    ])
      if (person && !seen.has(person.id)) seen.set(person.id, person);
    return [...seen.values()].sort((a, b) =>
      (a.full_name || a.username).localeCompare(b.full_name || b.username),
    );
  }

  async getQuotaSnapshot(chatId: string) {
    return this.quotaService.getChatQuotaSnapshot(chatId);
  }

  /** Renames or moves a chat. Anyone who may write in it renames it. Moving it into, out of, or between projects is for its owner alone, who also needs the right to change every project involved: a chat goes to the trash and is deleted for good with the project it is in, and its project decides who reads it, so a move by anyone else would hand both to them. */
  async update(id: string, userId: string, dto: UpdateChatDto) {
    const access = await assertChatAccess(this.prisma, userId, id, 'write');

    const moving =
      dto.project_id !== undefined && dto.project_id !== access.projectId;
    if (moving) {
      if (access.projectId) {
        await assertProjectAccess(
          this.prisma,
          userId,
          access.projectId,
          'write',
        );
      }
      if (dto.project_id) {
        await assertProjectAccess(this.prisma, userId, dto.project_id, 'write');
      }
      if (!access.isOwner)
        throw new ForbiddenException(
          "Only the chat's owner can move it to another project or out of its project.",
        );
    }

    // trash: written after assertChatAccess above, which refuses a trashed chat.
    const chat = await this.prisma.chat.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.model_id !== undefined ? { model_id: dto.model_id } : {}),
        ...(dto.model_version !== undefined
          ? { model_version: dto.model_version }
          : {}),
        ...(moving ? { project_id: dto.project_id ?? null } : {}),
        updated_at: new Date(),
      },
    });
    this.live?.chatUpdated(chat);
    // A move changes who may read the chat through its project.
    if (moving) this.live?.recheck({ chatId: id });
    return chat;
  }

  async archiveForUser(chatId: string, userId: string) {
    return this.setArchivedForUser(chatId, userId, true);
  }

  async unarchiveForUser(chatId: string, userId: string) {
    return this.setArchivedForUser(chatId, userId, false);
  }

  private async setArchivedForUser(
    chatId: string,
    userId: string,
    archived: boolean,
  ) {
    const participant = await this.prisma.chatParticipant.findFirst({
      where: { chat_id: chatId, user_id: userId },
    });

    if (!participant) {
      throw new NotFoundException(CHAT_NOT_FOUND);
    }

    return this.prisma.chatParticipant.update({
      where: { id: participant.id },
      data: { is_archived: archived },
    });
  }

  async getChatMessages(chatId: string) {
    return this.prisma.message.findMany({
      where: { chat_id: chatId, ...LIVE_MESSAGE },
      // Each message with the sources a reply cited and the passages a question quoted (src/ai/sources.ts).
      include: {
        user: PERSON,
        sources: SOURCES_INCLUDE,
        panel_references: PANEL_REFERENCES_INCLUDE,
      },
      orderBy: { created_at: 'asc' },
    });
  }

  private async setTitle(chatId: string, title: string) {
    // trash: only reached from generateTitle, after the route's access check.
    const chat = await this.prisma.chat.update({
      where: { id: chatId },
      data: { title, updated_at: new Date() },
    });
    this.live?.chatUpdated(chat);
    return chat;
  }

  /** Writes a title with the platform's OpenRouter model; replaced in tests so nothing calls a provider. */
  titleWriter = async (prompt: string) => {
    const { text, usage } = await generateText({
      // Use .chat() to force Chat Completions API (OpenRouter doesn't support Responses API)
      model: openrouter.chat(TITLE_MODEL),
      prompt,
      temperature: 0.3,
    });
    return {
      text,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
    };
  };

  /** Whether the root administrator's switch lets the platform's keys answer (ai/platform-ai.service.ts; no row means off). */
  private async platformOn(): Promise<boolean> {
    const row = await this.prisma.platformSetting.findUnique({
      where: { key: 'platform_ai' },
    });
    return (row?.value as { enabled?: unknown } | null)?.enabled === true;
  }

  /** Names a chat from its first question. A model writes the name only when the platform's key is set and the administrator's switch is on, and the call is recorded in `ai_usage` for the person who asked, on the platform's key; otherwise the question's first words are the name. */
  async generateTitle(chatId: string, userId?: string) {
    // trash: read after the route's assertChatAccess, which refuses a trashed chat.
    const chat = await this.prisma.chat.findUnique({
      where: { id: chatId },
      include: {
        messages: {
          where: { role: 'user', ...LIVE_MESSAGE },
          orderBy: { created_at: 'asc' },
          take: 1,
        },
      },
    });

    if (!chat) {
      throw new NotFoundException(CHAT_NOT_FOUND);
    }

    if (
      !chat.messages.length ||
      (chat.title && !chat.title.startsWith('New Chat'))
    ) {
      return chat;
    }

    const firstMessage = chat.messages[0].content;

    if (!process.env.OPENROUTER_API_KEY || !(await this.platformOn())) {
      // Without the title model, the first message's first line is the title, whole: the lists clip it to their own width (an ellipsis drawn by the interface), so a cut and three dots are never stored.
      const line = firstMessage.replace(/\s+/g, ' ').trim();
      const fallbackTitle =
        line.length > 200 ? line.slice(0, 200).replace(/\s+\S*$/, '') : line;
      return this.setTitle(chatId, fallbackTitle || 'Untitled');
    }

    const started = Date.now();
    const recordUse = (
      ok: boolean,
      tokens = { inputTokens: 0, outputTokens: 0 },
    ) =>
      userId
        ? new AiUsageService(this.prisma).record({
            userId,
            provider: 'openrouter',
            model: TITLE_MODEL,
            ok,
            durationMs: Date.now() - started,
            keySource: 'platform',
            ...tokens,
          })
        : Promise.resolve();
    try {
      const { text, ...tokens } = await this.titleWriter(
        `Create a concise 8-word maximum summary title for this message. Be brief and natural. Message: "${firstMessage.slice(0, 300)}". Only respond with the title.`,
      );
      await recordUse(true, tokens);
      const title = text.trim().replace(/^["']|["']$/g, '') || 'Untitled';
      return this.setTitle(chatId, title.slice(0, 200));
    } catch (error) {
      await recordUse(false);
      this.logger.error(
        `Title generation failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return this.setTitle(chatId, 'Untitled');
    }
  }
}
