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
  /** The statement with this number has run, and the file no longer says what the row says. */
  | { readonly is: "changed"; readonly number: number }
  /** A runner died in the statement with this number, and the file has no unit there now. */
  | { readonly is: "missing"; readonly number: number }
  /** Every unit has finished, and the row for the whole file is missing. */
  | { readonly is: "closing" }
  /** This unit is the next one. An unfinished row means that a runner died while the unit ran. */
  | { readonly is: "unit"; readonly unit: Unit; readonly cutOff: Row | null };

export function owes({ units }: Pick<MigrationFile, "units">, rows: readonly Row[]): Owed {
  if (rows.some(({ number }) => number === WHOLE_FILE)) return { is: "done" };
  const byNumber = new Map(rows.map((row) => [row.number, row]));
  const recorded = units.filter(({ kind }) => kind !== "session");
  const unitOf = new Map(recorded.map((unit) => [unit.number, unit]));
  const changed = rows.find(
    ({ number, hash, isFinished }) => isFinished && unitOf.get(number)?.hash !== hash,
  );
  if (changed !== undefined) return { is: "changed", number: changed.number };
  const missing = rows.find(({ number }) => !unitOf.has(number));
  if (missing !== undefined) return { is: "missing", number: missing.number };
  const unit = recorded.find(({ number }) => byNumber.get(number)?.isFinished !== true);
  if (unit === undefined) return { is: "closing" };
  return { is: "unit", unit, cutOff: byNumber.get(unit.number) ?? null };
}

/** What a unit needs of the session and would not find there. */
export type Lost =
  /** Whatever an earlier statement of the file set. */
  "setting" | NonNullable<Unit["reads"]>;

/**
 * What running `unit` in a session that began at statement `from` would do
 * without. The session lines before that one have run again. The runner's own
 * statements stand between any two units, so a count is never there.
 */
export function lostFor(
  { units }: Pick<MigrationFile, "units">,
  { reads }: Unit,
  from: number,
): Lost | null {
  if (reads === "last count") return reads;
  const elsewhere = units.filter(({ kind, number }) => kind !== "session" && number < from);
  if (elsewhere.some(({ leavesSession }) => leavesSession)) return "setting";
  return reads === "last id" && elsewhere.length > 0 ? reads : null;
}

/** Refuses names of an earlier way of working that are not the names of the files: every file would run again. */
export function requireSameNames(
  files: readonly MigrationFile[],
  finished: readonly string[],
): void {
  const names = new Set(files.map(({ name }) => name));
  const [first] = finished;
  if (first === undefined || finished.some((name) => names.has(name))) return;
  throw new Error(
    `earlier says that ${first} has finished, and none of its names is the name of a file: the first of those is ${files[0]?.name ?? "missing, since there are no files"}. The runner tells files apart by their names, so it would run every one of them again. Let earlier answer the names as the files have them, equal to the letter and with their ending`,
  );
}
