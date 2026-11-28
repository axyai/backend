import { LiveReplies, MAX_TEXT, STALE_MS } from './live-replies';

const Q = 'q-1';
const started = {
  type: 'reply.started',
  user_message_id: Q,
  asked_by: { user_id: 'u', name: 'Emmy Noether' },
  except: 'conn-asker',
};

describe('the replies being written, for someone who joins late', () => {
  it('gives a late joiner the start, the sources, and the text so far as one piece from offset 0', () => {
    const replies = new LiveReplies();
    replies.note('chat', started);
    replies.note('chat', {
      type: 'reply.sources',
      user_message_id: Q,
      sources: [{ label: 'Source 1' }],
    });
    replies.note('chat', {
      type: 'reply.text',
      user_message_id: Q,
      offset: 0,
      delta: 'Hilbert',
    });
    replies.note('chat', {
      type: 'reply.text',
      user_message_id: Q,
      offset: 7,
      delta: ' proved it.',
    });
    const events = replies.replay('chat');
    expect(events.map((event) => event.type)).toEqual([
      'reply.started',
      'reply.sources',
      'reply.text',
    ]);
    // The asker's connection is left out of the original, not of the replay: the asker may be the one who reloaded.
    expect(events[0]).not.toHaveProperty('except');
    expect(events[2]).toEqual({
      type: 'reply.text',
      user_message_id: Q,
      offset: 0,
      delta: 'Hilbert proved it.',
    });
    expect(replies.replay('another chat')).toEqual([]);
  });

  it('gives a fusion as it stands: who drafts, each lane so far, the lanes that ended, and the final model once it writes', () => {
    const replies = new LiveReplies();
    // A fusion's first event can overtake the reply's own start, which waits on a database read.
    replies.note('chat', {
      type: 'reply.fusion',
      user_message_id: Q,
      drafts: [{ label: 'A' }, { label: 'B' }],
      writer: { model: 'w' },
    });
    replies.note('chat', started);
    replies.note('chat', {
      type: 'reply.draft',
      user_message_id: Q,
      label: 'A',
      offset: 0,
      delta: 'First ',
    });
    replies.note('chat', {
      type: 'reply.draft',
      user_message_id: Q,
      label: 'B',
      offset: 0,
      delta: 'Second',
    });
    replies.note('chat', {
      type: 'reply.draft',
      user_message_id: Q,
      label: 'A',
      offset: 6,
      delta: 'draft.',
    });
    replies.note('chat', {
      type: 'reply.draft_end',
      user_message_id: Q,
      label: 'A',
      status: 'complete',
      claims: 3,
    });
    let events = replies.replay('chat');
    expect(events.map((event) => [event.type, event.label ?? null])).toEqual([
      ['reply.started', null],
      ['reply.fusion', null],
      ['reply.draft', 'A'],
      ['reply.draft_end', 'A'],
      ['reply.draft', 'B'],
    ]);
    expect(events[2]).toMatchObject({ offset: 0, delta: 'First draft.' });
    expect(events[4]).toMatchObject({ offset: 0, delta: 'Second' });

    replies.note('chat', {
      type: 'reply.fusing',
      user_message_id: Q,
      mode: 'fused',
      writer: { model: 'w' },
    });
    replies.note('chat', {
      type: 'reply.text',
      user_message_id: Q,
      offset: 0,
      delta: 'Fused.',
    });
    events = replies.replay('chat');
    expect(events.map((event) => event.type).slice(-2)).toEqual([
      'reply.fusing',
      'reply.text',
    ]);
  });

  it('forgets a reply when it finishes, and one nobody has written to for ten minutes', () => {
    let now = 1_000;
    const replies = new LiveReplies(() => now);
    replies.note('chat', started);
    replies.note('chat', {
      type: 'reply.finished',
      user_message_id: Q,
      message: { id: 'r' },
    });
    expect(replies.replay('chat')).toEqual([]);
    expect(replies.size).toBe(0);

    replies.note('chat', started);
    replies.note('chat', { ...started, user_message_id: 'q-2' });
    now += STALE_MS + 1;
    replies.note('chat', {
      type: 'reply.text',
      user_message_id: 'q-2',
      offset: 0,
      delta: 'still going',
    });
    expect(replies.replay('chat').map((e) => e.user_message_id)).toEqual([
      'q-2',
      'q-2',
    ]);
    now += STALE_MS + 1;
    replies.sweep();
    expect(replies.size).toBe(0);
  });

  it('ignores what is not a reply, a piece that leaves a gap, and text past its limit', () => {
    const replies = new LiveReplies();
    replies.note('chat', { type: 'message.created', message: { id: 'm' } });
    replies.note('chat', {
      type: 'reply.text',
      offset: 0,
      delta: 'no question',
    });
    expect(replies.size).toBe(0);
    replies.note('chat', started);
    replies.note('chat', {
      type: 'reply.text',
      user_message_id: Q,
      offset: 5,
      delta: 'late',
    });
    expect(replies.replay('chat')).toHaveLength(1);
    replies.note('chat', {
      type: 'reply.text',
      user_message_id: Q,
      offset: 0,
      delta: 'x'.repeat(MAX_TEXT + 10),
    });
    expect(String(replies.replay('chat')[1].delta)).toHaveLength(MAX_TEXT);
  });
});
