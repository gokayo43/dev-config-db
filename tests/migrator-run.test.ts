import { beforeAll, describe, expect, test } from "bun:test";

import { createConnection } from "mysql2/promise";

import type { Event, Outcome } from "../migrator/outcome.ts";
import { migrationFile } from "../migrator/file.ts";
import { PACE } from "../migrator/pace.ts";
import { repairRefused } from "../migrator/repaired.ts";
import { recordedOf, statusOf } from "../migrator/status.ts";
import type { Status } from "../migrator/status.ts";

import {
  UP_WITHIN,
  serverIsUp,
  PROGRAM,
  columns,
  file,
  killed,
  latch,
  migrated,
  never,
  nothingEarlier,
  quick,
  record,
  slice,
  tables,
  through,
  visitor,
  textOf,
  sqlIn,
} from "./migrator-database.ts";
import type { Slice } from "./migrator-database.ts";
import { DEFAULT, emptyDatabase } from "./servers.ts";

/** What the runner does with a database that somebody else uses, refuses, or takes away. */

beforeAll(serverIsUp, UP_WITHIN);

const T = "CREATE TABLE t (id int NOT NULL, n int NOT NULL, PRIMARY KEY (id))";
const ROW = "INSERT INTO t VALUES (1, 0)";
const ONE_MORE = "UPDATE t SET n = n + 1";

async function numbers({ ask }: Slice): Promise<readonly unknown[]> {
  return (await ask("SELECT n FROM t ORDER BY id")).map(({ n }) => n);
}

