import { migrationFile } from "./file.ts";
import type { MigrationFile } from "./file.ts";

/** The first line of a landed file that changed because a database refused statement `number`. */
export function repairLine(number: number): string {
  return `-- changed from statement ${number}: <why>`;
}

const REPAIR_LINE = /^-- changed from statement ([1-9]\d*):\s*\S/u;

function firstLineOf(sql: string): string {
  return (sql.split("\n", 1)[0] ?? "").replace(/^\uFEFF/u, "").trimEnd();
}

/** The file, or why it cannot be read. */
function readFrom(name: string, sql: string): MigrationFile | string {
  try {
    return migrationFile(name, sql);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The first statement that is not the same in both, and what a person reads of it. */
interface Change {
  readonly number: number;
  readonly said: string;
}

function firstChange(landed: MigrationFile, stands: MigrationFile): Change | null {
  const longest = landed.units.length > stands.units.length ? landed : stands;
  const at = longest.units.findIndex(
    (_unit, index) => landed.units[index]?.text !== stands.units[index]?.text,
  );
  const was = landed.units[at];
  const is = stands.units[at];
  if (is !== undefined) {
    const how = was === undefined ? "is new" : "is not as it landed";
    return { number: is.number, said: `statement ${is.number} (line ${is.line}) ${how}` };
  }
  if (was === undefined) return null;
  return {
    number: was.number,
    said: `statement ${was.number} (line ${was.line} as it landed) is gone`,
  };
}

/** No first line speaks for the change. `hasLanded` where there is one, from an earlier change. */
function unsaid(
  name: string,
  { statements }: MigrationFile,
  change: Change | null,
  hasLanded: boolean,
): string {
  if (change === null) {
    return `No statement of ${name} changed, and something around them did. Put the file back as it landed, comments and white space included.`;
  }
  const { number, said } = change;
  if (number > statements) {
    return `In ${name} ${said}, after everything that landed. Put the file back as it landed, and write that statement in a new migration.`;
  }
  const line = hasLanded
    ? "is the one it landed with, which is about an earlier change"
    : "does not say from which statement on it changed";
  return `In ${name} ${said}, and the first line of the file ${line}. Put the file back as it landed, comments included, and make the change in a new migration. Only where a database refused statement ${number} does the change belong in this file. Then its first line is \`${repairLine(number)}\`, with the reason in the place of <why>.`;
}

/**
 * Why `now` may not take the place of `was`, the same file as it landed, or
 * nothing where it may. A database that was refused the statement the first
 * line names has run the ones before it, and the runner compares each of those
 * with the file, so they stay as they are.
 */
export function repairRefused(name: string, was: string, now: string): string | null {
  const landed = readFrom(name, was);
  if (typeof landed === "string") {
    return `As it landed, ${landed}. So nobody can tell which of its statements are still the same, and no first line lets it change. Put the file back as it landed.`;
  }
  const stands = readFrom(name, now);
  if (typeof stands === "string") {
    return `${stands}. Mend that first, since the statements of the file are compared with those that landed.`;
  }
  const first = firstLineOf(now);
  const said = REPAIR_LINE.exec(first)?.[1];
  const change = firstChange(landed, stands);
  if (said === undefined || first === firstLineOf(was)) {
    return unsaid(name, landed, change, said !== undefined);
  }
  const from = Number(said);
  const says = `The first line of ${name} says that it changed from statement ${said} on`;
  if (from > landed.statements) {
    return `${says}, and statement ${landed.statements} is its last one as it landed. Name the statement that the database refused. A statement after the last one goes into a new migration.`;
  }
  const holding = landed.units.findLast(({ number }) => number <= from);
  if (holding !== undefined && holding.number < from) {
    return `${says}. That one is inside the LOCK TABLES block that starts at statement ${holding.number} (line ${holding.line} as it landed), and a block runs as one. Write \`${repairLine(holding.number)}\`.`;
  }
  if (change !== null && change.number < from) {
    return `${says}, and ${change.said}. A database that was refused statement ${said} has run the ones before it and never runs them again. Put statement ${change.number} back as it landed. Where that is the one the database refused, the first line is \`${repairLine(change.number)}\`.`;
  }
  return null;
}
