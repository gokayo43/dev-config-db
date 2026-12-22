import type { MigrationFile, Unit } from "./file.ts";

/** One row of the record. Number 0 says the whole file is done. */
export interface Row {
  readonly file: string;
  readonly number: number;
  readonly hash: string;
  readonly attempts: number;
  readonly isFinished: boolean;
}

/** The number of the row that says a file is done. */
export const WHOLE_FILE = 0;

/** What a file still owes a database, by the record's rows of that file. */
export type Owed =
  | { readonly is: "done" }
  /** The statement with this number has a row, and the file no longer says what the row says. */
  | { readonly is: "changed"; readonly number: number }
  /** Every unit has finished, and the row for the whole file is missing. */
  | { readonly is: "closing" }
  /** This unit is the next one. An unfinished row means that a runner died while the unit ran. */
  | { readonly is: "unit"; readonly unit: Unit; readonly cutOff: Row | null };

/** The first unit with this number or a higher one that the record keeps a row of. */
export function recordedFrom({ units }: MigrationFile, number: number): Unit | undefined {
  return units.find((unit) => unit.number >= number && unit.kind !== "session");
}

export function owes({ units }: Pick<MigrationFile, "units">, rows: readonly Row[]): Owed {
  if (rows.some(({ number }) => number === WHOLE_FILE)) return { is: "done" };
  const byNumber = new Map(rows.map((row) => [row.number, row]));
  const recorded = units.filter(({ kind }) => kind !== "session");
  const changed = rows.find(({ number, hash, isFinished }) => {
    const unit = recorded.find((each) => each.number === number);
    return unit === undefined || (isFinished && unit.hash !== hash);
  });
  if (changed !== undefined) return { is: "changed", number: changed.number };
  const unit = recorded.find(({ number }) => byNumber.get(number)?.isFinished !== true);
  if (unit === undefined) return { is: "closing" };
  return { is: "unit", unit, cutOff: byNumber.get(unit.number) ?? null };
}

/**
 * Whether going on at `unit` in a new session would run it without what an
 * earlier statement of its file left in the old one.
 */
export function hasLostSession({ units }: MigrationFile, unit: Unit): boolean {
  return units.some(({ number, leavesSession }) => leavesSession && number < unit.number);
}
