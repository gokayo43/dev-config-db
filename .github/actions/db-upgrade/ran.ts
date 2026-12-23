import { WHOLE_FILE } from "../../../migrator/owed.ts";
import { RECORD, TAKEN_OVER } from "../../../migrator/record.ts";
import { databaseIn, JOURNAL, rowsFrom, textIn } from "../db-replay/database.ts";

import type { Landed } from "./applied-migrations.ts";

/**
 * What a replayed database says has run in it, by the two migrators that keep a
 * record this gate can read: drizzle's, and the one of this repo.
 *
 * What this imports of `migrator/` reaches `mysql2` for its types alone, which
 * Bun leaves out. An action runs where nothing is installed, and
 * `tests/entrypoints.test.ts` holds every entry point to that.
 */

/** Each half is missing where the database has no such table. */
export interface Ran {
  /**
   * The clocks in drizzle's journal.
   *
   * **One journal per database here, which is where this parts company with
   * dev-config's.** Their Postgres migrator puts `__drizzle_migrations` in a
   * schema of its own, so a repo with two lineages has two journal tables and
   * each vouches for one lineage. The MySQL family has no schema layer, since
   * the schema is the database, so drizzle's migrator keeps one table,
   * unqualified, and two lineages migrated into one database share one
   * high-water mark. That is drizzle's shape rather than this gate's choice.
   */
  readonly clocks?: ReadonlySet<number>;
  /** The names of the finished files in the record of this repo's migrator. */
  readonly files?: ReadonlySet<string>;
}

export async function ranIn(url: string): Promise<Ran> {
  const tables = await rowsFrom(
    url,
    "select table_name as name from information_schema.tables where table_schema = ? and table_name in (?, ?)",
    [databaseIn(url), JOURNAL, RECORD],
  );
  const names = new Set(tables.map((row) => textIn(row, "name", "a row of the catalogue")));
  return {
    ...(names.has(JOURNAL) ? { clocks: await clocksIn(url) } : {}),
    ...(names.has(RECORD) ? { files: await filesIn(url) } : {}),
  };
}

async function clocksIn(url: string): Promise<ReadonlySet<number>> {
  const rows = await rowsFrom(url, `select created_at as clock from \`${JOURNAL}\``, []);
  return new Set(rows.map((row) => Number(row["clock"])).filter(Number.isFinite));
}

async function filesIn(url: string): Promise<ReadonlySet<string>> {
  const rows = await rowsFrom(
    url,
    `select \`file\` as name from \`${RECORD}\` where \`number\` = ${WHOLE_FILE}`,
    [],
  );
  const names = rows.map((row) => textIn(row, "name", `a row of ${RECORD}`));
  return new Set(names.filter((name) => name !== TAKEN_OVER));
}

/**
 * One problem per lineage of which the replay left a migration out. Nothing
 * where the database holds neither record: that is a migrator that keeps none,
 * the re-runnable kind, which the replay gate's second pass is what grades.
 */
export function notRun(
  from: string,
  landed: readonly Pick<Landed, "dir" | "base">[],
  { clocks, files }: Ran,
): string[] {
  if (clocks === undefined && files === undefined) return [];
  return landed.flatMap(({ dir, base }) => {
    const missing = base
      .filter(({ tag, when }) => {
        const isOnRecord = files?.has(tag) === true || files?.has(`${tag}.sql`) === true;
        return !isOnRecord && clocks?.has(when) !== true;
      })
      .map(({ tag }) => tag);
    if (missing.length === 0) return [];
    const keeps = `A database deployed from ${from} keeps everything that lineage built, so a schema comparison that skipped it on both sides would compare equal and say nothing.`;
    return [
      files === undefined
        ? `${from} carries the migration lineage ${dir}, and replaying it left the journal without every migration that lineage names — this branch's db:migrate does not run all of it. ${keeps}`
        : `${from} carries the migration lineage ${dir}, and after replaying it ${RECORD} does not hold ${missing.join(", ")} as finished. This branch's db:migrate does not run all of the lineage, or gives a file another name than its journal does, which may only add \`.sql\`. The files that are finished there: ${[...files].join(", ") || "none"}. ${keeps}`,
    ];
  });
}
