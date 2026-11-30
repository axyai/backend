import {
  asksAboutWholePaper,
  choosePassages,
  citedSources,
  sectionsOf,
  sourceOfGroup,
  wholeTarget,
  type OfferedSource,
  type PassageRow,
} from './retrieval';
import { quoteSources, retrieveSources } from './retrieval-store';
import {
  SOURCES_INCLUDE,
  citedRows,
  clock,
  quoteRows,
  sourceEntry,
  sourcesUserText,
} from './sources';
import { StreamMessageDto } from './dto/ai-layer.dto';
import { pipeErrors } from '../common/access/fake-prisma.testing-spec';

/** A passage of a recording's transcript, half a minute long, as the store returns it. */
const spoken = (
  recordingId: string,
  index: number,
  score = 0,
  words = 80,
  chatId = 'here',
): PassageRow => ({
  chunkId: `${recordingId}-${index}`,
  pdfId: '',
  recording: {
    id: recordingId,
    startMs: index * 30_000,
    endMs: index * 30_000 + 28_000,
  },
  chatId,
  fileName: 'Seminar on boundary terms',
  page: 0,
  index,
  start: 0,
  end: 0,
  text: `Passage ${index} of the talk.`,
  words,
  score,
});

const printed = (pdfId: string, index: number, score: number): PassageRow => ({
  chunkId: `${pdfId}-${index}`,
  pdfId,
  chatId: 'here',
  fileName: `${pdfId}.pdf`,
  page: 2,
  index,
  start: index * 100,
  end: index * 100 + 90,
  text: `Printed passage ${index}.`,
  words: 100,
  score,
});

