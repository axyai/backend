/**
 * How far one deep research run may go, by plan, in one table the owner can change. Deep research is on every plan (the pricing table has no row for it, so it gates nothing anyone pays for); what changes with the plan is its ceiling, smaller on Free and larger on paid plans. Every ceiling is shown to the person with the plan, before they approve it.
 *
 * Counting, the one rule (`researchMessages`): a run counts as one monthly message per sub-question it researches, planned or follow-up, at most `sub_questions + follow_ups`. That most is taken when the plan is approved and what was not researched is given back when the run ends, so a run never takes more than it said and a stopped run costs only what it did. Proposing the plan is one model call that is not counted against the month (at most RESEARCH_PLANS_PER_HOUR an hour). Every model call is recorded as its own usage row. Approving counts once against the chat's per-minute and per-hour limits; one person runs one research run at a time.
 */
import type { Plan } from '../../common/plans';

export interface ResearchCeilings {
  /** Sub-questions in the plan. */
  sub_questions: number;
  /** Follow-up sub-questions the run may add where its notes show a gap, across all rounds. */
  follow_ups: number;
  /** Rounds of follow-ups. */
  rounds: number;
  /** Sources read (a page, a PDF, an abstract, a passage of the chat's papers, a library entry). */
  sources: number;
  /** Model calls after approval: one note per sub-question, then the report. */
  model_calls: number;
  /** Wall time for searching and reading, in minutes; the report is then written from what was found. */
  minutes: number;
}

/** The table. Model calls are always sub-questions plus follow-ups plus one for the report, so the ceiling on calls never cuts a planned step short. */
export const RESEARCH_CEILINGS: Record<Plan, ResearchCeilings> = {
  free: {
    sub_questions: 3,
    follow_ups: 1,
    rounds: 1,
    sources: 8,
    model_calls: 5,
    minutes: 4,
  },
  pro: {
    sub_questions: 5,
    follow_ups: 3,
    rounds: 2,
    sources: 20,
    model_calls: 9,
    minutes: 10,
  },
  max: {
    sub_questions: 6,
    follow_ups: 4,
    rounds: 2,
    sources: 30,
    model_calls: 11,
    minutes: 15,
  },
  ultra: {
    sub_questions: 8,
    follow_ups: 4,
    rounds: 2,
    sources: 40,
    model_calls: 13,
    minutes: 20,
  },
  enterprise: {
    sub_questions: 8,
    follow_ups: 4,
    rounds: 2,
    sources: 40,
    model_calls: 13,
    minutes: 20,
  },
};

/** The one check: what a person's plan allows a run. Always allowed; only the ceiling differs. */
export function researchCeilings(plan: Plan): ResearchCeilings {
  return { ...(RESEARCH_CEILINGS[plan] ?? RESEARCH_CEILINGS.free) };
}

/** The most monthly messages a run of this plan can count. */
export const researchMessages = (ceilings: ResearchCeilings) =>
  ceilings.sub_questions + ceilings.follow_ups;

/** Plans proposed by one person in an hour, on this server. */
export const RESEARCH_PLANS_PER_HOUR = 12;
/** Sources read for one sub-question, at most. */
export const SOURCES_PER_STEP = 4;
/** Passages a model reads per source in a note, in characters. */
export const NOTE_PASSAGE_CHARS = 1_800;
