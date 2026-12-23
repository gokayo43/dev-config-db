import { cutAt, isMark, keyword, nameIn } from "./lexer.ts";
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

export interface TableName {
  readonly name: string;
  /** A database name stood in front of it. */
  readonly isQualified: boolean;
}

export type Clause =
  /** `parts` are the columns a key is made of. */
  | {
      readonly does: "add";
      readonly what: Exclude<What, "foreign key">;
      readonly name: string;
      readonly parts: readonly string[];
    }
  | {
      readonly does: "add";
      readonly what: "foreign key";
      readonly name: string;
      readonly parts: readonly string[];
      readonly references: TableName;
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
  | { readonly does: "unnamed"; readonly what: Exclude<What, "foreign key"> }
  | { readonly does: "unnamed"; readonly what: "foreign key"; readonly references: TableName }
  /** MySQL reads a `REFERENCES` beside a column and makes no foreign key of it. */
  | { readonly does: "nothing"; readonly references: TableName }
  | { readonly does: "unknown" };

/** How MySQL is to do an `ALTER TABLE` or a `CREATE INDEX`, in capitals, where the statement says so itself. */
interface Demands {
  readonly algorithm: string | null;
  readonly lock: string | null;
}

export type Structure =
  | {
      readonly does: "create";
      readonly table: TableName;
      readonly like: TableName | null;
      readonly clauses: readonly Clause[];
      /** It says `IF NOT EXISTS`. */
      readonly isConditional: boolean;
    }
  | {
      readonly does: "drop";
      readonly tables: readonly TableName[];
      /** It says `IF EXISTS`. */
      readonly isConditional: boolean;
    }
  | {
      readonly does: "rename";
      readonly pairs: readonly { readonly from: TableName; readonly to: TableName }[];
    }
  /** Also an index made or dropped by a statement of its own, which `by` tells. `to` is the table's new name. */
  | {
      readonly does: "alter";
      readonly by: "ALTER TABLE" | "CREATE INDEX" | "DROP INDEX";
      readonly table: TableName;
      readonly to: TableName | null;
      readonly clauses: readonly Clause[];
      readonly demands: Demands;
    }
  | { readonly does: "unknown" };

const UNKNOWN: Clause = { does: "unknown" };

/** The tables these clauses point at with a `REFERENCES`. */
export function pointedAt(clauses: readonly Clause[]): readonly TableName[] {
  return clauses.flatMap((clause) => ("references" in clause ? [clause.references] : []));
}

/** Every table a statement names in a table's place. */
export function tablesOf(structure: Structure): readonly TableName[] {
  switch (structure.does) {
    case "create":
      return [structure.table, ...listed(structure.like), ...pointedAt(structure.clauses)];
    case "drop":
      return structure.tables;
    case "rename":
      return structure.pairs.flatMap(({ from, to }) => [from, to]);
    case "alter":
      return [structure.table, ...listed(structure.to), ...pointedAt(structure.clauses)];
    case "unknown":
      return [];
  }
}

/** The tokens of one statement or one clause, taken from the front. */
class Cursor {
  readonly #tokens: readonly Token[];
  #at = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  /** The next word, taken, where it is one of these. */
  takes<Word extends string>(...words: readonly Word[]): Word | undefined {
    const here = keyword(this.#tokens[this.#at]);
    const word = words.find((each) => each === here);
    if (word !== undefined) this.#at += 1;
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

/** A foreign key from its `REFERENCES` on, by what the statement calls it. */
function pointing(cursor: Cursor, clause: (references: TableName) => Clause): Clause {
  const references = cursor.takes("REFERENCES") === undefined ? undefined : cursor.table();
  return references === undefined ? UNKNOWN : clause(references);
}

/** What a column's own definition adds beside the column. */
function besideColumn(column: string, definition: readonly Token[]): readonly Clause[] {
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
    } else if (cursor.isAt("REFERENCES")) {
      clauses.push(pointing(cursor, (references) => ({ does: "nothing", references })));
    } else {
      cursor.skip();
    }
  }
  return clauses;
}

function listed<Item>(item: Item | null | undefined): readonly Item[] {
  return item === undefined || item === null ? [] : [item];
}

/**
 * One element between the parentheses of a `CREATE TABLE`, which is also what
 * follows an `ADD` and what `SHOW CREATE TABLE` prints a line of.
 */
export function elementOf(tokens: readonly Token[]): readonly Clause[] {
  const cursor = new Cursor(tokens);
  let symbol: string | undefined;
  if (cursor.takes("CONSTRAINT") !== undefined) {
    symbol = cursor.isAt("PRIMARY", "UNIQUE", "FOREIGN", "CHECK") ? undefined : cursor.name();
  }
  switch (
    cursor.takes("PRIMARY", "UNIQUE", "FULLTEXT", "SPATIAL", "INDEX", "KEY", "FOREIGN", "CHECK")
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
      return [
        pointing(cursor, (references) =>
          symbol === undefined
            ? { does: "unnamed", what: "foreign key", references }
            : { does: "add", what: "foreign key", name: symbol, parts, references },
        ),
      ];
    }
    case "CHECK":
      return symbol === undefined
        ? [{ does: "unnamed", what: "check" }]
        : [{ does: "add", what: "check", name: symbol, parts: [] }];
    case undefined: {
      const name = cursor.name();
      if (name === undefined) return [UNKNOWN];
      return [
        { does: "add", what: "column", name, parts: [] },
        ...besideColumn(name, cursor.rest()),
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

function addedBy(cursor: Cursor): readonly Clause[] {
  cursor.takes("COLUMN");
  if (cursor.isAt("PARTITION")) return [UNKNOWN];
  if (!cursor.isAtGroup()) return elementOf(cursor.rest());
  return cutAt(cursor.group(), ",").flatMap(elementOf);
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
    case "COLUMN":
    case undefined:
      return named(cursor.name(), drop("column"));
  }
}

function modifiedBy(cursor: Cursor): readonly Clause[] {
  cursor.takes("COLUMN");
  return named(cursor.name(), (name) => [
    { does: "change", what: "column", name },
    ...besideColumn(name, cursor.rest()),
  ]);
}

function changedBy(cursor: Cursor): readonly Clause[] {
  cursor.takes("COLUMN");
  return named(cursor.name(), (name) =>
    named(cursor.name(), (to) => [
      isSameName(name, to)
        ? { does: "change", what: "column", name }
        : { does: "rename", what: "column", name, to },
      ...besideColumn(to, cursor.rest()),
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
    case "COLUMN":
    case undefined:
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

/** Where a demand is made twice, MySQL goes by the last. */
function demandsOf(options: readonly Token[]): Demands {
  const demanded = (word: string): string | null => {
    const at = options.findLastIndex((token) => keyword(token) === word);
    if (at === -1) return null;
    return keyword(options[isMark(options[at + 1], "=") ? at + 2 : at + 1]);
  };
  return { algorithm: demanded("ALGORITHM"), lock: demanded("LOCK") };
}

function alterOf(table: TableName, clauses: readonly (readonly Token[])[]): Structure {
  const found: Clause[] = [];
  let to: TableName | null = null;
  const options: Token[] = [];
  for (const tokens of clauses) {
    const cursor = new Cursor(tokens);
    switch (
      cursor.takes("ADD", "DROP", "MODIFY", "CHANGE", "ALTER", "RENAME", "ALGORITHM", "LOCK")
    ) {
      case "ADD":
        found.push(...addedBy(cursor));
        break;
      case "DROP":
        found.push(...droppedBy(cursor));
        break;
      case "MODIFY":
        found.push(...modifiedBy(cursor));
        break;
      case "CHANGE":
        found.push(...changedBy(cursor));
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
        to = cursor.table() ?? null;
        if (to === null) found.push(UNKNOWN);
        break;
      }
      case "ALGORITHM":
      case "LOCK":
        options.push(...tokens);
        break;
      case undefined:
        found.push(UNKNOWN);
    }
  }
  const demands = demandsOf(options);
  return { does: "alter", by: "ALTER TABLE", table, to, clauses: found, demands };
}

function takesExists(cursor: Cursor): boolean {
  if (cursor.takes("IF") === undefined) return false;
  cursor.takes("NOT");
  return cursor.takes("EXISTS") !== undefined;
}

function createOf(cursor: Cursor): Structure {
  if (cursor.takes("TABLE") === undefined) {
    cursor.takes("UNIQUE", "FULLTEXT", "SPATIAL");
    cursor.takes("INDEX");
    const name = cursor.name();
    if (cursor.takes("USING") !== undefined) cursor.name();
    cursor.takes("ON");
    const table = cursor.table();
    if (name === undefined || table === undefined) return { does: "unknown" };
    const parts = partsOf(cursor.group());
    const clauses: readonly Clause[] = [{ does: "add", what: "key", name, parts }];
    const demands = demandsOf(cursor.rest());
    return { does: "alter", by: "CREATE INDEX", table, to: null, clauses, demands };
  }
  const isConditional = takesExists(cursor);
  const table = cursor.table();
  if (table === undefined) return { does: "unknown" };
  const body = cursor.isAtGroup() ? cursor.group() : cursor.rest();
  const source = new Cursor(body);
  const like = source.takes("LIKE") === undefined ? null : (source.table() ?? null);
  const clauses = like === null ? cutAt(body, ",").flatMap(elementOf) : [];
  return { does: "create", table, like, clauses, isConditional };
}

function dropOf(cursor: Cursor): Structure {
  if (cursor.takes("INDEX") !== undefined) {
    const name = cursor.name();
    cursor.takes("ON");
    const table = cursor.table();
    if (name === undefined || table === undefined) return { does: "unknown" };
    const clauses: readonly Clause[] = [{ does: "drop", what: "key", name }];
    const demands = demandsOf(cursor.rest());
    return { does: "alter", by: "DROP INDEX", table, to: null, clauses, demands };
  }
  cursor.takes("TABLE", "TABLES");
  const isConditional = takesExists(cursor);
  const tables = cutAt(cursor.rest(), ",").flatMap((one) => listed(new Cursor(one).table()));
  return { does: "drop", tables, isConditional };
}

function renameOf(cursor: Cursor): Structure {
  cursor.takes("TABLE", "TABLES");
  const pairs: { from: TableName; to: TableName }[] = [];
  for (const pair of cutAt(cursor.rest(), ",")) {
    const one = new Cursor(pair);
    const from = one.table();
    one.takes("TO");
    const to = one.table();
    if (from === undefined || to === undefined) return { does: "unknown" };
    pairs.push({ from, to });
  }
  return { does: "rename", pairs };
}

/** What a statement of the kind "structure" says. */
export function structureOf(tokens: readonly Token[]): Structure {
  const cursor = new Cursor(tokens);
  switch (cursor.takes("CREATE", "DROP", "RENAME", "ALTER")) {
    case "CREATE":
      return createOf(cursor);
    case "DROP":
      return dropOf(cursor);
    case "RENAME":
      return renameOf(cursor);
    case "ALTER":
    case undefined: {
      cursor.takes("TABLE");
      const table = cursor.table();
      if (table === undefined) return { does: "unknown" };
      return alterOf(table, cutAt(cursor.rest(), ","));
    }
  }
}
