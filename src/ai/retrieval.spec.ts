import {
  CHUNK_MAX_WORDS,
  CHUNK_MIN_WORDS,
  anyWordsQuery,
  asksAboutWholePaper,
  choosePassages,
  chunkPage,
  chunkPages,
  citedNumbers,
  citedSources,
  locateLoosely,
  searchableChatIds,
  snippetOf,
  sourceOfGroup,
  type PassageRow,
} from './retrieval';
import { retrieveSources } from './retrieval-store';

/** A sentence of `n` words, numbered so every passage's text is distinct. */
const sentence = (n: number, tag: string) =>
  `${Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ')}.`;
const words = (text: string) => (text.match(/\S+/g) ?? []).length;

describe('cutting a page into passages', () => {
  it('keeps exact offsets: every passage is the page text between its start and end', () => {
    const text = Array.from(
      { length: 30 },
      (_, i) =>
        `Sentence number ${i} says something about invariants\nof binary forms.`,
    ).join(' ');
    const chunks = chunkPage(text, 4);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.page).toBe(4);
      expect(text.slice(c.start, c.end)).toBe(c.text);
      expect(c.text).toBe(c.text.trim());
      expect(c.words).toBe(words(c.text));
    }
    // In order, without overlap, and covering every word.
    for (let i = 1; i < chunks.length; i++)
      expect(chunks[i].start).toBeGreaterThanOrEqual(chunks[i - 1].end);
    expect(chunks.reduce((sum, c) => sum + c.words, 0)).toBe(words(text));
  });

  it('breaks at sentence ends, between the least and the most words', () => {
    const text = Array.from(
      { length: 12 },
      (_, i) => `${sentence(40, `w${i}x`).replace(/^./, 'A')}`,
    ).join(' ');
    const chunks = chunkPage(text, 1);
    for (const c of chunks.slice(0, -1)) {
      expect(c.words).toBeGreaterThanOrEqual(CHUNK_MIN_WORDS);
      expect(c.words).toBeLessThanOrEqual(CHUNK_MAX_WORDS);
      expect(c.text.endsWith('.')).toBe(true);
    }
  });

  it('breaks at a paragraph break even inside a long run', () => {
    const text = `${sentence(170, 'a').replace(/^./, 'A')}\n\n${sentence(170, 'b').replace(/^./, 'B')}`;
    const chunks = chunkPage(text, 1);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].text.startsWith('A')).toBe(true);
    expect(chunks[1].text.startsWith('B')).toBe(true);
  });

  it('cuts a sentence longer than a passage at word boundaries', () => {
    const text = sentence(700, 'z');
    const chunks = chunkPage(text, 1);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      expect(c.words).toBeLessThanOrEqual(CHUNK_MAX_WORDS + 60);
      expect(text.slice(c.start, c.end)).toBe(c.text);
      expect(/^\S/.test(c.text) && /\S$/.test(c.text)).toBe(true);
    }
  });

  it('joins a short last passage to the one before it', () => {
    const text = `${sentence(200, 'a').replace(/^./, 'A')} Short tail here.`;
    const chunks = chunkPage(text, 1);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text.endsWith('Short tail here.')).toBe(true);
  });

  it('gives nothing for an empty page, and numbers passages across pages', () => {
    expect(chunkPage('   \n  ', 1)).toEqual([]);
    const all = chunkPages([
      { page: 2, text: 'Second page. It has text.' },
      { page: 1, text: 'First page.' },
      { page: 3, text: '' },
    ]);
    expect(all.map((c) => [c.page, c.index])).toEqual([
      [1, 0],
      [2, 1],
    ]);
  });
});

describe('which chats a question may search', () => {
  const projectChats = [
    { id: 'mine', createdBy: 'me', participant: false },
    { id: 'joined', createdBy: 'someone', participant: true },
    { id: 'closed', createdBy: 'someone', participant: false },
  ];

  it('is every chat of the project for its owner and its members', () => {
    expect(
      searchableChatIds({
        chatId: 'here',
        userId: 'me',
        projectOwnerId: 'me',
        projectMember: false,
        projectChats,
      }).sort(),
    ).toEqual(['closed', 'here', 'joined', 'mine']);
    expect(
      searchableChatIds({
        chatId: 'here',
        userId: 'me',
        projectOwnerId: 'boss',
        projectMember: true,
        projectChats,
      }).sort(),
    ).toEqual(['closed', 'here', 'joined', 'mine']);
  });

  it('is only the chats they own or take part in for someone outside the project', () => {
    expect(
      searchableChatIds({
        chatId: 'here',
        userId: 'me',
        projectOwnerId: 'boss',
        projectMember: false,
        projectChats,
      }).sort(),
    ).toEqual(['here', 'joined', 'mine']);
  });

  it('is the chat alone when it has no project', () => {
    expect(
      searchableChatIds({
        chatId: 'here',
        userId: 'me',
        projectOwnerId: null,
        projectMember: false,
        projectChats: [],
      }),
    ).toEqual(['here']);
  });
});