describe("a statement MySQL refuses", () => {
  test("leaves no row it had changed, and is repaired in its own file", async () => {
    await using database = await slice(
      T,
      "INSERT INTO t VALUES (1, 1), (2, 2), (3, 2)",
      "CREATE TABLE one (n int NOT NULL, UNIQUE KEY one (n))",
    );
    const from = (last: string): ReturnType<typeof file> => file("1.sql", ONE_MORE, last);
    const ended = await migrated(database, [
      from("INSERT INTO one (n) SELECT n FROM t ORDER BY id"),
    ]);
    expect(ended).toMatchObject({
      kind: "refused",
      file: "1.sql",
      statement: 2,
      error: { errno: 1062 },
    });
    expect(textOf(ended)).toContain("Duplicate entry");
    expect(await database.ask("SELECT n FROM one")).toEqual([]);
    expect(await record(database)).toEqual(["1.sql/1"]);

    const repaired = [from("INSERT INTO one (n) SELECT DISTINCT n FROM t")];
    expect(await migrated(database, repaired)).toEqual({ kind: "up-to-date" });
    expect(await database.ask("SELECT n FROM one ORDER BY n")).toEqual([{ n: 2 }, { n: 3 }]);
    expect(await numbers(database)).toEqual([2, 3, 3]);
  });

  /** Two rows of `t` have one number on the database that refuses statement 3, and none have on the other. */
  describe("in a file that has landed", () => {
    const BEFORE = [ONE_MORE, "CREATE TABLE u (id int NOT NULL, PRIMARY KEY (id))"];
    const landed = [...BEFORE, "ALTER TABLE t ADD UNIQUE KEY one (n)"].join(";\n");
    const FREED = "UPDATE t SET n = -id WHERE id > 1";
    const repaired = [...BEFORE, FREED, "ALTER TABLE t ADD UNIQUE KEY one (n)"].join(";\n");

    test("is repaired from there on with the first line the text gives, and the runner goes on", async () => {
      await using database = await slice(T, "INSERT INTO t VALUES (1, 5), (2, 5)");
      const ended = await migrated(database, [migrationFile("1.sql", landed)]);
      expect(ended).toMatchObject({ kind: "refused", statement: 3, error: { errno: 1062 } });
      const line = textOf(ended)
        .split("\n")
        .find((each) => each.startsWith("--"));
      const now = `${line?.replace("<why>", "two rows have one n")}\n${repaired}`;
      expect(repairRefused("1.sql", landed, now)).toBeNull();
      expect(await migrated(database, [migrationFile("1.sql", now)])).toEqual({
        kind: "up-to-date",
      });
      expect(await numbers(database)).toEqual([6, -2]);
    });

    test("is finished by hand where it had run before another database refused it", async () => {
      await using database = await slice(T, "INSERT INTO t VALUES (1, 5), (2, 6)");
      const more = ";\nUPDATE missing SET n = 1";
      const first = await migrated(database, [migrationFile("1.sql", landed + more)]);
      expect(first).toMatchObject({ kind: "refused", statement: 4 });
      const files = [migrationFile("1.sql", repaired)];
      const ended = await migrated(database, files);
      expect(ended).toMatchObject({ kind: "needs-person", statement: 3 });
      expect(textOf(ended)).toContain("because a database refused a statement in it");
      expect(sqlIn(textOf(ended))).toHaveLength(1);
      for (const sql of [FREED, ...sqlIn(textOf(ended))]) await database.ask(sql);
      expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
      expect(await numbers(database)).toEqual([6, -2]);
    });

    /** What a person here does for each repair, so that this database is what the file makes now. */
    for (const [what, now, byHand] of [
      ["has another text", repaired, FREED],
      ["is gone", BEFORE.join(";\n"), "ALTER TABLE t DROP KEY one"],
    ] as const) {
      test(`is finished by hand where a runner died after the statement, which ${what} since`, async () => {
        await using database = await slice(T, "INSERT INTO t VALUES (1, 5), (2, 6)");
        const was = [migrationFile("1.sql", landed)];
        expect(await killed(database, was, "after", (sql) => sql.startsWith("ALTER"))).toBe(true);
        expect(
          repairRefused("1.sql", landed, `-- changed from statement 3: two rows\n${now}`),
        ).toBeNull();
        const files = [migrationFile("1.sql", now)];
        const ended = await migrated(database, files);
        expect(ended).toMatchObject({ kind: "needs-person", statement: 3 });
        expect(textOf(ended)).toContain("because a database refused a statement in it");
        const done = sqlIn(textOf(ended)).filter((sql) => !sql.startsWith("DELETE"));
        for (const sql of [byHand, ...done]) await database.ask(sql);
        expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
        expect(await numbers(database)).toEqual(what === "is gone" ? [6, 7] : [6, -2]);
      });
    }
  });

  test("of a structure leaves the tables and the record as they were", async () => {
    await using database = await slice(T);
    const ended = await migrated(database, [
      file("1.sql", "ALTER TABLE t ADD COLUMN c int, ADD INDEX i (missing)"),
    ]);
    expect(ended).toMatchObject({ kind: "refused", error: { errno: 1072 } });
    expect(await columns(database, "t")).toEqual(["id", "n"]);
    expect(await record(database)).toEqual([]);
  });

  for (const more of [[], [T]]) {
    test(`at the top of a file${more.length === 0 ? " of SET lines alone" : ""} is refused like any other`, async () => {
      await using database = await slice();
      const told: Event[] = [];
      const files = [file("1.sql", "SET time_zone = 'No/Where'", ...more)];
      const ended = await migrated(database, files, { tell: (event) => told.push(event) });
      expect(ended).toMatchObject({
        kind: "refused",
        file: "1.sql",
        statement: 1,
        error: { errno: 1298 },
      });
      expect(told).toEqual([
        { kind: "running", file: "1.sql", statement: 1, count: more.length + 1 },
      ]);
      expect(await tables(database)).toEqual([]);
    });
  }

  test("after a part of its work is not said to have changed nothing", async () => {
    await using database = await slice(
      T,
      ROW,
      "CREATE PROCEDURE p() BEGIN UPDATE t SET n = n + 1; UPDATE missing SET n = 1; END",
    );
    const ended = await migrated(database, [file("1.sql", "CALL p()")]);
    expect(ended).toMatchObject({ kind: "refused", statement: 1, error: { errno: 1146 } });
    expect(await numbers(database)).toEqual([1]);
    expect(textOf(ended)).not.toContain("changed nothing");
    expect(textOf(ended)).toContain("may have done a part of its work");
  });

  test("in the middle of a locked block needs a person, since the statements before it have run", async () => {
    await using database = await slice(T, ROW);
    const ended = await migrated(database, [
      file("1.sql", "LOCK TABLES t WRITE", ONE_MORE, "UPDATE t SET missing = 1", "UNLOCK TABLES"),
    ]);
    expect(ended).toMatchObject({
      kind: "needs-person",
      statement: 1,
    });
    expect(textOf(ended)).toContain("UPDATE t SET missing = 1");
    expect(textOf(ended)).toContain("\n-- changed from statement 1: <why>\n");
    expect(await numbers(database)).toEqual([1]);
    expect(await record(database)).toEqual(["1.sql/1*"]);
  });
});

