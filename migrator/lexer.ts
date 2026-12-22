/**
 * The one place that reads SQL text. It knows MySQL's quotes and comments and
 * nothing of its grammar; everything that asks what a statement says asks for
 * these tokens. Under MySQL 8's default `sql_mode`, which the runner sets, a
 * double quote opens a string and never a name.
 */

type TokenKind =
  /** A keyword, a name without quotes, or a number. */
  | "word"
  /** A name in backticks. */
  | "name"
  | "string"
  /** `/*! … *\/`, which MySQL runs. */
  | "executable"
  /** `/*+ … *\/`, which MySQL reads as an optimizer hint. */
  | "hint"
  /** Any other single character. */
  | "mark"
  | "breakpoint";

export interface Token {
  readonly kind: TokenKind;
  /** As it was written, quotes included. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** White space or a comment stood in front of it. */
  readonly spaced: boolean;
}

/** The line some generators write between two statements. `-->` opens no comment in MySQL. */
const BREAKPOINT = "--> statement-breakpoint";

/** Some editors write it in front of a file, and it is no part of the first word. */
const BYTE_ORDER_MARK = "\uFEFF";

const SPACES = new Set([" ", "\t", "\n", "\v", "\f", "\r"]);

function isWordCharacter(character: string): boolean {
  return (
    (character >= "a" && character <= "z") ||
    (character >= "A" && character <= "Z") ||
    (character >= "0" && character <= "9") ||
    character === "_" ||
    character === "$" ||
    character >= "\u0080"
  );
}

/** Two dashes open a comment only before white space, a control character or the end. */
function opensDashComment(sql: string, at: number): boolean {
  if (!sql.startsWith("--", at)) return false;
  const next = sql.charAt(at + 2);
  return next <= " " || next === "\u007F";
}

export function lineAt(sql: string, offset: number): number {
  let line = 1;
  for (let at = sql.indexOf("\n"); at !== -1 && at < offset; at = sql.indexOf("\n", at + 1)) line++;
  return line;
}

function quotedEnd(sql: string, start: number): number {
  const quote = sql.charAt(start);
  let at = start + 1;
  while (at < sql.length) {
    const character = sql.charAt(at);
    if (character === "\\" && quote !== "`") at += 2;
    else if (character !== quote) at += 1;
    else if (sql.charAt(at + 1) === quote) at += 2;
    else return at + 1;
  }
  throw new Error(`the quote ${quote} on line ${lineAt(sql, start)} is never closed`);
}

function commentEnd(sql: string, start: number): number {
  const end = sql.indexOf("*/", start + 2);
  if (end === -1) throw new Error(`the comment on line ${lineAt(sql, start)} is never closed`);
  return end + 2;
}

/** The inside of an executable comment is SQL, so a `*\/` in one of its quotes does not end it. */
function executableEnd(sql: string, start: number): number {
  let at = start + 3;
  while (at < sql.length) {
    const character = sql.charAt(at);
    if (sql.startsWith("*/", at)) return at + 2;
    if (sql.startsWith("/*", at)) at = commentEnd(sql, at);
    else if (character === "'" || character === '"' || character === "`") at = quotedEnd(sql, at);
    else at += 1;
  }
  throw new Error(`the comment on line ${lineAt(sql, start)} is never closed`);
}

/** Where the comment at `at` ends, or `at` itself where none starts there that MySQL skips. */
function pastComment(sql: string, at: number): number {
  if (sql.startsWith("/*!", at) || sql.startsWith("/*+", at)) return at;
  if (sql.charAt(at) === "#" || opensDashComment(sql, at)) {
    const newline = sql.indexOf("\n", at);
    return newline === -1 ? sql.length : newline;
  }
  return sql.startsWith("/*", at) ? commentEnd(sql, at) : at;
}

function tokenAt(sql: string, at: number): { readonly kind: TokenKind; readonly end: number } {
  if (sql.startsWith(BREAKPOINT, at)) return { kind: "breakpoint", end: at + BREAKPOINT.length };
  if (sql.startsWith("/*!", at)) return { kind: "executable", end: executableEnd(sql, at) };
  if (sql.startsWith("/*+", at)) return { kind: "hint", end: commentEnd(sql, at) };
  const character = sql.charAt(at);
  if (character === "`") return { kind: "name", end: quotedEnd(sql, at) };
  if (character === "'" || character === '"') return { kind: "string", end: quotedEnd(sql, at) };
  if (!isWordCharacter(character)) return { kind: "mark", end: at + 1 };
  let end = at + 1;
  while (end < sql.length && isWordCharacter(sql.charAt(end))) end += 1;
  return { kind: "word", end };
}

export function tokensOf(sql: string): readonly Token[] {
  const tokens: Token[] = [];
  let at = sql.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK.length : 0;
  let spaced = false;
  while (at < sql.length) {
    if (SPACES.has(sql.charAt(at))) {
      at += 1;
      spaced = true;
      continue;
    }
    const past = pastComment(sql, at);
    if (past > at) {
      at = past;
      spaced = true;
      continue;
    }
    const { kind, end } = tokenAt(sql, at);
    tokens.push({ kind, text: sql.slice(at, end), start: at, end, spaced });
    at = end;
    spaced = false;
  }
  return tokens;
}

/** The tokens as one line of SQL, with one space wherever white space or a comment stood. */
export function render(tokens: readonly Token[]): string {
  return tokens
    .map(({ text, spaced }, index) => (spaced && index > 0 ? ` ${text}` : text))
    .join("");
}

/** The keyword a token is, in capitals; the empty text for anything but a word. */
export function keyword(token: Token | undefined): string {
  return token?.kind === "word" ? token.text.toUpperCase() : "";
}

export function isMark(token: Token | undefined, mark: string): boolean {
  return token?.kind === "mark" && token.text === mark;
}

/** The name a token spells, or nothing where it is no name. */
export function nameIn(token: Token | undefined): string | undefined {
  if (token?.kind === "word") return token.text;
  return token?.kind === "name" ? token.text.slice(1, -1).replaceAll("``", "`") : undefined;
}

/** The tokens cut at every `mark` that stands outside parentheses. */
export function cutAt(tokens: readonly Token[], mark: string): readonly (readonly Token[])[] {
  const parts: Token[][] = [];
  let part: Token[] = [];
  for (const { token, depth } of withDepth(tokens)) {
    if (depth === 0 && isMark(token, mark)) {
      parts.push(part);
      part = [];
    } else {
      part.push(token);
    }
  }
  return [...parts, part];
}

/** Each token with the number of parentheses open around it; a parenthesis counts as inside itself. */
export function withDepth(
  tokens: readonly Token[],
): readonly { readonly token: Token; readonly depth: number }[] {
  let open = 0;
  return tokens.map((token) => {
    if (isMark(token, "(")) open += 1;
    const depth = open;
    if (isMark(token, ")")) open -= 1;
    return { token, depth };
  });
}

/** The keywords that stand outside parentheses. */
export function outerKeywords(tokens: readonly Token[]): readonly string[] {
  return withDepth(tokens)
    .filter(({ token, depth }) => depth === 0 && token.kind === "word")
    .map(({ token }) => keyword(token));
}
