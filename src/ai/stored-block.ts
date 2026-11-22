/**
 * Reading and leaving out the one-line fenced JSON blocks a reply is stored with (```fusion, ```grounding, ```research), in time that grows with the length of the text and no faster. A message's text is whatever a person or a model wrote, up to 200,000 characters, and these run on every stored reply of a chat each time a question is asked there; a pattern that begins with "any number of line breaks" re-reads a run of line breaks from each of its characters, so a message of nothing but line breaks held the whole server for seconds. Pure, like the formats that use it.
 */
const blockOf = (fences: readonly string[], flags = '') =>
  new RegExp(`\`\`\`(?:${fences.join('|')})\\n([^\\n]*)\\n\`\`\`\\n*`, flags);

/** The JSON line of the first block with this fence; null when there is none. */
export function blockJson(content: string, fence: string): string | null {
  return blockOf([fence]).exec(content)?.[1] ?? null;
}

/** The text with the blocks of these fences left out: each block, with the line breaks before and after it, becomes one line break. With `all` false only the first goes. */
export function withoutBlocks(
  content: string,
  fences: readonly string[],
  all = true,
): string {
  const pattern = blockOf(fences, 'g');
  let out = '';
  let at = 0;
  for (
    let match = pattern.exec(content);
    match;
    match = all ? pattern.exec(content) : null
  ) {
    let start = match.index;
    while (start > at && content[start - 1] === '\n') start -= 1;
    out += `${content.slice(at, start)}\n`;
    at = match.index + match[0].length;
  }
  return out + content.slice(at);
}

/** A model's own text with any line that would open a stored block (```fusion, ```grounding, ```research, ```tools) turned into an ordinary code block (```text), so nothing a model writes, whoever asked it to, is ever read back as a record the server wrote. The server appends its own block after this. */
export function inertBlocks(text: string): string {
  return text.replace(/```(fusion|grounding|research|tools)\n/g, '```text\n');
}
