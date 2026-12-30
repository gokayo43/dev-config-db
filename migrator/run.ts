import type { Connection } from "mysql2/promise";

import { Database, numberAt, textIn } from "./database.ts";
import { BUSY, faultOf } from "./faults.ts";
import type { MigrationFile, Unit } from "./file.ts";
import { nameIn, tokensOf } from "./lexer.ts";
import type { Event, Holder, Outcome } from "./outcome.ts";
import { lostFor, owes, requireSameNames } from "./owed.ts";
import type { Row } from "./owed.ts";
import { Patience, silenceOf } from "./pace.ts";
import type { Pace } from "./pace.ts";
import {
  cannotTell,
  diedTooOften,
  earlierUnfinished,
  gaveUp,
  halfBlock,
  refusedBy,
  sessionGone,
  statementGone,
  textChanged,
  unrecorded,
} from "./person.ts";
import { Record, RECORD, rowsOf } from "./record.ts";
import { differing, settle } from "./settle.ts";
import type { Before } from "./settle.ts";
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
  /** Asked on every new connection, before anything runs. */
  readonly begin: (db: Database) => Promise<void>;
  /** Hands one statement to MySQL. */
  readonly send: (db: Database, file: MigrationFile, unit: Unit, text: string) => Promise<void>;
  /** The unit has happened and is on record. `before` is what the record held while it ran. */
  readonly after: (
    db: Database,
    file: MigrationFile,
    unit: Unit,
    before: Before | null,
  ) => Promise<void>;
}

const STOPPED: Outcome = { kind: "stopped" };

/** How many deaths one unit may cause before it is no longer tried. */
const MOST_ATTEMPTS = 3;

/** The oldest MySQL the tests run on. */
const OLDEST = [8, 0, 32] as const;

/** What the database user is answered where it may not read who holds a table. */
const MAY_NOT_READ = new Set([1044, 1142, 1143, 1227]);

/** How MySQL's performance schema counts a second. */
const PICOSECONDS = 1e12;

const marks = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/** MySQL refused a statement of a block after others of it had run. */
class HalfBlock extends Error {
  readonly statement: string;

  constructor(statement: string, cause: Error) {
    super(cause.message, { cause });
    this.statement = statement;
  }
}

/** The tables that keep a statement waiting, and who has them open where that may be read. */
interface Held {
  readonly tables: readonly string[];
  readonly holders: readonly Holder[] | null;
}