describe("the record", () => {
  test("a done file is never looked at again, and one that ran in part keeps what ran", async () => {
    await using database = await slice(T, ROW);
    expect(await migrated(database, [file("1.sql", ONE_MORE)])).toEqual({ kind: "up-to-date" });
    const missing = "UPDATE missing SET n = 1";
    expect(
      await migrated(database, [file("1.sql", "anything"), file("2.sql", ONE_MORE, missing)]),
    ).toMatchObject({ kind: "refused", file: "2.sql", statement: 2 });
    expect(
      await migrated(database, [file("2.sql", "UPDATE t SET n = n + 5", "DELETE FROM t")]),
    ).toMatchObject({ kind: "needs-person", file: "2.sql", statement: 1 });
    expect(await numbers(database)).toEqual([2]);
  });

  test("an older version of a program is up to date on a newer database", async () => {
    await using database = await slice(T, ROW);
    const [older, newer] = [file("1.sql", ONE_MORE), file("2.sql", ONE_MORE)];
    await migrated(database, [older, newer]);
    expect(await migrated(database, [older])).toEqual({ kind: "up-to-date" });
    expect(await numbers(database)).toEqual([2]);
  });

  test("the answer about an earlier way of working is asked for in spite of a row written by hand, and once", async () => {
    await using database = await slice(T, ROW);
    // The record table, made by a run that an unfinished file of the earlier way ended.
    const history = [file("1.sql", T), file("2.sql", ONE_MORE), file("3.sql", ONE_MORE)];
    const ended = await migrated(database, history, {
      earlier: async () => await Promise.resolve({ finished: ["1.sql"], unfinished: ["2.sql"] }),
    });
    expect(ended).toMatchObject({ kind: "needs-person", file: "2.sql", statement: 0 });
    expect(await database.ask("SELECT * FROM migration_statement")).toEqual([]);

    await database.ask(
      "INSERT INTO migration_statement (file, number, hash, attempts, started, finished) VALUES ('2.sql', 0, '', 1, NOW(), NOW())",
    );
    let asked = 0;
    const earlier = async (): ReturnType<typeof nothingEarlier> => {
      asked += 1;
      return await Promise.resolve({ finished: ["1.sql", "2.sql"], unfinished: [] });
    };
    expect(await migrated(database, history, { earlier })).toEqual({ kind: "up-to-date" });
    expect(await migrated(database, history, { earlier })).toEqual({ kind: "up-to-date" });
    expect({ asked, numbers: await numbers(database) }).toEqual({ asked: 1, numbers: [1] });
  });

  test("keeps its rows in a file that opens and undoes transactions of its own", async () => {
    await using database = await slice(T, ROW);
    const files = [
      file("1.sql", "SET autocommit = 0", "DO 1", "START TRANSACTION", "DO 2", "ROLLBACK"),
    ];
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await record(database)).toEqual([
      "1.sql/0",
      ...[1, 2, 3, 4, 5].map((n) => `1.sql/${n}`),
    ]);
  });

  test("says which files a database holds, whoever's they are, without the mark of the taking over", async () => {
    await using database = await slice(T);
    expect(await recordedOf(database, quick())).toEqual({ finished: [], unfinished: [] });
    expect(await tables(database)).toEqual(["t"]);
    const files = [
      file("2.sql", ONE_MORE),
      file("3.sql", ONE_MORE, "UPDATE missing SET n = 1"),
      file("4.sql", ONE_MORE),
    ];
    await migrated(database, files, {
      earlier: async () => await Promise.resolve({ finished: ["1.sql", "2.sql"], unfinished: [] }),
    });
    await using _runner = await visitor(database, `SELECT GET_LOCK('${database.name}', 0)`);
    expect(await recordedOf(database, quick())).toEqual({
      finished: ["1.sql", "2.sql"],
      unfinished: ["3.sql"],
    });
  });

  test("is not begun on names of an earlier way of working that no file has", async () => {
    await using database = await slice(T, ROW);
    const files = [file("0001_x.sql", ONE_MORE), file("0002_y.sql", ONE_MORE)];
    const from = (...finished: readonly string[]) => ({
      earlier: async () => await Promise.resolve({ finished, unfinished: [] }),
    });
    const said = await migrated(database, files, from("0001_x", "0002_y")).catch(String);
    expect(said).toContain("0001_x has finished");
    expect(said).toContain("0001_x.sql");
    const { connect, name } = database;
    const asked = { connect, lockName: name, files, ...from("0001_x", "0002_y") };
    expect(await statusOf(asked, quick()).catch(String)).toContain("0001_x has finished");
    expect(await database.ask("SHOW TABLES")).toHaveLength(1);
    expect(await numbers(database)).toEqual([0]);

    // Another branch's file beside one of these is no mistake.
    expect(await migrated(database, files, from("0000_other", "0001_x.sql"))).toEqual({
      kind: "up-to-date",
    });
    expect(await numbers(database)).toEqual([1]);
  });

  const LEFT: readonly (readonly [what: string, set: string, next: string, errno: number])[] = [
    ["a variable", "SET @left = 5", "INSERT INTO t VALUES (2, @left)", 1048],
    ["a setting", "SET foreign_key_checks = 0", "INSERT INTO child VALUES (9)", 1452],
    [
      "a variable set in a locked block",
      "LOCK TABLES child WRITE; SET @left = 5; UNLOCK TABLES",
      "INSERT INTO t VALUES (2, @left)",
      1048,
    ],
    [
      "the id of a row",
      "INSERT INTO ids VALUES (NULL)",
      "INSERT INTO t VALUES (2, NULLIF(LAST_INSERT_ID(), 0))",
      1048,
    ],
  ];
  for (const [what, set, next, errno] of LEFT) {
    test(`${what} that a file leaves in the session does not reach the next one`, async () => {
      await using database = await slice(
        T,
        "CREATE TABLE child (t int NOT NULL, CONSTRAINT f FOREIGN KEY (t) REFERENCES t (id))",
        "CREATE TABLE ids (id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (id))",
      );
      const files = [file("1.sql", set, "DELETE FROM child"), file("2.sql", next)];
      expect(await migrated(database, files)).toMatchObject({
        kind: "refused",
        file: "2.sql",
        error: { errno },
      });
    });
  }
});

