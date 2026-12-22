import type { Connection } from "mysql2/promise";

import { Database, numberAt, textIn } from "./database.ts";
import { faultOf } from "./faults.ts";
import type { MigrationFile, Unit } from "./file.ts";
import { nameIn, tokensOf } from "./lexer.ts";
import type { Event, Holder, Outcome } from "./outcome.ts";
import { hasLostSession, owes, recordedFrom } from "./owed.ts";
import type { Row } from "./owed.ts";
import { Patience } from "./pace.ts";
import type { Pace } from "./pace.ts";
import {
  cannotTell,
  diedTooOften,
  earlierUnfinished,
  gaveUp,
  halfBlock,
  refusedBy,
  sessionGone,
  textChanged,
  unrecorded,
} from "./person.ts";
import { Record, RECORD, rowsOf } from "./record.ts";
import { differing, settle } from "./settle.ts";
import { structureOf } from "./structure.ts";
import { readAll, tableNames, Tables } from "./tables.ts";

/** What an earlier way of working had done in this database, by the names of its files. */
export type Earlier = (
  connection: Connection,
) => Promise<{ readonly finished: readonly string[]; readonly unfinished: readonly string[] }>;

export interface Job {
  readonly connect: () => Promise<Connection>;
  /** Nothing for a database only this run can reach. */
  readonly lockName: string | null;
  readonly files: readonly MigrationFile[];
  readonly unchecked: ReadonlySet<string>;
  readonly earlier: Earlier;
  readonly tell: (event: Event) => void;
  readonly signal: AbortSignal;
  readonly pace: Pace;
  /** Hands one statement to MySQL. */
  readonly send: (db: Database, file: MigrationFile, unit: Unit, text: string) => Promise<void>;
  /** The unit has happened and is on record. */
  readonly after: (db: Database, file: MigrationFile, unit: Unit) => Promise<void>;
}

const STOPPED: Outcome = { kind: "stopped" };

/** How many deaths one unit may cause before it is no longer tried. */
const MOST_ATTEMPTS = 3;

/** The oldest MySQL the tests run on. */
const OLDEST = [8, 0, 32] as const;

/** What the database user is answered where it may not read who holds a table. */
const MAY_NOT_READ = new Set([1044, 1142, 1143, 1227]);

/** MySQL refused a statement of a block after others of it had run. */
class HalfBlock extends Error {
  readonly statement: string;

  constructor(statement: string, cause: Error) {
    super(cause.message, { cause });
    this.statement = statement;
  }
}

/** What outlives a connection: how long the run has waited, for the server and for one unit. */
class Waits {
  readonly #pace: Pace;
  readonly server: Patience;
  #unit: Unit | null = null;
  #busy: Patience;

  constructor(pace: Pace) {
    this.#pace = pace;
    // A connection that is lost once is made again at once.
    this.server = new Patience(pace, [0, ...pace.pauses]);
    this.#busy = new Patience(pace, pace.pauses);
  }

  busy(unit: Unit): Patience {
    if (this.#unit !== unit) {
      this.#unit = unit;
      this.#busy = new Patience(this.#pace, this.#pace.pauses);
    }
    return this.#busy;
  }
}

function isOldEnough(version: string): boolean {
  const numbers = version.split(/[.-]/u).slice(0, OLDEST.length).map(Number);
  for (const [index, oldest] of OLDEST.entries()) {
    const number = numbers[index] ?? 0;
    if (number !== oldest) return number > oldest;
  }
  return true;
}

/** Refuses a server or a database on which a promise of the runner would not hold. */
async function requireInnoDbOnMySql(db: Database): Promise<void> {
  const [server] = await db.rows(
    "SELECT VERSION() AS version, COALESCE(DATABASE(), '') AS database_name",
  );
  const version = textIn(server, "version");
  if (version.toLowerCase().includes("mariadb") || !isOldEnough(version)) {
    throw new Error(
      `the runner works on MySQL ${OLDEST.join(".")} and later, and this server says it is ${version}`,
    );
  }
  if (textIn(server, "database_name") === "") {
    throw new Error("the connection names no database, and the runner changes the one it names");
  }
  const others = await db.rows(
    `SELECT table_name AS name, engine AS engine FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND engine <> 'InnoDB'`,
  );
  if (others.length > 0) {
    const tables = others.map((row) => `${textIn(row, "name")} (${textIn(row, "engine")})`);
    throw new Error(
      `only InnoDB undoes a statement that is cut off, and these tables are of another engine: ${tables.join(", ")}`,
    );
  }
}

