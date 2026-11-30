import {
  citedRows,
  quoteRows,
  sourceEntry,
  sourcesUserText,
  SOURCES_INCLUDE,
} from './sources';
import type { OfferedSource } from './retrieval';
import { MessagesService } from '../messages/messages.service';
import { ChatsService } from '../chats/chats.service';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';

const source = (
  n: number,
  over: Partial<OfferedSource> = {},
): OfferedSource => ({
  label: `Source ${n}`,
  kind: 'passage',
  pdfId: `pdf-${n}`,
  fileName: `paper-${n}.pdf`,
  page: n,
  text: `Passage ${n}. ${'word '.repeat(150)}`,
  start: n * 10,
  end: n * 10 + 5,
  score: 0.5,
  highlightId: null,
  ...over,
});

describe('sources on the stream', () => {
  it('labels each passage with its file and page for the model, and marks quotes', () => {
    const text = sourcesUserText([source(1, { kind: 'quote' }), source(2)]);
    expect(text).toContain(
      '[Source 1] paper-1.pdf, page 1 (quoted by the person)',
    );
    expect(text).toContain('[Source 2] paper-2.pdf, page 2\nPassage 2.');
  });

  it('sends a snippet of at most 400 characters with the offsets', () => {
    const entry = sourceEntry(source(3));
    expect(entry.snippet.length).toBeLessThanOrEqual(400);
    expect(entry).toMatchObject({
      label: 'Source 3',
      pdf_id: 'pdf-3',
      file_name: 'paper-3.pdf',
      page: 3,
      start: 30,
      end: 35,
      score: 0.5,
    });
  });

  it('stores only the sources the reply cited, in the order cited', () => {
    const rows = citedRows(
      'm1',
      'First [Source 3]. Then [Source 1, Source 3]. Not offered [Source 9].',
      [source(1), source(2), source(3)],
    );
    expect(rows.map((r) => [r.label, r.position, r.kind])).toEqual([
      ['Source 3', 0, 'cited'],
      ['Source 1', 1, 'cited'],
    ]);
  });

  it('stores a question’s quotes whole, in order', () => {
    const rows = quoteRows('q1', [
      { ...source(1, { kind: 'quote', text: 'Exactly what was selected.' }) },
    ]);
    expect(rows).toEqual([
      expect.objectContaining({
        message_id: 'q1',
        position: 0,
        kind: 'quote',
        label: 'Quote 1',
        snippet: 'Exactly what was selected.',
      }),
    ]);
  });
});

describe('messages come back with their sources', () => {
  it('on GET /messages, in either form, and GET /messages/:id', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.message.findMany.mockResolvedValue([]);
    const service = new MessagesService(prisma);
    await service.findAll('c');
    await service.findPaginated('c', { limit: 5 });
    await service.findOne('m');
    for (const call of [
      ...mocks.message.findMany.mock.calls,
      ...mocks.message.findUnique.mock.calls,
    ])
      expect(
        (call[0] as { include: { sources: unknown } }).include.sources,
      ).toBe(SOURCES_INCLUDE);
  });

  it('on GET /chats/:id/messages', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.message.findMany.mockResolvedValue([]);
    const service = new ChatsService(prisma, {} as never);
    await service.getChatMessages('c');
    expect(
      (
        mocks.message.findMany.mock.calls[0][0] as {
          include: { sources: unknown };
        }
      ).include.sources,
    ).toBe(SOURCES_INCLUDE);
  });
});
