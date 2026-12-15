/**
 * Bradley–Terry ratings from pairwise win counts.
 *
 * - Fit: Hunter's (2004) MM algorithm. Every model also plays a virtual anchor
 *   player, winning and losing a tiny pseudo-count of games against it, which
 *   keeps undefeated/winless models finite and the comparison graph connected.
 * - Scale: Elo-like, 400·log10(strength), mean anchored at 1000.
 * - 95% CI: Poisson bootstrap over the pair-count cells with a seeded PRNG, so
 *   the same votes always produce the same intervals.
 */

export const MIN_VOTES = 20;
export const BASE_RATING = 1000;
export const RATING_SCALE = 400;
export const PRIOR_PSEUDO_COUNT = 0.5;
export const BOOTSTRAP_SAMPLES = 200;
export const DEFAULT_SEED = 0x15b3_77e7;

export interface PairwiseWins {
  winner: string;
  loser: string;
  /** How many times `winner` beat `loser`. */
  wins: number;
}

export interface ModelRating {
  modelKey: string;
  rating: number;
  ciLow: number;
  ciHigh: number;
  /** Comparisons involving the model (real votes, no pseudo-counts). */
  votes: number;
  wins: number;
  /** Fewer than `minVotes` comparisons: show, but do not rank. */
  provisional: boolean;
}

export interface RatingOptions {
  minVotes?: number;
  prior?: number;
  bootstrapSamples?: number;
  seed?: number;
  maxIterations?: number;
  tolerance?: number;
}

/** Small, fast, seedable PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(random: () => number): number {
  const u = 1 - random();
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Poisson(λ): Knuth's method for small λ, normal approximation above 30. */
export function samplePoisson(lambda: number, random: () => number): number {
  if (!(lambda > 0)) return 0;
  if (lambda >= 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gaussian(random)));
  const limit = Math.exp(-lambda);
  let count = 0;
  let product = random();
  while (product > limit) {
    count++;
    product *= random();
  }
  return count;
}

interface Edges {
  /** Model indices, i < j. */
  i: Int32Array;
  j: Int32Array;
  /** wins of i over j, and of j over i. */
  wij: Float64Array;
  wji: Float64Array;
}

/**
 * Hunter's MM iterations (simultaneous update). The virtual anchor is a free
 * player that won and lost `prior` games against every model; strengths are
 * rescaled so the anchor stays at 1, which removes BT's free scale and keeps
 * convergence fast. Returns the models' strengths (anchor excluded).
 */
function fitStrengths(
  size: number,
  edges: Edges,
  prior: number,
  init: Float64Array | null,
  maxIterations: number,
  tolerance: number,
): Float64Array {
  const strengths = init ? Float64Array.from(init) : new Float64Array(size).fill(1);
  const totalWins = new Float64Array(size).fill(prior);
  for (let e = 0; e < edges.i.length; e++) {
    totalWins[edges.i[e]] += edges.wij[e];
    totalWins[edges.j[e]] += edges.wji[e];
  }
  const anchorWins = size * prior;
  const denominators = new Float64Array(size);

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let anchorDenominator = 0;
    for (let m = 0; m < size; m++) {
      const share = (2 * prior) / (strengths[m] + 1);
      denominators[m] = share;
      anchorDenominator += share;
    }
    for (let e = 0; e < edges.i.length; e++) {
      const games = edges.wij[e] + edges.wji[e];
      if (games <= 0) continue;
      const a = edges.i[e];
      const b = edges.j[e];
      const share = games / (strengths[a] + strengths[b]);
      denominators[a] += share;
      denominators[b] += share;
    }
    const anchor = anchorWins / anchorDenominator;
    let delta = 0;
    for (let m = 0; m < size; m++) {
      const next = totalWins[m] / denominators[m] / anchor;
      delta = Math.max(delta, Math.abs(Math.log(next / strengths[m])));
      strengths[m] = next;
    }
    if (delta < tolerance) break;
  }
  return strengths;
}

