import { hashOf } from "./hash.ts";
import { cutAt, isMark, keyword, nameIn, render, tokensOf, withDepth } from "./lexer.ts";
import type { Token } from "./lexer.ts";
import { elementOf, pointedAt } from "./structure.ts";
import type { What } from "./structure.ts";

/** One table as `SHOW CREATE TABLE` prints it, without the counter of `AUTO_INCREMENT`. */
export interface Table {
  readonly text: string;
  readonly hash: string;
  readonly engine: string;
  /** The tables its foreign keys point at. */
  readonly references: readonly string[];
}

/**
 * One line of a table's definition. What stands after the last parenthesis is
 * one line, its options, and so is a line of a shape nobody here knows, since
 * no statement accounts for a change of either.
 */
export interface Line {
  readonly what: What | "options";
  readonly name: string;
  readonly text: string;
  /** Every name the line holds, its own among them, in small letters. */
  readonly names: ReadonlySet<string>;
}

interface Parts {
  readonly elements: readonly (readonly Token[])[];
  readonly options: readonly Token[];
}

function partsOf(createTable: string): Parts {
  const placed = withDepth(tokensOf(createTable));
  const open = placed.findIndex(({ token }) => isMark(token, "("));
  const close = placed.findIndex(({ token, depth }) => depth === 1 && isMark(token, ")"));
  const tokens = placed.map(({ token }) => token);
  return { elements: cutAt(tokens.slice(open + 1, close), ","), options: tokens.slice(close + 1) };
}

/**
 * The counter says how many values the table has handed out, which every insert
 * moves, so it is cut from the options. The word inside a column's line, a
 * comment or a default stays.
 */
export function tableOf(createTable: string): Table {
  const { elements, options } = partsOf(createTable);
  const at = options.findIndex((token) => keyword(token) === "AUTO_INCREMENT");
  const [counter, , value] = at === -1 ? [] : options.slice(at);
  const text =
    counter === undefined || value === undefined
      ? createTable
      : createTable.slice(0, counter.start) + createTable.slice(value.end).trimStart();
  const engine = nameIn(options[options.findIndex((token) => keyword(token) === "ENGINE") + 2]);
  const references = pointedAt(elements.flatMap(elementOf)).map(({ name }) => name);
  return { text, hash: hashOf(text), engine: engine ?? "", references };
}

export function linesOf(text: string): readonly Line[] {
  const { elements, options } = partsOf(text);
  const lines = elements.map((tokens): Line => {
    const [first] = elementOf(tokens);
    const { what, name } = first?.does === "add" ? first : ({ what: "options", name: "" } as const);
    const names = tokens.flatMap((token) => (token.kind === "name" ? (nameIn(token) ?? []) : []));
    return {
      what,
      name,
      text: render(tokens),
      names: new Set([name, ...names].map((each) => each.toLowerCase())),
    };
  });
  return [...lines, { what: "options", name: "", text: render(options), names: new Set() }];
}
