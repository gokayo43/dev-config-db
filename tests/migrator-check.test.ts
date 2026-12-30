import { beforeAll, describe, expect, test } from "bun:test";

import { checkOf } from "../migrator/check.ts";
import type { AfterEach, CheckReport } from "../migrator/check.ts";
import type { MigrationFile } from "../migrator/file.ts";

import { UP_WITHIN, serverIsUp, file, quick, slice, through } from "./migrator-database.ts";
import type { Connect } from "./migrator-database.ts";

/** What `check` says about files on an empty database, statement by statement. */

beforeAll(serverIsUp, UP_WITHIN);

async function checked(
  files: readonly MigrationFile[],
  unchecked: readonly string[] = [],
  afterEach?: AfterEach,
): Promise<CheckReport> {
  await using database = await slice();
  return await checkOf(
    {
      connect: database.connect,
      files,
      unchecked,
      ...(afterEach === undefined ? {} : { afterEach }),
    },
    quick(),
  );
}

const MADE = [
  "CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))",
  "CREATE TABLE a (id int NOT NULL, n int NOT NULL, m int NOT NULL, PRIMARY KEY (id), KEY i (n))",
  "CREATE TABLE b LIKE a",
];
const LAST = MADE.length + 1;

const REFUSED: readonly (readonly [what: string, statement: string, says: string])[] = [
  // Nothing in a definition shows these, and doing them twice does harm.
  [
    "two columns that swap names of one definition",
    "ALTER TABLE a RENAME COLUMN n TO m, RENAME COLUMN m TO n",
    "cannot tell",
  ],
  ["two equal tables that swap", "RENAME TABLE a TO x, b TO a, x TO b", "as it was"],
  ["TRUNCATE", "TRUNCATE TABLE a", "cannot tell afterwards"],
  ["a counter that is set", "ALTER TABLE a AUTO_INCREMENT = 100", "as it was"],
  ["a rebuild that changes nothing", "ALTER TABLE a ENGINE = InnoDB", "as it was"],
  ["a column that stays as it is", "ALTER TABLE a MODIFY n int NOT NULL", "as it was"],

  ["a clause that is not about a named thing", "ALTER TABLE a COMMENT = 'x'", "by name"],
  // MySQL makes no foreign key of it.
  ["a REFERENCES beside a column", "ALTER TABLE a ADD COLUMN c int REFERENCES p (id)", "by name"],
  ["IF NOT EXISTS", "CREATE TABLE IF NOT EXISTS c (id int)", "IF NOT EXISTS hide"],
  ["IF EXISTS", "DROP TABLE IF EXISTS a", "IF EXISTS"],
  ["another engine", "CREATE TABLE c (id int) ENGINE = MEMORY", "table c has the engine MEMORY"],
  ["a change of the engine", "ALTER TABLE a ENGINE = MyISAM", "table a has the engine MyISAM"],
  ["an index without a name", "ALTER TABLE a ADD INDEX (m)", "index or unique key without a name"],
  ["a unique column", "ALTER TABLE a ADD COLUMN c int UNIQUE", "index or unique key without"],
  [
    "a foreign key without a name",
    "ALTER TABLE a ADD FOREIGN KEY (n) REFERENCES p (id)",
    "foreign key without a name",
  ],
  ["a CHECK without a name", "CREATE TABLE c (n int CHECK (n > 0))", "CHECK without a name"],
  [
    "a locked block",
    "LOCK TABLES a WRITE; UPDATE a SET n = 1; UNLOCK TABLES",
    "between LOCK TABLES and UNLOCK TABLES",
  ],
  ["a trigger", "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET NEW.n = 1", "Write it as"],
  ["a variable", "UPDATE a SET n = @@session.pseudo_thread_id", "variables of the session"],
  ["a setting of another kind", "SET sql_mode = ''", "Only time_zone and foreign_key_checks"],
  ["the server's own time zone", "SET time_zone = DEFAULT", "from the server"],
  ["the machine's own time zone", "SET time_zone = 'SYSTEM'", "from the server"],
];

