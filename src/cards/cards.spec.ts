import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CardsService, MAX_CARDS } from './cards.service';
import { pipeErrors } from '../common/access/fake-prisma.testing-spec';
import { ReviewCardDto, SaveCardsDto } from './dto/cards.dto';
import type { PrismaService } from '../prisma/prisma.service';

/* Cards in memory, with the few Prisma calls the service makes. */
function store() {
  const now = new Date('2026-11-29T12:00:00Z');
  type Row = Record<string, unknown> & { id: string; user_id: string };
  const rows: Row[] = [];
  const reviews: Row[] = [];
  const participants = new Set(['me:chat-1']);
  let next = 0;
  const match = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object' && 'lte' in value)
        return (row[key] as Date) <= (value as { lte: Date }).lte;
      if (value && typeof value === 'object' && 'gt' in value)
        return (row[key] as Date) > (value as { gt: Date }).gt;
      return row[key] === value;
    });
  const prisma = {
    flashcard: {
      count: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(rows.filter((row) => match(row, where)).length),
      ),
      findMany: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(rows.filter((row) => match(row, where))),
      ),
      findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          rows
            .filter((row) => match(row, where))
            .sort((a, b) => +(a.due as Date) - +(b.due as Date))[0] ?? null,
        ),
      ),
      create: jest.fn(({ data }: { data: Row }) => {
        const row = {
          ...data,
          id: `card-${++next}`,
          created_at: now,
          updated_at: now,
        };
        rows.push(row);
        return Promise.resolve(row);
      }),
      update: jest.fn(
        ({ where, data }: { where: { id: string }; data: Row }) => {
          const row = rows.find((r) => r.id === where.id)!;
          Object.assign(row, data);
          return Promise.resolve(row);
        },
      ),
      delete: jest.fn(({ where }: { where: { id: string } }) => {
        rows.splice(
          rows.findIndex((r) => r.id === where.id),
          1,
        );
        return Promise.resolve({});
      }),
    },
    flashcardReview: {
      create: jest.fn(({ data }: { data: Row }) => {
        reviews.push(data);
        return Promise.resolve(data);
      }),
    },
    chatParticipant: {
      findUnique: jest.fn(
        ({
          where,
        }: {
          where: { chat_id_user_id: { chat_id: string; user_id: string } };
        }) =>
          Promise.resolve(
            participants.has(
              `${where.chat_id_user_id.user_id}:${where.chat_id_user_id.chat_id}`,
            )
              ? { id: 'p' }
              : null,
          ),
      ),
    },
    $transaction: jest.fn((calls: Promise<unknown>[]) => Promise.all(calls)),
  };
  const cards = new CardsService(prisma as unknown as PrismaService);
  cards.now = () => now;
  return { cards, rows, reviews, now };
}

describe('flashcards', () => {
  it('saves cards due at once, keeping the chat only when the person is in it', async () => {
    const t = store();
    const saved = await t.cards.save(
      'me',
      [{ front: ' Front ', back: 'Back' }],
      'chat-1',
    );
    expect(saved.cards[0]).toMatchObject({
      front: 'Front',
      chat_id: 'chat-1',
      phase: 'new',
      due: t.now.toISOString(),
    });
    const elsewhere = await t.cards.save(
      'me',
      [{ front: 'A', back: 'B' }],
      'chat-2',
    );
    expect(elsewhere.cards[0].chat_id).toBeNull();
    expect((await t.cards.list('me')).due).toBe(2);
  });

  it('offers each due card with when each rating brings it back, and moves it on a review', async () => {
    const t = store();
    await t.cards.save('me', [{ front: 'Q', back: 'A' }]);
    const round = await t.cards.round('me');
    expect(round).toMatchObject({ due: 1, total: 1 });
    expect(round.cards[0].next).toEqual({
      1: '1 min',
      2: '6 min',
      3: '10 min',
      4: '8 d',
    });
    const after = await t.cards.review('me', round.cards[0].id, 3);
    expect(after).toMatchObject({ phase: 'learning', reps: 1 });
    expect(new Date(after.due).getTime() - t.now.getTime()).toBe(600_000);
    expect(t.reviews).toEqual([
      expect.objectContaining({ card_id: round.cards[0].id, rating: 3 }),
    ]);
    expect((await t.cards.round('me')).due).toBe(0);
    expect(await t.cards.dueCount('me')).toEqual({
      due: 0,
      next_due: after.due,
    });
  });

  it("answers 404 for someone else's card, as for a missing one", async () => {
    const t = store();
    const { cards } = await t.cards.save('me', [{ front: 'Q', back: 'A' }]);
    await expect(t.cards.review('you', cards[0].id, 3)).rejects.toThrow(
      NotFoundException,
    );
    await expect(t.cards.remove('you', cards[0].id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      t.cards.edit('you', cards[0].id, { front: 'x' }),
    ).rejects.toThrow(NotFoundException);
    expect((await t.cards.list('you')).cards).toEqual([]);
    expect(await t.cards.remove('me', cards[0].id)).toEqual({ deleted: true });
  });

  it('refuses past the limit, in plain words', async () => {
    const t = store();
    for (let i = 0; i < MAX_CARDS; i += 1)
      t.rows.push({ id: `old-${i}`, user_id: 'me' });
    await expect(
      t.cards.save('me', [{ front: 'Q', back: 'A' }]),
    ).rejects.toThrow(BadRequestException);
  });

  it('checks the bodies in plain words', async () => {
    expect(await pipeErrors(SaveCardsDto, { cards: [] })).toContain(
      'Send at least one card.',
    );
    expect(
      await pipeErrors(SaveCardsDto, { cards: [{ front: '', back: 'b' }] }),
    ).toContain(
      'Each card needs a front and a back, each between 1 and 4,000 characters.',
    );
    expect(await pipeErrors(ReviewCardDto, { rating: 5 })).toContain(
      'Rate a card 1 (Again), 2 (Hard), 3 (Good), or 4 (Easy).',
    );
  });
});
