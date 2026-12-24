import type { MigrationFile, Unit } from "./file.ts";
import type { Holder, NeedsPerson } from "./outcome.ts";
import { lostFor } from "./owed.ts";
import type { Lost } from "./owed.ts";
import { byHand, RECORD } from "./record.ts";
import { repairLine, WHY } from "./repaired.ts";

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
  return `If it happened, run:\n${byHand.happened(file.name, unit)}\nIf it did not, run:\n${byHand.didNotHappen(file.name, unit.number)}\nThen start the runner again.`;
}

function asking(file: MigrationFile, statement: number, text: string): NeedsPerson {
  return { kind: "needs-person", file: file.name, statement, text };
}

/** `differ` is nothing where there is no reading from before the statement to compare with. */
function seenOf(differ: readonly string[] | null): string {
  if (differ === null) return "";
  return differ.length === 0
    ? "No table's definition differs from how it was before. "
    : `These tables differ from how they were before: ${listOf(differ)}. The column \`before\` of its row in ${RECORD} holds how they were. `;
}

export function cannotTell(
  file: MigrationFile,
  unit: Unit,
  differ: readonly string[] | null,
): NeedsPerson {
  return asking(
    file,
    unit.number,
    `A runner died during ${statementOf(file, unit)}\nIt cannot be told whether that statement happened. ${seenOf(differ)}Look at the database and compare it with what the statement does. ${twoLines(file, unit)}`,
  );
}

export function diedTooOften(file: MigrationFile, unit: Unit, attempts: number): NeedsPerson {
  return asking(
    file,
    unit.number,
    `The connection was lost ${attempts} times during ${statementOf(file, unit)}\nIt did not happen any of those times, and it may be what ends the connection or the server, so it is not tried again. Read the server's error log first. ${twoLines(file, unit)}`,
  );
}

/** What a landed file needs where it changes from `unit` on. */
function landedSays({ number }: Unit): string {
  return `If you change a statement in a file that has landed, the file says so in its first line, with the reason in the place of ${WHY}:\n${repairLine(number)}`;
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
  const undone =
    refusal === null
      ? "Either undo what ran by hand and then run:"
      : `Either undo what ran by hand, and change the statement in this file, or the data it stumbles over. ${landedSays(unit)}\nThen run:`;
  return asking(
    file,
    unit.number,
    `${how}${undone}\n${byHand.didNotHappen(file.name, unit.number)}\nOr finish the block by hand and then run:\n${byHand.happened(file.name, unit)}\nThen start the runner again.`,
  );
}

/** Why a unit cannot run in a session that has not what it needs, and what a person puts in its place. */
const LOST: { readonly [Kind in Lost]: { readonly why: string; readonly instead: string } } = {
  setting: {
    why: "A statement before it in this file may have set something in the session, such as a variable, and that is gone with the session.",
    instead: "together with what sets the session before it",
  },
  "last id": {
    why: "It reads LAST_INSERT_ID(), which MySQL answers only in the session that inserted the row, and that session may be gone.",
    instead: "with that row's id in the place of LAST_INSERT_ID()",
  },
  "last count": {
    why: "It reads ROW_COUNT() or FOUND_ROWS(), which tell about the statement right before it, and the runner's own statements always stand between the two.",
    instead:
      "with the number itself in the place of that call. It is how many rows the statement before it changed or found",
  },
};

function restByHand(file: MigrationFile, unit: Unit, lost: Lost): string {
  return `Run the rest of the file by hand from statement ${unit.number} on, ${LOST[lost].instead}. Then run:\n${byHand.done(file.name)}\nThen start the runner again.`;
}

export function sessionGone(file: MigrationFile, unit: Unit, lost: Lost): NeedsPerson {
  return asking(
    file,
    unit.number,
    `The runner cannot run ${statementOf(file, unit)}\n${LOST[lost].why} Everything before statement ${unit.number} has happened. ${restByHand(file, unit, lost)}`,
  );
}

/** For a file that changed because a database refused a statement in it, once this database has run the old text. */
function finishByHand(file: MigrationFile): string {
  return `leave the file as it is, since putting it back stops that database. Finish the file here by hand, so that this database is what the file makes now, and run:\n${byHand.done(file.name)}`;
}

/** A runner died in a statement that the file has no longer, or has with another text. */
export function statementGone(
  file: MigrationFile,
  statement: number,
  differ: readonly string[] | null,
): NeedsPerson {
  return asking(
    file,
    statement,
    `A runner died during statement ${statement} of ${file.name}, and the file no longer says in that place what it said then. Nobody knows whether it happened. ${seenOf(differ)}Look at the database and compare it with what the statement did as it was.\nIf it did not happen, or you have undone what it did, run:\n${byHand.didNotHappen(file.name, statement)}\nThe runner then goes on with the file as it is now.\nIf it happened, and the file was changed because a database refused a statement in it, ${finishByHand(file)}\nIf the file was changed for any other reason, put the statement back in the file as it was, and the runner finds out by itself.\nThen start the runner again.`,
  );
}

export function textChanged(file: MigrationFile, statement: number): NeedsPerson {
  return asking(
    file,
    statement,
    `Statement ${statement} of ${file.name} has run on this database with another text than the file has now. There are two ways on.\nIf the file was changed because a database refused a statement in it, ${finishByHand(file)}\nIf it was changed for any other reason, put the statements that have run back in the file as they were. What has to change after they ran goes into a new file, and nothing has to be run on the database.\nThen start the runner again.`,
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

/** What a statement that MySQL refused has done. */
function unitLeft({ kind }: Unit): string {
  const left =
    kind === "other"
      ? "It may have done a part of its work before that, as a procedure does that changes rows and then fails. Look for that and undo it before the statement runs again."
      : "The statement changed nothing.";
  return `${left} What ran before it is on record.`;
}

/** What the next run does after this one ended at `unit`. */
function nextRun(file: MigrationFile, unit: Unit): string {
  const lost = lostFor(file, unit, unit.number);
  return lost === null
    ? "Start the runner again, and it goes on at this statement."
    : `The runner cannot go on at this statement. ${LOST[lost].why} ${restByHand(file, unit, lost)}`;
}

export function gaveUp(
  file: MigrationFile,
  unit: Unit,
  tables: readonly string[],
  holders: readonly Holder[] | null,
): string {
  const kept = tables.length === 0 ? "a table" : listOf(tables);
  // Nobody was seen, so it may as well be a table MySQL locks beside the ones that are named.
  const isUnseen = holders === null || holders.length === 0;
  const tied =
    isUnseen && unit.kind === "structure" ? ", or a table a foreign key ties to it," : "";
  return `Other sessions kept ${kept}${tied} busy, so MySQL refused ${statementOf(file, unit)}\n${whoHolds(holders)} ${unitLeft(unit)} End those sessions or wait until they are done. ${nextRun(file, unit)}`;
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
  return `MySQL refused ${statementOf(file, unit)}\nMySQL said: ${message}\n${unitLeft(unit)} Change the statement in this file, or the data it stumbles over. ${landedSays(unit)}\n${nextRun(file, unit)}`;
}
