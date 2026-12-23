import { randomUUIDv7 } from "bun";

import { createConnection } from "mysql2/promise";
import type { Connection, ConnectionOptions, QueryOptions } from "mysql2/promise";

import { isForeign, isList } from "../.github/actions/_lib/foreign.ts";
import type { Foreign } from "../.github/actions/_lib/foreign.ts";
import { migrationFile } from "../migrator/file.ts";
import type { MigrationFile } from "../migrator/file.ts";
import { migrateWith } from "../migrator/migrate.ts";
import type { MigrateOptions } from "../migrator/migrate.ts";
import type { Outcome } from "../migrator/outcome.ts";
import { PACE } from "../migrator/pace.ts";
import type { Pace } from "../migrator/pace.ts";

import { OLDEST_MIGRATED, server } from "./servers.ts";

export type Connect = () => Promise<Connection>;

/** One database of a case's own on the migrator's server, gone when the case ends. */
export interface Slice extends AsyncDisposable {
  readonly name: string;
  /** A connection as a program would make one for the migrator. */
  readonly connect: Connect;
  /** The same, by a user who may read what every session does. */
  readonly connectAsAdmin: Connect;
  /** A question or a statement of somebody who is not the runner. */
  readonly ask: (sql: string) => Promise<readonly Foreign[]>;
}

async function rowsOf(connection: Connection, sql: string): Promise<readonly Foreign[]> {
  const [answer]: readonly unknown[] = await connection.query(sql);
  return isList(answer) ? answer.filter(isForeign) : [];
}

/** The user the runner logs in as. It has every right on a case's database and none beside it, as a program's has. */
export const PROGRAM = "program";

async function address(): Promise<ConnectionOptions & { readonly user: string }> {
  const url = new URL(await server(OLDEST_MIGRATED));
  return {
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
  };
}

let program: Promise<void> | undefined;

/**
 * Every file with a case on the server hands this to a `beforeAll`, so that the
 * wait for the container is not held against whichever case comes first.
 */
export async function serverIsUp(): Promise<void> {
  await (program ??= makeProgram());
}

export const UP_WITHIN = 180_000;

async function makeProgram(): Promise<void> {
  const at = await address();
  const admin = await createConnection(at);
  // Without it only an administrator may make a trigger while the server keeps a binary log.
  await admin.query("SET GLOBAL log_bin_trust_function_creators = 1");
  await admin.query("CREATE USER ?@'%' IDENTIFIED BY ?", [PROGRAM, at.password]);
  await admin.query("GRANT ALL ON `migrator\\_%`.* TO ?@'%'", [PROGRAM]);
  await admin.end();
}

export async function slice(...statements: readonly string[]): Promise<Slice> {
  await serverIsUp();
  const at = await address();
  const name = `migrator_${randomUUIDv7("hex").replaceAll("-", "")}`;
  const own = await createConnection(at);
  await own.query(`CREATE DATABASE ${name}`);
  await own.query(`USE ${name}`);
  for (const statement of statements) await own.query(statement);
  return {
    name,
    connect: async () => await createConnection({ ...at, user: PROGRAM, database: name }),
    connectAsAdmin: async () => await createConnection({ ...at, database: name }),
    ask: async (sql) => await rowsOf(own, sql),
    [Symbol.asyncDispose]: async () => {
      await own.query("ROLLBACK");
      await own.query(`DROP DATABASE ${name}`);
      await own.end();
    },
  };
}

/** A second person on the same database, with a session of their own. */
export async function visitor(
  { connect }: Slice,
  ...statements: readonly string[]
): Promise<AsyncDisposable & { readonly id: number; readonly ask: Slice["ask"] }> {
  const connection = await connect();
  for (const statement of statements) await connection.query(statement);
  return {
    id: connection.threadId,
    ask: async (sql) => await rowsOf(connection, sql),
    [Symbol.asyncDispose]: async () => await connection.end(),
  };
}

export interface Latch {
  readonly opened: Promise<undefined>;
  readonly open: () => void;
}

export function latch(): Latch {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return { opened: promise, open: () => resolve(undefined) };
}

/** What a runner that no longer exists gets for an answer. */
export async function never(): Promise<never> {
  return await new Promise<never>(() => undefined);
}

type Answer = Awaited<ReturnType<Connection["query"]>>;

