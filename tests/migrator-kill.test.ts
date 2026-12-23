import { beforeAll, describe, expect, test } from "bun:test";

import { check } from "@gokayo43/dev-config/property";
import { array, asyncProperty, nat, record as recordOf } from "fast-check";

import { checkOf } from "../migrator/check.ts";
import { migrationFile } from "../migrator/file.ts";
import type { MigrationFile } from "../migrator/file.ts";

import {
  UP_WITHIN,
  serverIsUp,
  WAYS,
  columns,
  contents,
  file,
  killed,
  migrated,
  quick,
  record,
  slice,
  sqlIn,
  tables,
  through,
  textOf,
} from "./migrator-database.ts";
import type { Slice, Way } from "./migrator-database.ts";

/**
 * A runner that dies, at every question it asks MySQL and in both ways: before
 * the statement was sent, and after MySQL did it but before the answer came.
 * Dying is a cut connection and a runner that never gets an answer again. The
 * next runner is a new one that knows the database and nothing else.
 */

beforeAll(serverIsUp, UP_WITHIN);

/** One step of a random history. The numbers pick a table, a column or an index of those there are. */
interface Step {
  readonly what: number;
  readonly pick: number;
}

interface Made {
  readonly name: string;
  readonly columns: string[];
  readonly indexes: string[];
  /** The names of its foreign keys, by the table each points at. */
  readonly parents: { readonly key: string; readonly table: Made }[];
}

type Write = (made: Made[], pick: number, next: () => string) => string | undefined;

function at<Item>(items: readonly Item[], pick: number): Item | undefined {
  return items[pick % items.length];
}

function create(made: Made[], next: () => string): string {
  const name = `t${next()}`;
  made.push({ name, columns: ["n"], indexes: [], parents: [] });
  return `CREATE TABLE ${name} (id int NOT NULL AUTO_INCREMENT, n int NOT NULL DEFAULT 0, PRIMARY KEY (id))`;
}

/**
 * Every statement here is one `check` accepts, which the property asks it. One
 * that has nothing to work on makes a table instead, so no step is wasted.
 */
const WRITES: readonly Write[] = [
  (made, _pick, next) => create(made, next),
  (made, pick) => {
    const table = at(made, pick);
    return table && `INSERT INTO ${table.name} (n) VALUES (${pick}), (${pick + 1})`;
  },
  (made, pick) => {
    const table = at(made, pick);
    return table && `UPDATE ${table.name} SET n = n + 1`;
  },
  (made, pick) => {
    const [to, from] = [at(made, pick), at(made, pick + 1)];
    return to && from && `INSERT INTO ${to.name} (n) SELECT n + 10 FROM ${from.name}`;
  },
  (made, pick) => {
    const table = at(made, pick);
    return table && `DELETE FROM ${table.name} WHERE n > ${pick}`;
  },
  (made, pick, next) => {
    const table = at(made, pick);
    const column = `c${next()}`;
    table?.columns.push(column);
    const type =
      pick % 2 === 0
        ? "int DEFAULT NULL"
        : "timestamp(3) NOT NULL DEFAULT '2026-01-02 03:04:05.678'";
    return table && `ALTER TABLE ${table.name} ADD COLUMN ${column} ${type}`;
  },
  (made, pick) => {
    const table = made.find((each) => each.columns.length > 1);
    const column = table?.columns.splice(1 + (pick % (table.columns.length - 1)), 1)[0];
    return table && column && `ALTER TABLE ${table.name} DROP COLUMN ${column}`;
  },
  (made, pick, next) => {
    const table = at(made, pick);
    const column = at(table?.columns ?? [], pick);
    const to = `c${next()}`;
    if (!table || column === undefined || column === "n") return undefined;
    table.columns.splice(table.columns.indexOf(column), 1, to);
    return `ALTER TABLE ${table.name} RENAME COLUMN ${column} TO ${to}`;
  },
  (made, pick, next) => {
    const table = at(made, pick);
    return table && `ALTER TABLE ${table.name} MODIFY n bigint NOT NULL DEFAULT ${next()}`;
  },
  (made, pick, next) => {
    const table = at(made, pick);
    const index = `i${next()}`;
    table?.indexes.push(index);
    return table && `CREATE INDEX ${index} ON ${table.name} (n, id)`;
  },
  (made) => {
    const table = made.find((each) => each.indexes.length > 0);
    const index = table?.indexes.pop();
    return table && index && `DROP INDEX ${index} ON ${table.name}`;
  },
  (made, pick, next) => {
    const [child, parent] = [at(made, pick), at(made, pick + 1)];
    const key = `f${next()}`;
    if (!child || !parent) return undefined;
    child.parents.push({ key, table: parent });
    return `ALTER TABLE ${child.name} ADD COLUMN p${key} int NULL, ADD CONSTRAINT ${key} FOREIGN KEY (p${key}) REFERENCES ${parent.name} (id)`;
  },
  (made) => {
    const child = made.find((each) => each.parents.length > 0);
    const parent = child?.parents.pop();
    return child && parent && `ALTER TABLE ${child.name} DROP FOREIGN KEY ${parent.key}`;
  },
  (made, pick, next) => {
    const table = at(made, pick);
    if (!table) return undefined;
    const to = { ...table, name: `t${next()}` };
    made.splice(made.indexOf(table), 1, to);
    for (const { parents } of made) {
      for (const [index, { key, table: parent }] of parents.entries()) {
        if (parent === table) parents[index] = { key, table: to };
      }
    }
    return `RENAME TABLE ${table.name} TO ${to.name}`;
  },
  (made) => {
    const table = made.findLast((one) =>
      made.every(({ parents }) => parents.every((parent) => parent.table !== one)),
    );
    if (!table) return undefined;
    made.splice(made.indexOf(table), 1);
    return `DROP TABLE ${table.name}`;
  },
  (_made, pick) => `SET time_zone = '${["+00:00", "+05:30", "-08:00"][pick % 3]}'`,
  (_made, pick) => `SET foreign_key_checks = ${pick % 2}`,
];

