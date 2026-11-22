/**
 * Which models a person can fuse, and the lineup Fusion starts with. One source pays for the whole fusion: the person's own keys (at least two providers with a working key), Axya's keys (Platform AI, when the plan includes it), or outside production the local test model's drafting personas. The default lineup is the flagship of up to three different providers; with only one provider, its flagship and its fast model; with the local test model, three personas. Pure but for the candidate lists the service reads.
 */
import type { KeySource } from '../ai-usage.service';
import { LOCAL_MODEL_ID } from '../local-model';
import {
  MAX_DRAFTS,
  MIN_DRAFTS,
  type DraftLabel,
  DRAFT_LABELS,
} from './fusion-format';
import type { FusionModelRef } from './fusion-request';

export interface FusionCandidate {
  /** A provider the person holds a key for, `platform`, or `local`. */
  provider: string;
  provider_name: string;
  model: string;
  name: string;
  context_tokens: number | null;
  /** Who makes the model, for "different providers": the key's provider, or the part before the slash of a routed id (anthropic/claude-opus-5.5). */
  maker: string;
  suggested: 'flagship' | 'fast' | null;
  /** Only writes the fused answer, never drafts (the local test model, whose personas draft). */
  writes_only?: boolean;
}

export interface FusionLineup {
  drafters: FusionModelRef[];
  writer: FusionModelRef;
}

/** The provider ids a source's candidates use. */
export const sourceOf = (provider: string): KeySource =>
  provider === 'local' ? 'local' : provider === 'platform' ? 'platform' : 'own';

/** The lineup Fusion starts with: the flagship of up to three different makers, or one maker's flagship and fast model when there is only one, or the first three local personas. The final model is the first drafter. Null when fewer than two models can draft. */
export function defaultLineup(
  candidates: FusionCandidate[],
): FusionLineup | null {
  if (candidates.length < MIN_DRAFTS) return null;
  const local = candidates.every((c) => c.provider === 'local');
  let drafters: FusionCandidate[];
  // The local test model's personas draft, and the local test model itself writes the answer.
  const localWriter = local
    ? candidates.find((c) => c.writes_only || c.model === LOCAL_MODEL_ID)
    : undefined;
  if (local) drafters = candidates.filter((c) => c !== localWriter).slice(0, 3);
  else {
    const makers: string[] = [];
    for (const c of candidates)
      if (!makers.includes(c.maker)) makers.push(c.maker);
    const best = (maker: string) => {
      const own = candidates.filter((c) => c.maker === maker);
      return own.find((c) => c.suggested === 'flagship') ?? own[0];
    };
    if (makers.length >= 2) drafters = makers.slice(0, 3).map(best);
    else {
      const flagship = best(makers[0]);
      const fast =
        candidates.find((c) => c.suggested === 'fast' && c !== flagship) ??
        candidates.find((c) => c !== flagship);
      drafters = fast ? [flagship, fast] : [flagship];
    }
  }
  if (drafters.length < MIN_DRAFTS) return null;
  const ref = (c: FusionCandidate) => ({
    provider: c.provider,
    model: c.model,
  });
  return {
    drafters: drafters.slice(0, MAX_DRAFTS).map(ref),
    writer: ref(localWriter ?? drafters[0]),
  };
}

/** The asked-for lineup checked against what this person can use: every model must be one of the candidates, from one source, no model twice among the drafters. Returns the candidates in order, or a sentence saying what is wrong. */
export function checkLineup(
  candidates: FusionCandidate[],
  asked: FusionLineup,
):
  | { ok: true; drafters: FusionCandidate[]; writer: FusionCandidate }
  | { ok: false; message: string } {
  const find = (ref: FusionModelRef) =>
    candidates.find(
      (c) => c.provider === ref.provider && c.model === ref.model,
    );
  const drafters = asked.drafters.map(find);
  const missing = asked.drafters.find(
    (_, index) => !drafters[index] || drafters[index].writes_only,
  );
  if (missing)
    return {
      ok: false,
      message: `${missing.model} is not a model you can use for Fusion. Choose the models again.`,
    };
  const keys = asked.drafters.map((ref) => `${ref.provider}:${ref.model}`);
  if (new Set(keys).size !== keys.length)
    return { ok: false, message: 'Each drafting model can take part once.' };
  if (asked.drafters.length < MIN_DRAFTS || asked.drafters.length > MAX_DRAFTS)
    return {
      ok: false,
      message: `Fusion takes ${MIN_DRAFTS} to ${MAX_DRAFTS} drafting models.`,
    };
  const writer = find(asked.writer);
  if (!writer)
    return {
      ok: false,
      message: `${asked.writer.model} is not a model you can use to write the answer. Choose it again.`,
    };
  const sources = new Set(
    [...drafters, writer].map((c) => sourceOf(c!.provider)),
  );
  if (sources.size > 1)
    return {
      ok: false,
      message:
        'A fusion runs on one kind of key: your own keys, Axya’s, or the local test model. Choose models of one kind.',
    };
  return { ok: true, drafters: drafters as FusionCandidate[], writer };
}

/** The letter each drafter is labelled with. */
export const labelOf = (index: number): DraftLabel => DRAFT_LABELS[index];

/** "Anthropic and OpenAI", "Anthropic, OpenAI, and Google Gemini". */
export function listWords(words: string[]): string {
  if (words.length <= 2) return words.join(' and ');
  return `${words.slice(0, -1).join(', ')}, and ${words[words.length - 1]}`;
}
