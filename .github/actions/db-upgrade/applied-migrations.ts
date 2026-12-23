import { join } from "node:path";

import { isForeign, isList } from "../_lib/foreign.ts";

import { type BaseLineage, JOURNAL_FILE } from "./base-lineage.ts";
import { git } from "./repo.ts";

/**
 * Whether this branch left alone every migration the base ref already had.
 *
 * A migration on the base ref is taken as run: a deployed database holds what
 * it did and never reads its file again, so any change to it is a change only
 * a fresh database gets. The schema comparison in `upgrade.ts` meets a change
 * that reaches the schema. It cannot meet one that moves rows alone, so the
 * files and their journal entries are compared here.
 *
 * A migrator that goes on in the middle of a file does read a landed file
 * again, on a database that refused one of its statements. Which change to a
 * file such a migrator can take is its own to say, so the caller hands that
 * question in and this module knows no migrator.
 *
 * Its own module because `base-lineage.ts` is a copy of dev-config's and the
 * original has no such check. Nothing here is about MySQL, so it belongs there
 * too: dev-config#262.
 */

/**
 * What a journal says of a migration, as far as it decides what runs: which
 * file, and the clock a migrator records for it. The entries' order decides too,
 * since a fresh database runs them in it. Nothing in drizzle's migrator reads
 * `idx`, `version` or `breakpoints`, and a branch renumbers `idx` when its own
 * migration is listed before one that landed first.
 */
interface Entry {
  readonly tag: string;
  readonly when: number;
}

/**
 * The entries of a journal, or `undefined` for text that is not one. Strict,
 * because an entry this could not read would be a migration nobody compared.
 */
function entriesOf(journal: string): Entry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(journal);
  } catch {
    return undefined;
  }
  const listed = isForeign(parsed) ? parsed["entries"] : undefined;
  if (!isList(listed)) return undefined;
  const entries: Entry[] = [];
  for (const whole of listed) {
    if (!isForeign(whole)) return undefined;
    const { tag, when } = whole;
    if (typeof tag !== "string" || typeof when !== "number") return undefined;
    entries.push({ tag, when });
  }
  return entries;
}

/**
 * The files under `dirs` that differ from `rev` in the checkout, which is what
 * the migrator runs, and whether each is gone. A rename is a file that is gone
 * and a file that is new.
 */
async function changedSince(
  root: string,
  rev: string,
  dirs: readonly string[],
): Promise<Map<string, "changed" | "gone">> {
  // A folder is a name here and never a pattern: git reads a leading `:` as one.
  const args = ["--literal-pathspecs", "diff", "--name-status", "--no-renames", "--relative", "-z"];
  args.push(rev, "--", ...dirs);
  const ran = await git(root, args);
  if (!ran.ok) {
    throw new Error(
      `could not read what this branch changed in ${dirs.join(", ")}: \`git ${args.join(" ")}\` failed in ${root}`,
    );
  }
  // `-z` writes the status and the path as two fields in turn.
  const fields = ran.stdout.split("\0");
  const changed = new Map<string, "changed" | "gone">();
  for (let at = 0; at + 1 < fields.length; at += 2) {
    changed.set(fields[at + 1] ?? "", fields[at] === "D" ? "gone" : "changed");
  }
  return changed;
}

function unreadable(path: string, whose: string): string {
  return `${path} on ${whose} is not a migration journal: it has to be JSON whose \`entries\` each hold a text \`tag\` and a number \`when\` — without it there is no telling which migrations have run`;
}

/** A lineage the base ref carried, as its journal reads there and on this branch. */
export interface Landed extends BaseLineage {
  readonly base: readonly Entry[];
  readonly branch: readonly Entry[];
}