describe("a busy table", () => {
  const BUSY: readonly (readonly [what: string, holding: string, statement: string])[] = [
    // MySQL copies the table beside the reader, and gives the copy up when it cannot put it in place.
    ["a structure statement", "SELECT * FROM t", "ALTER TABLE t MODIFY n bigint NOT NULL"],
    ["a data statement", "SELECT * FROM t FOR UPDATE", "UPDATE t SET n = n + 10"],
  ];
  for (const [what, holding, statement] of BUSY) {
    test(`ends ${what} as busy, with who holds it, and the next run goes on there`, async () => {
      await using database = await slice(T, ROW);
      const files = [file("1.sql", ONE_MORE, statement)];
      const told: Event[] = [];
      let holder = 0;
      {
        await using reader = await visitor(database, "START TRANSACTION");
        holder = reader.id;
        // Taken when the first statement is done, so the run meets it at the second.
        let held = false;
        const connect = through(database.connectAsAdmin, async (sql, ask) => {
          const answer = await ask();
          if (sql === ONE_MORE) held = true;
          else if (held && sql === "COMMIT") {
            held = false;
            await reader.ask(holding);
          }
          return answer;
        });
        const pace = { ...quick(), patience: 50_000 };
        const ended = await migrated(database, files, {
          connect,
          pace,
          tell: (event) => told.push(event),
        });
        expect(ended).toMatchObject({
          kind: "busy",
          file: "1.sql",
          statement: 2,
          tables: ["t"],
          holders: [{ table: "t", connection: holder, user: PROGRAM }],
        });
        const holders = ended.kind === "busy" ? ended.holders : null;
        const running = { kind: "running", file: "1.sql", statement: 2, count: 2 } as const;
        const waiting = { kind: "waiting", for: "a busy table", tables: ["t"], holders } as const;
        expect(told.slice(1)).toEqual([running, waiting, running, waiting, running]);
        expect(await record(database)).toEqual(["1.sql/1"]);
      }
      expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
      expect(await numbers(database)).toEqual([what === "a data statement" ? 11 : 1]);
    }, 60_000);
  }

  const CHILD =
    "CREATE TABLE child (id int NOT NULL, t int NOT NULL, PRIMARY KEY (id), CONSTRAINT f FOREIGN KEY (t) REFERENCES t (id))";
  const ADDS = "ALTER TABLE t ADD COLUMN c int";
  const READS = ["START TRANSACTION", "SELECT * FROM t"];
  const HELD: readonly (readonly [
    who: string,
    holding: readonly string[],
    beside: string,
    statement: string,
  ])[] = [
    ["reads it", READS, "SELECT * FROM child", ADDS],
    ["locked it by name", ["LOCK TABLES t READ"], "SELECT * FROM child", ADDS],
    ["has it open outside a transaction", ["HANDLER t OPEN"], "SELECT * FROM child", ADDS],
    [
      "reads it where the statement names only its child",
      READS,
      "SELECT * FROM migration_statement",
      "ALTER TABLE child DROP FOREIGN KEY f",
    ],
  ];
  for (const [who, holding, beside, statement] of HELD) {
    // Kills an answer with everyone who has a table open that a foreign key ties to the statement's.
    test(`names the session that ${who}, and none that came after the statement`, async () => {
      await using database = await slice(T, CHILD);
      const ran = file("0.sql", "ALTER TABLE child ADD COLUMN c int");
      expect(await migrated(database, [ran])).toEqual({ kind: "up-to-date" });
      await using holder = await visitor(database, ...holding);
      await using _beside = await visitor(database, "START TRANSACTION", beside);
      // Its transaction is older than the statement, and only its question about the table is not.
      await using later = await visitor(database, "START TRANSACTION", "SELECT 1");
      const connect = through(database.connectAsAdmin, async (sql, ask) => {
        if (!sql.includes("metadata_locks")) return await ask();
        await later.ask("SELECT * FROM t");
        const answer = await ask();
        await later.ask("COMMIT");
        return answer;
      });
      const ended = await migrated(database, [ran, file("1.sql", statement)], {
        connect,
        pace: { ...quick(), patience: 1 },
      });
      expect(ended).toMatchObject({
        kind: "busy",
        tables: ["t"],
        holders: [{ table: "t", connection: holder.id, user: PROGRAM }],
      });
    }, 60_000);
  }

  const FLUSHED = [
    ["t", "FLUSH TABLES t WITH READ LOCK"],
    ["every table", "FLUSH TABLES WITH READ LOCK"],
  ] as const;
  for (const [table, lock] of FLUSHED) {
    // Kills an answer that looks for the transactions on a table alone, and says that nobody holds it.
    test(`names the session that holds ${table} since ${lock}`, async () => {
      await using database = await slice(T);
      const ran = file("0.sql", ONE_MORE);
      expect(await migrated(database, [ran])).toEqual({ kind: "up-to-date" });
      const { connectAsAdmin: connect } = database;
      await using holder = await visitor({ ...database, connect }, lock);
      const files = [ran, file("1.sql", ADDS)];
      const pace = { ...quick(), patience: 1 };
      const ended = await migrated(database, files, { connect, pace });
      const holders = [{ table, connection: holder.id }];
      expect(ended).toMatchObject({ kind: "busy", tables: [table], holders });
    }, 60_000);
  }

  test("is named without its holders where the user may not read who they are", async () => {
    await using database = await slice(T);
    await using _reader = await visitor(database, "START TRANSACTION", "SELECT * FROM t");
    const files = [file("1.sql", "ALTER TABLE t ADD COLUMN c int")];
    const told: Event[] = [];
    const ended = await migrated(database, files, {
      pace: { ...quick(), patience: 1 },
      tell: (event) => told.push(event),
    });
    expect(ended).toMatchObject({ kind: "busy", tables: ["t"], holders: null });
    expect(told).toContainEqual({
      kind: "waiting",
      for: "a busy table",
      tables: ["t"],
      holders: null,
    });
    expect(textOf(ended)).toContain("may not read which sessions");
  });

  test("that is let go during a pause is no reason to stop, and the pause is not silent", async () => {
    await using database = await slice(T, ROW);
    await using reader = await visitor(database, "START TRANSACTION", "SELECT * FROM t");
    let questions = 0;
    const connect = through(database.connect, async (sql, ask) => {
      if (sql === "SELECT 1") questions += 1;
      return await ask();
    });
    const slept: number[] = [];
    const pace = quick(async (length) => {
      slept.push(length);
      await reader.ask("COMMIT");
    });
    const files = [file("1.sql", "ALTER TABLE t ADD COLUMN c int")];
    expect(await migrated(database, files, { connect, pace })).toEqual({ kind: "up-to-date" });
    expect({ slept, questions }).toEqual({ slept: [10_000, 10_000], questions: 2 });
  }, 60_000);
});

