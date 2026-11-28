import * as Y from 'yjs';
import { ids } from '../common/access/fake-prisma.testing-spec';
import { PanelsController } from '../panels/panels.controller';
import { PanelsService } from '../panels/panels.service';
import { sharedSaveTarget, VERSION_PAUSE_MS } from '../panels/version-rule';
import { MemoryBusHub } from './live-bus';
import { LiveEvents } from './live-events.service';
import { CLOSE, MAX_UPDATE_BYTES } from './live-limits';
import { NOTE_FIELD, readNote, writeNote } from './note-doc';
import { CODE_FIELD, CODE_META } from './shared-doc';
import {
  CODE_ID,
  GRAPH_ID,
  NOTE_ID,
  NotePage,
  Page,
  fakePlans,
  memoryDatabase,
  sleep,
  startCopy,
  token,
  type Copy,
  type MemoryDatabase,
} from './live.testing-spec';

/** The live connection end to end: real sockets on real ports, two copies of the server joined by a bus that carries what Redis carries, one in-memory database. */
describe('the live connection', () => {
  let db: MemoryDatabase;
  let hub: MemoryBusHub;
  let collaborators: Set<string>;
  let one: Copy;
  let two: Copy;
  const pages: Page[] = [];
  const open = (
    copy: Copy,
    userId: string,
    options: { chat?: string; token?: string | null; origin?: string } = {},
  ) => {
    const page = new Page(
      copy.url,
      options.chat ?? ids.chat,
      options.token === undefined ? token(userId) : options.token,
      options.origin,
    );
    pages.push(page);
    return page;
  };

  beforeEach(async () => {
    db = memoryDatabase();
    hub = new MemoryBusHub();
    collaborators = new Set([ids.owner]);
    one = await startCopy(db, hub, fakePlans(collaborators));
    two = await startCopy(db, hub, fakePlans(collaborators));
  });

  afterEach(async () => {
    for (const page of pages.splice(0)) page.ws.terminate();
    await one.close();
    await two.close();
  });

  describe('joining', () => {
    it('lets in someone who reads the chat, with who is here and what they may do', async () => {
      const welcome = await open(one, ids.participant).ready();
      expect(welcome).toMatchObject({
        user_id: ids.participant,
        can_write: true,
        live_notes: true,
      });
      expect(welcome.people).toEqual([
        expect.objectContaining({
          user_id: ids.participant,
          name: 'Carl Friedrich Gauss',
        }),
      ]);
      const viewer = await open(one, ids.viewer).ready();
      expect(viewer).toMatchObject({ can_write: false });
    });

    it('refuses a stranger as if the chat did not exist, and a missing chat the same way', async () => {
      expect(await open(one, ids.stranger).closedWith()).toBe(CLOSE.missing);
      expect(
        await open(one, ids.owner, { chat: ids.missing }).closedWith(),
      ).toBe(CLOSE.missing);
      expect(
        await open(one, ids.owner, { chat: 'not-a-chat' }).closedWith(),
      ).toBe(CLOSE.missing);
    });

    it('refuses no token, a bad token, a refresh token, and an expired one with 4401', async () => {
      expect(await open(one, ids.owner, { token: null }).closedWith()).toBe(
        CLOSE.token,
      );
      expect(
        await open(one, ids.owner, { token: 'nonsense' }).closedWith(),
      ).toBe(CLOSE.token);
      expect(
        await open(one, ids.owner, {
          token: token(ids.owner, { typ: 'refresh' }),
        }).closedWith(),
      ).toBe(CLOSE.token);
      expect(
        await open(one, ids.owner, {
          token: token(ids.owner, { expiresIn: -10 }),
        }).closedWith(),
      ).toBe(CLOSE.token);
    });

    it('refuses a token whose session was ended with 4402', async () => {
      db.sessions.set('s-live', ids.owner);
      await open(one, ids.owner, {
        token: token(ids.owner, { sid: 's-live' }),
      }).ready();
      expect(
        await open(one, ids.owner, {
          token: token(ids.owner, { sid: 's-gone' }),
        }).closedWith(),
      ).toBe(CLOSE.session);
    });

    it('refuses an origin the API does not allow before the upgrade', async () => {
      const page = open(one, ids.owner, { origin: 'https://evil.example' });
      await page.until(() => page.failed || page.closed, 2_000, 'the refusal');
      expect(page.opened).toBe(false);
    });
  });

  describe('a shared chat', () => {
    it('shows who is here to everyone, across copies, and drops whoever leaves', async () => {
      const noether = open(one, ids.owner);
      await noether.ready();
      const gauss = open(two, ids.participant);
      await gauss.ready();
      const both = (event: Record<string, unknown>) =>
        (event.people as unknown[]).length === 2;
      await noether.next('presence', 2_000, both);
      await gauss.next('presence', 2_000, both);
      gauss.close();
      await noether.until(() => {
        const last = noether.saw('presence').at(-1);
        return last && (last.people as unknown[]).length === 1;
      });
    });

    it('tells the others who is typing, never the text, never themselves, and not a reader', async () => {
      const noether = open(one, ids.owner);
      const gauss = open(two, ids.participant);
      const sofia = open(one, ids.viewer);
      await Promise.all([noether.ready(), gauss.ready(), sofia.ready()]);
      gauss.send({ type: 'typing', text: 'secret draft' });
      const typing = await noether.next('typing');
      expect(typing).toEqual({
        type: 'typing',
        user_id: ids.participant,
        name: 'Carl Friedrich Gauss',
      });
      sofia.send({ type: 'typing' });
      await sleep(150);
      expect(noether.saw('typing')).toHaveLength(1);
      expect(gauss.saw('typing')).toHaveLength(0);
    });

    it('sends a route’s events to everyone in the chat on every copy, and nothing to another chat', async () => {
      const noether = open(one, ids.owner);
      const gauss = open(two, ids.participant);
      const riemann = open(two, ids.stranger, { chat: ids.otherChat });
      await Promise.all([noether.ready(), gauss.ready(), riemann.ready()]);
      one.events.chatUpdated({
        id: ids.chat,
        title: 'Invariant theory',
        project_id: ids.project,
        updated_at: new Date(),
      });
      one.events.panel(ids.chat, CODE_ID, 'created', ids.owner, {
        title: 'Code',
      });
      expect(await gauss.next('chat.updated')).toMatchObject({
        chat: { title: 'Invariant theory' },
      });
      expect(await gauss.next('panel.changed')).toMatchObject({
        panel_id: CODE_ID,
        change: 'created',
      });
      await noether.next('panel.changed');
      await sleep(100);
      expect(riemann.saw('chat.updated')).toHaveLength(0);
      expect(riemann.saw('panel.changed')).toHaveLength(0);
    });

    it('gives someone who opens the chat part way through a reply where it stands, on any copy, and nothing once it has finished', async () => {
      const noether = open(one, ids.owner);
      await noether.ready();
      for (const event of [
        { type: 'reply.started', asked_by: { name: 'Emmy Noether' } },
        { type: 'reply.fusion', drafts: [{ label: 'A' }], writer: {} },
        { type: 'reply.draft', label: 'A', offset: 0, delta: 'A draft ' },
        { type: 'reply.draft', label: 'A', offset: 8, delta: 'so far' },
      ])
        one.events.chat(ids.chat, {
          ...event,
          user_message_id: 'q-live',
          except: 'conn-asker',
        });
      await noether.next('reply.draft');
      // Gauss opens the chat on the other copy while the drafts are still being written.
      const gauss = open(two, ids.participant);
      await gauss.ready();
      expect(await gauss.next('reply.started')).toMatchObject({
        user_message_id: 'q-live',
      });
      await gauss.next('reply.fusion');
      expect(await gauss.next('reply.draft')).toMatchObject({
        label: 'A',
        offset: 0,
        delta: 'A draft so far',
      });
      one.events.chat(ids.chat, {
        type: 'reply.finished',
        user_message_id: 'q-live',
        message: null,
        outcome: 'stopped',
      });
      await gauss.next('reply.finished');
      const sofia = open(two, ids.viewer);
      await sofia.ready();
      await sleep(150);
      expect(sofia.saw('reply.started')).toHaveLength(0);
      expect(sofia.saw('reply.draft')).toHaveLength(0);
    });

    it('stops a person removed from the chat at once: their connection closes and they hear nothing more', async () => {
      const noether = open(one, ids.owner);
      const gauss = open(two, ids.participant);
      await Promise.all([noether.ready(), gauss.ready()]);
      db.chats[0].participants = [ids.owner];
      one.events.recheck({ chatId: ids.chat });
      expect(await gauss.closedWith()).toBe(CLOSE.access);
      one.events.chat(ids.chat, {
        type: 'reply.text',
        user_message_id: 'm',
        offset: 0,
        delta: 'after',
      });
      await noether.next('reply.text');
      await sleep(100);
      expect(gauss.saw('reply.text')).toHaveLength(0);
      expect(await open(two, ids.participant).closedWith()).toBe(CLOSE.missing);
    });

    it('closes the connections of an ended session, wherever they are', async () => {
      db.sessions.set('s1', ids.participant);
      const gauss = open(two, ids.participant, {
        token: token(ids.participant, { sid: 's1' }),
      });
      await gauss.ready();
      db.sessions.delete('s1');
      one.events.recheck({ sessionId: 's1' });
      expect(await gauss.closedWith()).toBe(CLOSE.session);
    });

    it('closes when the token expires, unless the page sent a fresh one', async () => {
      const short = open(one, ids.owner, {
        token: token(ids.owner, { expiresIn: 1 }),
      });
      await short.ready();
      const renewed = open(one, ids.participant, {
        token: token(ids.participant, { expiresIn: 1 }),
      });
      await renewed.ready();
      renewed.send({
        type: 'auth',
        token: token(ids.participant, { expiresIn: 600 }),
      });
      expect(await short.closedWith(2_500)).toBe(CLOSE.token);
      await sleep(200);
      expect(renewed.closed).toBeNull();
      const stolen = open(one, ids.viewer);
      await stolen.ready();
      stolen.send({ type: 'auth', token: token(ids.owner) });
      expect(await stolen.closedWith()).toBe(CLOSE.token);
    });

    it('tells everyone a chat was deleted, then closes', async () => {
      const gauss = open(two, ids.participant);
      await gauss.ready();
      one.events.chatDeleted(ids.chat);
      await gauss.next('chat.deleted');
      expect(await gauss.closedWith()).toBe(CLOSE.missing);
    });

    it('catches a reconnecting page up on the messages after its newest, oldest first', async () => {
      const at = (s: number) => new Date(Date.UTC(2026, 10, 12, 9, 0, s));
      db.messages.push(
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000001',
          chat_id: ids.chat,
          role: 'user',
          content: 'one',
          created_at: at(1),
        },
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000002',
          chat_id: ids.chat,
          role: 'assistant',
          content: 'two',
          created_at: at(2),
        },
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000003',
          chat_id: ids.chat,
          role: 'user',
          content: 'three',
          created_at: at(3),
        },
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000009',
          chat_id: ids.otherChat,
          role: 'user',
          content: 'elsewhere',
          created_at: at(4),
        },
      );
      const page = open(one, ids.participant);
      await page.ready({ after: 'aaaaaaaa-0000-4000-8000-000000000001' });
      const catchup = await page.next('catchup');
      expect(
        (catchup.messages as { content: string }[]).map((m) => m.content),
      ).toEqual(['two', 'three']);
      expect(catchup.complete).toBe(true);
      const fresh = open(two, ids.owner);
      await fresh.ready({ since: at(2).toISOString() });
      expect(
        ((await fresh.next('catchup')).messages as { content: string }[]).map(
          (m) => m.content,
        ),
      ).toEqual(['three']);
    });

    it('closes a page that floods with 4429, and garbage with 4400', async () => {
      const flood = open(one, ids.participant);
      await flood.ready();
      for (let i = 0; i < 400; i += 1) flood.send({ type: 'nothing' });
      expect(await flood.closedWith()).toBe(CLOSE.rate);
      const garbage = open(one, ids.owner);
      await garbage.ready();
      garbage.ws.send('not json');
      expect(await garbage.closedWith()).toBe(CLOSE.protocol);
    });
  });

  describe('a note edited together', () => {
    it('seeds a note that was never shared from its newest version, once, whichever copy opens it first', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await Promise.all([a.page.ready(), b.page.ready()]);
      await Promise.all([a.join(), b.join()]);
      const doc = readNote(a.doc.getXmlFragment(NOTE_FIELD)) as {
        content: { type: string }[];
      };
      expect(doc.content.map((node) => node.type)).toEqual([
        'heading',
        'paragraph',
      ]);
      expect(a.text()).toContain('Hilbert');
      expect(JSON.stringify(doc)).toContain(
        '{"type":"inlineMath","attrs":{"latex":"k[V]^G"}}',
      );
      expect(b.text()).toBe(a.text());
      expect(db.yjsUpdates.filter((u) => u.created_by === null)).toHaveLength(
        1,
      );
    });

    it('carries one person’s typing to the other across copies, stores it, and saves it as a version credited to them', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await Promise.all([a.page.ready(), b.page.ready()]);
      await a.join();
      await b.join();
      const heading = b.doc.getXmlFragment(NOTE_FIELD).get(0) as Y.XmlElement;
      (heading.get(0) as Y.XmlText).insert(7, '’s basis theorem');
      await a.page.until(
        () => a.text().includes('Hilbert’s basis theorem'),
        2_000,
        'the change on the other copy',
      );
      await sleep(600);
      expect(db.yjsUpdates.some((u) => u.created_by === ids.participant)).toBe(
        true,
      );
      const newest = db.versions.filter((v) => v.panel_id === NOTE_ID).at(-1)!;
      expect(newest.version_number).toBe(2);
      expect(newest.created_by).toBe(ids.participant);
      expect(String(newest.content)).toContain('Hilbert’s basis theorem');
      await a.page.next(
        'panel.changed',
        2_000,
        (event) => event.change === 'saved',
      );
    });

    it('rewrites the open version while several people type, and seals one with "Save a version"', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      const b = new NotePage(open(one, ids.participant), NOTE_ID);
      await Promise.all([a.page.ready(), b.page.ready()]);
      await a.join();
      await b.join();
      const text = () =>
        (a.doc.getXmlFragment(NOTE_FIELD).get(1) as Y.XmlElement).get(
          0,
        ) as Y.XmlText;
      text().insert(0, 'A: ');
      await sleep(250);
      (
        (b.doc.getXmlFragment(NOTE_FIELD).get(1) as Y.XmlElement).get(
          0,
        ) as Y.XmlText
      ).insert(0, 'B: ');
      await sleep(250);
      const notes = () => db.versions.filter((v) => v.panel_id === NOTE_ID);
      expect(notes()).toHaveLength(2);
      expect(notes()[1]).toMatchObject({
        created_by: ids.owner,
        is_current: true,
      });
      // Both typed into the open version: it keeps them both, the person it is credited to first.
      expect(notes()[1].contributors).toEqual([ids.owner, ids.participant]);
      expect(db.panels[0].last_modified_by).toBe(ids.participant);
      const sealed = await one.docs.checkpoint(
        NOTE_ID,
        ids.chat,
        ids.participant,
      );
      expect(sealed).toMatchObject({ version_open: false });
      text().insert(0, 'C: ');
      await sleep(250);
      expect(notes()).toHaveLength(3);
      expect(notes()[2]).toMatchObject({
        is_current: true,
        created_by: ids.owner,
      });
    });

    it('applies nothing a reader sends, and tells them why', async () => {
      const reader = new NotePage(open(one, ids.viewer), NOTE_ID);
      await reader.page.ready();
      await reader.join();
      const before = db.yjsUpdates.length;
      (reader.doc.getXmlFragment(NOTE_FIELD).get(0) as Y.XmlElement).insert(0, [
        new Y.XmlText('vandalism'),
      ]);
      await reader.page.next(
        'doc.refused',
        2_000,
        (event) => event.reason === 'read_only',
      );
      const watcher = new NotePage(open(two, ids.owner), NOTE_ID);
      await watcher.page.ready();
      await watcher.join();
      expect(watcher.text()).not.toContain('vandalism');
      expect(db.yjsUpdates.length).toBe(before);
    });

    it('refuses a change larger than the limit, and keeps the note as it was', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      await a.page.ready();
      await a.join();
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('x'.repeat(MAX_UPDATE_BYTES + 10))]);
      a.doc.getXmlFragment(NOTE_FIELD).insert(0, [paragraph]);
      const refused = await a.page.next('doc.refused', 3_000);
      expect(refused).toMatchObject({ reason: 'too_large', panel_id: NOTE_ID });
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await b.page.ready();
      await b.join();
      expect(b.text()).not.toContain('xxxx');
    });

    it('opens a note together only when the chat owner’s plan includes collaboration, and closes it when the plan stops', async () => {
      collaborators.clear();
      const a = open(one, ids.owner);
      expect(await a.ready()).toMatchObject({ live_notes: false });
      a.send({ type: 'doc.join', panel_id: NOTE_ID });
      expect(await a.next('doc.refused')).toMatchObject({ reason: 'plan' });
      collaborators.add(ids.owner);
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await b.page.ready();
      await b.join();
      collaborators.clear();
      two.events.recheck({ chatId: ids.chat });
      expect(await b.page.next('doc.refused')).toMatchObject({
        reason: 'plan',
      });
      await b.page.next('live_notes');
    });

    it('refuses to open together a panel that is neither a note nor code', async () => {
      const a = open(one, ids.owner);
      await a.ready();
      a.send({ type: 'doc.join', panel_id: GRAPH_ID });
      expect(await a.next('doc.refused')).toMatchObject({ reason: 'not_note' });
    });

    it('edits a code panel together: its source as shared text and its language beside it, saved as a code version', async () => {
      const a = new NotePage(open(one, ids.owner), CODE_ID);
      const b = new NotePage(open(two, ids.participant), CODE_ID);
      await Promise.all([a.page.ready(), b.page.ready()]);
      await a.join();
      await b.join();
      a.doc.transact(() => {
        a.doc.getText(CODE_FIELD).insert(0, 'def gcd(a, b):\n    return a\n');
        a.doc.getMap(CODE_META).set('language', 'python');
      });
      await b.page.until(
        () => b.doc.getText(CODE_FIELD).toJSON().includes('def gcd'),
        2_000,
        'the source on the other copy',
      );
      b.doc.getText(CODE_FIELD).insert(15, '\n    while b: a, b = b, a % b');
      await a.page.until(
        () => a.doc.getText(CODE_FIELD).toJSON().includes('while b'),
        2_000,
        'the other person’s line',
      );
      await sleep(600);
      const newest = db.versions.filter((v) => v.panel_id === CODE_ID).at(-1)!;
      const saved = JSON.parse(String(newest.content)) as Record<
        string,
        unknown
      >;
      expect(saved).toEqual({
        format: 'axya.code',
        version: 1,
        language: 'python',
        source: 'def gcd(a, b):\n\n    while b: a, b = b, a % b    return a\n',
      });
    });

    it('passes on cursors rebuilt by the server: the name from the account, a selection, and nothing else, and nobody can move another’s', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await Promise.all([a.page.ready(), b.page.ready()]);
      await a.join();
      await b.join();
      const position = {
        type: { client: 1, clock: 2 },
        tname: null,
        item: { client: 3, clock: 4 },
        assoc: 0,
      };
      b.sendAwareness([
        [
          b.doc.clientID,
          1,
          JSON.stringify({
            user: { name: 'Isaac Newton', color: 'red' },
            cursor: { anchor: position, head: position },
            script: '<img onerror=alert(1)>',
          }),
        ],
      ]);
      const seen = await a.page.until(() =>
        a.awareness().find(([client]) => client === b.doc.clientID),
      );
      expect(seen[2]).toEqual({
        user: { id: ids.participant, name: 'Carl Friedrich Gauss' },
        cursor: {
          anchor: {
            type: { client: 1, clock: 2 },
            item: { client: 3, clock: 4 },
            assoc: 0,
          },
          head: {
            type: { client: 1, clock: 2 },
            item: { client: 3, clock: 4 },
            assoc: 0,
          },
        },
      });
      a.page.binary.length = 0;
      a.sendAwareness([[a.doc.clientID, 1, JSON.stringify({ cursor: null })]]);
      b.sendAwareness([[a.doc.clientID, 9, JSON.stringify({ cursor: null })]]);
      b.sendAwareness([[b.doc.clientID, 2, 'x'.repeat(5_000)]]);
      await sleep(200);
      expect(
        b
          .awareness()
          .filter(
            ([client, clock]) => client === a.doc.clientID && clock === 9,
          ),
      ).toHaveLength(0);
      b.page.close();
      await a.page.until(
        () =>
          a
            .awareness()
            .find(
              ([client, , state]) =>
                client === b.doc.clientID && state === null,
            ),
        2_000,
        'the cursor to go',
      );
    });

    it('stores every change as it arrives, folds them into a snapshot, and reads the same note back', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      await a.page.ready();
      await a.join();
      const text = (
        a.doc.getXmlFragment(NOTE_FIELD).get(1) as Y.XmlElement
      ).get(0) as Y.XmlText;
      for (const word of ['Gordan ', 'and ', 'Noether ']) {
        text.insert(0, word);
        await sleep(20);
      }
      await sleep(200);
      expect(db.yjsUpdates.length).toBeGreaterThanOrEqual(4);
      await one.persistence.compact(`panel:${NOTE_ID}`);
      expect(db.yjsUpdates).toHaveLength(0);
      expect(db.yjsDocuments).toHaveLength(1);
      const stored = await one.persistence.read(`panel:${NOTE_ID}`);
      const copy = new Y.Doc();
      Y.applyUpdate(copy, stored.state!);
      expect(copy.getXmlFragment(NOTE_FIELD).toJSON()).toBe(a.text());
    });

    it('brings a note changed while it was not shared up to date from its versions, and keeps a note whose versions lag', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      await a.page.ready();
      await a.join();
      a.page.close();
      await sleep(300);
      db.versions.push({
        id: 'v-later',
        panel_id: NOTE_ID,
        version_number: 9,
        content: JSON.stringify({
          format: 'axya.note',
          version: 1,
          doc: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'Written while it was not shared.' },
                ],
              },
            ],
          },
        }),
        created_at: new Date(Date.now() + 60_000),
        created_by: ids.participant,
        is_current: true,
        is_diff: false,
      });
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await b.page.ready();
      await b.join();
      expect(b.text()).toBe(
        '<paragraph>Written while it was not shared.</paragraph>',
      );
    });

    it('replaces the note for everyone when a version is restored', async () => {
      const a = new NotePage(open(one, ids.owner), NOTE_ID);
      const b = new NotePage(open(two, ids.participant), NOTE_ID);
      await Promise.all([a.page.ready(), b.page.ready()]);
      await a.join();
      await b.join();
      await one.docs.replace(
        NOTE_ID,
        {
          format: 'axya.note',
          version: 1,
          doc: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: 'Restored.' }],
              },
            ],
          },
        },
        ids.owner,
      );
      await b.page.until(
        () => b.text() === '<paragraph>Restored.</paragraph>',
        2_000,
        'the restore on the other copy',
      );
      await a.page.until(
        () => a.text() === '<paragraph>Restored.</paragraph>',
        2_000,
        'the restore on the same copy',
      );
    });
  });
});

