import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  fetchPublicHttps,
  PublicFetchError,
} from '../../common/access/public-https-fetch';
import type { PDFService } from '../pdf/pdf.service';
import type { StorageService } from '../storage/storage.service';
import { DoiService } from './doi.service';
import { ArxivService } from '../arxiv/arxiv.service';
import {
  PlanLimitException,
  PlanLimitsService,
} from '../../common/plan-limits.service';
import { fakePrisma } from '../../common/access/fake-prisma.testing-spec';

jest.mock('axios');
jest.mock('../../common/access/public-https-fetch', () => {
  const actual = jest.requireActual<
    typeof import('../../common/access/public-https-fetch')
  >('../../common/access/public-https-fetch');
  return { ...actual, fetchPublicHttps: jest.fn() };
});

const get = (axios as unknown as { get: jest.Mock }).get;
const download = fetchPublicHttps as jest.Mock;

/** The outbound requests answered as Crossref, Unpaywall, and a repository answer for a real open-access paper (Ioannidis, PLOS Medicine 2005), so the whole route runs without the network. */
const DOI = '10.1371/journal.pmed.0020124';
const crossref = {
  data: {
    message: {
      title: ['Why Most Published Research Findings Are False'],
      author: [{ given: 'John P. A.', family: 'Ioannidis' }],
      published: { 'date-parts': [[2005, 8, 30]] },
      'container-title': ['PLoS Medicine'],
      link: [],
    },
  },
};

function setup(settings: Record<string, string> = {}) {
  const uploadFile = jest.fn().mockResolvedValue(undefined);
  const createPDF = jest
    .fn()
    .mockImplementation((input: Record<string, unknown>) =>
      Promise.resolve({ id: 'pdf-1', ...input }),
    );
  const service = new DoiService(
    new ConfigService(settings),
    { createPDF } as unknown as PDFService,
    { uploadFile, getEnv: () => 'test' } as unknown as StorageService,
  );
  return { service, uploadFile, createPDF };
}

describe('fetching a paper by its DOI', () => {
  beforeEach(() => {
    get.mockReset();
    download.mockReset();
  });

  it('finds the free copy through Unpaywall with the configured address, downloads it, and records it in the chat', async () => {
    const t = setup({ PAPERS_CONTACT_EMAIL: 'papers@example.org' });
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url.startsWith('https://api.crossref.org/')
          ? crossref
          : {
              data: {
                is_oa: true,
                best_oa_location: {
                  url_for_pdf:
                    'http://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.0020124&type=printable',
                },
              },
            },
      ),
    );
    download.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4 a paper') });
    const pdf = await t.service.fetchDoiPDF({
      doi: DOI,
      chatId: 'chat-1',
      userId: 'user-1',
    });
    expect((get.mock.calls as unknown[][])[1][0]).toBe(
      `https://api.unpaywall.org/v2/${DOI}`,
    );
    expect((get.mock.calls as unknown[][])[1][1]).toMatchObject({
      params: { email: 'papers@example.org' },
    });
    // Plain http links are fetched over https.
    expect((download.mock.calls as unknown[][])[0][0]).toMatch(
      /^https:\/\/journals\.plos\.org\//,
    );
    expect(t.uploadFile).toHaveBeenCalledTimes(1);
    expect(t.createPDF).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        sourceType: 'doi',
        doi: DOI,
        uploadedBy: 'user-1',
        fileName: `why_most_published_research_findings_are_false_${DOI.replace(/\//g, '_')}.pdf`,
      }),
    );
    expect(pdf).toMatchObject({ id: 'pdf-1' });
  });

  it('skips Unpaywall without an address, and says plainly when there is no free copy', async () => {
    const t = setup();
    get.mockResolvedValue(crossref);
    await expect(
      t.service.fetchDoiPDF({ doi: DOI, chatId: 'c', userId: 'u' }),
    ).rejects.toThrow(
      new NotFoundException(
        `There is no open-access PDF for ${DOI}. You can read it at https://doi.org/${DOI}.`,
      ),
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(download).not.toHaveBeenCalled();
  });

  it('says what to do when the publisher will not send the PDF, or sends a page instead', async () => {
    const t = setup({ UNPAYWALL_EMAIL: 'papers@example.org' });
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url.startsWith('https://api.crossref.org/')
          ? crossref
          : {
              data: {
                is_oa: true,
                best_oa_location: { url_for_pdf: 'https://example.org/a.pdf' },
              },
            },
      ),
    );
    download.mockRejectedValueOnce(
      new PublicFetchError('The server answered with status 403.', 403),
    );
    await expect(
      t.service.fetchDoiPDF({ doi: DOI, chatId: 'c', userId: 'u' }),
    ).rejects.toThrow(
      new BadGatewayException(
        'The publisher would not send the PDF to Axya. Open the paper from its DOI link and upload the PDF yourself.',
      ),
    );
    download.mockResolvedValueOnce({ buffer: Buffer.from('<!doctype html>') });
    await expect(
      t.service.fetchDoiPDF({ doi: DOI, chatId: 'c', userId: 'u' }),
    ).rejects.toThrow(/sent a web page instead of a PDF/);
    expect(t.createPDF).not.toHaveBeenCalled();
  });

  it('answers 404 in words for a DOI Crossref does not know', async () => {
    const t = setup();
    get.mockRejectedValue(new Error('Request failed with status code 404'));
    await expect(
      t.service.fetchDoiPDF({
        doi: '10.1000/nothing',
        chatId: 'c',
        userId: 'u',
      }),
    ).rejects.toThrow(
      'No paper was found for the DOI 10.1000/nothing. Check the DOI and try again.',
    );
  });
});

