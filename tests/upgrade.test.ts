import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Verdict } from "../.github/actions/_lib/annotations.ts";
import { notRun, type Ran } from "../.github/actions/db-upgrade/ran.ts";
import { upgradeGate } from "../.github/actions/db-upgrade/upgrade.ts";

import { lineage, migratesFrom, type Migration, scripted } from "./lineage.ts";
import { MYSQL, PRODUCTS, type Product, emptyDatabase, query } from "./servers.ts";
import { committed, type Repo } from "./repo.ts";
import { type Tree } from "./tree.ts";

/**
 * The property the replay gate cannot reach, against a real server and a real
 * git history: a database built by upgrading equals a database built fresh.
 *
 * Every case here is a repository rather than a directory — the gate reads the
 * base ref out of git and rolls the lineage back to it, so a fixture without
 * history would be grading nothing. `repo.ts` is what makes one and commits to
 * it; the migrator is drizzle's own in most cases, because what is under test is
 * exactly what that migrator does with a migration it has already applied. The
 * cases of a program on this repo's migrator are the last ones here.
 *
 * Both products, for the reason every server-touching suite here runs against
 * both: the verdict rests on two dumps taken by the image's own client, and the
 * journal it reads back is the one the MySQL family keeps per database.
 */

const JOURNALLED = join(import.meta.dir, "journalled-migrator.ts");

const CREATES_THING: Migration = {
  tag: "0000_thing",
  when: 1_000,
  sql: "CREATE TABLE `thing` (\n\t`id` int NOT NULL,\n\tCONSTRAINT `thing_id` PRIMARY KEY(`id`)\n);\n",
};

/** The migration a well-behaved branch adds: a new file, after the ones that have run. */
const ADDS_SLUG: Migration = {
  tag: "0001_slug",
  when: 2_000,
  sql: "ALTER TABLE `thing` ADD `slug` varchar(80);\n",
};

/** A migration that moves rows and leaves the schema alone, which no schema comparison sees. */
const FILLS_THING: Migration = {
  tag: "0001_filled",
  when: 2_000,
  sql: "INSERT INTO `thing` VALUES (1);\n",
};

/** What every case starts from: one applied migration, as the base ref carries it. */
function deployed(): Tree {
  return { ...migratesFrom(JOURNALLED, "drizzle"), ...lineage("drizzle", CREATES_THING) };
}

/**
 * The gate against a fresh database this case's own branch built, which is
 * what an upgrade has to arrive at — so every case migrates the fresh
 * database first, exactly as the replay step does before this one runs.
 */
async function gated(product: Product, repo: Repo): Promise<Verdict> {
  const url = await emptyDatabase(product);
  await repo.migrate(url);
  return await upgradeGate({
    root: repo.root,
    url,
    image: product.image,
    event: { baseRef: "", before: "" },
    upgraded: join(repo.root, "upgraded.schema"),
  });
}

