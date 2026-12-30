import { describe, expect, test } from "bun:test";

import { migrationFile } from "../migrator/file.ts";
import { refusedByText } from "../migrator/rules.ts";

/** What `check` refuses in a statement by its text alone, where no database has to answer. */

const saidOf = (statement: string): readonly string[] =>
  migrationFile("1.sql", statement).units.flatMap(refusedByText);

const RECORD_TEXT = "the runner's own record";

/** Every way a file can reach the table the runner keeps its record in. */
const NAMING_THE_RECORD: readonly string[] = [
  "CREATE TABLE migration_statement (id int NOT NULL, PRIMARY KEY (id))",
  "CREATE TABLE copy LIKE migration_statement",
  "ALTER TABLE migration_statement ADD COLUMN zz int NULL",
  "ALTER TABLE `Migration_Statement` RENAME TO kept",
  "RENAME TABLE migration_statement TO kept",
  "RENAME TABLE kept TO migration_statement",
  "DROP TABLE a, migration_statement",
  "CREATE INDEX i ON migration_statement (file)",
  "DROP INDEX i ON migration_statement",
  "CREATE TRIGGER t BEFORE INSERT ON migration_statement FOR EACH ROW SET NEW.file = 'x'",
  "ALTER TABLE a ADD CONSTRAINT f FOREIGN KEY (n) REFERENCES migration_statement (id)",
  "INSERT INTO migration_statement (file, number) VALUES ('x', 1)",
  "UPDATE migration_statement SET finished = NULL",
  "DELETE FROM a WHERE n IN (SELECT number FROM migration_statement)",
];

/** Statements in which only something else bears the name, or a longer one. */
const NOT_NAMING_IT: readonly string[] = [
  "INSERT INTO a (s) VALUES ('migration_statement')",
  "CREATE TABLE migration_statements (id int NOT NULL, PRIMARY KEY (id))",
  "ALTER TABLE a ADD COLUMN migration_statement_id int NULL",
];

describe("check refuses a statement that names the runner's record", () => {
  for (const statement of NAMING_THE_RECORD) {
    test(statement, () => {
      expect(saidOf(statement).filter((text) => text.includes(RECORD_TEXT))).toHaveLength(1);
    });
  }
});

describe("check leaves the runner's record to a statement that only looks like it names it", () => {
  for (const statement of NOT_NAMING_IT) {
    test(statement, () => {
      expect(saidOf(statement).filter((text) => text.includes(RECORD_TEXT))).toEqual([]);
    });
  }
});