/** What each lineage's journal names on both sides, or a problem for each one that cannot be read. */
export async function landedMigrations(
  root: string,
  rev: string,
  lineages: readonly BaseLineage[],
): Promise<{ landed: Landed[]; problems: string[] }> {
  const problems: string[] = [];
  const landed: Landed[] = [];
  for (const { dir, files } of lineages) {
    const path = `${dir}/${JOURNAL_FILE}`;
    const base = entriesOf(files.find((file) => file.path === JOURNAL_FILE)?.text ?? "");
    const branch = entriesOf(await Bun.file(join(root, path)).text());
    if (base === undefined) problems.push(unreadable(path, rev.slice(0, 7)));
    if (branch === undefined) problems.push(unreadable(path, "this branch"));
    if (base !== undefined && branch !== undefined) landed.push({ dir, files, base, branch });
  }
  return { landed, problems };
}

/** What this branch did to the migrations the base ref has in one lineage, each by name. */
function rewrittenIn(
  { dir, base, branch }: Landed,
  changed: ReadonlyMap<string, "changed" | "gone">,
): string[] {
  const now = new Map(branch.map(({ tag, when }) => [tag, when]));
  const faults = base.flatMap(({ tag, when }) => {
    const file = changed.get(`${dir}/${tag}.sql`);
    const clock = now.get(tag);
    return [
      ...(file === undefined ? [] : [`${tag}.sql is ${file}`]),
      ...(clock === undefined ? [`the journal no longer names ${tag}`] : []),
      ...(clock === undefined || clock === when
        ? []
        : [`the journal gives ${tag} another \`when\``]),
    ];
  });

  const had = new Set(base.map(({ tag }) => tag));
  const order = branch.filter(({ tag }) => had.has(tag));
  const moved = base.find(({ tag }, at) => order[at]?.tag !== tag);
  if (order.length === base.length && moved !== undefined) {
    faults.push(`the journal lists them in another order, from ${moved.tag} on`);
  }
  return faults;
}

/** Why a landed file may not change from `was` to `now`, or nothing where it may. */
export type Refusal = (name: string, was: string, now: string) => string | null;

/** What `refusal` says of each landed file that is there with another text, by its path. */
async function answersOf(
  root: string,
  { dir, files, base }: Landed,
  changed: ReadonlyMap<string, "changed" | "gone">,
  refusal: Refusal,
): Promise<ReadonlyMap<string, string | null>> {
  const answers = new Map<string, string | null>();
  for (const { tag } of base) {
    const name = `${tag}.sql`;
    const path = `${dir}/${name}`;
    if (changed.get(path) !== "changed") continue;
    const was = files.find((file) => file.path === name)?.text;
    // A journal can name a file the base ref did not have, and then there is no text to compare.
    if (was === undefined) continue;
    answers.set(path, refusal(name, was, await Bun.file(join(root, path)).text()));
  }
  return answers;
}

/**
 * The problems, one per lineage whose migrations this branch rewrote, naming
 * each of them, and one per changed file that `refusal` answers about. Without
 * a `refusal` no file may change. `changed` is the files it let through.
 */
export async function appliedMigrations(
  root: string,
  rev: string,
  landed: readonly Landed[],
  refusal?: Refusal,
): Promise<{ changed: string[]; problems: string[] }> {
  const from = rev.slice(0, 7);
  const problems: string[] = [];
  const through: string[] = [];
  const changed = await changedSince(
    root,
    rev,
    landed.map(({ dir }) => dir),
  );
  for (const lineage of landed) {
    const answers: ReadonlyMap<string, string | null> =
      refusal === undefined ? new Map() : await answersOf(root, lineage, changed, refusal);
    for (const [path, why] of answers) {
      if (why === null) through.push(path);
      else problems.push(`this branch changes ${path}, which ${from} already has. ${why}`);
    }
    const faults = rewrittenIn(
      lineage,
      new Map([...changed].filter(([path]) => !answers.has(path))),
    );
    if (faults.length > 0) {
      problems.push(
        `this branch rewrites migrations ${from} already has in ${lineage.dir}: ${faults.join("; ")}. A database that has run a migration never runs it again, so the change reaches fresh databases alone. Put each back as ${from} has it, comments included, and make the change in a new migration.`,
      );
    }
  }
  return { changed: through, problems };
}