/** What the runner tries, what it says of who stands in the way, and what it tells a person in the end. */
interface Waiting {
  readonly work: () => Promise<void>;
  readonly held: () => Promise<Held>;
  readonly text: (held: Held) => string;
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

/** Refuses a server on which a promise of the runner would not hold. */
async function requireMySql(db: Database): Promise<void> {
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
    await requireMySql(this.#db);
    await this.#job.begin(this.#db);
    await this.#db.run("SET SESSION wait_timeout = ?", [pace.idleSeconds]);
    await this.#db.fix();
    if (lockName !== null && !(await this.#lock(lockName))) return STOPPED;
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
    requireSameNames(this.#job.files, finished);
    await this.#record.make();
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
    if (owed.is === "missing") return statementGone(file, owed.number, null);
    // The last file's rows have left the session an id that this one could read.
    if (file.units.some(({ reads }) => reads === "last id")) this.#db.stray();
    await this.#db.fix();
    let from = owed.is === "unit" ? owed.unit.number : file.statements + 1;
    if (owed.is === "unit" && owed.cutOff !== null) {
      const settled = await this.#settle(file, owed.unit, owed.cutOff);
      if (settled !== "did not happen" && settled !== "happened") return settled;
      if (settled === "happened") from += 1;
    }
    const ended = await this.#unitsFrom(file, from);
    if (ended !== undefined) return ended;
    await this.#record.close(file.name);
    this.#job.tell({ kind: "finished", file: file.name });
    // Whatever a statement left in the session must not reach the next file.
    return file.units.some(({ leavesSession }) => leavesSession) ? "reconnect" : undefined;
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
      if (unit.hash !== hash) return statementGone(file, unit.number, differ);
      return unit.kind === "block" ? halfBlock(file, unit, null) : cannotTell(file, unit, differ);
    }
    return verdict === "did not happen" && attempts >= MOST_ATTEMPTS
      ? diedTooOften(file, unit, attempts)
      : verdict;
  }

  /** A session line before `from` runs again, since what it set went with the session it ran in. */
  async #unitsFrom(file: MigrationFile, from: number): Promise<Outcome | undefined> {
    for (const unit of file.units) {
      if (unit.kind !== "session" && unit.number < from) continue;
      if (this.#job.signal.aborted) return STOPPED;
      const lost = unit.kind === "session" ? null : lostFor(file, unit, from);
      if (lost !== null) return sessionGone(file, unit, lost);
      const ended = await this.#unit(file, unit);
      if (ended !== undefined) return ended;
    }
    return undefined;
  }

  /** Runs one unit and marks it finished, each kind at the moment that suits it. */
  async #unit(file: MigrationFile, unit: Unit): Promise<Outcome | undefined> {
    let before: Before | null = null;
    let ended: Outcome | undefined;
    switch (unit.kind) {
      case "session":
        ended = await this.#attempts(file, unit, async () => {
          this.#db.stray();
          await this.#statements(file, unit);
        });
        break;
      case "data":
        ended = await this.#attempts(file, unit, async () => {
          await this.#begin(file, unit, null);
          await this.#db.run("START TRANSACTION");
          await this.#statements(file, unit);
          await this.#record.finish(file.name, unit);
        });
        break;
      case "structure":
        ended = await this.#attempts(file, unit, async () => {
          before = await this.#tables.before(unit.structure);
          await this.#begin(file, unit, before);
          await this.#statements(file, unit);
        });
        ended ??= await this.#finish(file, unit);
        break;
      case "block":
      case "other":
        ended = await this.#attempts(file, unit, async () => {
          before = await this.#tables.before(null);
          await this.#begin(file, unit, before);
          this.#db.stray();
          await this.#statements(file, unit);
        });
        this.#tables.forget();
        ended ??= await this.#finish(file, unit);
    }
    if (ended === undefined) await this.#job.after(this.#db, file, unit, before);
    return ended;
  }

  async #begin(file: MigrationFile, unit: Unit, before: Before | null): Promise<void> {
    await this.#record.begin(file.name, unit, before);
    this.#waits.server.reset();
  }

  /** Apart from the attempts, because the statement has happened: a refusal here must leave its row. */
  async #finish(file: MigrationFile, unit: Unit): Promise<Outcome | undefined> {
    return await this.#whileBusy(file, unit, {
      work: async () => await this.#record.finish(file.name, unit),
      held: async () => ({
        tables: [RECORD],
        holders: await holdersOf(this.#db, [RECORD], this.#job.pace.waitSeconds),
      }),
      text: ({ holders }) => unrecorded(file, unit, holders),
    });
  }

  /** `once` until it goes through or MySQL refuses it for good, which leaves no row of the unit. */
  async #attempts(
    file: MigrationFile,
    unit: Unit,
    once: () => Promise<void>,
  ): Promise<Outcome | undefined> {
    const { name, statements } = file;
    const work = async (): Promise<void> => {
      this.#job.tell({ kind: "running", file: name, statement: unit.number, count: statements });
      try {
        await once();
      } catch (error) {
        if (faultOf(error).errno !== null) {
          await this.#db.run("ROLLBACK");
          await this.#record.drop(name, unit);
        }
        throw error;
      }
    };
    try {
      return await this.#whileBusy(file, unit, {
        work,
        held: async () => await this.#heldFor(unit),
        text: ({ tables, holders }) => gaveUp(file, unit, tables, holders),
      });
    } catch (error) {
      if (error instanceof HalfBlock) return halfBlock(file, unit, error);
      const { errno, message } = faultOf(error);
      if (errno === null) throw error;
      return {
        kind: "refused",
        file: name,
        statement: unit.number,
        text: refusedBy(file, unit, message),
        error: { errno, message },
      };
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

  /** Does `work` until nothing busy stops it, or for as long as the runner's patience lasts. */
  async #whileBusy(
    file: MigrationFile,
    unit: Unit,
    { work, held, text }: Waiting,
  ): Promise<Outcome | undefined> {
    for (;;) {
      try {
        await work();
        return undefined;
      } catch (error) {
        if (!faultOf(error).isBusy) throw error;
      }
      const pause = this.#waits.busy(unit).next();
      const on = await held();
      if (pause === undefined) {
        return { kind: "busy", file: file.name, statement: unit.number, text: text(on), ...on };
      }
      this.#job.tell({ kind: "waiting", for: "a busy table", ...on });
      await this.#rest(pause);
      if (this.#job.signal.aborted) return STOPPED;
    }
  }

  /** Pauses without being silent for as long as MySQL would end the session, and the lock with it. */
  async #rest(length: number): Promise<void> {
    const { pace, signal } = this.#job;
    const silence = silenceOf(pace);
    for (let left = length; left > 0 && !signal.aborted; left -= silence) {
      await pace.sleep(Math.min(left, silence), signal);
      await this.#db.run("SELECT 1");
    }
  }

  /**
   * The tables a unit waited for and who has them open. Those it names come first: MySQL also
   * locks some that a foreign key ties to them, and does not say which it waited for. Who has
   * one of those open is told where nobody has a named one open.
   */
  async #heldFor(unit: Unit): Promise<Held> {
    const words = new Set(tokensOf(unit.text).map(nameIn));
    const named = (await tableNames(this.#db)).filter((name) => words.has(name));
    const tied = unit.kind === "structure" ? this.#tables.touched(unit.structure) : [];
    const own = [...named, RECORD];
    const holders = await holdersOf(
      this.#db,
      [...new Set([...own, ...tied])],
      this.#job.pace.waitSeconds,
    );
    if (holders === null || holders.length === 0) return { tables: named, holders };
    const first = holders.filter(({ table }) => table === EVERY_TABLE || own.includes(table));
    const shown = first.length > 0 ? first : holders;
    return { tables: [...new Set(shown.map(({ table }) => table))], holders: shown };
  }
}

