import { describe, expect, test } from "bun:test";

import { migrationFile } from "../migrator/file.ts";
import type { Unit } from "../migrator/file.ts";

/** What a file is cut into, and what each piece is taken for: no database is asked here. */

function only(sql: string): Unit {
  const [unit, ...more] = migrationFile("one.sql", sql).units;
  if (unit === undefined || more.length > 0) throw new Error(`not one unit: ${sql}`);
  return unit;
}

const KINDS: readonly (readonly [kind: Unit["kind"], ...statements: readonly string[]])[] = [
  [
    "data",
    "INSERT INTO a (n) VALUES (1)",
    "replace into a select * from b",
    "UPDATE a SET n = n + 1",
    "DELETE FROM a",
    "WITH c AS (SELECT 1 AS n) UPDATE a JOIN c SET a.n = c.n",
    // Not a variable, since it stands in a text, a name and a comment.
    "INSERT INTO `@a` (t) VALUES ('me@home') -- @x",
    // A column of that name, and no call of the function.
    "UPDATE a SET row_count = 1",
    "INSERT /*+ NO_INDEX_MERGE(a) */ INTO a VALUES (1)",
  ],
  [
    "structure",
    "CREATE TABLE a (id int)",
    "create table if not exists a (id int)",
    "CREATE TABLE a LIKE b",
    "CREATE TABLE a (n int, m int AS (n + 1) STORED)",
    "ALTER TABLE a ADD b int",
    "DROP TABLE a, b",
    "DROP TABLES a, b",
    "RENAME TABLE a TO b",
    "CREATE INDEX i ON a (n)",
    "CREATE UNIQUE INDEX i ON a (n)",
    "CREATE FULLTEXT INDEX i ON a (t)",
    "DROP INDEX i ON a",
  ],
  [
    "session",
    "SET time_zone = '+00:00'",
    "SET SESSION time_zone := DEFAULT",
    "SET @@session.foreign_key_checks = 0",
    "SET @@foreign_key_checks = OFF, time_zone = 'Europe/Amsterdam'",
    "SET FOREIGN_KEY_CHECKS=1",
  ],
  [
    "other",
    "INSERT INTO a (n) VALUES (@n)",
    "INSERT INTO a (b) VALUES (LAST_INSERT_ID())",
    "UPDATE a SET n = @@session.pseudo_thread_id",
    "WITH c AS (SELECT 1) SELECT * FROM c",
    "CREATE TEMPORARY TABLE a (id int)",
    "CREATE TABLE a SELECT * FROM b",
    "CREATE TABLE a (id int) AS SELECT 1 AS id",
    "CREATE TABLE a AS TABLE b",
    "CREATE TABLE a (id int) START TRANSACTION",
    "DROP TEMPORARY TABLE a",
    "TRUNCATE a",
    "CREATE VIEW v AS SELECT 1",
    "/*!40101 SET NAMES utf8 */",
    "ALTER TABLE a /*!80000 ADD b int */",
    "ALTER DATABASE d CHARACTER SET utf8mb4",
    "RENAME USER a TO b",
    "SET sql_mode = ''",
    "SET @time_zone = '+00:00'",
    "SET time_zone = '+00:00', sql_mode = ''",
    "SET GLOBAL time_zone = '+00:00'",
    "SET time_zone = CONCAT('+00', ':00')",
    "SELECT 1",
    "CALL p()",
  ],
];

describe("the kind of a statement", () => {
  for (const [kind, ...statements] of KINDS) {
    for (const statement of statements) {
      test(`${statement} is ${kind}`, () => {
        expect(only(statement).kind).toBe(kind);
      });
    }
  }
});

const LEAVING: readonly (readonly [sql: string, leavesSession: boolean])[] = [
  ["SET @a = 1", true],
  ["CREATE TEMPORARY TABLE a (id int)", true],
  ["CREATE VIEW v AS SELECT 1", false],
  ["CREATE DEFINER = `root`@`%` TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET NEW.n = 1", false],
  ["DROP PROCEDURE p", false],
  ["ALTER EVENT e DISABLE", false],
];

test("only a statement that leaves nothing in the session lets a run go on after it", () => {
  expect(LEAVING.map(([sql]) => [sql, only(sql).leavesSession])).toEqual(
    LEAVING.map(([...row]) => row),
  );
});

