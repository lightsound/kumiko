export type Rng = () => number;

export function rngFromSeed(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function int(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

export function chance(rng: Rng, probability: number): boolean {
  return rng() < probability;
}

export function pick<T>(rng: Rng, values: readonly T[]): T {
  return values[Math.floor(rng() * values.length)];
}

export function shuffled<T>(rng: Rng, values: readonly T[]): T[] {
  const out = [...values];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1));
    [out[index], out[other]] = [out[other], out[index]];
  }
  return out;
}

export function failureIf(condition: boolean, message: string): string | null {
  return condition ? message : null;
}

export function firstFailure(failures: Iterable<string | null>): string | null {
  for (const failure of failures) {
    if (failure) return failure;
  }
  return null;
}

export function seededFailure(seedCount: number, check: (seed: number) => string | null): string | null {
  for (let seed = 1; seed <= seedCount; seed += 1) {
    const failure = check(seed);
    if (failure) return `seed ${seed}: ${failure}`;
  }
  return null;
}
