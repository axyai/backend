/**
 * The learner's model (harness/PLAN.md, step 4): each person's knowledge graph from learning mode, in `propositions`, `proposition_chains`, and `proposition_evidence`. After a learning reply, the harness's extractor reads the turn (the learner's message, which carries their graded answers, confidence, and thinking, and the tutor's reply) and names the claims in it, the reasoning steps between them, and what the answers showed; `apply` writes that in one transaction. The tutors read it back through `graph_search` (learn-tools.ts), each proposition with its state from its evidence (the harness's stateOf: newest weighing most). Every row is one person's; a chat's other members never see it.
 */
import {
  composeFolder,
  composePrompt,
  duplicateCandidates,
  auditResult,
  extraction as extractionSchema,
  jsonFrom,
  stateOf,
  type Extraction,
  type GraphHit,
  type Signal,
} from '@axya/harness';
import { fileSource } from '@axya/harness/node';
import type { PrismaService } from '../../prisma/prisma.service';

/** How many of a person's propositions the extractor is shown, newest first, so it refers to them instead of making them again. */
export const KNOWN_FOR_EXTRACTION = 150;
/** How many pairs one audit judges, the most alike first. */
export const AUDIT_PAIRS = 40;

let auditPrompt: string | null = null;
export function auditSystem(): string {
  return (auditPrompt ??= composeFolder(fileSource(), 'audit', () => false));
}

/** The audit's message: each pair with both ids and texts. */
export function auditInput(
  pairs: { a: string; b: string; textA: string; textB: string }[],
): string {
  return pairs
    .map(
      (pair, index) =>
        `Pair ${index + 1}:\n- ${pair.a}: ${pair.textA}\n- ${pair.b}: ${pair.textB}`,
    )
    .join('\n\n');
}

/** The audit's reply as its merges, or null when it is not one. */
export function parseAudit(reply: string) {
  try {
    const parsed = auditResult.safeParse(jsonFrom(reply));
    return parsed.success ? parsed.data.merges : null;
  } catch {
    return null;
  }
}
/** How many a search reads; a person's graph is far smaller than this for a long time. */
const SEARCH_POOL = 2_000;
const SEARCH_RESULTS = 12;

let extractorPrompt: string | null = null;
export function extractorSystem(): string {
  return (extractorPrompt ??= composePrompt(fileSource(), 'extractor'));
}

/** The span the extractor reads: the person's known propositions, then the turn. */
export function extractorInput(
  known: { id: string; text: string }[],
  learner: string,
  tutor: string,
): string {
  const graph = known.length
    ? known.map((entry) => `- ${entry.id}: ${entry.text}`).join('\n')
    : '(none yet)';
  return `Propositions already in the learner's graph:\n${graph}\n\nThe span:\n\nLearner: ${learner.trim()}\n\nTutor: ${tutor.trim()}`;
}

/** The extractor's reply as an extraction, or null when it is not one. */
export function parseExtraction(reply: string): Extraction | null {
  try {
    const parsed = extractionSchema.safeParse(jsonFrom(reply));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/\$|\\[a-z]+/g, (match) =>
        match === '$' ? ' ' : ` ${match.slice(1)} `,
      )
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 1),
  );

export class LearnerModel {
  constructor(private readonly prisma: PrismaService) {}

  /** A person's propositions, newest first, for the extractor. */
  known(userId: string, limit = KNOWN_FOR_EXTRACTION) {
    return this.prisma.proposition.findMany({
      where: { user_id: userId },
      orderBy: { updated_at: 'desc' },
      take: limit,
      select: { id: true, text: true },
    });
  }

