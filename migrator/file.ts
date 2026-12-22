import { hashOf } from "./hash.ts";
import { cutAt, isMark, keyword, lineAt, outerKeywords, render, tokensOf } from "./lexer.ts";
import type { Token } from "./lexer.ts";
import { structureOf } from "./structure.ts";
import type { Structure } from "./structure.ts";

/** What the runner can promise about a unit; docs/migrator.md, "What it promises". */
type UnitKind =
  /** Changes rows, and runs in one transaction with its row in the record. */
  | "data"
  /** Changes tables, which MySQL 8 does whole or not at all, and which shows in their definitions. */
  | "structure"
  /** Sets the session, so it runs again when a run goes on after it. It has no row in the record. */
  | "session"
  /** `LOCK TABLES` to `UNLOCK TABLES`. */
  | "block"
  | "other";

/** What a statement says about the one before it, which only the session knows. */
type SessionRead =
  /** The id an earlier statement handed out. */
  | "last id"
  /** How many rows the very statement before it changed or found. */
  | "last count";

interface Statements {
  /** Its place in the file, counted from 1 over every statement. A block has the number of its first. */
  readonly number: number;
  /** The line of the file it starts on. */
  readonly line: number;
  /** One statement, or every statement of a block. */
  readonly statements: readonly string[];
  readonly text: string;
  readonly hash: string;
  /** It sets something in the session that no line of the runner sets again. */
  readonly leavesSession: boolean;
  /** What it reads of the statements before it. */
  readonly reads: SessionRead | null;
}

/** What runs as one: a statement, or a locked block of them. */
export type Unit = Statements &
  (
    | { readonly kind: "structure"; readonly structure: Structure }
    | { readonly kind: Exclude<UnitKind, "structure"> }
  );

export interface MigrationFile {
  readonly name: string;
  readonly units: readonly Unit[];
  /** How many statements the file has, each one of a block counted. */
  readonly statements: number;
}

const DATA = new Set(["INSERT", "REPLACE", "UPDATE", "DELETE"]);

/** What an earlier statement of the same session left behind, read by calling it. */
const SESSION_CALLS = new Set(["LAST_INSERT_ID", "ROW_COUNT", "FOUND_ROWS", "CONNECTION_ID"]);

const LAST_ID = new Set(["LAST_INSERT_ID", "IDENTITY"]);

const LAST_COUNT = new Set(["ROW_COUNT", "FOUND_ROWS"]);

const SESSION_SETTINGS = new Set(["TIME_ZONE", "FOREIGN_KEY_CHECKS"]);

const SESSION_LITERALS = new Set(["0", "1", "ON", "OFF", "TRUE", "FALSE", "SYSTEM", "DEFAULT"]);

/** The kinds of thing a `CREATE`, `ALTER` or `DROP` can be about, of which the first one it names counts. */
const OBJECTS = new Set([
  "DATABASE",
  "EVENT",
  "FUNCTION",
  "INDEX",
  "PROCEDURE",
  "ROLE",
  "SCHEMA",
  "SERVER",
  "TABLE",
  "TABLES",
  "TABLESPACE",
  "TEMPORARY",
  "TRIGGER",
  "USER",
  "VIEW",
]);

const STORED_PROGRAMS = new Set(["EVENT", "FUNCTION", "PROCEDURE", "TRIGGER"]);

/** What a statement makes, alters or drops without a word to the session. What its body says runs later. */
const OUTSIDE_SESSION = new Set([...STORED_PROGRAMS, "VIEW"]);

function isAnyOf(token: Token | undefined, ...words: readonly string[]): boolean {
  return words.includes(keyword(token));
}

function objectOf(tokens: readonly Token[]): string {
  if (!isAnyOf(tokens[0], "CREATE", "ALTER", "DROP")) return "";
  return keyword(tokens.find((token) => OBJECTS.has(keyword(token))));
}

/** Its body may hold statements of its own, so a semicolon does not end it. */
function createsStoredProgram(tokens: readonly Token[]): boolean {
  return isAnyOf(tokens[0], "CREATE") && STORED_PROGRAMS.has(objectOf(tokens));
}

function usesSession(tokens: readonly Token[]): boolean {
  return tokens.some(
    (token, index) =>
      isMark(token, "@") || (SESSION_CALLS.has(keyword(token)) && isMark(tokens[index + 1], "(")),
  );
}

