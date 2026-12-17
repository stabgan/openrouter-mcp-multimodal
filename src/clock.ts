/** Time as the server sees it, so tests can run waits and retries without waiting. */
export interface Clock {
  sleep(ms: number): Promise<unknown>;
  now(): number;
}

export const realClock: Clock = { sleep: (ms) => Bun.sleep(ms), now: () => Date.now() };
