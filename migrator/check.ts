import type { Connection } from "mysql2/promise";

import { Database, textIn } from "./database.ts";
import { faultOf } from "./faults.ts";
import type { MigrationFile, Unit } from "./file.ts";
import { isMark, nameIn, tokensOf } from "./lexer.ts";
import type { Place } from "./outcome.ts";
import type { Pace } from "./pace.ts";
import { NO_DATABASE, refusedByText } from "./rules.ts";
import { runFiles } from "./run.ts";
import { settle } from "./settle.ts";
import type { Verdict } from "./settle.ts";
import { isSameName } from "./structure.ts";
import { holdings, readAll } from "./tables.ts";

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

/** What a statement lets others do meanwhile, by what it demands itself, or the text that asks MySQL. */
type Meanwhile = "writes go on" | "writes wait" | { readonly asks: string };

/**
 * A demand of the statement's own is never replaced, since MySQL has to refuse
 * here what it would refuse later. A table that only gets another name is not
 * read at all, and dropping an index changes no row, so neither is asked about.
 */
function meanwhile(unit: Unit): Meanwhile {
  if (unit.kind !== "structure" || unit.structure.does !== "alter") return "writes go on";
  const { by, clauses, demands } = unit.structure;
  const { algorithm, lock } = demands;
  if (algorithm === "COPY" || lock === "SHARED" || lock === "EXCLUSIVE") return "writes wait";
  if (algorithm === "INSTANT" || lock === "NONE") return "writes go on";
  if (by === "DROP INDEX" || clauses.length === 0) return "writes go on";
  const more = [
    ...(algorithm === null ? ["ALGORITHM=INPLACE"] : []),
    ...(lock === null ? ["LOCK=NONE"] : []),
  ];
  return { asks: [unit.text, ...more].join(by === "ALTER TABLE" ? ", " : " ") };
}

const UNSETTLED: { readonly [Kind in Exclude<Verdict, "happened">]: string } = {
  "did not happen":
    "It leaves every table's definition as it was, so a run that is cut off here cannot tell whether it happened. Leave it out where it changes nothing. Swap two names through a third one, in statements of their own.",
  "cannot tell":
    "The runner cannot tell from the tables' definitions that this statement did what it says, so a run that is cut off here would need a person. Write it as one or more statements that each add, drop, change or rename columns, indexes, constraints or tables by name.",
};

/** The name of the check's own database, which has to be empty. */
async function emptyDatabase(connect: CheckOptions["connect"], pace: Pace): Promise<string> {
  const db = new Database(await connect(), pace);
  try {
    const [first] = await holdings(db);
    if (first !== undefined) {
      throw new Error(
        `check needs an empty database, and this one has the ${first.what} ${first.name}`,
      );
    }
    const [row] = await db.rows("SELECT COALESCE(DATABASE(), '') AS name");
    return textIn(row, "name");
  } finally {
    await db.close();
  }
}

/**
 * Whether the text writes the check's own database in front of something that is
 * in it. A name before a dot is a table's or its alias's as often, so the text
 * alone cannot tell, and MySQL itself refuses a database there is not.
 */
async function namesDatabase(db: Database, own: string, text: string): Promise<boolean> {
  const tokens = tokensOf(text);
  const behind = tokens.flatMap((token, index) => {
    const isOwn = isMark(tokens[index + 1], ".") && isSameName(nameIn(token) ?? "", own);
    return isOwn ? (nameIn(tokens[index + 2]) ?? []) : [];
  });
  if (behind.length === 0) return false;
  return (await holdings(db)).some(({ name }) => behind.some((each) => isSameName(each, name)));
}

export async function checkOf(options: CheckOptions, pace: Pace): Promise<CheckReport> {
  const { connect, files, afterEach } = options;
  const own = await emptyDatabase(connect, pace);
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

  /** The tables of another engine that have been refused, each at the statement that showed it first. */
  const others = new Set<string>();

  const outcome = await runFiles({
    connect,
    lockName: null,
    files,
    unchecked,
    earlier: async () => await Promise.resolve({ finished: [], unfinished: [] }),
    tell: () => undefined,
    signal: new AbortController().signal,
    pace,
    // Each table's engine is looked at after the statement that makes it.
    begin: async () => await Promise.resolve(),
    send: async (db, file, unit, text) => {
      const how = unchecked.has(file.name) ? "writes go on" : meanwhile(unit);
      if (typeof how === "object") {
        try {
          return await db.run(how.asks);
        } catch (error) {
          if (faultOf(error).errno === null) throw error;
        }
      }
      await db.run(text);
      if (how !== "writes go on") remark(copies, file, unit, COPIES);
    },
    after: async (db, file, unit, before) => {
      if (unchecked.has(file.name)) return;
      if (unit.kind === "data" && (await namesDatabase(db, own, unit.text))) {
        remark(refusals, file, unit, NO_DATABASE);
      }
      if (unit.kind === "structure") {
        const now = await readAll(db);
        for (const [name, { engine }] of now) {
          if (engine === "InnoDB" || others.has(name)) continue;
          others.add(name);
          const text = `The table ${name} has the engine ${engine}, which does not undo a statement that is cut off. Leave the engine out or write ENGINE=InnoDB.`;
          remark(refusals, file, unit, text);
        }
        const verdict = settle({ unit, hash: unit.hash, isUnchecked: false, before, now });
        if (verdict !== "happened" && !isRefused(file, unit)) {
          remark(refusals, file, unit, UNSETTLED[verdict]);
        }
      }
      const answer = await afterEach?.(db.connection, { file: file.name, statement: unit.number });
      if (typeof answer === "string") remark(refusals, file, unit, answer);
    },
  });
  if (outcome.kind === "busy") {
    throw new Error(`check needs a database of its own. ${outcome.text}`);
  }
  if ("text" in outcome) {
    const { file, statement, text } = outcome;
    const units = files.find(({ name }) => name === file)?.units;
    const line = units?.find(({ number }) => number === statement)?.line ?? 1;
    refusals.push({ file, statement, line, text });
  }
  const order = new Map(files.map(({ name }, index) => [name, index]));
  const inOrder = (one: Remark, other: Remark): number =>
    (order.get(one.file) ?? 0) - (order.get(other.file) ?? 0) || one.statement - other.statement;
  return { refusals: refusals.toSorted(inOrder), copies: copies.toSorted(inOrder) };
}
