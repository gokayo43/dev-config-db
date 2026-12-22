import { expect, test } from "bun:test";
import { join } from "node:path";

import { appliedMigrations } from "../.github/actions/db-upgrade/applied-migrations.ts";
import { baseLineages } from "../.github/actions/db-upgrade/base-lineage.ts";

import { lineage, type Migration } from "./lineage.ts";
import { committed, headOf } from "./repo.ts";
import { type Tree } from "./tree.ts";

/**
 * A migration the base ref has stays as it is. Decided out of git and the
 * checkout alone, so the function is driven directly; `upgrade.test.ts` has the
 * one case that shows the gate asks it.
 *
 * The edits here move rows or nothing at all, because those are the ones a
 * schema comparison calls equal.
 */

const JOURNAL = "drizzle/meta/_journal.json";

const THING: Migration = {
  tag: "0000_thing",
  when: 1_000,
  sql: "CREATE TABLE `thing` (`id` int);\n",
};
const FILLED: Migration = {
  tag: "0001_filled",
  when: 2_000,
  sql: "INSERT INTO `thing` VALUES (1);\n",
};
const LATER: Migration = {
  tag: "0002_later",
  when: 3_000,
  sql: "INSERT INTO `thing` VALUES (2);\n",
};

const BASE = lineage("drizzle", THING, FILLED);

/** `tree` without `path`. */
function without(tree: Tree, path: string): Tree {
  return Object.fromEntries(Object.entries(tree).filter(([held]) => held !== path));
}

/** What the check says of a branch that turns `base` into `branch`. */
async function problemsOf(base: Tree, branch: Tree, project = "."): Promise<readonly string[]> {
  const repo = await committed(base, { ...branch, "README.md": "the branch\n" });
  const root = join(repo.root, project);
  const rev = await headOf(repo.root, "HEAD^");
  const { lineages, problems } = await baseLineages(root, rev);
  expect(problems).toEqual([]);
  expect(lineages).toHaveLength(1);
  return (await appliedMigrations(root, rev, lineages)).problems;
}

/** Each names the wrong check that lets it by. */
const REWRITES: readonly {
  readonly what: string;
  readonly branch: Tree;
  readonly says: readonly string[];
}[] = [
  {
    // One that compares the schema, or the statements alone.
    what: "a comment added to a migration",
    branch: lineage("drizzle", THING, { ...FILLED, sql: `-- the first row\n${FILLED.sql}` }),
    says: ["0001_filled.sql is changed"],
  },
  {
    // One that decodes both sides to text before comparing them.
    what: "a byte order mark put before a migration",
    branch: lineage("drizzle", THING, { ...FILLED, sql: `\uFEFF${FILLED.sql}` }),
    says: ["0001_filled.sql is changed"],
  },
  {
    // One that asks only the migrations the branch still has.
    what: "a migration removed, file and entry",
    branch: lineage("drizzle", THING),
    says: ["0001_filled.sql is gone", "the journal no longer names 0001_filled"],
  },
  {
    // One that compares journals alone.
    what: "a migration's file removed and its entry kept",
    branch: without(BASE, "drizzle/0001_filled.sql"),
    says: ["0001_filled.sql is gone"],
  },
  {
    // One that follows a rename and finds the content unchanged.
    what: "a migration renamed, file and entry",
    branch: lineage("drizzle", THING, { ...FILLED, tag: "0001_rows" }),
    says: ["0001_filled.sql is gone", "the journal no longer names 0001_filled"],
  },
  {
    // One that compares files alone.
    what: "a journal entry given a later clock",
    branch: lineage("drizzle", THING, { ...FILLED, when: 2_500 }),
    says: ["the journal entry of 0001_filled is changed"],
  },
  {
    // One that compares the clock and not how the file is run.
    what: "a journal entry given other breakpoints",
    branch: { ...BASE, [JOURNAL]: (BASE[JOURNAL] ?? "").replace("true", "false") },
    says: ["the journal entry of 0000_thing is changed"],
  },
];

for (const { what, branch, says } of REWRITES) {
  test(`${what} is refused by name`, async () => {
    const problems = await problemsOf(BASE, branch);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`already has in drizzle: ${says.join("; ")}. A database`);
  });
}

/** A run that stopped at the first would cost its author a run per migration. */
test("every rewritten migration is named in one run", async () => {
  const problems = await problemsOf(
    BASE,
    lineage("drizzle", { ...THING, sql: "SELECT 1;\n" }, { ...FILLED, sql: "SELECT 2;\n" }),
  );

  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("0000_thing.sql is changed; 0001_filled.sql is changed");
});

/** git names paths from the top of the repository, and a lineage is named from its project. */
test("a rewrite in a project below the top of the repository is refused", async () => {
  const problems = await problemsOf(
    lineage("app/drizzle", THING, FILLED),
    lineage("app/drizzle", THING, { ...FILLED, sql: "SELECT 1;\n" }),
    "app",
  );

  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("0001_filled.sql is changed");
});

/** One that holds the whole directory still refuses the change every branch makes. */
test("a new migration, a snapshot, a test and a file no journal names may all change", async () => {
  const beside = (text: string): Tree => ({
    "drizzle/meta/0001_snapshot.json": `{"text":"${text}"}\n`,
    "drizzle/0001_filled.test.ts": `// ${text}\n`,
    "drizzle/by-hand.sql": `-- ${text}\n`,
  });

  const problems = await problemsOf(
    { ...BASE, ...beside("before") },
    { ...lineage("drizzle", THING, FILLED, LATER), ...beside("after") },
  );

  expect(problems).toEqual([]);
});

/** What a branch does to the entries after its own when another migration lands beside it. */
test("a journal entry that is only renumbered passes", async () => {
  const problems = await problemsOf(BASE, {
    ...BASE,
    [JOURNAL]: (BASE[JOURNAL] ?? "").replace('"idx": 1', '"idx": 7'),
  });

  expect(problems).toEqual([]);
});

/** An unreadable journal read as an empty one names no migration to compare, and passes. */
test("a journal that cannot be read is refused on whichever side it is", async () => {
  const listless = { ...BASE, [JOURNAL]: '{"entries":{}}\n' };
  const untagged = { ...BASE, [JOURNAL]: '{"entries":[{"when":1000}]}\n' };
  const conflicted = { ...BASE, [JOURNAL]: `<<<<<<< ours\n${BASE[JOURNAL] ?? ""}` };

  expect((await problemsOf(listless, BASE))[0]).toContain("is not a migration journal");
  expect((await problemsOf(BASE, untagged))[0]).toContain(
    `${JOURNAL} on this branch is not a migration journal`,
  );
  expect((await problemsOf(BASE, conflicted))[0]).toContain(
    `${JOURNAL} on this branch is not a migration journal`,
  );
});
