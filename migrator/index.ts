import { checkOf } from "./check.ts";
import type { CheckOptions, CheckReport } from "./check.ts";
import { migrateWith } from "./migrate.ts";
import type { MigrateOptions } from "./migrate.ts";
import type { Outcome } from "./outcome.ts";
import { PACE } from "./pace.ts";
import { statusOf } from "./status.ts";
import type { Status, StatusOptions } from "./status.ts";

export { migrationFile } from "./file.ts";
export type { MigrationFile } from "./file.ts";
export type { AfterEach, CheckOptions, CheckReport, Remark } from "./check.ts";
export type { MigrateOptions } from "./migrate.ts";
export type { Busy, Event, Holder, NeedsPerson, Outcome, Place, Refused } from "./outcome.ts";
export type { Earlier } from "./run.ts";
export type { Status, StatusOptions } from "./status.ts";

/** Runs what the files still owe the database, and goes on where an earlier run died. */
export async function migrate(options: MigrateOptions): Promise<Outcome> {
  return await migrateWith(options, PACE);
}

/** Where the database stands. Reads only, and waits for no runner. */
export async function status(options: StatusOptions): Promise<Status> {
  return await statusOf(options, PACE);
}

/** Runs every file on an empty database and says which statements a cut-off run could not go on from. */
export async function check(options: CheckOptions): Promise<CheckReport> {
  return await checkOf(options, PACE);
}