for (const product of PRODUCTS) {
  describe(product.name, () => {
    const ran = async (repo: Repo): Promise<Verdict> => await gated(product, repo);

    test("a branch that adds a migration reaches the schema a fresh database gets", async () => {
      const repo = await committed(deployed(), {
        ...deployed(),
        ...lineage("drizzle", CREATES_THING, ADDS_SLUG),
      });

      const verdict = await ran(repo);

      expect(verdict.problems).toEqual([]);
      expect(verdict.note).toContain("reaches the schema a fresh one gets");
      // The upgraded schema is on disk whichever way the comparison went.
      expect(await Bun.file(join(repo.root, "upgraded.schema")).exists()).toBe(true);
    }, 120_000);

    /**
     * A migration that ran is edited where only rows feel it: a fresh database
     * gets the new row, a deployed one keeps the old, and both have the same
     * schema. `applied-migrations.test.ts` holds every way a migration can be
     * rewritten; this is the gate asking.
     */
    for (const first of ["", "-- changed from statement 1: a database refused it\n"]) {
      test(`editing a migration that has already been applied is refused, rows alone included${first === "" ? "" : ", whatever its first line says to a migrator that cannot read it"}`, async () => {
        const both = {
          ...migratesFrom(JOURNALLED, "drizzle"),
          ...lineage("drizzle", CREATES_THING, FILLS_THING),
        };
        const repo = await committed(both, {
          ...both,
          "drizzle/0001_filled.sql": `${first}INSERT INTO \`thing\` VALUES (2);\n`,
        });

        const verdict = await ran(repo);

        expect(verdict.problems).toHaveLength(1);
        expect(verdict.problems[0]).toContain("0001_filled.sql is changed");
        expect(verdict.note).toBeUndefined();
      }, 120_000);
    }

    /**
     * The other shape that reaches the same place: the file is new, its place in
     * the order is not. A migration whose clock sits behind the high-water mark
     * is skipped forever on every deployed database and applied on every fresh
     * one — which is what rebasing a generated migration under a colleague's
     * produces.
     */
    test("a migration inserted behind one that has already been applied is refused", async () => {
      const repo = await committed(deployed(), {
        ...migratesFrom(JOURNALLED, "drizzle"),
        ...lineage(
          "drizzle",
          { tag: "0000_earlier", when: 500, sql: "CREATE TABLE `earlier` (`id` int);\n" },
          CREATES_THING,
        ),
      });

      const verdict = await ran(repo);

      expect(verdict.problems).toHaveLength(1);
      expect(verdict.problems[0]).toContain("does not reach the schema a fresh database gets");
      expect(verdict.problems[0]).toContain("it is a new one that a deployed database passes over");
      // Never a refusal with nothing to show for itself: the log carries the
      // line the two schemas part at.
      expect(verdict.log).toContain("earlier");
    }, 120_000);

    /**
     * Moving the lineage strands every deployed database whose journal names it,
     * and no schema comparison can un-strand one — so it is refused where the
     * lineages are read, before anything is replayed.
     */
    test("a lineage the base ref carried and this tree does not is refused", async () => {
      const repo = await committed(deployed(), {
        ...migratesFrom(JOURNALLED, "elsewhere"),
        ...lineage("elsewhere", CREATES_THING),
      });

      const verdict = await ran(repo);

      expect(verdict.problems).toHaveLength(1);
      expect(verdict.problems[0]).toContain("carries the migration lineage drizzle");
      expect(verdict.problems[0]).toContain("strands every database that has one");
    }, 120_000);

    /**
     * The branch's own files are what the checkout holds afterwards, including
     * on the run that failed: the gate rolls the lineage back to the base ref to
     * replay it, and a checkout left holding another commit's migrations is a
     * developer's tree quietly rewritten.
     */
    test("the branch's own migrations are back in the checkout when the gate is done", async () => {
      const branch = {
        ...migratesFrom(JOURNALLED, "drizzle"),
        ...lineage("drizzle", CREATES_THING, ADDS_SLUG),
      };
      const repo = await committed(deployed(), branch);

      await ran(repo);

      const files = branch["drizzle/meta/_journal.json"];
      expect(files).toBeDefined();
      expect(await Bun.file(join(repo.root, "drizzle/meta/_journal.json")).text()).toBe(
        files ?? "",
      );
      expect(await Bun.file(join(repo.root, "drizzle/0001_slug.sql")).exists()).toBe(true);
    }, 120_000);

    /**
     * The check that reads the journal back, and the reason it exists: the base
     * phase runs THIS branch's `db:migrate` over the base ref's files, because
     * it is the only migrator there is. A lineage the base ref carried that the
     * branch's script no longer names is then missing from both halves of the
     * comparison and compares equal — while every database deployed from that
     * commit keeps everything the lineage built.
     *
     * The most plausible wrong implementation is to read the journal and do
     * nothing with it, which is what this repo shipped until this case existed:
     * the whole gate stays green here, and says a branch that stopped migrating
     * `extra` converges.
     */
    test("a lineage the base ref carried that this branch no longer migrates is refused", async () => {
      const both = {
        ...scripted(`bun run ${JOURNALLED} ./drizzle && bun run ${JOURNALLED} ./extra`),
        ...lineage("drizzle", CREATES_THING),
        ...lineage("extra", {
          tag: "0000_other",
          when: 1_500,
          sql: "CREATE TABLE `other` (`id` int);\n",
        }),
      };
      // The branch keeps both lineage directories — a deleted one is refused
      // earlier, by the lineage read — and stops naming one of them.
      const repo = await committed(both, { ...both, ...migratesFrom(JOURNALLED, "drizzle") });

      const verdict = await ran(repo);

      expect(verdict.problems).toHaveLength(1);
      expect(verdict.problems[0]).toContain("carries the migration lineage extra");
      expect(verdict.problems[0]).toContain("does not run all of it");
      expect(verdict.note).toBeUndefined();
    }, 180_000);

    /**
     * The commit before migrations existed: there is no deployed schema to
     * upgrade from, so this is a pass with a notice rather than a refusal. The
     * shape it must not be confused with is a checkout that cannot say, which is
     * the shallow case below.
     */
    test("a base ref carrying no lineage at all passes, saying there is nothing to upgrade from", async () => {
      const repo = await committed(scripted(`bun run ${JOURNALLED} ./drizzle`), deployed());

      const verdict = await ran(repo);

      expect(verdict.problems).toEqual([]);
      expect(verdict.note).toContain("carries no migration lineage");
    }, 120_000);

    /**
     * The database this gate builds is its own and is gone again, whichever way
     * the run went — a scratch database left behind is one the next run of the
     * same checkout meets instead of creating.
     */
    test("the database it replays into is dropped when it is done", async () => {
      const repo = await committed(deployed(), {
        ...deployed(),
        ...lineage("drizzle", CREATES_THING, ADDS_SLUG),
      });

      await ran(repo);

      const left = await query(
        await emptyDatabase(product),
        "select schema_name as name from information_schema.schemata where schema_name like 'upgrade\\_path\\_%'",
      );
      expect(left).toEqual([]);
    }, 120_000);
  });
}