describe("a statement that is not done behind a variable", () => {
  const files = [file("1.sql", "SET @by = 1", "ALTER TABLE t ADD COLUMN c int")];
  const ENDS: readonly (readonly [kind: Outcome["kind"], holding: string])[] = [
    ["busy", "SELECT * FROM t"],
    ["refused", "SET @nothing = 1"],
  ];
  for (const [kind, holding] of ENDS) {
    test(`since it was ${kind}, is said to need the rest of the file by hand`, async () => {
      const wrong = kind === "refused" ? ["ALTER TABLE t ADD COLUMN c varchar(9)"] : [];
      await using database = await slice(T, ...wrong);
      let ended: Outcome | undefined;
      {
        await using _reader = await visitor(database, "START TRANSACTION", holding);
        ended = await migrated(database, files, { pace: { ...quick(), patience: 1 } });
      }
      expect(ended).toMatchObject({ kind, statement: 2 });
      expect(textOf(ended)).not.toContain("it goes on at this statement");
      expect(textOf(ended)).toContain("by hand from statement 2 on");
      expect(await migrated(database, files)).toMatchObject({ kind: "needs-person", statement: 2 });
      for (const line of sqlIn(textOf(ended))) await database.ask(line);
      expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    }, 60_000);
  }
});

describe("a row of the record that somebody else holds", () => {
  const HOLD = "SELECT * FROM migration_statement FOR UPDATE";

  test("is waited for before a run can go on", async () => {
    await using database = await slice(T);
    const files = [file("1.sql", "ALTER TABLE t ADD COLUMN c int")];
    await killed(database, files, "after", (sql) => sql.startsWith("ALTER"));
    await using person = await visitor(database, "START TRANSACTION", HOLD);
    const told: Event[] = [];
    const ended = await migrated(database, files, {
      pace: quick(async () => {
        await person.ask("ROLLBACK");
      }),
      tell: (event) => told.push(event),
    });
    expect(ended).toEqual({ kind: "up-to-date" });
    expect(told).toContainEqual({ kind: "waiting", for: "the database" });
  }, 60_000);

  test("does not make a statement that has happened look as if it had not", async () => {
    await using database = await slice(T);
    const files = [file("1.sql", "ALTER TABLE t ADD COLUMN c int")];
    let ended: Outcome | undefined;
    {
      await using person = await visitor(database, "START TRANSACTION");
      const connect = through(database.connect, async (sql, ask) => {
        const answer = await ask();
        if (sql.startsWith("ALTER")) await person.ask(HOLD);
        return answer;
      });
      ended = await migrated(database, files, { connect, pace: { ...quick(), patience: 1 } });
    }
    expect(ended).toMatchObject({
      kind: "busy",
      statement: 1,
      tables: ["migration_statement"],
    });
    expect(textOf(ended)).toContain("this has happened");
    expect(await record(database)).toEqual(["1.sql/1*"]);
    for (const line of sqlIn(textOf(ended))) await database.ask(line);
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await columns(database, "t")).toEqual(["id", "n", "c"]);
  }, 60_000);
});

