import { describe, expect, test } from "bun:test";

import { tableOf } from "../migrator/definition.ts";
import type { Table } from "../migrator/definition.ts";
import { lostFor, owes } from "../migrator/owed.ts";
import type { Lost, Row } from "../migrator/owed.ts";
import { PACE, Patience } from "../migrator/pace.ts";
import { beforeOf, settle, touchedBy } from "../migrator/settle.ts";
import type { Verdict } from "../migrator/settle.ts";

import { file, quick } from "./migrator-database.ts";

/**
 * The two rules of the migrator, handed their facts. What MySQL prints and does
 * is `migrator-check.test.ts`'s and `migrator-kill.test.ts`'s to show.
 */

/** A table as `SHOW CREATE TABLE` prints it. */
function table(name: string, ...lines: readonly string[]): readonly [string, Table] {
  const body = lines.map((line) => `  ${line}`).join(",\n");
  return [
    name,
    tableOf(`CREATE TABLE \`${name}\` (\n${body}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`),
  ];
}

const ID = "`id` int NOT NULL";
const N = "`n` int DEFAULT NULL";
const KEY = "PRIMARY KEY (`id`)";
const PARENT = table("p", ID, KEY);
const CHILD = table(
  "c",
  ID,
  "`p` int DEFAULT NULL",
  KEY,
  "KEY `fk` (`p`)",
  "CONSTRAINT `fk` FOREIGN KEY (`p`) REFERENCES `p` (`id`)",
);

type Tables = readonly (readonly [string, Table])[];

function verdictOn(statement: string, was: Tables, is: Tables): Verdict {
  const [unit] = file("one.sql", statement).units;
  if (unit?.kind !== "structure") throw new Error("no structure");
  const before = new Map(was);
  return settle({
    unit,
    hash: unit.hash,
    isUnchecked: false,
    before: beforeOf(before, touchedBy(unit.structure, before)),
    now: new Map(is),
  });
}

const A = table("a", ID, N, KEY);

