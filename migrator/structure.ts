import { cutAt, isMark, keyword, nameIn, outerKeywords, tokensOf } from "./lexer.ts";
import type { Token } from "./lexer.ts";

/**
 * What a statement of the kind "structure" says it does, in the words the
 * settling function compares with the tables' definitions. A shape this file
 * does not know comes out as `unknown`, which settles as "cannot tell", so a
 * gap here costs a question and never a wrong answer.
 */

/** What a line of a table's definition can be about. An index, a unique key and the primary key are a `key`. */
export type What = "column" | "key" | "foreign key" | "check";

/** The name MySQL gives every primary key. */
const PRIMARY = "PRIMARY";

export type Clause =
  /** `parts` are the columns a key is made of. */
  | {
      readonly does: "add";
      readonly what: What;
      readonly name: string;
      readonly parts: readonly string[];
    }
  /** `DROP CONSTRAINT` does not say which of the three it drops. */
  | { readonly does: "drop"; readonly what: What | "constraint"; readonly name: string }
  | { readonly does: "change"; readonly what: What | "constraint"; readonly name: string }
  | {
      readonly does: "rename";
      readonly what: What;
      readonly name: string;
      readonly to: string;
    }
  /** Adds something MySQL makes up a name for. */
  | { readonly does: "unnamed"; readonly what: What }
  | { readonly does: "unknown" };

export interface TableName {
  readonly name: string;
  /** A database name stood in front of it. */
  readonly isQualified: boolean;
}

export type Act =
  | { readonly does: "create"; readonly table: string; readonly clauses: readonly Clause[] }
  | { readonly does: "drop"; readonly tables: readonly string[] }
  | {
      readonly does: "rename";
      readonly pairs: readonly { readonly from: string; readonly to: string }[];
    }
  /** Also an index made or dropped by a statement of its own. `to` is the table's new name. */
  | {
      readonly does: "alter";
      readonly table: string;
      readonly to: string | null;
      readonly clauses: readonly Clause[];
    }
  | { readonly does: "unknown" };

export interface Structure {
  readonly act: Act;
  /** Every table named in a table's place. */
  readonly tables: readonly TableName[];
}

const UNKNOWN: Clause = { does: "unknown" };

