/**
 * What can be notified, in one place: each kind, the preference category it belongs to, how it ranks among unread rows, and each category's default channels. Pure, so the service, the settings route, the mail, and the tests read the same table.
 */

export const CATEGORIES = [
  'sharing',
  'mentions',
  'messages',
  'comments',
  'papers',
  'library',
  'runs',
  'review',
  'plan',
  'trash',
  'security',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CHANNELS = ['in_app', 'email', 'push'] as const;
export type Channel = (typeof CHANNELS)[number];
export type ChannelSet = Record<Channel, boolean>;

export const KINDS = {
  'project.added': 'sharing',
  'project.invited': 'sharing',
  'project.role_changed': 'sharing',
  'project.removed': 'sharing',
  'chat.added': 'sharing',
  'chat.invited': 'sharing',
  'chat.removed': 'sharing',
  'chat.mention': 'mentions',
  'chat.message': 'messages',
  'pdf.comment': 'comments',
  'pdf.reply': 'comments',
  'paper.ready': 'papers',
  'paper.failed': 'papers',
  'recording.ready': 'papers',
  'recording.failed': 'papers',
  'source.ready': 'papers',
  'source.failed': 'papers',
  'library.matched': 'library',
  'run.finished': 'runs',
  'run.failed': 'runs',
  'research.finished': 'runs',
  'cards.due': 'review',
  'plan.near': 'plan',
  'plan.reached': 'plan',
  'plan.student_ending': 'plan',
  'trash.expiring': 'trash',
  'security.sign_in': 'security',
  'security.two_factor': 'security',
  'security.sessions_ended': 'security',
  'security.suspended': 'security',
} as const satisfies Record<string, Category>;
export type NotificationKind = keyof typeof KINDS;

export const isKind = (value: unknown): value is NotificationKind =>
  typeof value === 'string' && Object.hasOwn(KINDS, value);
export const isCategory = (value: unknown): value is Category =>
  typeof value === 'string' &&
  (CATEGORIES as readonly string[]).includes(value);

export const categoryOf = (kind: NotificationKind): Category => KINDS[kind];

/** Unread rows sort by this, higher first; read rows are 0. A mention or a security notice outranks a plain message. */
export function rankOf(kind: NotificationKind): number {
  const category = categoryOf(kind);
  if (category === 'security') return 4;
  if (category === 'mentions' || category === 'comments') return 3;
  if (category === 'sharing') return 2;
  return 1;
}

/** Security notices cannot be turned off or muted, and ignore quiet hours and the digest. */
export const LOCKED: ReadonlySet<Category> = new Set(['security']);

/** Where each category goes for someone who never changed it. Push needs this device's permission too, so it is on only where a person would want to be interrupted. */
export const DEFAULT_CHANNELS: Record<Category, ChannelSet> = {
  sharing: { in_app: true, email: true, push: true },
  mentions: { in_app: true, email: true, push: true },
  messages: { in_app: true, email: true, push: false },
  comments: { in_app: true, email: true, push: true },
  papers: { in_app: true, email: false, push: false },
  library: { in_app: true, email: false, push: false },
  runs: { in_app: true, email: false, push: true },
  review: { in_app: true, email: false, push: false },
  plan: { in_app: true, email: true, push: false },
  trash: { in_app: true, email: true, push: false },
  security: { in_app: true, email: true, push: true },
};

/** The words the settings page and the mail use for each category. */
export const CATEGORY_TEXT: Record<
  Category,
  { label: string; description: string }
> = {
  sharing: {
    label: 'Sharing',
    description:
      'You are added to or invited to a project or a chat, your role changes, or you are removed.',
  },
  mentions: {
    label: 'Mentions',
    description: 'Someone writes your @username in a chat you share.',
  },
  messages: {
    label: 'Messages',
    description:
      'Someone writes in a chat you share while you are away from it.',
  },
  comments: {
    label: 'Comments',
    description:
      'Someone comments on your highlight or replies to your comment in a paper.',
  },
  papers: {
    label: 'Papers and recordings',
    description:
      'A paper you brought in has been read, a recording has been transcribed, or one could not be.',
  },
  library: {
    label: 'Library imports',
    description:
      'The papers you imported have been matched with the paper indexes.',
  },
  runs: {
    label: 'Long answers',
    description:
      'A fusion or a research run you started finished while you were in another chat.',
  },
  review: {
    label: 'Card review',
    description:
      'Your flashcards are due for review, at most once a day, in the morning where you are.',
  },
  plan: {
    label: 'Plan limits',
    description:
      'You are near or at a limit of your plan this month, once per month for each limit.',
  },
  trash: {
    label: 'Trash',
    description:
      'Something of yours in the trash will be deleted for good within three days.',
  },
  security: {
    label: 'Security',
    description:
      'A sign-in from a new device, two-factor sign-in turned on or off, and sessions ended.',
  },
};

export const DIGESTS = ['now', 'hourly', 'daily'] as const;
export type Digest = (typeof DIGESTS)[number];
export const isDigest = (value: unknown): value is Digest =>
  typeof value === 'string' && (DIGESTS as readonly string[]).includes(value);