/** Where a step ends the file and starts another. */
const NEW_FILE = WRITES.length;

function historyOf(steps: readonly Step[]): readonly MigrationFile[] {
  const made: Made[] = [];
  let count = 0;
  const next = (): string => String((count += 1));
  const files: string[][] = [[]];
  for (const { what, pick } of steps) {
    if (what === NEW_FILE) files.push([]);
    else files.at(-1)?.push(WRITES[what]?.(made, pick, next) ?? create(made, next));
  }
  return files.map((statements, index) => migrationFile(`${index}.sql`, statements.join(";\n")));
}

/** `work` for each item, eight at a time. */
async function eachOf<Item>(
  items: readonly Item[],
  work: (item: Item) => Promise<void>,
): Promise<void> {
  const left = [...items];
  const lane = async (): Promise<void> => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: 8 }, lane));
}

/** What the database holds after a run nobody cut off, and how many questions that run asked. */
async function whole(
  files: readonly MigrationFile[],
): Promise<{ readonly holds: readonly string[]; readonly questions: number }> {
  await using database = await slice();
  let questions = 0;
  const connect = through(database.connect, async (_sql, ask) => {
    questions += 1;
    return await ask();
  });
  expect(await migrated(database, files, { connect })).toEqual({ kind: "up-to-date" });
  return { holds: await contents(database), questions };
}

const step = (what: number, pick = 0): Step => ({ what, pick });

/** What a run asks before it is at the unit it goes on at. */
const TO_BEGIN = 20;

test("a run cut off anywhere, and the next one again, is finished as a run nobody cut off", async () => {
  await check(
    asyncProperty(
      array(recordOf({ what: nat(NEW_FILE), pick: nat(9) }), { minLength: 3, maxLength: 8 }),
      nat(),
      async (steps, again) => {
        const files = historyOf(steps);
        await using empty = await slice();
        const report = await checkOf({ connect: empty.connect, files, unchecked: [] }, quick());
        expect(report.refusals).toEqual([]);

        const { holds, questions } = await whole(files);
        const kills = Array.from({ length: questions }, (_, index) => index + 1).flatMap((number) =>
          WAYS.map((way) => ({ number, way })),
        );
        let diedTwice = 0;
        await eachOf(kills, async ({ number, way }) => {
          await using database = await slice();
          expect(await killed(database, files, way, (_sql, asked) => asked === number)).toBe(true);
          // The next one asks what the first still had to, so that many questions reach into its work.
          const second = 1 + ((again + number * 7) % (TO_BEGIN + questions - number));
          const other = WAYS[(again + number) % WAYS.length] ?? way;
          if (await killed(database, files, other, (_sql, asked) => asked === second)) {
            diedTwice += 1;
          }
          const where = `killed ${way} question ${number}, then ${other} question ${second}`;
          expect({ where, ended: await migrated(database, files) }).toEqual({
            where,
            ended: { kind: "up-to-date" },
          });
          expect({ where, holds: await contents(database) }).toEqual({ where, holds });
        });
        expect(diedTwice).toBeGreaterThan(0);
      },
    ),
    {
      numRuns: 45,
      reach: {
        enters: (steps, _again) => {
          const text = historyOf(steps)
            .flatMap(({ units }) => units.map((unit) => unit.text))
            .join("\n");
          return [
            ...(/UPDATE[^]*ALTER/u.test(text) ? ["a table that holds rows"] : []),
            ...(/time_zone[^]*timestamp/u.test(text) ? ["a time in another zone"] : []),
            ...(/REFERENCES[^]*RENAME TABLE/u.test(text) ? ["a renamed parent"] : []),
          ];
        },
        cases: {
          "a table that holds rows": [[step(0), step(1, 3), step(2), step(5), step(3), step(9)], 0],
          "a time in another zone": [
            [step(0), step(NEW_FILE), step(15, 1), step(5, 1), step(2)],
            1,
          ],
          "a renamed parent": [[step(0), step(0), step(11), step(13, 1), step(12), step(14)], 2],
        },
      },
    },
  );
}, 600_000);

