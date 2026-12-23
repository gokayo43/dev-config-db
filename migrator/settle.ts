import { linesOf } from "./definition.ts";
import type { Line, Table } from "./definition.ts";
import type { Unit } from "./file.ts";
import { hashOf } from "./hash.ts";
import { isSameName, tablesOf } from "./structure.ts";
import type { Clause, Structure, What } from "./structure.ts";

/** Every table of the database, by name. The runner's own is left out. */
export type Reading = ReadonlyMap<string, Table>;

/** What the record keeps of the reading before a unit: whole texts where the unit may change them. */
export interface Before {
  readonly texts: ReadonlyMap<string, string>;
  readonly hashes: ReadonlyMap<string, string>;
}

export type Verdict = "did not happen" | "happened" | "cannot tell";

export interface CutOff {
  /** The unit with that number in the file as it is now. */
  readonly unit: Unit;
  /** What the record says the unit's text was. */
  readonly hash: string;
  /** The file was written before `check` existed, so nothing says its statements show. */
  readonly isUnchecked: boolean;
  readonly before: Before | null;
  readonly now: Reading;
}

/** The tables a statement names in a table's place, and those tied to one of them by a foreign key. */
export function touchedBy(structure: Structure, reading: Reading): ReadonlySet<string> {
  const named = new Set(tablesOf(structure).map(({ name }) => name));
  const touched = new Set(named);
  for (const [name, { references }] of reading) {
    if (named.has(name)) for (const parent of references) touched.add(parent);
    else if (references.some((parent) => named.has(parent))) touched.add(name);
  }
  return touched;
}

export function beforeOf(reading: Reading, touched: ReadonlySet<string>): Before {
  const texts = new Map<string, string>();
  const hashes = new Map<string, string>();
  for (const [name, { text, hash }] of reading) {
    if (touched.has(name)) texts.set(name, text);
    else hashes.set(name, hash);
  }
  return { texts, hashes };
}

export function differing({ texts, hashes }: Before, now: Reading): readonly string[] {
  const was = new Map(hashes);
  for (const [name, text] of texts) was.set(name, hashOf(text));
  return [...new Set([...was.keys(), ...now.keys()])]
    .filter((name) => was.get(name) !== now.get(name)?.hash)
    .toSorted();
}

/**
 * The table each name now stands for, by its name before, or nothing where the
 * statement cannot have made these names. A table that is new stands for none.
 */
function originsAfter(
  act: Structure,
  names: Iterable<string>,
): ReadonlyMap<string, string | null> | undefined {
  const origins = new Map<string, string | null>([...names].map((name) => [name, name]));
  const pairs = act.does === "rename" ? act.pairs : [];
  const moves = act.does === "alter" && act.to !== null ? [{ from: act.table, to: act.to }] : pairs;
  for (const { from, to } of moves) {
    const origin = origins.get(from.name);
    origins.delete(from.name);
    if (origin === undefined || origins.has(to.name)) return undefined;
    origins.set(to.name, origin);
  }
  if (act.does === "create") {
    if (origins.has(act.table.name)) return undefined;
    origins.set(act.table.name, null);
  }
  if (act.does === "drop") for (const { name } of act.tables) origins.delete(name);
  return origins;
}

function find(lines: readonly Line[], what: What, name: string): Line | undefined {
  return lines.find((line) => line.what === what && isSameName(line.name, name));
}

type Named = Extract<Clause, { readonly name: string }>;

/**
 * What a clause is about. `CONSTRAINT` is what had that name before. An index
 * may have a foreign key's name and stays when that is dropped, so it is the
 * last thing the name is taken for.
 */
function subjectOf({ what, name }: Named, was: readonly Line[]): What | undefined {
  if (what !== "constraint") return what;
  const kinds: readonly What[] = ["foreign key", "check", "key"];
  return kinds.find((kind) => find(was, kind, name) !== undefined);
}

function isShown(
  clause: Clause,
  clauses: readonly Clause[],
  was: readonly Line[],
  is: readonly Line[],
): boolean {
  if (!("name" in clause)) return false;
  const what = subjectOf(clause, was);
  if (what === undefined) return false;
  const before = find(was, what, clause.name);
  const after = find(is, what, clause.name);
  // One clause drops a thing and another adds one of the same name, which together change it.
  const isReplaced = clauses.some(
    (other) =>
      ((clause.does === "add" && other.does === "drop") ||
        (clause.does === "drop" && other.does === "add")) &&
      subjectOf(other, was) === what &&
      isSameName(other.name, clause.name),
  );
  if (clause.does === "change" || isReplaced) {
    return before !== undefined && after !== undefined && before.text !== after.text;
  }
  if (clause.does === "add") return before === undefined && after !== undefined;
  if (before === undefined || after !== undefined) return false;
  return (
    clause.does === "drop" ||
    (find(was, what, clause.to) === undefined && find(is, what, clause.to) !== undefined)
  );
}