describe("one runner at a time", () => {
  test("each unit runs once when two wait for the same lock", async () => {
    await using database = await slice(T, ROW);
    await using gate = await visitor(database, `SELECT GET_LOCK('${database.name}', 0)`);
    const files = [file("1.sql", ONE_MORE, "ALTER TABLE t ADD COLUMN c int", ONE_MORE)];
    const runs = [latch(), latch()].map((waits) => ({
      waits,
      ended: migrated(database, files, { tell: ({ kind }) => kind === "waiting" && waits.open() }),
    }));
    await Promise.all(runs.map(async ({ waits }) => await waits.opened));
    await gate.ask("DO RELEASE_ALL_LOCKS()");
    expect(await Promise.all(runs.map(async ({ ended }) => await ended))).toEqual([
      { kind: "up-to-date" },
      { kind: "up-to-date" },
    ]);
    expect(await numbers(database)).toEqual([2]);
  });

  test("a statement of a dead runner that MySQL still works on is waited for", async () => {
    await using database = await slice(T, ROW);
    await using reader = await visitor(database, "START TRANSACTION", "SELECT * FROM t");
    const files = [file("1.sql", "ALTER TABLE t ADD COLUMN c int NOT NULL DEFAULT 1")];
    const patient = { ...quick(), waitSeconds: 60 };
    const death = latch();
    const connect = through(database.connect, async (sql, ask, connection) => {
      if (!sql.startsWith("ALTER")) return await ask();
      void ask().catch(() => undefined);
      // The statement waits for the reader's table once MySQL says so.
      let waiting: readonly unknown[] = [];
      while (waiting.length === 0) {
        waiting = await database.ask(
          `SELECT id FROM information_schema.processlist WHERE id = ${connection.threadId}
           AND state = 'Waiting for table metadata lock' AND SLEEP(0.01) = 0`,
        );
      }
      connection.destroy();
      death.open();
      return await never();
    });
    await Promise.race([death.opened, migrated(database, files, { connect, pace: patient })]);

    const second = latch();
    const next = migrated(database, files, {
      pace: patient,
      tell: ({ kind }) => kind === "waiting" && second.open(),
    });
    await second.opened;
    await reader.ask("COMMIT");
    expect(await next).toEqual({ kind: "up-to-date" });
    expect(await columns(database, "t")).toEqual(["id", "n", "c"]);
  }, 60_000);

  test("a runner that has gone silent loses the lock", async () => {
    await using database = await slice(T, ROW);
    const files = [file("1.sql", ONE_MORE)];
    const silent = latch();
    const connect = through(database.connect, async (sql, ask) => {
      if (sql !== ONE_MORE) return await ask();
      silent.open();
      return await never();
    });
    const pace = { ...quick(), idleSeconds: 1 };
    await Promise.race([silent.opened, migrated(database, files, { connect, pace })]);
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await numbers(database)).toEqual([1]);
  }, 60_000);
});