function isData(tokens: readonly Token[]): boolean {
  const verb = isAnyOf(tokens[0], "WITH")
    ? outerKeywords(tokens).find((word) => DATA.has(word) || word === "SELECT")
    : keyword(tokens[0]);
  return verb !== undefined && DATA.has(verb) && !usesSession(tokens);
}

/**
 * `CREATE TABLE … SELECT` and its spellings write rows as well, and
 * `START TRANSACTION` leaves the table waiting for a commit.
 */
function createsMoreThanATable(tokens: readonly Token[]): boolean {
  const outer = outerKeywords(tokens.slice(2));
  return (
    tokens.some((token) => isAnyOf(token, "SELECT")) ||
    outer.some((word) => ["AS", "IGNORE", "REPLACE", "TABLE", "VALUES", "WITH"].includes(word)) ||
    outer.some((word, index) => word === "START" && outer[index + 1] === "TRANSACTION")
  );
}

function isStructure(tokens: readonly Token[]): boolean {
  const [first, second, third] = tokens;
  switch (keyword(first)) {
    case "CREATE":
      if (isAnyOf(second, "TABLE")) return !createsMoreThanATable(tokens);
      return (
        isAnyOf(second, "INDEX") ||
        (isAnyOf(second, "UNIQUE", "FULLTEXT", "SPATIAL") && isAnyOf(third, "INDEX"))
      );
    case "ALTER":
      return isAnyOf(second, "TABLE");
    case "DROP":
      return isAnyOf(second, "TABLE", "TABLES", "INDEX");
    case "RENAME":
      return isAnyOf(second, "TABLE", "TABLES");
    default:
      return false;
  }
}

/** An assignment of a `SET` line without the words that say it is about the session alone. */
function withoutScope(assignment: readonly Token[]): readonly Token[] | undefined {
  if (!isMark(assignment[0], "@")) {
    return isAnyOf(assignment[0], "SESSION", "LOCAL") ? assignment.slice(1) : assignment;
  }
  // One `@` is a variable of the user's own, whatever it is called.
  if (!isMark(assignment[1], "@")) return undefined;
  return isAnyOf(assignment[2], "SESSION", "LOCAL") && isMark(assignment[3], ".")
    ? assignment.slice(4)
    : assignment.slice(2);
}

/**
 * The value each assignment of a `SET` line gives, or nothing where the line
 * sets anything but the two settings the runner can set again.
 */
export function sessionValues(tokens: readonly Token[]): readonly Token[] | undefined {
  if (!isAnyOf(tokens[0], "SET")) return undefined;
  const values: Token[] = [];
  for (const assignment of cutAt(tokens.slice(1), ",")) {
    const [setting, ...given] = withoutScope(assignment) ?? [];
    const [equals, value, ...more] = isMark(given[0], ":") ? given.slice(1) : given;
    if (!SESSION_SETTINGS.has(keyword(setting)) || !isMark(equals, "=")) return undefined;
    const isLiteral = value?.kind === "string" || SESSION_LITERALS.has(keyword(value));
    if (value === undefined || !isLiteral || more.length > 0) return undefined;
    values.push(value);
  }
  return values;
}

function kindOf(tokens: readonly Token[]): UnitKind {
  if (tokens.some(({ kind }) => kind === "executable")) return "other";
  if (sessionValues(tokens) !== undefined) return "session";
  if (isData(tokens)) return "data";
  return isStructure(tokens) ? "structure" : "other";
}

function cutAtBreakpoints(tokens: readonly Token[]): readonly (readonly Token[])[] {
  const pieces: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === "breakpoint") pieces.push([]);
    else pieces.at(-1)?.push(token);
  }
  return pieces;
}

function cutAtSemicolons(tokens: readonly Token[]): readonly (readonly Token[])[] {
  const pieces: Token[][] = [[]];
  for (const token of tokens) {
    if (isMark(token, ";")) pieces.push([]);
    else pieces.at(-1)?.push(token);
  }
  return pieces.filter((piece) => piece.length > 0);
}

function withoutLastSemicolon(tokens: readonly Token[]): readonly Token[] {
  return isMark(tokens.at(-1), ";") ? tokens.slice(0, -1) : tokens;
}