describe('a recording’s passages as sources', () => {
  it('says a time as a player shows it', () => {
    expect([0, 7_900, 762_000, 3_800_000].map(clock)).toEqual([
      '0:07'.replace('7', '0'),
      '0:07',
      '12:42',
      '1:03:20',
    ]);
  });

  it('joins neighbouring passages of one recording into one source that spans their times', () => {
    const groups = choosePassages(
      [
        spoken('talk', 4, 0.9),
        spoken('talk', 5, 0.8),
        spoken('talk', 9, 0.7),
        printed('paper', 5, 0.6),
        spoken('other', 5, 0.5),
      ],
      ['here'],
    );
    expect(groups.map((g) => g.map((r) => r.chunkId))).toEqual([
      ['talk-4', 'talk-5'],
      ['talk-9'],
      ['paper-5'],
      ['other-5'],
    ]);
    const source = sourceOfGroup(groups[0], 'Source 1');
    expect(source).toMatchObject({
      label: 'Source 1',
      kind: 'passage',
      pdfId: '',
      fileName: 'Seminar on boundary terms',
      recording: { id: 'talk', startMs: 120_000, endMs: 178_000 },
      score: 0.9,
    });
    expect(source.text).toBe('Passage 4 of the talk.\nPassage 5 of the talk.');
    expect(sourceOfGroup(groups[2], 'Source 3').recording).toBeUndefined();
  });

  it('never offers a recording’s passage from a chat the person may not search', () => {
    const groups = choosePassages(
      [spoken('secret', 0, 0.99, 80, 'closed'), spoken('talk', 1, 0.4)],
      ['here'],
    );
    expect(groups.flat().map((r) => r.chunkId)).toEqual(['talk-1']);
  });

  it('gives the model each passage with its recording’s title and its times', () => {
    const offered: OfferedSource[] = [
      { ...sourceOfGroup([spoken('talk', 25)], 'Source 1') },
      { ...sourceOfGroup([printed('paper', 0, 0.2)], 'Source 2') },
      { ...sourceOfGroup([spoken('talk', 2)], 'Source 3'), kind: 'quote' },
    ];
    const text = sourcesUserText(offered);
    expect(text).toContain(
      'Passages from the papers and the recordings in this chat:',
    );
    expect(text).toContain(
      '[Source 1] Seminar on boundary terms, recording, 12:30 to 12:58\nPassage 25 of the talk.',
    );
    expect(text).toContain('[Source 2] paper.pdf, page 2\n');
    expect(text).toContain(
      '[Source 3] Seminar on boundary terms, recording, 1:00 to 1:28 (quoted by the person)',
    );
    expect(sourcesUserText([offered[0]])).toContain(
      'Passages from the recordings in this chat:',
    );
  });

  it('sends and stores a recording’s source with its times and no page', () => {
    const source = sourceOfGroup([spoken('talk', 25, 0.61)], 'Source 1');
    expect(sourceEntry(source)).toEqual({
      label: 'Source 1',
      kind: 'passage',
      pdf_id: null,
      recording_id: 'talk',
      start_ms: 750_000,
      end_ms: 778_000,
      source_file_id: null,
      line_start: null,
      line_end: null,
      page: null,
      file_name: 'Seminar on boundary terms',
      snippet: 'Passage 25 of the talk.',
      start: 0,
      end: 0,
      score: 0.61,
      highlight_id: null,
    });
    const [cited] = citedRows('reply', 'It was said then [Source 1].', [
      source,
    ]);
    expect(cited).toMatchObject({
      message_id: 'reply',
      kind: 'cited',
      label: 'Source 1',
      pdf_id: null,
      recording_id: 'talk',
      start_ms: 750_000,
      end_ms: 778_000,
      page: null,
      file_name: 'Seminar on boundary terms',
    });
    const [quote] = quoteRows('question', [
      {
        kind: 'quote',
        pdfId: '',
        recording: { id: 'talk', startMs: 61_000, endMs: 75_500 },
        fileName: 'Seminar on boundary terms',
        page: 0,
        text: 'so the boundary term vanishes',
        start: null,
        end: null,
        score: null,
        highlightId: null,
      },
    ]);
    expect(quote).toMatchObject({
      kind: 'quote',
      label: 'Quote 1',
      pdf_id: null,
      recording_id: 'talk',
      start_ms: 61_000,
      end_ms: 75_500,
      page: null,
      snippet: 'so the boundary term vanishes',
    });
    // A paper's source keeps its page and has no times.
    expect(
      sourceEntry(sourceOfGroup([printed('paper', 0, 0.2)], 'Source 2')),
    ).toMatchObject({
      pdf_id: 'paper',
      page: 2,
      recording_id: null,
      start_ms: null,
      end_ms: null,
      source_file_id: null,
      line_start: null,
      line_end: null,
    });
  });

  it('reads a message’s sources back with their recording and times', () => {
    expect(SOURCES_INCLUDE.select).toMatchObject({
      recording_id: true,
      start_ms: true,
      end_ms: true,
      pdf_id: true,
      page: true,
    });
  });

  it('keeps only the cited ones, as for a paper', () => {
    const offered = [
      sourceOfGroup([spoken('talk', 1)], 'Source 1'),
      sourceOfGroup([spoken('talk', 7)], 'Source 2'),
    ];
    expect(
      citedSources('See [Source 2].', offered).map((s) => s.recording?.startMs),
    ).toEqual([210_000]);
  });
});

describe('a question about a recording as a whole', () => {
  it('is told apart from a question about something said in it, and says which kind of thing it means', () => {
    for (const question of [
      'Summarise the lecture',
      'Outline this talk please',
      'What is the seminar about?',
      'Give me the key points of the recording',
      'What did she say?',
    ])
      expect(asksAboutWholePaper(question)).toBe(true);
    for (const question of [
      'What did she say about the boundary term?',
      'Where is compactness used in the lecture?',
    ])
      expect(asksAboutWholePaper(question)).toBe(false);
    expect(wholeTarget('Outline the lecture')).toBe('recording');
    expect(wholeTarget('Summarise this paper')).toBe('paper');
    expect(wholeTarget('Summarise this')).toBe('either');
    expect(wholeTarget('Compare the paper and the talk')).toBe('either');
  });

  it('offers a short recording whole, in sections of about three minutes with their times', () => {
    const passages = Array.from({ length: 30 }, (_, i) => spoken('talk', i));
    const sections = sectionsOf(passages);
    expect(sections.map((s) => s.length)).toEqual([5, 5, 5, 5, 5, 5]);
    expect(sections.flat().map((r) => r.index)).toEqual(
      passages.map((r) => r.index),
    );
    const source = sourceOfGroup(sections[1], 'Source 2');
    expect(source.recording).toEqual({
      id: 'talk',
      startMs: 150_000,
      endMs: 298_000,
    });
  });

  it('spreads its sections evenly over a recording too long to offer whole, with its start and its end', () => {
    // Three hours: 360 passages, 72 sections, far over the most that is offered.
    const passages = Array.from({ length: 360 }, (_, i) => spoken('talk', i));
    const sections = sectionsOf(passages);
    expect(sections.length).toBeLessThanOrEqual(20);
    expect(
      sections.flat().reduce((sum, r) => sum + r.words, 0),
    ).toBeLessThanOrEqual(6_000);
    expect(sections[0][0].index).toBe(0);
    expect(sections.at(-1)?.at(-1)?.index).toBe(359);
    const starts = sections.map((s) => s[0].index);
    const gaps = starts.slice(1).map((start, i) => start - starts[i]);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(5);
  });
});