describe("a connection that is lost", () => {
  test("is made again, and the run goes on where it was", async () => {
    await using database = await slice(T, ROW);
    let left = 1;
    const connect = through(database.connect, async (sql, ask, connection) => {
      if (sql.startsWith("ALTER") && left > 0) {
        left -= 1;
        await database.ask(`KILL ${connection.threadId}`);
      }
      return await ask();
    });
    const files = [file("1.sql", ONE_MORE, "ALTER TABLE t ADD COLUMN c int", ONE_MORE)];
    expect(await migrated(database, files, { connect })).toEqual({ kind: "up-to-date" });
    expect(await numbers(database)).toEqual([2]);
  });

  test("every time at the same statement stops the run after three", async () => {
    await using database = await slice(T, ROW);
    let deaths = 0;
    const connect = through(database.connect, async (sql, ask, connection) => {
      if (sql.startsWith("ALTER")) {
        deaths += 1;
        await database.ask(`KILL ${connection.threadId}`);
      }
      return await ask();
    });
    const files = [file("1.sql", ONE_MORE, "ALTER TABLE t ADD COLUMN c int")];
    const ended = await migrated(database, files, { connect });
    expect(ended).toMatchObject({ kind: "needs-person", statement: 2 });
    expect(textOf(ended)).toContain("lost 3 times");
    expect(deaths).toBe(3);
    expect(await numbers(database)).toEqual([1]);
  });

  test("a server that does not answer is waited for, and then its error is thrown", async () => {
    await using database = await slice();
    const events: Event[] = [];
    const slept: number[] = [];
    const nowhere = async (): ReturnType<Slice["connect"]> =>
      await createConnection({ host: "127.0.0.1", port: 1 });
    const running = migrated({ ...database, connect: nowhere }, [], {
      pace: quick((length) => {
        slept.push(length / 1000);
      }),
      tell: (event) => events.push(event),
    });
    expect(await running.catch(String)).toContain("ECONNREFUSED");
    expect(slept).toEqual([20, 40, 80, 160, 300, 300]);
    expect(events[0]).toEqual({ kind: "waiting", for: "the database" });
  });

  test("a server that refuses the login is not asked twice", async () => {
    await using database = await slice();
    const real = await database.connect();
    const { host = "", port = 0 } = real.config;
    await real.end();
    let tries = 0;
    const connect = async (): ReturnType<Slice["connect"]> => {
      tries += 1;
      return await createConnection({ host, port, user: "root", password: "wrong" });
    };
    expect(await migrated(database, [], { connect }).catch(String)).toContain("Access denied");
    expect(tries).toBe(1);
  });
});

describe("the signal", () => {
  test("ends a run between two units, and the next run goes on there", async () => {
    await using database = await slice(T, ROW);
    const stop = new AbortController();
    const files = [file("1.sql", ONE_MORE, ONE_MORE)];
    const tell = (event: Event): void => {
      if (event.kind === "running") stop.abort();
    };
    expect(await migrated(database, files, { signal: stop.signal, tell })).toEqual({
      kind: "stopped",
    });
    expect(await numbers(database)).toEqual([1]);
    expect(await migrated(database, files)).toEqual({ kind: "up-to-date" });
    expect(await numbers(database)).toEqual([2]);
  });

  test("ends the wait for another runner, for a table and for the server", async () => {
    await using database = await slice(T, ROW);
    await using other = await visitor(
      database,
      `SELECT GET_LOCK('${database.name}', 0)`,
      "START TRANSACTION",
      "SELECT * FROM t",
    );
    const files = [file("1.sql", "ALTER TABLE t ADD COLUMN c int")];
    for (const waitsFor of ["another runner", "a busy table"]) {
      const stop = new AbortController();
      const tell = (event: Event): void => {
        if (event.kind === "waiting" && event.for === waitsFor) stop.abort();
      };
      expect(await migrated(database, files, { signal: stop.signal, tell })).toEqual({
        kind: "stopped",
      });
      await other.ask("DO RELEASE_ALL_LOCKS()");
    }
    expect(await record(database)).toEqual([]);

    const stop = new AbortController();
    const connect = async (): ReturnType<Slice["connect"]> =>
      await createConnection({ host: "127.0.0.1", port: 1 });
    const tell = (): void => stop.abort();
    expect(await migrated(database, files, { connect, signal: stop.signal, tell })).toEqual({
      kind: "stopped",
    });
  }, 60_000);

  test("sleeps no longer than its signal in the pace the product runs at", async () => {
    const stop = new AbortController();
    const sleeping = PACE.sleep(3_600_000, stop.signal);
    stop.abort();
    expect(await sleeping).toBeUndefined();
  });
});