/** Elo-like scale with the mean of the given models anchored at BASE_RATING. */
function toRatings(strengths: Float64Array): Float64Array {
  const ratings = strengths.map((value) => RATING_SCALE * Math.log10(value));
  const mean = ratings.reduce((sum, value) => sum + value, 0) / (ratings.length || 1);
  return ratings.map((value) => value - mean + BASE_RATING);
}

function quantile(sorted: Float64Array, q: number): number {
  if (!sorted.length) return Number.NaN;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function computeRatings(
  pairs: readonly PairwiseWins[],
  {
    minVotes = MIN_VOTES,
    prior = PRIOR_PSEUDO_COUNT,
    bootstrapSamples = BOOTSTRAP_SAMPLES,
    seed = DEFAULT_SEED,
    maxIterations = 10_000,
    tolerance = 1e-7,
  }: RatingOptions = {},
): ModelRating[] {
  if (!(prior > 0)) throw new RangeError("prior must be positive");

  // Sorted model order + merged cells keep the result independent of input order.
  const models = [
    ...new Set(
      pairs
        .filter((pair) => pair.wins > 0 && pair.winner !== pair.loser)
        .flatMap((pair) => [pair.winner, pair.loser]),
    ),
  ].sort();
  if (!models.length) return [];
  const index = new Map(models.map((model, position) => [model, position]));
  const size = models.length;

  const cells = new Map<number, { i: number; j: number; wij: number; wji: number }>();
  for (const pair of pairs) {
    if (!(pair.wins > 0) || pair.winner === pair.loser) continue;
    const winner = index.get(pair.winner)!;
    const loser = index.get(pair.loser)!;
    const [i, j] = winner < loser ? [winner, loser] : [loser, winner];
    const key = i * size + j;
    const cell = cells.get(key) ?? { i, j, wij: 0, wji: 0 };
    if (winner === i) cell.wij += pair.wins;
    else cell.wji += pair.wins;
    cells.set(key, cell);
  }
  const ordered = [...cells.entries()].sort((x, y) => x[0] - y[0]).map(([, cell]) => cell);
  const edges: Edges = {
    i: Int32Array.from(ordered, (cell) => cell.i),
    j: Int32Array.from(ordered, (cell) => cell.j),
    wij: Float64Array.from(ordered, (cell) => cell.wij),
    wji: Float64Array.from(ordered, (cell) => cell.wji),
  };

  const votes = new Float64Array(size);
  const wins = new Float64Array(size);
  for (const cell of ordered) {
    votes[cell.i] += cell.wij + cell.wji;
    votes[cell.j] += cell.wij + cell.wji;
    wins[cell.i] += cell.wij;
    wins[cell.j] += cell.wji;
  }

  const strengths = fitStrengths(size, edges, prior, null, maxIterations, tolerance);
  const ratings = toRatings(strengths);

  const samples = Array.from({ length: size }, () => new Float64Array(bootstrapSamples));
  const random = mulberry32(seed);
  const resampled: Edges = {
    i: edges.i,
    j: edges.j,
    wij: new Float64Array(ordered.length),
    wji: new Float64Array(ordered.length),
  };
  for (let sample = 0; sample < bootstrapSamples; sample++) {
    for (let e = 0; e < ordered.length; e++) {
      resampled.wij[e] = samplePoisson(edges.wij[e], random);
      resampled.wji[e] = samplePoisson(edges.wji[e], random);
    }
    // Warm start from the full fit: bootstrap fits converge in a few steps.
    const fitted = toRatings(
      fitStrengths(size, resampled, prior, strengths, maxIterations, Math.max(tolerance, 1e-5)),
    );
    for (let m = 0; m < size; m++) samples[m][sample] = fitted[m];
  }

  return models
    .map((modelKey, m) => {
      const sorted = samples[m].sort();
      const rating = ratings[m];
      return {
        modelKey,
        rating,
        ciLow: bootstrapSamples ? Math.min(rating, quantile(sorted, 0.025)) : rating,
        ciHigh: bootstrapSamples ? Math.max(rating, quantile(sorted, 0.975)) : rating,
        votes: votes[m],
        wins: wins[m],
        provisional: votes[m] < minVotes,
      };
    })
    .sort((x, y) => y.rating - x.rating || x.modelKey.localeCompare(y.modelKey));
}