describe('retrieving from a chat with a recording', () => {
  const raw = (row: PassageRow) => ({
    passage_id: row.chunkId,
    recording_id: row.recording!.id,
    chat_id: row.chatId,
    title: row.fileName,
    passage_index: row.index,
    start_ms: row.recording!.startMs,
    end_ms: row.recording!.endMs,
    text: row.text,
    word_count: row.words,
    score: row.score,
  });

  function db(options: {
    hits?: PassageRow[];
    transcript?: PassageRow[];
    recordingAt?: Date;
    paperAt?: Date | null;
    recordings?: { id: string; title: string; duration_ms: number }[];
  }) {
    const queries: string[] = [];
    const $queryRaw = jest.fn((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      queries.push(sql);
      if (
        sql.includes('recording_passages') &&
        sql.includes('websearch_to_tsquery')
      )
        return Promise.resolve((options.hits ?? []).map(raw));
      if (sql.includes('recording_passages'))
        return Promise.resolve((options.transcript ?? []).map(raw));
      if (sql.includes('websearch_to_tsquery')) return Promise.resolve([]);
      return Promise.resolve([
        {
          chunk_id: 'paper-0',
          pdf_id: 'paper',
          chat_id: 'here',
          file_name: 'paper.pdf',
          page_number: 1,
          chunk_index: 0,
          start: 0,
          end: 20,
          text: 'The paper opens.',
          word_count: 100,
          score: 0,
        },
      ]);
    });
    const store = {
      $queryRaw,
      chat: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ project_id: null, project: null }),
      },
      pDF: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            options.paperAt ? { uploaded_at: options.paperAt } : null,
          ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      pdfPage: { findUnique: jest.fn().mockResolvedValue(null) },
      recording: {
        findFirst: jest.fn().mockResolvedValue(
          options.transcript
            ? {
                id: 'talk',
                created_at: options.recordingAt ?? new Date(2026, 10, 12),
              }
            : null,
        ),
        findMany: jest.fn().mockResolvedValue(options.recordings ?? []),
      },
    };
    return { store: store as never, queries, mocks: store };
  }

  it('finds where something was said and cites it with its time', async () => {
    const { store } = db({
      hits: [spoken('talk', 25, 0.8), spoken('talk', 26, 0.6)],
    });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'What did she say about the boundary term?',
    });
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      label: 'Source 1',
      recording: { id: 'talk', startMs: 750_000, endMs: 808_000 },
      fileName: 'Seminar on boundary terms',
    });
  });

  it('reads the whole recording, without searching, for an outline of the lecture', async () => {
    const transcript = Array.from({ length: 30 }, (_, i) => spoken('talk', i));
    const { store, queries } = db({
      transcript,
      paperAt: new Date(2026, 10, 30),
    });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'Outline the lecture',
    });
    expect(queries.every((sql) => !sql.includes('websearch_to_tsquery'))).toBe(
      true,
    );
    expect(sources.map((s) => s.label)).toEqual([
      'Source 1',
      'Source 2',
      'Source 3',
      'Source 4',
      'Source 5',
      'Source 6',
    ]);
    expect(sources[0].recording).toEqual({
      id: 'talk',
      startMs: 0,
      endMs: 148_000,
    });
    expect(sources.at(-1)?.recording?.endMs).toBe(29 * 30_000 + 28_000);
  });

  it('reads the paper for "summarise this paper", and for "summarise this" whichever was added last', async () => {
    const transcript = [spoken('talk', 0), spoken('talk', 1)];
    const older = db({
      transcript,
      recordingAt: new Date(2026, 10, 1),
      paperAt: new Date(2026, 10, 12),
    });
    expect(
      (
        await retrieveSources(older.store, {
          userId: 'me',
          chatId: 'here',
          question: 'Summarise this',
        })
      ).map((s) => s.pdfId),
    ).toEqual(['paper']);
    const newer = db({
      transcript,
      recordingAt: new Date(2026, 10, 12),
      paperAt: new Date(2026, 10, 1),
    });
    expect(
      (
        await retrieveSources(newer.store, {
          userId: 'me',
          chatId: 'here',
          question: 'Summarise this',
        })
      )[0].recording?.id,
    ).toBe('talk');
    const named = db({
      transcript,
      recordingAt: new Date(2026, 10, 12),
      paperAt: new Date(2026, 10, 1),
    });
    expect(
      (
        await retrieveSources(named.store, {
          userId: 'me',
          chatId: 'here',
          question: 'Summarise this paper',
        })
      ).map((s) => s.pdfId),
    ).toEqual(['paper']);
    expect(named.mocks.recording.findFirst).not.toHaveBeenCalled();
  });

  it('offers a few sections spread over the recording when no word of the question is in it', async () => {
    const transcript = Array.from({ length: 60 }, (_, i) => spoken('talk', i));
    const { store } = db({ transcript });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'quaternions',
    });
    expect(sources).toHaveLength(4);
    expect(sources[0].recording?.startMs).toBe(0);
    expect(sources[3].recording?.endMs).toBe(59 * 30_000 + 28_000);
  });

  it('keeps a quote from a recording the person may search, inside its length, and drops one from anywhere else', async () => {
    const { store, mocks } = db({
      recordings: [
        {
          id: 'talk',
          title: 'Seminar on boundary terms',
          duration_ms: 600_000,
        },
      ],
    });
    const quoted = await quoteSources(
      store,
      ['here'],
      [
        {
          recording_id: 'talk',
          start_ms: 61_000,
          end_ms: 75_500,
          text: '  so the boundary term vanishes  ',
        },
        {
          recording_id: 'elsewhere',
          start_ms: 0,
          end_ms: 1_000,
          text: 'From a chat I cannot read.',
        },
        {
          recording_id: 'talk',
          start_ms: 590_000,
          end_ms: 9_000_000,
          text: 'Past the end.',
        },
      ],
    );
    expect(quoted).toEqual([
      expect.objectContaining({
        kind: 'quote',
        pdfId: '',
        recording: { id: 'talk', startMs: 61_000, endMs: 75_500 },
        fileName: 'Seminar on boundary terms',
        text: 'so the boundary term vanishes',
      }),
      expect.objectContaining({
        recording: { id: 'talk', startMs: 590_000, endMs: 600_000 },
      }),
    ]);
    expect(mocks.recording.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          chat_id: { in: ['here'] },
          deleted_at: null,
        }) as unknown,
      }),
    );
  });

  it('does not offer again a stretch the person already quoted', async () => {
    const { store } = db({
      hits: [spoken('talk', 2, 0.9), spoken('talk', 8, 0.5)],
    });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'boundary term',
      quoted: [
        {
          kind: 'quote',
          pdfId: '',
          recording: { id: 'talk', startMs: 61_000, endMs: 75_500 },
          fileName: 'Seminar on boundary terms',
          page: 0,
          text: 'so the boundary term vanishes',
          start: null,
          end: null,
          score: null,
          highlightId: null,
        },
      ],
    });
    expect(sources.map((s) => [s.label, s.kind, s.recording?.startMs])).toEqual(
      [
        ['Source 1', 'quote', 61_000],
        ['Source 2', 'passage', 240_000],
      ],
    );
  });

  it('leaves a recording in the trash out of the search', async () => {
    const { store, queries } = db({ hits: [] });
    await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'boundary term',
    });
    const search = queries.find(
      (sql) =>
        sql.includes('recording_passages') &&
        sql.includes('websearch_to_tsquery'),
    );
    expect(search).toContain('r.deleted_at IS NULL');
  });
});

