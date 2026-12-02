export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Random value in [base*(1-ratio), base*(1+ratio)]. Used to avoid many keys/timers firing at the same moment. */
export function jitter(base: number, ratio = 0.2): number {
  const delta = base * ratio;
  return Math.round(base - delta + Math.random() * 2 * delta);
}