/**
 * A first commit has no parent, which is a pass with a notice rather than a
 * refusal: there is no earlier schema for a deployed database to have been built
 * from. The shape that must NOT be passed this way is a checkout that cannot
 * answer — `repo.ts`'s shallow case, below.
 */
test("a commit with no parent has nothing to upgrade from, and says so", async () => {
  const product = PRODUCTS[0];
  if (product === undefined) throw new Error("this repo certifies no server product");
  const repo = await committed(deployed());
  const url = await emptyDatabase(product);
  await repo.migrate(url);

  const verdict = await upgradeGate({
    root: repo.root,
    url,
    image: product.image,
    event: { baseRef: "", before: "" },
    upgraded: join(repo.root, "upgraded.schema"),
  });

  expect(verdict.problems).toEqual([]);
  expect(verdict.note).toContain("no parent in the checkout");
}, 120_000);

/**
 * And the shape that looks identical from inside and means the opposite: a
 * shallow clone has a parent somewhere, just not here. Reading that as "nothing
 * to upgrade from" is a gate passing every run of every repo checked out the way
 * GitHub checks one out by default.
 */
test("a shallow checkout is refused rather than read as having no history", async () => {
  const product = PRODUCTS[0];
  if (product === undefined) throw new Error("this repo certifies no server product");
  const repo = await committed(deployed(), {
    ...deployed(),
    ...lineage("drizzle", CREATES_THING, ADDS_SLUG),
  });
  const shallow = await repo.shallow();
  const url = await emptyDatabase(product);

  const verdict = await upgradeGate({
    root: shallow,
    url,
    image: product.image,
    event: { baseRef: "", before: "" },
    upgraded: join(shallow, "upgraded.schema"),
  });

  expect(verdict.problems).toHaveLength(1);
  expect(verdict.problems[0]).toContain("the checkout is shallow");
  expect(verdict.problems[0]).toContain("fetch-depth: 0");
}, 120_000);

/**
 * A program on this repo's own migrator, which MariaDB never has. A deployed
 * database of such a program can have been refused a statement in the middle of a
 * landed file, and then reads the rest of that file again.
 */
