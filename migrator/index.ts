import { checkOf } from "./check.ts";
import type { CheckOptions, CheckReport } from "./check.ts";
import { migrateWith } from "./migrate.ts";
import type { MigrateOptions } from "./migrate.ts";
import type { Outcome } from "./outcome.ts";
import { PACE } from "./pace.ts";
import type { Recorded } from "./record.ts";
import { recordedOf, statusOf } from "./status.ts";
import type { RecordedOptions, Status, StatusOptions } from "./status.ts";

export { migrationFile } from "./file.ts";
export type { MigrationFile } from "./file.ts";
export type { AfterEach, CheckOptions, CheckReport, Remark } from "./check.ts";
export type { MigrateOptions } from "./migrate.ts";
export { repairRefused } from "./repaired.ts";
export type { Busy, Event, Holder, NeedsPerson, Outcome, Place, Refused } from "./outcome.ts";
export type { Earlier } from "./run.ts";
export type { Recorded } from "./record.ts";
export type { RecordedOptions, Status, StatusOptions } from "./status.ts";

/** Runs what the files still owe the database, and goes on where an earlier run died. */
export async function migrate(options: MigrateOptions): Promise<Outcome> {
  return await migrateWith(options, PACE);
}

/** Where the database stands. Reads only, and waits for no runner. */
export async function status(options: StatusOptions): Promise<Status> {
  return await statusOf(options, PACE);
}

/** Which files the record of a database holds. Reads only, and waits for no runner. */
export async function recorded(options: RecordedOptions): Promise<Recorded> {
  return await recordedOf(options, PACE);
}

/** Runs every file on an empty database and says which statements a cut-off run could not go on from. */
export async function check(options: CheckOptions): Promise<CheckReport> {
  return await checkOf(options, PACE);
}
