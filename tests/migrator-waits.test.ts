import { beforeAll, describe, expect, test } from "bun:test";

import { migrateWith } from "../migrator/migrate.ts";
import type { MigrateOptions } from "../migrator/migrate.ts";
import { PACE } from "../migrator/pace.ts";

import {
  UP_WITHIN,
  serverIsUp,
  columns,
  file,
  migrated,
  nothingEarlier,
  slice,
  through,
  visitor,
} from "./migrator-database.ts";
import type { Slice } from "./migrator-database.ts";

/** The two waits a test of a program hands `migrate`, and the runner's own where it hands in none. */

const NOT_CONNECTED = "the runner asked for a connection";

const options = (waits: Partial<MigrateOptions>): MigrateOptions => ({
  connect: async () => await Promise.reject(new Error(NOT_CONNECTED)),
  lockName: "waits",
  files: [],
  unchecked: [],
  earlier: nothingEarlier,
  tell: () => undefined,
  signal: new AbortController().signal,
  ...waits,
});

const BOUNDS: readonly (readonly [
  option: "waitSeconds" | "idleSeconds",
  value: number,
  range: string | null,
])[] = [
  ["waitSeconds", 0, "from 1 to 10"],
  ["waitSeconds", 1, null],
  ["waitSeconds", 10, null],
  ["waitSeconds", 11, "from 1 to 10"],
  ["waitSeconds", 1.5, "from 1 to 10"],
  ["idleSeconds", 0, "from 1 to 30"],
  ["idleSeconds", 1, null],
  ["idleSeconds", 30, null],
  ["idleSeconds", 31, "from 1 to 30"],
  ["idleSeconds", 2.5, "from 1 to 30"],
];

describe("migrate takes a wait", () => {
  for (const [option, value, range] of BOUNDS) {
    test(`${option} ${value} ${range === null ? "and connects" : "never, and connects to nothing"}`, async () => {
      const said = await migrateWith(options({ [option]: value }), PACE).catch(String);
      expect(said).toContain(
        range === null ? NOT_CONNECTED : `${option} takes a whole number of seconds ${range}`,
      );
    });
  }
});

/** The values the server holds for the runner's session. */
async function settingsOf(
  { ask }: Slice,
  session: number,
): Promise<Readonly<Record<string, string>>> {
  const rows = await ask(
    `SELECT variable_name AS name, variable_value AS value FROM performance_schema.variables_by_thread
     WHERE thread_id = (SELECT thread_id FROM performance_schema.threads WHERE processlist_id = ${session})
       AND variable_name IN ('lock_wait_timeout', 'innodb_lock_wait_timeout', 'wait_timeout')`,
  );
  return Object.fromEntries(rows.map(({ name, value }) => [String(name), String(value)]));
}

describe("on the server", () => {
  beforeAll(serverIsUp, UP_WITHIN);

  test("a caller that hands in no wait gets the runner's own, by the server's word", async () => {
    await using database = await slice();
    const statement = "CREATE TABLE t (id int NOT NULL, PRIMARY KEY (id))";
    let settings = {};
    const connect = through(database.connect, async (sql, ask, connection) => {
      if (sql === statement) settings = await settingsOf(database, connection.threadId);
      return await ask();
    });
    const files = [file("1.sql", statement)];
    expect(
      await migrateWith({ ...options({}), connect, lockName: database.name, files }, PACE),
    ).toEqual({
      kind: "up-to-date",
    });
    expect(settings).toEqual({
      innodb_lock_wait_timeout: "10",
      lock_wait_timeout: "10",
      wait_timeout: "30",
    });
  });

  test("a short idleSeconds keeps the session and its lock through a pause for a held table", async () => {
    await using database = await slice("CREATE TABLE t (id int NOT NULL, PRIMARY KEY (id))");
    await using reader = await visitor(database, "START TRANSACTION", "SELECT * FROM t");
    const sessions = new Set<number>();
    const holders: string[] = [];
    const connect = through(database.connect, async (sql, ask, connection) => {
      sessions.add(connection.threadId);
      if (sql === "SELECT 1") {
        const [row] = await database.ask(`SELECT IS_USED_LOCK('${database.name}') AS holder`);
        holders.push(`${String(row?.["holder"])} of ${connection.threadId}`);
      }
      return await ask();
    });
    let released: Promise<unknown> | undefined;
    // Longer than MySQL keeps a silent session, on the runner's own clock.
    const pace = { ...PACE, pauses: [2500] };
    const ended = await migrated(database, [file("1.sql", "ALTER TABLE t ADD COLUMN c int NULL")], {
      connect,
      pace,
      waitSeconds: 1,
      idleSeconds: 2,
      tell: ({ kind }) => {
        if (kind === "waiting") released ??= reader.ask("COMMIT");
      },
    });
    await released;
    expect(ended).toEqual({ kind: "up-to-date" });
    expect(await columns(database, "t")).toEqual(["id", "c"]);
    expect(sessions.size).toBe(1);
    const [session] = sessions;
    expect(holders.length).toBeGreaterThanOrEqual(2);
    expect(new Set(holders)).toEqual(new Set([`${session} of ${session}`]));
  }, 30_000);
});