describe("a program on this repo's migrator", () => {
  const RECORDING = join(import.meta.dir, "recording-migrator.ts");

  const CODES = [
    "CREATE TABLE `code` (`id` int NOT NULL, `text` varchar(80) NOT NULL, PRIMARY KEY (`id`))",
    "INSERT INTO `code` VALUES (1, 'a'), (2, 'b')",
    "ALTER TABLE `code` ADD UNIQUE KEY `code_text` (`text`)",
  ];
  const codes = (...statements: readonly string[]): Migration => ({
    tag: "0001_codes",
    when: 2_000,
    sql: `${statements.join(";\n")};\n`,
  });
  const LANDED = codes(...CODES);
  /** The third statement as two, so that a code two rows have no longer stops it. */
  const repairedTo = (key: string): Migration =>
    codes(
      `-- changed from statement 3: two rows have one code\n${CODES[0]}`,
      CODES[1] ?? "",
      "DELETE FROM `code` WHERE `id` = 2",
      `ALTER TABLE \`code\` ADD UNIQUE KEY \`${key}\` (\`text\`)`,
    );
  const LATER: Migration = { ...ADDS_SLUG, tag: "0002_slug", when: 3_000 };

  const on = (...migrations: readonly Migration[]): Tree => ({
    ...migratesFrom(RECORDING, "drizzle"),
    ...lineage("drizzle", ...migrations),
  });

  async function ranOnMySql(base: Tree, branch: Tree): Promise<Verdict> {
    return await gated(MYSQL, await committed(base, branch));
  }

  for (const [what, ...branch] of [
    ["an ordinary new migration", CREATES_THING, LANDED, LATER],
    [
      "a landed file repaired from the statement a database refused",
      CREATES_THING,
      repairedTo("code_text"),
    ],
  ] as const) {
    test(`${what} reaches the schema a fresh database gets`, async () => {
      const verdict = await ranOnMySql(on(CREATES_THING, LANDED), on(...branch));

      expect(verdict.problems).toEqual([]);
      expect(verdict.note).toContain("reaches the schema a fresh one gets");
    }, 120_000);
  }

  test("a repair that ends in another schema is refused, and the file is named with the two ways out", async () => {
    const verdict = await ranOnMySql(
      on(CREATES_THING, LANDED),
      on(CREATES_THING, repairedTo("one_code")),
    );

    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("does not reach the schema a fresh database gets");
    expect(verdict.problems[0]).toContain("This branch repairs drizzle/0001_codes.sql");
    expect(verdict.problems[0]).toContain("in a new migration of this same pull request");
    expect(verdict.problems[0]).toContain("`upgrade-gate: false`");
    expect(verdict.problems[0]).toContain("Where this branch also adds a migration");
    expect(verdict.problems[0]).toContain("the new file belongs last");
    expect(verdict.problems[0]).not.toContain("are as they were");
    expect(verdict.log).toContain("one_code");
  }, 120_000);

  /** This migrator reads no clock, so an author who was sent to the newest one would change it for nothing. */
  test("a new file before a landed one is refused, and told to go last", async () => {
    const named = { tag: "0001_name", when: 9_000, sql: "ALTER TABLE `thing` ADD `name` int;\n" };
    const verdict = await ranOnMySql(
      on(CREATES_THING, ADDS_SLUG),
      on(CREATES_THING, named, ADDS_SLUG),
    );

    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("does not reach the schema a fresh database gets");
    expect(verdict.problems[0]).toContain("The migrations that have run are as they were");
    expect(verdict.problems[0]).toContain("the new file belongs last");
    expect(verdict.problems[0]).not.toContain("clock");
  }, 120_000);

  /**
   * Drizzle never reads its file again, and the rows of this one reach fresh
   * databases alone. Both lineages have a file of the edited one's name, so the
   * record holds that name too, for the other file.
   */
  test("a file that drizzle's migrator ran in the same program may not be repaired", async () => {
    const both = {
      ...scripted(`bun run ${JOURNALLED} ./drizzle && bun run ${RECORDING} ./extra`),
      ...lineage("drizzle", CREATES_THING, FILLS_THING),
      ...lineage("extra", {
        ...FILLS_THING,
        when: 2_500,
        sql: "CREATE TABLE `other` (`id` int);\n",
      }),
    };

    const verdict = await ranOnMySql(both, {
      ...both,
      "drizzle/0001_filled.sql":
        "-- changed from statement 1: a database refused it\nINSERT INTO `thing` VALUES (2);\n",
    });

    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("already has in drizzle: 0001_filled.sql is changed. A");
  }, 120_000);

  /** This migrator runs without a journal, and the gate finds the landed files by nothing else. */
  const UNNAMED: Tree = {
    ...migratesFrom(RECORDING, "drizzle"),
    "drizzle/0000_thing.sql": CREATES_THING.sql,
  };
  for (const [what, base, branch, ...says] of [
    [
      "whose files no journal names is refused",
      UNNAMED,
      { ...UNNAMED, "drizzle/0001_slug.sql": ADDS_SLUG.sql },
      "has finished 0000_thing.sql, 0001_slug.sql.",
      "Add `meta/_journal.json` to the folder of the migrations",
    ],
    [
      "whose first lineage arrives with this branch passes",
      migratesFrom(RECORDING, "drizzle"),
      on(CREATES_THING),
    ],
  ] as const) {
    test(
      what,
      async () => {
        const verdict = await ranOnMySql(base, branch);

        expect(verdict.problems).toHaveLength(says.length === 0 ? 0 : 1);
        for (const each of says) expect(verdict.problems[0]).toContain(each);
        expect(verdict.note === undefined).toBe(says.length > 0);
      },
      120_000,
    );
  }

  /** One that asks drizzle's journal alone finds no table, and takes that for a migrator without a record. */
  test("a lineage the base ref carried that this branch no longer migrates is refused", async () => {
    const both = {
      ...scripted(`bun run ${RECORDING} ./drizzle && bun run ${RECORDING} ./extra`),
      ...lineage("drizzle", CREATES_THING),
      ...lineage("extra", {
        tag: "0000_other",
        when: 1_500,
        sql: "CREATE TABLE `other` (`id` int);\n",
      }),
    };

    const verdict = await ranOnMySql(both, { ...both, ...migratesFrom(RECORDING, "drizzle") });

    expect(verdict.problems).toHaveLength(1);
    expect(verdict.problems[0]).toContain("carries the migration lineage extra");
    expect(verdict.problems[0]).toContain("does not hold 0000_other as finished");
    expect(verdict.problems[0]).toContain("The files that are finished there: 0000_thing.sql.");
    expect(verdict.note).toBeUndefined();
  }, 120_000);
});

