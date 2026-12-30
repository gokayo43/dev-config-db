import { sessionValues } from "./file.ts";
import type { Unit } from "./file.ts";
import { nameIn, tokensOf } from "./lexer.ts";
import { RECORD } from "./record.ts";
import { isSameName, tablesOf } from "./structure.ts";
import type { Clause, Structure, What } from "./structure.ts";

/** What `check` refuses in a statement by its text alone. Each answer says what is wrong and what to write. */

const NAMED: { readonly [Kind in What]: string } = {
  column: "ADD COLUMN `name` …",
  key: "ADD INDEX `name` (…) or ADD CONSTRAINT `name` UNIQUE (…)",
  "foreign key": "ADD CONSTRAINT `name` FOREIGN KEY (…) REFERENCES …",
  check: "ADD CONSTRAINT `name` CHECK (…)",
};

const OWN_RECORD = `It names ${RECORD}, the table that holds the runner's own record of what ran. Only the runner writes it or changes it. Leave it out of every file.`;

export const NO_DATABASE =
  "It names a database in front of a table, and the runner knows only the database of its connection. Leave the database out.";

function refusedClause(clause: Clause): readonly string[] {
  if (clause.does !== "unnamed") return [];
  return [
    `It adds ${clause.what === "foreign key" ? "a foreign key" : clause.what === "check" ? "a CHECK" : "an index or unique key"} without a name, so MySQL makes one up that no later file can count on. Name it: ${NAMED[clause.what]}.`,
  ];
}

function refusedStructure(structure: Structure): readonly string[] {
  const clauses = "clauses" in structure ? structure.clauses : [];
  return [
    ...("isConditional" in structure && structure.isConditional
      ? [
          "IF EXISTS and IF NOT EXISTS hide that a database differs from what this file expects. Leave them out, so that MySQL refuses the statement there.",
        ]
      : []),
    ...(tablesOf(structure).some(({ isQualified }) => isQualified) ? [NO_DATABASE] : []),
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

export function refusedByText(unit: Unit): readonly string[] {
  const namesRecord = tokensOf(unit.text).some((token) => isSameName(nameIn(token) ?? "", RECORD));
  return [...refusedByKind(unit), ...(namesRecord ? [OWN_RECORD] : [])];
}

function refusedByKind(unit: Unit): readonly string[] {
  switch (unit.kind) {
    case "structure":
      return refusedStructure(unit.structure);
    case "session":
      return refusedSession(unit.text);
    case "data":
      return [];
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
