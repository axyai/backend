/**
 * The projects of the demonstration world: four in use, each about one real research question, with the instructions its members would give the assistant and members in every role, and one in the trash. The tester owns two (gaps between primes, quantum search), is an editor of Noether's and Mirzakhani's, and put the fifth in the trash. Owners with members have a plan that includes team members (Mirzakhani's Max, the tester's and Noether's development overrides).
 */
import type { DemoProject } from './model';

export const PROJECTS: DemoProject[] = [
  {
    key: 'invariants',
    title: 'Finite generation of invariants',
    description:
      'When is the ring of invariants $k[V]^G$ finitely generated? From Hilbert’s basis theorem to Nagata’s counterexample.',
    instructions:
      'State which theorem each step uses, with its hypotheses: the group, the field, and its characteristic. Prefer short proofs, and say where a proof is not constructive.',
    owner: 'noether',
    day: 40,
    members: [
      { who: 'hilbert', role: 'admin', day: 39 },
      { who: 'razz', role: 'editor', day: 30 },
      { who: 'gauss', role: 'viewer', day: 25 },
    ],
    stars: ['noether'],
  },
  {
    key: 'primes',
    title: 'Gaps between primes',
    description:
      'How small and how large can $p_{n+1} - p_n$ be? Bounded gaps, record gaps, and what sieve methods cannot reach.',
    instructions:
      'Separate what is proved from what is conditional (the Elliott–Halberstam conjecture, the Riemann hypothesis), and give every bound with its authors and year. Compute numbers rather than quoting them from memory.',
    owner: 'razz',
    day: 35,
    members: [
      { who: 'hardy', role: 'editor', day: 34 },
      { who: 'ramanujan', role: 'editor', day: 30 },
      { who: 'riemann', role: 'viewer', day: 20 },
    ],
    stars: ['razz', 'hardy'],
  },
  {
    key: 'quantum',
    title: 'Limits of quantum search',
    description:
      'How much faster than classical search can a quantum computer be, and why not more?',
    instructions:
      'Write circuits in OpenQASM 2.0 and say what a simulation of each gives. Keep the query model explicit: count oracle calls, not gates.',
    owner: 'razz',
    day: 21,
    members: [
      { who: 'feynman', role: 'admin', day: 21 },
      { who: 'turing', role: 'viewer', day: 12 },
    ],
  },
  {
    key: 'geodesics',
    title: 'Counting simple closed geodesics',
    description:
      'How does the number of simple closed geodesics of length at most $L$ on a hyperbolic surface grow with $L$?',
    instructions:
      'Say which surface: genus, number of cusps or boundary components, and whether lengths are fixed. Draw where a picture helps. Cite the theorem and the paper it is in.',
    owner: 'mirzakhani',
    day: 28,
    members: [
      { who: 'razz', role: 'editor', day: 14 },
      { who: 'noether', role: 'viewer', day: 10 },
    ],
  },
  {
    key: 'computability',
    title: 'Undecidability in arithmetic',
    description:
      'Which natural questions about the integers no algorithm can settle, from the halting problem to Hilbert’s tenth problem.',
    instructions: 'For a reduction, say which direction it goes.',
    owner: 'razz',
    day: 60,
    members: [{ who: 'turing', role: 'editor', day: 58 }],
    trashed: { day: 6 },
  },
];