/** One connection's share of a run. */
class Turn {
  readonly #job: Job;
  readonly #db: Database;
  readonly #waits: Waits;
  readonly #record: Record;
  readonly #tables: Tables;

  constructor(job: Job, db: Database, waits: Waits) {
    this.#job = job;
    this.#db = db;
    this.#waits = waits;
    this.#record = new Record(db);
    this.#tables = new Tables(db);
  }

  /** `reconnect` where the next file has to start in a new session. */
  async run(): Promise<Outcome | "reconnect"> {
    const { lockName, files, pace } = this.#job;
    await requireInnoDbOnMySql(this.#db);
    await this.#db.run("SET SESSION wait_timeout = ?", [pace.idleSeconds]);
    await this.#db.fix();
    if (lockName !== null && !(await this.#lock(lockName))) return STOPPED;
    await this.#record.make();
    const unsettled = await this.#takeOver();
    if (unsettled !== undefined) return unsettled;
    const rows = await rowsOf(this.#db);
    for (const file of files) {
      const ended = await this.#file(file, rows.of(file.name));
      if (ended !== undefined) return ended;
    }
    return { kind: "up-to-date" };
  }

  async #lock(name: string): Promise<boolean> {
    let seconds = 0;
    while (!this.#job.signal.aborted) {
      const [answer] = await this.#db.rows("SELECT GET_LOCK(?, ?) AS held", [name, seconds]);
      if (numberAt(answer, "held") === 1) return true;
      this.#job.tell({ kind: "waiting", for: "another runner" });
      seconds = this.#job.pace.lockSeconds;
    }
    return false;
  }

  async #takeOver(): Promise<Outcome | undefined> {
    if ((await rowsOf(this.#db)).hasTakenOver) return undefined;
    const { finished, unfinished } = await this.#job.earlier(this.#db.connection);
    this.#db.stray();
    if (unfinished.length > 0) return earlierUnfinished(unfinished);
    await this.#record.takeOver(finished);
    return undefined;
  }

  async #file(
    file: MigrationFile,
    rows: readonly Row[],
  ): Promise<Outcome | "reconnect" | undefined> {
    const owed = owes(file, rows);
    if (owed.is === "done") return undefined;
    if (owed.is === "changed") return textChanged(file, owed.number);
    await this.#db.fix();
    let next = owed.is === "unit" ? owed.unit : undefined;
    if (owed.is === "unit" && owed.cutOff !== null) {
      const settled = await this.#settle(file, owed.unit, owed.cutOff);
      if (settled !== "did not happen" && settled !== "happened") return settled;
      if (settled === "happened") next = recordedFrom(file, owed.unit.number + 1);
    }
    if (next !== undefined) {
      if (hasLostSession(file, next)) return sessionGone(file, next);
      const ended = await this.#unitsFrom(file, next);
      if (ended !== undefined) return ended;
    }
    await this.#record.close(file.name);
    this.#job.tell({ kind: "finished", file: file.name });
    // Whatever a statement of this kind left in the session must not reach the next file.
    return file.units.some(({ kind }) => kind === "other") ? "reconnect" : undefined;
  }

  /** What became of the unit a runner died in, or the question for a person where nobody can tell. */
  async #settle(
    file: MigrationFile,
    unit: Unit,
    { hash, attempts }: Row,
  ): Promise<Outcome | "did not happen" | "happened"> {
    const before = await this.#record.before(file.name, unit);
    const now = before === null ? new Map<string, never>() : await readAll(this.#db);
    const isUnchecked = this.#job.unchecked.has(file.name);
    const verdict = settle({ unit, hash, isUnchecked, before, now });
    if (verdict === "happened") await this.#record.finish(file.name, unit);
    if (verdict === "cannot tell") {
      const differ = before === null ? null : differing(before, now);
      return unit.kind === "block" && unit.hash === hash
        ? halfBlock(file, unit, null)
        : cannotTell(file, unit, differ, unit.hash !== hash);
    }
    return verdict === "did not happen" && attempts >= MOST_ATTEMPTS
      ? diedTooOften(file, unit, attempts)
      : verdict;
  }

  async #unitsFrom(file: MigrationFile, next: Unit): Promise<Outcome | undefined> {
    for (const { kind, number, text } of file.units) {
      if (kind !== "session" || number > next.number) continue;
      await this.#db.run(text);
      this.#db.stray();
    }
    for (const unit of file.units) {
      if (unit.number < next.number) continue;
      if (this.#job.signal.aborted) return STOPPED;
      const { name, statements } = file;
      this.#job.tell({ kind: "running", file: name, statement: unit.number, count: statements });
      const ended = await this.#unit(file, unit);
      if (ended !== undefined) return ended;
      await this.#job.after(this.#db, file, unit);
    }
    return undefined;
  }

  async #unit(file: MigrationFile, unit: Unit): Promise<Outcome | undefined> {
    try {
      const ended = await this.#whileBusy(file, unit, async () => await this.#attempt(file, unit), {
        hasHappened: false,
      });
      if (ended !== undefined) return ended;
    } catch (error) {
      if (error instanceof HalfBlock) return halfBlock(file, unit, error);
      const { errno, message } = faultOf(error);
      if (errno === null) throw error;
      const text = refusedBy(file, unit, message);
      const { name } = file;
      return {
        kind: "refused",
        file: name,
        statement: unit.number,
        text,
        error: { errno, message },
      };
    }
    if (unit.kind === "block" || unit.kind === "other") this.#tables.forget();
    if (unit.kind === "session" || unit.kind === "data") return undefined;
    // Apart from the attempt, because the statement has happened: a refusal here must leave its row.
    const finish = async (): Promise<void> => await this.#record.finish(file.name, unit);
    return await this.#whileBusy(file, unit, finish, { hasHappened: true });
  }

  /** The unit once. Where MySQL refuses it, nothing of it is left, its row included. */
  async #attempt(file: MigrationFile, unit: Unit): Promise<void> {
    if (unit.kind === "session") {
      this.#db.stray();
      await this.#job.send(this.#db, file, unit, unit.text);
      return;
    }
    try {
      const before =
        unit.kind === "data"
          ? null
          : await this.#tables.before(unit.kind === "structure" ? structureOf(unit.text) : null);
      await this.#record.begin(file.name, unit, before);
      this.#waits.server.reset();
      if (unit.kind === "data") await this.#db.run("START TRANSACTION");
      if (unit.kind === "other" || unit.kind === "block") this.#db.stray();
      await this.#statements(file, unit);
      if (unit.kind === "data") await this.#record.finish(file.name, unit);
    } catch (error) {
      if (!(error instanceof HalfBlock) && faultOf(error).errno !== null) {
        await this.#db.run("ROLLBACK");
        await this.#record.drop(file.name, unit);
      }
      throw error;
    }
  }

