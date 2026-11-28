import { NotFoundException } from '@nestjs/common';
import { DoiController } from './doi.controller';
import type { DoiService } from './doi.service';
import { FetchDoiDto } from './dto/fetch-doi.dto';
import { ArxivController } from '../arxiv/arxiv.controller';
import type { ArxivService } from '../arxiv/arxiv.service';
import type { LiveEvents } from '../../yjs/live-events.service';
import { FetchArxivDto, SearchArxivDto } from '../arxiv/dto/fetch-arxiv.dto';
import {
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../../common/access/fake-prisma.testing-spec';

describe('fetching papers into a chat', () => {
  let doi: DoiController;
  let arxiv: ArxivController;
  let fetchDoi: jest.Mock;
  let fetchArxiv: jest.Mock;

  beforeEach(() => {
    const w = world();
    fetchDoi = jest.fn().mockResolvedValue({ id: 'pdf' });
    fetchArxiv = jest.fn().mockResolvedValue({ id: 'pdf' });
    doi = new DoiController(
      { fetchDoiPDF: fetchDoi } as unknown as DoiService,
      w.prisma,
    );
    arxiv = new ArxivController(
      { fetchArxivPDF: fetchArxiv } as unknown as ArxivService,
      w.prisma,
    );
  });

  it('answers 404 before downloading anything into a chat the caller is not in', async () => {
    await expect(
      doi.fetchDoiPDF(ids.stranger, { doi: '10.1000/xyz', chatId: ids.chat }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      arxiv.fetchArxivPDF(ids.stranger, {
        arxivId: '2401.01234',
        chatId: ids.chat,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fetchDoi).not.toHaveBeenCalled();
    expect(fetchArxiv).not.toHaveBeenCalled();

    await doi.fetchDoiPDF(ids.participant, {
      doi: '10.1000/xyz',
      chatId: ids.chat,
    });
    expect(fetchDoi).toHaveBeenCalledWith({
      doi: '10.1000/xyz',
      chatId: ids.chat,
      userId: ids.participant,
    });
  });

  it('drops userId from the bodies and refuses ids that are not DOIs or arXiv ids', async () => {
    const body = await pipeBody(FetchDoiDto, {
      doi: '10.1038/nature12373',
      chatId: ids.chat,
      userId: ids.stranger,
    });
    expect(body).not.toHaveProperty('userId');
    for (const bad of ['10.1000/../../admin', '10.1000/a?b=1', 'nature12373']) {
      expect(
        await pipeErrors(FetchDoiDto, { doi: bad, chatId: ids.chat }),
      ).toContain('That is not a DOI. Use one such as 10.1000/xyz123.');
    }
    expect(
      await pipeErrors(FetchArxivDto, {
        arxivId: '../../etc/passwd',
        chatId: ids.chat,
      }),
    ).toContain('That is not an arXiv id. Use one such as 2401.01234.');
    expect(
      await pipeErrors(FetchArxivDto, {
        arxivId: 'hep-th/9901001v2',
        chatId: ids.chat,
      }),
    ).toEqual([]);
  });

  it('tells the others in the chat that a paper arrived, once it is stored', async () => {
    const w = world();
    const paper = jest.fn();
    const live = { paper } as unknown as LiveEvents;
    const withLive = new DoiController(
      { fetchDoiPDF: fetchDoi } as unknown as DoiService,
      w.prisma,
      live,
    );
    await withLive.fetchDoiPDF(ids.participant, {
      doi: '10.1000/xyz',
      chatId: ids.chat,
    });
    expect(paper).toHaveBeenCalledWith(
      ids.chat,
      'pdf',
      'added',
      ids.participant,
    );
    const arxivLive = new ArxivController(
      { fetchArxivPDF: fetchArxiv } as unknown as ArxivService,
      w.prisma,
      live,
    );
    await arxivLive.fetchArxivPDF(ids.participant, {
      arxivId: '2401.01234',
      chatId: ids.chat,
    });
    expect(paper).toHaveBeenCalledTimes(2);
    fetchDoi.mockRejectedValueOnce(new NotFoundException('No free copy.'));
    await expect(
      withLive.fetchDoiPDF(ids.participant, {
        doi: '10.1000/xyz',
        chatId: ids.chat,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(paper).toHaveBeenCalledTimes(2);
  });

  it('reads maxResults from the query as a number', async () => {
    const query = await pipeBody(
      SearchArxivDto,
      { query: 'knots', maxResults: '5' },
      'query',
    );
    expect(query.maxResults).toBe(5);
  });
});
