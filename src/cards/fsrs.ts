/* From the harness (harness/src/core/fsrs.ts), copied because the backend deploys on its own; change both together. Spaced repetition for flashcards: the FSRS-6 memory model (stability, difficulty, and retrievability, with its 21 published default weights), under short learning and relearning steps in minutes. One schedule belongs to one proposition, whichever of its cards was shown. Pure: no clock of its own, no storage. The model and its default weights are from the open FSRS algorithm (MIT, open-spaced-repetition); the step handling and the shape of this module are the tutor's own. */

export type Rating = 1 | 2 | 3 | 4;
export const ratingNames: Record<Rating, string> = {
  1: 'Again',
  2: 'Hard',
  3: 'Good',
  4: 'Easy',
};
export type Phase = 'new' | 'learning' | 'review' | 'relearning';

export type Schedule = {
  phase: Phase;
  /* The index of the current learning or relearning step. */
  step: number;
  stability: number;
  difficulty: number;
  due: string;
  lastReview: string | null;
  reps: number;
  lapses: number;
};

export type SchedulerConfig = {
  /* The probability of recall to schedule reviews at, 0.7 to 0.99. */
  retention: number;
  /* Learning steps for a new proposition, in minutes. */
  learning: number[];
  /* Relearning steps after a lapse, in minutes. */
  relearning: number[];
  maxIntervalDays: number;
};

export const defaultSchedulerConfig: SchedulerConfig = {
  retention: 0.9,
  learning: [1, 10],
  relearning: [10],
  maxIntervalDays: 36500,
};

/* FSRS-6's default weights. */
export const W = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
  0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658,
  0.1542,
] as const;

const DECAY = -W[20];
const FACTOR = Math.pow(0.9, 1 / DECAY) - 1;
const DAY = 86_400_000;
const MINUTE = 60_000;
const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value));

export function newSchedule(now: Date): Schedule {
  return {
    phase: 'new',
    step: 0,
    stability: 0,
    difficulty: 0,
    due: now.toISOString(),
    lastReview: null,
    reps: 0,
    lapses: 0,
  };
}

/* The probability of recall after `days` with stability `stability`. */
export function retrievability(days: number, stability: number): number {
  return stability > 0
    ? Math.pow(1 + (FACTOR * Math.max(0, days)) / stability, DECAY)
    : 0;
}

/* Whole days until recall falls to the target retention. */
function intervalDays(stability: number, config: SchedulerConfig): number {
  const days =
    (stability / FACTOR) * (Math.pow(config.retention, 1 / DECAY) - 1);
  return clamp(Math.round(days), 1, config.maxIntervalDays);
}

const initialStability = (rating: Rating) => Math.max(W[rating - 1], 0.1);
const initialDifficulty = (rating: Rating) =>
  clamp(W[4] - Math.exp(W[5] * (rating - 1)) + 1, 1, 10);

function nextDifficulty(difficulty: number, rating: Rating): number {
  const delta = -W[6] * (rating - 3);
  const damped = difficulty + (delta * (10 - difficulty)) / 9;
  /* Mean reversion toward the difficulty of an Easy first answer. */
  return clamp(W[7] * initialDifficulty(4) + (1 - W[7]) * damped, 1, 10);
}

function recallStability(
  difficulty: number,
  stability: number,
  recall: number,
  rating: Rating,
): number {
  const hard = rating === 2 ? W[15] : 1;
  const easy = rating === 4 ? W[16] : 1;
  return (
    stability *
    (1 +
      Math.exp(W[8]) *
        (11 - difficulty) *
        Math.pow(stability, -W[9]) *
        (Math.exp((1 - recall) * W[10]) - 1) *
        hard *
        easy)
  );
}

function forgetStability(
  difficulty: number,
  stability: number,
  recall: number,
): number {
  const forgotten =
    W[11] *
    Math.pow(difficulty, -W[12]) *
    (Math.pow(stability + 1, W[13]) - 1) *
    Math.exp((1 - recall) * W[14]);
  return Math.min(forgotten, stability / Math.exp(W[17] * W[18]));
}

/* A second review on the same day moves stability by the short-term rule. */
function sameDayStability(stability: number, rating: Rating): number {
  let growth =
    Math.exp(W[17] * (rating - 3 + W[18])) * Math.pow(stability, -W[19]);
  if (rating >= 3) growth = Math.max(growth, 1);
  return stability * growth;
}

