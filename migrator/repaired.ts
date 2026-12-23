import { migrationFile } from "./file.ts";
import type { MigrationFile } from "./file.ts";

/** What stands in the printed line until somebody writes the reason there. */
export const WHY = "<why>";

function lineOf(number: string, why: string): string {
  return `-- changed from statement ${number}: ${why}`;
}

/** The first line of a landed file that changed because a database refused statement `number`. */
export function repairLine(number: number): string {
  return lineOf(String(number), WHY);
}

const REPAIR_LINE = new RegExp(`^${lineOf("([1-9]\\d*)", `\\s*(?!${WHY}$)\\S`)}`, "u");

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

/**
 * Why `now` may not take the place of `was`, the same file as it landed, or
 * nothing where it may. A database that was refused a statement meets that one
 * again, so the statement the first line names has to be the first that changed.
 * The ones before it have run there. The runner compares those with the file,
 * and the `SET` lines among them it runs again, because they set the session
 * the later ones run in.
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
  const change = firstChange(landed, stands);
  if (change === null) {
    return `No statement of ${name} changed, and something around them did. Put the file back as it landed, comments and white space included.`;
  }
  const { number, said } = change;
  if (number > landed.statements) {
    return `In ${name} ${said}, after everything that landed. Put the file back as it landed, and write that statement in a new migration.`;
  }
  const right = `\`${repairLine(number)}\`, with the reason in the place of ${WHY}`;
  const first = firstLineOf(now);
  const named = REPAIR_LINE.exec(first)?.[1];
  if (named === undefined || first === firstLineOf(was)) {
    const line =
      named === undefined
        ? "does not say from which statement on it changed and why"
        : "is the one it landed with, which is about an earlier change";
    return `In ${name} ${said}, and the first line of the file ${line}. Put the file back as it landed, comments included, and make the change in a new migration. Only where a database refused statement ${number} does the change belong in this file. Then its first line is ${right}.`;
  }
  if (Number(named) !== number) {
    return `The first line of ${name} says that it changed from statement ${named} on, and the first change is that ${said}. A database goes on at the statement it refused and never runs the ones before it again, so the first line names the first statement that changed. Where a database refused statement ${number}, that line is ${right}. Where none did, put statement ${number} back as it landed.`;
  }
  return null;
}
