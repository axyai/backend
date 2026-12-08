/**
 * A person's flashcards: saved from a chat (the `cards` answer artifact) or written by hand, reviewed one at a time, and scheduled by FSRS-6 (fsrs.ts). A card is its owner's alone; every read and write is narrowed to the signed-in person, and someone else's card answers 404, as a missing one does. A new card is due at once; each review moves it to when it should next be recalled with 90% likelihood, and is kept as a row of its own.
 */
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  newSchedule,
  outcomes,
  rate,
  waitLabel,
  type Phase,
  type Rating,
  type Schedule,
} from './fsrs';
import type { CardSidesDto } from './dto/cards.dto';

/** The most cards one person keeps. */
export const MAX_CARDS = 5_000;
/** The most due cards one review round reads. */
const ROUND = 50;

const CARD_NOT_FOUND = 'That card does not exist.';

type CardRow = {
  id: string;
  front: string;
  back: string;
  chat_id: string | null;
  created_at: Date;
  updated_at: Date;
  phase: string;
  step: number;
  stability: number;
  difficulty: number;
  due: Date;
  last_review: Date | null;
  reps: number;
  lapses: number;
};

/** A card as the routes send it. */
export type CardView = {
  id: string;
  front: string;
  back: string;
  chat_id: string | null;
  created_at: string;
  due: string;
  phase: Phase;
  reps: number;
  lapses: number;
};

/** A due card in a review round, with when each rating would bring it back ("10 min", "3 d"). */
export type ReviewCard = CardView & { next: Record<Rating, string> };

const scheduleOf = (row: CardRow): Schedule => ({
  phase: row.phase as Phase,
  step: row.step,
  stability: row.stability,
  difficulty: row.difficulty,
  due: row.due.toISOString(),
  lastReview: row.last_review?.toISOString() ?? null,
  reps: row.reps,
  lapses: row.lapses,
});

const columnsOf = (schedule: Schedule) => ({
  phase: schedule.phase,
  step: schedule.step,
  stability: schedule.stability,
  difficulty: schedule.difficulty,
  due: new Date(schedule.due),
  last_review: schedule.lastReview ? new Date(schedule.lastReview) : null,
  reps: schedule.reps,
  lapses: schedule.lapses,
});

export const viewOf = (row: CardRow): CardView => ({
  id: row.id,
  front: row.front,
  back: row.back,
  chat_id: row.chat_id,
  created_at: row.created_at.toISOString(),
  due: row.due.toISOString(),
  phase: row.phase as Phase,
  reps: row.reps,
  lapses: row.lapses,
});

@Injectable()
export class CardsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Replaced in tests. */
  now = () => new Date();

  /** Every card of the person's, newest first, and how many are due now. */
  async list(userId: string): Promise<{ cards: CardView[]; due: number }> {
    const now = this.now();
    const [rows, due] = await Promise.all([
      this.prisma.flashcard.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        take: MAX_CARDS,
      }),
      this.prisma.flashcard.count({
        where: { user_id: userId, due: { lte: now } },
      }),
    ]);
    return { cards: rows.map(viewOf), due };
  }

  /** How many cards are due now, and when the next one after now is, for the sidebar's count and the daily reminder. */
  async dueCount(
    userId: string,
  ): Promise<{ due: number; next_due: string | null }> {
    const now = this.now();
    const [due, next] = await Promise.all([
      this.prisma.flashcard.count({
        where: { user_id: userId, due: { lte: now } },
      }),
      this.prisma.flashcard.findFirst({
        where: { user_id: userId, due: { gt: now } },
        orderBy: { due: 'asc' },
        select: { due: true },
      }),
    ]);
    return { due, next_due: next?.due.toISOString() ?? null };
  }

  /** The cards due now, longest overdue first, each with what each rating would do; and how many are due in all. */
  async round(
    userId: string,
  ): Promise<{ cards: ReviewCard[]; due: number; total: number }> {
    const now = this.now();
    const [rows, due, total] = await Promise.all([
      this.prisma.flashcard.findMany({
        where: { user_id: userId, due: { lte: now } },
        orderBy: { due: 'asc' },
        take: ROUND,
      }),
      this.prisma.flashcard.count({
        where: { user_id: userId, due: { lte: now } },
      }),
      this.prisma.flashcard.count({ where: { user_id: userId } }),
    ]);
    return {
      cards: rows.map((row) => {
        const after = outcomes(scheduleOf(row), now);
        return {
          ...viewOf(row),
          next: {
            1: waitLabel(now, after[1].due),
            2: waitLabel(now, after[2].due),
            3: waitLabel(now, after[3].due),
            4: waitLabel(now, after[4].due),
          },
        };
      }),
      due,
      total,
    };
  }

  /** Saves cards, due at once. A chat is kept as the cards' source only when the person takes part in it. */
  async save(
    userId: string,
    cards: CardSidesDto[],
    chatId?: string,
  ): Promise<{ cards: CardView[] }> {
    const held = await this.prisma.flashcard.count({
      where: { user_id: userId },
    });
    if (held + cards.length > MAX_CARDS)
      throw new BadRequestException(
        `You can keep up to ${MAX_CARDS.toLocaleString('en-US')} cards. Delete some to save more.`,
      );
    const inChat = chatId
      ? await this.prisma.chatParticipant.findUnique({
          where: { chat_id_user_id: { chat_id: chatId, user_id: userId } },
          select: { id: true },
        })
      : null;
    const fresh = columnsOf(newSchedule(this.now()));
    const rows = await this.prisma.$transaction(
      cards.map((card) =>
        this.prisma.flashcard.create({
          data: {
            user_id: userId,
            front: card.front.trim(),
            back: card.back.trim(),
            chat_id: inChat ? chatId! : null,
            ...fresh,
          },
        }),
      ),
    );
    return { cards: rows.map(viewOf) };
  }

  async edit(
    userId: string,
    id: string,
    patch: { front?: string; back?: string },
  ): Promise<CardView> {
    await this.own(userId, id);
    const row = await this.prisma.flashcard.update({
      where: { id },
      data: {
        ...(patch.front !== undefined ? { front: patch.front.trim() } : {}),
        ...(patch.back !== undefined ? { back: patch.back.trim() } : {}),
      },
    });
    return viewOf(row);
  }

  async remove(userId: string, id: string): Promise<{ deleted: true }> {
    await this.own(userId, id);
    await this.prisma.flashcard.delete({ where: { id } });
    return { deleted: true };
  }

  /** Records a review and moves the card to when it is next due. */
  async review(userId: string, id: string, rating: Rating): Promise<CardView> {
    const row = await this.own(userId, id);
    const now = this.now();
    const next = rate(scheduleOf(row), rating, now);
    const [updated] = await this.prisma.$transaction([
      this.prisma.flashcard.update({ where: { id }, data: columnsOf(next) }),
      this.prisma.flashcardReview.create({
        data: { card_id: id, user_id: userId, rating, reviewed_at: now },
      }),
    ]);
    return viewOf(updated);
  }

  /** The person's own card, or 404 for a missing one and for anyone else's. */
  private async own(userId: string, id: string): Promise<CardRow> {
    const row = await this.prisma.flashcard.findFirst({
      where: { id, user_id: userId },
    });
    if (!row) throw new NotFoundException(CARD_NOT_FOUND);
    return row;
  }
}
