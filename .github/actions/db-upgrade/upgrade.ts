import { repairRefused } from "../../../migrator/repaired.ts";
import { relay, type Verdict } from "../_lib/annotations.ts";
import { connection, databaseIn, dumpClientIn, dumpOf, migrate } from "../db-replay/database.ts";
import { compare, type Dump, DUMP, schemaFrom } from "../db-replay/schema.ts";

import { appliedMigrations, landedMigrations } from "./applied-migrations.ts";
import { type BaseLineage, baseLineages, JOURNAL_FILE, onTheBaseLineage } from "./base-lineage.ts";
import { isRunHere, notRun, type Ran, ranIn } from "./ran.ts";
import { baseRevision, type Event, repoFiles } from "./repo.ts";

/**
 * One property, and it is the one the replay gate cannot reach: **a database
 * built by upgrading equals a database built fresh.**
 *
 * The replay gate proves that every database built by replaying this history
 * from empty comes out the same. A deployed database is not built that way. It
 * holds what the base ref's migrations put there and the journal rows saying
 * so, and the next deploy applies only what that journal does not already name
 * — so an edit to a migration that has already run means the new schema on a
 * fresh database and nothing at all on a deployed one. Nothing errors. The two
 * part company on the day of that commit and stay parted, and the symptom
 * arrives later as a query against a column that exists in three environments
 * and not in the fourth.
 *
 * Such an edit is refused as an edit first, by `applied-migrations.ts`, since
 * one that moves rows alone leaves the two schemas equal. The one edit that
 * passes there is a repair the repo's own migrator can take, whose rule is
 * `migrator/repaired.ts`. Which migrator a program has is read off the database
 * its base ref was replayed into, so the files are compared after that replay.
 *
 * This is dev-config's upgrade-path gate for the products this repo serves.
 * Their `check.yml` stopped demanding it of a consumer that passes
 * `database: external` — a wrapper replacing the database gates is expected to
 * carry the upgrade duty for its own dialects too — and this is that. The
 * argument, the base-ref table and the refusals are theirs; what is this repo's
 * own is named in docs/gates/db-upgrade.md, and the largest of them is the
 * journal, which the MySQL family keeps one of per database rather than one per
 * lineage.
 */

/** Where the gate replays, what it replays with, and where the evidence goes. */
export interface Upgrade {
  /** The project the calling job declared: where `bun run db:migrate` runs. */
  readonly root: string;
  /** The database the replay gate built from empty, which is what an upgrade has to arrive at. */
  readonly url: string;
  /** The image the job started the server from, which is where the dump's client comes from. */
  readonly image: string;
  /** What the run knows about where it came from. */
  readonly event: Event;
  /** Where the schema reached by upgrading is left. */
  readonly upgraded: string;
}

/**
 * The database the upgrade is replayed into, beside the one the caller
 * declared.
 *
 * Named after the project rather than after a clock, so that one checkout
 * derives one name on every run: reclaiming what a killed run left behind is
 * the next run arriving at the same name and dropping it. Against a server two
 * runs share — which is what this repo's own suite is — deriving it is also
 * what keeps each run dropping its own database rather than the one the other
 * is midway through migrating.
 */
function scratchIn(root: string): string {
  return `upgrade_path_${new Bun.CryptoHasher("sha256").update(root).digest("hex").slice(0, 16)}`;
}

/** The same server, pointing at another of its databases. */
function beside(url: string, database: string): string {
  const swapped = new URL(url);
  swapped.pathname = `/${database}`;
  return swapped.href;
}

/**
 * A database of this gate's own on the caller's server, and gone again
 * whichever way the run went.
 *
 * Dropped before it is created as well as after, so a run killed between the
 * two ends does not leave the next one failing over a name its author never
 * chose. A drop that cannot run at all — the server having gone away under the
 * step — reaches the log rather than the verdict: the error the step is ending
 * on is the one its author has to read, and cleanup that replaced it would cost
 * them the reason.
 */
async function inScratchDatabase<T>(
  url: string,
  name: string,
  body: (scratch: string) => Promise<T>,
): Promise<T> {
  const db = connection(url);
  try {
    await db.unsafe(`drop database if exists \`${name}\``);
    await db.unsafe(`create database \`${name}\``);
  } finally {
    await db.close();
  }
  try {
    return await body(beside(url, name));
  } finally {
    try {
      const after = connection(url);
      try {
        await after.unsafe(`drop database if exists \`${name}\``);
      } finally {
        await after.close();
      }
    } catch (failed) {
      relay(
        `the upgrade gate could not drop ${name}: ${failed instanceof Error ? failed.message : String(failed)}`,
      );
    }
  }
}

/** The schema as the server's own client renders it, with what is not schema taken out. */
async function schemaOf(url: string, image: string, client: string, of: string): Promise<Dump> {
  return schemaFrom(of, await dumpOf(url, image, client, DUMP));
}

const CONVERGES =
  "upgrade: a database built from the base ref and migrated by this branch reaches the schema a fresh one gets";

/**
 * What the base ref's migrations built in `scratch`, and what the database says
 * of them.
 *
 * It runs *this branch's* `db:migrate` over the base ref's files, which is the
 * only migrator there is — so what it applied is read back rather than assumed.
 * A lineage the base ref carried that the branch's script no longer names would
 * otherwise be missing from both halves and compare equal, while a database
 * deployed from the base ref keeps everything that lineage built.
 */
async function replayed(
  { root }: Upgrade,
  from: string,
  lineages: readonly BaseLineage[],
  scratch: string,
): Promise<Ran> {
  return await onTheBaseLineage(root, lineages, async () => {
    await migrate(
      root,
      scratch,
      `bun run db:migrate failed replaying ${from}'s migrations into ${databaseIn(scratch)} — every lineage directory was rolled back to what ${from} carried, so the statement the output above names is that commit's rather than this branch's`,
    );
    return await ranIn(scratch);
  });
}