describe('a note as a shared document', () => {
  it('reads back exactly what was written, marks, attributes, and formulas included', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: 'Noether’s theorem' }],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'A ' },
            {
              type: 'text',
              text: 'symmetry',
              marks: [{ type: 'italic' }, { type: 'bold' }],
            },
            { type: 'text', text: ' gives a ' },
            {
              type: 'text',
              text: 'conserved quantity',
              marks: [
                {
                  type: 'link',
                  attrs: {
                    href: 'https://arxiv.org/abs/physics/0503066',
                    target: '_blank',
                  },
                },
              ],
            },
            { type: 'text', text: ': ' },
            {
              type: 'inlineMath',
              attrs: { latex: '\\partial_\\mu j^\\mu = 0' },
            },
          ],
        },
        { type: 'blockMath', attrs: { latex: 'Q = \\int j^0 \\, d^3x' } },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'time and energy' }],
                },
              ],
            },
          ],
        },
      ],
    };
    const ydoc = new Y.Doc();
    writeNote(ydoc.getXmlFragment(NOTE_FIELD), doc);
    expect(readNote(ydoc.getXmlFragment(NOTE_FIELD))).toEqual(doc);
  });

  it('stores marks and attributes as the editor’s binding does', () => {
    const ydoc = new Y.Doc();
    writeNote(ydoc.getXmlFragment(NOTE_FIELD), {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { textAlign: null },
          content: [{ type: 'text', text: 'x', marks: [{ type: 'bold' }] }],
        },
      ],
    });
    const paragraph = ydoc.getXmlFragment(NOTE_FIELD).get(0) as Y.XmlElement;
    expect(paragraph.getAttributes()).toEqual({});
    expect((paragraph.get(0) as Y.XmlText).toDelta()).toEqual([
      { insert: 'x', attributes: { bold: {} } },
    ]);
  });
});

