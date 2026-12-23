import { expect, test } from "bun:test";
import { join } from "node:path";

import {
  appliedMigrations,
  landedMigrations,
  type RuleFor,
} from "../.github/actions/db-upgrade/applied-migrations.ts";
import { baseLineages } from "../.github/actions/db-upgrade/base-lineage.ts";

import { lineage, type Migration } from "./lineage.ts";
import { committed, headOf } from "./repo.ts";
import { type Tree, without } from "./tree.ts";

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

/** The rule of a migrator that never reads a landed file again. */
const NO_RULE: RuleFor = () => undefined;

/** What the check says of the checkout at `root`. */
async function answerAt(root: string, rev: string, ruleFor: RuleFor) {
  const { lineages, problems } = await baseLineages(root, rev);
  expect(problems).toEqual([]);
  expect(lineages).toHaveLength(1);
  const { landed, problems: unreadable } = await landedMigrations(root, rev, lineages);
  if (unreadable.length > 0) return { repaired: [], problems: unreadable };
  return await appliedMigrations(root, rev, landed, ruleFor);
}

/** What it says of a branch that turns `base` into `branch`. */
async function answerOf(base: Tree, branch: Tree, ruleFor: RuleFor) {
  const repo = await committed(base, { ...branch, "README.md": "the branch\n" });
  return await answerAt(repo.root, await headOf(repo.root, "HEAD^"), ruleFor);
}

async function problemsOf(base: Tree, branch: Tree, project = "."): Promise<readonly string[]> {
  const repo = await committed(base, { ...branch, "README.md": "the branch\n" });
  const rev = await headOf(repo.root, "HEAD^");
  return (await answerAt(join(repo.root, project), rev, NO_RULE)).problems;
}

/** Each names the wrong check that lets it by. */
const REWRITES: readonly {
  readonly what: string;
  /** The landed file is there with another text, which is what a migrator's rule can take. */
  readonly isChangedFile?: true;
  readonly branch: Tree;
  readonly says: readonly string[];
}[] = [
  {
    // One that compares the schema, or the statements alone.
    what: "a comment added to a migration",
    isChangedFile: true,
    branch: lineage("drizzle", THING, { ...FILLED, sql: `-- the first row\n${FILLED.sql}` }),
    says: ["0001_filled.sql is changed"],
  },
  {
    // One that decodes both sides to text before comparing them.
    what: "a byte order mark put before a migration",
    isChangedFile: true,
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
    says: ["the journal gives 0001_filled another `when`"],
  },
  {
    // One that looks each migration up by its name and never at its place.
    what: "landed migrations listed in another order",
    branch: lineage("drizzle", FILLED, THING),
    says: ["the journal lists them in another order, from 0000_thing on"],
  },
];

for (const { what, branch, says } of REWRITES) {
  test(`${what} is refused by name`, async () => {
    const problems = await problemsOf(BASE, branch);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`already has in drizzle: ${says.join("; ")}. A database`);
  });
}

/** One that asks the migrator about the whole lineage and stops there where it answers nothing. */
for (const { what, branch, says } of REWRITES.filter((each) => each.isChangedFile !== true)) {
  test(`${what} is refused with a migrator that can take any other text`, async () => {
    const { problems } = await answerOf(BASE, branch, () => () => null);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`already has in drizzle: ${says.join("; ")}. A database`);
  });
}

test("a changed file is the migrator's own to judge, by its text then and now", async () => {
  const asked: string[][] = [];
  const branch = lineage(
    "drizzle",
    { ...THING, sql: "SELECT 1;\n" },
    { ...FILLED, sql: "SELECT 2;\n" },
    LATER,
  );

  const answer = await answerOf(BASE, branch, () => (name, was, now) => {
    asked.push([name, was, now]);
    return name === "0000_thing.sql" ? "Put it back." : null;
  });

  expect(asked).toEqual([
    ["0000_thing.sql", THING.sql, "SELECT 1;\n"],
    ["0001_filled.sql", FILLED.sql, "SELECT 2;\n"],
  ]);
  expect(answer.repaired).toEqual(["drizzle/0001_filled.sql"]);
  expect(answer.problems).toHaveLength(1);
  expect(answer.problems[0]).toContain("this branch changes drizzle/0000_thing.sql, which");
  expect(answer.problems[0]).toEndWith("already has. Put it back.");
});

/** One that lets a lineage have a rule rather than a migration. */
test("a changed file without a rule is refused beside one whose rule can take it", async () => {
  const branch = lineage(
    "drizzle",
    { ...THING, sql: "SELECT 1;\n" },
    { ...FILLED, sql: "SELECT 2;\n" },
  );

  const { repaired, problems } = await answerOf(BASE, branch, ({ tag }) =>
    tag === FILLED.tag ? () => null : undefined,
  );

  expect(repaired).toEqual(["drizzle/0001_filled.sql"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("already has in drizzle: 0000_thing.sql is changed. A database");
});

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

/** One that hands git the folder as a pattern, which a leading colon makes it. */
test("a rewrite in a folder whose name git would read as a pattern is refused", async () => {
  const problems = await problemsOf(
    lineage(":mig", THING, FILLED),
    lineage(":mig", THING, { ...FILLED, sql: "SELECT 1;\n" }),
  );

  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("0001_filled.sql is changed");
});

/** One that compares commits: the migrator runs the checkout, which a build step can have changed. */
test("a rewrite the checkout has and no commit does is refused", async () => {
  const repo = await committed(BASE, { ...BASE, "README.md": "the branch\n" });
  const rev = await headOf(repo.root, "HEAD^");
  await Bun.write(join(repo.root, "drizzle/0001_filled.sql"), "SELECT 1;\n");

  const { problems } = await answerAt(repo.root, rev, NO_RULE);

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

/**
 * What a branch does to a landed entry when it lists its own migration before
 * it. Whether a deployed database runs that new one is not asked here.
 */
test("a landed entry that is only renumbered passes", async () => {
  const problems = await problemsOf(BASE, lineage("drizzle", THING, LATER, FILLED));

  expect(problems).toEqual([]);
});

const LISTLESS = { ...BASE, [JOURNAL]: '{"entries":{}}\n' };
const UNTAGGED = { ...BASE, [JOURNAL]: '{"entries":[{"when":1000}]}\n' };
const CONFLICTED = { ...BASE, [JOURNAL]: `<<<<<<< ours\n${BASE[JOURNAL] ?? ""}` };

/** An unreadable journal read as an empty one names no migration to compare, and passes. */
for (const { what, base, branch, whose } of [
  { what: "a base journal without a list", base: LISTLESS, branch: BASE, whose: "" },
  { what: "an entry without a tag", base: BASE, branch: UNTAGGED, whose: "this branch" },
  { what: "a journal left in conflict", base: BASE, branch: CONFLICTED, whose: "this branch" },
]) {
  test(`${what} is refused as unreadable`, async () => {
    const problems = await problemsOf(base, branch);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${JOURNAL} on ${whose}`);
    expect(problems[0]).toContain("is not a migration journal");
  });
}