/** What a session holds that locked the whole server, in the place of a table's name. */
const EVERY_TABLE = "every table";

/** Whether the statement `held` was asked in began after the refused one, among those MySQL still knows. */
const askedLater = (seen: "current" | "history"): string =>
  `EXISTS (SELECT 1 FROM performance_schema.events_statements_${seen} AS asked
           WHERE asked.thread_id = held.owner_thread_id AND asked.event_id <= held.owner_event_id
             AND asked.timer_start > refusal.began)`;

/**
 * Who has one of `tables` open since before the statement that was just refused began to wait.
 * Whoever asked for it later stood behind that statement, and is named by nobody: on a busy
 * table that is the program itself. MySQL's own clock tells the two apart, by the statement a
 * lock was asked in. One that MySQL no longer remembers is old. A session that only reads the
 * record holds up no write to it, and nobody else. Whoever locked the whole server with
 * FLUSH TABLES WITH READ LOCK, as a backup may, holds every table.
 */
async function holdersOf(
  db: Database,
  tables: readonly string[],
  waitSeconds: number,
): Promise<readonly Holder[] | null> {
  try {
    const rows = await db.rows(
      `WITH refusal AS (
         SELECT COALESCE(MAX(timer_end - IF(mysql_errno = 1205, ?, 0)), ~0) AS began
         FROM performance_schema.events_statements_history
         WHERE thread_id = PS_CURRENT_THREAD_ID() AND mysql_errno IN (${marks(BUSY.size)})
       )
       SELECT DISTINCT COALESCE(held.object_name, ?) AS held_table, thread.processlist_id AS connection_id,
         COALESCE(thread.processlist_user, '') AS user_name,
         COALESCE(thread.processlist_host, '') AS host_name
       FROM refusal JOIN performance_schema.metadata_locks AS held
       JOIN performance_schema.threads AS thread ON thread.thread_id = held.owner_thread_id
       WHERE held.lock_status = 'GRANTED' AND thread.processlist_id <> CONNECTION_ID()
         AND (held.object_type = 'GLOBAL' AND held.lock_type = 'SHARED'
           OR held.object_type = 'TABLE' AND held.object_schema = DATABASE()
             AND held.object_name IN (${marks(tables.length)})
             AND NOT (held.object_name = ? AND held.lock_type = 'SHARED_READ'))
         AND NOT ${askedLater("current")}
         AND NOT ${askedLater("history")}`,
      [waitSeconds * PICOSECONDS, ...BUSY, EVERY_TABLE, ...tables, RECORD],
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