const row = (over: Partial<PassageRow>): PassageRow => ({
  chunkId: `c-${over.pdfId ?? 'p'}-${over.index ?? 0}`,
  pdfId: 'p',
  chatId: 'here',
  fileName: 'paper.pdf',
  page: 1,
  index: 0,
  start: 0,
  end: 10,
  text: 'Some text.',
  words: 100,
  score: 0.5,
  ...over,
});

describe('choosing passages', () => {
  it('never returns a passage from a chat the person may not search, whatever the store returned', () => {
    const groups = choosePassages(
      [
        row({ chatId: 'forbidden', score: 0.99, index: 5 }),
        row({ chatId: 'here', score: 0.2, index: 9 }),
      ],
      ['here'],
    );
    expect(groups.flat().map((r) => r.chatId)).toEqual(['here']);
  });

  it('keeps the best first, at most eight, and about two thousand words', () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      row({ index: i * 2, page: i, score: i / 20, words: 180 }),
    );
    const groups = choosePassages(many, ['here']);
    const kept = groups.flat();
    expect(kept.length).toBeLessThanOrEqual(8);
    expect(kept.reduce((sum, r) => sum + r.words, 0)).toBeLessThanOrEqual(
      2_000,
    );
    expect(groups[0][0].score).toBe(19 / 20);
  });

  it('always keeps the best passage, however long', () => {
    expect(
      choosePassages([row({ words: 5_000 })], ['here']).flat(),
    ).toHaveLength(1);
  });

  it('joins neighbouring passages of one page into one source, in reading order', () => {
    const groups = choosePassages(
      [
        row({ index: 4, start: 300, end: 600, text: 'Second.', score: 0.9 }),
        row({ index: 3, start: 0, end: 290, text: 'First.', score: 0.4 }),
        row({ index: 8, page: 2, score: 0.6 }),
      ],
      ['here'],
    );
    expect(groups).toHaveLength(2);
    const joined = sourceOfGroup(groups[0], 'Source 1');
    expect(joined).toMatchObject({
      label: 'Source 1',
      page: 1,
      start: 0,
      end: 600,
      text: 'First.\nSecond.',
      score: 0.9,
    });
  });

  it('does not join passages of different pages or papers', () => {
    const groups = choosePassages(
      [
        row({ index: 1, page: 1 }),
        row({ index: 2, page: 2 }),
        row({ pdfId: 'q', index: 3, page: 2 }),
      ],
      ['here'],
    );
    expect(groups).toHaveLength(3);
  });
});

describe('a question about the paper as a whole', () => {
  it('is told apart from a question about something in it', () => {
    expect(asksAboutWholePaper('Summarize this paper, please.')).toBe(true);
    expect(asksAboutWholePaper('What is this paper about?')).toBe(true);
    expect(asksAboutWholePaper('What are the main contributions?')).toBe(true);
    expect(
      asksAboutWholePaper('Summarize the proof of the second theorem.'),
    ).toBe(false);
    expect(asksAboutWholePaper('What is Grover’s algorithm?')).toBe(false);
  });
});

describe('the question as a query', () => {
  it('joins its words with "or" and drops operators and punctuation', () => {
    expect(anyWordsQuery('What is "Noether\'s theorem" -or not?')).toBe(
      'what or is or noether or theorem',
    );
    expect(anyWordsQuery('Grover, Shor; and QFT')).toBe(
      'grover or shor or qft',
    );
    expect(anyWordsQuery('?!')).toBeNull();
  });
});

describe('snippets and locating a quote', () => {
  it('cuts a snippet at a word, under 400 characters', () => {
    const long = 'word '.repeat(200);
    const snippet = snippetOf(long);
    expect(snippet.length).toBeLessThanOrEqual(400);
    expect(snippet.endsWith('word…')).toBe(true);
    expect(snippetOf('  short\ntext ')).toBe('short text');
  });

  it('finds a selection in the page text whatever the line breaks and spacing', () => {
    const page =
      'Invariance under time\ntranslation gives conservation of energy. Invariance under';
    const at = locateLoosely(page, 'time translation   gives Conservation');
    expect(at).not.toBeNull();
    expect(page.slice(at!.start, at!.end)).toBe(
      'time\ntranslation gives conservation',
    );
    expect(locateLoosely(page, 'momentum')).toBeNull();
  });
});

