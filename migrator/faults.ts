import { isForeign } from "../.github/actions/_lib/foreign.ts";

/** What an error from the program's own `mysql2` says, in the three ways the runner acts on it. */
export interface Fault {
  /** The number of MySQL's refusal of the statement; nothing where the error is about anything else. */
  readonly errno: number | null;
  readonly message: string;
  /** The connection is gone, or was never made, and a new one may answer. */
  readonly isLost: boolean;
  /** Somebody else held what the statement needed, so the same statement may go through later. */
  readonly isBusy: boolean;
}

/** MySQL's answer about a table there is not. */
export const NO_SUCH_TABLE = 1146;

/** What MySQL answers about the session or the server rather than about the statement. */
const GONE = new Set([
  1040, // too many connections
  1053, // the server is shutting down, which is also what a killed session's statement gets
  1152, // the connection was aborted
  1159, // a read from the client timed out
  1161, // a write to the client timed out
  1203, // too many connections of this user
  1226, // too many of what this user may have, connections among them
  3169, // the session was killed
  4031, // the session was idle too long
]);

/** What MySQL answers where somebody else held what the statement needed. */
export const BUSY: ReadonlySet<number> = new Set([
  1205, // waited too long for a lock, also at the end of a finished copy of a table
  1213, // chosen to end a deadlock
  1799, // the changes others made during the copy no longer fit their log, so the copy is thrown away
]);

/** Set by mysql2 on a handshake that failed for good, which a second try would not mend. */
const isHandshake = (code: unknown): boolean =>
  typeof code === "string" && (code.startsWith("HANDSHAKE_") || code.startsWith("AUTH_"));

export function faultOf(error: unknown): Fault {
  const message = error instanceof Error ? error.message : String(error);
  const { errno, code, fatal } = isForeign(error) ? error : {};
  // The system's own error numbers are below zero, and MySQL's start at 1000.
  if (typeof errno === "number" && errno >= 1000) {
    return GONE.has(errno)
      ? { errno: null, message, isLost: true, isBusy: false }
      : { errno, message, isLost: false, isBusy: BUSY.has(errno) };
  }
  return { errno: null, message, isLost: fatal === true && !isHandshake(code), isBusy: false };
}