/** The statements of a file, each as its tokens. */
function statementsOf(sql: string): readonly (readonly Token[])[] {
  const tokens = tokensOf(sql);
  const lineOf = (piece: readonly Token[]): number => lineAt(sql, piece[0]?.start ?? 0);
  if (!tokens.some(({ kind }) => kind === "breakpoint")) {
    const statements = cutAtSemicolons(tokens);
    const cut = statements.find(
      (piece) => createsStoredProgram(piece) && piece.some((token) => isAnyOf(token, "BEGIN")),
    );
    if (cut !== undefined) {
      throw new Error(
        `the body between BEGIN and END on line ${lineOf(cut)} holds semicolons, which end a statement in this file. Put the line \`--> statement-breakpoint\` between the statements of the file, and it is split on those lines alone`,
      );
    }
    return statements;
  }
  return cutAtBreakpoints(tokens).flatMap((piece) => {
    if (createsStoredProgram(piece)) return [withoutLastSemicolon(piece)];
    const statements = cutAtSemicolons(piece);
    if (statements.length > 1) {
      throw new Error(
        `the piece that starts on line ${lineOf(piece)} holds ${statements.length} statements. A file with the line \`--> statement-breakpoint\` is split on that line alone, so put one between every two statements`,
      );
    }
    return statements;
  });
}

/** Whether a statement asks for one of these, by a call with nothing in it or as `@@name`. */
function asksFor(tokens: readonly Token[], names: ReadonlySet<string>): boolean {
  return tokens.some((token, index) => {
    if (!names.has(keyword(token))) return false;
    if (isMark(tokens[index + 1], "(") && isMark(tokens[index + 2], ")")) return true;
    const start = isMark(tokens[index - 1], ".") ? index - 2 : index;
    return isMark(tokens[start - 1], "@") && isMark(tokens[start - 2], "@");
  });
}

function unitOf(
  kind: UnitKind,
  number: number,
  line: number,
  statements: readonly (readonly Token[])[],
): Unit {
  const texts = statements.map(render);
  const text = texts.join(";\n");
  const inner = kind === "block" ? statements.slice(1, -1) : statements;
  const inSession = inner.filter((tokens) => !OUTSIDE_SESSION.has(objectOf(tokens)));
  const reads = (names: ReadonlySet<string>): boolean =>
    inSession.some((tokens) => asksFor(tokens, names));
  // A session line runs again, but not one inside a block, which is never run again once it is done.
  const leaving = kind === "block" ? ["session", "other"] : ["other"];
  const said = {
    number,
    line,
    statements: texts,
    text,
    hash: hashOf(text),
    leavesSession: inSession.some((tokens) => leaving.includes(kindOf(tokens))),
    // Inside a block nothing of the runner's own stands between two statements.
    reads: kind !== "block" && reads(LAST_COUNT) ? "last count" : reads(LAST_ID) ? "last id" : null,
  } as const;
  return kind === "structure"
    ? { ...said, kind, structure: structureOf(statements.flat()) }
    : { ...said, kind };
}

const isTables = (token: Token | undefined): boolean => isAnyOf(token, "TABLE", "TABLES");

function unitsOf(sql: string, statements: readonly (readonly Token[])[]): readonly Unit[] {
  const units: Unit[] = [];
  let at = 0;
  while (at < statements.length) {
    const first = statements[at] ?? [];
    const line = lineAt(sql, first[0]?.start ?? 0);
    if (isAnyOf(first[0], "LOCK") && isTables(first[1])) {
      const length =
        1 +
        statements
          .slice(at)
          .findIndex((tokens) => isAnyOf(tokens[0], "UNLOCK") && isTables(tokens[1]));
      if (length === 0) {
        throw new Error(`the LOCK TABLES on line ${line} has no UNLOCK TABLES after it`);
      }
      units.push(unitOf("block", at + 1, line, statements.slice(at, at + length)));
      at += length;
    } else {
      units.push(unitOf(kindOf(first), at + 1, line, [first]));
      at += 1;
    }
  }
  return units;
}

/** The record keeps a name in a column this wide, and the empty name for a mark of its own. */
const LONGEST_NAME = 255;

/** One file, read and cut into what runs as one. Throws on a file it cannot read, naming the line. */
export function migrationFile(name: string, sql: string): MigrationFile {
  if (name === "" || [...name].length > LONGEST_NAME) {
    throw new Error(`a migration file needs a name of 1 to ${LONGEST_NAME} characters`);
  }
  try {
    const statements = statementsOf(sql);
    return { name, units: unitsOf(sql, statements), statements: statements.length };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`${name} cannot be read: ${why}`, { cause: error });
  }
}
