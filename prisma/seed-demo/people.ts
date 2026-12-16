/**
 * The people of the demonstration world: the tester (razz@axya.org, the owner's account) and eleven historical scientists who have died, by their real names, each with a true one-line bio in their own field, at example.org, a domain reserved so that no mail can reach anyone. Noether, Gauss, Riemann, and the tester keep the fixed ids the browser harness signs in with. Paid plans are paused, so the subscriptions here are ones that already existed: the tester's Pro, Mirzakhani's yearly Max, Hilbert's Pro whose last renewal failed, and Galois's Pro at the student price.
 */
import { demoId, fixedId, TESTER, TESTER_ID, type DemoPerson } from './model';

const at = (username: string) => `${username}@example.org`;

type Entry = Omit<DemoPerson, 'email' | 'key'> & { email?: string };
const person = (entry: Entry): DemoPerson => ({
  ...entry,
  key: entry.username,
  email: entry.email ?? at(entry.username),
});

export const PEOPLE: DemoPerson[] = [
  person({
    full_name: 'Razz',
    email: 'razz@axya.org',
    username: TESTER,
    bio: '',
    plan: 'pro',
    interval: 'month',
    joinedDaysAgo: 120,
    subscribedDaysAgo: 70,
    activeDaysAgo: 0,
    sessions: 2,
    id: TESTER_ID,
  }),
  person({
    full_name: 'Emmy Noether',
    username: 'noether',
    bio: 'Invariant theory, ideals in rings, and the symmetries behind conservation laws.',
    plan: 'pro',
    interval: 'month',
    joinedDaysAgo: 110,
    activeDaysAgo: 0,
    id: fixedId(1),
  }),
  person({
    full_name: 'Carl Friedrich Gauss',
    username: 'gauss',
    bio: 'Number theory, least squares, and the curvature of surfaces.',
    plan: 'free',
    joinedDaysAgo: 105,
    activeDaysAgo: 1,
    id: fixedId(2),
  }),
  person({
    full_name: 'Bernhard Riemann',
    username: 'riemann',
    bio: 'Complex analysis, the zeta function, and the geometry of manifolds.',
    plan: 'free',
    joinedDaysAgo: 100,
    activeDaysAgo: 2,
    id: fixedId(3),
  }),
  person({
    full_name: 'Maryam Mirzakhani',
    username: 'mirzakhani',
    bio: 'Hyperbolic surfaces, their moduli spaces, and counting simple closed geodesics.',
    plan: 'max',
    interval: 'year',
    joinedDaysAgo: 115,
    subscribedDaysAgo: 112,
    activeDaysAgo: 0,
    sessions: 1,
    twoFactor: true,
  }),
  person({
    full_name: 'David Hilbert',
    username: 'hilbert',
    bio: 'Invariant theory, the axioms of geometry, and twenty-three problems.',
    plan: 'pro',
    status: 'past_due',
    interval: 'month',
    joinedDaysAgo: 98,
    subscribedDaysAgo: 75,
    activeDaysAgo: 3,
    sessions: 1,
  }),
  person({
    full_name: 'Évariste Galois',
    username: 'galois',
    bio: 'Equations solvable by radicals and the groups of their roots.',
    plan: 'pro',
    interval: 'month',
    price: 12,
    joinedDaysAgo: 60,
    subscribedDaysAgo: 50,
    activeDaysAgo: 4,
  }),
  person({
    full_name: 'Alan Turing',
    username: 'turing',
    bio: 'Computable numbers, codebreaking, and morphogenesis.',
    plan: 'free',
    joinedDaysAgo: 90,
    activeDaysAgo: 1,
  }),
  person({
    full_name: 'Richard Feynman',
    username: 'feynman',
    bio: 'Quantum electrodynamics, path integrals, and computers that simulate physics.',
    plan: 'free',
    joinedDaysAgo: 80,
    activeDaysAgo: 1,
  }),
  person({
    full_name: 'Lise Meitner',
    username: 'meitner',
    bio: 'Radioactivity and the physical explanation of nuclear fission.',
    plan: 'free',
    joinedDaysAgo: 40,
    activeDaysAgo: 1,
  }),
  person({
    full_name: 'Srinivasa Ramanujan',
    username: 'ramanujan',
    bio: 'Partitions, highly composite numbers, and mock theta functions.',
    plan: 'free',
    joinedDaysAgo: 70,
    activeDaysAgo: 5,
  }),
  person({
    full_name: 'G. H. Hardy',
    username: 'hardy',
    bio: 'Analytic number theory, the circle method, and inequalities.',
    plan: 'free',
    joinedDaysAgo: 70,
    activeDaysAgo: 2,
  }),
];

export const personByKey = new Map(PEOPLE.map((p) => [p.key, p]));

export function personId(key: string): string {
  const p = personByKey.get(key);
  if (!p) throw new Error(`No person named ${key} in the demonstration seed.`);
  return p.id ?? demoId(`user:${p.key}`);
}

/** The harness accounts: written by this seed, never removed by `--reset`. */
export const FIXED_IDS = PEOPLE.filter((p) => p.id).map((p) => p.id!);
