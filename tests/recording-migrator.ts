/**
 * The third shape of `db:migrate`: a program on this repo's own migrator, which
 * hands it the files its journal names, in the journal's order, or without a
 * journal every file by its name. It does what docs/migrator.md shows and
 * nothing else.
 */
import { readdir } from "node:fs/promises";

import { createConnection } from "mysql2/promise";

import { isList, mapAt, textAt } from "../.github/actions/_lib/foreign.ts";
import { migrate, migrationFile } from "../migrator/index.ts";

const url = Bun.env["DATABASE_URL"];
if (url === undefined || url === "") throw new Error("DATABASE_URL is not set");

const folder = Bun.argv[2];
if (folder === undefined) throw new Error("usage: recording-migrator.ts <migrations folder>");

async function namedBy(file: Bun.BunFile): Promise<string[]> {
  const journal: unknown = await file.json();
  const entries = mapAt({ journal }, "journal")["entries"];
  return (isList(entries) ? entries : []).map((entry) => `${textAt(entry, "tag")}.sql`);
}

const journal = Bun.file(`${folder}/meta/_journal.json`);
const names = (await journal.exists())
  ? await namedBy(journal)
  : (await readdir(folder)).filter((name) => name.endsWith(".sql")).toSorted();

const outcome = await migrate({
  connect: async () =>
    await createConnection({ uri: url, enableKeepAlive: true, keepAliveInitialDelay: 10_000 }),
  lockName: new URL(url).pathname,
  files: await Promise.all(
    names.map(async (name) => migrationFile(name, await Bun.file(`${folder}/${name}`).text())),
  ),
  unchecked: [],
  earlier: async () => await Promise.resolve({ finished: [], unfinished: [] }),
  tell: () => undefined,
  signal: new AbortController().signal,
});
if (outcome.kind !== "up-to-date") {
  throw new Error("text" in outcome ? outcome.text : `the run ended as ${outcome.kind}`);
}
