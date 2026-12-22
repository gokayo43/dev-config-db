import { sessionValues } from "./file.ts";
import type { Unit } from "./file.ts";
import { cutAt, isMark, keyword, nameIn, tokensOf, withDepth } from "./lexer.ts";
import type { Token } from "./lexer.ts";
import { says, structureOf } from "./structure.ts";
import type { Clause, What } from "./structure.ts";

/** What `check` refuses in a statement by its text alone. Each answer says what is wrong and what to write. */

const QUERIES = new Set(["DELETE", "INSERT", "REPLACE", "SELECT", "UPDATE"]);

const BEFORE_TABLE = new Set([
  "DELETE",
  "FROM",
  "IGNORE",
  "INSERT",
  "INTO",
  "JOIN",
  "REPLACE",
  "UPDATE",
]);

const NAMED: { readonly [Kind in What]: string } = {
  column: "ADD COLUMN `name` …",
  key: "ADD INDEX `name` (…) or ADD CONSTRAINT `name` UNIQUE (…)",
  "foreign key": "ADD CONSTRAINT `name` FOREIGN KEY (…) REFERENCES …",
  check: "ADD CONSTRAINT `name` CHECK (…)",
};

/** Whether the names that start at `at`, one after another with commas between, hold a `database.table`. */
function hasQualified(tokens: readonly Token[]): boolean {
  return cutAt(tokens, ",").some(
    (one) => nameIn(one[0]) !== undefined && isMark(one[1], ".") && nameIn(one[2]) !== undefined,
  );
}

/**
 * The words that end a list of tables. What follows one of them may hold a
 * `table.column`, which looks the same as a `database.table`.
 */
const AFTER_TABLES = new Set([
  "CROSS",
  "FOR",
  "GROUP",
  "HAVING",
  "INNER",
  "JOIN",
  "LEFT",
  "LIMIT",
  "NATURAL",
  "ON",
  "ORDER",
  "RIGHT",
  "SELECT",
  "SET",
  "STRAIGHT_JOIN",
  "UNION",
  "USING",
  "VALUES",
  "WHERE",
  "WINDOW",
]);

/** Whether a statement that changes rows names a table of another database, where a table stands. */
function namesDatabase(tokens: readonly Token[]): boolean {
  const placed = withDepth(tokens);
  return placed.some(({ token, depth }, index) => {
    if (!BEFORE_TABLE.has(keyword(token))) return false;
    // `ON DUPLICATE KEY UPDATE` names columns, and the FROM of a call such as TRIM is no query's.
    if (keyword(token) === "UPDATE" && keyword(placed[index - 1]?.token) === "KEY") return false;
    const opened = placed.findLastIndex(
      (each, at) => at < index && each.depth === depth && isMark(each.token, "("),
    );
    const isInQuery = placed.some(
      (each, at) =>
        at >= Math.max(opened, 0) &&
        at <= index &&
        each.depth === depth &&
        QUERIES.has(keyword(each.token)),
    );
    if (!isInQuery) return false;
    const rest = placed.slice(index + 1);
    const end = rest.findIndex(
      (each) =>
        each.depth < depth || (each.depth === depth && AFTER_TABLES.has(keyword(each.token))),
    );
    return hasQualified((end === -1 ? rest : rest.slice(0, end)).map((each) => each.token));
  });
}

const NO_DATABASE =
  "It names a database in front of a table, and the runner knows only the database of its connection. Leave the database out.";

function refusedClause(clause: Clause): readonly string[] {
  if (clause.does !== "unnamed") return [];
  return [
    `It adds ${clause.what === "foreign key" ? "a foreign key" : clause.what === "check" ? "a CHECK" : "an index or unique key"} without a name, so MySQL makes one up that no later file can count on. Name it: ${NAMED[clause.what]}.`,
  ];
}

/** The engine a statement names, where it is not InnoDB. */
function otherEngine(tokens: readonly Token[]): string | undefined {
  const at = tokens.findIndex((token) => keyword(token) === "ENGINE");
  if (at === -1) return undefined;
  const engine = nameIn(isMark(tokens[at + 1], "=") ? tokens[at + 2] : tokens[at + 1]);
  return engine === undefined || engine.toUpperCase() === "INNODB" ? undefined : engine;
}

function refusedStructure(text: string): readonly string[] {
  const { act, tables } = structureOf(text);
  const engine = otherEngine(tokensOf(text));
  const clauses = act.does === "alter" || act.does === "create" ? act.clauses : [];
  return [
    ...(says(text, "IF", "EXISTS") || says(text, "IF", "NOT", "EXISTS")
      ? [
          "IF EXISTS and IF NOT EXISTS hide that a database differs from what this file expects. Leave them out, so that MySQL refuses the statement there.",
        ]
      : []),
    ...(engine === undefined
      ? []
      : [
          `The engine ${engine} does not undo a statement that is cut off. Leave the engine out or write ENGINE=InnoDB.`,
        ]),
    ...(tables.some(({ isQualified }) => isQualified) ? [NO_DATABASE] : []),
    ...clauses.flatMap(refusedClause),
  ];
}

function refusedSession(text: string): readonly string[] {
  const isOpen = (sessionValues(tokensOf(text)) ?? []).some((value) =>
    /^['"]?(?:DEFAULT|SYSTEM)['"]?$/iu.test(value.text),
  );
  return isOpen
    ? [
        "It takes the value from the server, which may be another one on another server. Write the value itself, such as '+00:00' or 1.",
      ]
    : [];
}

export function refusedByText({ kind, text }: Unit): readonly string[] {
  switch (kind) {
    case "structure":
      return refusedStructure(text);
    case "session":
      return refusedSession(text);
    case "data":
      return namesDatabase(tokensOf(text)) ? [NO_DATABASE] : [];
    case "block":
      return [
        "A run that is cut off between LOCK TABLES and UNLOCK TABLES cannot go on by itself. Leave the lock out. Where rows that arrive during a copy matter, use two deploys: one whose program writes to both places, and one that copies and switches.",
      ];
    case "other":
      return [
        "The runner cannot tell afterwards whether this statement happened, or it leaves something in the session that is gone when the run is cut off. Write it as INSERT, UPDATE, DELETE, CREATE TABLE, ALTER TABLE, DROP TABLE, RENAME TABLE, CREATE INDEX or DROP INDEX, without variables of the session. Only time_zone and foreign_key_checks may be SET, each to a value.",
      ];
  }
}