/** Every question the runner asks goes through `between`, which decides when, and whether, it is asked. */
export function through(
  connect: Connect,
  between: (sql: string, ask: () => Promise<Answer>, connection: Connection) => Promise<Answer>,
): Connect {
  return async () => {
    const connection = await connect();
    const ask = connection.query.bind(connection);
    return Object.assign(connection, {
      query: async (options: QueryOptions) =>
        await between(options.sql, async () => await ask(options), connection),
    });
  };
}

/**
 * The runner's pace with a clock of its own: a pause takes no time and is told
 * to `paused`. What MySQL itself waits for is a second, its shortest.
 */
export function quick(paused: (length: number) => Promise<void> | void = () => undefined): Pace {
  let now = 0;
  return {
    ...PACE,
    now: () => now,
    sleep: async (length) => {
      now += length;
      await paused(length);
    },
    lockSeconds: 1,
    waitSeconds: 1,
  };
}

export type Overrides = Partial<MigrateOptions> & { readonly pace?: Pace };

export async function nothingEarlier(): ReturnType<MigrateOptions["earlier"]> {
  return await Promise.resolve({ finished: [], unfinished: [] });
}

export async function migrated(
  { name, connect }: Slice,
  files: readonly MigrationFile[],
  { pace = quick(), ...overrides }: Overrides = {},
): Promise<Outcome> {
  return await migrateWith(
    {
      connect,
      lockName: name,
      files,
      unchecked: [],
      earlier: nothingEarlier,
      tell: () => undefined,
      signal: new AbortController().signal,
      ...overrides,
    },
    pace,
  );
}

export function file(name: string, ...statements: readonly string[]): MigrationFile {
  return migrationFile(name, statements.join(";\n"));
}

/** Dead before the statement was sent, or after MySQL did it and before the answer arrived. */
export type Way = "before" | "after";

export const WAYS: readonly Way[] = ["before", "after"];

/**
 * Runs the files with a runner that dies at the first question `isAt` picks:
 * its connection is cut, and it never gets an answer again. Answers whether it
 * died, since a run may end before it comes to that question.
 */
export async function killed(
  database: Slice,
  files: readonly MigrationFile[],
  way: Way,
  isAt: (sql: string, step: number) => boolean,
  overrides: Overrides = {},
): Promise<boolean> {
  const death = latch();
  let step = 0;
  let hasDied = false;
  const connect = through(database.connect, async (sql, ask, connection) => {
    step += 1;
    if (!isAt(sql, step)) return await ask();
    if (way === "after") await ask().catch(() => undefined);
    connection.destroy();
    hasDied = true;
    death.open();
    return await never();
  });
  await Promise.race([death.opened, migrated(database, files, { ...overrides, connect })]);
  return hasDied;
}

/** The record's rows of the statements, `file/number` with a star behind one that has not finished. */
export async function record({ ask }: Slice): Promise<readonly string[]> {
  const rows = await ask(
    `SELECT CONCAT(\`file\`, '/', \`number\`, IF(\`finished\` IS NULL, '*', '')) AS line
     FROM migration_statement WHERE \`file\` <> '' ORDER BY \`file\`, \`number\``,
  );
  return rows.map(({ line }) => String(line));
}

export async function tables({ ask }: Slice): Promise<readonly string[]> {
  const rows = await ask(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name <> 'migration_statement' ORDER BY table_name`,
  );
  return rows.map(({ name }) => String(name));
}

/**
 * Every table's definition and rows. Ids are left out of both, since MySQL
 * hands out a new one where an insert that was rolled back is done again.
 */
export async function contents(database: Slice): Promise<readonly string[]> {
  const found: string[] = [];
  for (const table of await tables(database)) {
    const [row] = await database.ask(`SHOW CREATE TABLE \`${table}\``);
    found.push(String(row?.["Create Table"]).replace(/ AUTO_INCREMENT=\d+/u, ""));
    const rows = (await database.ask(`SELECT * FROM \`${table}\``)).map((each) =>
      JSON.stringify(Object.entries(each).filter(([column]) => column !== "id")),
    );
    found.push(...rows.toSorted());
  }
  return found;
}

export async function columns({ ask }: Slice, table: string): Promise<readonly string[]> {
  return (await ask(`SHOW COLUMNS FROM \`${table}\``)).map(({ Field }) => String(Field));
}

/** The lines of a text for a person that are SQL to run. */
export function sqlIn(text: string): readonly string[] {
  return text.split("\n").filter((line) => /^(?:UPDATE|DELETE|INSERT) .*;$/u.test(line));
}

/** What an outcome tells a person, or nothing where it has nothing to tell. */
export function textOf(outcome: Outcome): string {
  return "text" in outcome ? outcome.text : "";
}