const T = "CREATE TABLE t (id int NOT NULL, n int NOT NULL, PRIMARY KEY (id))";

/** A runner that dies in the last statement of the files, whose start is `says`. */
async function killedIn(
  database: Slice,
  files: readonly MigrationFile[],
  says: string,
  way: Way,
): Promise<void> {
  expect(await killed(database, files, way, (sql) => sql.startsWith(says))).toBe(true);
}

describe("what somebody else did between the death and the next run", () => {
  const files = [
    file("1.sql", T, "CREATE TABLE other (id int NOT NULL)"),
    file("2.sql", "ALTER TABLE t ADD COLUMN c int, ADD INDEX i (n)"),
  ];

  const REPAIRS: readonly (readonly [what: string, sql: string, says: string])[] = [
    [
      "another table",
      "ALTER TABLE other ADD COLUMN x int",
      "differ from how they were before: other.",
    ],
    ["another column of the same table", "ALTER TABLE t ADD COLUMN x int", "before: t."],
    ["half of the statement", "ALTER TABLE t ADD COLUMN c int", "before: t."],
  ];

  for (const [what, sql, says] of REPAIRS) {
    test(`${what} is not taken for the runner's own work`, async () => {
      await using database = await slice();
      await killedIn(database, files, "ALTER", "before");
      await database.ask(sql);
      const ended = await migrated(database, files);
      expect(ended).toMatchObject({
        kind: "needs-person",
        file: "2.sql",
        statement: 1,
      });
      expect(textOf(ended)).toContain(says);
      expect(await record(database)).toEqual(["1.sql/0", "1.sql/1", "1.sql/2", "2.sql/1*"]);
    });
  }

  test("the whole of the statement, done by hand, is taken for done", async () => {
    await using database = await slice();
    await killedIn(database, files, "ALTER", "before");
    await database.ask("ALTER TABLE t ADD COLUMN c int, ADD INDEX i (n)");
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await columns(database, "t")).toEqual(["id", "n", "c"]);
  });

  test("one of two tables that were to be dropped is not the statement", async () => {
    await using database = await slice();
    const dropping = [...files, file("3.sql", "DROP TABLE t, other")];
    await killedIn(database, dropping, "DROP", "before");
    await database.ask("DROP TABLE other");
    expect(await migrated(database, dropping)).toMatchObject({
      kind: "needs-person",
      file: "3.sql",
    });
  });

  test("a person's change after the run began is not held against a statement that did not happen", async () => {
    await using database = await slice(T);
    const later = [
      file("1.sql", "CREATE TABLE other (id int NOT NULL)", "ALTER TABLE t ADD COLUMN c int"),
    ];
    let isChanged = false;
    const connect = through(database.connect, async (sql, ask) => {
      const answer = await ask();
      if (sql.startsWith("CREATE TABLE other")) {
        await database.ask("ALTER TABLE t ADD COLUMN x int");
        isChanged = true;
      }
      return answer;
    });
    await killedIn({ ...database, connect }, later, "ALTER", "before");
    expect(isChanged).toBe(true);
    expect(await migrated(database, later)).toEqual({ kind: "up-to-date" });
    expect(await columns(database, "t")).toEqual(["id", "n", "x", "c"]);
  });
});