describe("check refuses", () => {
  for (const [what, statement, says] of REFUSED) {
    test(what, async () => {
      const { refusals } = await checked([file("1.sql", ...MADE, statement)]);
      expect(refusals).toMatchObject([{ file: "1.sql", statement: LAST, line: LAST }]);
      expect(refusals[0]?.text).toContain(says);
    });
  }

  test("a table of another engine once, and goes on in a new session", async () => {
    const { refusals } = await checked(
      [
        file("1.sql", "CREATE TABLE c (id int) ENGINE = MyISAM"),
        // It leaves something behind, so the next file starts on a new connection.
        file("2.sql", "SET @a = 1"),
        file("3.sql", "CREATE TABLE d (id int)"),
      ],
      ["2.sql"],
    );
    expect(refusals.map(({ file: name, statement }) => [name, statement])).toEqual([["1.sql", 1]]);
  });

  test("a table of another engine that a file from before it made, at the next structure change", async () => {
    const { refusals } = await checked(
      [
        file("1.sql", "CREATE TABLE c (id int) ENGINE = MyISAM"),
        file(
          "2.sql",
          "INSERT INTO c VALUES (1)",
          "CREATE TABLE d (id int NOT NULL, PRIMARY KEY (id))",
        ),
      ],
      ["1.sql"],
    );
    expect(refusals).toMatchObject([{ file: "2.sql", statement: 2 }]);
    expect(refusals[0]?.text).toContain("table c has the engine MyISAM");
  });

  test("a demand that MySQL cannot meet, whatever it can do without it", async () => {
    const { refusals } = await checked([
      file("1.sql", ...MADE, "ALTER TABLE a ADD INDEX j (m), ALGORITHM=INSTANT"),
    ]);
    expect(refusals).toMatchObject([{ statement: LAST }]);
    expect(refusals[0]?.text).toContain("ALGORITHM=INSTANT is not supported");
  });

  test("a partition that is emptied", async () => {
    const parts = "PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10))";
    const { refusals } = await checked([
      file(
        "1.sql",
        `CREATE TABLE c (id int NOT NULL) ${parts}`,
        "ALTER TABLE c TRUNCATE PARTITION p0",
      ),
    ]);
    expect(refusals).toMatchObject([{ statement: 2 }]);
  });

  test("a database in front of a table, in any statement", async () => {
    await using database = await slice();
    const { name } = database;
    const files = [
      file(
        "1.sql",
        `CREATE TABLE ${name}.a (id int, n int)`,
        `INSERT INTO ${name}.a VALUES (1, 2)`,
        `UPDATE a JOIN ${name}.a AS o ON o.id = a.id SET a.n = 3`,
        `DELETE FROM ${name}.a WHERE id IN (SELECT 5)`,
        "UPDATE a SET a.n = EXTRACT(YEAR FROM '2026-01-02') WHERE a.id = 1",
        "INSERT INTO a (id, n) SELECT o.id, o.n FROM a AS o ON DUPLICATE KEY UPDATE a.n = 1",
        `UPDATE LOW_PRIORITY ${name}.a SET n = 1`,
        // The database's name again, and this time it is an alias.
        `UPDATE a AS ${name} SET ${name}.n = 4`,
      ),
    ];
    const report = await checkOf({ connect: database.connect, files, unchecked: [] }, quick());
    expect(report.refusals.map(({ statement }) => statement)).toEqual([1, 2, 3, 4, 7]);
  });

  test("a statement MySQL refuses, and ends there", async () => {
    const { refusals } = await checked([
      file("1.sql", "ALTER TABLE missing ADD COLUMN c int"),
      file("2.sql", "SET sql_mode = ''", "ALTER TABLE missing ADD COLUMN c int"),
    ]);
    // What a text alone shows is said of every file.
    expect(refusals.map(({ file: name }) => name)).toEqual(["1.sql", "2.sql"]);
    expect(refusals[0]?.text).toContain("doesn't exist");
  });

  test("a SET line at the top of a file that MySQL refuses", async () => {
    const { refusals } = await checked([
      file("1.sql", "SET time_zone = 'No/Where'", "CREATE TABLE a (id int)"),
    ]);
    expect(refusals).toMatchObject([{ file: "1.sql", statement: 1, line: 1 }]);
    expect(refusals[0]?.text).toContain("Unknown or incorrect time zone");
  });

  test("what the program's own question refuses, asked after every statement of a new file", async () => {
    const asked: string[] = [];
    const { refusals } = await checked(
      [
        file("1.sql", "CREATE TABLE a (id int)"),
        file("2.sql", "CREATE TABLE b (id int)", "SET foreign_key_checks = 0"),
        file("3.sql", "SET foreign_key_checks = 0"),
      ],
      ["1.sql"],
      async (connection, { file: name, statement }) => {
        asked.push(`${name}/${statement}`);
        const [rows] = await connection.query("SHOW TABLES LIKE 'b'");
        return Array.isArray(rows) && rows.length === 1 && name === "2.sql" && statement === 1
          ? "no b here"
          : null;
      },
    );
    expect(asked).toEqual(["2.sql/1", "2.sql/2", "3.sql/1"]);
    expect(refusals).toEqual([{ file: "2.sql", statement: 1, line: 1, text: "no b here" }]);
  });
});

