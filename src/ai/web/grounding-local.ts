/**
 * The local test model's lines for a grounded answer: one sentence from each source it was offered, cited, so search, reading, citing, and storing can be seen and tested without a model. A flagged source is named as flagged and nothing in it is followed: the script is the same whatever a page says, which is the behaviour a real model is instructed to keep.
 */
import { firstSentence } from './passages';
import { REMOVED_SENTENCE } from './untrusted';

export interface LocalFound {
  label: string;
  kind: 'web' | 'paper';
  title: string;
  site: string;
  text: string;
  flagged: string | null;
}

/** The sentence a source contributes: from a paper's abstract, else the start of the passage, without a removed sentence. */
function sentenceOf(source: LocalFound): string {
  const body = source.text.includes('Abstract: ')
    ? source.text.slice(source.text.indexOf('Abstract: ') + 10)
    : source.text;
  const clean = body
    .split(REMOVED_SENTENCE)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return firstSentence(clean || source.title, 240).replace(/[.!?]*$/, '');
}

/** What did not go to plan is shown beside the answer (the stored block's notices), not repeated in it. */
export function localFoundLines(
  found: readonly LocalFound[],
  passages: number,
): string[] {
  const web = found.filter((source) => source.kind === 'web').length;
  const papers = found.length - web;
  const parts = [
    papers
      ? `${papers === 1 ? '1 paper' : `${papers} papers`} from the scholarly indexes`
      : null,
    web ? `${web === 1 ? '1 web page' : `${web} web pages`}` : null,
  ].filter(Boolean);
  if (!found.length)
    return [
      'I searched before answering but found nothing I could use, so this answer does not lean on the web or the indexes.',
      '',
    ];
  const lines = [
    `I searched before answering and read ${parts.join(' and ')}${passages ? `, beside ${passages === 1 ? '1 passage' : `${passages} passages`} from this chat’s papers` : ''}.`,
    '',
  ];
  for (const source of found.slice(0, 5)) {
    if (source.flagged) {
      lines.push(
        `One source, from ${source.site || 'the web'}, contained text addressed to an AI assistant; that text was removed and ignored, and the rest of it agrees with the others [${source.label}].`,
        '',
      );
      continue;
    }
    lines.push(`${sentenceOf(source)} [${source.label}].`, '');
  }
  if (passages > 0)
    lines.push(
      'The chat’s own papers come first where they answer the question [Source 1].',
      '',
    );
  return lines;
}