/** The names a statement gives its reader, in small letters. */
interface Said {
  readonly tables: ReadonlySet<string>;
  /** Columns whose own line it changes. A primary key makes its columns NOT NULL. */
  readonly columns: ReadonlySet<string>;
  /** Those, its keys and constraints, and the columns its keys are made of. */
  readonly all: ReadonlySet<string>;
}

function saidBy(act: Structure): Said {
  const tables = new Set<string>();
  const columns = new Set<string>();
  const all = new Set<string>();
  const pairs = act.does === "rename" ? act.pairs : [];
  for (const { from, to } of act.does === "alter" ? [{ from: act.table, to: act.to }] : pairs) {
    if (to !== null) tables.add(from.name.toLowerCase()).add(to.name.toLowerCase());
  }
  if (act.does === "alter") {
    for (const clause of act.clauses) {
      if (!("name" in clause)) continue;
      const names = clause.does === "rename" ? [clause.name, clause.to] : [clause.name];
      const parts = clause.does === "add" ? clause.parts : [];
      const isPrimary = clause.what === "key" && isSameName(clause.name, "PRIMARY");
      for (const name of clause.what === "column" ? names : isPrimary ? parts : []) {
        columns.add(name.toLowerCase());
      }
      for (const name of [...names, ...parts]) all.add(name.toLowerCase());
    }
  }
  return { tables, columns, all };
}

const isMet = (one: ReadonlySet<string>, other: ReadonlySet<string>): boolean =>
  [...one].some((name) => other.has(name));

/** Whether the statement itself accounts for a change of this line. */
function isAccountedFor(line: Line, isAltered: boolean, said: Said): boolean {
  if (line.what === "options") return false;
  if (line.what === "column") return isAltered && said.columns.has(line.name.toLowerCase());
  if (isAltered && isMet(line.names, said.all)) return true;
  return (
    line.what === "foreign key" &&
    (isMet(line.names, said.tables) || isMet(line.names, said.columns))
  );
}

const placeOf = ({ what, name }: Line): string => `${what} ${name.toLowerCase()}`;

/** A constraint MySQL named after its table, `<table>_ibfk_1` or `<table>_chk_1`, is named again when the table is. */
function withoutTable({ what, name, text }: Line, table: string): string {
  const isGenerated =
    (what === "foreign key" && name.startsWith(`${table}_ibfk_`)) ||
    (what === "check" && name.startsWith(`${table}_chk_`));
  return isGenerated ? text.replace(`\`${name}\``, name.slice(table.length)) : text;
}

function tookPlace(
  act: Structure,
  before: Before,
  now: Reading,
  differ: readonly string[],
): boolean {
  const named = new Set(tablesOf(act).map(({ name }) => name));
  if (differ.some((name) => !named.has(name) && !before.texts.has(name))) return false;

  const origins = originsAfter(act, [...before.texts.keys(), ...before.hashes.keys()]);
  if (origins === undefined || origins.size !== now.size) return false;

  const altered = act.does === "alter" ? (act.to ?? act.table).name : undefined;
  const said = saidBy(act);
  for (const [name, origin] of origins) {
    const table = now.get(name);
    if (table === undefined) return false;
    const text = origin === null ? undefined : before.texts.get(origin);
    // A new table has nothing before it, and one kept as a hash alone does not differ.
    if (origin === null || text === undefined) continue;
    const was = linesOf(text);
    const is = linesOf(table.text);
    // By name, because a line may lose the very word that accounts for its change,
    // as an index does when one of its columns is dropped.
    const accounted = new Set(
      [...was, ...is].filter((line) => isAccountedFor(line, name === altered, said)).map(placeOf),
    );
    const kept = (lines: readonly Line[], of: string): string =>
      lines
        .filter((line) => !accounted.has(placeOf(line)))
        .map((line) => withoutTable(line, of))
        .join("\n");
    if (kept(was, origin) !== kept(is, name)) return false;
    if (act.does === "alter" && name === altered) {
      if (act.clauses.length === 0 && act.to === null) return false;
      if (!act.clauses.every((clause) => isShown(clause, act.clauses, was, is))) return false;
    }
  }
  return act.does !== "unknown" && (altered === undefined || origins.has(altered));
}

/** What became of a unit whose runner died while it ran. */
export function settle({ unit, hash, isUnchecked, before, now }: CutOff): Verdict {
  if (unit.hash !== hash) return "cannot tell";
  if (unit.kind === "data") return "did not happen";
  if (unit.kind !== "structure" || before === null) return "cannot tell";
  const differ = differing(before, now);
  if (differ.length === 0) return isUnchecked ? "cannot tell" : "did not happen";
  return tookPlace(unit.structure, before, now, differ) ? "happened" : "cannot tell";
}
