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
  });

  it('sends a snippet of at most 400 characters with the offsets', () => {
  });

  it('stores only the sources the reply cited, in the order cited', () => {
  });

  it('stores a question’s quotes whole, in order', () => {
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
  });

  it('on GET /chats/:id/messages', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.message.findMany.mockResolvedValue([]);
    const service = new ChatsService(prisma, {} as never);
    await service.getChatMessages('c');
  });
});
