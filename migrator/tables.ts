import { textAt } from "../.github/actions/_lib/foreign.ts";

import { textIn } from "./database.ts";
import type { Database } from "./database.ts";
import { tableOf } from "./definition.ts";
import type { Table } from "./definition.ts";
import { faultOf, NO_SUCH_TABLE } from "./faults.ts";
import { RECORD } from "./record.ts";
import { beforeOf, touchedBy } from "./settle.ts";
import type { Before, Reading } from "./settle.ts";
import type { Structure } from "./structure.ts";

export async function tableNames(db: Database): Promise<readonly string[]> {
  const rows = await db.rows(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> ?`,
    [RECORD],
  );
  return rows.map((row) => textIn(row, "name"));
}

/** Everything the database holds, the runner's own table and what an older file may have made included. */
export async function holdings(
  db: Database,
): Promise<readonly { readonly what: string; readonly name: string }[]> {
  const rows = await db.rows(
    `SELECT IF(table_type = 'VIEW', 'view', 'table') AS what, table_name AS name
       FROM information_schema.tables WHERE table_schema = DATABASE()
     UNION ALL SELECT LOWER(routine_type), routine_name
       FROM information_schema.routines WHERE routine_schema = DATABASE()
     UNION ALL SELECT 'event', event_name
       FROM information_schema.events WHERE event_schema = DATABASE()`,
  );
  return rows.map((row) => ({ what: textIn(row, "what"), name: textIn(row, "name") }));
}

/** One table's definition, or nothing where there is no base table of that name. */
async function read(db: Database, name: string): Promise<Table | undefined> {
  try {
    const [row] = await db.rows(`SHOW CREATE TABLE \`${name.replaceAll("`", "``")}\``);
    const text = textAt(row, "Create Table");
    return text === undefined ? undefined : tableOf(text);
  } catch (error) {
    if (faultOf(error).errno === NO_SUCH_TABLE) return undefined;
    throw error;
  }
}

/**
 * Reads `names` into `tables`, and answers those whose definition is not what
 * `tables` held, a table that came or went included. `tables` takes over the
 * reading only once every table of it is read, so that a connection lost
 * midway leaves what changed to be found by the next reading.
 */
async function readInto(
  db: Database,
  tables: Map<string, Table>,
  names: Iterable<string>,
): Promise<readonly string[]> {
  const fresh = new Map<string, Table | undefined>();
  for (const name of names) fresh.set(name, await read(db, name));
  const changed: string[] = [];
  for (const [name, table] of fresh) {
    if (table?.hash !== tables.get(name)?.hash) changed.push(name);
    if (table === undefined) tables.delete(name);
    else tables.set(name, table);
  }
  return changed;
}

/** `readInto` under the runner's own printing values. */
export async function readAgain(
  db: Database,
  tables: Map<string, Table>,
  names: Iterable<string>,
): Promise<readonly string[]> {
  return await db.printing(async () => await readInto(db, tables, names));
}

export async function readAll(db: Database): Promise<Reading> {
  return await db.printing(async () => {
    const tables = new Map<string, Table>();
    await readInto(db, tables, await tableNames(db));
    return tables;
  });
}

/**
 * What the runner last read of every table. All of them are read once, and
 * after that only those a statement touched, which on a new database is the
 * difference between a few reads per statement and one per table.
 */
export class Tables {
  readonly #db: Database;
  #known: Map<string, Table> | null = null;
  /** Changed by a statement since they were read. */
  readonly #stale = new Set<string>();

  constructor(db: Database) {
    this.#db = db;
  }

  /** The reading to keep with a unit that is about to run, new for every table it touches. */
  async before(structure: Structure | null): Promise<Before> {
    const known = (this.#known ??= new Map(await readAll(this.#db)));
    if (structure === null) {
      await this.#db.printing(async () => await readInto(this.#db, known, this.#stale));
      this.#stale.clear();
      return beforeOf(known, new Set());
    }
    return await this.#db.printing(async () => {
      await readInto(this.#db, known, this.#stale);
      const touched = touchedBy(structure, known);
      await readInto(this.#db, known, touched);
      this.#stale.clear();
      for (const name of touched) this.#stale.add(name);
      return beforeOf(known, touched);
    });
  }

  /** A statement whose tables nobody can name has run. */
  forget(): void {
    this.#known = null;
    this.#stale.clear();
  }

  /** The tables `structure` touches that there are, and no other. */
  touched(structure: Structure): readonly string[] {
    const known = this.#known ?? new Map<string, Table>();
    return [...touchedBy(structure, known)].filter((name) => known.has(name));
  }
}