/* The memory state after a rating, before the steps decide when it is due. */
function memoryAfter(
  schedule: Schedule,
  rating: Rating,
  now: Date,
): { stability: number; difficulty: number } {
  if (schedule.phase === 'new' || schedule.stability <= 0)
    return {
      stability: initialStability(rating),
      difficulty: initialDifficulty(rating),
    };
  const days = schedule.lastReview
    ? (now.getTime() - new Date(schedule.lastReview).getTime()) / DAY
    : 0;
  const difficulty = nextDifficulty(schedule.difficulty, rating);
  if (days < 1)
    return {
      stability: sameDayStability(schedule.stability, rating),
      difficulty,
    };
  const recall = retrievability(Math.floor(days), schedule.stability);
  return {
    stability:
      rating === 1
        ? forgetStability(schedule.difficulty, schedule.stability, recall)
        : recallStability(
            schedule.difficulty,
            schedule.stability,
            recall,
            rating,
          ),
    difficulty,
  };
}

const at = (now: Date, ms: number) =>
  new Date(now.getTime() + ms).toISOString();

/* What each of the four ratings would do now: the next schedule for each. Reviews keep Hard before Good before Easy by at least a day. */
export function outcomes(
  schedule: Schedule,
  now: Date,
  config: SchedulerConfig = defaultSchedulerConfig,
): Record<Rating, Schedule> {
  const base = { reps: schedule.reps + 1, lastReview: now.toISOString() };
  const stepped = (rating: Rating): Schedule => {
    const memory = memoryAfter(schedule, rating, now);
    const relearning =
      schedule.phase === 'relearning' ||
      (schedule.phase === 'review' && rating === 1);
    const steps = relearning ? config.relearning : config.learning;
    const graduate = (): Schedule => ({
      ...schedule,
      ...base,
      ...memory,
      phase: 'review',
      step: 0,
      due: at(now, intervalDays(memory.stability, config) * DAY),
    });
    const learnAt = (
      phase: Phase,
      step: number,
      minutes: number,
    ): Schedule => ({
      ...schedule,
      ...base,
      ...memory,
      phase,
      step,
      due: at(now, minutes * MINUTE),
    });

    if (schedule.phase === 'review') {
      if (rating === 1) {
        const lapsed = { lapses: schedule.lapses + 1 };
        return steps.length
          ? { ...learnAt('relearning', 0, steps[0]), ...lapsed }
          : { ...graduate(), ...lapsed };
      }
      return graduate();
    }
    /* New, learning, or relearning: walk the steps. */
    const phase: Phase =
      schedule.phase === 'relearning' ? 'relearning' : 'learning';
    const step = schedule.phase === 'new' ? 0 : schedule.step;
    if (steps.length === 0 || rating === 4) return graduate();
    if (rating === 1) return learnAt(phase, 0, steps[0]);
    if (rating === 2) {
      /* Hard repeats the step; on the first step, halfway to the next. */
      const minutes =
        step === 0 && steps.length > 1
          ? (steps[0] + steps[1]) / 2
          : step === 0
            ? steps[0] * 1.5
            : steps[Math.min(step, steps.length - 1)];
      return learnAt(phase, step, minutes);
    }
    const next = schedule.phase === 'new' ? 1 : step + 1;
    return next < steps.length ? learnAt(phase, next, steps[next]) : graduate();
  };
  const result = {
    1: stepped(1),
    2: stepped(2),
    3: stepped(3),
    4: stepped(4),
  } as Record<Rating, Schedule>;
  if (schedule.phase === 'review') {
    const days = (s: Schedule) =>
      Math.round((new Date(s.due).getTime() - now.getTime()) / DAY);
    let hard = days(result[2]);
    let good = days(result[3]);
    let easy = days(result[4]);
    hard = Math.min(hard, good);
    good = Math.max(good, hard + 1);
    easy = Math.max(easy, good + 1);
    result[2] = {
      ...result[2],
      due: at(now, clamp(hard, 1, config.maxIntervalDays) * DAY),
    };
    result[3] = {
      ...result[3],
      due: at(now, clamp(good, 1, config.maxIntervalDays) * DAY),
    };
    result[4] = {
      ...result[4],
      due: at(now, clamp(easy, 1, config.maxIntervalDays) * DAY),
    };
  }
  return result;
}

export function rate(
  schedule: Schedule,
  rating: Rating,
  now: Date,
  config: SchedulerConfig = defaultSchedulerConfig,
): Schedule {
  return outcomes(schedule, now, config)[rating];
}

/* How long until due, as a button label says it: 1 min, 10 min, 3 h, 4 d, 2 mo, 1.2 y. */
export function waitLabel(from: Date, due: string): string {
  const ms = Math.max(0, new Date(due).getTime() - from.getTime());
  const minutes = ms / MINUTE;
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`;
  const hours = minutes / 60;
  if (hours < 24) return `${Math.round(hours)} h`;
  const days = hours / 24;
  if (days < 30) return `${Math.round(days)} d`;
  if (days < 365) return `${Math.round(days / 30)} mo`;
  return `${(days / 365).toFixed(1).replace(/\.0$/, '')} y`;
}