describe("where the database stands", () => {
  const files = [file("1.sql", T), file("2.sql", "ALTER TABLE t ADD COLUMN c int")];
  const asked = async (
    { connect, name }: Slice,
    finished: readonly string[] = [],
  ): Promise<Status> =>
    await statusOf(
      {
        connect,
        lockName: name,
        files,
        earlier: async () => await Promise.resolve({ finished, unfinished: [] }),
      },
      quick(),
    );

  test("behind, cut off, running and up to date, and asking changes nothing", async () => {
    await using database = await slice();
    expect(await asked(database, ["1.sql"])).toEqual({
      kind: "behind",
      files: ["2.sql"],
      isEarlierToBeTakenOver: true,
    });
    expect(await database.ask("SHOW TABLES")).toEqual([]);

    await killed(database, files, "after", (sql) => sql.startsWith("ALTER"));
    // The dead runner's session ends when MySQL notices, which giving up the lock shows.
    await database.ask(`SELECT GET_LOCK('${database.name}', 60)`);
    await database.ask("DO RELEASE_ALL_LOCKS()");
    expect(await asked(database)).toEqual({ kind: "cut-off", file: "2.sql", statement: 1 });
    {
      await using _runner = await visitor(database, `SELECT GET_LOCK('${database.name}', 0)`);
      expect(await asked(database)).toEqual({
        kind: "running",
        at: { file: "2.sql", statement: 1 },
      });
    }
    await migrated(database, files);
    expect(await asked(database)).toEqual({ kind: "up-to-date" });
    expect(await tables(database)).toEqual(["t"]);
  });

  /** `between` happens once, right after the first question that holds `after`. */
  async function askedAround(
    database: Slice,
    between: () => Promise<unknown>,
    after = "IS_USED_LOCK",
  ): Promise<Status> {
    let hasHappened = false;
    const connect = through(database.connect, async (sql, ask) => {
      const answer = await ask();
      if (!hasHappened && sql.includes(after)) {
        hasHappened = true;
        await between();
      }
      return answer;
    });
    return await asked({ ...database, connect });
  }

  test("a runner that begins or ends while the record is read is not called cut off", async () => {
    await using database = await slice();
    const lock = `SELECT GET_LOCK('${database.name}', 60)`;
    await killed(database, files, "after", (sql) => sql.startsWith("ALTER"));
    await database.ask(lock);
    await database.ask("DO RELEASE_ALL_LOCKS()");

    expect(await askedAround(database, async () => await database.ask(lock))).toEqual({
      kind: "running",
      at: { file: "2.sql", statement: 1 },
    });
    const finish = async (): Promise<void> => {
      await database.ask("DO RELEASE_ALL_LOCKS()");
      await migrated(database, files);
    };
    expect(await askedAround(database, finish)).toEqual({ kind: "up-to-date" });
  });

  test("a runner that finishes the unit between the reading and the second look is not called cut off", async () => {
    await using database = await slice();
    await killed(database, files, "after", (sql) => sql.startsWith("ALTER"));
    await database.ask(`SELECT GET_LOCK('${database.name}', 60)`);
    await database.ask("DO RELEASE_ALL_LOCKS()");
    const finish = async (): Promise<void> => {
      await migrated(database, files);
    };
    expect(await askedAround(database, finish, "FROM `migration_statement`")).toEqual({
      kind: "up-to-date",
    });
  });
});

describe("what the runner does not work on", () => {
  test("another product, and a table of another engine, before anything runs", async () => {
    await using database = await slice(T, "CREATE TABLE old (id int) ENGINE=MyISAM");
    const files = [file("1.sql", ONE_MORE)];
    expect(await migrated(database, files).catch(String)).toContain("old (MyISAM)");
    expect(await tables(database)).toEqual(["old", "t"]);
    expect(await database.ask("SHOW TABLES LIKE 'migration_statement'")).toEqual([]);

    const url = await emptyDatabase(DEFAULT);
    const connect = async (): ReturnType<Slice["connect"]> =>
      await createConnection({ uri: url, enableKeepAlive: true, keepAliveInitialDelay: 1000 });
    expect(await migrated(database, files, { connect }).catch(String)).toContain("MariaDB");
  }, 300_000);

  test("a MySQL older than the tests run on, and none that is newer", async () => {
    await using database = await slice();
    const ended = async (version: string): Promise<string> => {
      const connect = through(database.connect, async (sql, ask) => {
        const answer = await ask();
        const [rows] = answer;
        if (sql.includes("VERSION()") && Array.isArray(rows)) Object.assign(rows[0], { version });
        return answer;
      });
      return JSON.stringify(await migrated(database, [], { connect }).catch(String));
    };
    for (const version of ["5.7.44", "8.0.9", "8.0.31-log"]) {
      expect(await ended(version)).toContain(`says it is ${version}`);
    }
    for (const version of ["8.0.33", "8.4.0-log", "10.0.1"]) {
      expect(await ended(version)).toBe(JSON.stringify({ kind: "up-to-date" }));
    }
  });

  test("a connection that would not notice a server that vanished", async () => {
    await using database = await slice();
    for (const keepAliveInitialDelay of [0, 999, 30_001]) {
      const connect = async (): ReturnType<Slice["connect"]> => {
        const connection = await database.connect();
        Object.assign(connection.config, { keepAliveInitialDelay });
        return connection;
      };
      expect(await migrated(database, [], { connect }).catch(String)).toContain(
        "keepAliveInitialDelay",
      );
    }
  });

  test("two files with one name", async () => {
    await using database = await slice();
    const twice = [file("1.sql", "DO 1"), file("1.sql", "DO 2")];
    expect(await migrated(database, twice).catch(String)).toContain(
      "two files have the name 1.sql",
    );
  });
});