/** Two landed migrations against what a database can hold of them. Without `says` nothing is missing. */
const RAN: readonly (readonly [what: string, ran: Ran, ...says: readonly string[]])[] = [
  ["a database without either table is asked nothing", {}],
  ["both clocks are in the journal", { clocks: new Set([1_000, 2_000]) }],
  ["both files are on record", { files: new Set(["0000_thing.sql", "0001_slug.sql"]) }],
  ["both files are on record under the bare tag", { files: new Set(["0000_thing", "0001_slug"]) }],
  [
    "one is in the journal and one on record",
    { clocks: new Set([1_000]), files: new Set(["0001_slug.sql"]) },
  ],
  [
    "a clock is not in the journal",
    { clocks: new Set([1_000]) },
    "abc1234 carries the migration lineage drizzle, and replaying it left the journal without every migration that lineage names — this branch's db:migrate does not run all of it. A database deployed from abc1234 keeps everything that lineage built, so a schema comparison that skipped it on both sides would compare equal and say nothing.",
  ],
  [
    "a file is on record under another name",
    { files: new Set(["0000_thing.sql", "app/0001_slug.sql"]) },
    "does not hold 0001_slug as finished",
  ],
  ["the record is empty", { files: new Set() }, "The files that are finished there: none."],
];

for (const [what, ran, ...says] of RAN) {
  test(`what counts as run: ${what}`, () => {
    const problems = notRun("abc1234", [{ dir: "drizzle", base: [CREATES_THING, ADDS_SLUG] }], ran);

    expect(problems).toHaveLength(says.length);
    for (const each of says) expect(problems.join("\n")).toContain(each);
  });
}
