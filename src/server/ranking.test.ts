import { describe, expect, it } from "bun:test";
import {
  BASE_RATING,
  MIN_VOTES,
  computeRatings,
  mulberry32,
  samplePoisson,
  type PairwiseWins,
} from "./ranking";

const byKey = (ratings: ReturnType<typeof computeRatings>) =>
  Object.fromEntries(ratings.map((rating) => [rating.modelKey, rating]));

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

describe("mulberry32 / samplePoisson", () => {
  it("is deterministic for a seed", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const first = Array.from({ length: 5 }, a);
    expect(Array.from({ length: 5 }, b)).toEqual(first);
    expect(first.every((value) => value >= 0 && value < 1)).toBe(true);
  });

  it("samples Poisson counts with the right mean (small and large λ)", () => {
    const random = mulberry32(7);
    for (const lambda of [3, 80]) {
      const draws = Array.from({ length: 4_000 }, () => samplePoisson(lambda, random));
      expect(Math.abs(mean(draws) - lambda)).toBeLessThan(lambda * 0.05);
      expect(draws.every((value) => Number.isInteger(value) && value >= 0)).toBe(true);
    }
    expect(samplePoisson(0, random)).toBe(0);
  });
});

describe("computeRatings", () => {
  it("returns nothing without votes", () => {
    expect(computeRatings([])).toEqual([]);
    expect(computeRatings([{ winner: "a", loser: "b", wins: 0 }])).toEqual([]);
  });

  it("gives evenly matched models the base rating", () => {
    const ratings = computeRatings([
      { winner: "a", loser: "b", wins: 25 },
      { winner: "b", loser: "a", wins: 25 },
    ]);
    for (const rating of ratings) expect(rating.rating).toBeCloseTo(BASE_RATING, 6);
  });

  it("maps a 3:1 head-to-head to ~190 Elo points (slightly shrunk by the prior)", () => {
    const ratings = byKey(
      computeRatings([
        { winner: "a", loser: "b", wins: 300 },
        { winner: "b", loser: "a", wins: 100 },
      ]),
    );
    const gap = ratings.a.rating - ratings.b.rating;
    const exact = 400 * Math.log10(3);
    expect(gap).toBeLessThan(exact);
    expect(gap).toBeGreaterThan(exact - 5);
    expect(mean([ratings.a.rating, ratings.b.rating])).toBeCloseTo(BASE_RATING, 6);
  });

  it("orders a transitive set, anchors the mean at 1000 and counts votes/wins", () => {
    const pairs: PairwiseWins[] = [
      { winner: "a", loser: "b", wins: 30 },
      { winner: "b", loser: "a", wins: 10 },
      { winner: "b", loser: "c", wins: 30 },
      { winner: "c", loser: "b", wins: 10 },
      { winner: "a", loser: "c", wins: 35 },
      { winner: "c", loser: "a", wins: 5 },
    ];
    const ratings = computeRatings(pairs);
    expect(ratings.map((rating) => rating.modelKey)).toEqual(["a", "b", "c"]);
    expect(mean(ratings.map((rating) => rating.rating))).toBeCloseTo(BASE_RATING, 6);
    const a = byKey(ratings).a;
    expect(a.votes).toBe(80);
    expect(a.wins).toBe(65);
  });

  it("keeps undefeated and winless models finite", () => {
    const ratings = byKey(
      computeRatings([
        { winner: "champ", loser: "mid", wins: 40 },
        { winner: "mid", loser: "loser", wins: 25 },
        { winner: "mid", loser: "champ", wins: 0 },
      ]),
    );
    for (const rating of Object.values(ratings)) {
      expect(Number.isFinite(rating.rating)).toBe(true);
      expect(Number.isFinite(rating.ciLow)).toBe(true);
      expect(Number.isFinite(rating.ciHigh)).toBe(true);
    }
    expect(ratings.champ.rating).toBeGreaterThan(ratings.mid.rating);
    expect(ratings.mid.rating).toBeGreaterThan(ratings.loser.rating);
  });

  it("is deterministic and independent of input order", () => {
    const pairs: PairwiseWins[] = [
      { winner: "x", loser: "y", wins: 12 },
      { winner: "y", loser: "z", wins: 9 },
      { winner: "z", loser: "x", wins: 4 },
      { winner: "y", loser: "x", wins: 7 },
    ];
    const first = computeRatings(pairs);
    expect(computeRatings(pairs)).toEqual(first);
    expect(computeRatings([...pairs].reverse())).toEqual(first);
    // Split cells are merged.
    expect(
      computeRatings([...pairs, { winner: "x", loser: "y", wins: 0 }]),
    ).toEqual(first);
  });

  it("produces 95% intervals that contain the rating and shrink with more data", () => {
    const small = byKey(
      computeRatings([
        { winner: "a", loser: "b", wins: 6 },
        { winner: "b", loser: "a", wins: 4 },
      ]),
    );
    const large = byKey(
      computeRatings([
        { winner: "a", loser: "b", wins: 600 },
        { winner: "b", loser: "a", wins: 400 },
      ]),
    );
    for (const rating of [...Object.values(small), ...Object.values(large)]) {
      expect(rating.ciLow).toBeLessThanOrEqual(rating.rating);
      expect(rating.ciHigh).toBeGreaterThanOrEqual(rating.rating);
    }
    const width = (r: { ciLow: number; ciHigh: number }) => r.ciHigh - r.ciLow;
    expect(width(large.a)).toBeLessThan(width(small.a) / 3);
    expect(width(large.a)).toBeGreaterThan(0);
  });

  it("flags models under MIN_VOTES as provisional", () => {
    const ratings = byKey(
      computeRatings([
        { winner: "a", loser: "b", wins: MIN_VOTES },
        { winner: "c", loser: "a", wins: 1 },
      ]),
    );
    expect(ratings.a.provisional).toBe(false);
    expect(ratings.b.provisional).toBe(false);
    expect(ratings.c.provisional).toBe(true);
    expect(computeRatings([{ winner: "a", loser: "b", wins: 3 }], { minVotes: 3 })[0].provisional).toBe(false);
  });

  it("stays fast enough for a realistic catalog", () => {
    const random = mulberry32(1);
    const models = Array.from({ length: 30 }, (_, index) => `m${index}`);
    const pairs: PairwiseWins[] = [];
    for (const winner of models)
      for (const loser of models)
        if (winner !== loser) pairs.push({ winner, loser, wins: Math.floor(random() * 40) });
    const started = performance.now();
    expect(computeRatings(pairs)).toHaveLength(30);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
