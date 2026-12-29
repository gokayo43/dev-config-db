import { Connection } from "mysql2/promise";
/**
 * What a statement of the kind "structure" says it does, in the words the
 * settling function compares with the tables' definitions. A shape this file
 * does not know comes out as `unknown`, which settles as "cannot tell", so a
 * gap here costs a question and never a wrong answer.
 */
/** What a line of a table's definition can be about. An index, a unique key and the primary key are a `key`. */
type What = "column" | "key" | "foreign key" | "check";
interface TableName {
  readonly name: string;
  /** A database name stood in front of it. */
  readonly isQualified: boolean;
}
type Clause =
/** `parts` are the columns a key is made of. */
{
  readonly does: "add";
  readonly what: Exclude<What, "foreign key">;
  readonly name: string;
  readonly parts: readonly string[];
} | {
  readonly does: "add";
  readonly what: "foreign key";
  readonly name: string;
  readonly parts: readonly string[];
  readonly references: TableName;
} |
/** `DROP CONSTRAINT` does not say which of the three it drops. */
{
  readonly does: "drop";
  readonly what: What | "constraint";
  readonly name: string;
} | {
  readonly does: "change";
  readonly what: What | "constraint";
  readonly name: string;
} | {
  readonly does: "rename";
  readonly what: What;
  readonly name: string;
  readonly to: string;
} |
/** Adds something MySQL makes up a name for. */
{
  readonly does: "unnamed";
  readonly what: Exclude<What, "foreign key">;
} | {
  readonly does: "unnamed";
  readonly what: "foreign key";
  readonly references: TableName;
} |
/** MySQL reads a `REFERENCES` beside a column and makes no foreign key of it. */
{
  readonly does: "nothing";
  readonly references: TableName;
} | {
  readonly does: "unknown";
};
/** How MySQL is to do an `ALTER TABLE` or a `CREATE INDEX`, in capitals, where the statement says so itself. */
interface Demands {
  readonly algorithm: string | null;
  readonly lock: string | null;
}
type Structure = {
  readonly does: "create";
  readonly table: TableName;
  readonly like: TableName | null;
  readonly clauses: readonly Clause[];
  /** It says `IF NOT EXISTS`. */
  readonly isConditional: boolean;
} | {
  readonly does: "drop";
  readonly tables: readonly TableName[];
  /** It says `IF EXISTS`. */
  readonly isConditional: boolean;
} | {
  readonly does: "rename";
  readonly pairs: readonly {
    readonly from: TableName;
    readonly to: TableName;
  }[];
} |
/** Also an index made or dropped by a statement of its own, which `by` tells. `to` is the table's new name. */
{
  readonly does: "alter";
  readonly by: "ALTER TABLE" | "CREATE INDEX" | "DROP INDEX";
  readonly table: TableName;
  readonly to: TableName | null;
  readonly clauses: readonly Clause[];
  readonly demands: Demands;
} | {
  readonly does: "unknown";
};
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
/** What a statement says about the one before it, which only the session knows. */
type SessionRead =
/** The id an earlier statement handed out. */
"last id" |
/** How many rows the very statement before it changed or found. */
"last count";
interface Statements {
  /** Its place in the file, counted from 1 over every statement. A block has the number of its first. */
  readonly number: number;
  /** The line of the file it starts on. */
  readonly line: number;
  /** One statement, or every statement of a block. */
  readonly statements: readonly string[];
  readonly text: string;
  readonly hash: string;
  /** It sets something in the session that no line of the runner sets again. */
  readonly leavesSession: boolean;
  /** What it reads of the statements before it. */
  readonly reads: SessionRead | null;
}
/** What runs as one: a statement, or a locked block of them. */
type Unit = Statements & ({
  readonly kind: "structure";
  readonly structure: Structure;
} | {
  readonly kind: Exclude<UnitKind, "structure">;
});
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
/** The statement may be repaired in its own file. `text` says whether it can have left anything behind. */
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
  /** Nothing where the database user may not read which sessions there are. */
  readonly holders: readonly Holder[] | null;
} |
/** Told before every try, so also after each wait. */
{
  readonly kind: "running";
  readonly file: string;
  readonly statement: number;
  /** How many statements the file has. */
  readonly count: number;
} | {
  readonly kind: "finished";
  readonly file: string;
};
/** Shorter waits than the runner's own, for a test of the program. */
interface Waits {
  /** How long a statement waits for a table or a row: whole seconds from 1 to 10, and 10 where it is left out. */
  readonly waitSeconds?: number | undefined;
  /** How long MySQL keeps the runner's silent session, and its lock: whole seconds from 1 to 30, and 30 where it is left out. */
  readonly idleSeconds?: number | undefined;
}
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
interface MigrateOptions extends Waits {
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
/** The files a database has rows of, also those the caller does not have. */
interface Recorded {
  readonly finished: readonly string[];
  /** Files of which something ran, or was about to, and that are not done. */
  readonly unfinished: readonly string[];
}
interface RecordedOptions {
  readonly connect: () => Promise<Connection>;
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
/**
 * Why `now` may not take the place of `was`, the same file as it landed, or
 * nothing where it may. A database that was refused a statement meets that one
 * again, so the statement the first line names has to be the first that changed.
 * The ones before it have run there. The runner compares those with the file,
 * and the `SET` lines among them it runs again, because they set the session
 * the later ones run in.
 */
export declare function repairRefused(name: string, was: string, now: string): string | null;
/** Runs what the files still owe the database, and goes on where an earlier run died. */
export declare function migrate(options: MigrateOptions): Promise<Outcome>;
/** Where the database stands. Reads only, and waits for no runner. */
export declare function status(options: StatusOptions): Promise<Status>;
/** Which files the record of a database holds. Reads only, and waits for no runner. */
export declare function recorded(options: RecordedOptions): Promise<Recorded>;
/** Runs every file on an empty database and says which statements a cut-off run could not go on from. */
export declare function check(options: CheckOptions): Promise<CheckReport>;
export type { AfterEach, Busy, CheckOptions, CheckReport, Earlier, Event, Holder, MigrateOptions, MigrationFile, NeedsPerson, Outcome, Place, Recorded, RecordedOptions, Refused, Remark, Status, StatusOptions };