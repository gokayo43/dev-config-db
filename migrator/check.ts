import type { Connection } from "mysql2/promise";

import { Database } from "./database.ts";
import { faultOf } from "./faults.ts";
import type { MigrationFile, Unit } from "./file.ts";
import { keyword, tokensOf } from "./lexer.ts";
import type { Place } from "./outcome.ts";
import type { Pace } from "./pace.ts";
import { refusedByText } from "./rules.ts";
import { runFiles } from "./run.ts";
import { beforeOf, settle, touchedBy } from "./settle.ts";
import type { Reading } from "./settle.ts";
import { structureOf } from "./structure.ts";
import { readAll, tableNames } from "./tables.ts";

export interface Remark extends Place {
  /** The line of the file the statement starts on. */
  readonly line: number;
  /** What is wrong, or what the statement does, and what to write instead. */
  readonly text: string;
}

export interface CheckReport {
  readonly refusals: readonly Remark[];
  /** Statements that keep writes to their table waiting for the whole of it. A notice, not a refusal. */
  readonly copies: readonly Remark[];
}

/** A question of the program's own about the database after a statement. A text is a refusal. */
export type AfterEach = (connection: Connection, place: Place) => Promise<string | null>;

export interface CheckOptions {
  readonly connect: () => Promise<Connection>;
  readonly files: readonly MigrationFile[];
  readonly unchecked: readonly string[];
  readonly afterEach?: AfterEach;
}

const COPIES =
  "MySQL cannot do this while others write to the table, so every write to it waits until the statement is done, which on a large table takes long. Where that matters, look for a statement that MySQL does in place, or run it at a quiet hour.";

/**
 * The statement with a demand that writes go on during it, or nothing where the
 * question has no use: a table that only gets another name is not read at all.
 */
function inPlace(text: string): string | undefined {
  const { act } = structureOf(text);
  if (act.does !== "alter" || act.clauses.length === 0) return undefined;
  switch (keyword(tokensOf(text)[0])) {
    case "ALTER":
      return `${text}, ALGORITHM=INPLACE, LOCK=NONE`;
    case "CREATE":
      return `${text} ALGORITHM=INPLACE LOCK=NONE`;
    default:
      return undefined;
  }
}

function unsettled(before: Reading, now: Reading): string {
  const isSame =
    before.size === now.size &&
    [...before].every(([name, { hash }]) => now.get(name)?.hash === hash);
  return isSame
    ? "It leaves every table's definition as it was, so a run that is cut off here cannot tell whether it happened. Leave it out where it changes nothing. Swap two names through a third one, in statements of their own."
    : "The runner cannot tell from the tables' definitions that this statement did what it says, so a run that is cut off here would need a person. Write it as one or more statements that each add, drop, change or rename columns, indexes, constraints or tables by name.";
}

async function requireEmpty(connect: CheckOptions["connect"], pace: Pace): Promise<void> {
  const db = new Database(await connect(), pace);
  try {
    const [first] = await tableNames(db);
    if (first !== undefined) {
      throw new Error(`check needs an empty database, and this one has the table ${first}`);
    }
  } finally {
    await db.close();
  }
}

export async function checkOf(options: CheckOptions, pace: Pace): Promise<CheckReport> {
  const { connect, files, afterEach } = options;
  await requireEmpty(connect, pace);
  const unchecked = new Set(options.unchecked);
  const refusals: Remark[] = [];
  const copies: Remark[] = [];
  const remark = (into: Remark[], { name }: MigrationFile, unit: Unit, text: string): void => {
    into.push({ file: name, statement: unit.number, line: unit.line, text });
  };
  for (const file of files) {
    if (unchecked.has(file.name)) continue;
    for (const unit of file.units) {
      for (const text of refusedByText(unit)) remark(refusals, file, unit, text);
    }
  }
  const isRefused = ({ name }: MigrationFile, { number }: Unit): boolean =>
    refusals.some(({ file, statement }) => file === name && statement === number);

  /** Every table as it was after the last statement; nothing where one ran that nobody asks about. */
  let last: Reading | null = null;

  const outcome = await runFiles({
    connect,
    lockName: null,
    files,
    unchecked,
    earlier: async () => await Promise.resolve({ finished: [], unfinished: [] }),
    tell: () => undefined,
    signal: new AbortController().signal,
    pace,
    send: async (db, file, unit, text) => {
      if (unit.kind !== "structure" || unchecked.has(file.name)) return await db.run(text);
      last ??= await readAll(db);
      const asked = inPlace(text);
      if (asked !== undefined) {
        try {
          return await db.run(asked);
        } catch (error) {
          if (faultOf(error).errno === null) throw error;
        }
      }
      await db.run(text);
      if (asked !== undefined) remark(copies, file, unit, COPIES);
    },
    after: async (db, file, unit) => {
      if (unchecked.has(file.name)) {
        last = null;
        return;
      }
      if (unit.kind === "structure" && last !== null) {
        const before = last;
        const now = await readAll(db);
        last = now;
        const verdict = settle({
          unit,
          hash: unit.hash,
          isUnchecked: false,
          before: beforeOf(before, touchedBy(structureOf(unit.text), before)),
          now,
        });
        if (verdict !== "happened" && !isRefused(file, unit)) {
          remark(refusals, file, unit, unsettled(before, now));
        }
      }
      if (unit.kind === "block" || unit.kind === "other") last = null;
      const answer = await afterEach?.(db.connection, { file: file.name, statement: unit.number });
      if (typeof answer === "string") remark(refusals, file, unit, answer);
    },
  });
  if (outcome.kind === "refused" || outcome.kind === "needs-person") {
    const { file, statement, text } = outcome;
    const units = files.find(({ name }) => name === file)?.units;
    const line = units?.find(({ number }) => number === statement)?.line ?? 1;
    refusals.push({ file, statement, line, text });
  } else if (outcome.kind !== "up-to-date") {
    throw new Error(
      outcome.kind === "busy"
        ? `check needs a database of its own. ${outcome.text}`
        : "the check was stopped before its end",
    );
  }
  const order = new Map(files.map(({ name }, index) => [name, index]));
  const inOrder = (one: Remark, other: Remark): number =>
    (order.get(one.file) ?? 0) - (order.get(other.file) ?? 0) || one.statement - other.statement;
  return { refusals: refusals.toSorted(inOrder), copies: copies.toSorted(inOrder) };
}
