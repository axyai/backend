import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';
import type { SearchMode } from './grounding-format';

/* Auto search, the composer's default: whether a question is answered after searching the scholarly indexes, the web, both, or neither is decided per question rather than set by hand. With the platform's key on, a small fast model decides (the one that names chats); without it, or when it does not answer in time, plain rules over the question's words decide. The person can still narrow it to Papers, Web, or both, or turn it Off, in the composer's Search menu. */

const DECIDER_MODEL = 'openai/gpt-4o-mini';
const DECIDER_TIMEOUT_MS = 2500;
const openrouter = createOpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: process.env.OPENROUTER_API_KEY || '',
});

/* Asks for the literature: papers, citations, what is known or recent, who proved what. */
const PAPERS =
  /\b(papers?|preprints?|arxiv|doi|cite|citations?|references?|bibliograph\w*|literature|survey|review article|state of the art|sota|recent (work|results?|progress|advances)|known results?|who (proved|showed|discovered|introduced)|published|journals?|open problems?|conjectures?)\b/i;
/* Asks for the world now: news, releases, prices, sites, documentation, dates. */
const WEB =
  /(https?:\/\/|www\.)|\b(news|today|yesterday|latest|current(ly)?|this (week|month|year)|released?|release notes|version \d|prices?|website|github|documentation|docs|deadline|conference dates?|schedule|weather|announced?)\b/i;

export function searchByRules(question: string): SearchMode | null {
  const papers = PAPERS.test(question);
  const web = WEB.test(question);
  return papers && web ? 'both' : papers ? 'papers' : web ? 'web' : null;
}

export async function decideSearch(question: string, modelOn: boolean): Promise<SearchMode | null> {
  const text = question.trim();
  if (!text) return null;
  if (!modelOn || !process.env.OPENROUTER_API_KEY) return searchByRules(text);
  try {
    const { text: answer } = await generateText({
      model: openrouter.chat(DECIDER_MODEL),
      temperature: 0,
      maxOutputTokens: 4,
      abortSignal: AbortSignal.timeout(DECIDER_TIMEOUT_MS),
      prompt: `An assistant for students and researchers is about to answer the question below. Decide what it should search first: "papers" (scholarly literature: results, citations, recent work), "web" (current events, releases, websites, documentation), "both", or "none" (it can answer from what it knows, or it is a calculation, an explanation, a proof, or writing). Answer with that one word only.\n\nQuestion: ${text.slice(0, 1500)}`,
    });
    const word = answer.trim().toLowerCase();
    if (word.startsWith('both')) return 'both';
    if (word.startsWith('papers')) return 'papers';
    if (word.startsWith('web')) return 'web';
    if (word.startsWith('none')) return null;
    return searchByRules(text);
  } catch {
    return searchByRules(text);
  }
}
