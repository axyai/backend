import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StreamMessageDto } from './dto/ai-layer.dto';
import {
  attachPanels,
  panelsUserText,
  PANEL_TEXT_CAP,
  type AttachedPanel,
} from './panel-context';
import { localAnswer, panelLine } from './local-model';
import type { PrismaService } from '../prisma/prisma.service';

const CHAT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MINE = 'f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2';
const ELSEWHERE = 'f5f5f5f5-f5f5-45f5-85f5-f5f5f5f5f5f5';
const DELETED = 'f6f6f6f6-f6f6-46f6-86f6-f6f6f6f6f6f6';

function fakePrisma() {
  const panels: Record<
    string,
    { id: string; chat_id: string; is_active: boolean }
  > = {
    [MINE]: { id: MINE, chat_id: CHAT, is_active: true },
    [ELSEWHERE]: { id: ELSEWHERE, chat_id: 'another-chat', is_active: true },
    [DELETED]: { id: DELETED, chat_id: CHAT, is_active: false },
  };
  const prisma = {
    panel: {
      findUnique: jest.fn((args: { where: { id: string } }) =>
        Promise.resolve(panels[args.where.id] ?? null),
      ),
    },
    panelVersion: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue({ id: 'v7' }),
    },
    panelReference: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  return { prisma, client: prisma as unknown as PrismaService };
}

const panel = (over: Partial<AttachedPanel> = {}): AttachedPanel => ({
  panelId: MINE,
  versionId: 'v7',
  title: 'Invariants',
  kind: 'note',
  versionNumber: 7,
  text: 'Hilbert proved $k[V]^G$ is finitely generated.',
  language: 'markdown',
  selection: null,
  ...over,
});

describe('panels with a question', () => {
  it('stores only this chat’s live panels, once each, sealing each one’s version first', async () => {
    const { prisma, client } = fakePrisma();
    const stored = await attachPanels(client, CHAT, 'question-1', [
      { panel_id: MINE, selection: '  the lemma  ' },
      { panel_id: MINE },
      { panel_id: ELSEWHERE },
      { panel_id: DELETED },
    ]);
    expect(stored).toBe(1);
    expect(prisma.panelVersion.updateMany).toHaveBeenCalledWith({
      where: { panel_id: MINE, is_current: true },
      data: { is_current: false },
    });
    expect(prisma.panelReference.createMany).toHaveBeenCalledWith({
      data: [
        {
          message_id: 'question-1',
          panel_id: MINE,
          panel_version_id: 'v7',
          reference_text: 'the lemma',
          reference_position: 0,
        },
      ],
    });
  });

  it('labels each panel for the model and cuts a long one short, saying so', () => {
    const text = panelsUserText([
      panel(),
      panel({
        title: 'Long',
        kind: 'code',
        language: 'python',
        text: 'x = 1\n'.repeat(PANEL_TEXT_CAP),
        selection: 'x = 1',
      }),
    ]);
    expect(text).toContain('[Panel 1] "Invariants" (note, version 7)');
    expect(text).toContain('[Panel 2] "Long" (code, version 7)');
    expect(text).toContain('````python');
    expect(text).toContain('more characters not shown');
    expect(text).toContain('The person selected this part of it:');
  });

  it('checks the attached panels in plain words', async () => {
    const errors = async (panels: unknown) =>
      (
        await validate(
          plainToInstance(StreamMessageDto, { content: 'Hi', panels }),
        )
      ).flatMap((error) => Object.values(error.constraints ?? {}));
    expect(await errors([{ panel_id: MINE }])).toEqual([]);
    expect(await errors([{ panel_id: 'not-an-id' }])).toContain(
      'Each attached panel needs its id, and a selection from it of at most 20,000 characters.',
    );
    expect(
      await errors(Array.from({ length: 5 }, () => ({ panel_id: MINE }))),
    ).toContain('Attach at most 4 panels to one message.');
  });

  it('has the local test model say which panels it was given', () => {
    expect(panelLine([])).toEqual([]);
    const answer = localAnswer({
      question: 'What does my note say?',
      historyCount: 0,
      pdfCount: 0,
      panels: [
        { title: 'Invariants', kind: 'note', version: 7, selected: false },
        { title: 'Orbits', kind: 'graph', version: 2, selected: true },
      ],
    });
    expect(answer).toContain(
      'I was given 2 panels: "Invariants" (note, version 7) and "Orbits" (graph, version 2, a selected part).',
    );
  });
});