describe('a quote from a transcript in the stream’s body', () => {
  const id = '0b6f2c1e-8d1b-4a53-9a43-0d7c1b7f3a01';
  it('is accepted with its recording and its times', async () => {
    expect(
      await pipeErrors(StreamMessageDto, {
        content: 'Explain this.',
        quotes: [
          {
            recording_id: id,
            start_ms: 61_000,
            end_ms: 75_500,
            text: 'so the boundary term vanishes',
          },
        ],
      }),
    ).toEqual([]);
  });

  it.each([
    [{ recording_id: 'nope', start_ms: 0, end_ms: 1, text: 'x' }],
    [{ recording_id: id, start_ms: -1, end_ms: 1, text: 'x' }],
    [{ recording_id: id, start_ms: 10, end_ms: 5, text: 'x' }],
    [{ recording_id: id, start_ms: 0.5, end_ms: 5, text: 'x' }],
    [{ recording_id: id, start_ms: 0, end_ms: 5, text: '' }],
    [
      {
        recording_id: id,
        pdf_id: id,
        page: 1,
        start_ms: 0,
        end_ms: 5,
        source_file_id: null,
        line_start: null,
        line_end: null,
        text: 'x',
      },
    ],
    [{ recording_id: id, text: 'x' }],
  ])('is refused in one sentence when it is malformed: %j', async (quote) => {
    expect(
      await pipeErrors(StreamMessageDto, { content: 'hi', quotes: [quote] }),
    ).toEqual([
      'Each quoted passage needs its text (1 to 4,000 characters) and where it is from: the id of its PDF and its page number (from 1), the id of its recording and its start and end in milliseconds, or the id of its linked file and its first and last lines.',
    ]);
  });
});

