import { setTimeout as after } from "node:timers/promises";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** The longest the runner is silent while it pauses. */
const LONGEST_SILENCE = 10 * SECOND;

/** Half of what MySQL keeps a silent session, so that a pause is heard in time on a slow machine too. */
const silenceFor = (idleSeconds: number): number =>
  Math.min(LONGEST_SILENCE, (idleSeconds * SECOND) / 2);

const IDLE_SECONDS = 30;

/** Every length of time the runner decides on, and the clock it reads. Milliseconds, but where MySQL counts in seconds. */
export interface Pace {
  readonly now: () => number;
  /** Ends early, without an error, when the signal does. */
  readonly sleep: (length: number, signal: AbortSignal) => Promise<void>;
  /** How long one question for the runner's lock may wait. The signal is looked at between two. */
  readonly lockSeconds: number;
  /** How long a statement waits for a table or a row. Shorter than MySQL's own, since every query on that table queues behind it. */
  readonly waitSeconds: number;
  /** How long MySQL keeps a silent session, and with it the lock of a runner whose network is gone. */
  readonly idleSeconds: number;
  /** The longest the runner itself is silent while it pauses. */
  readonly silence: number;
  /** The pauses between two tries, the last one repeated. With 20 seconds alone, half the queries on the busy table took over two seconds. */
  readonly pauses: readonly number[];
  /** How long it keeps trying one unit, or a server that does not answer. */
  readonly patience: number;
}

export const PACE: Pace = {
  now: Date.now,
  sleep: async (length, signal) => {
    try {
      await after(length, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  },
  lockSeconds: 10,
  waitSeconds: 10,
  idleSeconds: IDLE_SECONDS,
  silence: silenceFor(IDLE_SECONDS),
  pauses: [20, 40, 80, 160, 300].map((seconds) => seconds * SECOND),
  patience: 15 * MINUTE,
};

/** Shorter waits than the runner's own, for a test of the program. */
export interface Waits {
  /** How long a statement waits for a table or a row: whole seconds from 1 to 10, and 10 where it is left out. */
  readonly waitSeconds?: number | undefined;
  /** How long MySQL keeps the runner's silent session, and its lock: whole seconds from 1 to 30, and 30 where it is left out. */
  readonly idleSeconds?: number | undefined;
}

/** A wait that is handed in, which MySQL would cut without an error where it is too large. */
function secondsIn(
  option: keyof Waits,
  value: number | undefined,
  longest: number,
): number | undefined {
  if (value === undefined || (Number.isInteger(value) && value >= 1 && value <= longest)) {
    return value;
  }
  throw new Error(
    `${option} takes a whole number of seconds from 1 to ${longest}, and not ${value}`,
  );
}

/** `pace` with the waits that are handed in, and a silence that keeps the session. */
export function pacedBy(pace: Pace, waits: Waits): Pace {
  const waitSeconds = secondsIn("waitSeconds", waits.waitSeconds, PACE.waitSeconds);
  const idleSeconds = secondsIn("idleSeconds", waits.idleSeconds, PACE.idleSeconds);
  const idle = idleSeconds ?? pace.idleSeconds;
  return {
    ...pace,
    waitSeconds: waitSeconds ?? pace.waitSeconds,
    idleSeconds: idle,
    silence: silenceFor(idle),
  };
}

/** One wait for one thing: the pauses it takes, counted from the first refusal. */
export class Patience {
  readonly #pace: Pace;
  readonly #pauses: readonly number[];
  #since: number | null = null;
  #turn = 0;

  constructor(pace: Pace, pauses: readonly number[]) {
    this.#pace = pace;
    this.#pauses = pauses;
  }

  /** How long to pause before the next try, or nothing where it has lasted long enough. */
  next(): number | undefined {
    const now = this.#pace.now();
    this.#since ??= now;
    if (now - this.#since >= this.#pace.patience) return undefined;
    const pause = this.#pauses[Math.min(this.#turn, this.#pauses.length - 1)];
    this.#turn += 1;
    return pause;
  }

  reset(): void {
    this.#since = null;
    this.#turn = 0;
  }
}