/** The tokens of one statement or one clause, taken from the front. */
class Cursor {
  readonly #tokens: readonly Token[];
  #at = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  /** The next word, taken, where it is one of these. */
  takes(...words: readonly string[]): string | undefined {
    const word = keyword(this.#tokens[this.#at]);
    if (word === "" || !words.includes(word)) return undefined;
    this.#at += 1;
    return word;
  }

  isAt(...words: readonly string[]): boolean {
    return words.includes(keyword(this.#tokens[this.#at]));
  }

  isAtGroup(): boolean {
    return isMark(this.#tokens[this.#at], "(");
  }

  name(): string | undefined {
    const name = nameIn(this.#tokens[this.#at]);
    if (name !== undefined) this.#at += 1;
    return name;
  }

  table(): TableName | undefined {
    const first = this.name();
    if (first === undefined || !isMark(this.#tokens[this.#at], ".")) {
      return first === undefined ? undefined : { name: first, isQualified: false };
    }
    this.#at += 1;
    const last = this.name();
    return last === undefined ? undefined : { name: last, isQualified: true };
  }

  /** What stands between the parenthesis here and the one that closes it. */
  group(): readonly Token[] {
    if (!this.isAtGroup()) return [];
    const start = this.#at + 1;
    let open = 0;
    while (this.#at < this.#tokens.length) {
      const token = this.#tokens[this.#at];
      this.#at += 1;
      if (isMark(token, "(")) open += 1;
      if (isMark(token, ")")) open -= 1;
      if (open === 0) return this.#tokens.slice(start, this.#at - 1);
    }
    return this.#tokens.slice(start);
  }

  skip(): void {
    this.#at += 1;
  }

  rest(): readonly Token[] {
    return this.#tokens.slice(this.#at);
  }
}

/** The columns a key is made of. A part that is an expression names none. */
function partsOf(group: readonly Token[]): readonly string[] {
  return cutAt(group, ",").flatMap((part) => nameIn(part[0]) ?? []);
}

/** A key from its own name on. `symbol` is the name a `CONSTRAINT` in front gave it. */
function keyOf(cursor: Cursor, symbol: string | undefined): Clause {
  const own = cursor.isAtGroup() || cursor.isAt("USING") ? undefined : cursor.name();
  if (cursor.takes("USING") !== undefined) cursor.name();
  const parts = partsOf(cursor.group());
  const name = own ?? symbol;
  return name === undefined
    ? { does: "unnamed", what: "key" }
    : { does: "add", what: "key", name, parts };
}

/** What a column's own definition adds beside the column. */
function besideColumn(
  column: string,
  definition: readonly Token[],
  tables: TableName[],
): readonly Clause[] {
  const clauses: Clause[] = [];
  const cursor = new Cursor(definition);
  let symbol: string | undefined;
  while (cursor.rest().length > 0) {
    if (cursor.isAtGroup()) {
      cursor.group();
    } else if (cursor.takes("CONSTRAINT") !== undefined) {
      symbol = cursor.isAt("CHECK") ? undefined : cursor.name();
    } else if (cursor.takes("CHECK") !== undefined) {
      clauses.push(
        symbol === undefined
          ? { does: "unnamed", what: "check" }
          : { does: "add", what: "check", name: symbol, parts: [] },
      );
      symbol = undefined;
    } else if (cursor.takes("UNIQUE", "SERIAL") !== undefined) {
      cursor.takes("KEY");
      clauses.push({ does: "unnamed", what: "key" });
    } else if (cursor.takes("PRIMARY", "KEY") !== undefined) {
      cursor.takes("KEY");
      clauses.push({ does: "add", what: "key", name: PRIMARY, parts: [column] });
    } else if (cursor.takes("REFERENCES") !== undefined) {
      // MySQL reads a REFERENCES beside a column and makes no foreign key of it.
      tables.push(...listed(cursor.table()));
      clauses.push(UNKNOWN);
    } else {
      cursor.skip();
    }
  }
  return clauses;
}

function listed<Item>(item: Item | undefined): readonly Item[] {
  return item === undefined ? [] : [item];
}

/**
 * One element between the parentheses of a `CREATE TABLE`, which is also what
 * follows an `ADD` and what `SHOW CREATE TABLE` prints a line of.
 */
export function elementOf(tokens: readonly Token[], tables: TableName[]): readonly Clause[] {
  const cursor = new Cursor(tokens);
  let symbol: string | undefined;
  if (cursor.takes("CONSTRAINT") !== undefined) {
    symbol = cursor.isAt("PRIMARY", "UNIQUE", "FOREIGN", "CHECK") ? undefined : cursor.name();
  }
  switch (
    cursor.takes(
      "PRIMARY",
      "UNIQUE",
      "FULLTEXT",
      "SPATIAL",
      "INDEX",
      "KEY",
      "FOREIGN",
      "CHECK",
      "LIKE",
    )
  ) {
    case "PRIMARY": {
      cursor.takes("KEY");
      if (cursor.takes("USING") !== undefined) cursor.name();
      return [{ does: "add", what: "key", name: PRIMARY, parts: partsOf(cursor.group()) }];
    }
    case "UNIQUE":
    case "FULLTEXT":
    case "SPATIAL":
      cursor.takes("INDEX", "KEY");
      return [keyOf(cursor, symbol)];
    case "INDEX":
    case "KEY":
      return [keyOf(cursor, symbol)];
    case "FOREIGN": {
      cursor.takes("KEY");
      if (!cursor.isAtGroup()) cursor.name();
      const parts = partsOf(cursor.group());
      if (cursor.takes("REFERENCES") !== undefined) tables.push(...listed(cursor.table()));
      return symbol === undefined
        ? [{ does: "unnamed", what: "foreign key" }]
        : [{ does: "add", what: "foreign key", name: symbol, parts }];
    }
    case "CHECK":
      return symbol === undefined
        ? [{ does: "unnamed", what: "check" }]
        : [{ does: "add", what: "check", name: symbol, parts: [] }];
    case "LIKE":
      tables.push(...listed(cursor.table()));
      return [];
    case undefined:
    default: {
      const name = cursor.name();
      if (name === undefined) return [UNKNOWN];
      return [
        { does: "add", what: "column", name, parts: [] },
        ...besideColumn(name, cursor.rest(), tables),
      ];
    }
  }
}

function named(
  name: string | undefined,
  clause: (name: string) => Clause | readonly Clause[],
): readonly Clause[] {
  return name === undefined ? [UNKNOWN] : [clause(name)].flat();
}

function addedBy(cursor: Cursor, tables: TableName[]): readonly Clause[] {
  cursor.takes("COLUMN");
  if (cursor.isAt("PARTITION")) return [UNKNOWN];
  if (!cursor.isAtGroup()) return elementOf(cursor.rest(), tables);
  return cutAt(cursor.group(), ",").flatMap((element) => elementOf(element, tables));
}

function droppedBy(cursor: Cursor): readonly Clause[] {
  const drop =
    (what: What | "constraint") =>
    (name: string): Clause => ({ does: "drop", what, name });
  switch (
    cursor.takes("PARTITION", "PRIMARY", "INDEX", "KEY", "FOREIGN", "CHECK", "CONSTRAINT", "COLUMN")
  ) {
    case "PARTITION":
      return [UNKNOWN];
    case "PRIMARY":
      return [drop("key")(PRIMARY)];
    case "INDEX":
    case "KEY":
      return named(cursor.name(), drop("key"));
    case "FOREIGN":
      cursor.takes("KEY");
      return named(cursor.name(), drop("foreign key"));
    case "CHECK":
      return named(cursor.name(), drop("check"));
    case "CONSTRAINT":
      return named(cursor.name(), drop("constraint"));
    case undefined:
    default:
      return named(cursor.name(), drop("column"));
  }
}

function modifiedBy(cursor: Cursor, tables: TableName[]): readonly Clause[] {
  cursor.takes("COLUMN");
  return named(cursor.name(), (name) => [
    { does: "change", what: "column", name },
    ...besideColumn(name, cursor.rest(), tables),
  ]);
}

function changedBy(cursor: Cursor, tables: TableName[]): readonly Clause[] {
  cursor.takes("COLUMN");
  return named(cursor.name(), (name) =>
    named(cursor.name(), (to) => [
      isSameName(name, to)
        ? { does: "change", what: "column", name }
        : { does: "rename", what: "column", name, to },
      ...besideColumn(to, cursor.rest(), tables),
    ]),
  );
}

function alteredBy(cursor: Cursor): readonly Clause[] {
  const change =
    (what: What | "constraint") =>
    (name: string): Clause => ({ does: "change", what, name });
  switch (cursor.takes("INDEX", "CHECK", "CONSTRAINT", "COLUMN")) {
    case "INDEX":
      return named(cursor.name(), change("key"));
    case "CHECK":
      return named(cursor.name(), change("check"));
    case "CONSTRAINT":
      return named(cursor.name(), change("constraint"));
    case undefined:
    default:
      return named(cursor.name(), change("column"));
  }
}

function renamedIn(cursor: Cursor, what: What): readonly Clause[] {
  return named(cursor.name(), (name) => {
    cursor.takes("TO");
    return named(cursor.name(), (to) => ({ does: "rename", what, name, to }));
  });
}

/** Names of columns, indexes and constraints are the same in either case. */
export function isSameName(one: string, other: string): boolean {
  return one.toLowerCase() === other.toLowerCase();
}

function alterOf(table: string, clauses: readonly (readonly Token[])[], tables: TableName[]): Act {
  const found: Clause[] = [];
  let to: string | null = null;
  for (const tokens of clauses) {
    const cursor = new Cursor(tokens);
    switch (
      cursor.takes("ADD", "DROP", "MODIFY", "CHANGE", "ALTER", "RENAME", "ALGORITHM", "LOCK")
    ) {
      case "ADD":
        found.push(...addedBy(cursor, tables));
        break;
      case "DROP":
        found.push(...droppedBy(cursor));
        break;
      case "MODIFY":
        found.push(...modifiedBy(cursor, tables));
        break;
      case "CHANGE":
        found.push(...changedBy(cursor, tables));
        break;
      case "ALTER":
        found.push(...alteredBy(cursor));
        break;
      case "RENAME": {
        const what = cursor.takes("COLUMN", "INDEX", "KEY");
        if (what !== undefined) {
          found.push(...renamedIn(cursor, what === "COLUMN" ? "column" : "key"));
          break;
        }
        cursor.takes("TO", "AS");
        const target = cursor.table();
        tables.push(...listed(target));
        if (target === undefined) found.push(UNKNOWN);
        else to = target.name;
        break;
      }
      case "ALGORITHM":
      case "LOCK":
        break;
      case undefined:
      default:
        found.push(UNKNOWN);
    }
  }
  return { does: "alter", table, to, clauses: found };
}

function passExists(cursor: Cursor): void {
  if (cursor.takes("IF") === undefined) return;
  cursor.takes("NOT");
  cursor.takes("EXISTS");
}

function createOf(cursor: Cursor, tables: TableName[]): Act {
  if (cursor.takes("TABLE") === undefined) {
    cursor.takes("UNIQUE", "FULLTEXT", "SPATIAL");
    cursor.takes("INDEX");
    const name = cursor.name();
    if (cursor.takes("USING") !== undefined) cursor.name();
    cursor.takes("ON");
    const table = cursor.table();
    if (name === undefined || table === undefined) return { does: "unknown" };
    tables.push(table);
    const parts = partsOf(cursor.group());
    return {
      does: "alter",
      table: table.name,
      to: null,
      clauses: [{ does: "add", what: "key", name, parts }],
    };
  }
  passExists(cursor);
  const table = cursor.table();
  if (table === undefined) return { does: "unknown" };
  tables.push(table);
  const elements = cursor.isAtGroup() ? cutAt(cursor.group(), ",") : [cursor.rest()];
  const clauses = elements.flatMap((element) => elementOf(element, tables));
  return { does: "create", table: table.name, clauses };
}

function dropOf(cursor: Cursor, tables: TableName[]): Act {
  if (cursor.takes("INDEX") !== undefined) {
    const name = cursor.name();
    cursor.takes("ON");
    const table = cursor.table();
    if (name === undefined || table === undefined) return { does: "unknown" };
    tables.push(table);
    return {
      does: "alter",
      table: table.name,
      to: null,
      clauses: [{ does: "drop", what: "key", name }],
    };
  }
  cursor.takes("TABLE", "TABLES");
  passExists(cursor);
  const dropped = cutAt(cursor.rest(), ",").flatMap((one) => listed(new Cursor(one).table()));
  tables.push(...dropped);
  return { does: "drop", tables: dropped.map(({ name }) => name) };
}

function renameOf(cursor: Cursor, tables: TableName[]): Act {
  cursor.takes("TABLE", "TABLES");
  const pairs: { from: string; to: string }[] = [];
  for (const pair of cutAt(cursor.rest(), ",")) {
    const one = new Cursor(pair);
    const from = one.table();
    one.takes("TO");
    const to = one.table();
    if (from === undefined || to === undefined) return { does: "unknown" };
    tables.push(from, to);
    pairs.push({ from: from.name, to: to.name });
  }
  return { does: "rename", pairs };
}

/** What a statement of the kind "structure" says, read from its text. */
export function structureOf(text: string): Structure {
  const cursor = new Cursor(tokensOf(text));
  const tables: TableName[] = [];
  const act = ((): Act => {
    switch (cursor.takes("CREATE", "DROP", "RENAME", "ALTER")) {
      case "CREATE":
        return createOf(cursor, tables);
      case "DROP":
        return dropOf(cursor, tables);
      case "RENAME":
        return renameOf(cursor, tables);
      case undefined:
      default: {
        cursor.takes("TABLE");
        const table = cursor.table();
        if (table === undefined) return { does: "unknown" };
        tables.push(table);
        return alterOf(table.name, cutAt(cursor.rest(), ","), tables);
      }
    }
  })();
  return { act, tables };
}

/** Whether `text` has these words one after another, outside parentheses. */
export function says(text: string, ...words: readonly string[]): boolean {
  const outer = outerKeywords(tokensOf(text));
  return outer.some((_, start) => words.every((word, index) => outer[start + index] === word));
}
