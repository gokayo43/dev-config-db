import type { Connection } from "mysql2/promise";

import { textIn } from "./database.ts";
import type { Database } from "./database.ts";
import type { MigrationFile } from "./file.ts";
import type { Event, Outcome } from "./outcome.ts";
import { pacedBy } from "./pace.ts";
import type { Pace, Waits } from "./pace.ts";
import { runFiles } from "./run.ts";
import type { Earlier } from "./run.ts";

export interface MigrateOptions extends Waits {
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

/** The system counts the delay in whole seconds, and takes none for its own default of two hours. */
const SHORTEST_DELAY = 1000;
const LONGEST_DELAY = 30_000;

function requireKeepAlive(connection: Connection): Connection {
  const { enableKeepAlive, keepAliveInitialDelay: delay = 0 } = connection.config;
  if (enableKeepAlive === true && delay >= SHORTEST_DELAY && delay <= LONGEST_DELAY) {
    return connection;
  }
  connection.destroy();
  throw new Error(
    `the connection needs enableKeepAlive: true and a keepAliveInitialDelay of ${SHORTEST_DELAY} to ${LONGEST_DELAY} milliseconds. Without them a runner whose server vanishes in the middle of a statement waits for two hours before it notices`,
  );
}

async function requireInnoDb(db: Database): Promise<void> {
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

export async function migrateWith(
  { waitSeconds, idleSeconds, ...options }: MigrateOptions,
  pace: Pace,
): Promise<Outcome> {
  const paced = pacedBy(pace, { waitSeconds, idleSeconds });
  return await runFiles({
    ...options,
    connect: async () => requireKeepAlive(await options.connect()),
    unchecked: new Set(options.unchecked),
    pace: paced,
    begin: requireInnoDb,
    send: async (db, _file, _unit, text) => await db.run(text),
    after: async () => await Promise.resolve(),
  });
}
