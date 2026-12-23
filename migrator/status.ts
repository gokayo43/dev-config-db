import type { Connection } from "mysql2/promise";

import { Database, numberAt } from "./database.ts";
import type { MigrationFile } from "./file.ts";
import type { Place } from "./outcome.ts";
import { owes, requireSameNames, WHOLE_FILE } from "./owed.ts";
import type { Row } from "./owed.ts";
import type { Pace } from "./pace.ts";
import { rowsOf } from "./record.ts";
import type { Earlier } from "./run.ts";

/** The files a database has rows of, also those the caller does not have. */
export interface Recorded {
  readonly finished: readonly string[];
  /** Files of which something ran, or was about to, and that are not done. */
  readonly unfinished: readonly string[];
}

export interface RecordedOptions {
  readonly connect: () => Promise<Connection>;
}

export type Status =
  | { readonly kind: "up-to-date" }
  | {
      readonly kind: "behind";
      /** The files still to run, in order. */
      readonly files: readonly string[];
      /** No run has asked yet what an earlier way of working did here. */
      readonly isEarlierToBeTakenOver: boolean;
    }
  /** Some session holds the lock. `at` is where the record stands, and nothing where it owes nothing. */
  | { readonly kind: "running"; readonly at: Place | null }
  /** A runner died in this statement, and no other has started since. */
  | ({ readonly kind: "cut-off" } & Place);

export interface StatusOptions {
  readonly connect: () => Promise<Connection>;
  readonly lockName: string;
  readonly files: readonly MigrationFile[];
  readonly earlier: Earlier;
}

/** The connection that holds the lock, or nothing. */
async function holderOf(db: Database, lockName: string): Promise<number | null> {
  const [row] = await db.rows("SELECT COALESCE(IS_USED_LOCK(?), 0) AS holder", [lockName]);
  const holder = numberAt(row, "holder");
  return holder === 0 ? null : holder;
}

interface Standing {
  readonly at: Place;
  readonly isCutOff: boolean;
}

/** Where a file stands, or nothing where it owes nothing. */
function standingOf(file: MigrationFile, rows: readonly Row[]): Standing | null {
  const owed = owes(file, rows);
  if (owed.is === "done") return null;
  const died = rows.find(({ isFinished }) => !isFinished);
  const standing = (statement: number): Standing => ({
    at: { file: file.name, statement },
    isCutOff: died !== undefined,
  });
  if (died !== undefined) return standing(died.number);
  switch (owed.is) {
    case "unit":
      return standing(owed.unit.number);
    case "changed":
    case "missing":
      return standing(owed.number);
    case "closing":
      return standing(WHOLE_FILE);
  }
}

async function read(
  db: Database,
  { files, earlier }: StatusOptions,
  isRunning: boolean,
): Promise<Status> {
  const rows = await rowsOf(db);
  const finished = rows.hasTakenOver ? [] : (await earlier(db.connection)).finished;
  requireSameNames(files, finished);
  const owing = files
    .filter(({ name }) => !finished.includes(name))
    .flatMap((file) => standingOf(file, rows.of(file.name)) ?? []);
  const { at, isCutOff } = owing.find((each) => each.isCutOff) ??
    owing[0] ?? { at: null, isCutOff: false };
  if (isRunning) return { kind: "running", at };
  if (at !== null && isCutOff) return { kind: "cut-off", ...at };
  if (at === null && rows.hasTakenOver) return { kind: "up-to-date" };
  return {
    kind: "behind",
    files: owing.map((each) => each.at.file),
    isEarlierToBeTakenOver: !rows.hasTakenOver,
  };
}

const isSamePlace = (one: Place | null, other: Place): boolean =>
  one?.file === other.file && one.statement === other.statement;

export async function statusOf(options: StatusOptions, pace: Pace): Promise<Status> {
  const db = new Database(await options.connect(), pace);
  try {
    /** Where the last reading found a unit unfinished that nobody was at. */
    let left: Place | null = null;
    for (;;) {
      const holder = await holderOf(db, options.lockName);
      const status = await read(db, options, holder !== null);
      if (holder !== (await holderOf(db, options.lockName))) continue;
      // A runner can have come and gone between those two looks, and its row is finished by now.
      if (status.kind !== "cut-off" || isSamePlace(left, status)) return status;
      left = status;
    }
  } finally {
    await db.close();
  }
}

export async function recordedOf({ connect }: RecordedOptions, pace: Pace): Promise<Recorded> {
  const db = new Database(await connect(), pace);
  try {
    const rows = await rowsOf(db);
    const isDone = (file: string): boolean =>
      rows.of(file).some(({ number }) => number === WHOLE_FILE);
    return {
      finished: rows.files.filter(isDone),
      unfinished: rows.files.filter((file) => !isDone(file)),
    };
  } finally {
    await db.close();
  }
}
