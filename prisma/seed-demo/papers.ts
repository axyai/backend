/**
 * Real open-access papers brought in from arXiv through the app's own fetch (ArxivService, the service behind POST /arxiv/fetch), the chats they are read in, and what people do with them in the reader: highlights, a comment on someone else's highlight, and a passage quoted with a question. Replies about a paper cite it with `{{cite:phrase}}` (in chats/tester.ts), resolved at seed time to the passage of the paper that contains the phrase, found with the app's own retrieval and stored as message_sources rows the way a streamed reply stores them. Every phrase here and in the replies is a verbatim run of the text the server extracts from the paper. Pure.
 */

export interface DemoPaper {
  key: string;
  arxiv: string;
  title: string;
  /** The chat it is brought into, and who brings it. */
  chat: string;
  by: string;
  /** Moved to the trash this many days before the run, by the person who brought it. */
  trashed?: number;
}

export const PAPERS: DemoPaper[] = [
  {
    key: 'grover',
    arxiv: 'quant-ph/9605043',
    title: 'A fast quantum mechanical algorithm for database search',
    chat: 'grover-paper',
    by: 'razz',
  },
  {
    key: 'maynard',
    arxiv: '1311.4600',
    title: 'Small gaps between primes',
    chat: 'prime-gaps',
    by: 'hardy',
  },
  {
    key: 'aaronson',
    arxiv: 'quant-ph/0502072',
    title: 'NP-complete Problems and Physical Reality',
    chat: 'grover-circuit',
    by: 'razz',
    trashed: 4,
  },
];

export const paperByKey = new Map(PAPERS.map((p) => [p.key, p]));

/** Highlights in the reader, some with a comment; the phrase is found on the page to place the highlight. */
export interface DemoHighlight {
  paper: string;
  page: number;
  phrase: string;
  by: string;
  color: string;
  note?: string;
  day: number;
}

export const HIGHLIGHTS: DemoHighlight[] = [
  {
    paper: 'grover',
    page: 2,
    phrase: 'There is a matching lower bound',
    by: 'razz',
    color: 'yellow',
    note: 'Bennett, Bernstein, Brassard, and Vazirani: no quantum algorithm needs fewer than order square root of N queries, so this one is optimal up to a constant.',
    day: 3,
  },
  {
    paper: 'grover',
    page: 2,
    phrase: 'the state transition matrix has to be unitary',
    by: 'razz',
    color: 'blue',
    day: 3,
  },
  // On the tester's highlight: the comment that the bell reports to them.
  {
    paper: 'grover',
    page: 2,
    phrase: 'the state transition matrix has to be unitary',
    by: 'feynman',
    color: 'green',
    note: 'This is the whole difference: amplitudes interfere, probabilities do not.',
    day: 2,
  },
  // The passage Feynman quotes with his question.
  {
    paper: 'grover',
    page: 2,
    phrase:
      'In order to completely describe the system we need the amplitude in each state',
    by: 'feynman',
    color: 'green',
    day: 2,
  },
];
