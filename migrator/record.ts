import { isForeign } from "../.github/actions/_lib/foreign.ts";
import type { Foreign } from "../.github/actions/_lib/foreign.ts";

import { numberAt, textIn } from "./database.ts";
import type { Database, Value } from "./database.ts";
import { faultOf, NO_SUCH_TABLE } from "./faults.ts";
import type { Unit } from "./file.ts";
import { WHOLE_FILE } from "./owed.ts";
import type { Row } from "./owed.ts";
import type { Before } from "./settle.ts";

/** The runner's own table, in the database it changes. */
export const RECORD = "migration_statement";

/** The name in the row that says the answer about an earlier way of working has been taken over. */
const TAKEN_OVER = "";

/**
 * The times are instants, so they are TIMESTAMP and mean the same whatever zone
 * a file sets. `file` keeps capitals, accents and spaces at the end apart.
 */
const CREATE = `CREATE TABLE IF NOT EXISTS \`${RECORD}\` (
  \`file\` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`number\` int unsigned NOT NULL,
  \`hash\` varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`before\` json DEFAULT NULL,
  \`attempts\` int unsigned NOT NULL,
  \`started\` timestamp(3) NOT NULL,
  \`finished\` timestamp(3) NULL DEFAULT NULL,
  PRIMARY KEY (\`file\`, \`number\`)
) ENGINE=InnoDB`;

const NOW = "CURRENT_TIMESTAMP(3)";

function textsIn(parsed: unknown, key: string): ReadonlyMap<string, string> {
  const held = isForeign(parsed) ? parsed[key] : undefined;
  if (!isForeign(held)) throw new Error(`the column before of ${RECORD} holds no ${key}`);
  return new Map(
    Object.entries(held).map(([name, text]) => {
      if (typeof text === "string") return [name, text];
      throw new Error(`the column before of ${RECORD} holds no text for ${name}`);
    }),
  );
}

export interface Rows {
  readonly hasTakenOver: boolean;
  /** Every file with a row, whoever's it is. */
  readonly files: readonly string[];
  readonly of: (file: string) => readonly Row[];
}

/** Whatever asks a database a question: the runner's own session, or a gate that has no `mysql2`. */
interface Reader {
  readonly rows: (sql: string) => Promise<readonly Foreign[]>;
}

/** Every row there is; none where the runner has not worked on this database yet. */
export async function rowsOf(db: Reader): Promise<Rows> {
  let answered: readonly Foreign[] = [];
  try {
    answered = await db.rows(
      `SELECT \`file\`, \`number\`, \`hash\`, \`attempts\`, \`finished\` IS NOT NULL AS isFinished
       FROM \`${RECORD}\` ORDER BY \`file\`, \`number\``,
    );
  } catch (error) {
    if (faultOf(error).errno !== NO_SUCH_TABLE) throw error;
  }
  const byFile = new Map<string, Row[]>();
  for (const row of answered) {
    const file = textIn(row, "file");
    const rows = byFile.get(file) ?? [];
    byFile.set(file, rows);
    rows.push({
      file,
      number: numberAt(row, "number"),
      hash: textIn(row, "hash"),
      attempts: numberAt(row, "attempts"),
      isFinished: numberAt(row, "isFinished") === 1,
    });
  }
  return {
    hasTakenOver: byFile.has(TAKEN_OVER),
    files: [...byFile.keys()].filter((file) => file !== TAKEN_OVER),
    of: (file) => byFile.get(file) ?? [],
  };
}

/** The files a database has rows of, also those the caller does not have. */
export interface Recorded {
  readonly finished: readonly string[];
  /** Files of which something ran, or was about to, and that are not done. */
  readonly unfinished: readonly string[];
}

export async function recordedIn(db: Reader): Promise<Recorded> {
  const rows = await rowsOf(db);
  const isDone = (file: string): boolean =>
    rows.of(file).some(({ number }) => number === WHOLE_FILE);
  return {
    finished: rows.files.filter(isDone),
    unfinished: rows.files.filter((file) => !isDone(file)),
  };
}

/** The record, as the runner that holds the lock writes it. */
export class Record {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async make(): Promise<void> {
    await this.#db.run(CREATE);
  }