describe('the panel routes on a note edited together', () => {
  const setup = (collaborators: Set<string>) => {
    const db = memoryDatabase();
    const docs = {
      checkpoint: jest
        .fn()
        .mockResolvedValue({ version_number: 2, version_open: false }),
      replace: jest.fn().mockResolvedValue(undefined),
      forget: jest.fn(),
    };
    const events = { panel: jest.fn() };
    const controller = new PanelsController(
      new PanelsService(db.prisma),
      db.prisma,
      {} as never,
      events as never,
      docs as never,
    );
    controller.plans = fakePlans(collaborators);
    return { db, docs, events, controller };
  };
  const content = {
    format: 'axya.note',
    version: 1,
    doc: { type: 'doc', content: [{ type: 'paragraph' }] },
  };

  it('refuses a plain save, seals the shared document for "Save a version", and pushes a restore into it', async () => {
    const { controller, docs, events } = setup(new Set([ids.owner]));
    await expect(
      controller.updateContent(ids.participant, NOTE_ID, { content }),
    ).rejects.toMatchObject({ response: { code: 'live' } });
    await expect(
      controller.updateContent(ids.participant, NOTE_ID, {
        content,
        checkpoint: true,
      }),
    ).resolves.toMatchObject({ version_open: false });
    expect(docs.checkpoint).toHaveBeenCalledWith(
      NOTE_ID,
      ids.chat,
      ids.participant,
    );
    await controller.restoreVersion(ids.participant, NOTE_ID, 'v1');
    expect(docs.replace).toHaveBeenCalledWith(
      NOTE_ID,
      expect.objectContaining({ format: 'axya.note' }),
      ids.participant,
    );
    expect(events.panel).toHaveBeenCalledWith(
      ids.chat,
      NOTE_ID,
      'restored',
      ids.participant,
      expect.any(Object),
    );
  });

  it('saves as before, and tells the chat, when the owner’s plan does not include collaboration', async () => {
    const { controller, docs, events } = setup(new Set());
    const saved = await controller.updateContent(ids.participant, NOTE_ID, {
      content,
    });
    expect(saved.version_number).toBe(2);
    expect(docs.checkpoint).not.toHaveBeenCalled();
    expect(events.panel).toHaveBeenCalledWith(
      ids.chat,
      NOTE_ID,
      'saved',
      ids.participant,
      expect.objectContaining({ version_number: 2 }),
    );
  });

  it('keeps one open version while several people type, and starts a new one after a pause or a seal', () => {
    const now = new Date();
    const open = {
      created_by: 'noether',
      created_at: new Date(now.getTime() - 60_000),
      is_current: true,
    };
    expect(sharedSaveTarget(open, now)).toBe('in-place');
    expect(
      sharedSaveTarget(
        { ...open, created_at: new Date(now.getTime() - VERSION_PAUSE_MS) },
        now,
      ),
    ).toBe('new');
    expect(sharedSaveTarget({ ...open, is_current: false }, now)).toBe('new');
    expect(sharedSaveTarget(null, now)).toBe('new');
  });
});