/** Why the two schemas may differ, by what ran the migrations and which landed ones the branch repaired. */
function whyApart({ files: onRecord }: Ran, repaired: readonly string[]): string {
  if (onRecord === undefined) {
    return "The migrations that have run are as they were, so it is a new one that a deployed database passes over or runs elsewhere in the order: a migrator that goes by the newest clock skips an entry whose `when` is not later than it. Give the new migration the newest `when`, unless a deployed database has run it already.";
  }
  const order =
    "This repo's migrator runs files in the order the program hands them over, and a deployed database has run the landed ones already. So the new file belongs last, in the journal too.";
  if (repaired.length === 0) {
    return `The migrations that have run are as they were, so it is a new one that runs elsewhere in the order on a deployed database. ${order}`;
  }
  const files = repaired.join(", ");
  return `This branch repairs ${files}, and a database that finished ${repaired.length === 1 ? "that file" : "one of those files"} before the repair keeps what it made then. Write the repair so that it leaves the same tables, columns, indexes and constraints under the same names, and change what they are in a new migration of this same pull request, which then runs on both. Where that cannot be done, set \`upgrade-gate: false\` in this pull request and put it back as soon as it has landed, as docs/gates/db-upgrade.md says. Where this branch also adds a migration, that can be the cause as well. ${order}`;
}

/**
 * What is wrong with a base ref that carries no journal, which is how this gate
 * finds the migrations that have landed. A program on this repo's migrator needs
 * none to run, so it can have files that landed and that nothing here names. One
 * whose journal arrives with this branch passes, as a first lineage does.
 */
async function unnamed({ root, url }: Upgrade, from: string): Promise<string[]> {
  const { files = new Set<string>() } = await ranIn(url);
  if (files.size === 0) return [];
  if ((await repoFiles(root, [JOURNAL_FILE, `*/${JOURNAL_FILE}`])).length > 0) return [];
  return [
    `neither ${from} nor this branch has a migration journal, and the database built from empty has finished ${[...files].join(", ")}. This gate finds the migrations that have landed by the journal beside them, so without one it checks nothing. Add \`${JOURNAL_FILE}\` to the folder of the migrations, with every file in the order it runs, as docs/gates/db-upgrade.md shows.`,
  ];
}

export async function upgradeGate(asked: Upgrade): Promise<Verdict> {
  const { root, url, image, event, upgraded: evidence } = asked;

  // The same refusal the replay gate leads with, and for the same reason: an
  // image with no dump client in it is a wiring fault whose diagnostic is worth
  // more than the replay it would otherwise be found after.
  if (image.trim() === "") {
    return {
      problems: [
        "the database-image input is empty, and it names the image this gate takes its dump client from — the calling job has to pass the same image it started the server from, pinned by digest.",
      ],
    };
  }
  const client = await dumpClientIn(image);
  if (client === undefined) {
    return {
      problems: [
        `${image} ships neither of the dump clients a MySQL-family server image has, so there is nothing here to render a schema with. Pin an image that carries the server's own client.`,
      ],
    };
  }

  const base = await baseRevision(
    root,
    event,
    "the upgrade gate replays the base ref's migrations to prove a deployed database reaches this schema",
  );
  if ("refused" in base) return { problems: [base.refused] };
  if (base.rev === undefined) {
    return {
      note: "upgrade: this commit has no parent in the checkout, so there is no earlier schema to upgrade from",
      problems: [],
    };
  }
  const rev = base.rev;
  const from = rev.slice(0, 7);

  const { lineages, problems } = await baseLineages(root, rev);
  if (problems.length > 0) return { problems };
  if (lineages.length === 0) {
    const unchecked = await unnamed(asked, from);
    if (unchecked.length > 0) return { problems: unchecked };
    return {
      note: `upgrade: ${from} carries no migration lineage, so there is no deployed schema to upgrade from`,
      problems: [],
    };
  }

  const { landed, problems: unreadable } = await landedMigrations(root, rev, lineages);
  if (unreadable.length > 0) return { problems: unreadable };

  return await inScratchDatabase(url, scratchIn(root), async (scratch) => {
    const ran = await replayed(asked, from, lineages, scratch);

    const { repaired, problems: rewritten } = await appliedMigrations(
      root,
      rev,
      landed,
      (migration) => (isRunHere(ran, migration) ? repairRefused : undefined),
    );
    if (rewritten.length > 0) return { problems: rewritten };
    const unapplied = notRun(from, landed, ran);
    if (unapplied.length > 0) return { problems: unapplied };

    await migrate(
      root,
      scratch,
      `bun run db:migrate failed applying this branch's migrations onto ${databaseIn(scratch)}, a database built from ${from} — the output above names the statement; it applies to a database built from empty and not to one ${from} had already migrated`,
    );
    const reached = await schemaOf(scratch, image, client, `the schema upgraded from ${from}`);
    // Written out as it is taken rather than after a comparison that may never
    // happen: the dump a run never got to compare is exactly the evidence
    // somebody wants.
    await Bun.write(evidence, `${reached.units.join("\n")}\n`);

    const fresh = await schemaOf(url, image, client, "the schema built from empty");
    const apart = compare(fresh, reached);
    if (apart === undefined) return { note: CONVERGES, problems: [] };
    return {
      log: apart.lines.join("\n"),
      problems: [
        `a database built from ${from} and migrated by this branch does not reach the schema a fresh database gets — ${apart.headline}. ${whyApart(ran, repaired)}`,
      ],
    };
  });
}