  /**
   * The COMMIT is what ends the transaction a data statement shares with its
   * row. Everywhere else it keeps the row apart from a transaction that an old
   * file opened itself.
   */
  async #write(sql: string, values: readonly Value[]): Promise<void> {
    await this.#db.run(sql, values);
    await this.#db.run("COMMIT");
  }

  /** The unit is about to run; for one a runner died in, once more. */
  async begin(file: string, { number, hash }: Unit, before: Before | null): Promise<void> {
    const kept =
      before === null
        ? null
        : JSON.stringify({
            texts: Object.fromEntries(before.texts),
            hashes: Object.fromEntries(before.hashes),
          });
    await this.#write(
      `INSERT INTO \`${RECORD}\` (\`file\`, \`number\`, \`hash\`, \`before\`, \`attempts\`, \`started\`)
       VALUES (?, ?, ?, ?, 1, ${NOW}) AS given
       ON DUPLICATE KEY UPDATE \`hash\` = given.\`hash\`, \`before\` = given.\`before\`,
         \`attempts\` = \`${RECORD}\`.\`attempts\` + 1, \`started\` = given.\`started\``,
      [file, number, hash, kept],
    );
  }

  /** `before` has done its work, and over a long history it would be most of the table. */
  async finish(file: string, { number }: Unit): Promise<void> {
    await this.#write(
      `UPDATE \`${RECORD}\` SET \`finished\` = ${NOW}, \`before\` = NULL WHERE \`file\` = ? AND \`number\` = ?`,
      [file, number],
    );
  }

  async drop(file: string, { number }: Unit): Promise<void> {
    await this.#write(`DELETE FROM \`${RECORD}\` WHERE \`file\` = ? AND \`number\` = ?`, [
      file,
      number,
    ]);
  }

  async before(file: string, { number }: Unit): Promise<Before | null> {
    const [row] = await this.#db.rows(
      `SELECT CAST(\`before\` AS CHAR) AS kept FROM \`${RECORD}\` WHERE \`file\` = ? AND \`number\` = ?`,
      [file, number],
    );
    if (row?.["kept"] === null) return null;
    const parsed: unknown = JSON.parse(textIn(row, "kept"));
    return { texts: textsIn(parsed, "texts"), hashes: textsIn(parsed, "hashes") };
  }

  async close(file: string): Promise<void> {
    await this.#write(doneRows(1), [file, WHOLE_FILE]);
  }

  /** The files an earlier way of working had finished, and that it has been asked, all or nothing. */
  async takeOver(finished: readonly string[]): Promise<void> {
    const files = [...new Set([...finished, TAKEN_OVER])];
    await this.#db.run("START TRANSACTION");
    await this.#write(
      doneRows(files.length),
      files.flatMap((file) => [file, WHOLE_FILE]),
    );
  }
}

/** A row somebody wrote by hand is kept as it is. */
function doneRows(count: number): string {
  const row = `(?, ?, '', 1, ${NOW}, ${NOW})`;
  return `INSERT INTO \`${RECORD}\` (\`file\`, \`number\`, \`hash\`, \`attempts\`, \`started\`, \`finished\`)
    VALUES ${Array.from({ length: count }, () => row).join(", ")}
    ON DUPLICATE KEY UPDATE \`finished\` = \`finished\``;
}

function quoted(text: string): string {
  return `'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}

/** The lines a person runs to tell the record what they found, written as they can be pasted. */
export const byHand = {
  happened: (file: string, { number, hash }: Unit): string =>
    `UPDATE \`${RECORD}\` SET \`finished\` = ${NOW}, \`hash\` = '${hash}' WHERE \`file\` = ${quoted(file)} AND \`number\` = ${number};`,
  didNotHappen: (file: string, number: number): string =>
    `DELETE FROM \`${RECORD}\` WHERE \`file\` = ${quoted(file)} AND \`number\` = ${number};`,
  done: (file: string): string =>
    `INSERT INTO \`${RECORD}\` (\`file\`, \`number\`, \`hash\`, \`attempts\`, \`started\`, \`finished\`) VALUES (${quoted(file)}, ${WHOLE_FILE}, '', 1, ${NOW}, ${NOW});`,
};