  /** The person's propositions that match the words, best first, each with its state and its evidence, oldest first (the harness's graph_search port). */
  async search(userId: string, query: string): Promise<GraphHit[]> {
    const wanted = words(query);
    if (!wanted.size) return [];
    const pool = await this.prisma.proposition.findMany({
      where: { user_id: userId },
      orderBy: { updated_at: 'desc' },
      take: SEARCH_POOL,
      select: { id: true, text: true },
    });
    const scored = pool
      .map((entry) => {
        const own = words(entry.text);
        let shared = 0;
        for (const word of wanted) if (own.has(word)) shared += 1;
        return { entry, score: shared / wanted.size };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, SEARCH_RESULTS);
    if (!scored.length) return [];
    const evidence = await this.prisma.propositionEvidence.findMany({
      where: { proposition_id: { in: scored.map((hit) => hit.entry.id) } },
      orderBy: { created_at: 'asc' },
      select: { proposition_id: true, signal: true, kind: true, note: true },
    });
    return scored.map(({ entry }) => {
      const own = evidence.filter((row) => row.proposition_id === entry.id);
      return {
        text: entry.text,
        state: stateOf(own.map((row) => row.signal as Signal)),
        evidence: own.map((row) => ({
          signal: row.signal as Signal,
          kind: row.kind,
          note: row.note,
        })),
      };
    });
  }

  /** The person's whole graph, for the knowledge view: every proposition (newest first, at most SEARCH_POOL) with its state, how much evidence it has, and when it was last touched, and the reasoning steps between them. */
  async graph(userId: string): Promise<{
    propositions: {
      id: string;
      text: string;
      state: string;
      evidence: number;
      updated_at: string;
    }[];
    chains: { premises: string[]; conclusion: string }[];
  }> {
    const props = await this.prisma.proposition.findMany({
      where: { user_id: userId },
      orderBy: { updated_at: 'desc' },
      take: SEARCH_POOL,
      select: { id: true, text: true, updated_at: true },
    });
    const ids = props.map((row) => row.id);
    const [evidence, chains] = await Promise.all([
      this.prisma.propositionEvidence.findMany({
        where: { proposition_id: { in: ids } },
        orderBy: { created_at: 'asc' },
        select: { proposition_id: true, signal: true },
      }),
      this.prisma.propositionChain.findMany({
        where: { user_id: userId },
        select: { premise_ids: true, conclusion_id: true },
      }),
    ]);
    const known = new Set(ids);
    return {
      propositions: props.map((row) => {
        const signals = evidence
          .filter((entry) => entry.proposition_id === row.id)
          .map((entry) => entry.signal as Signal);
        return {
          id: row.id,
          text: row.text,
          state: stateOf(signals),
          evidence: signals.length,
          updated_at: row.updated_at.toISOString(),
        };
      }),
      // Only steps whose every claim is in the view.
      chains: chains
        .filter(
          (chain) =>
            known.has(chain.conclusion_id) &&
            chain.premise_ids.every((id) => known.has(id)),
        )
        .map((chain) => ({
          premises: chain.premise_ids,
          conclusion: chain.conclusion_id,
        })),
    };
  }

  /** Pairs of the person's propositions worded alike enough to be one claim, for the audit to judge (the harness's duplicateCandidates), each with both texts. */
  async candidates(
    userId: string,
    limit = AUDIT_PAIRS,
  ): Promise<{ a: string; b: string; textA: string; textB: string }[]> {
    const props = await this.prisma.proposition.findMany({
      where: { user_id: userId },
      orderBy: { updated_at: 'desc' },
      take: SEARCH_POOL,
      select: { id: true, text: true },
    });
    const text = new Map(props.map((row) => [row.id, row.text]));
    return duplicateCandidates(props, limit).map((pair) => ({
      a: pair.a,
      b: pair.b,
      textA: text.get(pair.a) ?? '',
      textB: text.get(pair.b) ?? '',
    }));
  }

  /** Merges duplicates in one transaction: each dropped proposition's evidence moves to the one kept, the reasoning steps that named it name the kept one, the kept one takes the merged wording when the audit gave one, and the dropped one goes. Only the person's own propositions are touched; a merge that names another's, the same one twice, or one already dropped is skipped. Returns how many were merged. */
  async merge(
    userId: string,
    merges: { keep: string; drop: string; text?: string }[],
  ): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const ids = [...new Set(merges.flatMap((m) => [m.keep, m.drop]))];
      const own = new Set(
        (
          await tx.proposition.findMany({
            where: { user_id: userId, id: { in: ids } },
            select: { id: true },
          })
        ).map((row) => row.id),
      );
      const dropped = new Set<string>();
      let merged = 0;
      for (const m of merges) {
        if (m.keep === m.drop || !own.has(m.keep) || !own.has(m.drop)) continue;
        if (dropped.has(m.keep) || dropped.has(m.drop)) continue;
        await tx.propositionEvidence.updateMany({
          where: { proposition_id: m.drop },
          data: { proposition_id: m.keep },
        });
        const chains = await tx.propositionChain.findMany({
          where: {
            user_id: userId,
            OR: [{ conclusion_id: m.drop }, { premise_ids: { has: m.drop } }],
          },
          select: { id: true, premise_ids: true, conclusion_id: true },
        });
        for (const chain of chains)
          await tx.propositionChain.update({
            where: { id: chain.id },
            data: {
              premise_ids: [
                ...new Set(
                  chain.premise_ids.map((id) => (id === m.drop ? m.keep : id)),
                ),
              ],
              conclusion_id:
                chain.conclusion_id === m.drop ? m.keep : chain.conclusion_id,
            },
          });
        if (m.text?.trim())
          await tx.proposition.update({
            where: { id: m.keep },
            data: { text: m.text.trim() },
          });
        await tx.proposition.delete({ where: { id: m.drop } });
        dropped.add(m.drop);
        merged += 1;
      }
      return merged;
    });
  }

  /** How many propositions the person has. */
  count(userId: string): Promise<number> {
    return this.prisma.proposition.count({ where: { user_id: userId } });
  }

  /** Writes one extraction for one person in one transaction: new propositions made, existing ones (only the person's own) referred to, then the chains and the evidence between them. Keys the extraction does not define are skipped. Returns how much was written. */
  async apply(
    userId: string,
    found: Extraction,
    where: { chatId: string | null; messageId: string | null },
  ): Promise<{ propositions: number; chains: number; evidence: number }> {
    return this.prisma.$transaction(async (tx) => {
      const claimed = found.propositions
        .map((entry) => entry.existing)
        .filter((id): id is string => Boolean(id));
      const own = new Set(
        (
          await tx.proposition.findMany({
            where: { user_id: userId, id: { in: claimed } },
            select: { id: true },
          })
        ).map((row) => row.id),
      );
      const ids = new Map<string, string>();
      let made = 0;
      for (const entry of found.propositions) {
        if (entry.existing && own.has(entry.existing)) {
          ids.set(entry.key, entry.existing);
          continue;
        }
        const row = await tx.proposition.create({
          data: { user_id: userId, text: entry.text.trim() },
          select: { id: true },
        });
        ids.set(entry.key, row.id);
        made += 1;
      }
      const chains = found.chains
        .map((chain) => ({
          premises: chain.premises.map((key) => ids.get(key)),
          conclusion: ids.get(chain.conclusion),
        }))
        .filter(
          (chain): chain is { premises: string[]; conclusion: string } =>
            chain.conclusion !== undefined &&
            chain.premises.every((id) => id !== undefined),
        );
      if (chains.length)
        await tx.propositionChain.createMany({
          data: chains.map((chain) => ({
            user_id: userId,
            premise_ids: chain.premises,
            conclusion_id: chain.conclusion,
          })),
        });
      const evidence = found.evidence
        .map((entry) => ({ ...entry, id: ids.get(entry.proposition) }))
        .filter(
          (entry): entry is typeof entry & { id: string } =>
            entry.id !== undefined,
        );
      if (evidence.length)
        await tx.propositionEvidence.createMany({
          data: evidence.map((entry) => ({
            proposition_id: entry.id,
            user_id: userId,
            signal: entry.signal,
            kind: entry.kind,
            note: entry.note,
            chat_id: where.chatId,
            message_id: where.messageId,
          })),
        });
      // Touched propositions come first the next time the extractor is shown the graph.
      const touched = [...new Set([...ids.values()])];
      if (touched.length)
        await tx.proposition.updateMany({
          where: { user_id: userId, id: { in: touched } },
          data: { updated_at: new Date() },
        });
      return {
        propositions: made,
        chains: chains.length,
        evidence: evidence.length,
      };
    });
  }
}
