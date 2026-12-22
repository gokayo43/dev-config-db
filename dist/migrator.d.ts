import { Connection } from "mysql2/promise";
/** What the runner can promise about a unit; docs/migrator.md, "What it promises". */
type UnitKind =
/** Changes rows, and runs in one transaction with its row in the record. */
"data" |
/** Changes tables, which MySQL 8 does whole or not at all, and which shows in their definitions. */
"structure" |
/** Sets the session, so it runs again when a run goes on after it. It has no row in the record. */
"session" |
/** `LOCK TABLES` to `UNLOCK TABLES`. */
"block" | "other";
/** What runs as one: a statement, or a locked block of them. */
interface Unit {
  /** Its place in the file, counted from 1 over every statement. A block has the number of its first. */
  readonly number: number;
  /** The line of the file it starts on. */
  readonly line: number;
  readonly kind: UnitKind;
  /** One statement, or every statement of a block. */
  readonly statements: readonly string[];
  readonly text: string;
  readonly hash: string;
  /** What it did to the session is lost with the connection, so a run cannot go on after it. */
  readonly leavesSession: boolean;
}
interface MigrationFile {
  readonly name: string;
  readonly units: readonly Unit[];
  /** How many statements the file has, each one of a block counted. */
  readonly statements: number;
}
/** One file, read and cut into what runs as one. Throws on a file it cannot read, naming the line. */
export declare function migrationFile(name: string, sql: string): MigrationFile;
/** A session that has a table open, as the program's database user may see it. */
interface Holder {
  readonly table: string;
  /** The id `KILL` takes. */
  readonly connection: number;
  readonly user: string;
  readonly host: string;
}
/** Where a run ended. Statement 0 is the file as a whole. */
interface Place {
  readonly file: string;
  readonly statement: number;
}
interface Explained extends Place {
  /** What the runner knows and what there is to do, as a paragraph a person can act on. */
  readonly text: string;
}
interface Busy extends Explained {
  readonly kind: "busy";
  readonly tables: readonly string[];
  /** Nothing where the database user may not read which sessions there are. */
  readonly holders: readonly Holder[] | null;
}
/** The statement changed nothing, and may be repaired in its own file. */
interface Refused extends Explained {
  readonly kind: "refused";
  readonly error: {
    readonly errno: number;
    readonly message: string;
  };
}
interface NeedsPerson extends Explained {
  readonly kind: "needs-person";
}
type Outcome = {
  readonly kind: "up-to-date";
} |
/** The caller's signal ended it, between two units or in a wait. */
{
  readonly kind: "stopped";
} | Busy | Refused | NeedsPerson;
type Event = {
  readonly kind: "waiting";
  readonly for: "another runner" | "the database";
} | {
  readonly kind: "waiting";
  readonly for: "a busy table";
  readonly tables: readonly string[];
} | {
  readonly kind: "running";
  readonly file: string;
  readonly statement: number;
  /** How many statements the file has. */
  readonly count: number;
} | {
  readonly kind: "finished";
  readonly file: string;
};
interface Remark extends Place {
  /** The line of the file the statement starts on. */
  readonly line: number;
  /** What is wrong, or what the statement does, and what to write instead. */
  readonly text: string;
}
interface CheckReport {
  readonly refusals: readonly Remark[];
  /** Statements that keep writes to their table waiting for the whole of it. A notice, not a refusal. */
  readonly copies: readonly Remark[];
}
/** A question of the program's own about the database after a statement. A text is a refusal. */
type AfterEach = (connection: Connection, place: Place) => Promise<string | null>;
interface CheckOptions {
  readonly connect: () => Promise<Connection>;
  readonly files: readonly MigrationFile[];
  readonly unchecked: readonly string[];
  readonly afterEach?: AfterEach;
}
/** What an earlier way of working had done in this database, by the names of its files. */
type Earlier = (connection: Connection) => Promise<{
  readonly finished: readonly string[];
  readonly unfinished: readonly string[];
}>;
interface MigrateOptions {
  /** A new connection each time, with `enableKeepAlive` and a `keepAliveInitialDelay` of 1 to 30 seconds. */
  readonly connect: () => Promise<Connection>;
  /** The name of the MySQL lock that lets one runner work at a time. It counts for the whole server. */
  readonly lockName: string;
  /** In the order they run. */
  readonly files: readonly MigrationFile[];
  /** The names of the files written before `check` existed. The runner trusts less in them. */
  readonly unchecked: readonly string[];
  /** Asked until its answer has been taken over into the record, and never after that. */
  readonly earlier: Earlier;
  readonly tell: (event: Event) => void;
  readonly signal: AbortSignal;
}
type Status = {
  readonly kind: "up-to-date";
} | {
  readonly kind: "behind";
  /** The files still to run, in order. */
  readonly files: readonly string[];
  /** No run has asked yet what an earlier way of working did here. */
  readonly isEarlierToBeTakenOver: boolean;
} |
/** Some session holds the lock. `at` is where the record stands, and nothing where it owes nothing. */
{
  readonly kind: "running";
  readonly at: Place | null;
} |
/** A runner died in this statement, and no other has started since. */
({
  readonly kind: "cut-off";
} & Place);
interface StatusOptions {
  readonly connect: () => Promise<Connection>;
  readonly lockName: string;
  readonly files: readonly MigrationFile[];
  readonly earlier: Earlier;
}
/** Runs what the files still owe the database, and goes on where an earlier run died. */
export declare function migrate(options: MigrateOptions): Promise<Outcome>;
/** Where the database stands. Reads only, and waits for no runner. */
export declare function status(options: StatusOptions): Promise<Status>;
/** Runs every file on an empty database and says which statements a cut-off run could not go on from. */
export declare function check(options: CheckOptions): Promise<CheckReport>;
export type { AfterEach, Busy, CheckOptions, CheckReport, Earlier, Event, Holder, MigrateOptions, MigrationFile, NeedsPerson, Outcome, Place, Refused, Remark, Status, StatusOptions };