import type { GameState } from "../contracts.ts";

const COLOURS = ["red", "blue", "green"] as const;

/** Small seeded generator (mulberry32). Same seed, same numbers, every time. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makePanel(seed: number): Pick<GameState, "wheels" | "breakers"> {
  const next = rng(seed);
  const colours: string[] = [...COLOURS];
  for (let i = colours.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [colours[i], colours[j]] = [colours[j]!, colours[i]!];
  }
  const tag = Math.floor(next() * colours.length);
  return {
    wheels: colours.map((colour, i) => ({ colour, tagged: i === tag })),
    breakers: [1, 2, 3, 4].map((n) => ({ n, lamp: next() < 0.5 ? "amber" : "green" })),
  };
}
