import type { Connection } from "mysql2/promise";

import { isForeign, isList, kindOf, textAt } from "../.github/actions/_lib/foreign.ts";
import type { Foreign } from "../.github/actions/_lib/foreign.ts";

import type { Pace } from "./pace.ts";

export type Value = string | number | null;

/** MySQL 8's own default, written out so that a server set otherwise runs a file the same way. */
const SQL_MODE =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/** The settings that change what `SHOW CREATE TABLE` prints, with the value the runner reads under. */
const PRINTING: readonly (readonly [setting: string, value: Value])[] = [
  ["time_zone", "+00:00"],
  ["sql_mode", SQL_MODE],
  ["sql_quote_show_create", 1],
  ["show_create_table_verbosity", 0],
  ["show_gipk_in_create_table_and_information_schema", 1],
];

export function numberAt(row: Foreign | undefined, key: string): number {
  const value = row?.[key];
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number === "number" && Number.isFinite(number)) return number;
  throw new Error(`MySQL answered ${kindOf(value)} for ${key} rather than a number`);
}

export function textIn(row: Foreign | undefined, key: string): string {
  const value = textAt(row, key);
  if (value !== undefined) return value;
  throw new Error(`MySQL answered ${kindOf(row?.[key])} for ${key} rather than text`);
}

/** One session on the program's database, and what the runner knows of its settings. */
export class Database {
  readonly connection: Connection;
  readonly #pace: Pace;
  /** Nothing has run since the runner set its own values. */
  #isFixed = false;

  constructor(connection: Connection, pace: Pace) {
    this.connection = connection;
    this.#pace = pace;
    // mysql2 emits `error` when an idle connection dies, and an emitter nobody
    // listens to ends the process. The next question reports the same loss.
    connection.on("error", () => undefined);
  }

  async rows(sql: string, values: readonly Value[] = []): Promise<readonly Foreign[]> {
    const [answer]: readonly unknown[] = await this.connection.query({
      sql,
      values: [...values],
      rowsAsArray: false,
      nestTables: false,
      typeCast: true,
    });
    return isList(answer) ? answer.filter(isForeign) : [];
  }

  async run(sql: string, values: readonly Value[] = []): Promise<void> {
    await this.rows(sql, values);
  }

  async #set(settings: readonly (readonly [setting: string, value: Value])[]): Promise<void> {
    await this.run(
      `SET ${settings.map(([setting]) => `SESSION ${setting} = ?`).join(", ")}`,
      settings.map(([, value]) => value),
    );
  }

  /** The values every file starts from. */
  async fix(): Promise<void> {
    if (this.#isFixed) return;
    await this.#set([
      ...PRINTING,
      ["foreign_key_checks", 1],
      ["last_insert_id", 0],
      ["lock_wait_timeout", this.#pace.waitSeconds],
      ["innodb_lock_wait_timeout", this.#pace.waitSeconds],
      ["autocommit", 1],
    ]);
    this.#isFixed = true;
  }

  /** A statement of a file, or a question of the program's own, may have set the session. */
  stray(): void {
    this.#isFixed = false;
  }

  /** Runs `read` under the runner's own printing values, and puts back what the file had set. */
  async printing<Answer>(read: () => Promise<Answer>): Promise<Answer> {
    if (this.#isFixed) return await read();
    const [had] = await this.rows(
      `SELECT ${PRINTING.map(([setting]) => `@@SESSION.${setting} AS ${setting}`).join(", ")}`,
    );
    const back = PRINTING.map(([setting, value]): readonly [string, Value] => [
      setting,
      typeof value === "number" ? numberAt(had, setting) : textIn(had, setting),
    ]);
    await this.#set(PRINTING);
    try {
      return await read();
    } finally {
      await this.#set(back);
    }
  }

  /**
   * Ends the session. The lock is let go first, because MySQL takes a moment to
   * notice a closed connection and the next runner would wait for it.
   */
  async close(): Promise<void> {
    try {
      await this.run("DO RELEASE_ALL_LOCKS()");
    } catch {
      // A session that does not answer is gone, and its lock went with it.
      this.connection.destroy();
      return;
    }
    await this.connection.end();
  }
}