describe('a reply told to the rest of the chat', () => {
  it('goes out in order, question first, text with its offsets, the stored reply last, and never to the asker’s own connection', async () => {
    const db = memoryDatabase();
    db.messages.push(
      {
        id: 'q-1',
        chat_id: ids.chat,
        role: 'user',
        content: 'Why?',
        created_at: new Date(),
      },
      {
        id: 'r-1',
        chat_id: ids.chat,
        role: 'assistant',
        content: 'Because.',
        created_at: new Date(),
      },
    );
    // The question's row is slow to read, as a database can be.
    const read = db.mocks.message.findUnique.getMockImplementation()!;
    db.mocks.message.findUnique.mockImplementation(
      (args: { where: { id: string } }) =>
        sleep(args.where.id === 'q-1' ? 80 : 0).then(
          () => read(args) as unknown,
        ),
    );
    const events = new LiveEvents(db.prisma);
    const sent: Record<string, unknown>[] = [];
    events.bind((header) => {
      if (header.kind === 'chat') sent.push(header.event);
    });
    const relay = (await events.replyRelay({
      chatId: ids.chat,
      userId: ids.owner,
      except: 'conn-asker',
      clientMessageId: 'c-1',
    }))!;
    relay.event({
      type: 'meta',
      user_message_id: 'q-1',
      regenerate_of: null,
      parent_message_id: 'q-1',
      model_name: 'Local',
    });
    relay.event({ type: 'sources', sources: [] });
    relay.event({ type: 'text', delta: 'Be' });
    relay.event({ type: 'text', delta: 'cause.' });
    relay.event({ type: 'done', assistant_message: { id: 'r-1' } });
    await sleep(200);
    expect(sent.map((event) => event.type)).toEqual([
      'message.created',
      'reply.started',
      'reply.sources',
      'reply.text',
      'reply.finished',
    ]);
    expect(sent[1]).toMatchObject({
      asked_by: { user_id: ids.owner, name: 'Emmy Noether' },
    });
    expect(sent[3]).toMatchObject({ offset: 0, delta: 'Because.' });
    expect(sent.every((event) => event.except === 'conn-asker')).toBe(true);
  });
});