describe("reading a file", () => {
  test("quotes and comments keep their semicolons, and comments and white space leave no trace", () => {
    const { units } = migrationFile(
      "one.sql",
      [
        "-- first; and more",
        "INSERT INTO a VALUES ('x;  y', 'it''s \\'; ', \"d\"\"q;\"); # done;",
        "/* a ; b */ UPDATE `a;``b`",
        "   SET n/**/=\t1 ;;",
      ].join("\n"),
    );
    expect(units.map(({ text, line, number }) => [number, line, text])).toEqual([
      [1, 2, "INSERT INTO a VALUES ('x;  y', 'it''s \\'; ', \"d\"\"q;\")"],
      [2, 3, "UPDATE `a;``b` SET n = 1"],
    ]);
  });

  test("a comment never changes a hash, and a word of the statement does", () => {
    const { hash } = only("UPDATE a SET n = 1");
    expect(only("-- why\nUPDATE a /* here */ SET  n = 1;\n").hash).toBe(hash);
    expect(only("UPDATE a SET n = 2").hash).not.toBe(hash);
  });

  test("the mark some editors write in front of a file is no part of its first statement", () => {
    const { kind, text } = only("\uFEFFCREATE TABLE a (id int)");
    expect([kind, text]).toEqual(["structure", "CREATE TABLE a (id int)"]);
    expect(only("UPDATE a SET t = '\uFEFF'").text).toBe("UPDATE a SET t = '\uFEFF'");
  });

  test("two dashes without white space after them are two signs", () => {
    expect(only("UPDATE a SET n = 5--1").text).toBe("UPDATE a SET n = 5--1");
  });

  test("an executable comment stays as it is, a quote in it included", () => {
    expect(only("/*!50003 SET @a = '*/ ;' */").text).toBe("/*!50003 SET @a = '*/ ;' */");
  });

  test("a file with a breakpoint is split there alone, so a body keeps its semicolons", () => {
    const { units } = migrationFile(
      "one.sql",
      [
        "CREATE TABLE a (n int);--> statement-breakpoint",
        "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET NEW.n = 1; SET NEW.n = 2; END;",
        "--> statement-breakpoint",
        "UPDATE a SET n = '--> statement-breakpoint'",
      ].join("\n"),
    );
    expect(units.map(({ kind, text }) => [kind, text])).toEqual([
      ["structure", "CREATE TABLE a (n int)"],
      [
        "other",
        "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET NEW.n = 1; SET NEW.n = 2; END",
      ],
      ["data", "UPDATE a SET n = '--> statement-breakpoint'"],
    ]);
  });

  test("a locked block is one unit with the number of its first statement, and every statement counts", () => {
    const { units, statements } = migrationFile(
      "one.sql",
      "SET time_zone = '+00:00'; LOCK TABLES a WRITE; UPDATE a SET n = 1; UNLOCK TABLES; DELETE FROM a;",
    );
    expect(units.map(({ kind, number }) => [kind, number])).toEqual([
      ["session", 1],
      ["block", 2],
      ["data", 5],
    ]);
    expect(units[1]?.statements).toEqual([
      "LOCK TABLES a WRITE",
      "UPDATE a SET n = 1",
      "UNLOCK TABLES",
    ]);
    expect(statements).toBe(5);
  });
});

const UNREADABLE: readonly (readonly [why: string, sql: string, says: string])[] = [
  ["a quote left open", "UPDATE a\nSET n = 'x", "quote ' on line 2"],
  ["a comment left open", "\n/* x", "comment on line 2"],
  ["a lock left open", "UPDATE a SET n = 1;\nLOCK TABLES a WRITE", "LOCK TABLES on line 2"],
  [
    "two statements between breakpoints",
    "UPDATE a SET n = 1;\n--> statement-breakpoint\nUPDATE a SET n = 2; UPDATE a SET n = 3;",
    "piece that starts on line 3 holds 2 statements",
  ],
  [
    "a body cut at its semicolons",
    "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET NEW.n = 1; END;",
    "between BEGIN and END on line 1",
  ],
];

describe("a file that cannot be read throws, and says where", () => {
  for (const [why, sql, says] of UNREADABLE) {
    test(why, () => {
      expect(() => migrationFile("one.sql", sql)).toThrow(says);
    });
  }

  test("a name the record has no place for", () => {
    expect(() => migrationFile("", "SELECT 1")).toThrow("needs a name");
    expect(() => migrationFile("a".repeat(256), "SELECT 1")).toThrow("needs a name");
  });
});