const VERDICTS: readonly (readonly [
  why: string,
  verdict: Verdict,
  statement: string,
  was: Tables,
  is: Tables,
])[] = [
  ["nothing differs", "did not happen", "ALTER TABLE a ADD b int", [A], [A]],
  [
    "the column is there",
    "happened",
    "ALTER TABLE a ADD COLUMN b int AFTER id",
    [A],
    [table("a", ID, "`b` int DEFAULT NULL", N, KEY)],
  ],
  [
    "the column is there, and another one that nobody named",
    "cannot tell",
    "ALTER TABLE a ADD COLUMN b int",
    [A],
    [table("a", ID, N, "`b` int DEFAULT NULL", "`x` int DEFAULT NULL", KEY)],
  ],
  [
    "one of two clauses is there",
    "cannot tell",
    "ALTER TABLE a ADD COLUMN b int, ADD INDEX i (n)",
    [A],
    [table("a", ID, N, "`b` int DEFAULT NULL", KEY)],
  ],
  [
    "a table that was not named differs too",
    "cannot tell",
    "ALTER TABLE a ADD COLUMN b int",
    [A, PARENT],
    [table("a", ID, N, "`b` int DEFAULT NULL", KEY), table("p", ID, N, KEY)],
  ],
  [
    "the changed column has another line",
    "happened",
    "ALTER TABLE a MODIFY n bigint",
    [A],
    [table("a", ID, "`n` bigint DEFAULT NULL", KEY)],
  ],
  [
    "a line was changed beside the one that was named",
    "cannot tell",
    "ALTER TABLE a DROP COLUMN n",
    [A],
    [table("a", "`id` bigint NOT NULL", KEY)],
  ],
  [
    "the lines nobody named stand in another order",
    "cannot tell",
    "ALTER TABLE a ADD COLUMN b int",
    [A],
    [table("a", N, ID, "`b` int DEFAULT NULL", KEY)],
  ],
  [
    "an index loses the column that was dropped",
    "happened",
    "ALTER TABLE a DROP COLUMN `N`",
    [table("a", ID, N, "KEY `i` (`id`,`n`)")],
    [table("a", ID, "KEY `i` (`id`)")],
  ],
  [
    "another primary key in the place of the first",
    "happened",
    "ALTER TABLE a DROP PRIMARY KEY, ADD PRIMARY KEY (id, n)",
    [A],
    [table("a", ID, "`n` int NOT NULL", "PRIMARY KEY (`id`,`n`)")],
  ],
  [
    "a renamed column, and the child's foreign key follows",
    "happened",
    "ALTER TABLE p RENAME COLUMN id TO nr",
    [PARENT, CHILD],
    [
      table("p", "`nr` int NOT NULL", "PRIMARY KEY (`nr`)"),
      table(
        "c",
        ID,
        "`p` int DEFAULT NULL",
        KEY,
        "KEY `fk` (`p`)",
        "CONSTRAINT `fk` FOREIGN KEY (`p`) REFERENCES `p` (`nr`)",
      ),
    ],
  ],
  [
    "two columns that would swap their names",
    "cannot tell",
    "ALTER TABLE a RENAME COLUMN id TO n, RENAME COLUMN n TO id",
    [A],
    [table("a", "`n` int NOT NULL", "`id` int DEFAULT NULL", "PRIMARY KEY (`n`)")],
  ],
  [
    "a dropped foreign key leaves the index of its name",
    "happened",
    "ALTER TABLE c DROP CONSTRAINT fk",
    [PARENT, CHILD],
    [PARENT, table("c", ID, "`p` int DEFAULT NULL", KEY, "KEY `fk` (`p`)")],
  ],
  [
    "the index of a foreign key's name is gone, and the foreign key is not",
    "cannot tell",
    "ALTER TABLE c DROP CONSTRAINT fk",
    [PARENT, CHILD],
    [
      PARENT,
      table(
        "c",
        ID,
        "`p` int DEFAULT NULL",
        KEY,
        "CONSTRAINT `fk` FOREIGN KEY (`p`) REFERENCES `p` (`id`)",
      ),
    ],
  ],
  ["the new table is there", "happened", "CREATE TABLE a (id int)", [], [A]],
  [
    "the new table is there, and the one it points at has changed",
    "cannot tell",
    "CREATE TABLE a (id int, CONSTRAINT f FOREIGN KEY (id) REFERENCES p (id))",
    [PARENT],
    [A, table("p", ID, N, KEY)],
  ],
  ["every dropped table is gone", "happened", "DROP TABLE a, p", [A, PARENT], []],
  ["one of two dropped tables is gone", "cannot tell", "DROP TABLE a, p", [A, PARENT], [PARENT]],
  [
    "two tables that change places through a third name",
    "happened",
    "RENAME TABLE a TO x, p TO a, x TO p",
    [A, PARENT],
    [table("a", ID, KEY), table("p", ID, N, KEY)],
  ],
  [
    "a renamed table whose lines did not come along",
    "cannot tell",
    "RENAME TABLE a TO b",
    [A],
    [table("b", ID, KEY)],
  ],
  [
    "a constraint MySQL named after the table",
    "happened",
    "ALTER TABLE a RENAME TO b",
    [table("a", ID, "CONSTRAINT `a_chk_1` CHECK ((`id` > 0))")],
    [table("b", ID, "CONSTRAINT `b_chk_1` CHECK ((`id` > 0))")],
  ],
  [
    "a clause nobody here knows",
    "cannot tell",
    "ALTER TABLE a ADD b int, COMMENT = 'x'",
    [A],
    [table("a", ID, N, "`b` int DEFAULT NULL", KEY)],
  ],
];

describe("what became of a structure statement that was cut off", () => {
  for (const [why, verdict, statement, was, is] of VERDICTS) {
    test(`${why}: ${verdict}`, () => {
      expect(verdictOn(statement, was, is)).toBe(verdict);
    });
  }

  test("nothing is taken for certain in an unchecked file, a block or another text", () => {
    const [unit, block] = file(
      "one.sql",
      "ALTER TABLE a ADD b int",
      "LOCK TABLES a WRITE",
      "UNLOCK TABLES",
    ).units;
    if (unit === undefined || block === undefined) throw new Error("no units");
    const now = new Map([A]);
    const before = beforeOf(now, new Set(["a"]));
    const facts = { unit, hash: unit.hash, isUnchecked: false, before, now };
    expect([
      settle(facts),
      settle({ ...facts, isUnchecked: true }),
      settle({ ...facts, hash: "another" }),
      settle({ ...facts, unit: block, hash: block.hash }),
    ]).toEqual(["did not happen", "cannot tell", "cannot tell", "cannot tell"]);
  });

  test("a counter that moved is no difference, and the word in a comment stays", () => {
    const text = "CREATE TABLE `a` (\n  `id` int COMMENT ' AUTO_INCREMENT=3 '\n) ENGINE=InnoDB";
    const moved = tableOf(`${text} AUTO_INCREMENT=7 DEFAULT CHARSET=utf8mb4`);
    expect(moved.text).toBe(`${text} DEFAULT CHARSET=utf8mb4`);
    expect(moved.hash).toBe(tableOf(`${text} DEFAULT CHARSET=utf8mb4`).hash);
  });
});