describe("a file that sets the time zone", () => {
  for (const way of WAYS) {
    test(`settles like any other when the runner dies ${way} the statement`, async () => {
      await using database = await slice(
        "CREATE TABLE seen (at timestamp NOT NULL DEFAULT '2026-01-02 03:04:05')",
      );
      const files = [
        file("1.sql", "SET time_zone = '+05:00'", "ALTER TABLE seen ADD COLUMN c int NULL"),
        file(
          "2.sql",
          "ALTER TABLE seen ADD COLUMN d timestamp NOT NULL DEFAULT '2026-01-02 03:04:05'",
        ),
      ];
      await killedIn(database, files, "ALTER TABLE seen ADD COLUMN c", way);
      expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
      expect(await columns(database, "seen")).toEqual(["at", "c", "d"]);
    });
  }

  for (const isCutOff of [false, true]) {
    test(`runs every statement in that zone, ${isCutOff ? "after a death as well" : "whatever the runner reads between two"}`, async () => {
      await using database = await slice();
      const files = [
        file(
          "1.sql",
          "SET time_zone = '+05:00'",
          "CREATE TABLE seen (id int NOT NULL, at timestamp NOT NULL)",
          "ALTER TABLE seen ADD COLUMN c int NULL",
          "INSERT INTO seen (id, at) VALUES (1, '2026-01-02 08:00:00')",
        ),
      ];
      if (isCutOff) await killedIn(database, files, "INSERT INTO seen", "before");
      expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
      const [row] = await database.ask("SELECT UNIX_TIMESTAMP(at) AS at FROM seen");
      expect(Number(row?.["at"])).toBe(Date.UTC(2026, 0, 2, 3) / 1000);
    });
  }
});

describe("a file from before the check", () => {
  test("is not run again on the word of equal definitions", async () => {
    await using database = await slice(T, "INSERT INTO t VALUES (1, 2)");
    const files = [file("1.sql", "ALTER TABLE t RENAME COLUMN id TO n, RENAME COLUMN n TO id")];
    expect(
      await killed(database, files, "before", (sql) => sql.startsWith("ALTER"), {
        unchecked: ["1.sql"],
      }),
    ).toBe(true);
    expect(await migrated(database, files, { unchecked: ["1.sql"] })).toMatchObject({
      kind: "needs-person",
    });
  });

  const OLD: readonly (readonly [what: string, statements: readonly string[], says: string])[] = [
    [
      "a locked block",
      ["LOCK TABLES t WRITE", "UPDATE t SET n = n + 1", "UNLOCK TABLES"],
      "locked block",
    ],
    ["a statement of another kind", ["TRUNCATE t"], "cannot be told whether"],
  ];
  for (const [what, statements, says] of OLD) {
    test(`with ${what} asks a person, and goes on by the line it gives`, async () => {
      await using database = await slice(T, "INSERT INTO t VALUES (1, 1)");
      const files = [file("1.sql", ...statements), file("2.sql", "UPDATE t SET n = n + 10")];
      const last = statements.at(-1) ?? "";
      await killedIn(database, files, last, "after");
      const ended = await migrated(database, files);
      expect(ended).toMatchObject({ kind: "needs-person", file: "1.sql", statement: 1 });
      const text = ended.kind === "needs-person" ? ended.text : "";
      expect(text).toContain(says);
      const happened = sqlIn(text).find((line) => line.startsWith("UPDATE")) ?? "";
      await database.ask(happened);
      expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
      const rows = await database.ask("SELECT n FROM t");
      expect(rows.map(({ n }) => n)).toEqual(what === "a locked block" ? [12] : []);
    });
  }

  test("does not go on behind a variable that is gone, and is closed by the line for a whole file", async () => {
    await using database = await slice(T, "INSERT INTO t VALUES (1, 1)");
    const files = [file("1.sql", "SET @by = 5", "UPDATE t SET n = n + @by", "DELETE FROM t")];
    await killedIn(database, files, "DELETE FROM t", "before");
    const ended = await migrated(database, files);
    expect(ended).toMatchObject({ kind: "needs-person", file: "1.sql", statement: 3 });
    const text = ended.kind === "needs-person" ? ended.text : "";
    for (const line of sqlIn(text)) await database.ask(line);
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await database.ask("SELECT n FROM t")).toEqual([{ n: 6 }]);
  });

  const IDS = [
    "CREATE TABLE p (id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (id))",
    "CREATE TABLE c (p int NOT NULL)",
    "INSERT INTO p VALUES (6)",
  ];
  const LINKED = [
    file("1.sql", "INSERT INTO p VALUES (NULL)", "INSERT INTO c VALUES (LAST_INSERT_ID())"),
  ];

  test("links a row by its id where nobody cut it off, and asks for that id where somebody did", async () => {
    await using uncut = await slice(...IDS);
    expect(await migrated(uncut, LINKED)).toEqual({ kind: "up-to-date" });
    expect(await uncut.ask("SELECT p FROM c")).toEqual([{ p: 7 }]);

    await using database = await slice(...IDS);
    await killedIn(database, LINKED, "INSERT INTO c", "before");
    await database.ask("DELETE FROM migration_statement WHERE file = '1.sql' AND number = 2");
    const ended = await migrated(database, LINKED);
    expect(ended).toMatchObject({ kind: "needs-person", file: "1.sql", statement: 2 });
    expect(textOf(ended)).toContain("in the place of LAST_INSERT_ID()");
    expect(await database.ask("SELECT p FROM c")).toEqual([]);
    for (const line of sqlIn(textOf(ended))) await database.ask(line);
    expect(await migrated(database, LINKED)).toEqual({ kind: "up-to-date" });
  });

  test("never runs a statement that reads the count of the one before it", async () => {
    await using database = await slice(T, "INSERT INTO t VALUES (1, 1), (2, 2)");
    const files = [
      file("1.sql", "UPDATE t SET n = n + 1", "INSERT INTO t VALUES (3, ROW_COUNT())"),
    ];
    const ended = await migrated(database, files);
    expect(ended).toMatchObject({ kind: "needs-person", file: "1.sql", statement: 2 });
    expect(textOf(ended)).toContain("the runner's own statements always stand between");
    expect(await database.ask("SELECT n FROM t ORDER BY id")).toEqual([{ n: 2 }, { n: 3 }]);
    for (const line of sqlIn(textOf(ended))) await database.ask(line);
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
  });

  test("does not go on behind a variable that a locked block set", async () => {
    await using database = await slice(T, "INSERT INTO t VALUES (1, 1)");
    const files = [
      file(
        "1.sql",
        "LOCK TABLES t WRITE",
        "SET @by = 5",
        "UNLOCK TABLES",
        "UPDATE t SET n = n + 1",
      ),
    ];
    await killedIn(database, files, "UPDATE t", "before");
    expect(await migrated(database, files)).toMatchObject({ kind: "needs-person", statement: 4 });
  });

  test("goes on behind a trigger, which leaves nothing in the session", async () => {
    await using database = await slice(T);
    const files = [
      file(
        "1.sql",
        "CREATE TRIGGER one BEFORE INSERT ON t FOR EACH ROW SET NEW.n = 7",
        "INSERT INTO t VALUES (1, 1)",
      ),
    ];
    await killedIn(database, files, "INSERT INTO t ", "before");
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await database.ask("SELECT n FROM t")).toEqual([{ n: 7 }]);
  });
});

