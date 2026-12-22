import type { MigrationFile, Unit } from "./file.ts";
import type { Holder, NeedsPerson } from "./outcome.ts";
import { byHand, RECORD } from "./record.ts";

/** Every text a person reads when a run ends before it is done. */

const LONGEST_EXCERPT = 200;

function excerptOf({ text }: Unit): string {
  const line = text.replaceAll("\n", " ");
  return line.length > LONGEST_EXCERPT ? `${line.slice(0, LONGEST_EXCERPT)} …` : line;
}

function statementOf(file: MigrationFile, unit: Unit): string {
  return `statement ${unit.number} of ${file.name} (line ${unit.line}): ${excerptOf(unit)}`;
}

function listOf(names: readonly string[]): string {
  return names.join(", ");
}

function twoLines(file: MigrationFile, unit: Unit): string {
  return `If it happened, run:\n${byHand.happened(file.name, unit)}\nIf it did not, run:\n${byHand.didNotHappen(file.name, unit)}\nThen start the runner again.`;
}

function asking(file: MigrationFile, statement: number, text: string): NeedsPerson {
  return { kind: "needs-person", file: file.name, statement, text };
}

/** `differ` is nothing where no reading from before the unit was kept. */
export function cannotTell(
  file: MigrationFile,
  unit: Unit,
  differ: readonly string[] | null,
  isChanged: boolean,
): NeedsPerson {
  const changed = isChanged
    ? "The file says something else for this statement than it said then, so look for the statement as it was. "
    : "";
  const seen =
    differ === null
      ? ""
      : differ.length === 0
        ? "No table's definition differs from how it was before. "
        : `These tables differ from how they were before: ${listOf(differ)}. The column \`before\` of its row in ${RECORD} holds how they were. `;
  return asking(
    file,
    unit.number,
    `A runner died during ${statementOf(file, unit)}\nIt cannot be told whether that statement happened. ${changed}${seen}Look at the database and compare it with what the statement does. ${twoLines(file, unit)}`,
  );
}

export function diedTooOften(file: MigrationFile, unit: Unit, attempts: number): NeedsPerson {
  return asking(
    file,
    unit.number,
    `The connection was lost ${attempts} times during ${statementOf(file, unit)}\nIt did not happen any of those times, and it may be what ends the connection or the server, so it is not tried again. Read the server's error log first. ${twoLines(file, unit)}`,
  );
}

/** `refusal` is what MySQL said where it refused a statement in the middle of the block. */
export function halfBlock(
  file: MigrationFile,
  unit: Unit,
  refusal: { readonly statement: string; readonly message: string } | null,
): NeedsPerson {
  const how =
    refusal === null
      ? `A runner died during the locked block that starts with ${statementOf(file, unit)}\nAny number of its statements may have run. `
      : `MySQL refused a statement in the middle of the locked block that starts with ${statementOf(file, unit)}\nThe statement was: ${refusal.statement}\nMySQL said: ${refusal.message}\nThe statements before it have run. `;
  return asking(
    file,
    unit.number,
    `${how}Either undo what ran by hand and then run:\n${byHand.didNotHappen(file.name, unit)}\nOr finish the block by hand and then run:\n${byHand.happened(file.name, unit)}\nThen start the runner again.`,
  );
}

export function sessionGone(file: MigrationFile, unit: Unit): NeedsPerson {
  return asking(
    file,
    unit.number,
    `An earlier run ended before ${statementOf(file, unit)}\nA statement before it in this file may have set something in that run's own session, such as a variable, and that is gone with the session. Everything before statement ${unit.number} has happened. Run the rest of the file by hand from statement ${unit.number} on, together with what sets the session before it, and then run:\n${byHand.done(file.name)}\nThen start the runner again.`,
  );
}

export function textChanged(file: MigrationFile, statement: number): NeedsPerson {
  return asking(
    file,
    statement,
    `Statement ${statement} of ${file.name} has run on this database with another text than the file has now. Put the statements that have run back in the file as they were. What has to change after they ran goes into a new file. Nothing has to be run on the database.`,
  );
}

export function earlierUnfinished(unfinished: readonly string[]): NeedsPerson {
  const [file = "", ...more] = unfinished;
  return {
    kind: "needs-person",
    file,
    statement: 0,
    text: `The way of working before this runner started ${listOf([file, ...more])} and did not finish it. Settle that in its own record, so that it says finished or does not name the file at all, and start this runner again. Write nothing into ${RECORD} for it.`,
  };
}

function whoHolds(holders: readonly Holder[] | null): string {
  if (holders === null)
    return "The database user of this program may not read which sessions those are.";
  if (holders.length === 0) return "None of them has it open at this moment.";
  const each = holders.map(
    ({ table, connection, user, host }) => `${connection} (${user}@${host}, ${table})`,
  );
  return `These sessions have it open: ${each.join(", ")}.`;
}

export function gaveUp(
  file: MigrationFile,
  unit: Unit,
  tables: readonly string[],
  holders: readonly Holder[] | null,
): string {
  return `Other sessions kept ${tables.length === 0 ? "a table" : listOf(tables)} busy, so MySQL refused ${statementOf(file, unit)}\n${whoHolds(holders)} The statement has not happened, and what ran before it is on record. End those sessions or wait until they are done, and start the runner again. It goes on at this statement.`;
}

/** The statement has happened, and its row could not be marked finished. */
export function unrecorded(
  file: MigrationFile,
  unit: Unit,
  holders: readonly Holder[] | null,
): string {
  return `Other sessions kept ${RECORD} busy, so it could not be recorded that this has happened: ${statementOf(file, unit)}\n${whoHolds(holders)} End those sessions or wait until they are done, and run:\n${byHand.happened(file.name, unit)}\nThen start the runner again.`;
}

export function refusedBy(file: MigrationFile, unit: Unit, message: string): string {
  return `MySQL refused ${statementOf(file, unit)}\nMySQL said: ${message}\nThe statement changed nothing, and what ran before it is on record. Change the statement in this file, or the data it stumbles over, and start the runner again. It goes on at this statement.`;
}
