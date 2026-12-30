import type { Connection } from "mysql2/promise";

import { Database, textIn } from "./database.ts";
import type { Table } from "./definition.ts";
import { faultOf } from "./faults.ts";
import type { MigrationFile, Unit } from "./file.ts";
import { isMark, nameIn, tokensOf } from "./lexer.ts";
import type { Place } from "./outcome.ts";
import type { Pace } from "./pace.ts";
import { NO_DATABASE, refusedByText } from "./rules.ts";
import { runFiles } from "./run.ts";
import { settle, touchedBy } from "./settle.ts";
import type { Reading, Verdict } from "./settle.ts";
import { RECORD } from "./record.ts";
import { isSameName } from "./structure.ts";
import type { Structure } from "./structure.ts";
import { holdings, readAgain, tableNames } from "./tables.ts";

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

/** A unit of a file, where a refusal can stand. */
interface At {
  readonly file: MigrationFile;
  readonly unit: Unit;
}

/** A table changed from the statement `from` up to `seen`, and no statement there names it. */
type Unnamed = (from: At, seen: At, table: string) => void;

/**
 * What the check last read of every table, over all its sessions. A judged
 * structure statement reads again the tables it touches, before it runs and
 * after. Everything is read at the edges of a stretch of judged statements,
 * since a statement the check does not judge may change any table.
 */
class CheckReading {
  readonly #tables = new Map<string, Table>();
  readonly #unnamed: Unnamed;
  /** The judged structure statements, in the order they began. */
  readonly #judged: At[] = [];
  /** Per table, the first judged structure statement after its last reading, by its place in `#judged`. */
  readonly #since = new Map<string, number>();
  /** The same for a table no reading has named, which the last reading of every table did not find. */
  #sinceEvery = 0;
  /** A statement the check does not judge has run since every table was read. */
  #isStale = false;
  /**
   * What the last judged structure statement is read again for, every table
   * where that is `null`, until it is. A run that lost its connection after
   * MySQL did the statement settles it from the record and never calls `after`.
   */
  #after: ReadonlySet<string> | null | undefined;

  constructor(unnamed: Unnamed) {
    this.#unnamed = unnamed;
  }

  get isStale(): boolean {
    return this.#isStale;
  }

  /** Before a judged structure statement, which may be sent again after a busy table. */
  async before(db: Database, at: At, structure: Structure): Promise<void> {
    await this.#readAfter(db);
    if (this.#judged.at(-1)?.unit !== at.unit) this.#judged.push(at);
    const since = this.#judged.length - 1;
    if (this.#isStale || structure.does === "unknown") {
      await this.#readEvery(db, since, this.#isStale ? null : at);
      this.#isStale = false;
      this.#after = structure.does === "unknown" ? null : this.#touchedBy(structure);
      return;
    }
    const touched = this.#touchedBy(structure);
    this.#tell(at, await readAgain(db, this.#tables, touched));
    for (const name of touched) this.#since.set(name, since);
    this.#after = touched;
  }

  /** The runner's own table is no table of the files, as `tableNames` has it too. */
  #touchedBy(structure: Structure): ReadonlySet<string> {
    const touched = touchedBy(structure, this.#tables);
    return new Set([...touched].filter((name) => !isSameName(name, RECORD)));
  }

  /** After a judged structure statement: every table as that statement left it. */
  async after(db: Database): Promise<Reading> {
    await this.#readAfter(db);
    return this.#tables;
  }

  async #readAfter(db: Database): Promise<void> {
    const since = this.#judged.length;
    if (this.#after === null) {
      await this.#readEvery(db, since, null);
    } else if (this.#after !== undefined) {
      await readAgain(db, this.#tables, this.#after);
      for (const name of this.#after) this.#since.set(name, since);
    }
    this.#after = undefined;
  }

  /** Before a unit the check does not judge. `last` is the unit that ran before it. */
  async leave(db: Database, last: At | undefined): Promise<void> {
    await this.#readAfter(db);
    if (this.#isStale) return;
    await this.#readEvery(db, this.#judged.length, last ?? null);
    this.#isStale = true;
  }

  /** After the last unit, where nothing the check does not judge came after the last reading of every table. */
  async end(db: Database, last: At): Promise<void> {
    await this.#readAfter(db);
    await this.#readEvery(db, this.#judged.length, last);
  }

  /** `seen` where what changed is compared, which a stale reading cannot be. */
  async #readEvery(db: Database, since: number, seen: At | null): Promise<void> {
    const names = new Set([...(await tableNames(db)), ...this.#tables.keys()]);
    const changed = await readAgain(db, this.#tables, names);
    if (seen !== null) this.#tell(seen, changed);
    for (const name of names) this.#since.set(name, since);
    this.#sinceEvery = since;
  }

  /**
   * A table that changed though no statement since its last reading touched it.
   * Only a fault in the reader of statements (structure.ts) makes this happen,
   * and two such changes that undo each other before anything reads the table
   * are not seen. A run cut off anywhere in that stretch compares every table,
   * so the whole stretch is named.
   */
  #tell(seen: At, changed: readonly string[]): void {
    for (const table of changed) {
      const from = this.#judged[this.#since.get(table) ?? this.#sinceEvery] ?? seen;
      this.#unnamed(from, seen, table);
    }
  }
}

const unnamedText = ({ file, unit }: At, table: string): string =>
  `From this statement up to statement ${unit.number} of ${file.name}, where it was seen, the table ${table} changed, and no statement names it. A run cut off anywhere in between would need a person. Write each change of the table as a statement that names it.`;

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
  const reading = new CheckReading((from, seen, table) => {
    remark(refusals, from.file, from.unit, unnamedText(seen, table));
  });
  /** The unit that ran last. */
  let last: At | undefined;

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
      const isJudged = !unchecked.has(file.name);
      if (isJudged && unit.kind === "structure") {
        await reading.before(db, { file, unit }, unit.structure);
      } else if (!isJudged || unit.kind === "block" || unit.kind === "other") {
        await reading.leave(db, last);
      }
      const how = isJudged ? meanwhile(unit) : "writes go on";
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
      last = { file, unit };
      if (unchecked.has(file.name)) return;
      if (unit.kind === "data" && (await namesDatabase(db, own, unit.text))) {
        remark(refusals, file, unit, NO_DATABASE);
      }
      if (unit.kind === "structure") {
        const now = await reading.after(db);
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
  if (!reading.isStale && last !== undefined) {
    const db = new Database(await connect(), pace);
    try {
      await reading.end(db, last);
    } finally {
      await db.close();
    }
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
