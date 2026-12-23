import { describe, expect, test } from "bun:test";

import { check } from "@gokayo43/dev-config/property";
import { array, constantFrom, nat, property, record } from "fast-check";

import { repairRefused } from "../migrator/repaired.ts";

/**
 * Which change to a landed file the migrator can take. The rule reads two texts
 * and no database. `migrator-run.test.ts` has the database that was refused the
 * statement, and `upgrade.test.ts` the gate that asks the rule.
 */

/** Each has one spelling here, so two lists hold the same statements when they are equal. */
const POOL = [
  "SET time_zone = '+00:00'",
  "SET foreign_key_checks = 0",
  "CREATE TABLE a (n int)",
  "INSERT INTO a VALUES (1)",
  "INSERT INTO a VALUES (2)",
  "UPDATE a SET t = 'x; -- y'",
  "ALTER TABLE a ADD COLUMN b int",
] as const;

const statement = constantFrom(...POOL);

type Statements = readonly string[];

const HOWS = ["nothing", "other text", "one more", "one less", "two swapped"] as const;

interface Edit {
  readonly how: (typeof HOWS)[number];
  readonly at: number;
  readonly other: string;
}

/** The statements before the one that was refused, after somebody's edit. */
function edited(before: Statements, { how, at, other }: Edit): Statements {
  const place = before.length === 0 ? 0 : at % before.length;
  switch (how) {
    case "nothing":
      return before;
    case "other text":
      return before.map((each, index) => (index === place ? other : each));
    case "one more":
      return before.toSpliced(place, 0, other);
    case "one less":
      return before.toSpliced(place, 1);
    case "two swapped": {
      const [first, ...rest] = before.slice(place);
      return first === undefined ? before : [...before.slice(0, place), ...rest, first];
    }
  }
}

const isSame = (one: Statements, other: Statements): boolean =>
  one.length === other.length && one.every((each, index) => each === other[index]);

/** Asked of the whole new file, since what stands behind a statement that is gone moves into its place. */
const isKept = (before: Statements, now: Statements): boolean =>
  isSame(before, now.slice(0, before.length));

/** The first line names the statement behind `before`, which is the first of `landed`, and past the end without one. */
const isRepair = (before: Statements, landed: Statements, now: Statements): boolean =>
  isKept(before, now) && landed.length > 0 && landed[0] !== now[before.length];

test("a repair passes exactly where every statement before the one it names is as it landed, and that one is not", () => {
  check(
    property(
      array(statement, { maxLength: 5 }),
      record({ how: constantFrom(...HOWS), at: nat(4), other: statement }),
      array(statement, { maxLength: 3 }),
      array(statement, { maxLength: 4 }),
      (before, edit, landed, repaired) => {
        const now = [...edited(before, edit), ...repaired];
        const said = repairRefused(
          "1.sql",
          [...before, ...landed].join(";\n"),
          [
            `-- changed from statement ${before.length + 1}: rows have no b\n`,
            now.join(";\n"),
          ].join(""),
        );
        expect({ now, passes: said === null }).toEqual({
          now,
          passes: isRepair(before, landed, now),
        });
      },
    ),
    {
      numRuns: 500,
      reach: {
        enters: (before, edit, landed, repaired) => {
          const now = [...edited(before, edit), ...repaired];
          if (isRepair(before, landed, now)) {
            return [now.length > before.length ? "a repair" : "the named statement gone"];
          }
          if (isKept(before, now)) {
            return [landed.length === 0 ? "a number past the end" : "the named statement kept"];
          }
          const changesSession = before.some(
            (each, index) => each.startsWith("SET") && now[index] !== each,
          );
          return [edit.how, ...(changesSession ? ["a changed SET line"] : [])];
        },
        cases: {
          "a repair": [[POOL[2]], { how: "nothing", at: 0, other: POOL[3] }, [POOL[3]], [POOL[4]]],
          "the named statement gone": [
            [POOL[2]],
            { how: "nothing", at: 0, other: POOL[3] },
            [POOL[3]],
            [],
          ],
          "the named statement kept": [
            [POOL[2]],
            { how: "nothing", at: 0, other: POOL[3] },
            [POOL[3]],
            [POOL[3], POOL[4]],
          ],
          "a number past the end": [
            [POOL[2]],
            { how: "nothing", at: 0, other: POOL[3] },
            [],
            [POOL[3]],
          ],
          "a changed SET line": [
            [POOL[0], POOL[2]],
            { how: "other text", at: 0, other: POOL[1] },
            [POOL[3]],
            [POOL[4]],
          ],
          "one more": [
            [POOL[2], POOL[3]],
            { how: "one more", at: 1, other: POOL[4] },
            [POOL[3]],
            [POOL[4]],
          ],
          "one less": [
            [POOL[2], POOL[3]],
            { how: "one less", at: 1, other: POOL[4] },
            [POOL[4]],
            [POOL[4]],
          ],
          "two swapped": [
            [POOL[2], POOL[3]],
            { how: "two swapped", at: 0, other: POOL[4] },
            [POOL[4]],
            [POOL[6]],
          ],
        },
      },
    },
  );
});