test("check refuses nothing in a file from before it, and knows the tables that file made", async () => {
  const old = file(
    "1.sql",
    "CREATE TABLE IF NOT EXISTS a (id int UNIQUE, at timestamp NULL)",
    "SET @a = 1",
    "LOCK TABLES a WRITE",
    "INSERT INTO a (id) VALUES (@a)",
    "UNLOCK TABLES",
    "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET NEW.at = NULL",
  );
  const files = [old, file("2.sql", "ALTER TABLE a ADD COLUMN c int")];
  expect(await checked(files, ["1.sql"])).toEqual({ refusals: [], copies: [] });
});

/** Statements in which something only looks like what `check` refuses. */
const ACCEPTED: readonly string[] = [
  "UPDATE a SET a.n = REPLACE(a.n, 'x', 'y'), a.m = 2",
  "INSERT INTO b (id, n, m) SELECT o.id, REPLACE(o.n, 'x', 'y'), o.m FROM a AS o",
  "INSERT INTO a (id, n, m) SELECT COUNT(*), 1, 1 FROM information_schema.tables",
  "ALTER TABLE a ADD COLUMN engine varchar(20) NULL",
  "INSERT INTO b (id, n, m) SELECT REPLACE(a.id, ' ', ''), a.n, a.m FROM a",
  "UPDATE a JOIN b ON b.id = a.id SET a.n = REPLACE(a.n, 1, 2), a.m = b.m",
  "UPDATE a SET n = 1 WHERE (id, m) IN (SELECT REPLACE(b.n, 1, 2), b.m FROM b)",
];

describe("check accepts", () => {
  for (const statement of ACCEPTED) {
    test(statement, async () => {
      expect((await checked([file("1.sql", ...MADE, statement)])).refusals).toEqual([]);
    });
  }
});