  async #statements(file: MigrationFile, unit: Unit): Promise<void> {
    for (const [index, text] of unit.statements.entries()) {
      try {
        await this.#job.send(this.#db, file, unit, text);
      } catch (error) {
        const isRefused = faultOf(error).errno !== null;
        if (index === 0 || !isRefused || !(error instanceof Error)) throw error;
        throw new HalfBlock(text, error);
      }
    }
  }

  /** Runs `work` until no busy table stops it, or for as long as the runner's patience lasts. */
  async #whileBusy(
    file: MigrationFile,
    unit: Unit,
    work: () => Promise<void>,
    { hasHappened }: { readonly hasHappened: boolean },
  ): Promise<Outcome | undefined> {
    for (;;) {
      try {
        await work();
        return undefined;
      } catch (error) {
        if (!faultOf(error).isBusy) throw error;
      }
      const pause = this.#waits.busy(unit).next();
      const { tables, holders } = await this.#busyTables(hasHappened ? null : unit);
      if (pause === undefined) {
        const text = hasHappened
          ? unrecorded(file, unit, holders)
          : gaveUp(file, unit, tables, holders);
        return {
          kind: "busy",
          file: file.name,
          statement: unit.number,
          text,
          tables,
          holders,
        };
      }
      this.#job.tell({ kind: "waiting", for: "a busy table", tables });
      await this.#rest(pause);
      if (this.#job.signal.aborted) return STOPPED;
    }
  }

  /** Pauses without being silent for as long as MySQL would end the session, and the lock with it. */
  async #rest(length: number): Promise<void> {
    const { pace, signal } = this.#job;
    for (let left = length; left > 0 && !signal.aborted; left -= pace.silence) {
      await pace.sleep(Math.min(left, pace.silence), signal);
      await this.#db.run("SELECT 1");
    }
  }

  /** The tables of a unit that others have open, or all of its tables where that cannot be read. No unit is the record alone. */
  async #busyTables(unit: Unit | null): Promise<{
    readonly tables: readonly string[];
    readonly holders: readonly Holder[] | null;
  }> {
    if (unit === null) return { tables: [RECORD], holders: await holdersOf(this.#db, [RECORD]) };
    const words = new Set(tokensOf(unit.text).map(nameIn));
    const named = (await tableNames(this.#db)).filter((name) => words.has(name));
    const tied = unit.kind === "structure" ? this.#tables.touched(structureOf(unit.text)) : [];
    const tables = [...new Set([...named, ...tied])];
    const holders = await holdersOf(this.#db, [...tables, RECORD]);
    const held = [...new Set((holders ?? []).map(({ table }) => table))];
    return { tables: held.length > 0 ? held : tables, holders };
  }
}

async function holdersOf(
  db: Database,
  tables: readonly string[],
): Promise<readonly Holder[] | null> {
  try {
    const rows = await db.rows(
      `SELECT DISTINCT held.object_name AS held_table, thread.processlist_id AS connection_id,
         COALESCE(thread.processlist_user, '') AS user_name,
         COALESCE(thread.processlist_host, '') AS host_name
       FROM performance_schema.metadata_locks AS held
       JOIN performance_schema.threads AS thread ON thread.thread_id = held.owner_thread_id
       WHERE held.object_type = 'TABLE' AND held.object_schema = DATABASE()
         AND held.lock_status = 'GRANTED' AND thread.processlist_id <> CONNECTION_ID()
         AND held.object_name IN (${tables.map(() => "?").join(", ")})`,
      tables,
    );
    return rows.map((row) => ({
      table: textIn(row, "held_table"),
      connection: numberAt(row, "connection_id"),
      user: textIn(row, "user_name"),
      host: textIn(row, "host_name"),
    }));
  } catch (error) {
    if (MAY_NOT_READ.has(faultOf(error).errno ?? 0)) return null;
    throw error;
  }
}

/**
 * Runs what the files still owe the database. A lost connection starts the
 * whole sequence again on a new one, from the lock on, so there is one way in
 * and the record is all a run knows. What bounds that is the count of attempts
 * on a unit's row, and the runner's patience with a server that answers no unit.
 * A table or a row that is busy while no unit runs goes the same way.
 */
export async function runFiles(job: Job): Promise<Outcome> {
  const names = new Set(job.files.map(({ name }) => name));
  if (names.size !== job.files.length) {
    const twice = job.files.find(({ name }, index) =>
      job.files.slice(index + 1).some((other) => other.name === name),
    );
    throw new Error(
      `two files have the name ${twice?.name ?? ""}, which is what the record tells them apart by`,
    );
  }
  const waits = new Waits(job.pace);
  while (!job.signal.aborted) {
    let db: Database | undefined;
    try {
      db = new Database(await job.connect(), job.pace);
      const ended = await new Turn(job, db, waits).run();
      if (ended !== "reconnect") return ended;
    } catch (error) {
      const { isLost, isBusy } = faultOf(error);
      if (!isLost && !isBusy) throw error;
      const pause = waits.server.next();
      if (pause === undefined) throw error;
      if (pause > 0) {
        job.tell({ kind: "waiting", for: "the database" });
        await job.pace.sleep(pause, job.signal);
      }
    } finally {
      await db?.close();
    }
  }
  return STOPPED;
}