describe('reading a reply’s citations', () => {
  it('lists the numbers in the order first cited, from single and grouped labels', () => {
    expect(
      citedNumbers(
        'A [Source 2]. B [Source 1, Source 3]. C [Source 2] [Source 4].',
      ),
    ).toEqual([2, 1, 3, 4]);
    expect(citedNumbers('No citations, and [Sources 1] is not one.')).toEqual(
      [],
    );
  });

  it('keeps only the sources that were offered', () => {
    const offered = [{ label: 'Source 1' }, { label: 'Source 2' }];
    expect(citedSources('See [Source 2] and [Source 7].', offered)).toEqual([
      { label: 'Source 2' },
    ]);
  });
});

describe('retrieving sources for a question', () => {
  /** A stand-in for the database: the chat is in a project the asker belongs to, with one other chat they may read and one they may not; the full-text query returns a passage from each. */
  function db(options: { matches: boolean }) {
    const passage = (
      chatId: string,
      pdfId: string,
      index: number,
      score: number,
    ) => ({
      chunk_id: `${pdfId}-${index}`,
      pdf_id: pdfId,
      chat_id: chatId,
      file_name: `${pdfId}.pdf`,
      page_number: 1,
      chunk_index: index,
      start: 0,
      end: 20,
      text: `Passage ${index} of ${pdfId}.`,
      word_count: 100,
      score,
    });
    const queries: string[] = [];
    const $queryRaw = jest.fn((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      // No recording and no linked file in these chats: the searches over transcripts and over linked files find nothing and are left out of the count.
      if (sql.includes('recording_passages') || sql.includes('source_passages'))
        return Promise.resolve([]);
      queries.push(sql);
      if (sql.includes('websearch_to_tsquery'))
        return Promise.resolve(
          options.matches
            ? [
                passage('closed', 'secret', 0, 0.99),
                passage('here', 'mine', 1, 0.7),
                passage('joined', 'shared', 2, 0.5),
              ]
            : [],
        );
      return Promise.resolve([passage('here', 'mine', 0, 0)]);
    });
    const chat = {
      findUnique: jest.fn().mockResolvedValue({
        project_id: 'proj',
        project: {
          created_by: 'boss',
          members: [],
          chats: [
            { id: 'here', created_by: 'me', participants: [] },
            { id: 'joined', created_by: 'boss', participants: [{ id: 'x' }] },
            { id: 'closed', created_by: 'boss', participants: [] },
          ],
        },
      }),
    };
    // The chat has no recording, so every question here is answered from its papers.
    const none = { findFirst: jest.fn().mockResolvedValue(null) };
    return {
      db: { $queryRaw, chat, pDF: none, pdfPage: {}, recording: none } as never,
      queries,
    };
  }

  it('offers quotes first, then the best passages it may search, and never one from a chat it may not', async () => {
    const { db: store } = db({ matches: true });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'conservation of energy',
      quoted: [
        {
          kind: 'quote',
          pdfId: 'mine',
          fileName: 'mine.pdf',
          page: 4,
          text: 'Quoted.',
          start: null,
          end: null,
          score: null,
          highlightId: null,
        },
      ],
    });
    expect(sources.map((s) => [s.label, s.pdfId])).toEqual([
      ['Source 1', 'mine'],
      ['Source 2', 'mine'],
      ['Source 3', 'shared'],
    ]);
    expect(sources.some((s) => s.pdfId === 'secret')).toBe(false);
  });

  it('falls back to the chat’s opening passages when no word matches', async () => {
    const { db: store, queries } = db({ matches: false });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'quaternions',
    });
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ label: 'Source 1', pdfId: 'mine' });
    expect(queries[1]).toContain('ORDER BY c.chunk_index ASC');
  });

  it('reads the opening passages, without searching, for a question about the paper as a whole', async () => {
    const { db: store, queries } = db({ matches: true });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'Summarise this paper.',
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('ORDER BY c.chunk_index ASC');
    expect(sources.map((s) => s.pdfId)).toEqual(['mine']);
  });

  it('binds the question and the chats as parameters, never in the SQL text', async () => {
    const { db: store } = db({ matches: true });
    await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: "x'); DROP TABLE pdfs; --",
    });
    const call = (store as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock
      .calls[0] as unknown[];
    expect((call[0] as TemplateStringsArray).join('')).not.toContain(
      'DROP TABLE',
    );
    expect(call.slice(1)).toContainEqual("x'); DROP TABLE pdfs; --");
    expect(call.slice(1)).toContainEqual(['here', 'joined']);
  });
});