describe('a fetched paper is held to the plan’s largest file, like an uploaded one', () => {
  beforeEach(() => {
    get.mockReset();
    download.mockReset();
  });

  /** A Free account: files of up to 10 MB. */
  function freePlans() {
    const { prisma, mocks } = fakePrisma();
    mocks.user.findUnique.mockResolvedValue({
      subscription_tier: 'free',
      subscription_status: 'active',
    });
    mocks.planUsage.updateMany.mockResolvedValue({ count: 1 });
    return { plans: new PlanLimitsService(prisma), mocks };
  }
  const paper = (megabytes: number) =>
    Buffer.concat([
      Buffer.from('%PDF-1.4 '),
      Buffer.alloc(megabytes * 1024 * 1024),
    ]);

  it('refuses a DOI’s PDF larger than the plan uploads before it is stored, and counts one that is kept', async () => {
    const { plans, mocks } = freePlans();
    const uploadFile = jest.fn().mockResolvedValue(undefined);
    const createPDF = jest.fn().mockResolvedValue({ id: 'pdf-1' });
    const service = new DoiService(
      new ConfigService({ PAPERS_CONTACT_EMAIL: 'papers@example.org' }),
      { createPDF } as unknown as PDFService,
      { uploadFile, getEnv: () => 'test' } as unknown as StorageService,
      plans,
    );
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url.startsWith('https://api.crossref.org/')
          ? crossref
          : {
              data: {
                is_oa: true,
                best_oa_location: { url_for_pdf: 'https://example.org/a.pdf' },
              },
            },
      ),
    );
    download.mockResolvedValue({ buffer: paper(30) });
    await expect(
      service.fetchDoiPDF({ doi: DOI, chatId: 'chat-1', userId: 'user-1' }),
    ).rejects.toMatchObject({
      body: { code: 'plan_limit', measure: 'upload_bytes', plan: 'free' },
    });
    expect(uploadFile).not.toHaveBeenCalled();
    expect(createPDF).not.toHaveBeenCalled();

    download.mockResolvedValue({ buffer: paper(1) });
    await service.fetchDoiPDF({ doi: DOI, chatId: 'chat-1', userId: 'user-1' });
    expect(createPDF).toHaveBeenCalledTimes(1);
    expect(mocks.planUsage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ measure: 'files_uploaded' }) as object,
      }),
    );
  });

  it('refuses an arXiv paper larger than the plan uploads before it is stored', async () => {
    const { plans } = freePlans();
    const uploadFile = jest.fn().mockResolvedValue(undefined);
    const createPDF = jest.fn().mockResolvedValue({ id: 'pdf-1' });
    const service = new ArxivService(
      { createPDF } as unknown as PDFService,
      { uploadFile, getEnv: () => 'test' } as unknown as StorageService,
      plans,
    );
    download.mockResolvedValue({ buffer: paper(30) });
    await expect(
      service.fetchArxivPDF({
        arxivId: '2401.01234',
        chatId: 'chat-1',
        userId: 'user-1',
      }),
    ).rejects.toBeInstanceOf(PlanLimitException);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(createPDF).not.toHaveBeenCalled();
    download.mockResolvedValue({ buffer: paper(1) });
    await service.fetchArxivPDF({
      arxivId: '2401.01234',
      chatId: 'chat-1',
      userId: 'user-1',
    });
    expect(createPDF).toHaveBeenCalledTimes(1);
  });
});