test("check accepts a statement of every shape the runner can settle", async () => {
  const report = await checked([
    file(
      "1.sql",
      ...MADE,
      "SET time_zone = '+05:00', foreign_key_checks = 0",
      "ALTER TABLE a ADD COLUMN c varchar(9) CHARACTER SET utf8mb4 NOT NULL DEFAULT 'x,(' COMMENT 'a, b', ADD COLUMN d timestamp NOT NULL DEFAULT '2026-01-02 03:04:05' AFTER id",
      "ALTER TABLE a ADD COLUMN (e int NULL, f int NULL)",
      "ALTER TABLE a CHANGE COLUMN e g bigint NULL, DROP COLUMN f, ALTER COLUMN c SET DEFAULT 'y'",
      "ALTER TABLE a ADD CONSTRAINT u UNIQUE (n, m), ADD CONSTRAINT k CHECK (n > 0), ADD CONSTRAINT f FOREIGN KEY (m) REFERENCES p (id) ON DELETE CASCADE",
      "ALTER TABLE a RENAME INDEX i TO j, ALTER INDEX u INVISIBLE",
      "ALTER TABLE a ALTER CHECK k NOT ENFORCED",
      "ALTER TABLE a ALTER CONSTRAINT k ENFORCED",
      "CREATE INDEX covering ON a (m, n)",
      "ALTER TABLE p RENAME COLUMN id TO nr",
      "RENAME TABLE p TO q",
      "ALTER TABLE a DROP PRIMARY KEY, ADD PRIMARY KEY (id, n)",
      "ALTER TABLE a DROP COLUMN n, DROP CONSTRAINT k, DROP INDEX u, DROP PRIMARY KEY",
      "ALTER TABLE a DROP FOREIGN KEY f",
      "DROP INDEX covering ON a",
      "ALTER TABLE a RENAME TO z",
      "DROP TABLE z, b",
      "CREATE TABLE a (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, q int NULL, KEY q (q), CONSTRAINT aq FOREIGN KEY (q) REFERENCES q (nr))",
      "INSERT INTO q VALUES (1)",
      "INSERT INTO a (q) SELECT nr FROM q",
      "UPDATE a JOIN q ON q.nr = a.q SET a.q = NULL",
      // MySQL makes an index of the same name, which stays.
      "CREATE TABLE r (id int NOT NULL, q int NULL, CONSTRAINT rq FOREIGN KEY (q) REFERENCES q (nr))",
      "ALTER TABLE r DROP CONSTRAINT rq",
      "DROP TABLE r",
      "DROP TABLE a, q",
      "CREATE TABLE a (n int NOT NULL CONSTRAINT k CHECK (n > 0), CONSTRAINT l CHECK (n < 9))",
      "ALTER TABLE a DROP CHECK k",
    ),
  ]);
  expect(report.refusals).toEqual([]);
});

test("check names the statements that keep writes waiting, and no other", async () => {
  const { refusals, copies } = await checked([
    file(
      "1.sql",
      ...MADE,
      "ALTER TABLE a MODIFY n bigint NOT NULL",
      "ALTER TABLE a ADD COLUMN c int NULL",
      "CREATE INDEX c ON a (c)",
      "CREATE FULLTEXT INDEX nothing ON a (id)",
    ),
  ]);
  expect(copies.map(({ statement }) => statement)).toEqual([LAST]);
  expect(refusals).toMatchObject([{ statement: LAST + 3 }]);
});

test("check goes by what a statement itself demands of how MySQL does it", async () => {
  const { refusals, copies } = await checked([
    file(
      "1.sql",
      ...MADE,
      "CREATE INDEX c ON a (n) ALGORITHM=INPLACE LOCK=NONE",
      "CREATE INDEX d ON a (m) LOCK NONE",
      "CREATE INDEX e ON a (n, m) ALGORITHM = INPLACE",
      "CREATE INDEX f ON a (m, n) ALGORITHM=COPY",
      "ALTER TABLE a ADD COLUMN g int NULL, LOCK=SHARED",
      "ALTER TABLE a ADD COLUMN h int NULL, ALGORITHM=INSTANT",
    ),
  ]);
  expect(refusals).toEqual([]);
  expect(copies.map(({ statement }) => statement)).toEqual([LAST + 3, LAST + 4]);
});

const HELD: readonly (readonly [what: string, statement: string])[] = [
  ["the table a", "CREATE TABLE a (id int)"],
  ["the view v", "CREATE VIEW v AS SELECT 1"],
  ["the procedure p", "CREATE PROCEDURE p() SELECT 1"],
  ["the table migration_statement", "CREATE TABLE migration_statement (id int)"],
];