test("a statement that changed after the runner died in it is a question for a person", async () => {
  await using database = await slice(T);
  await killedIn(database, [file("1.sql", "ALTER TABLE t ADD COLUMN c int")], "ALTER", "before");
  const files = [file("1.sql", "ALTER TABLE t ADD COLUMN d int")];
  const ended = await migrated(database, files);
  expect(ended).toMatchObject({ kind: "needs-person", statement: 1 });
  expect(await tables(database)).toEqual(["t"]);
  expect(await columns(database, "t")).toEqual(["id", "n"]);
  expect(textOf(ended)).toContain("No table's definition differs");
  for (const line of sqlIn(textOf(ended))) {
    if (line.startsWith("DELETE")) await database.ask(line);
  }
  expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
  expect(await columns(database, "t")).toEqual(["id", "n", "d"]);
});

test("a statement that left the file after a runner died in it may have happened, and settles once it is back", async () => {
  await using database = await slice(T);
  const files = [file("1.sql", "UPDATE t SET n = 1", "ALTER TABLE t ADD COLUMN c int")];
  await killedIn(database, files, "ALTER", "after");
  const ended = await migrated(database, [file("1.sql", "UPDATE t SET n = 1")]);
  expect(ended).toMatchObject({ kind: "needs-person", file: "1.sql", statement: 2 });
  expect(textOf(ended)).toContain("Nobody knows whether it happened");
  expect(textOf(ended)).not.toContain("has run");
  expect(sqlIn(textOf(ended))[0]).toBe(
    "DELETE FROM `migration_statement` WHERE `file` = '1.sql' AND `number` = 2;",
  );
  expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
  expect(await columns(database, "t")).toEqual(["id", "n", "c"]);
});
