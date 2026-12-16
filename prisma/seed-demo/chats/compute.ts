/**
 * Numbers the chats quote that are worth computing rather than typing: the record gaps between primes, Grover's success probabilities, and lattice counts on the flat torus. Pure and fast (well under a second), so every figure in a reply is the computed one.
 */

/** Primes up to n, by the sieve of Eratosthenes. */
export function primesUpTo(n: number): number[] {
  const sieve = new Uint8Array(n + 1);
  const out: number[] = [];
  for (let i = 2; i <= n; i++) {
    if (sieve[i]) continue;
    out.push(i);
    for (let j = i * i; j <= n; j += i) sieve[j] = 1;
  }
  return out;
}

/** The record gaps between consecutive primes up to n: each [p, gap] where the gap after p exceeds every earlier one. */
export function maximalGaps(n: number): [number, number][] {
  const ps = primesUpTo(n);
  const out: [number, number][] = [];
  let best = 0;
  for (let i = 0; i + 1 < ps.length; i++) {
    const g = ps[i + 1] - ps[i];
    if (g > best) {
      best = g;
      out.push([ps[i], g]);
    }
  }
  return out;
}

/** Grover's search over N items with one marked: the angle θ with sin θ = 1/√N, and the chance of measuring the marked item after k iterations, sin²((2k + 1)θ). */
export const groverAngle = (n: number) => Math.asin(1 / Math.sqrt(n));
export const groverSuccess = (n: number, k: number) =>
  Math.sin((2 * k + 1) * groverAngle(n)) ** 2;
/** The best whole number of iterations, the integer part of π/4θ. */
export const groverIterations = (n: number) =>
  Math.floor(Math.PI / (4 * groverAngle(n)));

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** Lattice points (p, q) ≠ (0, 0) with p² + q² ≤ L², counted up to sign: all of them, and the primitive ones (gcd 1), which are the simple closed geodesics of the square torus. */
export function flatTorusCounts(L: number): { all: number; primitive: number } {
  let all = 0;
  let primitive = 0;
  for (let p = -L; p <= L; p++)
    for (let q = -L; q <= L; q++) {
      if ((p === 0 && q === 0) || p * p + q * q > L * L) continue;
      all++;
      if (gcd(Math.abs(p), Math.abs(q)) === 1) primitive++;
    }
  return { all: all / 2, primitive: primitive / 2 };
}

/** The partial sum of the Basel series, and the same with the midpoint of the integral-test bounds added (the test source's `accelerated`). */
export function baselErrors(terms: number): {
  plain: number;
  accelerated: number;
} {
  let sum = 0;
  for (let n = 1; n <= terms; n++) sum += 1 / (n * n);
  const exact = (Math.PI * Math.PI) / 6;
  return {
    plain: exact - sum,
    accelerated: Math.abs(exact - (sum + (1 / (terms + 1) + 1 / terms) / 2)),
  };
}

/** Rounds to `digits` significant figures, as a number. */
export const sig = (x: number, digits = 4) => Number(x.toPrecision(digits));
/** A number with thousands separated by commas. */
export const commas = (x: number | bigint) =>
  x.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** A number in TeX scientific notation to `digits` significant figures: 3.33 \times 10^{-10}. */
export function sci(x: number, digits = 3): string {
  const [mantissa, exponent] = x.toExponential(digits - 1).split('e');
  return `${mantissa} \\times 10^{${Number(exponent)}}`;
}