describe("check asks for an empty database", () => {
  for (const [what, statement] of HELD) {
    test(`and not one with ${what}`, async () => {
      await using database = await slice(statement);
      const options = { connect: database.connect, files: [], unchecked: [] };
      expect(await checkOf(options, quick()).catch(String)).toContain(`has ${what}`);
    });
  }
});

/**
 * A statement whose reader misses a table it changes: what the runner sends as
 * `ALTER TABLE a ADD COLUMN c` changes `b` as well. A cut-off in that stretch
 * would compare every table and need a person, which only a reading of `b`
 * shows, at whichever comes first of three.
 */
const MISSED = [
  "CREATE TABLE a (id int NOT NULL, PRIMARY KEY (id))",
  "CREATE TABLE b (id int NOT NULL, PRIMARY KEY (id))",
  "ALTER TABLE a ADD COLUMN c int NULL",
  "ALTER TABLE a ADD COLUMN d int NULL",
];

const missing = (connect: Connect): Connect =>
  through(connect, async (sql, ask, connection) => {
    const answer = await ask();
    if (sql.startsWith(MISSED[2] ?? "")) {
      await connection.query({ sql: "ALTER TABLE b ADD COLUMN z int NULL" });
    }
    return answer;
  });

async function missed(
  files: readonly MigrationFile[],
  unchecked: readonly string[] = [],
): Promise<CheckReport> {
  await using database = await slice();
  return await checkOf({ connect: missing(database.connect), files, unchecked }, quick());
}

const unnamed = (seen: number): string =>
  `From this statement up to statement ${seen} of 1.sql, where it was seen, the table b changed, and no statement names it.`;

describe("check refuses a table that changed though no statement named it", () => {
  test("where a later statement touches it, once", async () => {
    const { refusals } = await missed([
      file(
        "1.sql",
        ...MISSED,
        "ALTER TABLE b ADD COLUMN e int NULL",
        "ALTER TABLE b ADD COLUMN f int NULL",
      ),
    ]);
    expect(refusals).toMatchObject([{ file: "1.sql", statement: 3 }]);
    expect(refusals[0]?.text).toStartWith(unnamed(5));
  });

  test("at the end", async () => {
    const { refusals } = await missed([file("1.sql", ...MISSED, "INSERT INTO a (id) VALUES (1)")]);
    expect(refusals).toMatchObject([{ file: "1.sql", statement: 3 }]);
    expect(refusals[0]?.text).toStartWith(unnamed(5));
  });

  test("before a file from before check, which may change any table", async () => {
    const { refusals } = await missed(
      [file("1.sql", ...MISSED), file("2.sql", "CREATE TABLE u (id int)")],
      ["2.sql"],
    );
    expect(refusals).toMatchObject([{ file: "1.sql", statement: 3 }]);
    expect(refusals[0]?.text).toStartWith(unnamed(4));
  });
});

describe("check refuses a file that changes the runner's record", () => {
  const ALTERED = "ALTER TABLE migration_statement ADD COLUMN zz int NULL";

  test("after a file from before check", async () => {
    const { refusals } = await checked(
      [file("0.sql", "CREATE TABLE a (id int NOT NULL, PRIMARY KEY (id))"), file("1.sql", ALTERED)],
      ["0.sql"],
    );
    expect(refusals).toMatchObject([{ file: "1.sql", statement: 1 }]);
    expect(refusals[0]?.text).toContain("the runner's own record");
  });

  test("in a file of its own, at that statement alone", async () => {
    const { refusals } = await checked([
      file("1.sql", "CREATE TABLE a (id int NOT NULL, PRIMARY KEY (id))", ALTERED),
    ]);
    expect(refusals).toMatchObject([{ file: "1.sql", statement: 2 }]);
    expect(refusals[0]?.text).toContain("the runner's own record");
  });
});

