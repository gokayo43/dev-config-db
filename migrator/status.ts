import type { Connection } from "mysql2/promise";

import { Database, numberAt } from "./database.ts";
import type { MigrationFile } from "./file.ts";
import type { Place } from "./outcome.ts";
import { owes } from "./owed.ts";
import type { Pace } from "./pace.ts";
import { rowsOf } from "./record.ts";
import type { Earlier } from "./run.ts";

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

async function read(
  db: Database,
  { files, earlier }: StatusOptions,
  isRunning: boolean,
): Promise<Status> {
  const rows = await rowsOf(db);
  const finished = rows.hasTakenOver ? [] : (await earlier(db.connection)).finished;
  const owing = files.flatMap(({ name, units }) => {
    const owed = owes({ units }, rows.of(name));
    if (owed.is === "done" || finished.includes(name)) return [];
    const died = rows.of(name).find(({ isFinished }) => !isFinished);
    const next = owed.is === "unit" ? owed.unit.number : owed.is === "changed" ? owed.number : 0;
    return [{ file: name, statement: died?.number ?? next, isCutOff: died !== undefined }];
  });
  const { file, statement, isCutOff } = owing.find((place) => place.isCutOff) ?? owing[0] ?? {};
  const at = file === undefined || statement === undefined ? null : { file, statement };
  if (isRunning) return { kind: "running", at };
  if (at !== null && isCutOff === true) return { kind: "cut-off", ...at };
  if (at === null && rows.hasTakenOver) return { kind: "up-to-date" };
  return {
    kind: "behind",
    files: owing.map((place) => place.file),
    isEarlierToBeTakenOver: !rows.hasTakenOver,
  };
}

export async function statusOf(options: StatusOptions, pace: Pace): Promise<Status> {
  const db = new Database(await options.connect(), pace);
  try {
    for (;;) {
      const holder = await holderOf(db, options.lockName);
      const status = await read(db, options, holder !== null);
      if (holder === (await holderOf(db, options.lockName))) return status;
    }
  } finally {
    await db.close();
  }
}
