import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { UP_WITHIN, serverIsUp, slice } from "./migrator-database.ts";
import { root } from "./workflow.ts";

/**
 * The built file, called as a program calls it, by each of the two programs
 * that run it. Everything else about the migrator is tested on its source.
 */

beforeAll(serverIsUp, UP_WITHIN);

const PROGRAM = `
import { createConnection } from "mysql2/promise";
import { check, migrate, migrationFile, recorded, status } from ${JSON.stringify(join(root, "dist", "migrator.js"))};

const { host, port, user, password, empty, database } = JSON.parse(process.env.AT);
const to = (name) => () =>
  createConnection({ host, port, user, password, database: name, enableKeepAlive: true, keepAliveInitialDelay: 10_000 });
const files = [migrationFile("1.sql", "CREATE TABLE a (id int); INSERT INTO a VALUES (1);")];
const earlier = async () => ({ finished: [], unfinished: [] });
const shared = { connect: to(database), lockName: database, files, earlier };
const events = [];
const answers = {
  report: await check({ connect: to(empty), files, unchecked: [] }),
  before: await status(shared),
  outcome: await migrate({
    ...shared,
    unchecked: [],
    tell: (event) => events.push(event.kind),
    signal: new AbortController().signal,
  }),
  after: await status(shared),
  recorded: await recorded(shared),
  events,
};
console.log(JSON.stringify(answers));
`;

describe("the built migrator", () => {
  for (const runtime of ["node", "bun"]) {
    test(`checks, migrates and says where it stands under ${runtime}`, async () => {
      await using empty = await slice();
      await using database = await slice();
      const probe = await database.connect();
      const { host, port, user } = probe.config;
      await probe.end();
      const at = {
        host,
        port,
        user,
        password: "db-gate",
        empty: empty.name,
        database: database.name,
      };
      const program = Bun.spawn(
        [runtime, ...(runtime === "node" ? ["--input-type=module"] : []), "--eval", PROGRAM],
        // Below the repo, so that the program finds the repo's own mysql2.
        { cwd: join(root, "tests"), env: { ...Bun.env, AT: JSON.stringify(at) }, stderr: "pipe" },
      );
      const [said, wrong, status] = await Promise.all([
        new Response(program.stdout).text(),
        new Response(program.stderr).text(),
        program.exited,
      ]);
      expect({ status, wrong }).toMatchObject({ status: 0 });
      expect(JSON.parse(said)).toEqual({
        report: { refusals: [], copies: [] },
        before: { kind: "behind", files: ["1.sql"], isEarlierToBeTakenOver: true },
        outcome: { kind: "up-to-date" },
        after: { kind: "up-to-date" },
        recorded: { finished: ["1.sql"], unfinished: [] },
        events: ["running", "running", "finished"],
      });
      expect(await database.ask("SELECT id FROM a")).toEqual([{ id: 1 }]);
    }, 60_000);
  }
});
