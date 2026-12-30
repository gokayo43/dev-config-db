import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
// .github/actions/_lib/foreign.ts
/**
* Whether there is a mapping here at all. A boundary that cannot say anything
* true about a `null` refuses it rather than reading a field off it.
*/
function isForeign(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Whether there is a list here at all. Its own function because `Array.isArray`
* narrows an `unknown` to `any[]`, and every element read off that is an `any`
* — which is the thing a caller reaching for this is trying to stop having.
*/
function isList(value) {
	return Array.isArray(value);
}
/** Text under `key`, or nothing there. Absent and "not text" are one answer: neither is a string. */
function textAt(node, key) {
	if (!isForeign(node)) return void 0;
	const held = node[key];
	return typeof held === "string" ? held : void 0;
}
/** What was there instead, for a diagnostic that has to say what it refused. */
function kindOf$1(value) {
	if (value === void 0) return "absent";
	if (value === null) return "null";
	if (isList(value)) return "a list";
	return typeof value === "object" ? "an object" : `a ${typeof value}`;
}
// migrator/database.ts
/** The settings that change what `SHOW CREATE TABLE` prints, with the value the runner reads under. */
const PRINTING = [
	["time_zone", "+00:00"],
	["sql_mode", "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION"],
	["sql_quote_show_create", 1],
	["show_create_table_verbosity", 0],
	["show_gipk_in_create_table_and_information_schema", 1]
];
function numberAt(row, key) {
	const value = row?.[key];
	const number = typeof value === "string" ? Number(value) : value;
	if (typeof number === "number" && Number.isFinite(number)) return number;
	throw new Error(`MySQL answered ${kindOf$1(value)} for ${key} rather than a number`);
}
function textIn(row, key) {
	const value = textAt(row, key);
	if (value !== void 0) return value;
	throw new Error(`MySQL answered ${kindOf$1(row?.[key])} for ${key} rather than text`);
}
/** One session on the program's database, and what the runner knows of its settings. */
var Database = class {
	connection;
	#pace;
	/** Nothing has run since the runner set its own values. */
	#isFixed = false;
	constructor(connection, pace) {
		this.connection = connection;
		this.#pace = pace;
		connection.on("error", () => void 0);
	}
	async rows(sql, values = []) {
		const [answer] = await this.connection.query({
			sql,
			values: [...values],
			rowsAsArray: false,
			nestTables: false,
			typeCast: true
		});
		return isList(answer) ? answer.filter(isForeign) : [];
	}
	async run(sql, values = []) {
		await this.rows(sql, values);
	}
	async #set(settings) {
		await this.run(`SET ${settings.map(([setting]) => `SESSION ${setting} = ?`).join(", ")}`, settings.map(([, value]) => value));
	}
	/** The values every file starts from. */
	async fix() {
		if (this.#isFixed) return;
		await this.#set([
			...PRINTING,
			["foreign_key_checks", 1],
			["last_insert_id", 0],
			["lock_wait_timeout", this.#pace.waitSeconds],
			["innodb_lock_wait_timeout", this.#pace.waitSeconds],
			["autocommit", 1]
		]);
		this.#isFixed = true;
	}
	/** A statement of a file, or a question of the program's own, may have set the session. */
	stray() {
		this.#isFixed = false;
	}
	/** Runs `read` under the runner's own printing values, and puts back what the file had set. */
	async printing(read) {
		if (this.#isFixed) return await read();
		const [had] = await this.rows(`SELECT ${PRINTING.map(([setting]) => `@@SESSION.${setting} AS ${setting}`).join(", ")}`);
		const back = PRINTING.map(([setting, value]) => [setting, typeof value === "number" ? numberAt(had, setting) : textIn(had, setting)]);
		await this.#set(PRINTING);
		try {
			return await read();
		} finally {
			await this.#set(back);
		}
	}
	/**
	* Ends the session. The lock is let go first, because MySQL takes a moment to
	* notice a closed connection and the next runner would wait for it.
	*/
	async close() {
		try {
			await this.run("DO RELEASE_ALL_LOCKS()");
		} catch {
			this.connection.destroy();
			return;
		}
		await this.connection.end();
	}
};
/** What MySQL answers about the session or the server rather than about the statement. */
const GONE = /* @__PURE__ */ new Set([
	1040,
	1053,
	1152,
	1159,
	1161,
	1203,
	1226,
	3169,
	4031
]);
/** What MySQL answers where somebody else held what the statement needed. */
const BUSY = /* @__PURE__ */ new Set([
	1205,
	1213,
	1799
]);
/** Set by mysql2 on a handshake that failed for good, which a second try would not mend. */
const isHandshake = (code) => typeof code === "string" && (code.startsWith("HANDSHAKE_") || code.startsWith("AUTH_"));
function faultOf(error) {
	const message = error instanceof Error ? error.message : String(error);
	const { errno, code, fatal } = isForeign(error) ? error : {};
	if (typeof errno === "number" && errno >= 1e3) return GONE.has(errno) ? {
		errno: null,
		message,
		isLost: true,
		isBusy: false
	} : {
		errno,
		message,
		isLost: false,
		isBusy: BUSY.has(errno)
	};
	return {
		errno: null,
		message,
		isLost: fatal === true && !isHandshake(code),
		isBusy: false
	};
}
// migrator/lexer.ts
/** The line some generators write between two statements. `-->` opens no comment in MySQL. */
const BREAKPOINT = "--> statement-breakpoint";
/** Some editors write it in front of a file, and it is no part of the first word. */
const BYTE_ORDER_MARK = "﻿";
const SPACES = /* @__PURE__ */ new Set([
	" ",
	"	",
	"\n",
	"\v",
	"\f",
	"\r"
]);
function isWordCharacter(character) {
	return character >= "a" && character <= "z" || character >= "A" && character <= "Z" || character >= "0" && character <= "9" || character === "_" || character === "$" || character >= "";
}
/** Two dashes open a comment only before white space, a control character or the end. */
function opensDashComment(sql, at) {
	if (!sql.startsWith("--", at)) return false;
	const next = sql.charAt(at + 2);
	return next <= " " || next === "";
}
function lineAt(sql, offset) {
	let line = 1;
	for (let at = sql.indexOf("\n"); at !== -1 && at < offset; at = sql.indexOf("\n", at + 1)) line++;
	return line;
}
function quotedEnd(sql, start) {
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
function commentEnd(sql, start) {
	const end = sql.indexOf("*/", start + 2);
	if (end === -1) throw new Error(`the comment on line ${lineAt(sql, start)} is never closed`);
	return end + 2;
}
/** The inside of an executable comment is SQL, so a `*\/` in one of its quotes does not end it. */
function executableEnd(sql, start) {
	let at = start + 3;
	while (at < sql.length) {
		const character = sql.charAt(at);
		if (sql.startsWith("*/", at)) return at + 2;
		if (sql.startsWith("/*", at)) at = commentEnd(sql, at);
		else if (character === "'" || character === "\"" || character === "`") at = quotedEnd(sql, at);
		else at += 1;
	}
	throw new Error(`the comment on line ${lineAt(sql, start)} is never closed`);
}
/** Where the comment at `at` ends, or `at` itself where none starts there that MySQL skips. */
function pastComment(sql, at) {
	if (sql.startsWith("/*!", at) || sql.startsWith("/*+", at)) return at;
	if (sql.charAt(at) === "#" || opensDashComment(sql, at)) {
		const newline = sql.indexOf("\n", at);
		return newline === -1 ? sql.length : newline;
	}
	return sql.startsWith("/*", at) ? commentEnd(sql, at) : at;
}
function tokenAt(sql, at) {
	if (sql.startsWith(BREAKPOINT, at)) return {
		kind: "breakpoint",
		end: at + 24
	};
	if (sql.startsWith("/*!", at)) return {
		kind: "executable",
		end: executableEnd(sql, at)
	};
	if (sql.startsWith("/*+", at)) return {
		kind: "hint",
		end: commentEnd(sql, at)
	};
	const character = sql.charAt(at);
	if (character === "`") return {
		kind: "name",
		end: quotedEnd(sql, at)
	};
	if (character === "'" || character === "\"") return {
		kind: "string",
		end: quotedEnd(sql, at)
	};
	if (!isWordCharacter(character)) return {
		kind: "mark",
		end: at + 1
	};
	let end = at + 1;
	while (end < sql.length && isWordCharacter(sql.charAt(end))) end += 1;
	return {
		kind: "word",
		end
	};
}
function tokensOf(sql) {
	const tokens = [];
	let at = sql.startsWith(BYTE_ORDER_MARK) ? 1 : 0;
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
		tokens.push({
			kind,
			text: sql.slice(at, end),
			start: at,
			end,
			spaced
		});
		at = end;
		spaced = false;
	}
	return tokens;
}
/** The tokens as one line of SQL, with one space wherever white space or a comment stood. */
function render(tokens) {
	return tokens.map(({ text, spaced }, index) => spaced && index > 0 ? ` ${text}` : text).join("");
}
/** The keyword a token is, in capitals; the empty text for anything but a word. */
function keyword(token) {
	return token?.kind === "word" ? token.text.toUpperCase() : "";
}
function isMark(token, mark) {
	return token?.kind === "mark" && token.text === mark;
}
/** The name a token spells, or nothing where it is no name. */
function nameIn(token) {
	if (token?.kind === "word") return token.text;
	return token?.kind === "name" ? token.text.slice(1, -1).replaceAll("``", "`") : void 0;
}
/** The tokens cut at every `mark` that stands outside parentheses. */
function cutAt(tokens, mark) {
	const parts = [];
	let part = [];
	for (const { token, depth } of withDepth(tokens)) if (depth === 0 && isMark(token, mark)) {
		parts.push(part);
		part = [];
	} else part.push(token);
	return [...parts, part];
}
/** Each token with the number of parentheses open around it; a parenthesis counts as inside itself. */
function withDepth(tokens) {
	let open = 0;
	return tokens.map((token) => {
		if (isMark(token, "(")) open += 1;
		const depth = open;
		if (isMark(token, ")")) open -= 1;
		return {
			token,
			depth
		};
	});
}
/** The keywords that stand outside parentheses. */
function outerKeywords(tokens) {
	return withDepth(tokens).filter(({ token, depth }) => depth === 0 && token.kind === "word").map(({ token }) => keyword(token));
}
// migrator/hash.ts
function hashOf(text) {
	return createHash("sha256").update(text).digest("hex");
}
// migrator/structure.ts
/** The name MySQL gives every primary key. */
const PRIMARY = "PRIMARY";
const UNKNOWN = { does: "unknown" };
/** The tables these clauses point at with a `REFERENCES`. */
function pointedAt(clauses) {
	return clauses.flatMap((clause) => "references" in clause ? [clause.references] : []);
}
/** Every table a statement names in a table's place. */
function tablesOf(structure) {
	switch (structure.does) {
		case "create": return [
			structure.table,
			...listed(structure.like),
			...pointedAt(structure.clauses)
		];
		case "drop": return structure.tables;
		case "rename": return structure.pairs.flatMap(({ from, to }) => [from, to]);
		case "alter": return [
			structure.table,
			...listed(structure.to),
			...pointedAt(structure.clauses)
		];
		case "unknown": return [];
	}
}
/** The tokens of one statement or one clause, taken from the front. */
var Cursor = class {
	#tokens;
	#at = 0;
	constructor(tokens) {
		this.#tokens = tokens;
	}
	/** The next word, taken, where it is one of these. */
	takes(...words) {
		const here = keyword(this.#tokens[this.#at]);
		const word = words.find((each) => each === here);
		if (word !== void 0) this.#at += 1;
		return word;
	}
	isAt(...words) {
		return words.includes(keyword(this.#tokens[this.#at]));
	}
	isAtGroup() {
		return isMark(this.#tokens[this.#at], "(");
	}
	name() {
		const name = nameIn(this.#tokens[this.#at]);
		if (name !== void 0) this.#at += 1;
		return name;
	}
	table() {
		const first = this.name();
		if (first === void 0 || !isMark(this.#tokens[this.#at], ".")) return first === void 0 ? void 0 : {
			name: first,
			isQualified: false
		};
		this.#at += 1;
		const last = this.name();
		return last === void 0 ? void 0 : {
			name: last,
			isQualified: true
		};
	}
	/** What stands between the parenthesis here and the one that closes it. */
	group() {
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
	skip() {
		this.#at += 1;
	}
	rest() {
		return this.#tokens.slice(this.#at);
	}
};
/** The columns a key is made of. A part that is an expression names none. */
function partsOf$1(group) {
	return cutAt(group, ",").flatMap((part) => nameIn(part[0]) ?? []);
}
/** A key from its own name on. `symbol` is the name a `CONSTRAINT` in front gave it. */
function keyOf(cursor, symbol) {
	const own = cursor.isAtGroup() || cursor.isAt("USING") ? void 0 : cursor.name();
	if (cursor.takes("USING") !== void 0) cursor.name();
	const parts = partsOf$1(cursor.group());
	const name = own ?? symbol;
	return name === void 0 ? {
		does: "unnamed",
		what: "key"
	} : {
		does: "add",
		what: "key",
		name,
		parts
	};
}
/** A foreign key from its `REFERENCES` on, by what the statement calls it. */
function pointing(cursor, clause) {
	const references = cursor.takes("REFERENCES") === void 0 ? void 0 : cursor.table();
	return references === void 0 ? UNKNOWN : clause(references);
}
/** What a column's own definition adds beside the column. */
function besideColumn(column, definition) {
	const clauses = [];
	const cursor = new Cursor(definition);
	let symbol;
	while (cursor.rest().length > 0) if (cursor.isAtGroup()) cursor.group();
	else if (cursor.takes("CONSTRAINT") !== void 0) symbol = cursor.isAt("CHECK") ? void 0 : cursor.name();
	else if (cursor.takes("CHECK") !== void 0) {
		clauses.push(symbol === void 0 ? {
			does: "unnamed",
			what: "check"
		} : {
			does: "add",
			what: "check",
			name: symbol,
			parts: []
		});
		symbol = void 0;
	} else if (cursor.takes("UNIQUE", "SERIAL") !== void 0) {
		cursor.takes("KEY");
		clauses.push({
			does: "unnamed",
			what: "key"
		});
	} else if (cursor.takes("PRIMARY", "KEY") !== void 0) {
		cursor.takes("KEY");
		clauses.push({
			does: "add",
			what: "key",
			name: PRIMARY,
			parts: [column]
		});
	} else if (cursor.isAt("REFERENCES")) clauses.push(pointing(cursor, (references) => ({
		does: "nothing",
		references
	})));
	else cursor.skip();
	return clauses;
}
function listed(item) {
	return item === void 0 || item === null ? [] : [item];
}
/**
* One element between the parentheses of a `CREATE TABLE`, which is also what
* follows an `ADD` and what `SHOW CREATE TABLE` prints a line of.
*/
function elementOf(tokens) {
	const cursor = new Cursor(tokens);
	let symbol;
	if (cursor.takes("CONSTRAINT") !== void 0) symbol = cursor.isAt("PRIMARY", "UNIQUE", "FOREIGN", "CHECK") ? void 0 : cursor.name();
	switch (cursor.takes("PRIMARY", "UNIQUE", "FULLTEXT", "SPATIAL", "INDEX", "KEY", "FOREIGN", "CHECK")) {
		case "PRIMARY":
			cursor.takes("KEY");
			if (cursor.takes("USING") !== void 0) cursor.name();
			return [{
				does: "add",
				what: "key",
				name: PRIMARY,
				parts: partsOf$1(cursor.group())
			}];
		case "UNIQUE":
		case "FULLTEXT":
		case "SPATIAL":
			cursor.takes("INDEX", "KEY");
			return [keyOf(cursor, symbol)];
		case "INDEX":
		case "KEY": return [keyOf(cursor, symbol)];
		case "FOREIGN": {
			cursor.takes("KEY");
			if (!cursor.isAtGroup()) cursor.name();
			const parts = partsOf$1(cursor.group());
			return [pointing(cursor, (references) => symbol === void 0 ? {
				does: "unnamed",
				what: "foreign key",
				references
			} : {
				does: "add",
				what: "foreign key",
				name: symbol,
				parts,
				references
			})];
		}
		case "CHECK": return symbol === void 0 ? [{
			does: "unnamed",
			what: "check"
		}] : [{
			does: "add",
			what: "check",
			name: symbol,
			parts: []
		}];
		case void 0: {
			const name = cursor.name();
			if (name === void 0) return [UNKNOWN];
			return [{
				does: "add",
				what: "column",
				name,
				parts: []
			}, ...besideColumn(name, cursor.rest())];
		}
	}
}
function named(name, clause) {
	return name === void 0 ? [UNKNOWN] : [clause(name)].flat();
}
function addedBy(cursor) {
	cursor.takes("COLUMN");
	if (cursor.isAt("PARTITION")) return [UNKNOWN];
	if (!cursor.isAtGroup()) return elementOf(cursor.rest());
	return cutAt(cursor.group(), ",").flatMap(elementOf);
}
function droppedBy(cursor) {
	const drop = (what) => (name) => ({
		does: "drop",
		what,
		name
	});
	switch (cursor.takes("PARTITION", "PRIMARY", "INDEX", "KEY", "FOREIGN", "CHECK", "CONSTRAINT", "COLUMN")) {
		case "PARTITION": return [UNKNOWN];
		case "PRIMARY": return [drop("key")(PRIMARY)];
		case "INDEX":
		case "KEY": return named(cursor.name(), drop("key"));
		case "FOREIGN":
			cursor.takes("KEY");
			return named(cursor.name(), drop("foreign key"));
		case "CHECK": return named(cursor.name(), drop("check"));
		case "CONSTRAINT": return named(cursor.name(), drop("constraint"));
		case "COLUMN":
		case void 0: return named(cursor.name(), drop("column"));
	}
}
function modifiedBy(cursor) {
	cursor.takes("COLUMN");
	return named(cursor.name(), (name) => [{
		does: "change",
		what: "column",
		name
	}, ...besideColumn(name, cursor.rest())]);
}
function changedBy(cursor) {
	cursor.takes("COLUMN");
	return named(cursor.name(), (name) => named(cursor.name(), (to) => [isSameName(name, to) ? {
		does: "change",
		what: "column",
		name
	} : {
		does: "rename",
		what: "column",
		name,
		to
	}, ...besideColumn(to, cursor.rest())]));
}
function alteredBy(cursor) {
	const change = (what) => (name) => ({
		does: "change",
		what,
		name
	});
	switch (cursor.takes("INDEX", "CHECK", "CONSTRAINT", "COLUMN")) {
		case "INDEX": return named(cursor.name(), change("key"));
		case "CHECK": return named(cursor.name(), change("check"));
		case "CONSTRAINT": return named(cursor.name(), change("constraint"));
		case "COLUMN":
		case void 0: return named(cursor.name(), change("column"));
	}
}
function renamedIn(cursor, what) {
	return named(cursor.name(), (name) => {
		cursor.takes("TO");
		return named(cursor.name(), (to) => ({
			does: "rename",
			what,
			name,
			to
		}));
	});
}
/** Names of columns, indexes and constraints are the same in either case. */
function isSameName(one, other) {
	return one.toLowerCase() === other.toLowerCase();
}
/** Where a demand is made twice, MySQL goes by the last. */
function demandsOf(options) {
	const demanded = (word) => {
		const at = options.findLastIndex((token) => keyword(token) === word);
		if (at === -1) return null;
		return keyword(options[isMark(options[at + 1], "=") ? at + 2 : at + 1]);
	};
	return {
		algorithm: demanded("ALGORITHM"),
		lock: demanded("LOCK")
	};
}
function alterOf(table, clauses) {
	const found = [];
	let to = null;
	const options = [];
	for (const tokens of clauses) {
		const cursor = new Cursor(tokens);
		switch (cursor.takes("ADD", "DROP", "MODIFY", "CHANGE", "ALTER", "RENAME", "ALGORITHM", "LOCK")) {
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
				if (what !== void 0) {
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
			case void 0: found.push(UNKNOWN);
		}
	}
	const demands = demandsOf(options);
	return {
		does: "alter",
		by: "ALTER TABLE",
		table,
		to,
		clauses: found,
		demands
	};
}
function takesExists(cursor) {
	if (cursor.takes("IF") === void 0) return false;
	cursor.takes("NOT");
	return cursor.takes("EXISTS") !== void 0;
}
function createOf(cursor) {
	if (cursor.takes("TABLE") === void 0) {
		cursor.takes("UNIQUE", "FULLTEXT", "SPATIAL");
		cursor.takes("INDEX");
		const name = cursor.name();
		if (cursor.takes("USING") !== void 0) cursor.name();
		cursor.takes("ON");
		const table = cursor.table();
		if (name === void 0 || table === void 0) return { does: "unknown" };
		return {
			does: "alter",
			by: "CREATE INDEX",
			table,
			to: null,
			clauses: [{
				does: "add",
				what: "key",
				name,
				parts: partsOf$1(cursor.group())
			}],
			demands: demandsOf(cursor.rest())
		};
	}
	const isConditional = takesExists(cursor);
	const table = cursor.table();
	if (table === void 0) return { does: "unknown" };
	const body = cursor.isAtGroup() ? cursor.group() : cursor.rest();
	const source = new Cursor(body);
	const like = source.takes("LIKE") === void 0 ? null : source.table() ?? null;
	return {
		does: "create",
		table,
		like,
		clauses: like === null ? cutAt(body, ",").flatMap(elementOf) : [],
		isConditional
	};
}
function dropOf(cursor) {
	if (cursor.takes("INDEX") !== void 0) {
		const name = cursor.name();
		cursor.takes("ON");
		const table = cursor.table();
		if (name === void 0 || table === void 0) return { does: "unknown" };
		return {
			does: "alter",
			by: "DROP INDEX",
			table,
			to: null,
			clauses: [{
				does: "drop",
				what: "key",
				name
			}],
			demands: demandsOf(cursor.rest())
		};
	}
	cursor.takes("TABLE", "TABLES");
	const isConditional = takesExists(cursor);
	return {
		does: "drop",
		tables: cutAt(cursor.rest(), ",").flatMap((one) => listed(new Cursor(one).table())),
		isConditional
	};
}
function renameOf(cursor) {
	cursor.takes("TABLE", "TABLES");
	const pairs = [];
	for (const pair of cutAt(cursor.rest(), ",")) {
		const one = new Cursor(pair);
		const from = one.table();
		one.takes("TO");
		const to = one.table();
		if (from === void 0 || to === void 0) return { does: "unknown" };
		pairs.push({
			from,
			to
		});
	}
	return {
		does: "rename",
		pairs
	};
}
/** What a statement of the kind "structure" says. */
function structureOf(tokens) {
	const cursor = new Cursor(tokens);
	switch (cursor.takes("CREATE", "DROP", "RENAME", "ALTER")) {
		case "CREATE": return createOf(cursor);
		case "DROP": return dropOf(cursor);
		case "RENAME": return renameOf(cursor);
		case "ALTER":
		case void 0: {
			cursor.takes("TABLE");
			const table = cursor.table();
			if (table === void 0) return { does: "unknown" };
			return alterOf(table, cutAt(cursor.rest(), ","));
		}
	}
}
// migrator/file.ts
const DATA = /* @__PURE__ */ new Set([
	"INSERT",
	"REPLACE",
	"UPDATE",
	"DELETE"
]);
/** What an earlier statement of the same session left behind, read by calling it. */
const SESSION_CALLS = /* @__PURE__ */ new Set([
	"LAST_INSERT_ID",
	"ROW_COUNT",
	"FOUND_ROWS",
	"CONNECTION_ID"
]);
const LAST_ID = /* @__PURE__ */ new Set(["LAST_INSERT_ID", "IDENTITY"]);
const LAST_COUNT = /* @__PURE__ */ new Set(["ROW_COUNT", "FOUND_ROWS"]);
const SESSION_SETTINGS = /* @__PURE__ */ new Set(["TIME_ZONE", "FOREIGN_KEY_CHECKS"]);
const SESSION_LITERALS = /* @__PURE__ */ new Set([
	"0",
	"1",
	"ON",
	"OFF",
	"TRUE",
	"FALSE",
	"SYSTEM",
	"DEFAULT"
]);
/** The kinds of thing a `CREATE`, `ALTER` or `DROP` can be about, of which the first one it names counts. */
const OBJECTS = /* @__PURE__ */ new Set([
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
	"VIEW"
]);
const STORED_PROGRAMS = /* @__PURE__ */ new Set([
	"EVENT",
	"FUNCTION",
	"PROCEDURE",
	"TRIGGER"
]);
/** What a statement makes, alters or drops without a word to the session. What its body says runs later. */
const OUTSIDE_SESSION = /* @__PURE__ */ new Set([...STORED_PROGRAMS, "VIEW"]);
function isAnyOf(token, ...words) {
	return words.includes(keyword(token));
}
function objectOf(tokens) {
	if (!isAnyOf(tokens[0], "CREATE", "ALTER", "DROP")) return "";
	return keyword(tokens.find((token) => OBJECTS.has(keyword(token))));
}
/** Its body may hold statements of its own, so a semicolon does not end it. */
function createsStoredProgram(tokens) {
	return isAnyOf(tokens[0], "CREATE") && STORED_PROGRAMS.has(objectOf(tokens));
}
function usesSession(tokens) {
	return tokens.some((token, index) => isMark(token, "@") || SESSION_CALLS.has(keyword(token)) && isMark(tokens[index + 1], "("));
}
function isData(tokens) {
	const verb = isAnyOf(tokens[0], "WITH") ? outerKeywords(tokens).find((word) => DATA.has(word) || word === "SELECT") : keyword(tokens[0]);
	return verb !== void 0 && DATA.has(verb) && !usesSession(tokens);
}
/**
* `CREATE TABLE … SELECT` and its spellings write rows as well, and
* `START TRANSACTION` leaves the table waiting for a commit.
*/
function createsMoreThanATable(tokens) {
	const outer = outerKeywords(tokens.slice(2));
	return tokens.some((token) => isAnyOf(token, "SELECT")) || outer.some((word) => [
		"AS",
		"IGNORE",
		"REPLACE",
		"TABLE",
		"VALUES",
		"WITH"
	].includes(word)) || outer.some((word, index) => word === "START" && outer[index + 1] === "TRANSACTION");
}
function isStructure(tokens) {
	const [first, second, third] = tokens;
	switch (keyword(first)) {
		case "CREATE":
			if (isAnyOf(second, "TABLE")) return !createsMoreThanATable(tokens);
			return isAnyOf(second, "INDEX") || isAnyOf(second, "UNIQUE", "FULLTEXT", "SPATIAL") && isAnyOf(third, "INDEX");
		case "ALTER": return isAnyOf(second, "TABLE");
		case "DROP": return isAnyOf(second, "TABLE", "TABLES", "INDEX");
		case "RENAME": return isAnyOf(second, "TABLE", "TABLES");
		default: return false;
	}
}
/** An assignment of a `SET` line without the words that say it is about the session alone. */
function withoutScope(assignment) {
	if (!isMark(assignment[0], "@")) return isAnyOf(assignment[0], "SESSION", "LOCAL") ? assignment.slice(1) : assignment;
	if (!isMark(assignment[1], "@")) return void 0;
	return isAnyOf(assignment[2], "SESSION", "LOCAL") && isMark(assignment[3], ".") ? assignment.slice(4) : assignment.slice(2);
}
/**
* The value each assignment of a `SET` line gives, or nothing where the line
* sets anything but the two settings the runner can set again.
*/
function sessionValues(tokens) {
	if (!isAnyOf(tokens[0], "SET")) return void 0;
	const values = [];
	for (const assignment of cutAt(tokens.slice(1), ",")) {
		const [setting, ...given] = withoutScope(assignment) ?? [];
		const [equals, value, ...more] = isMark(given[0], ":") ? given.slice(1) : given;
		if (!SESSION_SETTINGS.has(keyword(setting)) || !isMark(equals, "=")) return void 0;
		const isLiteral = value?.kind === "string" || SESSION_LITERALS.has(keyword(value));
		if (value === void 0 || !isLiteral || more.length > 0) return void 0;
		values.push(value);
	}
	return values;
}
function kindOf(tokens) {
	if (tokens.some(({ kind }) => kind === "executable")) return "other";
	if (sessionValues(tokens) !== void 0) return "session";
	if (isData(tokens)) return "data";
	return isStructure(tokens) ? "structure" : "other";
}
function cutAtBreakpoints(tokens) {
	const pieces = [[]];
	for (const token of tokens) if (token.kind === "breakpoint") pieces.push([]);
	else pieces.at(-1)?.push(token);
	return pieces;
}
function cutAtSemicolons(tokens) {
	const pieces = [[]];
	for (const token of tokens) if (isMark(token, ";")) pieces.push([]);
	else pieces.at(-1)?.push(token);
	return pieces.filter((piece) => piece.length > 0);
}
function withoutLastSemicolon(tokens) {
	return isMark(tokens.at(-1), ";") ? tokens.slice(0, -1) : tokens;
}
/** The statements of a file, each as its tokens. */
function statementsOf(sql) {
	const tokens = tokensOf(sql);
	const lineOf = (piece) => lineAt(sql, piece[0]?.start ?? 0);
	if (!tokens.some(({ kind }) => kind === "breakpoint")) {
		const statements = cutAtSemicolons(tokens);
		const cut = statements.find((piece) => createsStoredProgram(piece) && piece.some((token) => isAnyOf(token, "BEGIN")));
		if (cut !== void 0) throw new Error(`the body between BEGIN and END on line ${lineOf(cut)} holds semicolons, which end a statement in this file. Put the line \`--> statement-breakpoint\` between the statements of the file, and it is split on those lines alone`);
		return statements;
	}
	return cutAtBreakpoints(tokens).flatMap((piece) => {
		if (createsStoredProgram(piece)) return [withoutLastSemicolon(piece)];
		const statements = cutAtSemicolons(piece);
		if (statements.length > 1) throw new Error(`the piece that starts on line ${lineOf(piece)} holds ${statements.length} statements. A file with the line \`--> statement-breakpoint\` is split on that line alone, so put one between every two statements`);
		return statements;
	});
}
/** Whether a statement asks for one of these, by a call with nothing in it or as `@@name`. */
function asksFor(tokens, names) {
	return tokens.some((token, index) => {
		if (!names.has(keyword(token))) return false;
		if (isMark(tokens[index + 1], "(") && isMark(tokens[index + 2], ")")) return true;
		const start = isMark(tokens[index - 1], ".") ? index - 2 : index;
		return isMark(tokens[start - 1], "@") && isMark(tokens[start - 2], "@");
	});
}
function unitOf(kind, number, line, statements) {
	const texts = statements.map(render);
	const text = texts.join(";\n");
	const inSession = (kind === "block" ? statements.slice(1, -1) : statements).filter((tokens) => !OUTSIDE_SESSION.has(objectOf(tokens)));
	const reads = (names) => inSession.some((tokens) => asksFor(tokens, names));
	const leaving = kind === "block" ? ["session", "other"] : ["other"];
	const said = {
		number,
		line,
		statements: texts,
		text,
		hash: hashOf(text),
		leavesSession: inSession.some((tokens) => leaving.includes(kindOf(tokens))),
		reads: kind !== "block" && reads(LAST_COUNT) ? "last count" : reads(LAST_ID) ? "last id" : null
	};
	return kind === "structure" ? {
		...said,
		kind,
		structure: structureOf(statements.flat())
	} : {
		...said,
		kind
	};
}
const isTables = (token) => isAnyOf(token, "TABLE", "TABLES");
function unitsOf(sql, statements) {
	const units = [];
	let at = 0;
	while (at < statements.length) {
		const first = statements[at] ?? [];
		const line = lineAt(sql, first[0]?.start ?? 0);
		if (isAnyOf(first[0], "LOCK") && isTables(first[1])) {
			const length = 1 + statements.slice(at).findIndex((tokens) => isAnyOf(tokens[0], "UNLOCK") && isTables(tokens[1]));
			if (length === 0) throw new Error(`the LOCK TABLES on line ${line} has no UNLOCK TABLES after it`);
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
function migrationFile(name, sql) {
	if (name === "" || [...name].length > LONGEST_NAME) throw new Error(`a migration file needs a name of 1 to ${LONGEST_NAME} characters`);
	try {
		const statements = statementsOf(sql);
		return {
			name,
			units: unitsOf(sql, statements),
			statements: statements.length
		};
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		throw new Error(`${name} cannot be read: ${why}`, { cause: error });
	}
}
function owes({ units }, rows) {
	if (rows.some(({ number }) => number === 0)) return { is: "done" };
	const byNumber = new Map(rows.map((row) => [row.number, row]));
	const recorded = units.filter(({ kind }) => kind !== "session");
	const unitOf = new Map(recorded.map((unit) => [unit.number, unit]));
	const changed = rows.find(({ number, hash, isFinished }) => isFinished && unitOf.get(number)?.hash !== hash);
	if (changed !== void 0) return {
		is: "changed",
		number: changed.number
	};
	const missing = rows.find(({ number }) => !unitOf.has(number));
	if (missing !== void 0) return {
		is: "missing",
		number: missing.number
	};
	const unit = recorded.find(({ number }) => byNumber.get(number)?.isFinished !== true);
	if (unit === void 0) return { is: "closing" };
	return {
		is: "unit",
		unit,
		cutOff: byNumber.get(unit.number) ?? null
	};
}
/**
* What running `unit` in a session that began at statement `from` would do
* without. The session lines before that one have run again. The runner's own
* statements stand between any two units, so a count is never there.
*/
function lostFor({ units }, { reads }, from) {
	if (reads === "last count") return reads;
	const elsewhere = units.filter(({ kind, number }) => kind !== "session" && number < from);
	if (elsewhere.some(({ leavesSession }) => leavesSession)) return "setting";
	return reads === "last id" && elsewhere.length > 0 ? reads : null;
}
/** Refuses names of an earlier way of working that are not the names of the files: every file would run again. */
function requireSameNames(files, finished) {
	const names = new Set(files.map(({ name }) => name));
	const [first] = finished;
	if (first === void 0 || finished.some((name) => names.has(name))) return;
	throw new Error(`earlier says that ${first} has finished, and none of its names is the name of a file: the first of those is ${files[0]?.name ?? "missing, since there are no files"}. The runner tells files apart by their names, so it would run every one of them again. Let earlier answer the names as the files have them, equal to the letter and with their ending`);
}
// migrator/record.ts
/** The runner's own table, in the database it changes. */
const RECORD = "migration_statement";
/** The name in the row that says the answer about an earlier way of working has been taken over. */
const TAKEN_OVER = "";
/**
* The times are instants, so they are TIMESTAMP and mean the same whatever zone
* a file sets. `file` keeps capitals, accents and spaces at the end apart.
*/
const CREATE = `CREATE TABLE IF NOT EXISTS \`${RECORD}\` (
  \`file\` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`number\` int unsigned NOT NULL,
  \`hash\` varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`before\` json DEFAULT NULL,
  \`attempts\` int unsigned NOT NULL,
  \`started\` timestamp(3) NOT NULL,
  \`finished\` timestamp(3) NULL DEFAULT NULL,
  PRIMARY KEY (\`file\`, \`number\`)
) ENGINE=InnoDB`;
const NOW = "CURRENT_TIMESTAMP(3)";
function textsIn(parsed, key) {
	const held = isForeign(parsed) ? parsed[key] : void 0;
	if (!isForeign(held)) throw new Error(`the column before of ${RECORD} holds no ${key}`);
	return new Map(Object.entries(held).map(([name, text]) => {
		if (typeof text === "string") return [name, text];
		throw new Error(`the column before of ${RECORD} holds no text for ${name}`);
	}));
}
/** Every row there is; none where the runner has not worked on this database yet. */
async function rowsOf(db) {
	let answered = [];
	try {
		answered = await db.rows(`SELECT \`file\`, \`number\`, \`hash\`, \`attempts\`, \`finished\` IS NOT NULL AS isFinished
       FROM \`${RECORD}\` ORDER BY \`file\`, \`number\``);
	} catch (error) {
		if (faultOf(error).errno !== 1146) throw error;
	}
	const byFile = /* @__PURE__ */ new Map();
	for (const row of answered) {
		const file = textIn(row, "file");
		const rows = byFile.get(file) ?? [];
		byFile.set(file, rows);
		rows.push({
			file,
			number: numberAt(row, "number"),
			hash: textIn(row, "hash"),
			attempts: numberAt(row, "attempts"),
			isFinished: numberAt(row, "isFinished") === 1
		});
	}
	return {
		hasTakenOver: byFile.has(TAKEN_OVER),
		files: [...byFile.keys()].filter((file) => file !== TAKEN_OVER),
		of: (file) => byFile.get(file) ?? []
	};
}
async function recordedIn(db) {
	const rows = await rowsOf(db);
	const isDone = (file) => rows.of(file).some(({ number }) => number === 0);
	return {
		finished: rows.files.filter(isDone),
		unfinished: rows.files.filter((file) => !isDone(file))
	};
}
/** The record, as the runner that holds the lock writes it. */
var Record = class {
	#db;
	constructor(db) {
		this.#db = db;
	}
	async make() {
		await this.#db.run(CREATE);
	}
	/**
	* The COMMIT is what ends the transaction a data statement shares with its
	* row. Everywhere else it keeps the row apart from a transaction that an old
	* file opened itself.
	*/
	async #write(sql, values) {
		await this.#db.run(sql, values);
		await this.#db.run("COMMIT");
	}
	/** The unit is about to run; for one a runner died in, once more. */
	async begin(file, { number, hash }, before) {
		const kept = before === null ? null : JSON.stringify({
			texts: Object.fromEntries(before.texts),
			hashes: Object.fromEntries(before.hashes)
		});
		await this.#write(`INSERT INTO \`${RECORD}\` (\`file\`, \`number\`, \`hash\`, \`before\`, \`attempts\`, \`started\`)
       VALUES (?, ?, ?, ?, 1, ${NOW}) AS given
       ON DUPLICATE KEY UPDATE \`hash\` = given.\`hash\`, \`before\` = given.\`before\`,
         \`attempts\` = \`${RECORD}\`.\`attempts\` + 1, \`started\` = given.\`started\``, [
			file,
			number,
			hash,
			kept
		]);
	}
	/** `before` has done its work, and over a long history it would be most of the table. */
	async finish(file, { number }) {
		await this.#write(`UPDATE \`${RECORD}\` SET \`finished\` = ${NOW}, \`before\` = NULL WHERE \`file\` = ? AND \`number\` = ?`, [file, number]);
	}
	async drop(file, { number }) {
		await this.#write(`DELETE FROM \`${RECORD}\` WHERE \`file\` = ? AND \`number\` = ?`, [file, number]);
	}
	async before(file, { number }) {
		const [row] = await this.#db.rows(`SELECT CAST(\`before\` AS CHAR) AS kept FROM \`${RECORD}\` WHERE \`file\` = ? AND \`number\` = ?`, [file, number]);
		if (row?.["kept"] === null) return null;
		const parsed = JSON.parse(textIn(row, "kept"));
		return {
			texts: textsIn(parsed, "texts"),
			hashes: textsIn(parsed, "hashes")
		};
	}
	async close(file) {
		await this.#write(doneRows(1), [file, 0]);
	}
	/** The files an earlier way of working had finished, and that it has been asked, all or nothing. */
	async takeOver(finished) {
		const files = [.../* @__PURE__ */ new Set([...finished, TAKEN_OVER])];
		await this.#db.run("START TRANSACTION");
		await this.#write(doneRows(files.length), files.flatMap((file) => [file, 0]));
	}
};
/** A row somebody wrote by hand is kept as it is. */
function doneRows(count) {
	const row = `(?, ?, '', 1, ${NOW}, ${NOW})`;
	return `INSERT INTO \`${RECORD}\` (\`file\`, \`number\`, \`hash\`, \`attempts\`, \`started\`, \`finished\`)
    VALUES ${Array.from({ length: count }, () => row).join(", ")}
    ON DUPLICATE KEY UPDATE \`finished\` = \`finished\``;
}
function quoted(text) {
	return `'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}
/** The lines a person runs to tell the record what they found, written as they can be pasted. */
const byHand = {
	happened: (file, { number, hash }) => `UPDATE \`${RECORD}\` SET \`finished\` = ${NOW}, \`hash\` = '${hash}' WHERE \`file\` = ${quoted(file)} AND \`number\` = ${number};`,
	didNotHappen: (file, number) => `DELETE FROM \`${RECORD}\` WHERE \`file\` = ${quoted(file)} AND \`number\` = ${number};`,
	done: (file) => `INSERT INTO \`${RECORD}\` (\`file\`, \`number\`, \`hash\`, \`attempts\`, \`started\`, \`finished\`) VALUES (${quoted(file)}, 0, '', 1, ${NOW}, ${NOW});`
};
// migrator/rules.ts
/** What `check` refuses in a statement by its text alone. Each answer says what is wrong and what to write. */
const NAMED = {
	column: "ADD COLUMN `name` …",
	key: "ADD INDEX `name` (…) or ADD CONSTRAINT `name` UNIQUE (…)",
	"foreign key": "ADD CONSTRAINT `name` FOREIGN KEY (…) REFERENCES …",
	check: "ADD CONSTRAINT `name` CHECK (…)"
};
const OWN_RECORD = `It names ${RECORD}, the table that holds the runner's own record of what ran. Only the runner writes it or changes it. Leave it out of every file.`;
const NO_DATABASE = "It names a database in front of a table, and the runner knows only the database of its connection. Leave the database out.";
function refusedClause(clause) {
	if (clause.does !== "unnamed") return [];
	return [`It adds ${clause.what === "foreign key" ? "a foreign key" : clause.what === "check" ? "a CHECK" : "an index or unique key"} without a name, so MySQL makes one up that no later file can count on. Name it: ${NAMED[clause.what]}.`];
}
function refusedStructure(structure) {
	const clauses = "clauses" in structure ? structure.clauses : [];
	return [
		..."isConditional" in structure && structure.isConditional ? ["IF EXISTS and IF NOT EXISTS hide that a database differs from what this file expects. Leave them out, so that MySQL refuses the statement there."] : [],
		...tablesOf(structure).some(({ isQualified }) => isQualified) ? [NO_DATABASE] : [],
		...clauses.flatMap(refusedClause)
	];
}
function refusedSession(text) {
	return (sessionValues(tokensOf(text)) ?? []).some((value) => /^['"]?(?:DEFAULT|SYSTEM)['"]?$/iu.test(value.text)) ? ["It takes the value from the server, which may be another one on another server. Write the value itself, such as '+00:00' or 1."] : [];
}
function refusedByText(unit) {
	const namesRecord = tokensOf(unit.text).some((token) => isSameName(nameIn(token) ?? "", RECORD));
	return [...refusedByKind(unit), ...namesRecord ? [OWN_RECORD] : []];
}
function refusedByKind(unit) {
	switch (unit.kind) {
		case "structure": return refusedStructure(unit.structure);
		case "session": return refusedSession(unit.text);
		case "data": return [];
		case "block": return ["A run that is cut off between LOCK TABLES and UNLOCK TABLES cannot go on by itself. Leave the lock out. Where rows that arrive during a copy matter, use two deploys: one whose program writes to both places, and one that copies and switches."];
		case "other": return ["The runner cannot tell afterwards whether this statement happened, or it leaves something in the session that is gone when the run is cut off. Write it as INSERT, UPDATE, DELETE, CREATE TABLE, ALTER TABLE, DROP TABLE, RENAME TABLE, CREATE INDEX or DROP INDEX, without variables of the session. Only time_zone and foreign_key_checks may be SET, each to a value."];
	}
}
// migrator/pace.ts
const SECOND = 1e3;
const MINUTE = 60 * SECOND;
const PACE = {
	now: Date.now,
	sleep: async (length, signal) => {
		try {
			await setTimeout(length, void 0, { signal });
		} catch (error) {
			if (!signal.aborted) throw error;
		}
	},
	lockSeconds: 10,
	waitSeconds: 10,
	idleSeconds: 30,
	pauses: [
		20,
		40,
		80,
		160,
		300
	].map((seconds) => seconds * SECOND),
	patience: 15 * MINUTE
};
/** A wait that is handed in, which MySQL would cut without an error where it is too large. */
function secondsIn(option, value, longest) {
	if (value === void 0 || Number.isInteger(value) && value >= 1 && value <= longest) return value;
	throw new Error(`${option} takes a whole number of seconds from 1 to ${longest}, and not ${value}`);
}
/** `pace` with the waits that are handed in. */
function pacedBy(pace, waits) {
	const waitSeconds = secondsIn("waitSeconds", waits.waitSeconds, PACE.waitSeconds);
	const idleSeconds = secondsIn("idleSeconds", waits.idleSeconds, PACE.idleSeconds);
	return {
		...pace,
		waitSeconds: waitSeconds ?? pace.waitSeconds,
		idleSeconds: idleSeconds ?? pace.idleSeconds
	};
}
/**
* The longest the runner is silent while it pauses: ten seconds, and half of
* what MySQL keeps a silent session where that is shorter, so that a pause on
* a slow machine is heard in time too.
*/
const silenceOf = ({ idleSeconds }) => Math.min(10 * SECOND, idleSeconds * SECOND / 2);
/** One wait for one thing: the pauses it takes, counted from the first refusal. */
var Patience = class {
	#pace;
	#pauses;
	#since = null;
	#turn = 0;
	constructor(pace, pauses) {
		this.#pace = pace;
		this.#pauses = pauses;
	}
	/** How long to pause before the next try, or nothing where it has lasted long enough. */
	next() {
		const now = this.#pace.now();
		this.#since ??= now;
		if (now - this.#since >= this.#pace.patience) return void 0;
		const pause = this.#pauses[Math.min(this.#turn, this.#pauses.length - 1)];
		this.#turn += 1;
		return pause;
	}
	reset() {
		this.#since = null;
		this.#turn = 0;
	}
};
// migrator/repaired.ts
/** What stands in the printed line until somebody writes the reason there. */
const WHY = "<why>";
function lineOf(number, why) {
	return `-- changed from statement ${number}: ${why}`;
}
/** The first line of a landed file that changed because a database refused statement `number`. */
function repairLine(number) {
	return lineOf(String(number), WHY);
}
const REPAIR_LINE = new RegExp(`^${lineOf("([1-9]\\d*)", `\\s*(?!${WHY}$)\\S`)}`, "u");
function firstLineOf(sql) {
	return (sql.split("\n", 1)[0] ?? "").replace(/^\uFEFF/u, "").trimEnd();
}
/** The file, or why it cannot be read. */
function readFrom(name, sql) {
	try {
		return migrationFile(name, sql);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}
function firstChange(landed, stands) {
	const at = (landed.units.length > stands.units.length ? landed : stands).units.findIndex((_unit, index) => landed.units[index]?.text !== stands.units[index]?.text);
	const was = landed.units[at];
	const is = stands.units[at];
	if (is !== void 0) {
		const how = was === void 0 ? "is new" : "is not as it landed";
		return {
			number: is.number,
			said: `statement ${is.number} (line ${is.line}) ${how}`
		};
	}
	if (was === void 0) return null;
	return {
		number: was.number,
		said: `statement ${was.number} (line ${was.line} as it landed) is gone`
	};
}
/**
* Why `now` may not take the place of `was`, the same file as it landed, or
* nothing where it may. A database that was refused a statement meets that one
* again, so the statement the first line names has to be the first that changed.
* The ones before it have run there. The runner compares those with the file,
* and the `SET` lines among them it runs again, because they set the session
* the later ones run in.
*/
function repairRefused(name, was, now) {
	const landed = readFrom(name, was);
	if (typeof landed === "string") return `As it landed, ${landed}. So nobody can tell which of its statements are still the same, and no first line lets it change. Put the file back as it landed.`;
	const stands = readFrom(name, now);
	if (typeof stands === "string") return `${stands}. Mend that first, since the statements of the file are compared with those that landed.`;
	const change = firstChange(landed, stands);
	if (change === null) return `No statement of ${name} changed, and something around them did. Put the file back as it landed, comments and white space included.`;
	const { number, said } = change;
	if (number > landed.statements) return `In ${name} ${said}, after everything that landed. Put the file back as it landed, and write that statement in a new migration.`;
	const right = `\`${repairLine(number)}\`, with the reason in the place of ${WHY}`;
	const first = firstLineOf(now);
	const named = REPAIR_LINE.exec(first)?.[1];
	if (named === void 0 || first === firstLineOf(was)) return `In ${name} ${said}, and the first line of the file ${named === void 0 ? "does not say from which statement on it changed and why" : "is the one it landed with, which is about an earlier change"}. Put the file back as it landed, comments included, and make the change in a new migration. Only where a database refused statement ${number} does the change belong in this file. Then its first line is ${right}.`;
	if (Number(named) !== number) return `The first line of ${name} says that it changed from statement ${named} on, and the first change is that ${said}. A database goes on at the statement it refused and never runs the ones before it again, so the first line names the first statement that changed. Where a database refused statement ${number}, that line is ${right}. Where none did, put statement ${number} back as it landed.`;
	return null;
}
// migrator/person.ts
/** Every text a person reads when a run ends before it is done. */
const LONGEST_EXCERPT = 200;
function excerptOf({ text }) {
	const line = text.replaceAll("\n", " ");
	return line.length > LONGEST_EXCERPT ? `${line.slice(0, LONGEST_EXCERPT)} …` : line;
}
function statementOf(file, unit) {
	return `statement ${unit.number} of ${file.name} (line ${unit.line}): ${excerptOf(unit)}`;
}
function listOf(names) {
	return names.join(", ");
}
function twoLines(file, unit) {
	return `If it happened, run:\n${byHand.happened(file.name, unit)}\nIf it did not, run:\n${byHand.didNotHappen(file.name, unit.number)}\nThen start the runner again.`;
}
function asking(file, statement, text) {
	return {
		kind: "needs-person",
		file: file.name,
		statement,
		text
	};
}
/** `differ` is nothing where there is no reading from before the statement to compare with. */
function seenOf(differ) {
	if (differ === null) return "";
	return differ.length === 0 ? "No table's definition differs from how it was before. " : `These tables differ from how they were before: ${listOf(differ)}. The column \`before\` of its row in ${RECORD} holds how they were. `;
}
function cannotTell(file, unit, differ) {
	return asking(file, unit.number, `A runner died during ${statementOf(file, unit)}\nIt cannot be told whether that statement happened. ${seenOf(differ)}Look at the database and compare it with what the statement does. ${twoLines(file, unit)}`);
}
function diedTooOften(file, unit, attempts) {
	return asking(file, unit.number, `The connection was lost ${attempts} times during ${statementOf(file, unit)}\nIt did not happen any of those times, and it may be what ends the connection or the server, so it is not tried again. Read the server's error log first. ${twoLines(file, unit)}`);
}
/** What a landed file needs where it changes from `unit` on. */
function landedSays({ number }) {
	return `If you change a statement in a file that has landed, the file says so in its first line, with the reason in the place of ${WHY}:\n${repairLine(number)}`;
}
/** `refusal` is what MySQL said where it refused a statement in the middle of the block. */
function halfBlock(file, unit, refusal) {
	const how = refusal === null ? `A runner died during the locked block that starts with ${statementOf(file, unit)}\nAny number of its statements may have run. ` : `MySQL refused a statement in the middle of the locked block that starts with ${statementOf(file, unit)}\nThe statement was: ${refusal.statement}\nMySQL said: ${refusal.message}\nThe statements before it have run. `;
	const undone = refusal === null ? "Either undo what ran by hand and then run:" : `Either undo what ran by hand, and change the statement in this file, or the data it stumbles over. ${landedSays(unit)}\nThen run:`;
	return asking(file, unit.number, `${how}${undone}\n${byHand.didNotHappen(file.name, unit.number)}\nOr finish the block by hand and then run:\n${byHand.happened(file.name, unit)}\nThen start the runner again.`);
}
/** Why a unit cannot run in a session that has not what it needs, and what a person puts in its place. */
const LOST = {
	setting: {
		why: "A statement before it in this file may have set something in the session, such as a variable, and that is gone with the session.",
		instead: "together with what sets the session before it"
	},
	"last id": {
		why: "It reads LAST_INSERT_ID(), which MySQL answers only in the session that inserted the row, and that session may be gone.",
		instead: "with that row's id in the place of LAST_INSERT_ID()"
	},
	"last count": {
		why: "It reads ROW_COUNT() or FOUND_ROWS(), which tell about the statement right before it, and the runner's own statements always stand between the two.",
		instead: "with the number itself in the place of that call. It is how many rows the statement before it changed or found"
	}
};
function restByHand(file, unit, lost) {
	return `Run the rest of the file by hand from statement ${unit.number} on, ${LOST[lost].instead}. Then run:\n${byHand.done(file.name)}\nThen start the runner again.`;
}
function sessionGone(file, unit, lost) {
	return asking(file, unit.number, `The runner cannot run ${statementOf(file, unit)}\n${LOST[lost].why} Everything before statement ${unit.number} has happened. ${restByHand(file, unit, lost)}`);
}
/** For a file that changed because a database refused a statement in it, once this database has run the old text. */
function finishByHand(file) {
	return `leave the file as it is, since putting it back stops that database. Finish the file here by hand, so that this database is what the file makes now, and run:\n${byHand.done(file.name)}`;
}
/** A runner died in a statement that the file has no longer, or has with another text. */
function statementGone(file, statement, differ) {
	return asking(file, statement, `A runner died during statement ${statement} of ${file.name}, and the file no longer says in that place what it said then. Nobody knows whether it happened. ${seenOf(differ)}Look at the database and compare it with what the statement did as it was.\nIf it did not happen, or you have undone what it did, run:\n${byHand.didNotHappen(file.name, statement)}\nThe runner then goes on with the file as it is now.\nIf it happened, and the file was changed because a database refused a statement in it, ${finishByHand(file)}\nIf the file was changed for any other reason, put the statement back in the file as it was, and the runner finds out by itself.\nThen start the runner again.`);
}
function textChanged(file, statement) {
	return asking(file, statement, `Statement ${statement} of ${file.name} has run on this database with another text than the file has now. There are two ways on.\nIf the file was changed because a database refused a statement in it, ${finishByHand(file)}\nIf it was changed for any other reason, put the statements that have run back in the file as they were. What has to change after they ran goes into a new file, and nothing has to be run on the database.\nThen start the runner again.`);
}
function earlierUnfinished(unfinished) {
	const [file = "", ...more] = unfinished;
	return {
		kind: "needs-person",
		file,
		statement: 0,
		text: `The way of working before this runner started ${listOf([file, ...more])} and did not finish it. Settle that in its own record, so that it says finished or does not name the file at all, and start this runner again. Write nothing into ${RECORD} for it.`
	};
}
function whoHolds(holders) {
	if (holders === null) return "The database user of this program may not read which sessions those are.";
	if (holders.length === 0) return "None of them has it open at this moment.";
	return `These sessions have it open: ${holders.map(({ table, connection, user, host }) => `${connection} (${user}@${host}, ${table})`).join(", ")}.`;
}
/** What a statement that MySQL refused has done. */
function unitLeft({ kind }) {
	return `${kind === "other" ? "It may have done a part of its work before that, as a procedure does that changes rows and then fails. Look for that and undo it before the statement runs again." : "The statement changed nothing."} What ran before it is on record.`;
}
/** What the next run does after this one ended at `unit`. */
function nextRun(file, unit) {
	const lost = lostFor(file, unit, unit.number);
	return lost === null ? "Start the runner again, and it goes on at this statement." : `The runner cannot go on at this statement. ${LOST[lost].why} ${restByHand(file, unit, lost)}`;
}
function gaveUp(file, unit, tables, holders) {
	return `Other sessions kept ${tables.length === 0 ? "a table" : listOf(tables)}${(holders === null || holders.length === 0) && unit.kind === "structure" ? ", or a table a foreign key ties to it," : ""} busy, so MySQL refused ${statementOf(file, unit)}\n${whoHolds(holders)} ${unitLeft(unit)} End those sessions or wait until they are done. ${nextRun(file, unit)}`;
}
/** The statement has happened, and its row could not be marked finished. */
function unrecorded(file, unit, holders) {
	return `Other sessions kept ${RECORD} busy, so it could not be recorded that this has happened: ${statementOf(file, unit)}\n${whoHolds(holders)} End those sessions or wait until they are done, and run:\n${byHand.happened(file.name, unit)}\nThen start the runner again.`;
}
function refusedBy(file, unit, message) {
	return `MySQL refused ${statementOf(file, unit)}\nMySQL said: ${message}\n${unitLeft(unit)} Change the statement in this file, or the data it stumbles over. ${landedSays(unit)}\n${nextRun(file, unit)}`;
}
// migrator/definition.ts
function partsOf(createTable) {
	const placed = withDepth(tokensOf(createTable));
	const open = placed.findIndex(({ token }) => isMark(token, "("));
	const close = placed.findIndex(({ token, depth }) => depth === 1 && isMark(token, ")"));
	const tokens = placed.map(({ token }) => token);
	return {
		elements: cutAt(tokens.slice(open + 1, close), ","),
		options: tokens.slice(close + 1)
	};
}
/**
* The counter says how many values the table has handed out, which every insert
* moves, so it is cut from the options. The word inside a column's line, a
* comment or a default stays.
*/
function tableOf(createTable) {
	const { elements, options } = partsOf(createTable);
	const at = options.findIndex((token) => keyword(token) === "AUTO_INCREMENT");
	const [counter, , value] = at === -1 ? [] : options.slice(at);
	const text = counter === void 0 || value === void 0 ? createTable : createTable.slice(0, counter.start) + createTable.slice(value.end).trimStart();
	const engine = nameIn(options[options.findIndex((token) => keyword(token) === "ENGINE") + 2]);
	const references = pointedAt(elements.flatMap(elementOf)).map(({ name }) => name);
	return {
		text,
		hash: hashOf(text),
		engine: engine ?? "",
		references
	};
}
function linesOf(text) {
	const { elements, options } = partsOf(text);
	return [...elements.map((tokens) => {
		const [first] = elementOf(tokens);
		const { what, name } = first?.does === "add" ? first : {
			what: "options",
			name: ""
		};
		const names = tokens.flatMap((token) => token.kind === "name" ? nameIn(token) ?? [] : []);
		return {
			what,
			name,
			text: render(tokens),
			names: new Set([name, ...names].map((each) => each.toLowerCase()))
		};
	}), {
		what: "options",
		name: "",
		text: render(options),
		names: /* @__PURE__ */ new Set()
	}];
}
// migrator/settle.ts
/** The tables a statement names in a table's place, and those tied to one of them by a foreign key. */
function touchedBy(structure, reading) {
	const named = new Set(tablesOf(structure).map(({ name }) => name));
	const touched = new Set(named);
	for (const [name, { references }] of reading) if (named.has(name)) for (const parent of references) touched.add(parent);
	else if (references.some((parent) => named.has(parent))) touched.add(name);
	return touched;
}
function beforeOf(reading, touched) {
	const texts = /* @__PURE__ */ new Map();
	const hashes = /* @__PURE__ */ new Map();
	for (const [name, { text, hash }] of reading) if (touched.has(name)) texts.set(name, text);
	else hashes.set(name, hash);
	return {
		texts,
		hashes
	};
}
function differing({ texts, hashes }, now) {
	const was = new Map(hashes);
	for (const [name, text] of texts) was.set(name, hashOf(text));
	return [.../* @__PURE__ */ new Set([...was.keys(), ...now.keys()])].filter((name) => was.get(name) !== now.get(name)?.hash).toSorted();
}
/**
* The table each name now stands for, by its name before, or nothing where the
* statement cannot have made these names. A table that is new stands for none.
*/
function originsAfter(act, names) {
	const origins = new Map([...names].map((name) => [name, name]));
	const pairs = act.does === "rename" ? act.pairs : [];
	const moves = act.does === "alter" && act.to !== null ? [{
		from: act.table,
		to: act.to
	}] : pairs;
	for (const { from, to } of moves) {
		const origin = origins.get(from.name);
		origins.delete(from.name);
		if (origin === void 0 || origins.has(to.name)) return void 0;
		origins.set(to.name, origin);
	}
	if (act.does === "create") {
		if (origins.has(act.table.name)) return void 0;
		origins.set(act.table.name, null);
	}
	if (act.does === "drop") for (const { name } of act.tables) origins.delete(name);
	return origins;
}
function find(lines, what, name) {
	return lines.find((line) => line.what === what && isSameName(line.name, name));
}
/**
* What a clause is about. `CONSTRAINT` is what had that name before. An index
* may have a foreign key's name and stays when that is dropped, so it is the
* last thing the name is taken for.
*/
function subjectOf({ what, name }, was) {
	if (what !== "constraint") return what;
	return [
		"foreign key",
		"check",
		"key"
	].find((kind) => find(was, kind, name) !== void 0);
}
function isShown(clause, clauses, was, is) {
	if (!("name" in clause)) return false;
	const what = subjectOf(clause, was);
	if (what === void 0) return false;
	const before = find(was, what, clause.name);
	const after = find(is, what, clause.name);
	const isReplaced = clauses.some((other) => (clause.does === "add" && other.does === "drop" || clause.does === "drop" && other.does === "add") && subjectOf(other, was) === what && isSameName(other.name, clause.name));
	if (clause.does === "change" || isReplaced) return before !== void 0 && after !== void 0 && before.text !== after.text;
	if (clause.does === "add") return before === void 0 && after !== void 0;
	if (before === void 0 || after !== void 0) return false;
	return clause.does === "drop" || find(was, what, clause.to) === void 0 && find(is, what, clause.to) !== void 0;
}
function saidBy(act) {
	const tables = /* @__PURE__ */ new Set();
	const columns = /* @__PURE__ */ new Set();
	const all = /* @__PURE__ */ new Set();
	const pairs = act.does === "rename" ? act.pairs : [];
	for (const { from, to } of act.does === "alter" ? [{
		from: act.table,
		to: act.to
	}] : pairs) if (to !== null) tables.add(from.name.toLowerCase()).add(to.name.toLowerCase());
	if (act.does === "alter") for (const clause of act.clauses) {
		if (!("name" in clause)) continue;
		const names = clause.does === "rename" ? [clause.name, clause.to] : [clause.name];
		const parts = clause.does === "add" ? clause.parts : [];
		const isPrimary = clause.what === "key" && isSameName(clause.name, "PRIMARY");
		for (const name of clause.what === "column" ? names : isPrimary ? parts : []) columns.add(name.toLowerCase());
		for (const name of [...names, ...parts]) all.add(name.toLowerCase());
	}
	return {
		tables,
		columns,
		all
	};
}
const isMet = (one, other) => [...one].some((name) => other.has(name));
/** Whether the statement itself accounts for a change of this line. */
function isAccountedFor(line, isAltered, said) {
	if (line.what === "options") return false;
	if (line.what === "column") return isAltered && said.columns.has(line.name.toLowerCase());
	if (isAltered && isMet(line.names, said.all)) return true;
	return line.what === "foreign key" && (isMet(line.names, said.tables) || isMet(line.names, said.columns));
}
const placeOf = ({ what, name }) => `${what} ${name.toLowerCase()}`;
/** A constraint MySQL named after its table, `<table>_ibfk_1` or `<table>_chk_1`, is named again when the table is. */
function withoutTable({ what, name, text }, table) {
	return what === "foreign key" && name.startsWith(`${table}_ibfk_`) || what === "check" && name.startsWith(`${table}_chk_`) ? text.replace(`\`${name}\``, name.slice(table.length)) : text;
}
function tookPlace(act, before, now, differ) {
	const named = new Set(tablesOf(act).map(({ name }) => name));
	if (differ.some((name) => !named.has(name) && !before.texts.has(name))) return false;
	const origins = originsAfter(act, [...before.texts.keys(), ...before.hashes.keys()]);
	if (origins === void 0 || origins.size !== now.size) return false;
	const altered = act.does === "alter" ? (act.to ?? act.table).name : void 0;
	const said = saidBy(act);
	for (const [name, origin] of origins) {
		const table = now.get(name);
		if (table === void 0) return false;
		const text = origin === null ? void 0 : before.texts.get(origin);
		if (origin === null || text === void 0) continue;
		const was = linesOf(text);
		const is = linesOf(table.text);
		const accounted = new Set([...was, ...is].filter((line) => isAccountedFor(line, name === altered, said)).map(placeOf));
		const kept = (lines, of) => lines.filter((line) => !accounted.has(placeOf(line))).map((line) => withoutTable(line, of)).join("\n");
		if (kept(was, origin) !== kept(is, name)) return false;
		if (act.does === "alter" && name === altered) {
			if (act.clauses.length === 0 && act.to === null) return false;
			if (!act.clauses.every((clause) => isShown(clause, act.clauses, was, is))) return false;
		}
	}
	return act.does !== "unknown" && (altered === void 0 || origins.has(altered));
}
/** What became of a unit whose runner died while it ran. */
function settle({ unit, hash, isUnchecked, before, now }) {
	if (unit.hash !== hash) return "cannot tell";
	if (unit.kind === "data") return "did not happen";
	if (unit.kind !== "structure" || before === null) return "cannot tell";
	const differ = differing(before, now);
	if (differ.length === 0) return isUnchecked ? "cannot tell" : "did not happen";
	return tookPlace(unit.structure, before, now, differ) ? "happened" : "cannot tell";
}
// migrator/tables.ts
async function tableNames(db) {
	return (await db.rows(`SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> ?`, [RECORD])).map((row) => textIn(row, "name"));
}
/** Everything the database holds, the runner's own table and what an older file may have made included. */
async function holdings(db) {
	return (await db.rows(`SELECT IF(table_type = 'VIEW', 'view', 'table') AS what, table_name AS name
       FROM information_schema.tables WHERE table_schema = DATABASE()
     UNION ALL SELECT LOWER(routine_type), routine_name
       FROM information_schema.routines WHERE routine_schema = DATABASE()
     UNION ALL SELECT 'event', event_name
       FROM information_schema.events WHERE event_schema = DATABASE()`)).map((row) => ({
		what: textIn(row, "what"),
		name: textIn(row, "name")
	}));
}
/** One table's definition, or nothing where there is no base table of that name. */
async function read$1(db, name) {
	try {
		const [row] = await db.rows(`SHOW CREATE TABLE \`${name.replaceAll("`", "``")}\``);
		const text = textAt(row, "Create Table");
		return text === void 0 ? void 0 : tableOf(text);
	} catch (error) {
		if (faultOf(error).errno === 1146) return void 0;
		throw error;
	}
}
/**
* Reads `names` into `tables`, and answers those whose definition is not what
* `tables` held, a table that came or went included. `tables` takes over the
* reading only once every table of it is read, so that a connection lost
* midway leaves what changed to be found by the next reading.
*/
async function readInto(db, tables, names) {
	const fresh = /* @__PURE__ */ new Map();
	for (const name of names) fresh.set(name, await read$1(db, name));
	const changed = [];
	for (const [name, table] of fresh) {
		if (table?.hash !== tables.get(name)?.hash) changed.push(name);
		if (table === void 0) tables.delete(name);
		else tables.set(name, table);
	}
	return changed;
}
/** `readInto` under the runner's own printing values. */
async function readAgain(db, tables, names) {
	return await db.printing(async () => await readInto(db, tables, names));
}
async function readAll(db) {
	return await db.printing(async () => {
		const tables = /* @__PURE__ */ new Map();
		await readInto(db, tables, await tableNames(db));
		return tables;
	});
}
/**
* What the runner last read of every table. All of them are read once, and
* after that only those a statement touched, which on a new database is the
* difference between a few reads per statement and one per table.
*/
var Tables = class {
	#db;
	#known = null;
	/** Changed by a statement since they were read. */
	#stale = /* @__PURE__ */ new Set();
	constructor(db) {
		this.#db = db;
	}
	/** The reading to keep with a unit that is about to run, new for every table it touches. */
	async before(structure) {
		const known = this.#known ??= new Map(await readAll(this.#db));
		if (structure === null) {
			await this.#db.printing(async () => await readInto(this.#db, known, this.#stale));
			this.#stale.clear();
			return beforeOf(known, /* @__PURE__ */ new Set());
		}
		return await this.#db.printing(async () => {
			await readInto(this.#db, known, this.#stale);
			const touched = touchedBy(structure, known);
			await readInto(this.#db, known, touched);
			this.#stale.clear();
			for (const name of touched) this.#stale.add(name);
			return beforeOf(known, touched);
		});
	}
	/** A statement whose tables nobody can name has run. */
	forget() {
		this.#known = null;
		this.#stale.clear();
	}
	/** The tables `structure` touches that there are, and no other. */
	touched(structure) {
		const known = this.#known ?? /* @__PURE__ */ new Map();
		return [...touchedBy(structure, known)].filter((name) => known.has(name));
	}
};
// migrator/run.ts
const STOPPED = { kind: "stopped" };
/** How many deaths one unit may cause before it is no longer tried. */
const MOST_ATTEMPTS = 3;
/** The oldest MySQL the tests run on. */
const OLDEST = [
	8,
	0,
	32
];
/** What the database user is answered where it may not read who holds a table. */
const MAY_NOT_READ = /* @__PURE__ */ new Set([
	1044,
	1142,
	1143,
	1227
]);
/** How MySQL's performance schema counts a second. */
const PICOSECONDS = 1e12;
const marks = (count) => Array.from({ length: count }, () => "?").join(", ");
/** MySQL refused a statement of a block after others of it had run. */
var HalfBlock = class extends Error {
	statement;
	constructor(statement, cause) {
		super(cause.message, { cause });
		this.statement = statement;
	}
};
/** What outlives a connection: how long the run has waited, for the server and for one unit. */
var Waits = class {
	#pace;
	server;
	#unit = null;
	#busy;
	constructor(pace) {
		this.#pace = pace;
		this.server = new Patience(pace, [0, ...pace.pauses]);
		this.#busy = new Patience(pace, pace.pauses);
	}
	busy(unit) {
		if (this.#unit !== unit) {
			this.#unit = unit;
			this.#busy = new Patience(this.#pace, this.#pace.pauses);
		}
		return this.#busy;
	}
};
function isOldEnough(version) {
	const numbers = version.split(/[.-]/u).slice(0, OLDEST.length).map(Number);
	for (const [index, oldest] of OLDEST.entries()) {
		const number = numbers[index] ?? 0;
		if (number !== oldest) return number > oldest;
	}
	return true;
}
/** Refuses a server on which a promise of the runner would not hold. */
async function requireMySql(db) {
	const [server] = await db.rows("SELECT VERSION() AS version, COALESCE(DATABASE(), '') AS database_name");
	const version = textIn(server, "version");
	if (version.toLowerCase().includes("mariadb") || !isOldEnough(version)) throw new Error(`the runner works on MySQL ${OLDEST.join(".")} and later, and this server says it is ${version}`);
	if (textIn(server, "database_name") === "") throw new Error("the connection names no database, and the runner changes the one it names");
}
/** One connection's share of a run. */
var Turn = class {
	#job;
	#db;
	#waits;
	#record;
	#tables;
	constructor(job, db, waits) {
		this.#job = job;
		this.#db = db;
		this.#waits = waits;
		this.#record = new Record(db);
		this.#tables = new Tables(db);
	}
	/** `reconnect` where the next file has to start in a new session. */
	async run() {
		const { lockName, files, pace } = this.#job;
		await requireMySql(this.#db);
		await this.#job.begin(this.#db);
		await this.#db.run("SET SESSION wait_timeout = ?", [pace.idleSeconds]);
		await this.#db.fix();
		if (lockName !== null && !await this.#lock(lockName)) return STOPPED;
		const unsettled = await this.#takeOver();
		if (unsettled !== void 0) return unsettled;
		const rows = await rowsOf(this.#db);
		for (const file of files) {
			const ended = await this.#file(file, rows.of(file.name));
			if (ended !== void 0) return ended;
		}
		return { kind: "up-to-date" };
	}
	async #lock(name) {
		let seconds = 0;
		while (!this.#job.signal.aborted) {
			const [answer] = await this.#db.rows("SELECT GET_LOCK(?, ?) AS held", [name, seconds]);
			if (numberAt(answer, "held") === 1) return true;
			this.#job.tell({
				kind: "waiting",
				for: "another runner"
			});
			seconds = this.#job.pace.lockSeconds;
		}
		return false;
	}
	async #takeOver() {
		if ((await rowsOf(this.#db)).hasTakenOver) return void 0;
		const { finished, unfinished } = await this.#job.earlier(this.#db.connection);
		this.#db.stray();
		requireSameNames(this.#job.files, finished);
		await this.#record.make();
		if (unfinished.length > 0) return earlierUnfinished(unfinished);
		await this.#record.takeOver(finished);
	}
	async #file(file, rows) {
		const owed = owes(file, rows);
		if (owed.is === "done") return void 0;
		if (owed.is === "changed") return textChanged(file, owed.number);
		if (owed.is === "missing") return statementGone(file, owed.number, null);
		if (file.units.some(({ reads }) => reads === "last id")) this.#db.stray();
		await this.#db.fix();
		let from = owed.is === "unit" ? owed.unit.number : file.statements + 1;
		if (owed.is === "unit" && owed.cutOff !== null) {
			const settled = await this.#settle(file, owed.unit, owed.cutOff);
			if (settled !== "did not happen" && settled !== "happened") return settled;
			if (settled === "happened") from += 1;
		}
		const ended = await this.#unitsFrom(file, from);
		if (ended !== void 0) return ended;
		await this.#record.close(file.name);
		this.#job.tell({
			kind: "finished",
			file: file.name
		});
		return file.units.some(({ leavesSession }) => leavesSession) ? "reconnect" : void 0;
	}
	/** What became of the unit a runner died in, or the question for a person where nobody can tell. */
	async #settle(file, unit, { hash, attempts }) {
		const before = await this.#record.before(file.name, unit);
		const now = before === null ? /* @__PURE__ */ new Map() : await readAll(this.#db);
		const verdict = settle({
			unit,
			hash,
			isUnchecked: this.#job.unchecked.has(file.name),
			before,
			now
		});
		if (verdict === "happened") await this.#record.finish(file.name, unit);
		if (verdict === "cannot tell") {
			const differ = before === null ? null : differing(before, now);
			if (unit.hash !== hash) return statementGone(file, unit.number, differ);
			return unit.kind === "block" ? halfBlock(file, unit, null) : cannotTell(file, unit, differ);
		}
		return verdict === "did not happen" && attempts >= MOST_ATTEMPTS ? diedTooOften(file, unit, attempts) : verdict;
	}
	/** A session line before `from` runs again, since what it set went with the session it ran in. */
	async #unitsFrom(file, from) {
		for (const unit of file.units) {
			if (unit.kind !== "session" && unit.number < from) continue;
			if (this.#job.signal.aborted) return STOPPED;
			const lost = unit.kind === "session" ? null : lostFor(file, unit, from);
			if (lost !== null) return sessionGone(file, unit, lost);
			const ended = await this.#unit(file, unit);
			if (ended !== void 0) return ended;
		}
	}
	/** Runs one unit and marks it finished, each kind at the moment that suits it. */
	async #unit(file, unit) {
		let before = null;
		let ended;
		switch (unit.kind) {
			case "session":
				ended = await this.#attempts(file, unit, async () => {
					this.#db.stray();
					await this.#statements(file, unit);
				});
				break;
			case "data":
				ended = await this.#attempts(file, unit, async () => {
					await this.#begin(file, unit, null);
					await this.#db.run("START TRANSACTION");
					await this.#statements(file, unit);
					await this.#record.finish(file.name, unit);
				});
				break;
			case "structure":
				ended = await this.#attempts(file, unit, async () => {
					before = await this.#tables.before(unit.structure);
					await this.#begin(file, unit, before);
					await this.#statements(file, unit);
				});
				ended ??= await this.#finish(file, unit);
				break;
			case "block":
			case "other":
				ended = await this.#attempts(file, unit, async () => {
					before = await this.#tables.before(null);
					await this.#begin(file, unit, before);
					this.#db.stray();
					await this.#statements(file, unit);
				});
				this.#tables.forget();
				ended ??= await this.#finish(file, unit);
		}
		if (ended === void 0) await this.#job.after(this.#db, file, unit, before);
		return ended;
	}
	async #begin(file, unit, before) {
		await this.#record.begin(file.name, unit, before);
		this.#waits.server.reset();
	}
	/** Apart from the attempts, because the statement has happened: a refusal here must leave its row. */
	async #finish(file, unit) {
		return await this.#whileBusy(file, unit, {
			work: async () => await this.#record.finish(file.name, unit),
			held: async () => ({
				tables: [RECORD],
				holders: await holdersOf(this.#db, [RECORD], this.#job.pace.waitSeconds)
			}),
			text: ({ holders }) => unrecorded(file, unit, holders)
		});
	}
	/** `once` until it goes through or MySQL refuses it for good, which leaves no row of the unit. */
	async #attempts(file, unit, once) {
		const { name, statements } = file;
		const work = async () => {
			this.#job.tell({
				kind: "running",
				file: name,
				statement: unit.number,
				count: statements
			});
			try {
				await once();
			} catch (error) {
				if (faultOf(error).errno !== null) {
					await this.#db.run("ROLLBACK");
					await this.#record.drop(name, unit);
				}
				throw error;
			}
		};
		try {
			return await this.#whileBusy(file, unit, {
				work,
				held: async () => await this.#heldFor(unit),
				text: ({ tables, holders }) => gaveUp(file, unit, tables, holders)
			});
		} catch (error) {
			if (error instanceof HalfBlock) return halfBlock(file, unit, error);
			const { errno, message } = faultOf(error);
			if (errno === null) throw error;
			return {
				kind: "refused",
				file: name,
				statement: unit.number,
				text: refusedBy(file, unit, message),
				error: {
					errno,
					message
				}
			};
		}
	}
	async #statements(file, unit) {
		for (const [index, text] of unit.statements.entries()) try {
			await this.#job.send(this.#db, file, unit, text);
		} catch (error) {
			const isRefused = faultOf(error).errno !== null;
			if (index === 0 || !isRefused || !(error instanceof Error)) throw error;
			throw new HalfBlock(text, error);
		}
	}
	/** Does `work` until nothing busy stops it, or for as long as the runner's patience lasts. */
	async #whileBusy(file, unit, { work, held, text }) {
		for (;;) {
			try {
				await work();
				return;
			} catch (error) {
				if (!faultOf(error).isBusy) throw error;
			}
			const pause = this.#waits.busy(unit).next();
			const on = await held();
			if (pause === void 0) return {
				kind: "busy",
				file: file.name,
				statement: unit.number,
				text: text(on),
				...on
			};
			this.#job.tell({
				kind: "waiting",
				for: "a busy table",
				...on
			});
			await this.#rest(pause);
			if (this.#job.signal.aborted) return STOPPED;
		}
	}
	/** Pauses without being silent for as long as MySQL would end the session, and the lock with it. */
	async #rest(length) {
		const { pace, signal } = this.#job;
		const silence = silenceOf(pace);
		for (let left = length; left > 0 && !signal.aborted; left -= silence) {
			await pace.sleep(Math.min(left, silence), signal);
			await this.#db.run("SELECT 1");
		}
	}
	/**
	* The tables a unit waited for and who has them open. Those it names come first: MySQL also
	* locks some that a foreign key ties to them, and does not say which it waited for. Who has
	* one of those open is told where nobody has a named one open.
	*/
	async #heldFor(unit) {
		const words = new Set(tokensOf(unit.text).map(nameIn));
		const named = (await tableNames(this.#db)).filter((name) => words.has(name));
		const tied = unit.kind === "structure" ? this.#tables.touched(unit.structure) : [];
		const own = [...named, RECORD];
		const holders = await holdersOf(this.#db, [.../* @__PURE__ */ new Set([...own, ...tied])], this.#job.pace.waitSeconds);
		if (holders === null || holders.length === 0) return {
			tables: named,
			holders
		};
		const first = holders.filter(({ table }) => table === EVERY_TABLE || own.includes(table));
		const shown = first.length > 0 ? first : holders;
		return {
			tables: [...new Set(shown.map(({ table }) => table))],
			holders: shown
		};
	}
};
/** What a session holds that locked the whole server, in the place of a table's name. */
const EVERY_TABLE = "every table";
/** Whether the statement `held` was asked in began after the refused one, among those MySQL still knows. */
const askedLater = (seen) => `EXISTS (SELECT 1 FROM performance_schema.events_statements_${seen} AS asked
           WHERE asked.thread_id = held.owner_thread_id AND asked.event_id <= held.owner_event_id
             AND asked.timer_start > refusal.began)`;
/**
* Who has one of `tables` open since before the statement that was just refused began to wait.
* Whoever asked for it later stood behind that statement, and is named by nobody: on a busy
* table that is the program itself. MySQL's own clock tells the two apart, by the statement a
* lock was asked in. One that MySQL no longer remembers is old. A session that only reads the
* record holds up no write to it, and nobody else. Whoever locked the whole server with
* FLUSH TABLES WITH READ LOCK, as a backup may, holds every table.
*/
async function holdersOf(db, tables, waitSeconds) {
	try {
		return (await db.rows(`WITH refusal AS (
         SELECT COALESCE(MAX(timer_end - IF(mysql_errno = 1205, ?, 0)), ~0) AS began
         FROM performance_schema.events_statements_history
         WHERE thread_id = PS_CURRENT_THREAD_ID() AND mysql_errno IN (${marks(BUSY.size)})
       )
       SELECT DISTINCT COALESCE(held.object_name, ?) AS held_table, thread.processlist_id AS connection_id,
         COALESCE(thread.processlist_user, '') AS user_name,
         COALESCE(thread.processlist_host, '') AS host_name
       FROM refusal JOIN performance_schema.metadata_locks AS held
       JOIN performance_schema.threads AS thread ON thread.thread_id = held.owner_thread_id
       WHERE held.lock_status = 'GRANTED' AND thread.processlist_id <> CONNECTION_ID()
         AND (held.object_type = 'GLOBAL' AND held.lock_type = 'SHARED'
           OR held.object_type = 'TABLE' AND held.object_schema = DATABASE()
             AND held.object_name IN (${marks(tables.length)})
             AND NOT (held.object_name = ? AND held.lock_type = 'SHARED_READ'))
         AND NOT ${askedLater("current")}
         AND NOT ${askedLater("history")}`, [
			waitSeconds * PICOSECONDS,
			...BUSY,
			EVERY_TABLE,
			...tables,
			RECORD
		])).map((row) => ({
			table: textIn(row, "held_table"),
			connection: numberAt(row, "connection_id"),
			user: textIn(row, "user_name"),
			host: textIn(row, "host_name")
		}));
	} catch (error) {
		if (MAY_NOT_READ.has(faultOf(error).errno ?? 0)) return null;
		throw error;
	}
}
/**
* Runs what the files still owe the database. A lost connection starts the
* whole sequence again on a new one, from the lock on, so there is one way in
* and the record is all a run knows. What bounds that is the count of attempts
* on a unit's row, and the runner's patience with a server that answers no unit.
* A table or a row that is busy while no unit runs goes the same way.
*/
async function runFiles(job) {
	if (new Set(job.files.map(({ name }) => name)).size !== job.files.length) {
		const twice = job.files.find(({ name }, index) => job.files.slice(index + 1).some((other) => other.name === name));
		throw new Error(`two files have the name ${twice?.name ?? ""}, which is what the record tells them apart by`);
	}
	const waits = new Waits(job.pace);
	while (!job.signal.aborted) {
		let db;
		try {
			db = new Database(await job.connect(), job.pace);
			const ended = await new Turn(job, db, waits).run();
			if (ended !== "reconnect") return ended;
		} catch (error) {
			const { isLost, isBusy } = faultOf(error);
			if (!isLost && !isBusy) throw error;
			const pause = waits.server.next();
			if (pause === void 0) throw error;
			if (pause > 0) {
				job.tell({
					kind: "waiting",
					for: "the database"
				});
				await job.pace.sleep(pause, job.signal);
			}
		} finally {
			await db?.close();
		}
	}
	return STOPPED;
}
// migrator/check.ts
const COPIES = "MySQL cannot do this while others write to the table, so every write to it waits until the statement is done, which on a large table takes long. Where that matters, look for a statement that MySQL does in place, or run it at a quiet hour.";
/**
* A demand of the statement's own is never replaced, since MySQL has to refuse
* here what it would refuse later. A table that only gets another name is not
* read at all, and dropping an index changes no row, so neither is asked about.
*/
function meanwhile(unit) {
	if (unit.kind !== "structure" || unit.structure.does !== "alter") return "writes go on";
	const { by, clauses, demands } = unit.structure;
	const { algorithm, lock } = demands;
	if (algorithm === "COPY" || lock === "SHARED" || lock === "EXCLUSIVE") return "writes wait";
	if (algorithm === "INSTANT" || lock === "NONE") return "writes go on";
	if (by === "DROP INDEX" || clauses.length === 0) return "writes go on";
	const more = [...algorithm === null ? ["ALGORITHM=INPLACE"] : [], ...lock === null ? ["LOCK=NONE"] : []];
	return { asks: [unit.text, ...more].join(by === "ALTER TABLE" ? ", " : " ") };
}
const UNSETTLED = {
	"did not happen": "It leaves every table's definition as it was, so a run that is cut off here cannot tell whether it happened. Leave it out where it changes nothing. Swap two names through a third one, in statements of their own.",
	"cannot tell": "The runner cannot tell from the tables' definitions that this statement did what it says, so a run that is cut off here would need a person. Write it as one or more statements that each add, drop, change or rename columns, indexes, constraints or tables by name."
};
/** The name of the check's own database, which has to be empty. */
async function emptyDatabase(connect, pace) {
	const db = new Database(await connect(), pace);
	try {
		const [first] = await holdings(db);
		if (first !== void 0) throw new Error(`check needs an empty database, and this one has the ${first.what} ${first.name}`);
		const [row] = await db.rows("SELECT COALESCE(DATABASE(), '') AS name");
		return textIn(row, "name");
	} finally {
		await db.close();
	}
}
/**
* Whether the text writes the check's own database in front of something that is
* in it. A name before a dot is a table's or its alias's as often, so the text
* alone cannot tell, and MySQL itself refuses a database there is not.
*/
async function namesDatabase(db, own, text) {
	const tokens = tokensOf(text);
	const behind = tokens.flatMap((token, index) => {
		return isMark(tokens[index + 1], ".") && isSameName(nameIn(token) ?? "", own) ? nameIn(tokens[index + 2]) ?? [] : [];
	});
	if (behind.length === 0) return false;
	return (await holdings(db)).some(({ name }) => behind.some((each) => isSameName(each, name)));
}
/**
* What the check last read of every table, over all its sessions. A judged
* structure statement reads again the tables it touches, before it runs and
* after. Everything is read at the edges of a stretch of judged statements,
* since a statement the check does not judge may change any table.
*/
var CheckReading = class {
	#tables = /* @__PURE__ */ new Map();
	#unnamed;
	/** The judged structure statements, in the order they began. */
	#judged = [];
	/** Per table, the first judged structure statement after its last reading, by its place in `#judged`. */
	#since = /* @__PURE__ */ new Map();
	/** The same for a table no reading has named, which the last reading of every table did not find. */
	#sinceEvery = 0;
	/** A statement the check does not judge has run since every table was read. */
	#isStale = false;
	/**
	* What the last judged structure statement is read again for, every table
	* where that is `null`, until it is. A run that lost its connection after
	* MySQL did the statement settles it from the record and never calls `after`.
	*/
	#after;
	constructor(unnamed) {
		this.#unnamed = unnamed;
	}
	get isStale() {
		return this.#isStale;
	}
	/** Before a judged structure statement, which may be sent again after a busy table. */
	async before(db, at, structure) {
		await this.#readAfter(db);
		if (this.#judged.at(-1)?.unit !== at.unit) this.#judged.push(at);
		const since = this.#judged.length - 1;
		if (this.#isStale || structure.does === "unknown") {
			await this.#readEvery(db, since, this.#isStale ? null : at);
			this.#isStale = false;
			this.#after = structure.does === "unknown" ? null : this.#touchedBy(structure);
			return;
		}
		const touched = this.#touchedBy(structure);
		this.#tell(at, await readAgain(db, this.#tables, touched));
		for (const name of touched) this.#since.set(name, since);
		this.#after = touched;
	}
	/** The runner's own table is no table of the files, as `tableNames` has it too. */
	#touchedBy(structure) {
		const touched = touchedBy(structure, this.#tables);
		return new Set([...touched].filter((name) => !isSameName(name, RECORD)));
	}
	/** After a judged structure statement: every table as that statement left it. */
	async after(db) {
		await this.#readAfter(db);
		return this.#tables;
	}
	async #readAfter(db) {
		const since = this.#judged.length;
		if (this.#after === null) await this.#readEvery(db, since, null);
		else if (this.#after !== void 0) {
			await readAgain(db, this.#tables, this.#after);
			for (const name of this.#after) this.#since.set(name, since);
		}
		this.#after = void 0;
	}
	/** Before a unit the check does not judge. `last` is the unit that ran before it. */
	async leave(db, last) {
		await this.#readAfter(db);
		if (this.#isStale) return;
		await this.#readEvery(db, this.#judged.length, last ?? null);
		this.#isStale = true;
	}
	/** After the last unit, where nothing the check does not judge came after the last reading of every table. */
	async end(db, last) {
		await this.#readAfter(db);
		await this.#readEvery(db, this.#judged.length, last);
	}
	/** `seen` where what changed is compared, which a stale reading cannot be. */
	async #readEvery(db, since, seen) {
		const names = /* @__PURE__ */ new Set([...await tableNames(db), ...this.#tables.keys()]);
		const changed = await readAgain(db, this.#tables, names);
		if (seen !== null) this.#tell(seen, changed);
		for (const name of names) this.#since.set(name, since);
		this.#sinceEvery = since;
	}
	/**
	* A table that changed though no statement since its last reading touched it.
	* Only a fault in the reader of statements (structure.ts) makes this happen,
	* and two such changes that undo each other before anything reads the table
	* are not seen. A run cut off anywhere in that stretch compares every table,
	* so the whole stretch is named.
	*/
	#tell(seen, changed) {
		for (const table of changed) {
			const from = this.#judged[this.#since.get(table) ?? this.#sinceEvery] ?? seen;
			this.#unnamed(from, seen, table);
		}
	}
};
const unnamedText = ({ file, unit }, table) => `From this statement up to statement ${unit.number} of ${file.name}, where it was seen, the table ${table} changed, and no statement names it. A run cut off anywhere in between would need a person. Write each change of the table as a statement that names it.`;
async function checkOf(options, pace) {
	const { connect, files, afterEach } = options;
	const own = await emptyDatabase(connect, pace);
	const unchecked = new Set(options.unchecked);
	const refusals = [];
	const copies = [];
	const remark = (into, { name }, unit, text) => {
		into.push({
			file: name,
			statement: unit.number,
			line: unit.line,
			text
		});
	};
	for (const file of files) {
		if (unchecked.has(file.name)) continue;
		for (const unit of file.units) for (const text of refusedByText(unit)) remark(refusals, file, unit, text);
	}
	const isRefused = ({ name }, { number }) => refusals.some(({ file, statement }) => file === name && statement === number);
	/** The tables of another engine that have been refused, each at the statement that showed it first. */
	const others = /* @__PURE__ */ new Set();
	const reading = new CheckReading((from, seen, table) => {
		remark(refusals, from.file, from.unit, unnamedText(seen, table));
	});
	/** The unit that ran last. */
	let last;
	const outcome = await runFiles({
		connect,
		lockName: null,
		files,
		unchecked,
		earlier: async () => await Promise.resolve({
			finished: [],
			unfinished: []
		}),
		tell: () => void 0,
		signal: new AbortController().signal,
		pace,
		begin: async () => await Promise.resolve(),
		send: async (db, file, unit, text) => {
			const isJudged = !unchecked.has(file.name);
			if (isJudged && unit.kind === "structure") await reading.before(db, {
				file,
				unit
			}, unit.structure);
			else if (!isJudged || unit.kind === "block" || unit.kind === "other") await reading.leave(db, last);
			const how = isJudged ? meanwhile(unit) : "writes go on";
			if (typeof how === "object") try {
				return await db.run(how.asks);
			} catch (error) {
				if (faultOf(error).errno === null) throw error;
			}
			await db.run(text);
			if (how !== "writes go on") remark(copies, file, unit, COPIES);
		},
		after: async (db, file, unit, before) => {
			last = {
				file,
				unit
			};
			if (unchecked.has(file.name)) return;
			if (unit.kind === "data" && await namesDatabase(db, own, unit.text)) remark(refusals, file, unit, NO_DATABASE);
			if (unit.kind === "structure") {
				const now = await reading.after(db);
				for (const [name, { engine }] of now) {
					if (engine === "InnoDB" || others.has(name)) continue;
					others.add(name);
					const text = `The table ${name} has the engine ${engine}, which does not undo a statement that is cut off. Leave the engine out or write ENGINE=InnoDB.`;
					remark(refusals, file, unit, text);
				}
				const verdict = settle({
					unit,
					hash: unit.hash,
					isUnchecked: false,
					before,
					now
				});
				if (verdict !== "happened" && !isRefused(file, unit)) remark(refusals, file, unit, UNSETTLED[verdict]);
			}
			const answer = await afterEach?.(db.connection, {
				file: file.name,
				statement: unit.number
			});
			if (typeof answer === "string") remark(refusals, file, unit, answer);
		}
	});
	if (outcome.kind === "busy") throw new Error(`check needs a database of its own. ${outcome.text}`);
	if (!reading.isStale && last !== void 0) {
		const db = new Database(await connect(), pace);
		try {
			await reading.end(db, last);
		} finally {
			await db.close();
		}
	}
	if ("text" in outcome) {
		const { file, statement, text } = outcome;
		const line = (files.find(({ name }) => name === file)?.units)?.find(({ number }) => number === statement)?.line ?? 1;
		refusals.push({
			file,
			statement,
			line,
			text
		});
	}
	const order = new Map(files.map(({ name }, index) => [name, index]));
	const inOrder = (one, other) => (order.get(one.file) ?? 0) - (order.get(other.file) ?? 0) || one.statement - other.statement;
	return {
		refusals: refusals.toSorted(inOrder),
		copies: copies.toSorted(inOrder)
	};
}
// migrator/migrate.ts
/** The system counts the delay in whole seconds, and takes none for its own default of two hours. */
const SHORTEST_DELAY = 1e3;
const LONGEST_DELAY = 3e4;
function requireKeepAlive(connection) {
	const { enableKeepAlive, keepAliveInitialDelay: delay = 0 } = connection.config;
	if (enableKeepAlive === true && delay >= SHORTEST_DELAY && delay <= LONGEST_DELAY) return connection;
	connection.destroy();
	throw new Error(`the connection needs enableKeepAlive: true and a keepAliveInitialDelay of ${SHORTEST_DELAY} to ${LONGEST_DELAY} milliseconds. Without them a runner whose server vanishes in the middle of a statement waits for two hours before it notices`);
}
async function requireInnoDb(db) {
	const others = await db.rows(`SELECT table_name AS name, engine AS engine FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND engine <> 'InnoDB'`);
	if (others.length > 0) {
		const tables = others.map((row) => `${textIn(row, "name")} (${textIn(row, "engine")})`);
		throw new Error(`only InnoDB undoes a statement that is cut off, and these tables are of another engine: ${tables.join(", ")}`);
	}
}
async function migrateWith({ waitSeconds, idleSeconds, ...options }, pace) {
	const paced = pacedBy(pace, {
		waitSeconds,
		idleSeconds
	});
	return await runFiles({
		...options,
		connect: async () => requireKeepAlive(await options.connect()),
		unchecked: new Set(options.unchecked),
		pace: paced,
		begin: requireInnoDb,
		send: async (db, _file, _unit, text) => await db.run(text),
		after: async () => await Promise.resolve()
	});
}
// migrator/status.ts
/** The connection that holds the lock, or nothing. */
async function holderOf(db, lockName) {
	const [row] = await db.rows("SELECT COALESCE(IS_USED_LOCK(?), 0) AS holder", [lockName]);
	const holder = numberAt(row, "holder");
	return holder === 0 ? null : holder;
}
/** Where a file stands, or nothing where it owes nothing. */
function standingOf(file, rows) {
	const owed = owes(file, rows);
	if (owed.is === "done") return null;
	const died = rows.find(({ isFinished }) => !isFinished);
	const standing = (statement) => ({
		at: {
			file: file.name,
			statement
		},
		isCutOff: died !== void 0
	});
	if (died !== void 0) return standing(died.number);
	switch (owed.is) {
		case "unit": return standing(owed.unit.number);
		case "changed":
		case "missing": return standing(owed.number);
		case "closing": return standing(0);
	}
}
async function read(db, { files, earlier }, isRunning) {
	const rows = await rowsOf(db);
	const finished = rows.hasTakenOver ? [] : (await earlier(db.connection)).finished;
	requireSameNames(files, finished);
	const owing = files.filter(({ name }) => !finished.includes(name)).flatMap((file) => standingOf(file, rows.of(file.name)) ?? []);
	const { at, isCutOff } = owing.find((each) => each.isCutOff) ?? owing[0] ?? {
		at: null,
		isCutOff: false
	};
	if (isRunning) return {
		kind: "running",
		at
	};
	if (at !== null && isCutOff) return {
		kind: "cut-off",
		...at
	};
	if (at === null && rows.hasTakenOver) return { kind: "up-to-date" };
	return {
		kind: "behind",
		files: owing.map((each) => each.at.file),
		isEarlierToBeTakenOver: !rows.hasTakenOver
	};
}
const isSamePlace = (one, other) => one?.file === other.file && one.statement === other.statement;
async function statusOf(options, pace) {
	const db = new Database(await options.connect(), pace);
	try {
		/** Where the last reading found a unit unfinished that nobody was at. */
		let left = null;
		for (;;) {
			const holder = await holderOf(db, options.lockName);
			const status = await read(db, options, holder !== null);
			if (holder !== await holderOf(db, options.lockName)) continue;
			if (status.kind !== "cut-off" || isSamePlace(left, status)) return status;
			left = status;
		}
	} finally {
		await db.close();
	}
}
async function recordedOf({ connect }, pace) {
	const db = new Database(await connect(), pace);
	try {
		return await recordedIn(db);
	} finally {
		await db.close();
	}
}
// migrator/index.ts
/** Runs what the files still owe the database, and goes on where an earlier run died. */
async function migrate(options) {
	return await migrateWith(options, PACE);
}
/** Where the database stands. Reads only, and waits for no runner. */
async function status(options) {
	return await statusOf(options, PACE);
}
/** Which files the record of a database holds. Reads only, and waits for no runner. */
async function recorded(options) {
	return await recordedOf(options, PACE);
}
/** Runs every file on an empty database and says which statements a cut-off run could not go on from. */
async function check(options) {
	return await checkOf(options, PACE);
}
export { check, migrate, migrationFile, recorded, repairRefused, status };