const TABLE = "CREATE TABLE a (n int)";
const ROWS = "INSERT INTO a VALUES (1), (1)";
const KEY = "ALTER TABLE a ADD UNIQUE KEY one (n)";
const WAS = `${TABLE};\n${ROWS};\n${KEY};\n`;
const MENDED = `${TABLE};\n${ROWS};\nDELETE FROM a LIMIT 1;\n${KEY};\n`;
const LOCKED = `${TABLE};\nLOCK TABLES a WRITE;\n${ROWS};\nUNLOCK TABLES;\n${KEY};\n`;
const SAYS = "-- changed from statement 3: two rows are the same\n";

/** `says` is every part of the answer that tells a person where to look or what to write; none where it passes. */
const CHANGES: readonly (readonly [
  why: string,
  was: string,
  now: string,
  ...says: readonly string[],
])[] = [
  ["the refused statement in two", WAS, SAYS + MENDED],
  ["the refused statement and the rest gone", WAS, `${SAYS}${TABLE};\n${ROWS};\n`],
  ["the first of all statements", WAS, `-- changed from statement 1: a exists\n${KEY}`],
  ["a byte order mark in front of the line", WAS, `\uFEFF${SAYS}${MENDED}`],
  [
    "the line of a file with the line ends of Windows",
    WAS,
    (SAYS + MENDED).replaceAll("\n", "\r\n"),
  ],
  ["other comments and white space before it", WAS, `${SAYS}/* rows */ ${MENDED}`],
  [
    "a whole locked block",
    LOCKED,
    `-- changed from statement 2: a is a view\n${TABLE};\n${KEY};\n`,
  ],
  ["a second repair, with a line of its own", SAYS + WAS, `${SAYS.trim()}, again\n${MENDED}`],

  [
    "no first line",
    WAS,
    MENDED,
    "statement 3 (line 3) is not as it landed",
    "does not say from which statement on",
    "`-- changed from statement 3: <why>`",
  ],
  ["the line further down", WAS, `-- a\n${SAYS}${MENDED}`, "statement 3 (line 5)", "does not say"],
  ["no reason", WAS, `-- changed from statement 3: \n${MENDED}`, "does not say", "<why>"],
  [
    "the placeholder of the printed line",
    WAS,
    `-- changed from statement 3: <why>\n${MENDED}`,
    "does not say from which statement on it changed and why",
  ],
  ["no number", WAS, `-- changed from statement 0: x\n${MENDED}`, "does not say"],
  [
    "the line of a repair that has landed",
    SAYS + WAS,
    SAYS + MENDED,
    "statement 3 (line 4) is not as it landed",
    "is the one it landed with",
    "`-- changed from statement 3: <why>`",
  ],
  [
    "that same line with other white space behind it",
    SAYS + WAS,
    `${SAYS.trim()} \r\n${MENDED}`,
    "is the one it landed with",
  ],
  ["a comment alone", WAS, `-- the first\n${WAS}`, "No statement of 1.sql changed", "as it landed"],
  ["the line alone", WAS, SAYS + WAS, "No statement of 1.sql changed"],
  [
    "a statement after the last, and no line",
    WAS,
    `${WAS}${ROWS};\n`,
    "statement 4 (line 4) is new",
    "in a new migration",
  ],
  [
    "the last statement gone, and no line",
    WAS,
    `${TABLE};\n${ROWS}`,
    "statement 3 (line 3 as it landed) is gone",
  ],
  [
    "a landed file nobody can read",
    "UPDATE a SET t = 'x",
    SAYS + MENDED,
    "As it landed, 1.sql cannot be read",
    "on line 1",
  ],
  [
    "a repair nobody can read",
    WAS,
    `${SAYS}${TABLE};\nUPDATE a SET t = 'x`,
    "1.sql cannot be read",
    "on line 3",
  ],
  [
    "a statement after the last, and the line of the last",
    WAS,
    `${SAYS}${WAS}${ROWS};\n`,
    "statement 4 (line 5) is new",
    "in a new migration",
  ],
  [
    "a number past the end",
    WAS,
    `-- changed from statement 4: x\n${MENDED}`,
    "changed from statement 4 on, and the first change is that statement 3 (line 4) is not as it landed",
    "`-- changed from statement 3: <why>`",
  ],
  [
    "a number inside a locked block",
    LOCKED,
    `-- changed from statement 3: x\n${LOCKED.replace("(1), (1)", "(1), (2)")}`,
    "the first change is that statement 2 (line 3) is not as it landed",
    "`-- changed from statement 2: <why>`",
  ],
  [
    "a statement before the one it names",
    WAS,
    `${SAYS}${TABLE};\nINSERT INTO a VALUES (1), (2);\n${KEY};\n`,
    "the first change is that statement 2 (line 3) is not as it landed",
    "`-- changed from statement 2: <why>`",
  ],
  [
    "the statement it names as it landed, and a later one gone",
    WAS,
    `-- changed from statement 2: x\n${TABLE};\n${ROWS}`,
    "the first change is that statement 3 (line 3 as it landed) is gone",
    "`-- changed from statement 3: <why>`",
  ],
];

describe("the first line of a changed file", () => {
  for (const [why, was, now, ...says] of CHANGES) {
    test(`${why} ${says.length === 0 ? "passes" : "is refused"}`, () => {
      const said = repairRefused("1.sql", was, now);
      expect(said === null).toBe(says.length === 0);
      for (const part of says) expect(said).toContain(part);
    });
  }
});