describe('a quote from a linked file', () => {
  const id = '6a0e2b1c-4d5f-4a6b-8c7d-9e0f1a2b3c4d';
  it('is accepted with its file and its lines, or its page for a PDF kept with a project, and refused otherwise', async () => {
    for (const quote of [
      { source_file_id: id, line_start: 12, line_end: 14, text: 'x' },
      { source_file_id: id, page: 3, text: 'x' },
    ])
      expect(
        await pipeErrors(StreamMessageDto, { content: 'hi', quotes: [quote] }),
      ).toEqual([]);
    for (const quote of [
      { source_file_id: 'nope', line_start: 1, line_end: 1, text: 'x' },
      { source_file_id: id, line_start: 5, line_end: 4, text: 'x' },
      { source_file_id: id, line_start: 0, line_end: 4, text: 'x' },
      { source_file_id: id, text: 'x' },
      { source_file_id: id, pdf_id: id, page: 1, text: 'x' },
    ])
      expect(
        await pipeErrors(StreamMessageDto, { content: 'hi', quotes: [quote] }),
      ).toHaveLength(1);
  });

  it('keeps a quote from a file linked to a chat the person may search, or to their project, as data, and drops one from anywhere else', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'kept', path: 'notes/basel.tex' }]);
    const store = { sourceFile: { findMany } } as unknown as Parameters<
      typeof quoteSources
    >[0];
    const quoted = await quoteSources(
      store,
      ['here'],
      [
        {
          source_file_id: 'kept',
          line_start: 12,
          line_end: 14,
          text: ' \\sum n^{-2} ',
        },
        { source_file_id: 'elsewhere', line_start: 1, line_end: 1, text: 'x' },
      ],
      'project',
    );
    expect(quoted).toEqual([
      expect.objectContaining({
        kind: 'quote',
        pdfId: '',
        file: { id: 'kept', lineStart: 12, lineEnd: 14 },
        untrusted: true,
        fileName: 'notes/basel.tex',
        text: '\\sum n^{-2}',
      }),
    ]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ['kept', 'elsewhere'] },
          source: {
            OR: [{ chat_id: { in: ['here'] } }, { project_id: 'project' }],
          },
        },
      }),
    );
    // Stored, the quote names the file and its lines.
    expect(quoteRows('m', quoted)[0]).toMatchObject({
      kind: 'quote',
      source_file_id: 'kept',
      line_start: 12,
      line_end: 14,
      pdf_id: null,
      recording_id: null,
    });
  });
});