describe("what a file still owes", () => {
  const owing = file("one.sql", "SET time_zone = '+00:00'", "UPDATE a SET n = 1", "DELETE FROM a");
  const row = (number: number, overrides: Partial<Row> = {}): Row => ({
    file: "one.sql",
    number,
    hash: owing.units[number - 1]?.hash ?? "",
    attempts: 1,
    isFinished: true,
    ...overrides,
  });

  test("the first unit without a finished row, and never a session line", () => {
    expect(owes(owing, [])).toMatchObject({ is: "unit", unit: { number: 2 }, cutOff: null });
    expect(owes(owing, [row(2)])).toMatchObject({ is: "unit", unit: { number: 3 } });
    expect(owes(owing, [row(2), row(3, { isFinished: false })])).toMatchObject({
      is: "unit",
      unit: { number: 3 },
      cutOff: { number: 3 },
    });
    expect(owes(owing, [row(2), row(3)])).toEqual({ is: "closing" });
  });

  test("a file that is done owes nothing, whatever its text says now", () => {
    expect(owes(owing, [row(2, { hash: "another" }), row(0)])).toEqual({ is: "done" });
  });

  test("a statement that has run must still be there as it was, and one that has not may change", () => {
    expect(owes(owing, [row(2, { hash: "another" })])).toEqual({ is: "changed", number: 2 });
    expect(owes(owing, [row(4)])).toEqual({ is: "changed", number: 4 });
    expect(owes(owing, [row(2, { hash: "another", isFinished: false })])).toMatchObject({
      is: "unit",
    });
  });

  test("a statement a runner died in is missing where the file has no unit of its own there", () => {
    const died = (number: number): Row => row(number, { isFinished: false });
    expect(owes(owing, [row(2), row(3), died(4)])).toEqual({ is: "missing", number: 4 });
    expect(owes(owing, [died(1)])).toEqual({ is: "missing", number: 1 });
    const block = file("one.sql", "LOCK TABLES a WRITE", "DELETE FROM a", "UNLOCK TABLES");
    expect(owes(block, [died(2)])).toEqual({ is: "missing", number: 2 });
  });
});

const INSERT = "INSERT INTO a VALUES (1)";
const UPDATE = "UPDATE a SET n = 1";
const LINK = "INSERT INTO b VALUES (LAST_INSERT_ID())";
const COUNT = "INSERT INTO b VALUES (ROW_COUNT())";
const locked = (...inside: readonly string[]): readonly string[] => [
  "LOCK TABLES a WRITE",
  ...inside,
  "UNLOCK TABLES",
];

/** What the last unit of these statements misses in a session that began at statement `from`. */
const LOST: readonly (readonly [
  lost: Lost | null,
  from: number,
  ...statements: readonly string[],
])[] = [
  ["setting", 2, "SET @a = 1", UPDATE],
  [null, 1, "SET @a = 1", UPDATE],
  [null, 2, "DROP TRIGGER t", UPDATE],
  [null, 2, "DROP TABLE a", UPDATE],
  ["setting", 4, ...locked("SET @a = 1"), UPDATE],
  // Alone this line would run again, and a block that is done never does.
  ["setting", 4, ...locked("SET time_zone = '+05:00'"), UPDATE],
  [null, 4, ...locked(UPDATE), UPDATE],
  ["last id", 2, INSERT, LINK],
  ["last id", 2, INSERT, UPDATE, LINK],
  ["last id", 2, INSERT, "UPDATE a SET n = @@session.identity"],
  ["last id", 2, INSERT, ...locked(LINK)],
  [null, 1, INSERT, LINK],
  [null, 2, "SET foreign_key_checks = 0", LINK],
  // With something between the parentheses it sets the id and reads none.
  [null, 2, INSERT, "UPDATE a SET n = LAST_INSERT_ID(n + 1)"],
  ["last count", 1, UPDATE, COUNT],
  ["last count", 1, UPDATE, "SET @found = FOUND_ROWS()"],
  [null, 1, ...locked(UPDATE, COUNT)],
  // Its body runs when it is called.
  [null, 1, "CREATE PROCEDURE p() SELECT ROW_COUNT(), LAST_INSERT_ID()"],
];

describe("what a unit misses of the session it would have run in", () => {
  for (const [lost, from, ...statements] of LOST) {
    test(`${statements.join("; ")}, from ${from} on: ${lost ?? "nothing"}`, () => {
      const cut = file("one.sql", ...statements);
      const unit = cut.units.at(-1);
      if (unit === undefined) throw new Error("no unit");
      expect(lostFor(cut, unit, from)).toBe(lost);
    });
  }
});

test("the runner pauses longer each time, and gives up after a quarter of an hour", async () => {
  const pace = quick();
  const patience = new Patience(pace, PACE.pauses);
  const pauses: number[] = [];
  for (let pause = patience.next(); pause !== undefined; pause = patience.next()) {
    pauses.push(pause / 1000);
    await pace.sleep(pause, new AbortController().signal);
  }
  expect(pauses).toEqual([20, 40, 80, 160, 300, 300]);
});
