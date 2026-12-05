/**
 * Finds the people a message names with `@username`. Usernames follow the account rule (letters, digits, underscores, dots, and hyphens), a mention starts the text or follows a space or an opening bracket, and an address such as gauss@example.org is not a mention. Code is left out: nothing inside backticks counts, so a pasted `@decorator` names nobody.
 */
const MENTION =
  /(^|[\s([{"'“‘])@([A-Za-z0-9_][A-Za-z0-9_.-]{0,38}[A-Za-z0-9_]|[A-Za-z0-9_])(?![A-Za-z0-9_@])/g;

/** The usernames mentioned in `text`, lowercased, each once, at most `limit`. */
export function mentionedUsernames(text: string, limit = 20): string[] {
  const withoutCode = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
  const seen = new Set<string>();
  for (const match of withoutCode.matchAll(MENTION)) {
    seen.add(match[2].replace(/[.-]+$/, '').toLowerCase());
    if (seen.size >= limit) break;
  }
  return [...seen];
}

/** A line of a message for a notification: whitespace folded, at most `max` characters, cut at a word. */
export function excerptOf(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
