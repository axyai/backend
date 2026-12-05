/**
 * The words of notification mail: one row as a short message, several as a digest grouped by category, each with a link to the place in the app and an unsubscribe link per category that works without signing in. Everything a person typed (a chat title, a message's excerpt, a name) is escaped. Plain text and HTML say the same thing.
 */
import { escapeHtml } from '../common/email/mail-delivery';
import {
  primaryButton,
  wrapEmailTemplate,
} from '../common/email/email-template';
import {
  CATEGORIES,
  CATEGORY_TEXT,
  LOCKED,
  type Category,
} from './notification-kinds';

export interface MailRow {
  category: string;
  title: string;
  excerpt: string | null;
  link: string | null;
  actorName: string | null;
  occurred_at: Date;
}

const sentence = (row: MailRow) =>
  row.actorName
    ? `${row.actorName} ${row.title}`
    : row.title.charAt(0).toUpperCase() + row.title.slice(1);

export interface BuiltMail {
  subject: string;
  text: string;
  html: string;
  /** The link for the List-Unsubscribe header, when the mail is about one category that can be turned off. */
  unsubscribe: string | null;
}

/** `absolute` turns an app path into an address on the site; `unsubscribeFor` makes a category's link. */
export function buildMail(
  rows: MailRow[],
  absolute: (path: string) => string,
  unsubscribeFor: (category: Category) => string,
  settingsUrl: string,
): BuiltMail {
  const categories = CATEGORIES.filter((category) =>
    rows.some((row) => row.category === category),
  );
  const single = rows.length === 1 ? rows[0] : null;
  const subject = single
    ? sentence(single)
    : `${rows.length} things happened in Axya`;
  const offable = categories.filter((category) => !LOCKED.has(category));
  const unsubscribeLines = offable.map((category) => ({
    category,
    label: CATEGORY_TEXT[category].label.toLowerCase(),
    url: unsubscribeFor(category),
  }));

  const textParts: string[] = [];
  const htmlParts: string[] = [];
  if (single) {
    textParts.push(sentence(single));
    htmlParts.push(
      `<p style="margin: 0 0 12px 0; font-size: 16px; line-height: 24px;">${escapeHtml(sentence(single))}</p>`,
    );
    if (single.excerpt) {
      textParts.push(`"${single.excerpt}"`);
      htmlParts.push(
        `<p style="margin: 0 0 12px 0; color: #999999;">&ldquo;${escapeHtml(single.excerpt)}&rdquo;</p>`,
      );
    }
    if (single.link) {
      textParts.push(`Open it: ${absolute(single.link)}`);
      htmlParts.push(
        primaryButton('Open in Axya', escapeHtml(absolute(single.link))),
      );
    }
  } else {
    textParts.push(`Here is what happened since the last message.`);
    htmlParts.push(
      `<p style="margin: 0 0 16px 0;">Here is what happened since the last message.</p>`,
    );
    for (const category of categories) {
      const these = rows.filter((row) => row.category === category);
      textParts.push('', CATEGORY_TEXT[category].label);
      htmlParts.push(
        `<p style="margin: 20px 0 8px 0; font-size: 13px; color: #999999;">${escapeHtml(CATEGORY_TEXT[category].label)}</p>`,
      );
      for (const row of these) {
        const line = sentence(row);
        textParts.push(
          `- ${line}${row.excerpt ? `: "${row.excerpt}"` : ''}${row.link ? ` (${absolute(row.link)})` : ''}`,
        );
        htmlParts.push(
          `<p style="margin: 0 0 10px 0;">${row.link ? `<a href="${escapeHtml(absolute(row.link))}" style="color: #e5e5e5;">${escapeHtml(line)}</a>` : escapeHtml(line)}${row.excerpt ? `<br><span style="color: #999999;">${escapeHtml(row.excerpt)}</span>` : ''}</p>`,
        );
      }
    }
  }
  textParts.push('', `Choose what Axya tells you, and how: ${settingsUrl}`);
  for (const line of unsubscribeLines)
    textParts.push(`Stop mail about ${line.label}: ${line.url}`);
  htmlParts.push(
    `<p style="margin: 24px 0 0 0; font-size: 12px; line-height: 18px; color: #999999;">Choose what Axya tells you, and how, in <a href="${escapeHtml(settingsUrl)}" style="color: #CECECE;">notification settings</a>.${unsubscribeLines
      .map(
        (line) =>
          ` <a href="${escapeHtml(line.url)}" style="color: #CECECE;">Stop mail about ${escapeHtml(line.label)}</a>.`,
      )
      .join('')}</p>`,
  );
  return {
    subject,
    text: textParts.join('\n'),
    html: wrapEmailTemplate({
      preheader: escapeHtml(
        single ? (single.excerpt ?? sentence(single)) : subject,
      ),
      content: htmlParts.join('\n'),
    }),
    unsubscribe: offable.length === 1 ? unsubscribeLines[0].url : null,
  };
}
