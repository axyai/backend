import {
  EMAIL_GRACE_MS,
  channelsFor,
  emailDueAt,
  inQuiet,
  localParts,
  mergeChannels,
  quietEnds,
  zonedTime,
} from './notification-rules';
import { excerptOf, mentionedUsernames } from './mentions';

const at = (iso: string) => new Date(iso);

describe('channels', () => {
  it('starts from the defaults, applies what the person changed, and never turns security off', () => {
    expect(channelsFor(null, 'messages')).toEqual({
      in_app: true,
      email: true,
      push: false,
    });
    expect(
      channelsFor(
        { channels: { messages: { email: false, push: true } } },
        'messages',
      ),
    ).toEqual({ in_app: true, email: false, push: true });
    expect(
      channelsFor({ channels: { security: { email: false } } }, 'security'),
    ).toEqual({ in_app: true, email: true, push: true });
    expect(channelsFor(null, 'mentions', false)).toMatchObject({
      email: false,
    });
    expect(channelsFor(null, 'security', false)).toMatchObject({ email: true });
  });

  it('merges a change into what is stored and drops anything it does not know', () => {
    expect(
      mergeChannels(
        { messages: { email: false, junk: 1 }, nope: { email: true } },
        { mentions: { push: false } },
      ),
    ).toEqual({
      messages: { email: false },
      mentions: { push: false },
    });
  });
});

describe('quiet hours in the person’s time zone', () => {
  const night = (zone: string) => ({
    quiet_start: 22 * 60,
    quiet_end: 7 * 60,
    time_zone: zone,
  });

  it('reads the window in the person’s own zone, across midnight', () => {
    // 13:30 UTC is 22:30 in Tokyo (quiet) and 08:30 in New York (not quiet).
    expect(inQuiet(night('Asia/Tokyo'), at('2026-11-12T13:30:00Z'))).toBe(true);
    expect(inQuiet(night('America/New_York'), at('2026-11-12T13:30:00Z'))).toBe(
      false,
    );
    // 05:00 UTC is 06:00 in Berlin (quiet, after midnight) and 18:00 in Auckland (not quiet).
    expect(inQuiet(night('Europe/Berlin'), at('2026-11-12T05:00:00Z'))).toBe(
      true,
    );
    expect(inQuiet(night('Pacific/Auckland'), at('2026-11-12T05:00:00Z'))).toBe(
      false,
    );
    expect(
      inQuiet(
        { quiet_start: 9 * 60, quiet_end: 17 * 60, time_zone: 'UTC' },
        at('2026-11-12T12:00:00Z'),
      ),
    ).toBe(true);
    expect(
      inQuiet(
        { quiet_start: null, quiet_end: null },
        at('2026-11-12T12:00:00Z'),
      ),
    ).toBe(false);
  });

  it('knows when the window ends, the same night or the next morning', () => {
    expect(
      quietEnds(night('Asia/Tokyo'), at('2026-11-12T13:30:00Z')).toISOString(),
    ).toBe('2026-11-12T22:00:00.000Z');
    expect(
      quietEnds(
        night('Europe/Berlin'),
        at('2026-11-12T05:00:00Z'),
      ).toISOString(),
    ).toBe('2026-11-12T06:00:00.000Z');
    const awake = at('2026-11-12T12:00:00Z');
    expect(quietEnds(night('Europe/Berlin'), awake)).toBe(awake);
  });

  it('turns a wall-clock time into the right moment on a day the clocks change', () => {
    // New York moved from daylight time to standard time on 1 November 2026.
    expect(
      zonedTime(2026, 10, 31, 8 * 60, 'America/New_York').toISOString(),
    ).toBe('2026-10-31T12:00:00.000Z');
    expect(
      zonedTime(2026, 11, 2, 8 * 60, 'America/New_York').toISOString(),
    ).toBe('2026-11-02T13:00:00.000Z');
    expect(
      localParts(at('2026-11-12T23:30:00Z'), 'Asia/Kolkata'),
    ).toMatchObject({ day: 13, minutes: 5 * 60 });
  });
});

describe('when mail is due', () => {
  const now = at('2026-11-12T13:10:00Z');

  it('sends at once (after the grace), at the next hour, or the next morning at eight in the person’s zone', () => {
    expect(emailDueAt({ digest: 'now' }, 'messages', now).getTime()).toBe(
      now.getTime() + EMAIL_GRACE_MS,
    );
    expect(
      emailDueAt({ digest: 'hourly' }, 'messages', now).toISOString(),
    ).toBe('2026-11-12T14:00:00.000Z');
    // 13:10 UTC is 22:10 in Tokyo, so the next eight o'clock there is tomorrow.
    expect(
      emailDueAt(
        { digest: 'daily', time_zone: 'Asia/Tokyo' },
        'messages',
        now,
      ).toISOString(),
    ).toBe('2026-11-12T23:00:00.000Z');
    // 13:10 UTC is 05:10 in Los Angeles, so it is today at eight.
    expect(
      emailDueAt(
        { digest: 'daily', time_zone: 'America/Los_Angeles' },
        'messages',
        now,
      ).toISOString(),
    ).toBe('2026-11-12T16:00:00.000Z');
  });

  it('waits until quiet hours end, and never holds a security notice', () => {
    const quietTokyo = {
      digest: 'hourly',
      quiet_start: 22 * 60,
      quiet_end: 7 * 60,
      time_zone: 'Asia/Tokyo',
    };
    expect(emailDueAt(quietTokyo, 'messages', now).toISOString()).toBe(
      '2026-11-12T22:00:00.000Z',
    );
    expect(emailDueAt(quietTokyo, 'security', now)).toBe(now);
  });
});

describe('mentions', () => {
  it('finds @usernames, not addresses or code', () => {
    expect(
      mentionedUsernames(
        '@gauss and (@Riemann.) wrote to euler@example.org, see `@noether` and ```\n@poincare\n```',
      ),
    ).toEqual(['gauss', 'riemann']);
    expect(mentionedUsernames('no one here')).toEqual([]);
    expect(mentionedUsernames('@a @b @c', 2)).toEqual(['a', 'b']);
  });

  it('cuts an excerpt at a word, with an ellipsis', () => {
    expect(excerptOf('one  two\nthree')).toBe('one two three');
    expect(excerptOf('word '.repeat(60), 30)).toMatch(
      /^(word ){4,5}?word…$|…$/,
    );
    expect(excerptOf('word '.repeat(60), 30).length).toBeLessThanOrEqual(30);
  });
});