test("check refuses a change nobody named that it saw before a lost connection", async () => {
  await using database = await slice();
  let cs = 0;
  let isAfterMiss = false;
  let isKilled = false;
  const connect = through(missing(database.connect), async (sql, ask, connection) => {
    if (sql.startsWith(MISSED[2] ?? "")) isAfterMiss = true;
    // The runner's own reading asks for c first, and the check's own second.
    if (isAfterMiss && sql === "SHOW CREATE TABLE `c`" && (cs += 1) === 2) {
      isKilled = true;
      await database.ask(`KILL ${connection.threadId}`);
    }
    return await ask();
  });
  const files = [
    file(
      "1.sql",
      "CREATE TABLE a (id int NOT NULL, PRIMARY KEY (id))",
      "CREATE TABLE c (id int NOT NULL, PRIMARY KEY (id))",
      "CREATE TABLE b (id int NOT NULL, PRIMARY KEY (id))",
      MISSED[2] ?? "",
      "ALTER TABLE b ADD CONSTRAINT f FOREIGN KEY (id) REFERENCES c (id)",
    ),
  ];
  const { refusals } = await checkOf({ connect, files, unchecked: [] }, quick());
  expect({ isKilled, refusals }).toMatchObject({
    isKilled: true,
    refusals: [{ file: "1.sql", statement: 4 }],
  });
  expect(refusals[0]?.text).toStartWith(unnamed(5));
});

test("check takes a statement it settled after a lost connection for what it did", async () => {
  await using database = await slice();
  let deaths = 1;
  const connect = through(database.connect, async (sql, ask, connection) => {
    const answer = await ask();
    if (sql.startsWith(MISSED[2] ?? "") && deaths > 0) {
      deaths -= 1;
      await database.ask(`KILL ${connection.threadId}`);
    }
    return answer;
  });
  const files = [file("1.sql", ...MISSED)];
  const report = await checkOf({ connect, files, unchecked: [] }, quick());
  expect({ deaths, report }).toEqual({ deaths: 0, report: { refusals: [], copies: [] } });
});

/** Tables tied to one table that every other references, and many statements. */
const CHILDREN = 12;
const ALTERS_EACH = 4;

test("check reads again what each statement touches, and every table only at the edges", async () => {
  const statements = ["CREATE TABLE hub (id int NOT NULL, PRIMARY KEY (id))"];
  // The tables each statement touches: those it names, and those a foreign key ties to them.
  const touched = [1];
  for (let child = 1; child <= CHILDREN; child += 1) {
    statements.push(
      `CREATE TABLE c${child} (id int NOT NULL, h int NULL, PRIMARY KEY (id), CONSTRAINT f${child} FOREIGN KEY (h) REFERENCES hub (id))`,
    );
    touched.push(1 + child);
  }
  for (let round = 1; round <= ALTERS_EACH; round += 1) {
    for (let child = 1; child <= CHILDREN; child += 1) {
      statements.push(`ALTER TABLE c${child} ADD COLUMN x${round} int NULL`);
      touched.push(2);
    }
  }
  statements.push("ALTER TABLE hub ADD COLUMN y int NULL");
  touched.push(1 + CHILDREN);

  await using database = await slice();
  let reads = 0;
  const connect = through(database.connect, async (sql, ask) => {
    if (sql.startsWith("SHOW CREATE TABLE")) reads += 1;
    return await ask();
  });
  const report = await checkOf(
    { connect, files: [file("1.sql", ...statements)], unchecked: [] },
    quick(),
  );
  expect(report.refusals).toEqual([]);

  const all = touched.reduce((sum, count) => sum + count, 0);
  const tables = 1 + CHILDREN;
  // The check: twice what a statement touches, and every table at the end. The
  // runner: what the statement before touched, and what this one does.
  expect(reads).toBeLessThanOrEqual(2 * all + tables + 2 * all);
});
